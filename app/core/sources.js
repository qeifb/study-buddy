'use strict'

// 统一素材库（M1 / 计划 1.2）：
// - 统一 SourceRef：log / media / book / pdf / webclip / image / audio / slide
// - 复用现有课程日志 / 媒体日志 / 电子书；新增导入素材落 data/sources/<kind>/<safeKey>/
// - 导入去重（sha256）、健康检查、读取（截断透明）、素材快照

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')
const lessons = require('./lessons')
const mediaCore = require('./media')
const booksCore = require('./books')
const extract = require('./sources/extract')

const IMPORT_KINDS = ['pdf', 'webclip', 'image', 'audio', 'slide']
const ALL_KINDS = ['log', 'media', 'book', ...IMPORT_KINDS]
const MAX_IMPORT_BYTES = 50 * 1024 * 1024
const DEFAULT_READ_LIMIT = 200000

const EXT_KIND = {
  '.pdf': 'pdf',
  '.html': 'webclip', '.htm': 'webclip', '.md': 'webclip', '.txt': 'webclip', '.markdown': 'webclip',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image', '.bmp': 'image',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.flac': 'audio', '.ogg': 'audio', '.aac': 'audio',
  '.pptx': 'slide', '.ppt': 'slide', '.docx': 'slide', '.doc': 'slide',
}

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function logsDir(deps) {
  return deps && typeof deps.logsDir === 'string' && deps.logsDir.trim() ? path.resolve(deps.logsDir.trim()) : paths.getLogsDir()
}
function sourcesRoot(deps) {
  if (deps && typeof deps.sourcesRoot === 'string' && deps.sourcesRoot.trim()) return path.resolve(deps.sourcesRoot.trim())
  return path.join(dataDir(deps), 'sources')
}
function booksDepsFor(deps) {
  if (deps && deps.booksDeps && typeof deps.booksDeps === 'object') return deps.booksDeps
  return { booksRoot: path.join(dataDir(deps), 'book') }
}
function relData(file, deps) {
  const abs = path.resolve(file)
  const base = dataDir(deps)
  const rel = path.relative(base, abs)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return 'data/' + rel.replace(/\\/g, '/')
  return abs
}

function sha256Buf(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex')
}
function sha256Text(text) {
  return 'sha256:' + crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

function safeKey(raw) {
  const s = String(raw || '').trim()
  const k = s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.-]+$/g, '').slice(0, 80)
  if (!k || k === '.' || k.includes('..')) throw new Error('invalid-source-key')
  return k
}

function sourceDir(kind, key, deps) {
  if (!IMPORT_KINDS.includes(kind)) throw new Error('invalid-source-kind')
  const root = path.resolve(sourcesRoot(deps))
  const abs = path.resolve(root, kind, safeKey(key))
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid-source-key')
  return abs
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return null }
}
function writeJson(file, obj) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
}

function detectKind(filePath, wanted) {
  if (wanted && IMPORT_KINDS.includes(wanted)) return wanted
  const ext = path.extname(String(filePath || '')).toLowerCase()
  return EXT_KIND[ext] || 'webclip'
}

function cleanTitle(name) {
  return String(name || '').replace(/\.[^.]+$/, '').trim().slice(0, 200) || '未命名素材'
}

// ---------- 列表 ----------

function listImported(deps) {
  const root = sourcesRoot(deps)
  const out = []
  for (const kind of IMPORT_KINDS) {
    const kdir = path.join(root, kind)
    let ents = []
    try { ents = fs.readdirSync(kdir, { withFileTypes: true }) } catch { continue }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const dir = path.join(kdir, ent.name)
      const meta = readJson(path.join(dir, 'meta.json'))
      if (!meta || typeof meta !== 'object') continue
      const contentFile = path.join(dir, 'content.md')
      let chars = Number(meta.chars) || 0
      if (!chars && fs.existsSync(contentFile)) {
        try { chars = fs.readFileSync(contentFile, 'utf8').length } catch {}
      }
      out.push({
        id: `${kind}:${meta.key || ent.name}`,
        kind,
        key: String(meta.key || ent.name),
        title: String(meta.title || ent.name),
        file: relData(contentFile, deps),
        locator: { chars, durationSec: Number(meta.durationSec) || 0 },
        chars,
        mtimeMs: Number(meta.mtimeMs) || 0,
        hash: String(meta.hash || ''),
        addedAt: Number(meta.addedAt) || 0,
        extraction: meta.extraction && typeof meta.extraction === 'object' ? meta.extraction : null,
      })
    }
  }
  out.sort((a, b) => (b.addedAt || b.mtimeMs || 0) - (a.addedAt || a.mtimeMs || 0))
  return out
}

