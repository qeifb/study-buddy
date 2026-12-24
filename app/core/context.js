'use strict'

// B07 复盘生成 · 上下文装配（035~038 §3.1 / §3.2 / §3.4 / §3.6 / §3.7 / §3.8 / §3.11）
// 只负责：选日志 → 读正文 → 按预算裁剪 → 拼 system/user prompt → 算缓存键。
// 不调用 AI（core/ai.js / core/router.js 负责），不读写结果缓存（ipc/review.js 负责），不依赖 Electron。
// 所有外部依赖（lessons / paths / settings / router）都可注入，便于离线自测。

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const paths = require('./paths')

const MAX_LOG_CHARS = 60000
const RETRY_LOG_CHARS = 30000
const CUT_SUFFIX = '\n…（后略）'

const OUTLINE_PROMPT_VER = 9
const SUMMARY_PROMPT_VER = 2
const ADVICE_PROMPT_VER = 2

// 第104轮（v1.15.6 §16）：思考预算整体 ×2
const MAX_TOKENS = Object.freeze({
  outline: 32000,
  summary: 32768,
  advice: 32768,
  quiz: 16384,
})

// §3.1 缓存目录：outlines / summaries / advices；可选清理还包含 outline-images（§3.11.6）
const CACHE_DIR_BY_KIND = Object.freeze({
  outline: 'outlines',
  summary: 'summaries',
  advice: 'advices',
})
const REVIEW_CACHE_DIRS = Object.freeze(['outlines', 'summaries', 'advices', 'outline-images'])

// ---------- 基础归一化 ----------

function normSpace(s) {
  return String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim()
}

// §3.1：aiMode 取值 offline | standard | creative，其他值/缺失均按 standard
function normalizeMode(aiMode) {
  if (aiMode === 'creative') return 'creative'
  if (aiMode === 'offline') return 'offline'
  return 'standard'
}

// view 名（map/summary/advice）与内部 kind 名互转
function normalizeKind(kind) {
  const k = String(kind === undefined || kind === null ? '' : kind).trim().toLowerCase()
  if (k === 'map' || k === 'outline') return 'outline'
  if (k === 'summary' || k === 'sum') return 'summary'
  if (k === 'advice' || k === 'advices') return 'advice'
  if (k === 'quiz' || k === 'regeneratequiz' || k === 'regen') return 'quiz'
  return ''
}

function viewOfKind(kind) {
  if (kind === 'outline') return 'map'
  return kind
}

function promptVerFor(kind) {
  if (kind === 'outline') return OUTLINE_PROMPT_VER
  if (kind === 'summary') return SUMMARY_PROMPT_VER
  if (kind === 'advice') return ADVICE_PROMPT_VER
  return null
}

// §3.8.1：count 缺省/0/NaN → 3；<2 → 2；>5 → 5；小数按原值（Math.min/max 保留）
function clampQuizCount(count) {
  return Math.min(5, Math.max(2, Number(count) || 3))
}

// ---------- 时长 → 数量（§3.4 / §3.6.1） ----------

function outlineCounts(durationSec) {
  const sec = Number(durationSec) || 0
  const durMin = sec > 0 ? Math.round(sec / 60) : 0
  let brLo
  let brHi
  let ptLo
  let ptHi
  if (durMin > 60) { brLo = 9; brHi = 14; ptLo = 3; ptHi = 5 }
  else if (durMin > 30) { brLo = 7; brHi = 11; ptLo = 3; ptHi = 5 }
  else if (durMin > 10) { brLo = 5; brHi = 8; ptLo = 3; ptHi = 6 }
  else if (durMin > 0) { brLo = 4; brHi = 6; ptLo = 3; ptHi = 6 }
  else { brLo = 4; brHi = 7; ptLo = 3; ptHi = 6 }
  return { durMin, brLo, brHi, ptLo, ptHi, maxPointsPerBranch: ptHi + 2 }
}

function summaryCounts(durationSec) {
  const sec = Number(durationSec) || 0
  const durMin = sec > 0 ? Math.round(sec / 60) : 0
  let sumLo
  let sumHi
  if (durMin > 60) { sumLo = 8; sumHi = 12 }
  else if (durMin > 30) { sumLo = 6; sumHi = 10 }
  else if (durMin > 10) { sumLo = 5; sumHi = 8 }
  else { sumLo = 4; sumHi = 7 }
  return { durMin, sumLo, sumHi }
}

// §3.4 日志逐字
function outlineCountLog(durationSec) {
  const c = outlineCounts(durationSec)
  return `[outline] 按时长定分支数：${c.durMin}min → ${c.brLo}~${c.brHi} 分支 / 每支 ${c.ptLo}~${c.ptHi} 要点`
}

function summaryCountLog(durationSec) {
  const c = summaryCounts(durationSec)
  return `[summary] 按时长定框架数：${c.durMin}min → ${c.sumLo}~${c.sumHi} 条`
}

// ---------- 正文裁剪 / 时间戳 ----------

// §3.2.3：JS String.length（UTF-16 code units）截断，超长追加后缀；不做重叠、分块、token 计数
function cutBody(body, limit) {
  const s = body === undefined || body === null ? '' : String(body)
  const lim = limit === undefined || limit === null ? MAX_LOG_CHARS : Number(limit)
  if (!Number.isFinite(lim) || lim < 0) return s
  const n = Math.floor(lim)
  if (s.length <= n) return s
  return s.slice(0, n) + CUT_SUFFIX
}

// §3.5.3：只认行首 [mm:ss]（1~3 位分钟、两位秒），CRLF 兼容
function logSecondsSet(body) {
  const set = new Set()
  const text = body === undefined || body === null ? '' : String(body)
  for (const line of text.split(/\r?\n/)) {
    const m = /^\[(\d{1,3}):(\d{2})\]/.exec(line)
    if (m) set.add(Number(m[1]) * 60 + Number(m[2]))
  }
  return set
}

// §3.6.4：严格版时间戳解析（总结/建议/重出题共用；不吸附最近邻，±1..30 由近到远）
function makeSecSnap(realInput) {
  let real = realInput
  if (!(real instanceof Set)) {
    real = new Set(Array.isArray(realInput) ? realInput.map((x) => Number(x)) : [])
  }
  return function snapSec(n) {
    if (n === undefined || n === null) return null
    if (Array.isArray(n) || typeof n === 'object' || typeof n === 'boolean') return null
    if (typeof n === 'string' && !n.trim()) return null
    let v = Number(n)
    if (Number.isFinite(v) && v < 0) return null
    if (!Number.isFinite(v) && typeof n === 'string') {
      let s = String(n).trim()
      // 最多 3 轮剥壳：去掉首尾空白/括号/顿号等
      for (let i = 0; i < 3; i++) {
        const next = s
          .replace(/^[\s\[（(【]+/, '')
          .replace(/[\s\]）)】、,，。;；]+$/, '')
        if (next === s) break
        s = next
      }
      s = s.replace(/：/g, ':')
      const mm = /^(\d{1,3}):(\d{2})(\.(\d+))?$/.exec(s)
      if (mm) {
        v = Number(mm[1]) * 60 + Number(mm[2])
      } else if (/^\d+(\.\d+)?$/.test(s)) {
        v = Number(s)
      }
    }
    if (!Number.isFinite(v)) return null
    v = Math.round(v)
    if (real.has(v)) return v
    for (let d = 1; d <= 30; d++) {
      if (real.has(v - d)) return v - d
      if (real.has(v + d)) return v + d
    }
    return null
  }
}

