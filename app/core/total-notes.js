'use strict'

// B15 Total.md 日志总索引数据层（对齐原版 core/total-notes.js 行为规格，独立实现）
// 纯数据 + 轻量 AI 精炼：解析 / 渲染 / upsert / 完整性检查 / 候选粗筛；不依赖 Electron。

const fs = require('node:fs')
const path = require('node:path')
const paths = require('./paths')
const lessons = require('./lessons')

const LOG_DIR = paths.getLogsDir()
const DATA_DIR = paths.getDataDir()
const TOTAL_NAME = 'Total.md'
const TOTAL_FILE = path.join(LOG_DIR, TOTAL_NAME)
const CHECK_STATE = path.join(DATA_DIR, '.total-check.json')

const SUMMARY_MAX = 420
const PLACEHOLDER = '（尚未生成摘要）'
const CHECK_LEVELS = [0, 1, 3, 5, 10]

function nowText() {
  try {
    const d = new Date()
    const p2 = (n) => String(n).padStart(2, '0')
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
      + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
  } catch {
    return ''
  }
}

// 列出 log 目录下所有真正日志（含一层/多层子目录），排除 Total.md / .raw.md / .bak-*.md / 点目录
function listLogFiles() {
  const out = []
  const walk = (dir, prefix, depth) => {
    if (depth > 3) return
    let items = []
    try { items = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const it of items) {
      const full = path.join(dir, it.name)
      if (it.isDirectory()) {
        if (it.name.startsWith('.')) continue
        walk(full, prefix ? prefix + '/' + it.name : it.name, depth + 1)
        continue
      }
      if (!/\.md$/i.test(it.name)) continue
      if (it.name === TOTAL_NAME) continue
      if (/\.raw\.md$/i.test(it.name)) continue
      if (/\.bak[-\dT:.]*\.md$/i.test(it.name)) continue
      const rel = prefix ? prefix + '/' + it.name : it.name
      const meta = lessons.readLogMeta(full)
      if (!meta) continue
      out.push({
        rel,
        abs: full,
        title: String(meta.title || '').trim(),
        chapterId: String(meta.chapterId || ''),
        duration: String(meta.duration || ''),
        segments: Number(meta.segments) || 0,
        time: String(meta.time || ''),
        kind: String(meta.kind || 'course'),
        mtime: Number(meta.mtime) || 0,
      })
    }
  }
  try { walk(LOG_DIR, '', 0) } catch {}
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
  return out
}

// Total.md → 条目数组；坏条目跳过；同 rel 只留第一条
function parseTotal(raw) {
  const entries = []
  const text = String(raw || '')
  let updatedAt = ''
  const um = text.match(/最后更新\s*([^\r\n]+)/)
  if (um) updatedAt = String(um[1]).trim()
  const first = /(?:^|\n)## /m.exec(text)
  if (!first) return { entries, updatedAt }
  const cutFrom = first.index + (text[first.index] === '\n' ? 1 : 0)
  const blocks = text.slice(cutFrom).split(/^## /m)
  for (const b of blocks) {
    const lines = String(b).split(/\r?\n/)
    const title = String(lines.shift() || '').trim()
    if (!title) continue
    const e = { title, rel: '', chapterId: '', duration: '', segments: 0, time: '', kind: '', summary: '' }
    for (const ln of lines) {
      const m = ln.match(/^-\s*([A-Za-z]+):\s*([\s\S]*)$/)
      if (!m) continue
      const k = m[1]
      const v = m[2].trim()
      if (k === 'file') e.rel = v.replace(/\\/g, '/')
      else if (k === 'chapterId') e.chapterId = v
      else if (k === 'duration') e.duration = v
      else if (k === 'segments') e.segments = Number(v) || 0
      else if (k === 'time') e.time = v
      else if (k === 'kind') e.kind = v
      else if (k === 'summary') e.summary = v === PLACEHOLDER ? '' : v
    }
    if (!e.rel) continue
    if (entries.some((x) => x.rel === e.rel)) continue
    entries.push(e)
  }
  return { entries, updatedAt }
}

function renderTotal(entries, opts) {
  const now = (opts && opts.now) || nowText()
  const head = [
    '# 全部日志总索引（Total）',
    '',
    '> 本文件由「学伴答疑」自动维护：每篇日志转码完成后，由 AI 生成一段「大致内容」摘要写到这里。',
    '> 用途：学伴答疑需要跨日志找答案时，先读这份索引判断该读哪几篇，再读那几篇的正文。',
    '> 请勿手工编辑 —— 下一次自动更新会覆盖。',
    '',
    '共 ' + entries.length + ' 篇 · 最后更新 ' + now,
    '',
  ]
  const body = []
  for (const e of entries) {
    body.push('## ' + (e.title || '(无标题)'))
    body.push('- file: ' + e.rel)
    if (e.chapterId) body.push('- chapterId: ' + e.chapterId)
    if (e.duration) body.push('- duration: ' + e.duration)
    if (e.segments) body.push('- segments: ' + e.segments)
    if (e.time) body.push('- time: ' + e.time)
    if (e.kind && e.kind !== 'course') body.push('- kind: ' + e.kind)
    body.push('- summary: ' + (e.summary || PLACEHOLDER))
    body.push('')
  }
  return head.concat(body).join('\n')
}

function readTotal() {
  let raw = ''
  try { raw = fs.readFileSync(TOTAL_FILE, 'utf8') } catch { raw = '' }
  const p = parseTotal(raw)
  return { entries: p.entries, updatedAt: p.updatedAt, raw, exists: Boolean(raw) }
}

function writeTotal(entries) {
  const render = () => renderTotal(entries)
  try {
    try { fs.mkdirSync(LOG_DIR, { recursive: true }) } catch {}
    const text = render()
    const tmp = TOTAL_FILE + '.tmp'
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, TOTAL_FILE)
    return { ok: true, file: TOTAL_FILE, bytes: Buffer.byteLength(text), count: entries.length }
  } catch (e) {
    try {
      const text = render()
      fs.writeFileSync(TOTAL_FILE, text, 'utf8')
      return { ok: true, file: TOTAL_FILE, bytes: Buffer.byteLength(text), count: entries.length, fallback: true }
    } catch (e2) {
      return { ok: false, error: String((e2 && e2.message) || e2 || e) }
    }
  }
}

