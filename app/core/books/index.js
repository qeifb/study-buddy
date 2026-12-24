'use strict'

// 书籍全文索引（M3c / 计划 2.8 P0）：data/book/.index/books.sqlite
// SQLite FTS5 trigram（≥3 字/词）+ 2 字及以下 LIKE 回退；片段/章节定位；删除同步清理。
const fs = require('node:fs')
const path = require('node:path')
const store = require('./store')

function booksRoot(deps) {
  return store.booksRoot(deps)
}
function indexDir(deps) { return path.join(booksRoot(deps), '.index') }
function dbFile(deps) { return path.join(indexDir(deps), 'books.sqlite') }

function getSqlite() {
  try { return require('node:sqlite') } catch { return null }
}

function openDb(deps) {
  const sq = getSqlite()
  if (!sq || typeof sq.DatabaseSync !== 'function') return { ok: false, error: 'sqlite-unavailable', message: '当前运行时不支持 node:sqlite，无法建立全文索引' }
  try {
    fs.mkdirSync(indexDir(deps), { recursive: true })
    const db = new sq.DatabaseSync(dbFile(deps))
    db.exec('CREATE TABLE IF NOT EXISTS books_meta (key TEXT PRIMARY KEY, title TEXT, authors TEXT, chars INTEGER, updated_at INTEGER);')
    db.exec('CREATE TABLE IF NOT EXISTS books_body (key TEXT PRIMARY KEY, body TEXT);')
    let fts = true
    try {
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS books_fts USING fts5(key UNINDEXED, title, body, tokenize='trigram');")
    } catch {
      fts = false
    }
    return { ok: true, db, fts }
  } catch (e) {
    return { ok: false, error: 'index-open-failed', message: String((e && e.message) || e) }
  }
}

function indexBook(key, deps) {
  const book = store.readBook(key, deps)
  if (!book || !book.ok) return { ok: false, error: 'book-not-found' }
  const opened = openDb(deps)
  if (!opened.ok) return opened
  const { db, fts } = opened
  try {
    const title = String((book.meta && (book.meta.title || book.meta.fullTitle)) || book.key)
    const authors = Array.isArray(book.meta && book.meta.authors) ? book.meta.authors.join(' / ') : ''
    const body = String(book.text || '')
    db.prepare('DELETE FROM books_meta WHERE key = ?').run(book.key)
    db.prepare('DELETE FROM books_body WHERE key = ?').run(book.key)
    db.prepare('INSERT INTO books_meta(key,title,authors,chars,updated_at) VALUES (?,?,?,?,?)').run(book.key, title, authors, body.length, Date.now())
    db.prepare('INSERT INTO books_body(key,body) VALUES (?,?)').run(book.key, body)
    if (fts) {
      try { db.prepare('DELETE FROM books_fts WHERE key = ?').run(book.key) } catch {}
      db.prepare('INSERT INTO books_fts(key,title,body) VALUES (?,?,?)').run(book.key, title, body)
    }
    return { ok: true, key: book.key, chars: body.length }
  } catch (e) {
    return { ok: false, error: 'index-write-failed', message: String((e && e.message) || e) }
  } finally {
    try { db.close() } catch {}
  }
}

function removeBook(key, deps) {
  const k = String(key || '')
  if (!fs.existsSync(dbFile(deps))) return { ok: true, removed: 0 }
  const opened = openDb(deps)
  if (!opened.ok) return opened
  const { db, fts } = opened
  try {
    db.prepare('DELETE FROM books_meta WHERE key = ?').run(k)
    db.prepare('DELETE FROM books_body WHERE key = ?').run(k)
    if (fts) { try { db.prepare('DELETE FROM books_fts WHERE key = ?').run(k) } catch {} }
    return { ok: true, key: k }
  } catch (e) {
    return { ok: false, error: 'index-remove-failed', message: String((e && e.message) || e) }
  } finally {
    try { db.close() } catch {}
  }
}

function rebuildIndex(deps) {
  const books = store.listBooks(deps)
  const opened = openDb(deps)
  if (!opened.ok) return opened
  try {
    opened.db.exec('DELETE FROM books_meta; DELETE FROM books_body;')
    if (opened.fts) { try { opened.db.exec('DELETE FROM books_fts;') } catch {} }
  } catch {}
  try { opened.db.close() } catch {}
  let indexed = 0
  const errors = []
  for (const b of books) {
    const r = indexBook(b.key, deps)
    if (r.ok) indexed++
    else errors.push({ key: b.key, error: r.error || r.message })
  }
  return { ok: true, indexed, total: books.length, errors }
}

function indexStatus(deps) {
  const books = store.listBooks(deps)
  const file = dbFile(deps)
  if (!fs.existsSync(file)) {
    return { ok: true, exists: false, dbFile: file, indexed: 0, totalBooks: books.length, stale: books.length > 0, engine: 'fts5-trigram+like', bytes: 0 }
  }
  const opened = openDb(deps)
  if (!opened.ok) return { ...opened, exists: true, dbFile: file, indexed: 0, totalBooks: books.length }
  try {
    const row = opened.db.prepare('SELECT COUNT(*) AS n FROM books_meta').get()
    const indexed = Number(row && row.n) || 0
    let bytes = 0
    try { bytes = fs.statSync(file).size } catch {}
    return { ok: true, exists: true, dbFile: file, indexed, totalBooks: books.length, stale: indexed !== books.length, engine: opened.fts ? 'fts5-trigram+like' : 'like', bytes }
  } catch (e) {
    return { ok: false, error: 'index-status-failed', message: String((e && e.message) || e) }
  } finally {
    try { opened.db.close() } catch {}
  }
}