// ---------- 依赖解析（全部可注入） ----------

function readSettingsFor(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.readSettings === 'function') {
    try { return d.readSettings() || {} } catch { return {} }
  }
  if (d.settings && typeof d.settings === 'object') return d.settings
  try {
    const mod = require('./settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function resolveDataDir(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.dataDir === 'string' && d.dataDir.trim()) return d.dataDir.trim()
  try { return paths.getDataDir() } catch { return path.join(process.cwd(), 'data') }
}

function resolveNotesDir(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.notesDir === 'string' && d.notesDir.trim()) return d.notesDir.trim()
  try { return paths.getLogsDir() } catch { return path.join(resolveDataDir(d), 'log') }
}

// 主模型名与 router.resolveChatModels 同源（高级模式优先 advModels.ll.main，否则 settings.model / 默认 qwen-plus）
function resolveModel(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.model === 'string' && d.model.trim()) return d.model.trim()
  const s = readSettingsFor(d)
  try {
    const router = d.router || require('./router')
    if (router && typeof router.resolveChatModels === 'function') {
      const cm = router.resolveChatModels(s)
      if (cm && cm.primary) return String(cm.primary).trim()
    }
  } catch {}
  return String((s && s.model) || '').trim() || 'qwen-plus'
}

function readMode(deps) {
  const s = readSettingsFor(deps)
  return normalizeMode(s && s.aiMode)
}

function getLessons(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (d.lessons && typeof d.lessons === 'object') return d.lessons
  try { return require('./lessons') } catch { return null }
}

function readLogMetaFn(file, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.readLogMeta === 'function') {
    try { return d.readLogMeta(file) } catch { return null }
  }
  const lessons = getLessons(d)
  if (lessons && typeof lessons.readLogMeta === 'function') {
    try { return lessons.readLogMeta(file) } catch { return null }
  }
  return null
}

function readLogFn(file, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.readLog === 'function') {
    try { return d.readLog(file) } catch { return null }
  }
  const lessons = getLessons(d)
  if (lessons && typeof lessons.readLog === 'function') {
    try { return lessons.readLog(file) } catch { return null }
  }
  return null
}

// ---------- 选日志（§3.2 + H4 源校验） ----------

// H4：必须是字符串、.md/.markdown、realpath 位于 NOTES_DIR 之下、普通文件（拒绝符号链接逃逸）
function validateSource(file, deps) {
  if (typeof file !== 'string' || !file.trim()) return false
  const f = file.trim()
  if (!/\.(md|markdown)$/i.test(f)) return false
  const notesDir = resolveNotesDir(deps)
  let realNotes
  let realFile
  try { realNotes = fs.realpathSync(notesDir) } catch { return false }
  try { realFile = fs.realpathSync(f) } catch { return false }
  let stat
  try { stat = fs.statSync(realFile) } catch { return false }
  if (!stat.isFile()) return false
  let rel
  try { rel = path.relative(realNotes, realFile) } catch { return false }
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  return true
}

function fileKey(file) {
  try { return path.resolve(String(file || '')).toLowerCase() } catch { return String(file || '').toLowerCase() }
}

// 可复盘日志：lessons.listLogs 的课程日志 + 顶层 kind==='media' 的本地转写日志，按 mtime 倒序
function listAllLogs(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const logsDir = resolveNotesDir(d)
  let out = []
  if (typeof d.listLogs === 'function') {
    try { out = d.listLogs(logsDir) || [] } catch { out = [] }
  } else {
    const lessons = getLessons(d)
    if (lessons && typeof lessons.listLogs === 'function') {
      try { out = lessons.listLogs(logsDir) || [] } catch { out = [] }
    }
  }
  out = Array.isArray(out) ? out.filter((l) => l && l.file) : []
  const seen = new Set(out.map((l) => fileKey(l.file)))

  // 本地转写日志平铺在 data/log/*.md，lessons.listLogs 会过滤掉 kind==='media'，这里补齐
  let entries = []
  try { entries = fs.readdirSync(logsDir, { withFileTypes: true }) } catch { entries = [] }
  for (const ent of entries) {
    if (!ent.isFile()) continue
    if (!/\.md$/i.test(ent.name)) continue
    if (ent.name === 'Total.md' || /\.raw\.md$/i.test(ent.name) || /\.bak[-\dT:.]*\.md$/i.test(ent.name)) continue
    const file = path.join(logsDir, ent.name)
    const k = fileKey(file)
    if (seen.has(k)) continue
    const meta = readLogMetaFn(file, d)
    if (!meta || meta.kind !== 'media') continue
    out.push(meta)
    seen.add(k)
  }

  out.sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0))
  return out
}

// 选日志：file 优先（校验）；否则按 course 匹配；否则取最近 limit 条
function selectLogs(opts, deps) {
  const p = opts && typeof opts === 'object' ? opts : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const rawLimit = Number(p.limit)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 1
  const file = typeof p.file === 'string' ? p.file.trim() : ''

  if (file) {
    if (!validateSource(file, d)) return { ok: false, error: 'log-not-found', logs: [] }
    const meta = readLogMetaFn(file, d)
    if (!meta) return { ok: false, error: 'log-not-found', logs: [] }
    return { ok: true, source: 'file', logs: [meta] }
  }

  const course = normSpace(p.course)
  if (course) {
    const matched = listAllLogs(d).filter((l) => {
      const c = normSpace(l.course)
      return Boolean(c) && (c === course || c.includes(course) || course.includes(c))
    })
    if (!matched.length) return { ok: false, error: 'log-not-found', logs: [] }
    return { ok: true, source: 'course', logs: matched.slice(0, limit) }
  }

  const all = listAllLogs(d)
  if (!all.length) return { ok: false, error: 'log-not-found', logs: [] }
  return { ok: true, source: 'latest', logs: all.slice(0, limit) }
}

// §3.2.3：loadLogCtx = { log, body, meta, real }；读不到返回 null
function pickMeta(log, file) {
  const src = log && typeof log === 'object' ? log : {}
  return {
    file: src.file || file || '',
    title: src.title || '',
    course: src.course || '',
    kind: src.kind || 'course',
    src: src.src || '',
    chapterId: src.chapterId || '',
    duration: src.duration || '',
    durationSec: Number(src.durationSec) || 0,
    segments: Number(src.segments) || 0,
    time: src.time || '',
    mtime: Number(src.mtime) || 0,
  }
}

function loadLogCtx(file, deps) {
  const log = readLogFn(file, deps)
  if (!log) return null
  const body = String(log.transcript || '')
  return {
    file,
    log,
    meta: pickMeta(log, file),
    body,
    real: logSecondsSet(body),
  }
}

