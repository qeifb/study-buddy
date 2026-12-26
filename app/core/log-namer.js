'use strict'

// AI 日志命名（v1.17.1）：标准/创造模式下转码完成且 AI 校对成功后，让模型依据转写稿内容生成日志文件名。
// 规则：文件名（不含 .md）总长度 ≤ AI_LOG_TITLE_MAX 个 Unicode 字符（中文/英文/数字/符号各计 1）；
// 离线模式（aiMode === 'offline'）不调用任何 AI、不改名（纯引擎转码）；任何失败都保留原文件名，不阻塞转写结果。

const fs = require('node:fs')
const path = require('node:path')

const AI_LOG_TITLE_MAX = 15

const AI_NAME_PROMPT = [
  '你是课程日志命名助手。请根据用户提供的转写稿（以及可选摘要）概括内容主题，为这篇日志起一个文件名（标题）。',
  '',
  '【输出要求】',
  '· 只输出标题本身，不要任何解释、前言、引号、书名号、序号或 Markdown 标记。',
  '· 标题不超过 15 个字符（中文字符、英文字母、数字、标点都各算 1 个字符），尽量控制在 6~15 字。',
  '· 不要带文件扩展名（不要写 .md），不要包含 \\ / : * ? " < > | 这些文件名非法字符。',
  '· 标题要能概括这篇日志的核心内容或主题，不要照抄视频标题、网页标题或文件名，不要写“日志”“转写稿”这类空话。',
  '· 不要编造转写稿里没有的内容。',
].join('\n')