function listLogsAsSources(deps) {
  const dir = logsDir(deps)
  const out = []
  let logs = []
  try { logs = lessons.listLogs(dir, deps && deps.courseNamesFile ? { courseNamesFile: deps.courseNamesFile } : undefined) } catch { logs = [] }
  for (const l of logs) {
    let rel = ''
    try { rel = path.relative(dir, l.file).replace(/\\/g, '/') } catch {}
    if (!rel) continue
    let chars = 0
    try { const rd = lessons.readLog(l.file); if (rd) chars = rd.chars || 0 } catch {}
    out.push({
      id: `log:${rel}`,
      kind: 'log',
      title: String(l.title || path.basename(rel)),
      file: relData(l.file, deps),
      locator: { chars, durationSec: Number(l.durationSec) || 0, course: l.course || '' },
      chars,
      mtimeMs: Number(l.mtime) || 0,
      hash: '',
      addedAt: 0,
    })
  }
  let medias = []
  try { medias = mediaCore.listMediaLogs(dir) } catch { medias = [] }
  for (const m of medias) {
    let chars = 0
    try { const rd = lessons.readLog(m.file); if (rd) chars = rd.chars || 0 } catch {}
    out.push({
      id: `media:${path.basename(m.file)}`,
      kind: 'media',
      title: String(m.title || m.name || ''),
      file: relData(m.file, deps),
      locator: { chars, durationSec: Number(lessons.mmssToSec(m.duration)) || 0, segments: Number(m.segments) || 0 },
      chars,
      mtimeMs: Number(m.mtime) || 0,
      hash: '',
      addedAt: 0,
    })
  }
  return out
}

function listBooksAsSources(deps) {
  const out = []
  let list = []
  try { list = booksCore.listBooks(booksDepsFor(deps)) } catch { list = [] }
  for (const b of list) {
    out.push({
      id: `book:${b.key}`,
      kind: 'book',
      title: String(b.title || b.key),
      file: `data/book/${b.key}/content.md`,
      locator: { chars: Number(b.chars) || 0, durationSec: 0, authors: b.authors || [], publisher: b.publisher || '' },
      chars: Number(b.chars) || 0,
      mtimeMs: 0,
      hash: '',
      addedAt: 0,
    })
  }
  return out
}

function listSources(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const kinds = Array.isArray(o.kinds) && o.kinds.length ? new Set(o.kinds) : null
  let items = []
  try { items = items.concat(listLogsAsSources(deps)) } catch {}
  try { items = items.concat(listBooksAsSources(deps)) } catch {}
  try { items = items.concat(listImported(deps)) } catch {}
  if (kinds) items = items.filter((s) => kinds.has(s.kind))
  items.sort((a, b) => (b.mtimeMs || b.addedAt || 0) - (a.mtimeMs || a.addedAt || 0))
  return { ok: true, sources: items }
}

// ---------- 读取 ----------

function resolveInside(baseDir, rel) {
  const s = String(rel || '').replace(/\\/g, '/')
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.split('/').includes('..')) return null
  const base = path.resolve(baseDir)
  const abs = path.resolve(base, s)
  const r = path.relative(base, abs)
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return null
  return abs
}