// ---------- Prompt 契约（§3.4 / §3.6.1 / §3.7.1 / §3.8.1） ----------

function buildOutlinePrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const c = outlineCounts(o.durationSec)
  const durMin = c.durMin
  const creative = o.creative === true
  const ptMax = c.ptHi + 2
  const lines = [
    '你在帮大学生把一节网课的逐句转写整理成「复习用」的知识导图。',
    '',
    '【最重要】直接输出 JSON，不要输出任何思考过程、分析、前言或解释。',
    '你的回答第一个字符必须是 { ，最后一个字符必须是 } 。',
    '',
    `这份转写来自一段约 ${durMin || '若干'} 分钟的视频，信息量较大。`,
    '',
    '要求：',
    '0. 总标题：通读整篇后为这段视频拟一个总标题，15~30 字。必须概括全篇主旨，不能只复述开头一句，也不能照抄文件名。示例：「OPPO 影像产品经理访谈：拍人战略与工程取舍」比「[视频播客]什么是…」更好。这个标题会显示在导图正中心。',
    `1. 分支数量：由材料实际包含的独立话题数决定。本份约 ${durMin || 30} 分钟，通常落在 ${c.brLo}~${c.brHi} 个的量级，但这不是硬性要求：话题少就少分，不为凑数硬拆；不把同一件事拆开，也不为省事把不同主题合并；长视频里的多个独立话题要分别成支。每个分支标题用一句话说清「这一块在讲什么」，不超过 18 字。`,
    `2. 要点数量：每支的要点数由该块内容的实际密度决定，不要平均分配；内容密的块可以多写，最多 ${ptMax} 条；一句话就能讲完的块写 2~3 条即可。不同分支的要点数应当不同——全都一样说明你在机械均分。不为凑数拆句，也不为整齐把两条不同结论并成一条。`,
    '   要点必须是提炼后的结论/知识点，不是原文原话照抄：把口语的啰嗦、残缺、转写错误总结成一句可以直接拿来复习的结论。',
    '   正反例：✗「他其实就是对手机的相机的APP负责」→ ✓「影像产品经理负责相机 App 的整体成像效果」；✗「NPS其实观众朋友们可能应该有些购买了手机的」→ ✓「用户净推荐值(NPS)是衡量影像口碑的核心指标」',
    '   每个要点要包含具体信息（谁/做了什么/为什么/结论是什么），不要空话，也不要沿用口语碎片。',
    '3. 时间戳：每个分支、每个要点都要带时间戳，但只放在 sec 字段里；sec 是纯秒数整数（例如 217），不是 "[03:37]" 这样的字符串。',
    '   绝对不要把时间戳写进 text 正文。反例：{"text":"…。[00:37]","sec":37}；正例：{"text":"…","sec":37}。',
    '   时间戳指向「这条结论依据的那几句出现在哪里」，不必与原文逐字对应（结论本来就是提炼的）；只要那附近确实在讲这件事即可。sec 必须是原文真实存在的时间点，不能凭感觉编。',
    '4. 输出 schema：只输出 JSON，不要解释，不要代码围栏：',
    '{"title":"通读全文后拟定的总标题","branches":[{"title":"分支名","sec":秒数,"points":[{"text":"要点","sec":秒数}]}]}',
    '5. 时间戳必须原文真实存在，不编造；找不到出处的要点直接不要写。',
    '6. 末尾标点：分支标题与要点正文末尾一律不加标点（句号、逗号、分号、感叹号）；中间标点正常保留（顿号等）。',
    '',
    '【结构规格（按下列判据生成，不要凭感觉）】',
    `A. 规模由材料决定，不是固定值：本份约 ${durMin || 30} 分钟，按上面的分支/要点区间执行；各分支的要点数不要一律相等；一支若只想得出 1 个要点，说明它不是独立分支，应并入相邻分支。`,
    'B. 层级只允许两层：分支＝一类并列的知识块；要点＝该块内具体的结论。禁止把分支写成完整句子或一段摘要（分支是标题，≤18 字）；禁止在要点里套 "1) 2) 3)" 子列表。',
    'C. 关系排序：有前置依赖的（不先懂 A 就不懂 B）按依赖排，先修在前；并列分类按讲课先后排；对比/易混的（A 和 B 解决同类问题但方法不同）单独成支。',
    'D. 溯源：每条要点的时间戳指向依据句的位置；材料没讲的不要写。若全图 30% 以上的要点找不到出处，说明你在编，重新提炼，不要硬凑。',
    'E. 表述：要点是读完能记住的结论，不是老师原话；每条自问「能不能当考试前复习的一句话」，答不上就重写。',
  ]
  if (creative) {
    lines.push(
      '',
      '【创造模式附加要求（硬性，必须执行）】',
      '· 每个分支下必须额外补充 1~2 条「这节课没讲、但相关」的扩展要点，每个分支都要有，一条不能少，这是硬性要求。',
      '· 扩展写通识性背景、延伸或对比，不编造具体数字和引文。',
      '· 扩展要点必须写成 {"text":"扩展内容","ext":true}：ext 为布尔值 true，且不带 sec 字段（它不来自原文）。',
      '· 上面规则 5 与结构规格 D 的「找不到出处就不要写 / 材料没讲的不要写」只适用于带 sec 的原文要点；带 "ext":true 的扩展要点本来就不来自原文，不受该条限制，必须照写并省略 sec。',
      '· 创造模式的输出 schema（points 里普通要点与扩展要点并列，示例）：',
      '  {"title":"通读全文后拟定的总标题","branches":[{"title":"分支名","sec":0,"points":[{"text":"原文要点","sec":0},{"text":"扩展要点","ext":true}]}]}',
      '· 每个分支的 points 数组里：先写带 sec 的原文要点，之后再写 1~2 条只含 text 与 "ext":true 的扩展要点。',
      '· 扩展要点的 text 直接写内容本身，不要以「扩展」「扩展：」「AI 扩展」等任何前缀开头——界面已经用「创」字标记，正文再写一遍就重复了。'
    )
  }
  lines.push('', '【这一节的逐句转写】')
  return lines.join('\n')
}

function buildSummaryPrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const c = summaryCounts(o.durationSec)
  const durMin = c.durMin
  return [
    '你在帮大学生把一节网课的逐句转写整理成「一页纸复习卡」。',
    '',
    `这份转写来自一段约 ${durMin || '若干'} 分钟的视频。`,
    '',
    '要求：',
    '1. headline：通读整篇后为整份材料拟一个总标题，20~40 字，要具体。必须概括全篇主旨，不能只复述开头几句；不要写「本节课介绍了……」这种空话，也不要照抄文件名。示例：OPPO 影像产品经理访谈：拍人战略、硬件取舍与大师模式的工程演进。',
    `2. outline：${c.sumLo}~${c.sumHi} 条知识框架主干，每条不超过 30 字，必须带时间戳（sec）；按内容实际结构划分，长视频里的多个独立话题要分别成条。`,
    '3. concepts：2~6 个核心概念/术语；name 是术语本身，what 是「老师怎么解释它的」（不超过 40 字），带时间戳（sec）。',
    '4. emphasis：1~4 条老师明确强调或反复说的观点（每条不超过 36 字），带时间戳（sec）。',
    '5. pitfalls：0~3 条容易混淆/记错的地方（每条不超过 40 字）；真的没有就给空数组，不要硬凑。',
    '   优先从四类里找 pitfalls：①概念混淆（形近/近义但结论不同）②适用条件误用（公式/方法的前提被忽略）③数量级与单位（换算、正负号、百分比口径）④步骤顺序（前后颠倒就错）。写清「为什么会错」，不要只写「易混淆」三个字。',
    '6. 所有时间戳必须是原文真实存在的 [mm:ss]，不要编造；找不到出处的条目直接不要写。',
    '7. 内容质量判据（逐条自问）：headline 单独发给一个没上过课的同学，他能不能知道这节课在讲什么？不能就重写。outline 每条主干连起来读，是不是一条通顺的复习线索？如果只是并列话题清单，说明缺少递进，重排。',
    '',
    '【必须遵守的硬性约束】',
    '× 不要复述我的要求，不要写「要求分析」「任务理解」之类的段落。',
    '× 不要解释你的做法，不要写任何 JSON 之外的字。',
    '× 你的回复第一个字符必须是 {，最后一个字符必须是 }。',
    '',
    '最小正确样例：',
    '{"headline":"…","outline":[{"text":"…","sec":0}],"concepts":[{"name":"…","what":"…","sec":0}],"emphasis":[{"text":"…","sec":0}],"pitfalls":[]}',
    '现在直接输出这个 JSON，不要有任何前言：',
  ].join('\n')
}

function buildAdvicePrompt() {
  return [
    '你是一名很懂学生的助教。下面是一节网课的逐句转写，请针对「学生怎么学」给出诊断性建议。',
    '',
    '不要复述课程内容，不要写「本节讲了……」这种总结，学生已经能看导图和总结了。你要回答的是：这节课难在哪、哪里容易搞混、按什么顺序复习、怎么检验自己学会了。',
    '',
    '要求：',
    '1. level：easy / medium / hard 三档之一；levelWhy 用一句话说明判断依据（不超过 40 字）。',
    '2. weakSpots：3~5 条易错点/易混淆点；point 说清「哪里容易错」（不超过 46 字），fix 说清「怎么区分/怎么记」（不超过 52 字）；必须带时间戳（sec），指向老师讲这个点的位置。',
    '3. reviewPath：3~5 步复习路线，按推荐顺序排列；label 是这一步做什么（不超过 20 字），why 是为什么要这么做（不超过 40 字），sec 指向对应的讲解位置。',
    '4. quiz：2~3 道自测题；question 是问题（不超过 60 字），answer 是参考答案（不超过 60 字），sec 指向原文里能验证答案的位置。',
    '5. nextStep：一句话说明学完这节应该接着做什么（不超过 36 字）。',
    '6. 所有时间戳必须是原文真实存在的 [mm:ss]，不要编造；找不到出处的条目不要写。',
    '7. 【质量判据，逐条自问】',
    '   - level：判断要落到具体特征（先修知识多不多、公式推导占比、术语密度），不要只写「内容较难」。',
    '   - weakSpots：每条必须是两类之一——①概念混淆（形近/近义但结论不同）②适用条件误用（方法/公式前提被忽略）；写不出是哪一类，说明它不是易错点。',
    '   - reviewPath：必须是有依赖顺序的路线，后一步依赖前一步；任意调换两步都不影响，那它只是清单，请重排。',
    '   - quiz：至少一道是「应用/迁移」题（给一个新情境让他判断），不能全是「XX 是什么」的回忆题；答案必须是原文能验证的，不是你的常识。',
    '   - nextStep：要能直接执行（去做什么、看什么、练什么），不要写「继续努力」这种话。',
    '8. 【表述禁令】不出现「本节课介绍了」「本章主要讲」这类复述；不出现「你一定可以」「加油」这类情绪话；不用「我觉得」「大概」这类不确定表述。',
    '',
    '【硬性下限，不可违反】',
    '· weakSpots 至少 3 条、reviewPath 至少 3 条、quiz 至少 2 道，一个都不许空。',
    '· 即使这是一段对话/播客（两人聊天、没有板书），也必须出题：对话里的观点分歧（谁主张什么、为什么不同意）就是最好的易错点；对某个参数的取舍理由（为什么选 A 不选 B）可以出「为什么」类自测题；嘉宾对某个概念的定义澄清，可以出「他如何定义 X」。',
    '· 输出空数组会被程序判定为失败，等于这次生成白跑。请务必填满。',
    '',
    '【必须遵守的硬性约束】',
    '× 不要复述我的要求，不要写「要求分析」「任务理解」之类的段落。',
    '× 不要解释你的做法，不要写任何 JSON 之外的字。',
    '× 你的回复第一个字符必须是 {，最后一个字符必须是 }。',
    '',
    '最小正确样例：',
    '{"level":"medium","levelWhy":"…","weakSpots":[{"point":"…","fix":"…","sec":0}],"reviewPath":[{"label":"…","why":"…","sec":0}],"quiz":[{"question":"…","answer":"…","sec":0}],"nextStep":"…"}',
    '现在直接输出这个 JSON，不要有任何前言：',
  ].join('\n')
}

function buildQuizPrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const n = clampQuizCount(o.count)
  return [
    '你在为一份课程材料出**自测题**，帮助大学生检验自己是否真的学会了。',
    '',
    '【最重要】直接输出 JSON，不要任何思考过程、前言或解释。第一个字符必须是 { 。',
    '',
    `要求：出 ${n} 道题。`,
    '· 题目必须能**在原文里找到明确答案**，不要出主观发挥题',
    '· 尽量覆盖不同分支/不同段落，不要都挤在同一处',
    '· 题型可以有变化：是什么 / 为什么 / 怎么做的取舍',
    '· 每题给 question（≤60 字）、answer（≤60 字，直接给结论）、\n  sec（该答案在原文中对应的秒数，必须是原文真实存在的 [mm:ss]）',
    '· **不要与之前出过的题重复**，换不同的角度和考点',
    '',
    '只输出 JSON：',
    '{"quiz":[{"question":"…","answer":"…","sec":秒数}]}',
  ].join('\n')
}

