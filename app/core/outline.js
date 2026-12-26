'use strict'

// B06 复盘三视图 · 知识导图数据结构与生成
//
// 分层：
// 1) 纯解析 / 归一化 / 树结构函数：不依赖 AI、不依赖文件系统，可脱离 core/ai.js 独立自测；
// 2) 生成编排 generateOutline()：只通过 core/ai.js 暴露的 chat() 调模型（可注入 deps.chat），
//    不实现网络层（B15 负责），不读写缓存 / IPC（B07 负责）。
// 数据形态对齐 B07 规格（paste-035/036）中的 outline DTO：
// { ok:true, title, duration, promptVer:8, branches:[{title,sec,points:[{text,sec}|{text,ext:true}]}], dropped, ext, creative, at }

const path = require('node:path')

const OUTLINE_PROMPT_VER = 10
const OUTLINE_STYLE_VER = 20
const OUTLINE_DEPTH = Object.freeze({ ROOT: 0, BRANCH: 1, POINT: 2 })
const OUTLINE_LIMITS = Object.freeze({
  body: 60000,
  branchTitle: 60,
  pointText: 90,
  maxTokens: 32000,
})

// 032 §3.8.2/§3.8.3 位图缩放常量（zoom 上下界是 0.15~0.5；RASTER_MAX_SCALE=2 仅栅格化导出倍率）
const RASTER_MAX_SCALE = 2
const RASTER_UNIT = 0.5
const RASTER_MIN_K = 0.15
const RASTER_WHEEL_STEP = 1.1
const RASTER_BTN_STEP = 1.25
const OUTLINE_IMAGE_DIR_NAME = 'outline-images'

// 032 §3.8.4 外观（背景 / 字体 / 字号）
const OUTLINE_FONT_SIZE_DEFAULT = 13
const OUTLINE_FONT_SIZE_MIN = 10
const OUTLINE_FONT_SIZE_MAX = 40
const OUTLINE_BG_OPTIONS = Object.freeze(['none', 'dark', 'light', 'paper', 'blue'])
const FONT_STACKS = Object.freeze({
  sans: '"Microsoft YaHei", "PingFang SC", "Helvetica Neue", Arial, sans-serif',
  system: '"Microsoft YaHei", "PingFang SC", "Helvetica Neue", Arial, sans-serif',
  serif: 'SimSun, "Songti SC", "Noto Serif CJK SC", Georgia, serif',
  kai: 'KaiTi, "Kaiti SC", STKaiti, "AR PL UKai CN", serif',
  mono: 'Consolas, "Cascadia Mono", Menlo, monospace',
})
const OUTLINE_FONT_ALIASES = Object.freeze({ sans: 'sans', system: 'sans', mono: 'sans', serif: 'serif', kai: 'kai' })
const BG_STYLES = Object.freeze({
  none: Object.freeze({ bg: '', fg: '' }),
  dark: Object.freeze({ bg: '#1b1c1f', fg: '#e8eaed' }),
  light: Object.freeze({ bg: '#ffffff', fg: '#1b1c1f' }),
  paper: Object.freeze({ bg: '#f0e7d0', fg: '#3a3226' }),
  blue: Object.freeze({ bg: '#d4e4ff', fg: '#1c2b45' }),
})

// 032 §3.8.5 分支配色（浅底 / 深底各 6 色，按 i % 6）
const OUTLINE_BRANCH_COLORS = Object.freeze({
  light: Object.freeze(['#1e5bd6', '#0f8a5f', '#b3541e', '#8a2f8f', '#0d6f96', '#9a6a00']),
  dark: Object.freeze(['#7fa6ff', '#4ecfa0', '#ff9d5c', '#e08bff', '#5ec8e8', '#ffd166']),
})

// 032 §3.12 错误码 → 逐字人话（渲染层 ERR_TEXT 同源）
const ERR_TEXT = Object.freeze({
  'no-file': '没有指定课程日志。',
  'log-not-found': '找不到这节课程的日志文件，可能已被移动或删除。',
  'log-empty': '这节课的日志里没有任何带时间戳的内容，读不出可整理的知识点。可能是转写失败或日志被清空过；重新抓一次这节课的日志再试。',
  'ai-not-configured': '还没配置 AI 模型。到「设置 → API 设置」里填好接口地址与 Key 再试。',
  'ai-failed': '模型调用失败（可能是额度用尽或网络不通）。稍后重试，或换一个模型。',
  'parse-failed': '模型返回的内容没能解析成可用结果。重试一次通常就好了。',
  'offline-mode': '当前是「离线模式」，不会调用模型。到「设置 → AI 设置」切到标准或创造模式。',
  'sec-mismatch': '模型给的时间点在转写稿里找不到对应位置（时间戳偏差太大，条目全被判无出处）。重试一次通常就好；仍不行就换一个模型。',
  'empty-content': '模型这次没给出可用条目（回了空内容）。重试一次，或到「设置 → API 设置」换一个模型。',
  aborted: '已取消生成。',
  'zero-size': '画布尺寸取不到（面板可能还没显示完），重试一次即可。',
  busy: '上一次生成还没结束，请稍等几秒。',
})

// 032 §3.7 / §0.2 三视图共用文案与视图常量
const REVIEW_VIEWS = Object.freeze(['map', 'summary', 'advice'])
const REVIEW_VIEW_HINTS = Object.freeze({
  map: '按「主题 → 要点」重组，要点带时间戳，点击跳转视频对应时刻',
  summary: '一页纸复习卡：主旨 / 框架 / 概念 / 强调 / 易错',
  advice: '诊断式建议：难度、易错点、复习顺序、自测题，不同于总结',
})
const REVIEW_BUILD_LABELS = Object.freeze({ map: '生成导图', summary: '生成总结', advice: '生成建议' })
const REVIEW_START_HINTS = Object.freeze({
  map: '点右上角「生成导图」开始生成（约需 30~90 秒）',
  summary: '点右上角「生成总结」开始生成（约 30~90 秒）',
  advice: '点右上角「生成建议」开始生成（约 30~90 秒）',
})
const REVIEW_NO_LOG_HINT = '还没有课程日志或本地转写，先去「课程日志」抓一节、或用「识别视频音频」转一份。'
const REVIEW_NO_LOG_IN_PANE = '还没有课程日志。先到「课程日志」里抓一节，再回来。'
const REVIEW_LOCK_COPY = Object.freeze({
  hint: '还不能生成导图：还没有配置模型',
  lead: '知识导图需要模型来重新组织课程内容，所以必须先配置对话模型。',
  sub: '配置位置：设置 → API 设置（填好接口地址、模型名与 Key 后回来即可生成）',
  action: '去设置里配置',
})

const FILLER_RE = /(就是|那会儿|其实|可能也|的话$|对吧|是吧|然后呢|嗯|啊$)/
const Q_TAIL_RE = /[吗呢吧呗]$/
const TS_IN_TEXT_RE = /[\[(（【]\s*\d{1,3}:\d{2}\s*[\])）】]/g
const TAIL_PUNCT_RE = /[。，；：！？,.;:!?~～…]+$/

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function errText(err) {
  if (!err) return '未知错误'
  return String(err && err.message ? err.message : err)
}

