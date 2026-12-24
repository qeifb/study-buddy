'use strict'

// 书架管理（M3c / 计划 2.8 P0）：shelf.json、本地导入（EPUB/PDF/TXT/MD）、Calibre 只读导入、查重合并、备份恢复、搜索历史
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const store = require('./store')
const indexCore = require('./index')
const metadata = require('./metadata')
const { extractBookText } = require('./extract')

const SHELF_STATUS = ['want', 'reading', 'finished']
const SHELF_STATUS_LABEL = { want: '想读', reading: '在读', finished: '读完' }
const MAX_LOCAL_BYTES = 100 * 1024 * 1024

function booksRoot(deps) { return store.booksRoot(deps) }
function shelfFile(deps) { return path.join(booksRoot(deps), 'shelf.json') }
function historyFile(deps) { return path.join(booksRoot(deps), 'search-history.json') }

function readJson(file, fallback) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : fallback
  } catch { return fallback }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
}

function readShelf(deps) {
  const raw = readJson(shelfFile(deps), { version: 1, items: {}, updatedAt: 0 })
  const items = raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {}
  return { version: 1, items, updatedAt: Number(raw.updatedAt) || 0 }
}
function writeShelf(shelf, deps) {
  writeJson(shelfFile(deps), { version: 1, items: shelf.items || {}, updatedAt: Date.now() })
}

function normalizeItem(key, patch, prev) {
  const p = patch && typeof patch === 'object' ? patch : {}
  const cur = prev && typeof prev === 'object' ? prev : {}
  const out = {
    key: String(key || ''),
    status: SHELF_STATUS.includes(p.status) ? p.status : (SHELF_STATUS.includes(cur.status) ? cur.status : ''),
    favorite: p.favorite !== undefined ? Boolean(p.favorite) : Boolean(cur.favorite),
    tags: Array.isArray(p.tags) ? Array.from(new Set(p.tags.map((t) => String(t || '').trim()).filter(Boolean))).slice(0, 20) : (Array.isArray(cur.tags) ? cur.tags : []),
    rating: p.rating !== undefined ? Math.max(0, Math.min(5, Number(p.rating) || 0)) : (Number(cur.rating) || 0),
    addedAt: Number(cur.addedAt) || Date.now(),
    updatedAt: Date.now(),
  }
  if (p.source) out.source = String(p.source)
  else if (cur.source) out.source = cur.source
  if (p.title !== undefined) out.title = String(p.title || '').slice(0, 200)
  else if (cur.title) out.title = cur.title
  if (p.note !== undefined) out.note = String(p.note || '').slice(0, 500)
  else if (cur.note) out.note = cur.note
  return out
}

function updateShelfItem(key, patch, deps) {
  const k = String(key || '').trim()
  if (!k) return { ok: false, error: 'key-required', message: '缺少书籍 key' }
  const shelf = readShelf(deps)
  const item = normalizeItem(k, patch, shelf.items[k])
  shelf.items[k] = item
  writeShelf(shelf, deps)
  return { ok: true, item }
}

function removeShelfItem(key, deps) {
  const shelf = readShelf(deps)
  if (shelf.items[String(key || '')]) {
    delete shelf.items[String(key || '')]
    writeShelf(shelf, deps)
  }
  return { ok: true }
}