// 按 UTF-16 码元截断且不切代理对（防 emoji 落盘乱码）
function cutText(s, max) {
  const t = String(s == null ? '' : s)
  const n = Number(max) || 0
  if (n <= 0 || t.length <= n) return t
  let out = t.slice(0, n)
  const code = out.charCodeAt(out.length - 1)
  if (code >= 0xd800 && code <= 0xdbff) out = out.slice(0, -1)
  return out
}

function upsertEntry(patch) {
  const rel = String((patch && patch.rel) || '').replace(/\\/g, '/').trim()
  if (!rel) return { ok: false, error: 'no-rel' }
  const { entries } = readTotal()
  const idx = entries.findIndex((e) => e.rel === rel)
  const base = idx >= 0 ? { ...entries[idx] } : {
    title: '', rel, chapterId: '', duration: '', segments: 0, time: '', kind: '', summary: '',
  }
  const next = {
    ...base,
    title: String((patch && patch.title) || base.title || '').trim() || base.title,
    chapterId: String((patch && patch.chapterId) || base.chapterId || ''),
    duration: String((patch && patch.duration) || base.duration || ''),
    segments: Number((patch && patch.segments) || base.segments) || 0,
    time: String((patch && patch.time) || base.time || ''),
    kind: String((patch && patch.kind) || base.kind || ''),
  }
  const sum = String((patch && patch.summary) || '').trim()
  next.summary = sum ? cutText(sum, SUMMARY_MAX) : (base.summary || '')
  if (idx >= 0) entries[idx] = next
  else entries.push(next)
  return writeTotal(entries)
}

function removeEntry(relRaw) {
  const rel = String(relRaw || '').replace(/\\/g, '/').trim()
  const { entries } = readTotal()
  const left = entries.filter((e) => e.rel !== rel)
  if (left.length === entries.length) return { ok: true, removed: 0 }
  return { ...writeTotal(left), removed: entries.length - left.length }
}

const REFINE_PROMPT = [
  '你要为一段课程语音转写稿写「内容索引摘要」，供另一个 AI 在几十篇日志里快速判断该读哪几篇。',
  '',
  '【输出要求】',
  '· 只输出纯文本，不要 Markdown 标记（不要 * # ` |），不要分点符号也可以，但必须连贯可读。',
  '· 长度 200~400 字，控制在 4～8 句话。',
  '· 必须包含：这一讲讲的核心主题是什么、覆盖了哪几个具体知识点/例子/人物/作品、属于哪门课的哪一部分。',
  '· 如果讲到了具体的人名、作品名、型号、术语，务必写进摘要——它们是后续检索的关键词。',
  '· 不要写「本文」「这段转写」「讲课人」这类空话，直接写内容。',
  '· 不要编造转写稿里没有的内容。',
].join('\n')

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