// §3.6.2 / §3.7.2：解析失败后的兜底重试 prompt（重新给原始转写，不喂错误输出）
function buildRetryMessages(kind, body) {
  const k = normalizeKind(kind)
  if (k !== 'summary' && k !== 'advice') return { ok: false, error: 'bad-kind' }
  const system = '你是一个严格只输出 JSON 的数据提取器。你的输出会被程序 JSON.parse，所以不能有任何 JSON 之外的字。不要分析、不要解释、不要复述要求。第一个字符必须是 {。'
  let user
  if (k === 'summary') {
    user = '从下面的课程转写稿里提取复习卡内容，直接输出 JSON。\n字段：headline、outline[{text,sec}]、concepts[{name,what,sec}]、emphasis[{text,sec}]、pitfalls[{text,sec}]。\noutline 至少 4 条，concepts 至少 2 个，全部必须填写真实内容。\nsec 用转写稿里真实存在的 [mm:ss] 换算成秒。\n\n课程转写稿：\n' + cutBody(body, RETRY_LOG_CHARS)
  } else {
    user = '从下面的课程转写稿里提取学习诊断信息，直接输出 JSON。\n字段：level(easy/medium/hard)、levelWhy、weakSpots[{point,fix,sec}]、reviewPath[{label,why,sec}]、quiz[{question,answer,sec}]、nextStep。\nweakSpots 至少 3 条，reviewPath 至少 3 条，quiz 至少 2 道，全部必须填写真实内容。\nsec 用转写稿里真实存在的 [mm:ss] 换算成秒。\n\n课程转写稿：\n' + cutBody(body, RETRY_LOG_CHARS)
  }
  return {
    ok: true,
    kind: k,
    system,
    user,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  }
}

// ---------- 缓存键（§3.11 + H3：basename + mode + promptVer + 源路径哈希 + 模型） ----------

function sourceHash(file) {
  let resolved = String(file || '')
  try { resolved = path.resolve(resolved) } catch {}
  return crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 8)
}

function modelSlug(model) {
  const raw = String(model === undefined || model === null ? '' : model).trim().toLowerCase()
  if (!raw) return 'default'
  const base = raw.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 18)
  // 始终带 6 位哈希，避免非 ASCII 模型名（如 model-α / model-β）清洗后碰撞
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 6)
  return base ? `${base}-${hash}` : hash
}

// 返回 { ok, cacheable, kind, mode, promptVer, model, key, fileName, dir, path, ... }
function computeReviewCacheKey(input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const file = typeof p.file === 'string' ? p.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const kind = normalizeKind(p.kind !== undefined ? p.kind : p.view)
  if (!kind) return { ok: false, error: 'bad-kind' }
  const mode = normalizeMode(p.mode !== undefined ? p.mode : (p.aiMode !== undefined ? p.aiMode : readMode(d)))
  const dirName = CACHE_DIR_BY_KIND[kind]
  if (!dirName) {
    return {
      ok: true,
      cacheable: false,
      kind,
      mode,
      promptVer: null,
      model: '',
      key: '',
      fileName: '',
      dir: '',
      path: '',
      file: path.resolve(file),
      base: path.basename(file, '.md'),
    }
  }
  const promptVer = p.promptVer !== undefined && p.promptVer !== null && Number.isFinite(Number(p.promptVer))
    ? Number(p.promptVer)
    : promptVerFor(kind)
  const model = typeof p.model === 'string' && p.model.trim() ? p.model.trim() : resolveModel(d)
  const base = path.basename(file, '.md')
  const hash = sourceHash(file)
  const mSlug = modelSlug(model)
  const dir = path.join(resolveDataDir(d), dirName)
  const fileName = `${base}.${mode}.v${promptVer}.${hash}.${mSlug}.json`
  const key = `${kind}:${mode}:${base}:v${promptVer}:${hash}:${mSlug}`
  return {
    ok: true,
    cacheable: true,
    kind,
    mode,
    promptVer,
    model,
    file: path.resolve(file),
    base,
    sourceHash: hash,
    modelSlug: mSlug,
    dir,
    path: path.join(dir, fileName),
    fileName,
    key,
  }
}

// ---------- 主入口：装配上下文 ----------

// 给一份日志 → 完整的 prompt（system + user + messages + chatOptions）+ 缓存键
// 入参：{ file, kind|view, mode?, aiMode?, count?, maxChars?, model? }
function buildReviewContext(input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const file = typeof p.file === 'string' ? p.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const kind = normalizeKind(p.kind !== undefined ? p.kind : p.view)
  if (!kind) return { ok: false, error: 'bad-kind' }

  const sel = selectLogs({ file, limit: 1 }, d)
  if (!sel.ok) return { ok: false, error: sel.error }
  const ctx = loadLogCtx(file, d)
  if (!ctx) return { ok: false, error: 'log-not-found' }

  const mode = normalizeMode(p.mode !== undefined ? p.mode : (p.aiMode !== undefined ? p.aiMode : readMode(d)))
  const creative = mode === 'creative'
  const durationSec = Number(ctx.meta.durationSec) || 0
  const durMin = durationSec > 0 ? Math.round(durationSec / 60) : 0

  let system
  let counts = null
  if (kind === 'outline') {
    system = buildOutlinePrompt({ durationSec, creative })
    counts = outlineCounts(durationSec)
  } else if (kind === 'summary') {
    system = buildSummaryPrompt({ durationSec })
    counts = summaryCounts(durationSec)
  } else if (kind === 'advice') {
    system = buildAdvicePrompt()
  } else {
    system = buildQuizPrompt({ count: p.count })
  }

  const maxChars = Number(p.maxChars) > 0 ? Math.floor(Number(p.maxChars)) : MAX_LOG_CHARS
  const user = cutBody(ctx.body, maxChars)
  const maxTokens = MAX_TOKENS[kind]
  const promptVer = promptVerFor(kind)
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
  const cache = computeReviewCacheKey({ file, kind, mode, model: p.model }, d)

  return {
    ok: true,
    kind,
    view: viewOfKind(kind),
    mode,
    creative,
    promptVer,
    file,
    title: ctx.meta.title || '',
    duration: ctx.meta.duration || '',
    durationSec,
    durMin,
    counts,
    quizCount: kind === 'quiz' ? clampQuizCount(p.count) : null,
    meta: ctx.meta,
    system,
    user,
    // 完整 prompt 文本（system + 空行 + user），与 messages 内容一致
    prompt: `${system}\n\n${user}`,
    messages,
    maxTokens,
    chatOptions: { skipPersona: true, enableSearch: false, maxTokens, messages },
    chars: ctx.body.length,
    sentChars: user.length,
    truncated: ctx.body.length > maxChars,
    empty: ctx.body.length === 0,
    real: ctx.real,
    realCount: ctx.real.size,
    cacheable: Boolean(cache && cache.ok && cache.cacheable),
    cacheKey: cache && cache.ok && cache.cacheable ? cache.key : '',
    cachePath: cache && cache.ok && cache.cacheable ? cache.path : '',
    cacheFileName: cache && cache.ok && cache.cacheable ? cache.fileName : '',
  }
}

// ---------- 模型输出解析 / 校验 / 降级（§3.5 / §3.6.3 / §3.7.3 / §3.8.1 / §3.10.1） ----------