// 日志注入约定与 core/store.js / main.js 的 appendAppLog(moduleName, text) 一致
function writeLog(log, moduleName, text) {
  if (typeof log !== 'function') return
  try { log(moduleName, text) } catch {}
}

// 兼容真实 B02/B15 chat() 返回字符串，以及占位实现返回 {ok:false,error}
function coerceChatText(res) {
  if (typeof res === 'string') return res
  if (res === null || res === undefined) return ''
  if (typeof res === 'object') {
    if (res.ok === false) throw new Error(String(res.error || 'AI 调用失败'))
    for (const key of ['reply', 'content', 'text', 'data']) {
      if (typeof res[key] === 'string') return res[key]
    }
  }
  return String(res)
}

function defaultChat() {
  try {
    const ai = require('./ai')
    return ai && typeof ai.chat === 'function' ? ai.chat : null
  } catch {
    return null
  }
}

function tryParseObject(s) {
  try {
    const v = JSON.parse(s)
    return isPlainObject(v) ? v : null
  } catch {
    return null
  }
}

// 三级解析：去思考段 + 从后往前 12 个 { 起点 → 直接 parse → 代码围栏 → 首尾花括号切片
function extractJson(raw) {
  let text = String(raw === null || raw === undefined ? '' : raw).replace(/^\uFEFF/, '').trim()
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
        const obj = tryParseObject(text.slice(start, end + 1))
        if (obj) return obj
      }
    }
  }

  const direct = tryParseObject(text)
  if (direct) return direct

  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  if (fence) {
    const obj = tryParseObject(fence[1].trim())
    if (obj) return obj
  }

  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) {
    const obj = tryParseObject(text.slice(first, last + 1))
    if (obj) return obj
  }

  return null
}

// 导图输出被截断时的结构修复：只补结构，不猜内容
function repairTruncatedOutlineJson(raw) {
  const s = String(raw === null || raw === undefined ? '' : raw)
  const brIdx = s.indexOf('"branches"')
  if (brIdx < 0) return null
  const arrStart = s.indexOf('[', brIdx)
  if (arrStart < 0) return null

  let inStr = false
  let esc = false
  let depth = 0
  const closes = []
  for (let i = arrStart; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '[' || ch === '{') { depth++; continue }
    if (ch === ']' || ch === '}') {
      depth--
      if (ch === '}' && depth === 1) closes.push(i)
      continue
    }
  }

  if (!closes.length) {
    for (let i = s.length - 1; i >= 0 && s.length - i <= 20000; i--) {
      if (s[i] !== '}') continue
      const candidate = s.slice(0, i + 1) + ']}'
      const p = extractJson(candidate)
      if (p && Array.isArray(p.branches) && p.branches.length > 0) {
        return { branches: p.branches, raw: candidate }
      }
    }
    return null
  }

  for (let k = closes.length - 1; k >= 0; k--) {
    const cut = closes[k]
    const candidate = s.slice(0, cut + 1) + ']}'
    const p = extractJson(candidate)
    if (p && Array.isArray(p.branches) && p.branches.length > 0) {
      return { branches: p.branches, raw: candidate }
    }
  }
  return null
}

// 原文真实时间戳集合：只认行首 [mm:ss]（1~3 位分钟 + 两位秒）
function logSecondsSet(body) {
  const real = new Set()
  const lines = String(body === null || body === undefined ? '' : body).split(/\r?\n/)
  for (const line of lines) {
    const m = /^\[(\d{1,3}):(\d{2})\]/.exec(line)
    if (m) real.add(Number(m[1]) * 60 + Number(m[2]))
  }
  return real
}

function toRealSet(real) {
  if (real instanceof Set) return real
  if (Array.isArray(real)) {
    const set = new Set()
    for (const x of real) {
      const n = Number(x)
      if (Number.isFinite(n)) set.add(n)
    }
    return set
  }
  if (typeof real === 'string') return logSecondsSet(real)
  return new Set()
}

// 时间戳输入门与解析（H5 加固：null/undefined/对象/数组/布尔/空白串/负数一律 null）
function parseSecValue(n) {
  if (n === null || n === undefined) return null
  if (Array.isArray(n) || typeof n === 'object' || typeof n === 'boolean') return null
  if (typeof n === 'string' && !n.trim()) return null

  let v = Number(n)
  if (Number.isFinite(v) && v < 0) return null

  if (!Number.isFinite(v) && typeof n === 'string') {
    let s = String(n).trim()
    for (let round = 0; round < 3; round++) {
      const next = s.replace(/^[\s\[（(【]+/, '').replace(/[\s\]）)】、,，。;；]+$/, '')
      if (next === s) break
      s = next
    }
    s = s.replace(/：/g, ':')
    const m = /^(\d{1,3}):(\d{2})(\.(\d+))?$/.exec(s)
    if (m) v = Number(m[1]) * 60 + Number(m[2])
    else if (/^\d+(\.\d+)?$/.test(s)) v = Number(s)
  }

  if (!Number.isFinite(v)) return null
  return v
}

// 严格版时间戳解析（课程总结 / 学习建议 / 重出题共用）：±30s 由近到远，不做最近邻吸附
function makeSecSnap(real) {
  const set = toRealSet(real)
  return function snapStrict(n) {
    const parsed = parseSecValue(n)
    if (parsed === null) return null
    const v = Math.round(parsed)
    if (set.has(v)) return v
    for (let d = 1; d <= 30; d++) {
      if (set.has(v - d)) return v - d
      if (set.has(v + d)) return v + d
    }
    return null
  }
}

// 导图专用时间戳吸附：±[1,2,5,10,20,30] 后最近邻吸附；只吸附、不新增
function snapOutlineSec(n, real) {
  const set = toRealSet(real)
  const parsed = parseSecValue(n)
  if (parsed === null) return null
  const v = parsed
  if (set.has(v)) return v
  for (const d of [1, 2, 5, 10, 20, 30]) {
    if (set.has(v - d)) return v - d
    if (set.has(v + d)) return v + d
  }
  if (!set.size) return null
  let best = null
  let bestDist = Infinity
  for (const t of set) {
    const dist = Math.abs(t - v)
    if (dist < bestDist) {
      bestDist = dist
      best = t
    }
  }
  return best
}

function cutBody(body, limit) {
  const s = String(body === null || body === undefined ? '' : body)
  const lim = Number(limit) > 0 ? Number(limit) : OUTLINE_LIMITS.body
  return s.length > lim ? s.slice(0, lim) + '\n…（后略）' : s
}