async function refineForTotal({ chat, transcript, title } = {}) {
  try {
    if (typeof chat !== 'function') return { ok: false, error: 'no-chat' }
    const body = String(transcript || '').trim()
    if (!body) return { ok: false, error: 'empty-transcript' }
    const cut = body.length > 24000 ? body.slice(0, 24000) + '\n……（后文略）' : body
    const res = await chat({
      skipPersona: true,
      enableSearch: false,
      enableThinking: false,
      maxTokens: 12000,
      messages: [
        { role: 'system', content: REFINE_PROMPT },
        { role: 'user', content: '标题：' + (title || '未命名') + '\n\n转写稿：\n' + cut },
      ],
    })
    const text = replyTextOf(res).replace(/\s+/g, ' ').trim()
    if (!text) return { ok: false, error: 'empty-reply' }
    return { ok: true, summary: cutText(text, SUMMARY_MAX) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 200) }
  }
}

function buildIndexText(opts) {
  const maxChars = Number((opts && opts.maxChars) || 24000)
  const { entries } = readTotal()
  if (!entries.length) return { ok: true, text: '', count: 0, truncated: false }
  const parts = []
  for (const e of entries) {
    parts.push('【' + (e.title || '(无标题)') + '】'
      + (e.duration ? ' 时长 ' + e.duration : '')
      + (e.chapterId ? ' 章节 ' + e.chapterId : '')
      + '\n文件：' + e.rel
      + '\n大致内容：' + (e.summary || PLACEHOLDER))
  }
  let text = parts.join('\n\n')
  let truncated = false
  if (text.length > maxChars) {
    let cut = maxChars
    const code = text.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
    text = text.slice(0, cut) + '\n……（索引过长，已截断）'
    truncated = true
  }
  return { ok: true, text, count: entries.length, truncated }
}

function keywordsOf(text) {
  const s = String(text || '')
  const set = new Set()
  try {
    for (const m of s.matchAll(/[A-Za-z0-9_]{2,}/g)) set.add(m[0].toLowerCase())
    for (const seg of s.replace(/[^\u4e00-\u9fa5]+/g, ' ').split(/\s+/)) {
      for (let i = 0; i + 3 <= seg.length; i++) set.add(seg.slice(i, i + 3))
    }
  } catch {}
  return [...set].slice(0, 60)
}

