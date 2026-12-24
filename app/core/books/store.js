'use strict'

// 电子书存储：data/book/<safeKey>/{meta.json, content.md, original.<ext>}
// 原子写：先写 data/book/.tmp/<task>/<key>/，校验/提取成功后 rename 到最终目录；失败/取消清理临时目录。

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('../paths')
const { extractBookText } = require('./extract')

const MAX_ORIGINAL_BYTES = 8 * 1024 * 1024
const MAX_CONTENT_CHARS = 3000000

function booksRoot(deps) {
  if (deps && typeof deps.booksRoot === 'string' && deps.booksRoot.trim()) return path.resolve(deps.booksRoot.trim())
  return path.join(paths.getDataDir(), 'book')
}

function safeKey(hitOrKey) {
  const raw = typeof hitOrKey === 'string' ? hitOrKey : (hitOrKey && hitOrKey.key) || ''
  const s = String(raw || '').trim()
  if (!s) throw new Error('invalid-book-key')
  const k = s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.-]+$/g, '').slice(0, 80)
  if (!k || k === '.' || k.includes('..')) throw new Error('invalid-book-key')
  return k
}

function bookDir(key, deps) {
  const root = path.resolve(booksRoot(deps))
  const k = safeKey(key)
  const abs = path.resolve(root, k)
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid-book-key')
  return abs
}