// 文本截断：优先切在标点外侧、括号成对才停、切过补「…」
function clampText(v, n) {
  const limit = Number(n) > 0 ? Math.floor(Number(n)) : 0
  let s = String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim()
  if (!limit || s.length <= limit) return s

  const budget = Math.max(1, limit - 1)
  let cut = s.slice(0, budget)

  const isPunct = (ch) => /[。！？；，、.!?;,\s]/.test(ch)
  for (let i = cut.length - 1; i >= 0; i--) {
    if (isPunct(cut[i]) && i >= Math.floor(budget * 0.5)) {
      cut = cut.slice(0, i)
      break
    }
  }

  const pairs = [
    ['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['{', '}'], ['《', '》'], ['「', '」'],
  ]
  for (let round = 0; round < 8; round++) {
    let changed = false
    for (const [open, close] of pairs) {
      let depth = 0
      let lastOpen = -1
      for (let i = 0; i < cut.length; i++) {
        const ch = cut[i]
        if (ch === open) { depth++; lastOpen = i }
        else if (ch === close && depth > 0) depth--
      }
      if (depth > 0 && lastOpen >= 0) {
        cut = cut.slice(0, lastOpen)
        changed = true
      }
    }
    if (!changed) break
  }

  cut = cut.replace(/[\s，、,;；:：]+$/, '').replace(/[。.]+$/, '').replace(/…+$/, '')
  return cut + '…'
}

// 扩展要点前缀剥离：先括号包裹，再必须带冒号的裸前缀（避免误伤「扩展性很好」）
const EXT_WRAPPED_RE = /^\s*(?:[【\[（(]\s*(?:AI\s*)?扩\s*展\s*(?:内容|要点|补充)?\s*[】\]）)])\s*[:：]?\s*/
const EXT_BARE_RE = /^\s*(?:AI\s*)?扩\s*展\s*(?:内容|要点|补充)?\s*[:：]\s*/

function stripExtPrefix(text) {
  const src = String(text === null || text === undefined ? '' : text)
  let t = src.replace(EXT_WRAPPED_RE, '')
  t = t.replace(EXT_BARE_RE, '')
  t = t.trim()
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
  const s = String(text === null || text === undefined ? '' : text)
  return EXT_WRAPPED_RE.test(s) || EXT_BARE_RE.test(s)
}

function stripTailPunct(s) {
  let t = String(s === null || s === undefined ? '' : s).trim()
  for (let round = 0; round < 5; round++) {
    const next = t.replace(TAIL_PUNCT_RE, '').trim()
    if (next === t) break
    t = next
  }
  return t
}

function stripTimestamps(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(TS_IN_TEXT_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

// 将已解析对象归一为导图 DTO（不抛异常；无有效分支时返回 {ok:false,error}）
function normalizeOutline(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set
    ? o.real
    : toRealSet(o.real !== undefined ? o.real : (o.body !== undefined ? o.body : ''))
  const creative = Boolean(o.creative)
  const safe = isPlainObject(parsed) ? parsed : {}
  const list = Array.isArray(safe.branches) ? safe.branches : []
  const minReal = real.size ? Math.min(...real) : null

  let dropped = 0
  let extCount = 0
  const branches = []

  for (const rawBranch of list) {
    const b = rawBranch && typeof rawBranch === 'object' ? rawBranch : {}
    const bsecFallback = snapOutlineSec(b.sec, real)
    const rawPoints = Array.isArray(b.points) ? b.points : []
    const pts = []

    for (const rawPoint of rawPoints) {
      const p = rawPoint && typeof rawPoint === 'object' ? rawPoint : {}
      const text = String(p.text === null || p.text === undefined ? '' : p.text)
        .trim()
        .slice(0, OUTLINE_LIMITS.pointText)
      if (!text) continue

      if (isExtPointFlag(p) || (creative && hasExtPrefix(text))) {
        const bare = stripExtPrefix(text)
        pts.push({ text: bare || text, ext: true })
        extCount++
        continue
      }

      let sec = snapOutlineSec(p.sec, real)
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
      const firstWithSec = pts.find((p) => p.sec !== undefined && p.sec !== null)
      if (firstWithSec) bsec = firstWithSec.sec
    }
    if (bsec === null) bsec = minReal
    if (bsec === null || !pts.length) {
      dropped++
      continue
    }

    branches.push({
      title: String(b.title === null || b.title === undefined ? '' : b.title)
        .trim()
        .slice(0, OUTLINE_LIMITS.branchTitle),
      sec: bsec,
      points: pts,
    })
  }

  if (!branches.length) {
    return { ok: false, error: 'no-valid-branches', dropped, ext: extCount }
  }

  const title = String(safe.title || meta.title || '').trim()
  return {
    ok: true,
    title,
    duration: meta.duration || '',
    promptVer: OUTLINE_PROMPT_VER,
    branches,
    dropped,
    ext: extCount,
    creative,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

// 解析 AI 原始输出 → 导图 DTO（含截断修复）；不调 AI
function parseOutline(raw, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = o.real instanceof Set
    ? o.real
    : toRealSet(o.real !== undefined ? o.real : (o.body !== undefined ? o.body : ''))

  let parsed = extractJson(raw)
  if (!parsed || !Array.isArray(parsed.branches)) {
    const repaired = repairTruncatedOutlineJson(raw)
    if (!repaired) return { ok: false, error: 'parse-failed' }
    writeLog(o.log, 'outline', `JSON 被截断，已修复出 ${repaired.branches.length} 个完整分支`)
    const parsedFinal = extractJson(repaired.raw)
    if (parsedFinal && Array.isArray(parsedFinal.branches)) parsed = parsedFinal
    else parsed = Object.assign({}, isPlainObject(parsed) ? parsed : {}, { branches: repaired.branches })
  }
  return normalizeOutline(parsed, Object.assign({}, o, { real, meta }))
}

// 质量体检（只记日志，不删改内容）
function outlineQuality(branches) {
  let total = 0
  let spoken = 0
  const list = Array.isArray(branches) ? branches : []
  for (const b of list) {
    const pts = b && Array.isArray(b.points) ? b.points : []
    for (const p of pts) {
      if (!p || p.ext === true) continue
      const t = String(p.text || '')
      total++
      const looksSpoken = FILLER_RE.test(t) || (t.length < 15 && !/[，。；：]/.test(t)) || Q_TAIL_RE.test(t)
      if (looksSpoken) spoken++
    }
  }
  return { total, spoken, ratio: total ? spoken / total : 0, warn: total > 0 && spoken / total > 0.5 }
}

// 离线 / 降级草稿：按时间戳切块（最多 6 支、每块最多 4 条要点）
function draftOutlineByTime(log) {
  if (!log || typeof log !== 'object') return null
  const mergedMeta = log.meta && typeof log.meta === 'object'
    ? Object.assign({}, log.meta, log)
    : log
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
    title: mergedMeta.title || '',
    duration: mergedMeta.duration || '',
    branches,
  }
}

function outlineStats(data) {
  const d = data && typeof data === 'object' ? data : {}
  const branches = Array.isArray(d.branches) ? d.branches : []
  let pointCount = 0
  let extCount = 0
  let maxDepth = branches.length ? OUTLINE_DEPTH.BRANCH : OUTLINE_DEPTH.ROOT
  for (const b of branches) {
    const pts = b && Array.isArray(b.points) ? b.points : []
    if (pts.length) maxDepth = OUTLINE_DEPTH.POINT
    pointCount += pts.length
    for (const p of pts) if (p && p.ext === true) extCount++
  }
  return { branchCount: branches.length, pointCount, extCount, maxDepth }
}

// 导图 DTO → 渲染树（根 0 / 分支 1 / 要点 2；分支左右交替；要点带 isExt 与剥离时间戳后的文本）
function toOutlineTree(data) {
  const safe = data && typeof data === 'object' ? data : {}
  const branches = Array.isArray(safe.branches) ? safe.branches : []
  let pointCount = 0
  let extCount = 0

  const children = branches.map((rawBranch, i) => {
    const b = rawBranch && typeof rawBranch === 'object' ? rawBranch : {}
    const points = Array.isArray(b.points) ? b.points : []
    const kids = points.map((rawPoint, j) => {
      const p = rawPoint && typeof rawPoint === 'object' ? rawPoint : {}
      const isExt = p.ext === true
      pointCount++
      if (isExt) extCount++
      const rawText = stripTimestamps(p.text)
      const secNum = Number(p.sec)
      return {
        id: `p${i}_${j}`,
        depth: OUTLINE_DEPTH.POINT,
        topic: (isExt ? '创 ' : '') + stripTailPunct(rawText),
        text: rawText,
        isExt,
        sec: isExt || !Number.isFinite(secNum) ? null : secNum,
        children: [],
      }
    })
    const branchSec = Number(b.sec)
    return {
      id: `b${i}`,
      depth: OUTLINE_DEPTH.BRANCH,
      topic: stripTailPunct(b.title),
      sec: Number.isFinite(branchSec) ? branchSec : null,
      direction: i % 2 === 1 ? 'left' : 'right',
      children: kids,
    }
  })

  const root = {
    id: 'root',
    depth: OUTLINE_DEPTH.ROOT,
    topic: stripTailPunct(safe.title || '知识导图'),
    children,
  }
  const stats = outlineStats(safe)
  return { root, stats }
}

function outlinePromptBands(durationSec) {
  const durMin = Math.round((Number(durationSec) || 0) / 60)
  let brLo
  let brHi
  let ptLo
  let ptHi
  if (durMin > 60) { brLo = 9; brHi = 14; ptLo = 3; ptHi = 5 }
  else if (durMin > 30) { brLo = 7; brHi = 11; ptLo = 3; ptHi = 5 }
  else if (durMin > 10) { brLo = 5; brHi = 8; ptLo = 3; ptHi = 6 }
  else if (durMin > 0) { brLo = 4; brHi = 6; ptLo = 3; ptHi = 6 }
  else { brLo = 4; brHi = 7; ptLo = 3; ptHi = 6 }
  return { durMin, brLo, brHi, ptLo, ptHi }
}

function buildOutlinePrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const { durMin, brLo, brHi, ptLo, ptHi } = outlinePromptBands(o.durationSec)
  const PROMPT = [
    '你在帮大学生把一节网课的逐句转写整理成「复习用」的知识导图。',
    '',
    '【最重要】直接输出 JSON，不要输出任何思考过程、分析、前言或解释。',
    '你的回答第一个字符必须是 { ，最后一个字符必须是 } 。',
    '',
    `这份转写来自一段约 ${durMin || '若干'} 分钟的视频，信息量较大。`,
    '',
    '要求：',
    '0. 总标题：通读整篇后为视频拟一个总标题（15~30 字），概括全篇主旨，不能复述开头一句，不能照抄文件名。示例：「OPPO 影像产品经理访谈：拍人战略与工程取舍」优于「[视频播客]什么是…」。该标题显示在导图正中心。',
    `1. 分支：分支数量由材料实际包含的独立话题数决定；本份约 ${durMin || 30} 分钟，通常落在 ${brLo}~${brHi} 个的量级，但不是硬性要求。话题少就少分，不为凑数硬拆；不把同一件事拆开，不为省事合并不同主题；长视频多个独立话题要分别成支。每个分支标题一句话说清「这一块在讲什么」，不超过 18 字。`,
    `2. 要点数量：每支要点数由该块内容实际密度决定，不要平均分配；内容密的块可多写，最多 ${ptHi + 2} 条；一句话讲完的块写 2~3 条即可；不同分支要点数应当不同，全一样说明机械均分。不为凑数拆句，也不为整齐把两条不同结论并成一条。`,
    '   要点必须是提炼后的结论/知识点，不是原文原话照抄；口语的啰嗦、残缺、转写错误要总结成一句可复习的结论。',
    '   2c. 精炼与长度均衡（v1.17.2）：每条要点先提炼成 12~30 字的完整结论，避免过短碎片（≤8 字）与超长句（>36 字）；同一分支下各条要点字数尽量接近（差距不超过 8 字），这样导图末级文本框宽度才均衡；每个分支的要点数按内容密度控制在 2~5 条（不超过上限），不为凑数硬拆、不遗漏关键结论。',
    '   正反例：✗「他其实就是对手机的相机的APP负责」✓「影像产品经理负责相机 App 的整体成像效果」；✗「NPS其实观众朋友们可能应该有些购买了手机的」✓「用户净推荐值(NPS)是衡量影像口碑的核心指标」。',
    '   2b. 每个要点要包含具体信息（谁/做了什么/为什么/结论是什么），不要空话，也不要沿用口语碎片。',
    '3. 时间戳：每个分支、每个要点都带时间戳，但只放 sec 字段；sec 是纯秒数整数（如 217），不是 [03:37] 字符串。',
    '   绝对不要把时间戳写进 text 正文；反例 {"text":"…。[00:37]","sec":37}，正例 {"text":"…","sec":37}。',
    '   时间戳指向「这条结论依据的那几句出现在哪」，不必与原文逐字对应（结论是提炼的）；只要那附近确实在讲这件事。sec 必须落在原文真实存在的时间点，不凭感觉编。',
    '4. 输出 schema：只输出 JSON，不解释、不代码围栏：',
    '   {"title":"通读全文后拟定的总标题","branches":[{"title":"分支名","sec":秒数,"points":[{"text":"要点","sec":秒数}]}]}',
    '5. 时间戳必须原文真实存在，不编造；找不到出处的要点直接不要写。',
    '6. 末尾标点：分支标题与要点正文末尾一律不加标点（句号、逗号、分号、感叹号）；中间标点正常保留（顿号等）。',
    '',
    '【结构规格（按下列判据生成，不要凭感觉）】',
    `A. 规模由材料决定，不是固定值：约 ${durMin || 30} 分钟，按上方分支/要点区间执行；各分支要点数不要一律相等；一支若只想得出 1 个要点，说明不是独立分支，应并入相邻分支。`,
    'B. 层级只允许两层：分支＝一类并列知识块；要点＝该块内具体结论。禁止把分支写成完整句子/一段摘要（分支是标题，≤18 字）；禁止要点里套 1) 2) 3) 子列表。',
    'C. 关系排序：前置依赖（不先懂 A 就不懂 B）→ 分支按依赖排，先修在前；并列分类 → 按讲课先后排；对比/易混（A 和 B 解决同类问题但方法不同）→ 单独成支。',
    'D. 溯源：每条要点时间戳指向依据句位置；材料没讲的不要写；若全图 30% 以上要点找不到出处，说明你在编，重新提炼，不要硬凑。',
    'E. 表述：要点是读完能记住的结论，不是老师原话；每条自问「能不能当考试前复习的一句话」，答不上就重写。',
  ]
  if (o.creative) {
    PROMPT.push(
      '',
      '【创造模式附加要求（硬性，必须执行）】',
      '每个分支下必须额外补充 1~2 条「这节课没讲、但相关」的扩展要点，每个分支都要有，一条不能少，这是硬性要求。',
      '扩展写通识性背景、延伸或对比，不编造具体数字和引文。',
      '扩展要点必须写成 {"text":"扩展内容","ext":true}：ext 为布尔值 true，且不带 sec 字段（它不来自原文）。',
      '上面规则 5 与结构规格 D 的「找不到出处就不要写 / 材料没讲的不要写」只适用于带 sec 的原文要点；带 "ext":true 的扩展要点本来就不来自原文，不受该条限制，必须照写并省略 sec。',
      '创造模式的输出 schema（points 里普通要点与扩展要点并列，示例）：',
      '{"title":"通读全文后拟定的总标题","branches":[{"title":"分支名","sec":0,"points":[{"text":"原文要点","sec":0},{"text":"扩展要点","ext":true}]}]}',
      '每个分支的 points 数组里：先写带 sec 的原文要点，之后再写 1~2 条只含 text 与 "ext":true 的扩展要点。',
      '扩展要点 text 直接写内容本身，不要以「扩展」「扩展：」「AI 扩展」等任何前缀开头。',
    )
  }
  PROMPT.push('', '【这一节的逐句转写】')
  return PROMPT.join('\n')
}

// 生成编排：调 AI（core/ai.js chat 或注入 deps.chat）→ 解析校验 → 失败退草稿
async function generateOutline(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const body = String(o.transcript !== undefined ? o.transcript : (o.body !== undefined ? o.body : ''))
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const mode = o.mode === 'creative' ? 'creative' : o.mode === 'offline' ? 'offline' : 'standard'
  const creative = mode === 'creative'
  const log = typeof o.log === 'function' ? o.log : null
  const fileName = o.fileName || meta.file || (o.file ? path.basename(String(o.file)) : '')

  if (mode === 'offline') {
    const draft = draftOutlineByTime({ transcript: body, meta })
    if (!draft) return { ok: false, error: 'log-empty' }
    draft.offline = true
    draft.creative = false
    draft.ext = 0
    return draft
  }

  const fallbackDraft = (reason) => {
    const draft = draftOutlineByTime({ transcript: body, meta })
    const out = draft || { ok: false, error: 'log-empty' }
    out.degraded = true
    out.creative = creative
    if (out.ok) out.ext = 0
    if (reason !== undefined && reason !== null) out.degradeReason = String(reason).slice(0, 200)
    return out
  }

  const bands = outlinePromptBands(meta.durationSec)
  writeLog(log, 'outline', `按时长定分支数：${bands.durMin}min → ${bands.brLo}~${bands.brHi} 分支 / 每支 ${bands.ptLo}~${bands.ptHi} 要点`)

  const chatFn = typeof o.chat === 'function' ? o.chat : defaultChat()
  if (!chatFn) return fallbackDraft('AI 调用接口不可用')

  let raw = ''
  try {
    const res = await chatFn({
      skipPersona: true,
      enableSearch: false,
      maxTokens: OUTLINE_LIMITS.maxTokens,
      messages: [
        { role: 'system', content: buildOutlinePrompt({ durationSec: meta.durationSec, creative }) },
        { role: 'user', content: cutBody(body, OUTLINE_LIMITS.body) },
      ],
    })
    raw = coerceChatText(res)
  } catch (err) {
    const msg = errText(err)
    writeLog(log, 'outline', `模型调用失败，退成结构草稿：${msg.slice(0, 120)}`)
    return fallbackDraft(msg)
  }

  const real = logSecondsSet(body)
  let out = parseOutline(raw, { real, meta, creative, log })
  if (!out.ok) {
    if (out.error === 'no-valid-branches') {
      writeLog(log, 'outline', '有效分支为 0（时间戳全无出处），退成结构草稿')
      return fallbackDraft('模型输出没有可用的时间戳，已退成按时间切分的草稿')
    }
    writeLog(log, 'outline', `JSON 解析失败，退成结构草稿。模型原始输出前 300 字：${String(raw).slice(0, 300)}`)
    return fallbackDraft('模型输出解析失败，已退成按时间切分的草稿')
  }

  // 第104轮补充：创造模式首轮没有任何扩展要点（ext=0）时，用同一材料追加一次强指令重试
  if (creative && out.ok && !(Number(out.ext) > 0)) {
    try {
      const retrySystem = buildOutlinePrompt({ durationSec: meta.durationSec, creative }) + '\n\n【纠正上次输出】上一次生成的 JSON 里没有任何带 "ext":true 的扩展要点，这是错误的。请重新输出完整 JSON：保留原有分支与带 sec 的原文要点，并在每个分支的 points 数组里再补 1~2 条 {"text":"…","ext":true}（ext 必须是布尔 true、不带 sec，内容为这节课没讲但相关的通识/延伸/对比）；每个分支都必须有。只输出 JSON，不要解释。'
      writeLog(log, 'outline', '创造模式首轮未输出扩展要点（扩展=0），自动追加一次强指令重试')
      const res2 = await chatFn({
        skipPersona: true,
        enableSearch: false,
        maxTokens: OUTLINE_LIMITS.maxTokens,
        messages: [
          { role: 'system', content: retrySystem },
          { role: 'user', content: cutBody(body, OUTLINE_LIMITS.body) },
        ],
      })
      const raw2 = coerceChatText(res2)
      const out2 = parseOutline(raw2, { real, meta, creative, log })
      if (out2 && out2.ok && Number(out2.ext) > 0) out = out2
      writeLog(log, 'outline', `创造模式重试完成：分支=${out2 && out2.branches ? out2.branches.length : 0} 扩展=${out2 && out2.ext ? out2.ext : 0}`)
    } catch (err2) {
      writeLog(log, 'outline', `创造模式重试扩展要点失败（保留首轮结果）：${errText(err2).slice(0, 120)}`)
    }
  }

  const q = outlineQuality(out.branches)
  if (q.warn) {
    writeLog(log, 'outline', `⚠ 要点疑似照抄原话：${q.spoken}/${q.total} 条像口语碎片（应为提炼后的结论）`)
  }
  writeLog(log, 'outline', `生成完成 分支=${out.branches.length} 丢弃无出处=${out.dropped} 扩展=${out.ext} 创造模式=${creative} file=${fileName}`)
  return out
}

// ---------- 032：错误码文案 / 版本与缓存键绑定 / 外观 / 位图视口模型 / 导出契约 ----------

function reviewErrText(code) {
  const k = String(code === null || code === undefined ? '' : code)
  if (Object.prototype.hasOwnProperty.call(ERR_TEXT, k)) return ERR_TEXT[k]
  return '生成失败（原因代码：' + (k || '未知') + '）。可以重试一次；如果反复失败，请把这段提示连同日志目录里的 app.log 一起反馈。'
}

// promptVer 缺失只认 undefined/null；0 是合法版本号
function promptVerCompatible(cachedVer, expectedVer) {
  if (cachedVer === undefined || cachedVer === null) return false
  if (expectedVer === undefined || expectedVer === null) return false
  return Number(cachedVer) === Number(expectedVer)
}

function outlineBaseName(file) {
  const s = String(file === null || file === undefined ? '' : file)
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  const base = idx >= 0 ? s.slice(idx + 1) : s
  return base.replace(/\.md$/i, '')
}

function sanitizeOutlineCacheKey(key) {
  return String(key === null || key === undefined ? '' : key)
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 180)
}

// 032 §3.8.4 readFontSize：非有限或 <=0 → 13；否则四舍五入并夹到 [10,40]
function clampFontSize(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return OUTLINE_FONT_SIZE_DEFAULT
  return Math.min(OUTLINE_FONT_SIZE_MAX, Math.max(OUTLINE_FONT_SIZE_MIN, Math.round(n)))
}

function outlineFontStack(font) {
  const key = OUTLINE_FONT_ALIASES[font] || 'sans'
  return FONT_STACKS[key]
}

function resolveOutlineBg(bg, theme) {
  const key = OUTLINE_BG_OPTIONS.includes(bg) ? bg : 'none'
  if (key === 'none') return theme === 'light' ? '#ffffff' : '#1b1c1f'
  return BG_STYLES[key].bg
}

// 032 §3.8.4 / N19 加固：非法 JSON / 非法字体 / 越界字号 / 非法背景全部白名单回落
function normalizeOutlineLook(input) {
  let j = input
  if (typeof j === 'string') {
    try { j = JSON.parse(j) } catch { j = null }
  }
  const src = j && typeof j === 'object' ? j : {}
  const bg = OUTLINE_BG_OPTIONS.includes(src.bg) ? src.bg : 'none'
  const font = OUTLINE_FONT_ALIASES[src.font] || 'sans'
  const n = Number(src.size)
  const size = Number.isFinite(n) && n >= OUTLINE_FONT_SIZE_MIN && n <= OUTLINE_FONT_SIZE_MAX
    ? Math.round(n)
    : OUTLINE_FONT_SIZE_DEFAULT
  return { bg, font, size }
}

// 032 §3.8.5 rasterCacheKey 逐字 10 段：v{promptVer}__s{styleVer}__mode__theme__mdl__ext__look__font__{size}px__base
// OUTLINE_PROMPT_VER / OUTLINE_STYLE_VER 任一变化都会使旧位图缓存键失效。
// 033 §3.16 边界：promptVer 取不到（undefined/null/非数值）→ 键前缀 v0（与 window.__outlinePromptVer || 0 一致）
function buildRasterCacheKey(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const rawVer = o.promptVer
  const promptVer = rawVer === undefined || rawVer === null || rawVer === '' || !Number.isFinite(Number(rawVer))
    ? 0
    : Number(rawVer)
  const styleVer = o.styleVer === undefined || o.styleVer === null ? OUTLINE_STYLE_VER : o.styleVer
  const mode = o.mode === 'offline' || o.mode === 'creative' || o.mode === 'standard' ? o.mode : 'standard'
  const theme = o.theme === 'light' ? 'light' : 'dark'
  const model = String(o.model === null || o.model === undefined ? '' : o.model).trim().slice(0, 24)
  const ext = `${o.extColor || 'accent'}:${o.extFont || 'same'}:${o.extFontSize || 'same'}`
  const look = o.look || 'none'
  const font = o.font || 'system'
  const size = clampFontSize(o.fontSize)
  const base = outlineBaseName(o.file)
  const parts = [
    'v' + promptVer,
    's' + styleVer,
    mode,
    theme,
    model,
    ext,
    look,
    font,
    size + 'px',
    base,
  ]
  return parts.join('__').replace(/[\\/:*?"<>|]/g, '_').slice(0, 170)
}

function rasterFitK(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const cw = Number(o.cw) || 0
  const ch = Number(o.ch) || 0
  const nw = Number(o.nw) || 0
  const nh = Number(o.nh) || 0
  const measurable = o.measurable === undefined ? (cw > 16 && ch > 16) : Boolean(o.measurable)
  if (!measurable || nw <= 0 || nh <= 0) return RASTER_MIN_K
  const kW = (cw - 16) / nw
  const kH = (ch - 16) / nh
  return Math.min(RASTER_UNIT, Math.min(kW, kH))
}

function rasterStartK(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const cw = Number(o.cw) || 0
  const ch = Number(o.ch) || 0
  const measurable = o.measurable === undefined ? (cw > 16 && ch > 16) : Boolean(o.measurable)
  return measurable ? RASTER_UNIT : RASTER_MIN_K
}

function rasterLayout(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const cw = Number(o.cw) || 0
  const ch = Number(o.ch) || 0
  const nw = Number(o.nw) || 0
  const nh = Number(o.nh) || 0
  const k = Number(o.k) || 0
  const ww = nw * k
  const hh = nh * k
  let minTx
  let maxTx
  let minTy
  let maxTy
  if (ww <= cw) { minTx = maxTx = (cw - ww) / 2 } else { minTx = cw - ww; maxTx = 0 }
  if (hh <= ch) { minTy = maxTy = (ch - hh) / 2 } else { minTy = ch - hh; maxTy = 0 }
  return { cw, ch, ww, hh, minTx, maxTx, minTy, maxTy, canPan: ww > cw + 1 || hh > ch + 1 }
}

function clampRaster(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const g = rasterLayout(o)
  const rawTx = Number(o.tx) || 0
  const rawTy = Number(o.ty) || 0
  const tx = Math.min(g.maxTx, Math.max(g.minTx, rawTx))
  const ty = Math.min(g.maxTy, Math.max(g.minTy, rawTy))
  return { tx, ty, layout: g }
}

// 032 §3.8.3 rasterZoom：nextK 夹到 [minK,maxK]；|Δk|<1e-4 直接返回；锚点为指针位置；改 k 后 clamp
function rasterZoom(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const minK = Number(o.minK) > 0 ? Number(o.minK) : RASTER_MIN_K
  const maxK = Number(o.maxK) > 0 ? Number(o.maxK) : RASTER_UNIT
  const curK = Number(o.k) > 0 ? Number(o.k) : RASTER_UNIT
  let tx = Number(o.tx) || 0
  let ty = Number(o.ty) || 0
  let k = Number(o.nextK)
  if (!Number.isFinite(k)) k = curK
  k = Math.min(maxK, Math.max(minK, k))
  if (Math.abs(k - curK) < 1e-4) return { k: curK, tx, ty, changed: false }

  const hasAnchor = o.cx !== undefined && o.cx !== null
    && o.cy !== undefined && o.cy !== null
    && o.rect && typeof o.rect === 'object'
  if (hasAnchor) {
    const ax = Number(o.cx) - Number(o.rect.left || 0)
    const ay = Number(o.cy) - Number(o.rect.top || 0)
    const ux = (ax - tx) / curK
    const uy = (ay - ty) / curK
    if (Number.isFinite(ux) && Number.isFinite(uy)) {
      tx = ax - ux * k
      ty = ay - uy * k
    }
  }

  const g = rasterLayout({ cw: o.cw, ch: o.ch, nw: o.nw, nh: o.nh, k })
  return {
    k,
    tx: Math.min(g.maxTx, Math.max(g.minTx, tx)),
    ty: Math.min(g.maxTy, Math.max(g.minTy, ty)),
    changed: true,
  }
}

function rasterWheelK(k, deltaY) {
  const cur = Number(k) > 0 ? Number(k) : RASTER_UNIT
  const step = Number(deltaY) < 0 ? RASTER_WHEEL_STEP : 1 / RASTER_WHEEL_STEP
  return cur * step
}

function rasterDblClickK(k, fitK) {
  const cur = Number(k)
  if (Math.abs(cur - RASTER_UNIT) < 0.01) {
    const f = Number(fitK)
    return Number.isFinite(f) && f > 0 ? f : RASTER_MIN_K
  }
  return RASTER_UNIT
}

function rasterZoomPercent(k) {
  const raw = Number(k)
  const pct = Number.isFinite(raw) ? Math.max(0, raw * 100) : 0
  const n = pct < 10 ? Math.round(pct * 10) / 10 : Math.round(pct)
  return n + '%'
}

function isCacheImageDataUrl(dataUrl) {
  return typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')
}

// 032 §3.8.6 outline:saveDataUrl 校验：先 data:image/ 再具体格式，解码空 → empty
function parseExportDataUrl(dataUrl) {
  const s = String(dataUrl === null || dataUrl === undefined ? '' : dataUrl)
  if (!s.startsWith('data:image/')) return { ok: false, error: 'bad-dataurl' }
  const m = /^data:image\/(png|jpeg|webp);base64,(.+)$/.exec(s)
  if (!m) return { ok: false, error: 'bad-format' }
  const kind = m[1].toLowerCase()
  const ext = kind === 'jpeg' ? 'jpg' : kind
  let buf
  try {
    buf = Buffer.from(m[2], 'base64')
  } catch {
    return { ok: false, error: 'bad-format' }
  }
  if (!buf || !buf.length) return { ok: false, error: 'empty' }
  return { ok: true, mime: 'image/' + kind, ext, base64: m[2], bytes: buf.length }
}

function sanitizeExportTitle(title) {
  return String(title || '知识导图')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 60)
}

// UTC 14 位 yyyymmddHHmmss（032 §3.8.6）
function exportFileStamp(date) {
  let d
  if (date instanceof Date) d = date
  else if (date === undefined || date === null) d = new Date()
  else d = new Date(date)
  if (Number.isNaN(d.getTime())) d = new Date()
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

function buildExportDefaultName(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const rawExt = String(o.ext || 'png').toLowerCase()
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt
  return `${sanitizeExportTitle(o.title)}-${exportFileStamp(o.date)}.${ext}`
}

// 032 §3.9 / N7 旧缓存加固：保证逐字段字符串与数组存在，不丢内容、不抛异常
function sanitizeOutlineDto(data) {
  if (!data || typeof data !== 'object') return { ok: false, error: 'parse-failed' }
  if (data.ok !== true) {
    return {
      ok: false,
      error: String(data.error === undefined || data.error === null ? 'parse-failed' : data.error),
    }
  }
  const cleanText = (v) => String(v === null || v === undefined ? '' : v)
  const cleanSec = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  const branches = []
  for (const rawBranch of Array.isArray(data.branches) ? data.branches : []) {
    if (!rawBranch || typeof rawBranch !== 'object') continue
    const points = []
    for (const rawPoint of Array.isArray(rawBranch.points) ? rawBranch.points : []) {
      if (!rawPoint || typeof rawPoint !== 'object') continue
      if (rawPoint.ext === true) points.push({ text: cleanText(rawPoint.text), ext: true })
      else points.push({ text: cleanText(rawPoint.text), sec: cleanSec(rawPoint.sec) })
    }
    branches.push({
      title: cleanText(rawBranch.title),
      sec: cleanSec(rawBranch.sec),
      points,
    })
  }
  const out = {
    ok: true,
    title: cleanText(data.title),
    duration: cleanText(data.duration),
    branches,
    dropped: Number.isFinite(Number(data.dropped)) ? Number(data.dropped) : 0,
    ext: Number.isFinite(Number(data.ext)) ? Number(data.ext) : 0,
    creative: data.creative === true,
  }
  if (Number.isFinite(Number(data.promptVer))) out.promptVer = Number(data.promptVer)
  if (Number.isFinite(Number(data.at))) out.at = Number(data.at)
  if (data.degraded === true) out.degraded = true
  if (data.offline === true) out.offline = true
  if (data.degradeReason !== undefined && data.degradeReason !== null) out.degradeReason = cleanText(data.degradeReason)
  return out
}

// ---------- 033：时间戳按钮 / 跳转错误映射 / IPC 契约 / 加载与导出文案 ----------

const TS_PENDING_TEXT = '…'
const TS_OK_MS = 700
const TS_FLASH_MS = 2000

const SEEK_ERROR_TEXT = Object.freeze({
  'no-tab': '浏览器里没有打开学习通页面',
  'no-video': '这个页面没有找到视频（切到「视频」附件再点）',
  'send-failed': '扩展无响应，请在 edge://extensions 重新加载「学伴答疑」',
  'no-extension': '浏览器插件还没连上，请先打开学习通页面',
  'seek-timeout': '浏览器那边没有响应（超过 8 秒），请确认学习通页面还开着',
  'no-extension-tab': '浏览器里没有打开学习通页面',
})

const REVIEW_MAP_LOADING = Object.freeze({
  text: 'AI 正在通读课程、生成知识导图…（约 30~90 秒）',
  preloadText: '正在准备知识导图…',
  hintLine: '正在重组为知识导图（约 30～90 秒）…',
  progressLabel: '生成进度',
  stages: Object.freeze([
    Object.freeze({ progress: 12, label: '生成进度' }),
    Object.freeze({ progress: 28, label: '正在通读课程内容' }),
    Object.freeze({ progress: 78, label: '正在绘制导图' }),
  ]),
})

const REVIEW_EXPORT_COPY = Object.freeze({
  exporting: '正在导出图片…',
  needData: '先点「生成导图」，再导出。',
  canceled: '已取消导出',
  noCanvas: '画布还没生成，先点「生成导图」。',
  savedPrefix: '已保存图片：',
  failPrefix: '导出失败：',
})

// 033 §3.14 preload 方法 → IPC 通道（与 preload.js / ipc/review.js 逐项对齐）
const REVIEW_BRIDGE_CHANNELS = Object.freeze({
  'logs.list': 'logs:list',
  'media.list': 'media:list',
  'outline.build': 'outline:build',
  'outline.promptVer': 'outline:promptVer',
  'outline.raster': 'outline:raster',
  'outline.saveCacheImg': 'outline:saveCacheImg',
  'outline.loadCacheImg': 'outline:loadCacheImg',
  'outline.saveDataUrl': 'outline:saveDataUrl',
  'outline.exportPng': 'outline:exportPng',
  'summary.build': 'summary:build',
  'advice.build': 'advice:build',
  'advice.regenerateQuiz': 'advice:regenerateQuiz',
  'ext.seekTo': 'ext:seekTo',
  log: 'app:log',
  'app.log': 'app:log',
})

// 033 §3.13 fmtSec：不产生小时段（90 分钟显示 90:00）；每段两位补零
function formatSec(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(n / 60)
  const s = n % 60
  const pad2 = (x) => String(x).padStart(2, '0')
  return pad2(m) + ':' + pad2(s)
}

// 033 §3.13 tsBtn 第一道防线：缺失/NaN/负数/空白串返回 null（不渲染假 00:00），0 合法
function normalizeTsSec(sec) {
  if (sec === null || sec === undefined) return null
  if (Array.isArray(sec) || typeof sec === 'object' || typeof sec === 'boolean') return null
  if (typeof sec === 'string' && !sec.trim()) return null
  const n = Number(sec)
  if (!Number.isFinite(n) || n < 0) return null
  return n
}

function buildTimestampMeta(sec) {
  const n = normalizeTsSec(sec)
  if (n === null) return { ok: false, reason: 'no-sec' }
  const text = formatSec(n)
  return {
    ok: true,
    sec: n,
    text,
    title: '跳转到视频 ' + text + '（在当前课程页面内定位）',
    datasetSec: String(n),
  }
}

// 033 §3.13 错误码 → 人话映射；未知码原样返回，空值回落「跳转失败」
function seekErrorText(codeOrError) {
  const raw = codeOrError === null || codeOrError === undefined || codeOrError === ''
    ? '跳转失败'
    : String(codeOrError)
  return Object.prototype.hasOwnProperty.call(SEEK_ERROR_TEXT, raw) ? SEEK_ERROR_TEXT[raw] : raw
}

function reviewMapSuccessHint(branchCount, dropped) {
  const n = Number.isFinite(Number(branchCount)) ? Number(branchCount) : 0
  const d = Number(dropped)
  return '已生成 ' + n + ' 个主题' + (Number.isFinite(d) && d > 0 ? '（丢掉 ' + d + ' 条找不到出处的要点）' : '')
}

// 033 §3.11.3 渲染层三层键（防重复加载）
function buildRenderedKey(view, file, aiMode) {
  return `${view}:${file === null || file === undefined ? '' : file}@@${aiMode === null || aiMode === undefined ? '' : aiMode}`
}

function buildLastBuiltKey(file, aiMode) {
  return `${file === null || file === undefined ? '' : file}@@${aiMode === null || aiMode === undefined ? '' : aiMode}`
}

function isSummaryOrAdviceRenderedKey(key) {
  return typeof key === 'string' && (key.startsWith('summary:') || key.startsWith('advice:'))
}

// 033 §3.14 / §3.3.5 IPC 入参纯校验（handler 可复用，不依赖 Electron）
function validateBuildRequest(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.file) return { ok: false, error: 'no-file' }
  return { ok: true, file: String(p.file), force: Boolean(p.force) }
}

function validateCacheImgSavePayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const key = sanitizeOutlineCacheKey(p.key)
  const dataUrl = String(p.dataUrl === null || p.dataUrl === undefined ? '' : p.dataUrl)
  if (!key || !isCacheImageDataUrl(dataUrl)) return { ok: false, error: 'bad-args' }
  return { ok: true, key, dataUrl }
}

function validateCacheImgLoadPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const key = sanitizeOutlineCacheKey(p.key)
  if (!key) return { ok: false, error: 'bad-args' }
  return { ok: true, key }
}

function validateSaveDataUrlPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const parsed = parseExportDataUrl(p.dataUrl)
  if (!parsed.ok) return parsed
  return {
    ok: true,
    title: sanitizeExportTitle(p.title),
    ext: parsed.ext,
    mime: parsed.mime,
    base64: parsed.base64,
    bytes: parsed.bytes,
  }
}