function tryParseJsonAny(s) {
  try {
    const v = JSON.parse(s)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

// §3.5.1：去 BOM/空白 → 剥思考段 → 尾 12 个 { 起点 → 直接 parse → 代码围栏 → 首尾花括号切片
function extractJson(raw) {
  let text = String(raw === undefined || raw === null ? '' : raw).replace(/^\uFEFF/, '').trim()
  if (!text) return null

  const strips = [
    /^\s*Thinking Process:[\s\S]*?(?=\{)/i,
    /^\s*思考过程[:：][\s\S]*?(?=\{)/,
    /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi,
  ]
  for (const re of strips) {
    const next = text.replace(re, '').trim()
    if (next) text = next
  }

  if (!/\{\s*$/m.test(text)) {
    const starts = []
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '{') starts.push(i)
    }
    const end = text.lastIndexOf('}')
    if (end > 0) {
      const picked = starts.slice(-12).reverse()
      for (const start of picked) {
        if (start >= end) continue
        try {
          const v = JSON.parse(text.slice(start, end + 1))
          if (v && typeof v === 'object' && !Array.isArray(v)) return v
        } catch {}
      }
    }
  }

  const direct = tryParseJsonAny(text)
  if (direct) return direct

  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  if (fence) {
    const obj = tryParseJsonAny(fence[1].trim())
    if (obj) return obj
  }

  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) {
    const obj = tryParseJsonAny(text.slice(first, last + 1))
    if (obj) return obj
  }
  return null
}

// §3.5.2：被截断的导图 JSON 只补结构不猜内容；字符串感知括号计数 + 尾部 20k 回溯
function repairTruncatedOutlineJson(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw)
  const brIdx = s.indexOf('"branches"')
  if (brIdx < 0) return null
  const arrStart = s.indexOf('[', brIdx + 10)
  if (arrStart < 0) return null

  const closes = []
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = arrStart; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') {
      depth--
      if (ch === '}' && depth === 1) closes.push(i)
    }
  }

  const tryAt = (cut) => {
    const candidate = s.slice(0, cut + 1) + ']}'
    const parsed = extractJson(candidate)
    if (parsed && Array.isArray(parsed.branches) && parsed.branches.length > 0) {
      return { branches: parsed.branches, raw: candidate }
    }
    return null
  }

  if (closes.length) {
    for (let i = closes.length - 1; i >= 0; i--) {
      const r = tryAt(closes[i])
      if (r) return r
    }
    return null
  }
  for (let i = s.length - 1; i >= 0; i--) {
    if (s.length - i > 20000) break
    if (s[i] === '}') {
      const r = tryAt(i)
      if (r) return r
    }
  }
  return null
}

// §3.6.3 / G9：文本截断（标点优先、7 对括号配对、最多 8 轮、尾标点清理后补「…」）
function clampText(v, n) {
  let s = String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim()
  const limit = Number(n) > 0 ? Math.floor(Number(n)) : 0
  if (!limit || s.length <= limit) return s

  const head = s.slice(0, Math.max(0, limit - 1))
  const PUNCT = '。！？；，、：,.;:!?）】」』》”'
  let cut = head
  for (let i = head.length - 1; i >= 0; i--) {
    if (PUNCT.includes(head[i])) {
      cut = head.slice(0, i + 1)
      break
    }
  }

  const PAIRS = [
    ['（', '）'], ['(', ')'], ['「', '」'], ['『', '』'], ['【', '】'], ['《', '》'], ['“', '”'],
  ]
  for (let round = 0; round < 8; round++) {
    let changed = false
    for (const [open, close] of PAIRS) {
      let depth = 0
      let lastOpen = -1
      for (let i = 0; i < cut.length; i++) {
        if (cut[i] === open) { depth++; lastOpen = i }
        else if (cut[i] === close && depth > 0) depth--
      }
      if (depth > 0 && lastOpen >= 0) {
        cut = cut.slice(0, lastOpen)
        changed = true
      }
    }
    if (!changed) break
  }

  cut = cut.replace(/[\s，、,;；:：。.!！?？~～]+$/, '')
  if (!cut) return '…'
  if (cut.endsWith('…')) return cut
  return cut + '…'
}

// 导图时间戳输入门（H5 加固）：非法类型/空白串/负数一律 null
function parseSecValue(n) {
  if (n === undefined || n === null) return null
  if (Array.isArray(n) || typeof n === 'object' || typeof n === 'boolean') return null
  if (typeof n === 'string' && !n.trim()) return null
  let v = Number(n)
  if (Number.isFinite(v)) return v < 0 ? null : v
  if (typeof n === 'string') {
    let s = String(n).trim()
    for (let i = 0; i < 3; i++) {
      const next = s
        .replace(/^[\s\[（(【]+/, '')
        .replace(/[\s\]）)】、,，。;；]+$/, '')
      if (next === s) break
      s = next
    }
    s = s.replace(/：/g, ':')
    const mm = /^(\d{1,3}):(\d{2})(\.(\d+))?$/.exec(s)
    if (mm) return Number(mm[1]) * 60 + Number(mm[2])
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s)
  }
  return null
}

// §3.5.4 + H5：导图专用吸附 —— ±[1,2,5,10,20,30] 后最近邻吸附，只吸附不新增
function snapOutlineSec(n, realInput) {
  const real = realInput instanceof Set ? realInput : new Set(Array.isArray(realInput) ? realInput.map((x) => Number(x)) : [])
  const parsed = parseSecValue(n)
  if (parsed === null) return null
  const v = Math.round(parsed)
  if (real.has(v)) return v
  for (const d of [1, 2, 5, 10, 20, 30]) {
    if (real.has(v - d)) return v - d
    if (real.has(v + d)) return v + d
  }
  if (!real.size) return null
  let best = null
  let bestDist = Infinity
  for (const t of real) {
    const dist = Math.abs(t - v)
    if (dist < bestDist) {
      bestDist = dist
      best = t
    }
  }
  return best
}

// §3.5.5：扩展要点前缀剥离（先括号包裹、再必须带冒号的裸前缀）
const EXT_WRAPPED_RE = /^\s*(?:[【\[（(]\s*(?:AI\s*)?扩\s*展\s*(?:内容|要点|补充)?\s*[】\]）)])\s*[:：]?\s*/
const EXT_BARE_RE = /^\s*(?:AI\s*)?扩\s*展\s*(?:内容|要点|补充)?\s*[:：]\s*/

function stripExtPrefix(text) {
  const src = String(text === undefined || text === null ? '' : text)
  const t = src.replace(EXT_WRAPPED_RE, '').replace(EXT_BARE_RE, '').trim()
  return t || src.trim()
}

// 第104轮补充：扩展要点标记容错（模型可能把 ext 写成字符串/数字，或用 isExt/expand 字段）
function isExtPointFlag(pt) {
  if (!pt || typeof pt !== 'object') return false
  for (const k of ['ext', 'isExt', 'expand', 'extended']) {
    const v = pt[k]
    if (v === true || v === 1 || v === '1') return true
    if (typeof v === 'string' && /^(true|yes|ext|扩展|扩展要点)$/i.test(v.trim())) return true
  }
  return false
}

function hasExtPrefix(text) {
  const s = String(text === undefined || text === null ? '' : text)
  return EXT_WRAPPED_RE.test(s) || EXT_BARE_RE.test(s)
}