function getShelf(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const shelf = readShelf(deps)
  const books = store.listBooks(deps)
  const q = metadata.normalizeQuery(o.query || '')
  const nq = q.normalized
  const list = []
  for (const b of books) {
    const it = shelf.items[b.key] || {}
    const isLocal = /^(local-|calibre-)/.test(b.key) || /user-import|calibre/.test(String(b.source || ''))
    const entry = {
      key: b.key,
      id: b.id,
      title: b.title,
      authors: b.authors,
      publisher: b.publisher,
      language: b.language,
      publishDate: b.publishDate,
      chars: b.chars,
      source: b.source,
      downloadedAt: b.downloadedAt,
      status: it.status || '',
      statusLabel: it.status ? (SHELF_STATUS_LABEL[it.status] || it.status) : '未分类',
      favorite: Boolean(it.favorite),
      tags: Array.isArray(it.tags) ? it.tags : [],
      rating: Number(it.rating) || 0,
      note: it.note || '',
      rightsTier: isLocal ? 'user-imported' : metadata.inferRightsTier({ source: b.source, downloadable: true }),
      rightsLabel: isLocal ? metadata.RIGHTS_LABEL['user-imported'] : metadata.RIGHTS_LABEL[metadata.inferRightsTier({ source: b.source, downloadable: true })],
      workId: metadata.workIdOf({ title: b.title, authors: b.authors }),
    }
    if (o.status && o.status !== 'all') {
      if (o.status === 'downloaded') { /* all books are downloaded */ }
      else if (o.status === 'favorite') { if (!entry.favorite) continue }
      else if (o.status === 'unread' || o.status === 'want') { if (!(entry.status === 'want' || entry.status === '')) continue }
      else if (entry.status !== o.status) continue
    }
    if (o.favorite === true && !entry.favorite) continue
    if (o.tag && !entry.tags.includes(String(o.tag))) continue
    if (nq) {
      const hay = metadata.normText(`${entry.title} ${entry.authors.join(' ')} ${entry.tags.join(' ')}`)
      if (!hay.includes(nq) && !(metadata.isPinyinQuery(nq) && metadata.pinyinInitials(hay).includes(nq))) continue
    }
    list.push(entry)
  }
  // 想读但未下载（仅书架记录）
  for (const [k, it] of Object.entries(shelf.items || {})) {
    if (books.some((b) => b.key === k)) continue
    if (o.status && !['all', 'want', 'unread', 'favorite'].includes(o.status)) continue
    if (o.favorite === true && !it.favorite) continue
    if (o.tag && !(Array.isArray(it.tags) && it.tags.includes(String(o.tag)))) continue
    list.push({
      key: k, id: `book:${k}`, title: it.title || k, authors: [], publisher: '', language: '', publishDate: '',
      chars: 0, source: it.source || 'shelf-only', downloadedAt: '', status: it.status || '', statusLabel: it.status ? SHELF_STATUS_LABEL[it.status] : '未分类',
      favorite: Boolean(it.favorite), tags: it.tags || [], rating: Number(it.rating) || 0, note: it.note || '',
      rightsTier: 'catalog-only', rightsLabel: '仅书架记录（未下载）', downloaded: false, workId: metadata.workIdOf({ title: it.title || k, authors: [] }),
    })
  }
  list.sort((a, b) => String(b.downloadedAt || '').localeCompare(String(a.downloadedAt || '')) || String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'))
  const statusCounts = { all: list.length, downloaded: list.filter((x) => x.downloaded !== false).length, want: 0, reading: 0, finished: 0, favorite: 0 }
  for (const x of list) {
    if (x.status === 'want' || x.status === '') statusCounts.want++
    if (x.status === 'reading') statusCounts.reading++
    if (x.status === 'finished') statusCounts.finished++
    if (x.favorite) statusCounts.favorite++
  }
  return { ok: true, items: list, total: list.length, statusCounts, stats: store.bookStats(deps) }
}

function readBookMetaFile(key, deps) {
  try {
    const dir = store.bookDir(key, deps)
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))
    return meta && typeof meta === 'object' ? meta : null
  } catch { return null }
}

function removeBook(key, deps) {
  const k = String(key || '').trim()
  if (!k) return { ok: false, error: 'key-required' }
  const removed = store.removeBook(k, deps)
  try { indexCore.removeBook(k, deps) } catch {}
  removeShelfItem(k, deps)
  return removed.ok ? removed : removed
}