function exists(key, deps) {
  try {
    const dir = bookDir(key, deps)
    return fs.existsSync(path.join(dir, 'meta.json')) && fs.existsSync(path.join(dir, 'content.md'))
  } catch {
    return false
  }
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function listBooks(deps) {
  const root = booksRoot(deps)
  const out = []
  let names = []
  try { names = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const ent of names) {
    if (!ent.isDirectory()) continue
    if (ent.name.startsWith('.')) continue
    const dir = path.join(root, ent.name)
    const meta = readJsonSafe(path.join(dir, 'meta.json'))
    if (!meta || typeof meta !== 'object') continue
    const contentFile = path.join(dir, 'content.md')
    if (!fs.existsSync(contentFile)) continue
    let chars = Number(meta.chars) || 0
    if (!chars) {
      try { chars = fs.readFileSync(contentFile, 'utf8').length } catch {}
    }
    out.push({
      key: String(meta.key || ent.name),
      id: `book:${String(meta.key || ent.name)}`,
      kind: 'book',
      title: String(meta.title || meta.fullTitle || ent.name),
      authors: Array.isArray(meta.authors) ? meta.authors : [],
      publisher: String(meta.publisher || ''),
      fileName: 'content.md',
      chars,
      downloadedAt: String(meta.downloadedAt || ''),
      source: String(meta.source || ''),
      language: String(meta.language || ''),
      publishDate: String(meta.publishDate || ''),
    })
  }
  out.sort((a, b) => String(b.downloadedAt).localeCompare(String(a.downloadedAt)))
  return out
}

function readBook(key, deps) {
  try {
    const k = safeKey(key)
    const dir = bookDir(k, deps)
    const meta = readJsonSafe(path.join(dir, 'meta.json'))
    if (!meta) return { ok: false, error: 'not-found', message: '这本书还没有下载或目录已损坏' }
    const text = fs.readFileSync(path.join(dir, 'content.md'), 'utf8').replace(/^\uFEFF/, '')
    return { ok: true, key: k, dir, meta, text, chars: text.length }
  } catch (e) {
    return { ok: false, error: 'not-found', message: String((e && e.message) || e) }
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, data)
  try { fs.renameSync(tmp, file) } catch {
    try { fs.rmSync(file, { force: true }) } catch {}
    fs.renameSync(tmp, file)
  }
}

function cleanFormatList(formats) {
  const out = []
  for (const f of Array.isArray(formats) ? formats : []) {
    if (!f || typeof f !== 'object') continue
    const type = String(f.type || '').toLowerCase()
    if (!['txt', 'epub', 'html', 'pdf', 'md', 'markdown'].includes(type)) continue
    const item = { type }
    if (f.url) item.url = String(f.url)
    if (f.source) item.source = String(f.source)
    if (f.size) item.size = Number(f.size) || undefined
    out.push(item)
  }
  return out
}

// 原子落盘：先写临时目录，再 rename；已存在则跳过不覆盖
function saveBook(hit, format, buf, opts = {}) {
  const deps = opts.deps || {}
  const root = path.resolve(booksRoot(deps))
  const key = safeKey(hit && hit.key)
  const finalDir = bookDir(key, deps)
  if (exists(key, deps)) return { ok: true, exists: true, key, dir: finalDir }
  const task = String(opts.taskId || `t-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9_-]/g, '') || 't'
  const tmpRoot = path.join(root, '.tmp', task)
  const tmpDir = path.join(tmpRoot, key)
  const cleanupTmp = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {} }
  try {
    fs.mkdirSync(tmpDir, { recursive: true })
    const extract = extractBookText(format && format.type, buf, { maxChars: opts.maxChars || MAX_CONTENT_CHARS })
    if (!extract.ok) {
      cleanupTmp()
      return { ok: false, key, error: extract.error || 'extract-failed', message: extract.message || '正文提取失败' }
    }
    const content = String(extract.text || '').trim()
    if (!content) {
      cleanupTmp()
      return { ok: false, key, error: 'empty-text', message: '提取到的正文为空' }
    }
    fs.writeFileSync(path.join(tmpDir, 'content.md'), content + '\n', 'utf8')
    let originalFile = ''
    if (buf && Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= MAX_ORIGINAL_BYTES && ['txt', 'epub', 'html', 'pdf'].includes(format.type)) {
      originalFile = `original.${format.type}`
      try { fs.writeFileSync(path.join(tmpDir, originalFile), buf) } catch { originalFile = '' }
    }
    const now = new Date().toISOString()
    const meta = {
      id: `book:${key}`,
      key,
      isbn10: String(hit.isbn10 || ''),
      isbn13: String(hit.isbn13 || ''),
      title: String(hit.title || ''),
      fullTitle: String(hit.fullTitle || hit.title || ''),
      subtitle: String(hit.subtitle || ''),
      authors: Array.isArray(hit.authors) ? hit.authors.map(String) : [],
      publisher: String(hit.publisher || ''),
      publishDate: String(hit.publishDate || ''),
      language: String(hit.language || ''),
      pages: Number(hit.pages) || null,
      coverUrl: String(hit.coverUrl || ''),
      license: String(hit.license || ''),
      source: String(hit.source || format.source || ''),
      sourceId: String(hit.sourceId || ''),
      sourceUrl: String(hit.sourceUrl || ''),
      downloadedAt: now,
      formats: cleanFormatList(hit.formats),
      chosenFormat: String(format.type || ''),
      fileName: 'content.md',
      chars: content.length,
      sha256: sha256(content),
      originalFile: originalFile || undefined,
      extraction: { format: String(extract.format || format.type || ''), ok: true },
    }
    fs.writeFileSync(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
    fs.mkdirSync(root, { recursive: true })
    if (fs.existsSync(finalDir)) {
      cleanupTmp()
      return { ok: true, exists: true, key, dir: finalDir }
    }
    try {
      fs.renameSync(tmpDir, finalDir)
    } catch (e) {
      // 并发/已存在：若目标已有完整书籍则视为已存在
      if (exists(key, deps)) { cleanupTmp(); return { ok: true, exists: true, key, dir: finalDir } }
      cleanupTmp()
      return { ok: false, key, error: 'write-failed', message: String((e && e.message) || e) }
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
    return { ok: true, key, dir: finalDir, chars: content.length, meta }
  } catch (e) {
    cleanupTmp()
    return { ok: false, key, error: 'write-failed', message: String((e && e.message) || e) }
  }
}

function cleanupTaskTmp(taskId, deps) {
  try {
    const root = path.resolve(booksRoot(deps))
    const task = String(taskId || '').replace(/[^A-Za-z0-9_-]/g, '')
    if (!task) return
    fs.rmSync(path.join(root, '.tmp', task), { recursive: true, force: true })
  } catch {}
}

// ---------- 搜索缓存（data/book/.cache，TTL 24h） ----------

function searchCachePath(hash, deps) {
  const root = path.resolve(booksRoot(deps))
  return path.join(root, '.cache', `search-${String(hash || '').replace(/[^a-f0-9]/gi, '').slice(0, 32)}.json`)
}

function readSearchCache(hash, deps, ttlMs = 24 * 3600 * 1000) {
  try {
    const file = searchCachePath(hash, deps)
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object' || !Array.isArray(j.hits)) return null
    if (Date.now() - Number(j.at || 0) > ttlMs) return null
    return j
  } catch {
    return null
  }
}

function writeSearchCache(hash, payload, deps) {
  try {
    const file = searchCachePath(hash, deps)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), ...payload }), 'utf8')
  } catch {}
}

// ---------- 长书按问题相关段落截取 ----------

function queryKeywords(q) {
  const s = String(q || '')
  const words = []
  const seen = new Set()
  const push = (w) => {
    const t = String(w || '').trim().toLowerCase()
    if (!t || seen.has(t)) return
    seen.add(t)
    words.push(t)
  }
  for (const m of s.match(/[A-Za-z0-9_]{2,}/g) || []) push(m)
  for (const chunk of s.split(/[^\u4e00-\u9fff]+/)) {
    if (!chunk) continue
    if (chunk.length <= 2) { push(chunk); continue }
    for (let i = 0; i + 2 <= chunk.length; i++) push(chunk.slice(i, i + 2))
  }
  return words.slice(0, 40)
}

function splitSections(text) {
  const lines = String(text || '').split(/\r?\n/)
  const sections = []
  let cur = { heading: '', lines: [], start: 0 }
  const flush = () => {
    const body = cur.lines.join('\n').trim()
    if (body) sections.push({ heading: cur.heading, text: body })
    cur = { heading: '', lines: [], start: 0 }
  }
  for (const line of lines) {
    if (/^#{1,4}\s+/.test(line)) {
      flush()
      cur.heading = line.replace(/^#{1,4}\s+/, '').trim()
      cur.lines.push(line)
    } else {
      cur.lines.push(line)
    }
  }
  flush()
  if (!sections.length) {
    const paras = String(text || '').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean)
    let buf = []
    let size = 0
    for (const p of paras) {
      buf.push(p)
      size += p.length
      if (size >= 1200) { sections.push({ heading: '', text: buf.join('\n\n') }); buf = []; size = 0 }
    }
    if (buf.length) sections.push({ heading: '', text: buf.join('\n\n') })
  }
  return sections
}

function extractRelevantExcerpt(key, query, maxChars, deps) {
  const max = Math.max(500, Number(maxChars) || 30000)
  const book = readBook(key, deps)
  if (!book || !book.ok) return { ok: false, error: 'not-found', message: (book && book.message) || '读取电子书失败' }
  const full = book.text || ''
  const meta = book.meta || {}
  if (full.length <= max) {
    return { ok: true, key: book.key, meta, text: full, totalChars: full.length, usedChars: full.length, truncated: false, note: '' }
  }
  const words = queryKeywords(query)
  const sections = splitSections(full)
  const scored = sections.map((sec, idx) => {
    const hay = (sec.heading + '\n' + sec.text).toLowerCase()
    let score = 0
    for (const w of words) {
      if (!w) continue
      const c = hay.split(w).length - 1
      if (c > 0) score += Math.min(8, c) * (sec.heading && sec.heading.toLowerCase().includes(w) ? 2 : 1)
    }
    return { idx, sec, score }
  })
  let picked = []
  if (words.length) {
    const ranked = scored.slice().sort((a, b) => b.score - a.score || a.idx - b.idx)
    let used = 0
    for (const s of ranked) {
      if (s.score <= 0) break
      if (used >= max) break
      const remain = max - used
      const piece = s.sec.text.length <= remain ? s.sec.text : s.sec.text.slice(0, remain)
      picked.push({ idx: s.idx, text: piece })
      used += piece.length + 2
    }
  }
  if (!picked.length) {
    // 没有命中关键词：取开头并明确告知截断
    const text = full.slice(0, max)
    return {
      ok: true, key: book.key, meta, text,
      totalChars: full.length, usedChars: text.length, truncated: true,
      note: `电子书正文较长，已提供前 ${text.length} 字（全书 ${full.length} 字）`,
    }
  }
  picked.sort((a, b) => a.idx - b.idx)
  let text = picked.map((p) => p.text).join('\n\n…\n\n').trim()
  if (text.length > max) text = text.slice(0, max)
  return {
    ok: true, key: book.key, meta, text,
    totalChars: full.length, usedChars: text.length, truncated: true,
    note: `已按问题相关段落截取 ${text.length} 字（全书 ${full.length} 字）`,
  }
}

function removeBook(key, deps) {
  let dir
  try { dir = bookDir(key, deps) } catch { return { ok: false, error: 'invalid-book-key' } }
  if (!fs.existsSync(dir)) return { ok: false, error: 'not-found', message: '书籍不存在' }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return { ok: true, key: String(key) }
  } catch (e) {
    return { ok: false, error: 'remove-failed', message: String((e && e.message) || e) }
  }
}

function bookStats(deps) {
  const books = listBooks(deps)
  let totalBytes = 0
  let originalBytes = 0
  const byFormat = {}
  for (const b of books) {
    let dir = ''
    try { dir = bookDir(b.key, deps) } catch { continue }
    let files = []
    try { files = fs.readdirSync(dir) } catch { continue }
    for (const name of files) {
      let st = null
      try { st = fs.statSync(path.join(dir, name)) } catch { continue }
      totalBytes += st.size
      if (name.startsWith('original.')) originalBytes += st.size
    }
    const fmt = String(b.chosenFormat || b.format || '').toLowerCase() || 'txt'
    byFormat[fmt] = (byFormat[fmt] || 0) + 1
  }
  return { count: books.length, totalChars: books.reduce((n, b) => n + (Number(b.chars) || 0), 0), totalBytes, originalBytes, byFormat }
}

module.exports = {
  booksRoot,
  writeFileAtomic,
  safeKey,
  bookDir,
  exists,
  listBooks,
  readBook,
  saveBook,
  removeBook,
  bookStats,
  cleanupTaskTmp,
  readSearchCache,
  writeSearchCache,
  extractRelevantExcerpt,
  splitSections,
  queryKeywords,
  cleanFormatList,
}