function readImported(kind, key, maxChars, deps) {
  const dir = sourceDir(kind, key, deps)
  const meta = readJson(path.join(dir, 'meta.json'))
  if (!meta) return { ok: false, error: 'not-found', message: '素材不存在或目录已损坏' }
  let text = ''
  try { text = fs.readFileSync(path.join(dir, 'content.md'), 'utf8').replace(/^\uFEFF/, '') } catch {}
  const totalChars = text.length
  const limit = maxChars > 0 ? maxChars : DEFAULT_READ_LIMIT
  const truncated = totalChars > limit
  if (truncated) text = text.slice(0, limit)
  return {
    ok: true,
    id: `${kind}:${meta.key || key}`,
    kind,
    title: String(meta.title || key),
    text,
    chars: text.length,
    totalChars,
    truncated,
    file: relData(path.join(dir, 'content.md'), deps),
    hash: String(meta.hash || ''),
    meta,
  }
}

function readSource(sourceId, opts, deps) {
  const id = String(sourceId || '').trim()
  const ci = id.indexOf(':')
  if (ci <= 0) return { ok: false, error: 'invalid-source-id', message: '素材编号无效' }
  const kind = id.slice(0, ci)
  const rest = id.slice(ci + 1)
  const o = opts && typeof opts === 'object' ? opts : {}
  const maxChars = Number(o.maxChars) > 0 ? Number(o.maxChars) : 0
  if (kind === 'log' || kind === 'media') {
    const abs = resolveInside(logsDir(deps), rest)
    if (!abs) return { ok: false, error: 'invalid-source-id', message: '素材路径无效' }
    const rd = lessons.readLog(abs)
    if (!rd) return { ok: false, error: 'not-found', message: '素材不存在或无法解析' }
    let text = String(rd.transcript || '')
    if (!text) {
      try {
        const raw = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')
        text = raw
      } catch {}
    }
    const totalChars = text.length
    const limit = maxChars > 0 ? maxChars : DEFAULT_READ_LIMIT
    const truncated = totalChars > limit
    if (truncated) text = text.slice(0, limit)
    return {
      ok: true,
      id: `${kind}:${rest}`,
      kind: kind === 'media' ? 'media' : 'log',
      title: String(rd.title || path.basename(abs, '.md')),
      text,
      chars: text.length,
      totalChars,
      truncated,
      file: relData(abs, deps),
      meta: rd,
    }
  }
  if (kind === 'book') {
    const r = booksCore.readBook(rest, booksDepsFor(deps))
    if (!r || !r.ok) return { ok: false, error: 'not-found', message: (r && r.message) || '电子书不存在' }
    let text = String(r.text || '')
    const totalChars = text.length
    const limit = maxChars > 0 ? maxChars : DEFAULT_READ_LIMIT
    const truncated = totalChars > limit
    if (truncated) text = text.slice(0, limit)
    return {
      ok: true,
      id: `book:${r.key}`,
      kind: 'book',
      title: String((r.meta && (r.meta.title || r.meta.fullTitle)) || r.key),
      text,
      chars: text.length,
      totalChars,
      truncated,
      file: `data/book/${r.key}/content.md`,
      hash: '',
      meta: r.meta,
    }
  }
  if (IMPORT_KINDS.includes(kind)) return readImported(kind, rest, maxChars, deps)
  return { ok: false, error: 'unsupported-kind', message: '不支持的素材类型' }
}

// ---------- 导入 ----------