const FORBIDDEN_STEM_RE = /^(total|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

// 取 Unicode 码点数组（不切坏代理对/emoji），截到 max 个字符
function sliceCodePoints(s, max) {
  const arr = Array.from(String(s == null ? '' : s))
  return arr.length <= max ? arr.join('') : arr.slice(0, Math.max(0, max)).join('')
}

function stripThinkBlocks(raw) {
  let t = String(raw == null ? '' : raw)
  // 常见思考标签与 Markdown 代码块整体剥离
  t = t.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '\n')
  // Markdown 代码块：只剥掉围栏行（```text / ```），保留块内正文作为候选标题
  t = t.replace(/^\s*```[^\n]*$/gm, '')
  // 无闭合标签的思考段：从开头到第一个换行后的正文（只保留“思考过程：/分析：”之后的空行正文）
  t = t.replace(/^\s*(?:思考过程|分析|Thinking Process)\s*[:：][\s\S]*?\n\s*\n/i, '')
  return t
}

function sanitizeAiLogTitle(raw) {
  let t = stripThinkBlocks(raw)
  // 取首个非空行
  const firstLine = t.split(/\r?\n/).map((x) => x.trim()).find((x) => x) || ''
  t = firstLine
  // 去掉 Markdown 标题前缀、列表符、成对引号/书名号/括号（只剥两端）
  t = t.replace(/^[#>*\-•\s]+/, '').trim()
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['《', '》'], ['「', '」'], ['『', '』'], ['（', '）'], ['(', ')'], ['【', '】'], ['[', ']']]
  let changed = true
  while (changed) {
    changed = false
    for (const [l, r] of pairs) {
      if (t.length >= 2 && t.startsWith(l) && t.endsWith(r)) {
        t = t.slice(l.length, t.length - r.length).trim()
        changed = true
      }
    }
  }
  // 去掉尾部扩展名（.md / .txt / .markdown，大小写不敏感）
  t = t.replace(/\.(md|markdown|txt)$/i, '').trim()
  // 非法文件名字符替换为空格；控制字符去掉
  t = t.replace(/[\\/:*?"<>|]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ')
  // 合并空白、去首尾空白与结尾的点/空格
  t = t.replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '').trim()
  if (!t) return ''
  // 保留名 / 后缀名冲突：不能叫 Total、*.raw、*.bak-*
  if (/^total$/i.test(t)) return ''
  if (/\.(raw|bak)(?:-|$)/i.test(t)) return ''
  if (FORBIDDEN_STEM_RE.test(t)) return ''
  // 按码点截到上限
  t = sliceCodePoints(t, AI_LOG_TITLE_MAX).trim().replace(/[. ]+$/g, '').trim()
  if (!t) return ''
  if (/^total$/i.test(t)) return ''
  return t
}

function replyTextOf(res) {
  if (typeof res === 'string') return res
  if (res && typeof res === 'object') {
    if (res.ok === false) throw new Error(String(res.error || 'chat-failed'))
    if (typeof res.text === 'string') return res.text
    if (typeof res.content === 'string') return res.content
    if (typeof res.reply === 'string') return res.reply
  }
  return ''
}

function normalizeMode(aiMode) {
  const m = String(aiMode || '').trim().toLowerCase()
  if (m === 'offline') return 'offline'
  if (m === 'creative') return 'creative'
  return 'standard'
}

function hasConfiguredKey(settings) {
  try {
    const router = require('./router')
    if (router && typeof router.hasKey === 'function') return Boolean(router.hasKey(settings || {}))
  } catch {}
  const s = settings && typeof settings === 'object' ? settings : {}
  return Boolean(String(s.apiKey || '').trim() || String(s.baseUrl || '').trim())
}

// 让模型总结日志内容生成标题（只返回清洗后的标题；任何异常/超时都返回 ok:false）
async function generateAiLogTitle({ chat, transcript, summary, oldTitle, signal } = {}) {
  if (typeof chat !== 'function') return { ok: false, error: 'no-chat' }
  const body = String(transcript || '').trim()
  const sum = String(summary || '').trim()
  if (!body && !sum) return { ok: false, error: 'empty-content' }
  const cut = body.length > 6000 ? body.slice(0, 6000) + '\n……（后文略）' : body
  const userParts = []
  if (oldTitle) userParts.push('原文件名（仅供参考，不要照抄）：' + String(oldTitle).slice(0, 80))
  if (sum) userParts.push('内容摘要：' + sum.slice(0, 600))
  if (cut) userParts.push('转写稿：\n' + cut)
  userParts.push('请直接输出不超过 15 个字符的日志标题：')
  try {
    const res = await chat({
      skipPersona: true,
      enableSearch: false,
      enableThinking: false,
      maxTokens: 200,
      ...(signal ? { signal } : {}),
      messages: [
        { role: 'system', content: AI_NAME_PROMPT },
        { role: 'user', content: userParts.join('\n\n') },
      ],
    })
    if (res && res.ok === false) return { ok: false, error: String(res.error || 'chat-failed') }
    const raw = replyTextOf(res)
    const title = sanitizeAiLogTitle(raw)
    if (!title) return { ok: false, error: 'empty-title' }
    return { ok: true, title }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) }
  }
}

function samePathWin(a, b) {
  const na = path.resolve(String(a || ''))
  const nb = path.resolve(String(b || ''))
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

// 在 dir 下为 title 找一个可用且主名 ≤ AI_LOG_TITLE_MAX 的文件名（不含 .md）。
// 冲突时追加 -2..-99，追加后缀会把主名截短，保证主名总长仍 ≤ 上限。
function pickAvailableLogStem(dir, title, oldPath) {
  const cleanTitle = sanitizeAiLogTitle(title)
  if (!cleanTitle) return { ok: false, error: 'invalid-title' }
  const first = path.join(dir, cleanTitle + '.md')
  if (samePathWin(first, oldPath) || !fs.existsSync(first)) return { ok: true, stem: cleanTitle, file: first }
  for (let i = 2; i <= 99; i++) {
    const suffix = '-' + i
    const base = sliceCodePoints(cleanTitle, Math.max(1, AI_LOG_TITLE_MAX - suffix.length)).trim().replace(/[. ]+$/g, '')
    if (!base) continue
    const stem = base + suffix
    const f = path.join(dir, stem + '.md')
    if (samePathWin(f, oldPath) || !fs.existsSync(f)) return { ok: true, stem, file: f }
  }
  return { ok: false, error: 'no-available-name' }
}

function renameSyncRetry(from, to) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.renameSync(from, to); return { ok: true } } catch (e) {
      lastErr = e
      const code = String((e && e.code) || '')
      if (!/EPERM|EACCES|EBUSY/.test(code)) break
    }
  }
  return { ok: false, error: String((lastErr && lastErr.message) || lastErr || 'rename-failed').slice(0, 200) }
}

function rewriteH1Title(logPath, newTitle) {
  try {
    let raw = fs.readFileSync(logPath, 'utf8')
    // 只改文档第一行的 H1（writeMediaLog 固定首行 `# 标题`），不用 /^# .+$/m 以免误改正文中以 `# ` 开头的行
    const nl = raw.indexOf('\n')
    const first = nl >= 0 ? raw.slice(0, nl) : raw
    if (!first.startsWith('# ')) return { ok: true, unchanged: true }
    const want = '# ' + newTitle
    if (first === want) return { ok: true, unchanged: true }
    raw = want + (nl >= 0 ? raw.slice(nl) : '\n')
    fs.writeFileSync(logPath, raw, 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 160) }
  }
}