function formatFromExt(ext) {
  const e = String(ext || '').toLowerCase()
  if (e === '.epub') return { type: 'epub', label: 'EPUB' }
  if (e === '.pdf') return { type: 'pdf', label: 'PDF' }
  if (e === '.txt') return { type: 'txt', label: 'TXT' }
  if (e === '.md' || e === '.markdown') return { type: 'markdown', label: 'Markdown' }
  if (e === '.html' || e === '.htm') return { type: 'html', label: 'HTML' }
  return null
}

function existingHashIndex(deps) {
  const map = new Map()
  for (const b of store.listBooks(deps)) {
    const meta = readBookMetaFile(b.key, deps)
    if (meta && meta.sha256) map.set(String(meta.sha256), b.key)
  }
  return map
}

function importLocalFiles(filePaths, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const list = Array.isArray(filePaths) ? filePaths : (filePaths ? [filePaths] : [])
  const items = []
  const errors = []
  if (!list.length) return { ok: false, error: 'no-files', message: '没有选择要导入的本地书籍', items, errors }
  const existing = existingHashIndex(deps)
  for (const rawPath of list) {
    try {
      const src = path.resolve(String(rawPath || ''))
      let st
      try { st = fs.statSync(src) } catch { throw new Error('文件不存在') }
      if (!st.isFile()) throw new Error('不是文件')
      if (st.size > MAX_LOCAL_BYTES) throw new Error('文件超过 100MB 上限')
      const fmt = formatFromExt(path.extname(src))
      if (!fmt) throw new Error('不支持的格式（支持 EPUB / PDF / TXT / MD / HTML）')
      const buf = fs.readFileSync(src)
      const hash = crypto.createHash('sha256').update(buf).digest('hex')
      if (existing.has(hash)) {
        const k = existing.get(hash)
        const meta = readBookMetaFile(k, deps) || {}
        items.push({ key: k, title: meta.title || k, duplicate: true, chars: Number(meta.chars) || 0, format: fmt.type })
        continue
      }
      const key = `local-${hash.slice(0, 12)}`
      const baseTitle = path.basename(src).replace(/\.[^.]+$/, '').trim().slice(0, 200) || key
      const hit = {
        key,
        title: baseTitle,
        fullTitle: baseTitle,
        authors: o.authors || [],
        publisher: o.publisher || '本地导入',
        publishDate: '',
        language: /[\u4e00-\u9fff]/.test(baseTitle) ? 'zh' : '',
        license: 'user-imported',
        rightsTier: 'user-imported',
        userImported: true,
        source: String(o.source || 'user-import'),
        sourceId: key,
        sourceUrl: '',
        formats: [{ type: fmt.type, source: String(o.source || 'user-import') }],
      }
      const saved = store.saveBook(hit, { type: fmt.type, source: hit.source }, buf, { taskId: `local-${Date.now().toString(36)}`, deps })
      if (!saved || !saved.ok) {
        if (saved && saved.exists) { items.push({ key, title: baseTitle, duplicate: true }); continue }
        throw new Error((saved && (saved.message || saved.error)) || '写入失败')
      }
      existing.set(hash, key)
      try { indexCore.indexBook(key, deps) } catch {}
      updateShelfItem(key, { status: 'want', source: hit.source, title: baseTitle, addedAt: Date.now() }, deps)
      items.push({ key, title: baseTitle, duplicate: false, chars: saved.chars || 0, format: fmt.type })
    } catch (e) {
      errors.push({ file: String(rawPath || ''), error: String((e && e.message) || e) })
    }
  }
  return { ok: items.length > 0, items, errors, imported: items.filter((x) => !x.duplicate).length, duplicates: items.filter((x) => x.duplicate).length }
}

function walkEbookFiles(dir, maxDepth, depth, out) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of ents) {
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (depth < maxDepth && !ent.name.startsWith('.')) walkEbookFiles(abs, maxDepth, depth + 1, out)
    } else if (ent.isFile() && formatFromExt(path.extname(ent.name))) {
      out.push(abs)
    }
  }
  return out
}