async function extractByKind(kind, ext, buf) {
  if (kind === 'pdf') {
    const r = extract.pdfText(buf)
    if (r.ok) return { ok: true, format: 'pdf', text: r.text, pages: r.pages || 0 }
    return { ok: false, format: 'pdf', reason: r.reason || 'no-text-layer', note: r.note || 'PDF 文本层为空，需要 OCR（本地 OCR 未安装）', text: '' }
  }
  if (kind === 'slide') {
    try {
      if (ext === '.pptx' || ext === '.ppt') {
        const r = await extract.pptxText(buf)
        if (r.ok) return { ok: true, format: 'pptx', text: r.text, pages: r.pages || 0 }
        return { ok: false, format: 'pptx', reason: r.reason || 'empty', text: '' }
      }
      if (ext === '.docx' || ext === '.doc') {
        const r = await extract.docxText(buf)
        if (r.ok) return { ok: true, format: 'docx', text: r.text }
        return { ok: false, format: 'docx', reason: r.reason || 'empty', text: '' }
      }
    } catch (e) {
      return { ok: false, format: ext.replace('.', ''), reason: 'parse-failed', note: String((e && e.message) || e), text: '' }
    }
    return { ok: false, format: 'slide', reason: 'unsupported-format', text: '' }
  }
  if (kind === 'webclip') {
    const text = String(buf.toString('utf8') || '').replace(/^\uFEFF/, '')
    if (ext === '.html' || ext === '.htm') {
      const t = extract.htmlToText(text)
      return { ok: Boolean(t), format: 'html', text: t, reason: t ? '' : 'empty' }
    }
    const t = extract.collapse(text)
    return { ok: Boolean(t), format: ext.replace('.', '') || 'text', text: t, reason: t ? '' : 'empty' }
  }
  if (kind === 'image') {
    return { ok: false, format: ext.replace('.', '') || 'image', reason: 'needs-vision', note: '图片素材需识图或 OCR 才能转为文字', text: '' }
  }
  if (kind === 'audio') {
    return { ok: false, format: ext.replace('.', '') || 'audio', reason: 'needs-transcribe', note: '录音素材需转写后才有文字内容', text: '' }
  }
  return { ok: false, format: 'unknown', reason: 'unsupported-kind', text: '' }
}

async function importFiles(filePaths, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const list = Array.isArray(filePaths) ? filePaths : (filePaths ? [filePaths] : [])
  const items = []
  const errors = []
  if (!list.length) return { ok: false, error: 'no-files', message: '没有选择要导入的文件', items, errors }
  // 现有导入素材按 hash 去重
  const existing = new Map()
  for (const s of listImported(deps)) if (s.hash) existing.set(s.hash, s)
  for (const rawPath of list) {
    try {
      const src = path.resolve(String(rawPath || ''))
      let st
      try { st = fs.statSync(src) } catch { throw new Error('文件不存在') }
      if (!st.isFile()) throw new Error('不是文件')
      if (st.size > MAX_IMPORT_BYTES) throw new Error('文件超过 50MB 上限')
      const ext = path.extname(src).toLowerCase()
      const kind = detectKind(src, o.kind)
      const buf = fs.readFileSync(src)
      const hash = sha256Buf(buf)
      const hit = existing.get(hash)
      if (hit) {
        items.push({ ...hit, duplicate: true })
        continue
      }
      const key = safeKey(`${kind}-${hash.slice(7, 19)}`)
      const dir = sourceDir(kind, key, deps)
      fs.mkdirSync(dir, { recursive: true })
      const origName = `original${ext || '.bin'}`
      fs.writeFileSync(path.join(dir, origName), buf)
      const ex = await extractByKind(kind, ext, buf)
      const text = ex.ok ? ex.text : ''
      const placeholder = ex.ok ? '' : `（${ex.note || '暂无可提取文字'}）`
      const content = ex.ok ? text : placeholder
      fs.writeFileSync(path.join(dir, 'content.md'), content, 'utf8')
      const title = cleanTitle(path.basename(src))
      const meta = {
        id: `${kind}:${key}`,
        kind,
        key,
        title,
        originalName: path.basename(src),
        ext: ext.replace('.', ''),
        bytes: st.size,
        hash,
        chars: content.length,
        mtimeMs: Math.round(st.mtimeMs),
        addedAt: Date.now(),
        extraction: { ok: Boolean(ex.ok), format: ex.format || '', reason: ex.reason || '', note: ex.note || '', pages: ex.pages || 0 },
      }
      writeJson(path.join(dir, 'meta.json'), meta)
      const ref = {
        id: meta.id,
        kind,
        key,
        title,
        file: relData(path.join(dir, 'content.md'), deps),
        locator: { chars: content.length, durationSec: 0 },
        chars: content.length,
        mtimeMs: meta.mtimeMs,
        hash,
        addedAt: meta.addedAt,
        extraction: meta.extraction,
      }
      existing.set(hash, ref)
      items.push(ref)
    } catch (e) {
      errors.push({ file: String(rawPath || ''), error: String((e && e.message) || e) })
    }
  }
  return { ok: items.length > 0, items, errors }
}