function pickCandidates(question, limit) {
  const words = keywordsOf(question)
  if (!words.length) return []
  const STOP = /^(什么|怎么|如何|哪些|哪个|是否|可以|为什么|怎么样|多少|这个|那个|一下|请问|帮我)$/
  const blocks = String(question || '')
    .split(/[\s,\uFF0C\u3002\u3001\uFF1F\uFF01?!/|;\uFF1B\uFF1A:()\uFF08\uFF09\[\]\u3010\u3011"'`]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !/^\d+$/.test(s) && !STOP.test(s))
  const { entries } = readTotal()
  const scored = []
  for (const e of entries) {
    const hay = (String(e.title || '') + ' ' + String(e.summary || '')).toLowerCase()
    if (!hay.trim()) continue
    let n = 0
    for (const w of words) if (hay.includes(w)) n++
    if (n < 2) {
      try {
        const b = readBody(e.rel, 6000)
        if (b && b.ok) {
          const body = String(b.transcript || '').toLowerCase()
          if (body) {
            let n2 = 0
            for (const w of words) if (body.includes(w)) n2++
            const GENERIC = /^(什么|怎么|如何|哪些|哪个|是否|可以|这个|那个|一下|请问|帮我|我们|他们|问题|方法|东西|内容|情况|时候|地方|原因|区别|关系|现代|设计|艺术|语言|作品|分析|介绍|说明|主要|重要|基本|一般|有什么|是什么|怎么回事|为什么|怎么办|怎么样|哪一个|干什么|做什么|怎么用|怎么插|有没有)$/
            const strong = words.filter((w) => String(w).length >= 2 && !/^\d+$/.test(w) && body.includes(w))
            const entity = words.filter((w) => String(w).length >= 3 && !/^\d+$/.test(w) && !GENERIC.test(w) && body.includes(w))
            if (strong.length >= 1 && n >= 1) n = Math.max(n, 2 + Math.min(2, strong.length - 1))
            else if (entity.length >= 1) n = Math.max(n, 2 + Math.min(2, entity.length - 1))
            if (n2 > n) n = n2
          }
        }
      } catch {}
    }
    if (n >= 2) scored.push({ e, n })
  }
  scored.sort((a, b) => b.n - a.n)
  const seen = new Set()
  const uniq = []
  for (const x of scored) {
    const key = String((x.e && x.e.title) || '').trim()
    if (!key) { uniq.push(x); continue }
    if (seen.has(key)) continue
    seen.add(key)
    uniq.push(x)
  }
  return uniq.slice(0, Math.max(1, Number(limit) || 3)).map((x) => x.e)
}

function absToRel(abs) {
  try {
    const r = path.relative(LOG_DIR, String(abs || ''))
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return ''
    return r.replace(/\\/g, '/')
  } catch {
    return ''
  }
}

function readBody(rel, maxChars) {
  const r = String(rel || '').replace(/\\/g, '/')
  if (!r || r.includes('..')) return { ok: false, error: 'bad-rel' }
  const abs = path.join(LOG_DIR, r)
  const log = lessons.readLog(abs)
  if (!log) return { ok: false, error: 'not-found' }
  const t = String(log.transcript || '')
  const cap = Number(maxChars) || 0
  return {
    ok: true,
    title: log.title,
    chapterId: log.chapterId || '',
    duration: log.duration || '',
    transcript: cap > 0 && t.length > cap ? t.slice(0, cap) : t,
    chars: t.length,
    unverified: String(log.unverified || ''),
  }
}

function checkIntegrity() {
  const { entries, exists } = readTotal()
  const files = listLogFiles()
  const byRel = new Map()
  for (const f of files) byRel.set(f.rel, f)
  const inTotal = new Set()
  const orphans = []
  const thin = []
  for (const e of entries) {
    inTotal.add(e.rel)
    if (!byRel.has(e.rel)) { orphans.push({ rel: e.rel, title: e.title }); continue }
    if (!String(e.summary || '').trim() || String(e.summary) === PLACEHOLDER) thin.push({ rel: e.rel, title: e.title })
  }
  const missing = []
  for (const f of files) if (!inTotal.has(f.rel)) missing.push({ rel: f.rel, title: f.title })
  return {
    ok: true,
    exists,
    total: entries.length,
    files: files.length,
    orphans,
    missing,
    thin,
    clean: !orphans.length && !missing.length && !thin.length,
    checkedAt: nowText(),
  }
}

function readCheckState() {
  try {
    const j = JSON.parse(fs.readFileSync(CHECK_STATE, 'utf8'))
    return { every: Number(j.every) || 0, turn: Number(j.turn) || 0 }
  } catch {
    return { every: 0, turn: 0 }
  }
}

function writeCheckState(st) {
  try {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
    fs.writeFileSync(CHECK_STATE, JSON.stringify({ every: Number(st.every) || 0, turn: Number(st.turn) || 0 }), 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

function getCheckEvery(settings) {
  const v = Number(settings && settings.totalCheckEvery)
  // 第106轮：默认「每次对话前」（settings 缺省或非法值都回落到 1）
  return CHECK_LEVELS.includes(v) ? v : 1
}

function setCheckEvery(n) {
  const v = CHECK_LEVELS.includes(Number(n)) ? Number(n) : 0
  const st = readCheckState()
  st.every = v
  st.turn = 0
  return writeCheckState(st)
}

// 累计到 every 次才检查并清零；every=0 从不写盘
function shouldCheckNow(settings) {
  const every = getCheckEvery(settings)
  const st = readCheckState()
  if (!every) return { check: false, every: 0, turn: st.turn }
  const turn = st.turn + 1
  const check = turn >= every
  writeCheckState({ every, turn: check ? 0 : turn })
  return { check, every, turn }
}

function markChecked() {
  const st = readCheckState()
  st.turn = 0
  return writeCheckState(st)
}

module.exports = {
  TOTAL_FILE,
  TOTAL_NAME,
  SUMMARY_MAX,
  CHECK_LEVELS,
  listLogFiles,
  parseTotal,
  renderTotal,
  readTotal,
  writeTotal,
  upsertEntry,
  removeEntry,
  refineForTotal,
  buildIndexText,
  pickCandidates,
  keywordsOf,
  readBody,
  absToRel,
  checkIntegrity,
  readCheckState,
  writeCheckState,
  getCheckEvery,
  setCheckEvery,
  shouldCheckNow,
  markChecked,
  nowText,
}