// §3.5.5 质量体检（只记日志，不删改）
const OUTLINE_FILLER_RE = /(就是|那会儿|其实|可能也|的话$|对吧|是吧|然后呢|嗯|啊$)/
const OUTLINE_QTAIL_RE = /[吗呢吧呗]$/

function outlineQuality(branches) {
  let total = 0
  let spoken = 0
  const list = Array.isArray(branches) ? branches : []
  for (const b of list) {
    const pts = b && Array.isArray(b.points) ? b.points : []
    for (const p of pts) {
      if (!p || p.ext === true) continue
      const t = String(p.text === undefined || p.text === null ? '' : p.text)
      total++
      const looksSpoken = OUTLINE_FILLER_RE.test(t) || (t.length < 15 && !/[，。；：]/.test(t)) || OUTLINE_QTAIL_RE.test(t)
      if (looksSpoken) spoken++
    }
  }
  return { total, spoken, ratio: total ? spoken / total : 0, warn: total > 0 && spoken / total > 0.5 }
}

// §3.5.5 / 3.5.6：导图分支/要点遍历、三级兜底、扩展剥离、成功对象
function normalizeOutline(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set ? o.real : new Set(Array.isArray(o.real) ? o.real.map((x) => Number(x)) : [])
  const creative = Boolean(o.creative)
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  const minReal = real.size ? Math.min(...real) : null
  const list = Array.isArray(p.branches) ? p.branches : []

  let dropped = 0
  let extCount = 0
  const branches = []

  for (const rawBranch of list) {
    const b = rawBranch && typeof rawBranch === 'object' ? rawBranch : {}
    const bsecFallback = snapOutlineSec(b.sec, real)
    const rawPoints = Array.isArray(b.points) ? b.points : []
    const pts = []

    for (const rawPoint of rawPoints) {
      const pt = rawPoint && typeof rawPoint === 'object' ? rawPoint : {}
      const text = String(pt.text === undefined || pt.text === null ? '' : pt.text).trim().slice(0, 90)
      if (!text) continue
      if (isExtPointFlag(pt) || (creative && hasExtPrefix(text))) {
        const bare = stripExtPrefix(text)
        pts.push({ text: bare || text, ext: true })
        extCount++
        continue
      }
      let sec = snapOutlineSec(pt.sec, real)
      if (sec === null) sec = bsecFallback
      if (sec === null) sec = minReal
      if (sec === null) {
        dropped++
        continue
      }
      pts.push({ text, sec })
    }

    let bsec = snapOutlineSec(b.sec, real)
    if (bsec === null) {
      const firstWithSec = pts.find((x) => x.sec !== undefined && x.sec !== null)
      if (firstWithSec) bsec = firstWithSec.sec
    }
    if (bsec === null) bsec = minReal
    if (bsec === null || !pts.length) {
      dropped++
      continue
    }
    branches.push({
      title: String(b.title === undefined || b.title === null ? '' : b.title).trim().slice(0, 60),
      sec: bsec,
      points: pts,
    })
  }

  if (!branches.length) return { ok: false, error: 'no-valid-branches', dropped, ext: extCount }
  return {
    ok: true,
    title: String(p.title || meta.title || '').trim(),
    duration: meta.duration || '',
    promptVer: OUTLINE_PROMPT_VER,
    branches,
    dropped,
    ext: extCount,
    creative,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

function parseOutline(raw, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set ? o.real : logSecondsSet(o.body !== undefined ? o.body : '')
  let parsed = extractJson(raw)
  if (!parsed || !Array.isArray(parsed.branches)) {
    const repaired = repairTruncatedOutlineJson(raw)
    if (!repaired) return { ok: false, error: 'parse-failed' }
    const parsedFinal = extractJson(repaired.raw)
    parsed = parsedFinal && Array.isArray(parsedFinal.branches)
      ? parsedFinal
      : Object.assign({}, parsed && typeof parsed === 'object' ? parsed : {}, { branches: repaired.branches })
  }
  return normalizeOutline(parsed, Object.assign({}, o, { real, meta }))
}

// §3.10.1 降级草稿：按时间戳切块（最多 6 支、每块前 4 条）
function draftOutlineByTime(input, deps) {
  let log = null
  let meta = null
  if (typeof input === 'string') {
    log = readLogFn(input, deps)
    meta = log ? pickMeta(log, input) : readLogMetaFn(input, deps)
  } else if (input && typeof input === 'object') {
    log = input.log && typeof input.log === 'object' ? input.log : input
    meta = input.meta && typeof input.meta === 'object' ? input.meta : pickMeta(log, input.file || '')
  }
  if (!log) return null
  const transcript = String(log.transcript !== undefined ? log.transcript : (log.body !== undefined ? log.body : ''))
  const rows = []
  for (const line of transcript.split(/\r?\n/)) {
    const m = /^\[(\d{1,3}):(\d{2})\]\s*(.+)$/.exec(line)
    if (m) rows.push({ sec: Number(m[1]) * 60 + Number(m[2]), text: m[3] })
  }
  if (!rows.length) return null
  const CHUNK = Math.max(1, Math.ceil(rows.length / 6))
  const branches = []
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK)
    const head = part[0]
    branches.push({
      title: head.text.slice(0, 22),
      sec: head.sec,
      points: part.slice(0, 4).map((x) => ({ text: x.text.slice(0, 60), sec: x.sec })),
    })
  }
  return {
    ok: true,
    degraded: true,
    creative: false,
    ext: 0,
    title: (meta && meta.title) || '',
    duration: (meta && meta.duration) || '',
    branches,
  }
}

// §3.6.3：通用条目挑选（先验 sec 无回退，再逐字段 clampText；到 max 立即 break）
function pickSec(arr, max, fields, snap) {
  const items = []
  let dropped = 0
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : 0
  if (!Array.isArray(arr) || !limit) return { items, dropped }
  const list = Array.isArray(fields) ? fields : []
  const snapFn = typeof snap === 'function' ? snap : () => null

  for (const it of arr) {
    if (!it || typeof it !== 'object') {
      dropped++
      continue
    }
    const sec = snapFn(it.sec)
    if (sec === null || sec === undefined) {
      dropped++
      continue
    }
    const o = { sec }
    let bad = false
    for (const pair of list) {
      const key = pair && pair[0]
      const lim = pair && pair[1]
      const v = clampText(it[key], lim)
      if (!v) {
        dropped++
        bad = true
        break
      }
      o[key] = v
    }
    if (bad) continue
    items.push(o)
    if (items.length >= limit) break
  }
  return { items, dropped }
}