function removeSource(sourceId, deps) {
  const id = String(sourceId || '').trim()
  const ci = id.indexOf(':')
  if (ci <= 0) return { ok: false, error: 'invalid-source-id' }
  const kind = id.slice(0, ci)
  const key = id.slice(ci + 1)
  if (!IMPORT_KINDS.includes(kind)) return { ok: false, error: 'not-removable', message: '日志 / 电子书由原模块管理，不能在这里删除' }
  let dir
  try { dir = sourceDir(kind, key, deps) } catch { return { ok: false, error: 'invalid-source-id' } }
  if (!fs.existsSync(dir)) return { ok: false, error: 'not-found' }
  fs.rmSync(dir, { recursive: true, force: true })
  return { ok: true, id }
}

function healthCheck(sourceId, deps) {
  const id = String(sourceId || '').trim()
  const ci = id.indexOf(':')
  if (ci <= 0) return { ok: false, error: 'invalid-source-id', exists: false, readable: false, stale: false }
  const kind = id.slice(0, ci)
  const rest = id.slice(ci + 1)
  if (kind === 'log' || kind === 'media') {
    const abs = resolveInside(logsDir(deps), rest)
    const exists = Boolean(abs && fs.existsSync(abs))
    let chars = 0
    if (exists) { try { const rd = lessons.readLog(abs); chars = rd ? rd.chars || 0 : 0 } catch {} }
    return { ok: exists, id, kind, exists, readable: exists, chars, stale: false, message: exists ? '' : '原日志文件不存在或已移动' }
  }
  if (kind === 'book') {
    const r = booksCore.readBook(rest, booksDepsFor(deps))
    const exists = Boolean(r && r.ok)
    return { ok: exists, id, kind, exists, readable: exists, chars: exists ? r.chars || 0 : 0, stale: false, message: exists ? '' : '电子书不存在或目录已损坏' }
  }
  if (!IMPORT_KINDS.includes(kind)) return { ok: false, error: 'unsupported-kind', exists: false, readable: false, stale: false }
  let dir
  try { dir = sourceDir(kind, rest, deps) } catch { return { ok: false, error: 'invalid-source-id', exists: false, readable: false, stale: false } }
  const meta = readJson(path.join(dir, 'meta.json'))
  if (!meta) return { ok: false, id, kind, exists: fs.existsSync(dir), readable: false, stale: false, message: '素材元信息缺失或损坏' }
  const contentFile = path.join(dir, 'content.md')
  const exists = fs.existsSync(contentFile)
  let currentHash = ''
  try {
    const ext = String(meta.ext || '').replace(/[^a-z0-9]/gi, '')
    const orig = path.join(dir, ext ? `original.${ext}` : 'original.bin')
    if (fs.existsSync(orig)) currentHash = sha256Buf(fs.readFileSync(orig))
  } catch {}
  const stale = Boolean(meta.hash && currentHash && meta.hash !== currentHash)
  return {
    ok: exists,
    id,
    kind,
    exists,
    readable: exists,
    chars: exists ? (() => { try { return fs.readFileSync(contentFile, 'utf8').length } catch { return 0 } })() : 0,
    stale,
    expectedHash: String(meta.hash || ''),
    currentHash,
    extraction: meta.extraction || null,
    message: exists ? (stale ? '素材原始文件已被修改，历史依据可能已更新' : '') : '素材内容文件缺失',
  }
}

async function snapshotSource(projectId, sourceId, opts, deps) {
  const projects = require('./projects')
  const r = readSource(sourceId, { maxChars: 0 }, deps)
  if (!r.ok) return r
  const hash = r.hash || sha256Text(r.text)
  return projects.writeSnapshot(projectId, {
    sourceId: r.id,
    kind: r.kind,
    title: r.title,
    hash,
    text: r.text,
    truncated: Boolean(r.truncated),
  }, deps)
}

module.exports = {
  IMPORT_KINDS,
  ALL_KINDS,
  dataDir,
  sourcesRoot,
  sha256Buf,
  sha256Text,
  safeKey,
  sourceDir,
  listSources,
  listImported,
  readSource,
  importFiles,
  removeSource,
  healthCheck,
  snapshotSource,
}