function likeEscape(s) {
  return String(s || '').replace(/[\\%_]/g, (c) => '\\' + c)
}

function normForLike(s) {
  return String(s || '').replace(/\s+/g, ' ').trim()
}

function findSnippet(body, terms) {
  const sections = store.splitSections(body)
  const lowerTerms = terms.map((t) => String(t || '').toLowerCase()).filter(Boolean)
  let sectionIndex = 0
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]
    const hay = String(sec.text || '')
    const low = hay.toLowerCase()
    let bestPos = -1
    let bestTerm = ''
    let count = 0
    for (const t of lowerTerms) {
      let pos = low.indexOf(t)
      while (pos >= 0) {
        count++
        if (bestPos < 0 || pos < bestPos) { bestPos = pos; bestTerm = t }
        pos = low.indexOf(t, pos + Math.max(1, t.length))
      }
    }
    if (bestPos >= 0) {
      sectionIndex = i
      const start = Math.max(0, bestPos - 50)
      const end = Math.min(hay.length, bestPos + bestTerm.length + 80)
      const snippet = (start > 0 ? '…' : '') + hay.slice(start, end).replace(/\s+/g, ' ').trim() + (end < hay.length ? '…' : '')
      return { heading: sec.heading || '', sectionIndex, snippet, charOffset: bestPos, matchCount: count, sectionText: hay }
    }
  }
  return { heading: '', sectionIndex: 0, snippet: String(body || '').slice(0, 120).replace(/\s+/g, ' ').trim(), charOffset: 0, matchCount: 0, sectionText: '' }
}

function searchIndex(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const rawQ = String(p.query === undefined || p.query === null ? '' : p.query).trim()
  if (!rawQ) return { ok: false, error: 'empty-query', message: '请输入要检索的关键词' }
  if (rawQ.length > 80) return { ok: false, error: 'query-too-long', message: '关键词过长，请精简' }
  const limit = Math.max(1, Math.min(50, Number(p.limit) || 10))
  const offset = Math.max(0, Number(p.offset) || 0)
  const bookKey = String(p.bookKey || '').trim()
  const terms = rawQ.split(/\s+/).filter(Boolean)
  const useFtsQuery = terms.every((t) => t.length >= 3)
  if (!fs.existsSync(dbFile(deps))) {
    return { ok: true, results: [], total: 0, engine: 'none', hint: '尚未建立全文索引（下载或导入书籍后自动建立，也可点击「重建索引」）' }
  }
  const opened = openDb(deps)
  if (!opened.ok) return opened
  const { db, fts } = opened
  try {
    let keys = []
    let engine = 'like'
    if (fts && useFtsQuery) {
      const match = terms.map((t) => '"' + t.replace(/"/g, '""') + '"').join(' AND ')
      try {
        const rows = bookKey
          ? db.prepare('SELECT key FROM books_fts WHERE books_fts MATCH ? AND key = ?').all(match, bookKey)
          : db.prepare('SELECT key FROM books_fts WHERE books_fts MATCH ?').all(match)
        keys = rows.map((r) => String(r.key))
        engine = 'fts5-trigram'
      } catch {
        keys = []
      }
    }
    if (!keys.length) {
      engine = 'like'
      const clauses = []
      const params = []
      if (bookKey) { clauses.push('b.key = ?'); params.push(bookKey) }
      const termClauses = []
      for (const t of terms) {
        termClauses.push("(b.body LIKE ? ESCAPE '\\' OR m.title LIKE ? ESCAPE '\\')")
        const pat = `%${likeEscape(normForLike(t))}%`
        params.push(pat, pat)
      }
      const where = [clauses.length ? clauses[0] : '', termClauses.length ? '(' + termClauses.join(' AND ') + ')' : ''].filter(Boolean).join(' AND ')
      const sql = `SELECT b.key AS key, m.title AS title, m.authors AS authors, b.body AS body FROM books_body b JOIN books_meta m ON m.key = b.key${where ? ' WHERE ' + where : ''}`
      const rows = db.prepare(sql).all(...params)
      keys = rows.map((r) => String(r.key))
    }
    const results = []
    for (const k of keys) {
      const meta = db.prepare('SELECT key,title,authors,chars FROM books_meta WHERE key = ?').get(k)
      const bodyRow = db.prepare('SELECT body FROM books_body WHERE key = ?').get(k)
      if (!meta || !bodyRow) continue
      const sn = findSnippet(String(bodyRow.body || ''), terms)
      const matched = sn.matchCount > 0 || terms.every((t) => normForLike(String(meta.title || '')).toLowerCase().includes(t.toLowerCase()) || String(bodyRow.body || '').toLowerCase().includes(t.toLowerCase()))
      if (!matched) continue
      results.push({
        bookKey: k,
        title: String(meta.title || k),
        authors: String(meta.authors || ''),
        heading: sn.heading,
        sectionIndex: sn.sectionIndex,
        snippet: sn.snippet,
        charOffset: sn.charOffset,
        matchCount: sn.matchCount,
      })
    }
    const total = results.length
    const page = results.slice(offset, offset + limit)
    return { ok: true, query: rawQ, terms, engine, total, offset, limit, hasMore: offset + page.length < total, results: page }
  } catch (e) {
    return { ok: false, error: 'index-search-failed', message: String((e && e.message) || e) }
  } finally {
    try { db.close() } catch {}
  }
}

module.exports = {
  booksRoot,
  indexDir,
  dbFile,
  openDb,
  indexBook,
  removeBook,
  rebuildIndex,
  indexStatus,
  searchIndex,
  findSnippet,
}