// 033 §3.8.1 outline:raster 入参合同：rect 缺失/宽高为 0 → bad-rect；scale 夹 1~3 默认 2
function validateRasterRequest(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const r = p.rect && typeof p.rect === 'object' ? p.rect : null
  if (!r) return { ok: false, error: 'bad-rect' }
  const x = Number(r.x)
  const y = Number(r.y)
  const width = Number(r.width)
  const height = Number(r.height)
  if (![x, y, width, height].every((v) => Number.isFinite(v)) || width <= 0 || height <= 0) {
    return { ok: false, error: 'bad-rect' }
  }
  const rawScale = Number(p.scale)
  const scale = Math.min(3, Math.max(1, Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 2))
  return {
    ok: true,
    rect: { x, y, width, height },
    scale,
    title: typeof p.title === 'string' && p.title ? p.title : '',
    bg: typeof p.bg === 'string' ? p.bg : '',
  }
}

module.exports = {
  OUTLINE_PROMPT_VER,
  OUTLINE_STYLE_VER,
  OUTLINE_DEPTH,
  OUTLINE_LIMITS,
  RASTER_MAX_SCALE,
  RASTER_UNIT,
  RASTER_MIN_K,
  RASTER_WHEEL_STEP,
  RASTER_BTN_STEP,
  OUTLINE_IMAGE_DIR_NAME,
  OUTLINE_FONT_SIZE_DEFAULT,
  OUTLINE_FONT_SIZE_MIN,
  OUTLINE_FONT_SIZE_MAX,
  OUTLINE_BG_OPTIONS,
  FONT_STACKS,
  OUTLINE_FONT_ALIASES,
  BG_STYLES,
  OUTLINE_BRANCH_COLORS,
  ERR_TEXT,
  REVIEW_VIEWS,
  REVIEW_VIEW_HINTS,
  REVIEW_BUILD_LABELS,
  REVIEW_START_HINTS,
  REVIEW_NO_LOG_HINT,
  REVIEW_NO_LOG_IN_PANE,
  REVIEW_LOCK_COPY,
  reviewErrText,
  promptVerCompatible,
  outlineBaseName,
  sanitizeOutlineCacheKey,
  clampFontSize,
  outlineFontStack,
  resolveOutlineBg,
  normalizeOutlineLook,
  buildRasterCacheKey,
  rasterFitK,
  rasterStartK,
  rasterLayout,
  clampRaster,
  rasterZoom,
  rasterWheelK,
  rasterDblClickK,
  rasterZoomPercent,
  isCacheImageDataUrl,
  parseExportDataUrl,
  sanitizeExportTitle,
  exportFileStamp,
  buildExportDefaultName,
  sanitizeOutlineDto,
  TS_PENDING_TEXT,
  TS_OK_MS,
  TS_FLASH_MS,
  SEEK_ERROR_TEXT,
  REVIEW_MAP_LOADING,
  REVIEW_EXPORT_COPY,
  REVIEW_BRIDGE_CHANNELS,
  formatSec,
  normalizeTsSec,
  buildTimestampMeta,
  seekErrorText,
  reviewMapSuccessHint,
  buildRenderedKey,
  buildLastBuiltKey,
  isSummaryOrAdviceRenderedKey,
  validateBuildRequest,
  validateCacheImgSavePayload,
  validateCacheImgLoadPayload,
  validateSaveDataUrlPayload,
  validateRasterRequest,
  extractJson,
  repairTruncatedOutlineJson,
  logSecondsSet,
  toRealSet,
  makeSecSnap,
  snapOutlineSec,
  cutBody,
  clampText,
  stripExtPrefix,
  stripTailPunct,
  stripTimestamps,
  normalizeOutline,
  parseOutline,
  outlineQuality,
  draftOutlineByTime,
  outlineStats,
  toOutlineTree,
  buildOutlinePrompt,
  generateOutline,
  coerceChatText,
  defaultChat,
  writeLog,
}