// 把日志文件改名为 newTitle（≤15 字符）；同步 H1、伴随 .raw.md 与 Total.md 条目
function renameLogFile({ logPath, newTitle, notesDir } = {}) {
  const oldPath = String(logPath || '')
  if (!oldPath || !fs.existsSync(oldPath)) return { ok: false, error: 'log-not-found' }
  const title = sanitizeAiLogTitle(newTitle)
  if (!title) return { ok: false, error: 'invalid-title' }
  const dir = path.dirname(oldPath)
  const oldStem = path.basename(oldPath, path.extname(oldPath))
  if (oldStem === title) return { ok: true, unchanged: true, file: oldPath, title, oldFile: oldPath }
  const pick = pickAvailableLogStem(dir, title, oldPath)
  if (!pick.ok) return { ok: false, error: pick.error }
  const newPath = pick.file
  const newStem = pick.stem
  const moved = renameSyncRetry(oldPath, newPath)
  if (!moved.ok) return { ok: false, error: moved.error }
  // H1 改写失败要回滚改名，避免「文件名新、正文标题旧」的半改名状态
  const h1 = rewriteH1Title(newPath, newStem)
  if (!h1 || h1.ok === false) {
    try { fs.renameSync(newPath, oldPath) } catch {}
    return { ok: false, error: 'h1-rewrite-failed' }
  }
  // 伴随的旧名 .raw.md（语气词精炼原稿备份）跟随改名
  try {
    const oldRaw = oldPath.replace(/\.md$/i, '.raw.md')
    const newRaw = newPath.replace(/\.md$/i, '.raw.md')
    if (oldRaw !== newRaw && fs.existsSync(oldRaw) && !fs.existsSync(newRaw)) {
      try { fs.renameSync(oldRaw, newRaw) } catch {}
    }
  } catch {}
  // 更新 Total.md（旧条目移除、新条目写入；失败不影响正文）
  let totalUpdated = false
  try {
    const tot = require('./total-notes')
    if (tot && typeof tot.absToRel === 'function' && typeof tot.upsertEntry === 'function') {
      const oldRel = tot.absToRel(oldPath)
      const newRel = tot.absToRel(newPath)
      if (newRel) {
        let meta = null
        try { meta = require('./lessons').readLogMeta(newPath) } catch { meta = null }
        let summary = ''
        try {
          const rt = tot.readTotal && tot.readTotal()
          const oldE = rt && Array.isArray(rt.entries) ? rt.entries.find((e) => e && e.rel === oldRel) : null
          if (oldE && oldE.summary) summary = oldE.summary
        } catch {}
        // 先写新条目再删旧条目：即使两次写盘之间中断，也只是暂时多一条，不会丢条目
        const up = tot.upsertEntry({
          rel: newRel,
          title: newStem,
          chapterId: (meta && meta.chapterId) || '',
          duration: (meta && meta.duration) || '',
          segments: (meta && meta.segments) || 0,
          time: (meta && meta.time) || '',
          kind: (meta && meta.kind) || '',
          summary,
        })
        totalUpdated = Boolean(up && up.ok)
        if (up && up.ok && oldRel && typeof tot.removeEntry === 'function') { try { tot.removeEntry(oldRel) } catch {} }
      }
    }
  } catch {}
  return { ok: true, file: newPath, title: newStem, oldFile: oldPath, renamed: true, totalUpdated }
}

// 统一入口：仅标准/创造模式且 AI 可用时改名；离线直接跳过（零 AI 调用）
async function maybeRenameLog({ chat, logPath, title, summary, transcript, settings, onStage, signal } = {}) {
  const say = (stage, text) => { try { if (typeof onStage === 'function') onStage(stage, text) } catch {} }
  const mode = normalizeMode(settings && settings.aiMode)
  if (mode === 'offline') return { ok: false, skipped: 'offline', offline: true, file: logPath || '', title: title || '' }
  if (!logPath || !fs.existsSync(logPath)) return { ok: false, error: 'log-not-found', file: logPath || '', title: title || '' }
  if (typeof chat !== 'function' || !hasConfiguredKey(settings)) {
    return { ok: false, error: 'ai-unavailable', file: logPath, title: title || '' }
  }
  say('rename-start', '正在总结日志内容进行文档重命名…')
  let body = String(transcript || '').trim()
  if (!body) {
    try { const log = require('./lessons').readLog(logPath); body = String((log && log.transcript) || '').trim() } catch {}
  }
  const gen = await generateAiLogTitle({ chat, transcript: body, summary, oldTitle: title, signal })
  if (!gen.ok) {
    say('rename-skip', 'AI 命名失败，保留原文件名')
    return { ok: false, error: gen.error || 'ai-name-failed', file: logPath, title: title || '', renameSkipped: true }
  }
  const r = renameLogFile({ logPath, newTitle: gen.title })
  if (!r.ok) {
    say('rename-skip', 'AI 命名失败，保留原文件名')
    return { ok: false, error: r.error || 'rename-failed', file: logPath, title: title || '', renameSkipped: true }
  }
  if (r.unchanged) {
    say('rename-done', 'AI 已重命名日志：' + gen.title)
    return { ok: true, unchanged: true, file: logPath, title: title || gen.title, oldFile: logPath, renamed: false }
  }
  say('rename-done', 'AI 已重命名日志：' + r.title)
  return { ok: true, renamed: true, file: r.file, title: r.title, oldFile: r.oldFile, totalUpdated: Boolean(r.totalUpdated) }
}

module.exports = {
  AI_LOG_TITLE_MAX,
  AI_NAME_PROMPT,
  sanitizeAiLogTitle,
  sliceCodePoints,
  normalizeMode,
  hasConfiguredKey,
  generateAiLogTitle,
  renameLogFile,
  pickAvailableLogStem,
  maybeRenameLog,
}