function calibreImport(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const dir = path.resolve(String(p.dir || ''))
  if (!p.dir || !fs.existsSync(dir)) return { ok: false, error: 'dir-not-found', message: 'Calibre 书库目录不存在' }
  let st
  try { st = fs.statSync(dir) } catch { return { ok: false, error: 'dir-not-found' } }
  if (!st.isDirectory()) return { ok: false, error: 'not-directory', message: '请选择 Calibre 书库文件夹' }
  const files = []
  let found = 0
  const dbPath = path.join(dir, 'metadata.db')
  if (fs.existsSync(dbPath)) {
    let db = null
    try {
      const { DatabaseSync } = require('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      const rows = db.prepare('SELECT id, title, author_sort, path FROM books').all()
      for (const row of rows) {
        found++
        const folder = path.join(dir, String(row.path || ''))
        let ents = []
        try { ents = fs.readdirSync(folder) } catch { continue }
        for (const name of ents) {
          if (formatFromExt(path.extname(name))) files.push(path.join(folder, name))
        }
      }
    } catch (e) {
      // 数据库不可读时回退到目录扫描（只读）
      try { if (db) db.close() } catch {}
      db = null
      const scanned = walkEbookFiles(dir, 3, 0, [])
      found = scanned.length
      files.push(...scanned)
    } finally {
      try { if (db) db.close() } catch {}
    }
  } else {
    const scanned = walkEbookFiles(dir, 3, 0, [])
    found = scanned.length
    files.push(...scanned)
  }
  if (!files.length) return { ok: false, error: 'no-books', message: '在该目录下没有找到可导入的 EPUB / PDF / TXT / MD 文件', readOnly: true, found }
  const r = importLocalFiles(files, { source: 'calibre' }, deps)
  return { ok: r.ok, readOnly: true, found, imported: r.imported || 0, duplicates: r.duplicates || 0, items: r.items || [], errors: r.errors || [], message: r.ok ? '' : (r.message || '导入失败') }
}

function findDuplicates(deps) {
  const books = store.listBooks(deps)
  const byWork = new Map()
  const byHash = new Map()
  for (const b of books) {
    const meta = readBookMetaFile(b.key, deps) || {}
    const wk = metadata.workIdOf({ title: b.title, authors: b.authors })
    if (!byWork.has(wk)) byWork.set(wk, [])
    byWork.get(wk).push(b)
    const hash = String(meta.sha256 || '')
    if (hash) {
      if (!byHash.has(hash)) byHash.set(hash, [])
      byHash.get(hash).push(b)
    }
  }
  const groups = []
  const seen = new Set()
  for (const [hash, arr] of byHash.entries()) {
    if (arr.length > 1) {
      const keys = arr.map((x) => x.key).sort().join('|')
      if (!seen.has(keys)) { seen.add(keys); groups.push({ reason: 'same-content', hash, items: arr.map((b) => ({ key: b.key, title: b.title, authors: b.authors, chars: b.chars })) }) }
    }
  }
  for (const [wk, arr] of byWork.entries()) {
    if (arr.length > 1) {
      const keys = arr.map((x) => x.key).sort().join('|')
      if (!seen.has(keys)) { seen.add(keys); groups.push({ reason: 'same-work', workId: wk, items: arr.map((b) => ({ key: b.key, title: b.title, authors: b.authors, chars: b.chars })) }) }
    }
  }
  return { ok: true, groups, totalGroups: groups.length }
}

function mergeDuplicates(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const keepKey = String(p.keepKey || '').trim()
  const removeKeys = Array.isArray(p.removeKeys) ? p.removeKeys.map(String).filter((k) => k && k !== keepKey) : []
  if (!keepKey || !removeKeys.length) return { ok: false, error: 'invalid-merge', message: '请指定保留的书与要合并删除的重复项' }
  const shelf = readShelf(deps)
  const keep = shelf.items[keepKey] || {}
  const merged = { ...keep }
  const tags = new Set(Array.isArray(keep.tags) ? keep.tags : [])
  let removed = 0
  for (const k of removeKeys) {
    const it = shelf.items[k]
    if (it) {
      if (Array.isArray(it.tags)) for (const t of it.tags) tags.add(t)
      if (it.favorite) merged.favorite = true
      if ((!merged.status || merged.status === 'want') && (it.status === 'reading' || it.status === 'finished')) merged.status = it.status
      if ((Number(it.rating) || 0) > (Number(merged.rating) || 0)) merged.rating = it.rating
      if (!merged.title && it.title) merged.title = it.title
    }
    const r = removeBook(k, deps)
    if (r.ok) removed++
    delete shelf.items[k]
  }
  merged.tags = Array.from(tags)
  shelf.items[keepKey] = normalizeItem(keepKey, merged, keep)
  writeShelf(shelf, deps)
  return { ok: true, keepKey, removed }
}

function backupShelf(deps) {
  const file = path.join(booksRoot(deps), `shelf-backup-${Date.now()}.json`)
  const payload = { version: 1, exportedAt: new Date().toISOString(), shelf: readShelf(deps), books: store.listBooks(deps), stats: store.bookStats(deps) }
  writeJson(file, payload)
  return { ok: true, file, count: payload.books.length }
}

function restoreShelf(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const file = String(p.path || '').trim()
  if (!file) return { ok: false, error: 'path-required', message: '请提供备份文件路径' }
  let obj
  try { obj = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return { ok: false, error: 'invalid-backup', message: '备份文件不是有效 JSON' } }
  if (!obj || Number(obj.version) !== 1 || !obj.shelf || typeof obj.shelf !== 'object' || !obj.shelf.items) return { ok: false, error: 'unsupported-backup', message: '备份文件格式不受支持' }
  const cur = readShelf(deps)
  let restored = 0
  for (const [k, it] of Object.entries(obj.shelf.items)) {
    if (!it || typeof it !== 'object') continue
    const prev = cur.items[k]
    if (!prev || (Number(it.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
      cur.items[k] = normalizeItem(k, it, prev)
      restored++
    }
  }
  writeShelf(cur, deps)
  return { ok: true, restored, total: Object.keys(cur.items).length }
}

function readHistory(deps) {
  const raw = readJson(historyFile(deps), { version: 1, items: [] })
  const items = Array.isArray(raw.items) ? raw.items.filter((x) => x && x.query).slice(0, 30) : []
  return { version: 1, items }
}
function addHistory(entry, deps) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const q = String(e.query || '').trim()
  if (!q) return { ok: false }
  const cur = readHistory(deps)
  const next = [{ query: q, mode: String(e.mode || 'name'), at: Date.now(), hits: Number(e.hits) || 0 }].concat(cur.items.filter((x) => !(x.query === q && x.mode === String(e.mode || 'name')))).slice(0, 20)
  writeJson(historyFile(deps), { version: 1, items: next })
  return { ok: true, items: next }
}
function clearHistory(deps) {
  writeJson(historyFile(deps), { version: 1, items: [] })
  return { ok: true, items: [] }
}
function hotQueries(deps) {
  const cur = readHistory(deps)
  const map = new Map()
  for (const it of cur.items) map.set(it.query, (map.get(it.query) || 0) + 1)
  // 常见学科热词 + 历史词
  const seeds = ['机器学习', '深度学习', '人工智能', '线性代数', '概率论', '红楼梦', '中国哲学', '开放教材']
  for (const s of seeds) if (!map.has(s)) map.set(s, 1)
  return Array.from(map.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([q]) => q)
}

module.exports = {
  SHELF_STATUS,
  SHELF_STATUS_LABEL,
  shelfFile,
  historyFile,
  readShelf,
  writeShelf,
  updateShelfItem,
  removeShelfItem,
  getShelf,
  removeBook,
  importLocalFiles,
  calibreImport,
  findDuplicates,
  mergeDuplicates,
  backupShelf,
  restoreShelf,
  readHistory,
  addHistory,
  clearHistory,
  hotQueries,
}