// §3.6.3：课程总结归一化 / 解析
function normalizeSummary(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set ? o.real : logSecondsSet(o.body !== undefined ? o.body : '')
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  const snap = makeSecSnap(real)

  const headline = clampText(p.headline, 80)
  const outlinePick = pickSec(p.outline, 8, [['text', 60]], snap)
  const conceptsPick = pickSec(p.concepts, 6, [['name', 24], ['what', 80]], snap)
  const emphasisPick = pickSec(p.emphasis, 4, [['text', 72]], snap)
  const pitfallsPick = pickSec(p.pitfalls, 3, [['text', 80]], snap)

  const outline = outlinePick.items
  const concepts = conceptsPick.items
  const emphasis = emphasisPick.items
  const pitfalls = pitfallsPick.items
  const dropped = outlinePick.dropped + conceptsPick.dropped + emphasisPick.dropped + pitfallsPick.dropped

  if (!headline || (!outline.length && !concepts.length)) {
    return { ok: false, error: 'parse-failed', dropped, headline, outline, concepts, emphasis, pitfalls }
  }
  return {
    ok: true,
    title: String(meta.title || o.title || '').slice(0, 60),
    duration: meta.duration || o.duration || '',
    headline,
    outline,
    concepts,
    emphasis,
    pitfalls,
    dropped,
    creative: Boolean(o.creative),
    promptVer: SUMMARY_PROMPT_VER,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

function parseSummary(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed) return { ok: false, error: 'parse-failed' }
  return normalizeSummary(parsed, opts)
}

// §3.7.3：学习建议归一化 / 解析
function normalizeLevel(v) {
  const raw = String(v === undefined || v === null ? '' : v).trim().toLowerCase()
  return raw === 'easy' || raw === 'medium' || raw === 'hard' ? raw : 'medium'
}

function secBrief(arr) {
  if (!Array.isArray(arr)) return []
  return arr.slice(0, 6).map((it) => String(it && it.sec))
}

function normalizeAdvice(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set ? o.real : logSecondsSet(o.body !== undefined ? o.body : '')
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  const snap = makeSecSnap(real)

  const weakPick = pickSec(p.weakSpots, 5, [['point', 92], ['fix', 104]], snap)
  const pathPick = pickSec(p.reviewPath, 5, [['label', 40], ['why', 80]], snap)
  const quizPick = pickSec(p.quiz, 3, [['question', 120], ['answer', 120]], snap)

  const weakSpots = weakPick.items
  const reviewPath = pathPick.items
  const quiz = quizPick.items
  const dropped = weakPick.dropped + pathPick.dropped + quizPick.dropped
  const level = normalizeLevel(p.level)
  const levelWhy = clampText(p.levelWhy, 80)
  const nextStep = clampText(p.nextStep, 72)

  if (!weakSpots.length && !reviewPath.length && !quiz.length) {
    const rawCounts = {
      weak: Array.isArray(p.weakSpots) ? p.weakSpots.length : 0,
      path: Array.isArray(p.reviewPath) ? p.reviewPath.length : 0,
      quiz: Array.isArray(p.quiz) ? p.quiz.length : 0,
    }
    const error = rawCounts.weak + rawCounts.path + rawCounts.quiz > 0 ? 'sec-mismatch' : 'empty-content'
    return {
      ok: false,
      error,
      dropped,
      rawCounts,
      modelSecs: {
        weak: secBrief(p.weakSpots),
        path: secBrief(p.reviewPath),
        quiz: secBrief(p.quiz),
      },
      realSample: Array.from(real).slice(0, 8),
    }
  }
  return {
    ok: true,
    title: String(meta.title || o.title || '').slice(0, 60),
    duration: meta.duration || o.duration || '',
    level,
    levelWhy,
    weakSpots,
    reviewPath,
    quiz,
    nextStep,
    dropped,
    promptVer: ADVICE_PROMPT_VER,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

function parseAdvice(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed) return { ok: false, error: 'parse-failed' }
  return normalizeAdvice(parsed, opts)
}

// §3.8.1：自测题归一化 / 解析
function normalizeQuiz(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  if (!Array.isArray(p.quiz)) return { ok: false, error: 'parse-failed' }
  const real = o.real instanceof Set ? o.real : logSecondsSet(o.body !== undefined ? o.body : '')
  const snap = makeSecSnap(real)
  const n = clampQuizCount(o.count)

  const quiz = []
  let dropped = 0
  for (const it of p.quiz) {
    const question = String(it && it.question !== undefined && it.question !== null ? it.question : '').trim().slice(0, 120)
    const answer = String(it && it.answer !== undefined && it.answer !== null ? it.answer : '').trim().slice(0, 120)
    if (!question || !answer) {
      dropped++
      continue
    }
    const sec = snap(it && it.sec)
    if (sec === null) {
      dropped++
      continue
    }
    quiz.push({ question, answer, sec })
    if (quiz.length >= n) break
  }
  if (!quiz.length) return { ok: false, error: 'parse-failed', dropped }
  return { ok: true, quiz, dropped }
}

function parseQuiz(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed || !Array.isArray(parsed.quiz)) return { ok: false, error: 'parse-failed' }
  return normalizeQuiz(parsed, opts)
}

// ---------- §3.11.6 可再生缓存目标 ----------

const AI_CACHE_DIR_LABELS = Object.freeze({
  'outline-images': '导图位图缓存',
  outlines: '导图结果缓存',
  summaries: '课程总结缓存',
  advices: '学习建议缓存',
})

// 返回四项 AI 可再生缓存目录（含 outline-images），供清理/统计/退出清理复用
function renewableCacheTargets(dataDir, deps) {
  const root = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : resolveDataDir(deps)
  return REVIEW_CACHE_DIRS.map((name) => ({
    name,
    label: AI_CACHE_DIR_LABELS[name] || name,
    dir: path.join(root, name),
  }))
}

module.exports = {
  MAX_LOG_CHARS,
  RETRY_LOG_CHARS,
  CUT_SUFFIX,
  OUTLINE_PROMPT_VER,
  SUMMARY_PROMPT_VER,
  ADVICE_PROMPT_VER,
  MAX_TOKENS,
  CACHE_DIR_BY_KIND,
  REVIEW_CACHE_DIRS,
  normalizeMode,
  normalizeKind,
  viewOfKind,
  promptVerFor,
  clampQuizCount,
  outlineCounts,
  summaryCounts,
  outlineCountLog,
  summaryCountLog,
  cutBody,
  logSecondsSet,
  makeSecSnap,
  validateSource,
  listAllLogs,
  selectLogs,
  loadLogCtx,
  buildOutlinePrompt,
  buildSummaryPrompt,
  buildAdvicePrompt,
  buildQuizPrompt,
  buildRetryMessages,
  sourceHash,
  modelSlug,
  computeReviewCacheKey,
  buildReviewContext,
  // 036 解析/校验/降级纯函数
  extractJson,
  repairTruncatedOutlineJson,
  clampText,
  parseSecValue,
  snapOutlineSec,
  stripExtPrefix,
  outlineQuality,
  normalizeOutline,
  parseOutline,
  draftOutlineByTime,
  pickSec,
  normalizeSummary,
  parseSummary,
  normalizeLevel,
  normalizeAdvice,
  parseAdvice,
  normalizeQuiz,
  parseQuiz,
  AI_CACHE_DIR_LABELS,
  renewableCacheTargets,
}
