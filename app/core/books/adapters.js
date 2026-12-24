'use strict'

// 图书元数据/开放全文适配器：Open Library / Project Gutenberg(Gutendex) / Internet Archive / Google Books。
// 合规红线：仅接入公开目录与开放获取全文；borrowable / 借阅受限 / 仅预览 一律只展示目录，不可下载。

const SOURCE_LABEL = {
  gutendex: 'Project Gutenberg',
  openlibrary: 'Open Library',
  'internet-archive': 'Internet Archive',
  google: 'Google Books',
  standardebooks: 'Standard Ebooks',
  doab: 'DOAB',
  oapen: 'OAPEN',
  openalex: 'OpenAlex Books',
  openstax: 'OpenStax',
  libretexts: 'LibreTexts',
  'open-textbooks': 'Open Textbook Library',
  hathitrust: 'HathiTrust 公版',
  'chinese-external': '中文外链',
  shuge: '书格',
  ctext: 'Ctext（中国哲学书电子化计划）',
  'user-import': '本地导入',
  calibre: 'Calibre 导入',
}

const ALLOWED_DOWNLOAD_HOSTS = {
  gutendex: [/(^|\.)gutenberg\.org$/i, /(^|\.)pglaf\.org$/i, /(^|\.)gutenberg\.net$/i, /(^|\.)gutenberg\.ca$/i],
  'internet-archive': [/(^|\.)archive\.org$/i],
  standardebooks: [/(^|\.)standardebooks\.org$/i],
  doab: [/(^|\.)doabooks\.org$/i, /(^|\.)doab\.org$/i],
  oapen: [/(^|\.)oapen\.org$/i],
  openalex: [/(^|\.)openalex\.org$/i, /(^|\.)doabooks\.org$/i, /(^|\.)oapen\.org$/i, /(^|\.)openstax\.org$/i, /(^|\.)libretexts\.org$/i, /(^|\.)standardebooks\.org$/i, /(^|\.)archive\.org$/i],
  openstax: [/(^|\.)openstax\.org$/i],
  libretexts: [/(^|\.)libretexts\.org$/i],
  'open-textbooks': [/(^|\.)open\.umn\.edu$/i],
  hathitrust: [/(^|\.)hathitrust\.org$/i],
  shuge: [/(^|\.)shuge\.org$/i],
  ctext: [/(^|\.)ctext\.org$/i],
}

function clean(v) {
  return v === undefined || v === null ? '' : String(v).trim()
}

function getFetch(deps) {
  if (deps && typeof deps.fetch === 'function') return deps.fetch
  return typeof fetch === 'function' ? fetch : null
}

function timeoutController(ms) {
  const ctl = new AbortController()
  const timer = setTimeout(() => { try { ctl.abort() } catch {} }, Math.max(100, Number(ms) || 12000))
  if (typeof timer.unref === 'function') timer.unref()
  return { signal: ctl.signal, cancel: () => clearTimeout(timer), ctl }
}

async function fetchJson(url, opts = {}) {
  const deps = opts.deps || {}
  const f = getFetch(deps)
  if (!f) throw new Error('fetch-unavailable')
  const t = timeoutController(opts.timeoutMs || 12000)
  try {
    const res = await f(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...(opts.headers || {}) },
      signal: t.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`http-${res.status}`)
    try { return JSON.parse(text) } catch { throw new Error('bad-json') }
  } finally {
    try { t.cancel() } catch {}
  }
}

function shortErr(e) {
  const msg = String((e && e.message) || e || '')
  if (/abort/i.test(msg) || (e && e.name === 'AbortError')) return 'timeout'
  return msg.slice(0, 160) || 'error'
}

function cleanIsbn(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).replace(/[^0-9Xx]/g, '').toUpperCase()
  if (/^\d{13}$/.test(s) || /^\d{9}[\dX]$/.test(s)) return s
  return ''
}

function isbn10to13(isbn10) {
  const s = cleanIsbn(isbn10)
  if (!/^\d{9}[\dX]$/.test(s)) return ''
  const core = '978' + s.slice(0, 9)
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3)
  const check = (10 - (sum % 10)) % 10
  return core + String(check)
}

function pickIsbn(list, fallback) {
  const arr = []
  if (Array.isArray(list)) for (const v of list) arr.push(v)
  else if (list !== undefined && list !== null) arr.push(list)
  if (fallback) arr.push(fallback)
  let isbn13 = ''
  let isbn10 = ''
  for (const raw of arr) {
    const v = cleanIsbn(raw)
    if (!v) continue
    if (v.length === 13 && !isbn13) isbn13 = v
    else if (v.length === 10 && !isbn10) isbn10 = v
  }
  if (!isbn13 && isbn10) isbn13 = isbn10to13(isbn10)
  return { isbn10, isbn13 }
}

function authorsFrom(v) {
  if (Array.isArray(v)) {
    const out = []
    for (const x of v) {
      if (!x) continue
      if (typeof x === 'object') {
        const n = clean(x.name || x.author || x.title || '')
        if (n) out.push(n)
      } else {
        const s = clean(x)
        if (s) out.push(s)
      }
    }
    return out
  }
  const s = clean(v)
  if (!s) return []
  if (/^by\s+/i.test(s)) return s.replace(/^by\s+/i, '').split(/\s*;\s*/).map((x) => x.trim()).filter(Boolean)
  return [s]
}

function combineTitle(title, subtitle) {
  const t = clean(title)
  const s = clean(subtitle)
  if (!s || t.toLowerCase().includes(s.toLowerCase())) return t
  return t ? `${t}：${s}` : s
}

function normText(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function sanitizeKeyPart(s) {
  return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'book'
}

function makeKey(hit) {
  const h = hit || {}
  if (h.isbn13 && /^\d{13}$/.test(h.isbn13)) return h.isbn13
  if (h.isbn10 && /^\d{9}[\dX]$/.test(h.isbn10)) return h.isbn10
  return `${sanitizeKeyPart(h.source || 'book')}-${sanitizeKeyPart(h.sourceId || h.key || '')}`
}

function emptyHit(source, sourceId) {
  return {
    key: '',
    source,
    sourceId: clean(sourceId),
    isbn10: '',
    isbn13: '',
    title: '',
    subtitle: '',
    fullTitle: '',
    authors: [],
    publisher: '',
    publishDate: '',
    language: '',
    pages: null,
    coverUrl: '',
    description: '',
    downloadable: false,
    unavailableReason: '仅目录，暂无合法全文',
    formats: [],
    license: '',
    sourceUrl: '',
    sources: [],
    _iaCandidates: [],
  }
}

// ---------- Project Gutenberg / Gutendex ----------

function mapGutendexBook(b) {
  if (!b || b.id === undefined || b.id === null) return null
  const id = String(b.id)
  const fmts = b.formats && typeof b.formats === 'object' ? b.formats : {}
  const raw = { txt: [], epub: [], html: [] }
  for (const [k, v] of Object.entries(fmts)) {
    const key = String(k || '').toLowerCase()
    const url = clean(v)
    if (!/^https?:\/\//i.test(url)) continue
    if (key.startsWith('text/plain')) raw.txt.push(url)
    else if (key.includes('epub')) raw.epub.push(url)
    else if (key.startsWith('text/html')) raw.html.push(url)
  }
  const formats = []
  for (const type of ['txt', 'epub', 'html']) {
    const list = raw[type]
    if (!list.length) continue
    const pick = list.find((u) => /utf-?8/i.test(u)) || list[0]
    formats.push({ type, url: pick, source: 'gutendex' })
  }
  const copyright = b.copyright === true
  const h = emptyHit('gutendex', id)
  h.title = clean(b.title)
  h.subtitle = clean(b.subtitle)
  h.fullTitle = combineTitle(h.title, h.subtitle)
  h.authors = authorsFrom(b.authors)
  h.publisher = clean(b.publisher)
  h.publishDate = ''
  h.language = Array.isArray(b.languages) ? b.languages.join(', ') : clean(b.languages)
  h.coverUrl = /^https?:\/\//i.test(clean(fmts['image/jpeg'])) ? clean(fmts['image/jpeg']) : ''
  h.description = Array.isArray(b.subjects) ? b.subjects.slice(0, 4).join('；') : ''
  h.formats = formats
  h.downloadable = !copyright && formats.length > 0
  h.unavailableReason = copyright ? '仅目录，暂无合法全文（版权受限）' : (formats.length ? '' : '仅目录，暂无合法全文')
  h.license = 'public-domain'
  h.sourceUrl = `https://www.gutenberg.org/ebooks/${id}`
  h.sources = [{ source: 'gutendex', sourceId: id, sourceUrl: h.sourceUrl }]
  h.key = makeKey(h)
  return h
}

async function searchGutendex(opts, deps) {
  const { query, limit, mode } = opts
  const q = clean(query)
  if (!q) return { source: 'gutendex', ok: true, hits: [] }
  if (mode === 'id') {
    if (!/^\d{1,6}$/.test(q)) return { source: 'gutendex', ok: true, hits: [] }
    const j = await fetchJson(`https://gutendex.com/books/${q}/`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
    const h = mapGutendexBook(j)
    return { source: 'gutendex', ok: true, hits: h ? [h] : [] }
  }
  const j = await fetchJson(`https://gutendex.com/books/?search=${encodeURIComponent(q)}`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const list = Array.isArray(j && j.results) ? j.results : []
  const hits = []
  for (const b of list) {
    const h = mapGutendexBook(b)
    if (h) hits.push(h)
    if (hits.length >= (Number(limit) || 12)) break
  }
  return { source: 'gutendex', ok: true, hits }
}

// ---------- Open Library ----------

function mapOpenLibraryDoc(doc) {
  if (!doc || typeof doc !== 'object') return null
  const isbn = pickIsbn(doc.isbn || doc.isbn_13 || doc.isbn_10)
  const title = clean(doc.title)
  if (!title) return null
  const subtitle = clean(doc.subtitle)
  const coverId = Array.isArray(doc.cover_i) ? doc.cover_i[0] : doc.cover_i
  let coverUrl = ''
  if (coverId) coverUrl = `https://covers.openlibrary.org/b/id/${encodeURIComponent(String(coverId))}-M.jpg`
  else if (isbn.isbn13 || isbn.isbn10) coverUrl = `https://covers.openlibrary.org/b/isbn/${encodeURIComponent(isbn.isbn13 || isbn.isbn10)}-M.jpg?default=false`
  const keyPath = clean(doc.key || (Array.isArray(doc.edition_key) ? doc.edition_key[0] : ''))
  const sourceId = clean(keyPath.replace(/^\/works\//, '').replace(/^\/books\//, '')) || isbn.isbn13 || isbn.isbn10 || clean(doc.edition_key && doc.edition_key[0]) || ''
  if (!sourceId) return null
  const h = emptyHit('openlibrary', sourceId)
  h.isbn10 = isbn.isbn10
  h.isbn13 = isbn.isbn13
  h.title = title
  h.subtitle = subtitle
  h.fullTitle = combineTitle(title, subtitle)
  h.authors = authorsFrom(doc.author_name || doc.authors || doc.by_statement)
  h.publisher = Array.isArray(doc.publisher) ? doc.publisher.filter(Boolean).slice(0, 2).join(' / ') : clean(doc.publisher || doc.publishers)
  h.publishDate = clean(doc.first_publish_year || doc.publish_date)
  h.language = Array.isArray(doc.language) ? doc.language.slice(0, 3).join(', ') : clean(doc.language)
  h.pages = Number(doc.number_of_pages) || null
  h.coverUrl = coverUrl
  h.description = clean(doc.description && typeof doc.description === 'string' ? doc.description : '')
  h.license = ''
  h.sourceUrl = keyPath ? `https://openlibrary.org${keyPath.startsWith('/') ? keyPath : '/' + keyPath}` : (isbn.isbn13 ? `https://openlibrary.org/isbn/${isbn.isbn13}` : '')
  const access = clean(doc.ebook_access).toLowerCase()
  const iaList = Array.isArray(doc.ia) ? doc.ia.map(clean).filter(Boolean) : []
  h._ebookAccess = access
  if (access === 'public' && iaList.length) {
    h._iaCandidates = iaList.slice(0, 3)
    h.downloadable = false // 待 IA metadata 二次确认
    h.unavailableReason = '正在确认开放全文来源'
  } else if (access === 'public') {
    h.downloadable = false
    h.unavailableReason = '仅目录，暂无合法全文'
  } else {
    h.downloadable = false
    h.unavailableReason = '仅目录，暂无合法全文'
  }
  h.sources = [{ source: 'openlibrary', sourceId, sourceUrl: h.sourceUrl }]
  h.key = makeKey(h)
  return h
}

async function searchOpenLibrary(opts, deps) {
  const { query, limit, mode } = opts
  const q = clean(query)
  if (!q) return { source: 'openlibrary', ok: true, hits: [] }
  if (mode === 'id') {
    const digits = q.replace(/[^0-9]/g, '')
    if (!/^\d{10}$/.test(digits) && !/^\d{13}$/.test(digits)) return { source: 'openlibrary', ok: true, hits: [] }
    // 优先 search.json 拿 ebook_access/ia/cover_i 等完整元数据；无结果再走 ISBN 精确端点
    const fields = 'key,title,subtitle,author_name,first_publish_year,publisher,isbn,cover_i,ebook_access,ia,language,edition_key,number_of_pages'
    const j = await fetchJson(`https://openlibrary.org/search.json?q=isbn:${encodeURIComponent(digits)}&fields=${encodeURIComponent(fields)}&limit=${Math.max(1, Number(limit) || 12)}`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
    const docs = Array.isArray(j && j.docs) ? j.docs : []
    if (docs.length) return { source: 'openlibrary', ok: true, hits: docs.map(mapOpenLibraryDoc).filter(Boolean) }
    let ed = null
    try {
      ed = await fetchJson(`https://openlibrary.org/isbn/${encodeURIComponent(digits)}.json`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
    } catch (e) {
      if (String(e && e.message) === 'http-404') return { source: 'openlibrary', ok: true, hits: [] }
      throw e
    }
    if (!ed || typeof ed !== 'object') return { source: 'openlibrary', ok: true, hits: [] }
    const doc = {
      key: Array.isArray(ed.works) && ed.works[0] ? ed.works[0].key : '',
      title: ed.title,
      subtitle: ed.subtitle,
      by_statement: ed.by_statement,
      publishers: ed.publishers,
      publish_date: ed.publish_date,
      isbn_13: ed.isbn_13,
      isbn_10: ed.isbn_10,
      cover_i: Array.isArray(ed.covers) ? ed.covers.find((c) => Number(c) > 0) : '',
      number_of_pages: ed.number_of_pages,
      ia: [],
      ebook_access: 'unknown',
    }
    const h = mapOpenLibraryDoc(doc)
    return { source: 'openlibrary', ok: true, hits: h ? [h] : [] }
  }
  const fields = 'key,title,subtitle,author_name,first_publish_year,publisher,isbn,cover_i,ebook_access,ia,language,edition_key,number_of_pages'
  const j = await fetchJson(`https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&limit=${Math.max(1, Number(limit) || 12)}`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const docs = Array.isArray(j && j.docs) ? j.docs : []
  return { source: 'openlibrary', ok: true, hits: docs.map(mapOpenLibraryDoc).filter(Boolean).slice(0, Number(limit) || 12) }
}

// ---------- Internet Archive ----------

function mapIaDoc(doc) {
  if (!doc || typeof doc !== 'object') return null
  const identifier = clean(doc.identifier)
  if (!identifier) return null
  const h = emptyHit('internet-archive', identifier)
  h.title = clean(Array.isArray(doc.title) ? doc.title[0] : doc.title)
  h.fullTitle = h.title
  h.authors = authorsFrom(doc.creator)
  h.publisher = clean(Array.isArray(doc.publisher) ? doc.publisher[0] : doc.publisher)
  h.publishDate = clean(Array.isArray(doc.date) ? doc.date[0] : doc.date)
  h.language = Array.isArray(doc.language) ? doc.language.slice(0, 3).join(', ') : clean(doc.language)
  h.coverUrl = `https://archive.org/services/img/${encodeURIComponent(identifier)}`
  h.license = clean(doc.licenseurl)
  h.description = Array.isArray(doc.subject) ? doc.subject.slice(0, 4).join('；') : clean(doc.subject)
  h.sourceUrl = `https://archive.org/details/${encodeURIComponent(identifier)}`
  h._iaCandidates = [identifier]
  h._needsIaVerify = true
  h.downloadable = false
  h.unavailableReason = '正在确认开放全文来源'
  h.sources = [{ source: 'internet-archive', sourceId: identifier, sourceUrl: h.sourceUrl }]
  h.key = makeKey(h)
  return h
}

async function searchInternetArchive(opts, deps) {
  const { query, limit, mode } = opts
  const q = clean(query)
  if (!q) return { source: 'internet-archive', ok: true, hits: [] }
  let queryExpr = ''
  if (mode === 'id') {
    const digits = q.replace(/[^0-9]/g, '')
    if (!/^\d{10}$/.test(digits) && !/^\d{13}$/.test(digits)) return { source: 'internet-archive', ok: true, hits: [] }
    queryExpr = `isbn:${digits}`
  } else {
    queryExpr = `${q} AND mediatype:texts`
  }
  const fl = ['identifier', 'title', 'creator', 'publisher', 'date', 'language', 'licenseurl', 'collection', 'format', 'subject']
  const params = fl.map((f) => `fl[]=${encodeURIComponent(f)}`).join('&')
  const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(queryExpr)}&${params}&rows=${Math.max(1, Number(limit) || 12)}&page=1&output=json`
  const j = await fetchJson(url, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const docs = j && j.response && Array.isArray(j.response.docs) ? j.response.docs : []
  return { source: 'internet-archive', ok: true, hits: docs.map(mapIaDoc).filter(Boolean).slice(0, Number(limit) || 12) }
}

async function verifyIaItem(identifier, deps) {
  const id = clean(identifier)
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return { ok: false, downloadable: false, reason: 'bad-identifier', formats: [] }
  let j
  try {
    j = await fetchJson(`https://archive.org/metadata/${encodeURIComponent(id)}`, { deps, timeoutMs: (deps && deps.metaTimeoutMs) || 9000 })
  } catch (e) {
    return { ok: false, downloadable: false, reason: 'ia-unavailable', error: shortErr(e), formats: [] }
  }
  const meta = j && j.metadata && typeof j.metadata === 'object' ? j.metadata : {}
  const restricted = String(meta['access-restricted-item'] || '').toLowerCase() === 'true'
  const collections = []
  if (Array.isArray(meta.collection)) for (const c of meta.collection) collections.push(String(c || '').toLowerCase())
  else if (meta.collection) collections.push(String(meta.collection).toLowerCase())
  const lending = collections.some((c) => /inlibrary|printdisabled|lending|borrow|schoollibrary/.test(c))
  const files = Array.isArray(j.files) ? j.files : []
  const nameOf = (f) => String((f && f.name) || '')
  const pick = (re) => files.find((f) => re.test(nameOf(f)))
  const txt = pick(/(^|\/)[^/]*_djvu\.txt$/i) || pick(/\.txt$/i)
  const epub = pick(/\.epub$/i)
  const formats = []
  const encName = (name) => String(name).split('/').map((seg) => encodeURIComponent(seg)).join('/')
  const base = `https://archive.org/download/${encodeURIComponent(id)}/`
  if (txt) formats.push({ type: 'txt', url: base + encName(nameOf(txt)), source: 'internet-archive' })
  if (epub) formats.push({ type: 'epub', url: base + encName(nameOf(epub)), source: 'internet-archive' })
  const license = clean(meta.licenseurl || meta.license) || (collections.includes('gutenberg') ? 'public-domain' : '')
  if (restricted || lending) {
    return { ok: true, downloadable: false, reason: 'restricted', message: '仅目录，暂无合法全文（借阅/受限条目）', formats: [], license }
  }
  if (!formats.length) {
    return { ok: true, downloadable: false, reason: 'no-text-format', message: '仅目录，暂无合法全文（无 TXT/EPUB 可提取格式）', formats: [], license }
  }
  return { ok: true, downloadable: true, reason: '', formats, license }
}

// ---------- Google Books（仅元数据/封面） ----------

function mapGoogleVolume(item) {
  if (!item || typeof item !== 'object') return null
  const vi = item.volumeInfo && typeof item.volumeInfo === 'object' ? item.volumeInfo : {}
  const id = clean(item.id)
  if (!id || !clean(vi.title)) return null
  const ids = Array.isArray(vi.industryIdentifiers) ? vi.industryIdentifiers : []
  const isbn = pickIsbn(ids.map((x) => x && x.identifier))
  const h = emptyHit('google', id)
  h.isbn10 = isbn.isbn10
  h.isbn13 = isbn.isbn13
  h.title = clean(vi.title)
  h.subtitle = clean(vi.subtitle)
  h.fullTitle = combineTitle(h.title, h.subtitle)
  h.authors = authorsFrom(vi.authors)
  h.publisher = clean(vi.publisher)
  h.publishDate = clean(vi.publishedDate)
  h.language = clean(vi.language)
  h.pages = Number(vi.pageCount) || null
  let thumb = clean(vi.imageLinks && (vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail))
  if (/^http:\/\//i.test(thumb)) thumb = thumb.replace(/^http:\/\//i, 'https://')
  h.coverUrl = /^https?:\/\//i.test(thumb) ? thumb : ''
  h.description = clean(vi.description)
  h.downloadable = false
  h.unavailableReason = '仅目录，暂无合法全文'
  h.license = ''
  h.sourceUrl = clean(vi.infoLink) || `https://books.google.com/books?id=${encodeURIComponent(id)}`
  h.sources = [{ source: 'google', sourceId: id, sourceUrl: h.sourceUrl }]
  h.key = makeKey(h)
  return h
}

async function searchGoogleBooks(opts, deps) {
  const { query, limit, mode } = opts
  const q = clean(query)
  if (!q) return { source: 'google', ok: true, hits: [] }
  let expr = ''
  if (mode === 'id') {
    const digits = q.replace(/[^0-9]/g, '')
    if (!/^\d{10}$/.test(digits) && !/^\d{13}$/.test(digits)) return { source: 'google', ok: true, hits: [] }
    expr = `isbn:${digits}`
  } else {
    expr = q
  }
  const j = await fetchJson(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(expr)}&maxResults=${Math.max(1, Math.min(20, Number(limit) || 12))}`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const items = Array.isArray(j && j.items) ? j.items : []
  return { source: 'google', ok: true, hits: items.map(mapGoogleVolume).filter(Boolean).slice(0, Number(limit) || 12) }
}

// ---------- 合并去重 ----------

const SOURCE_RANK = {
  standardebooks: 1,
  gutendex: 1,
  doab: 2,
  oapen: 3,
  openlibrary: 2,
  openalex: 4,
  openstax: 5,
  'open-textbooks': 6,
  libretexts: 7,
  'internet-archive': 3,
  hathitrust: 8,
  google: 4,
  shuge: 1,
  ctext: 2,
  'chinese-external': 9,
}

function mergeHits(hits) {
  const list = (Array.isArray(hits) ? hits : []).filter(Boolean)
  const groups = new Map()
  const titleIndex = new Map()
  const keyOf = (h) => {
    if (h.isbn13) return `i13:${h.isbn13}`
    if (h.isbn10) return `i10:${h.isbn10}`
    return `ta:${normText(h.title)}|${normText((h.authors || [])[0] || '')}|${clean(h.publishDate).slice(0, 4)}`
  }
  for (const h of list) {
    const k = keyOf(h)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(h)
  }
  // 二次合并：无 ISBN 的组与有 ISBN 的组标题+第一作者相同且年份兼容时合并（避免同名不同书误合）
  for (const [k, arr] of Array.from(groups.entries())) {
    if (k.startsWith('ta:')) {
      const h = arr[0]
      const tn = normText(h.title)
      const an = normText((h.authors || [])[0] || '')
      const y = clean(h.publishDate).slice(0, 4)
      const tKey = `${tn}|${an}`
      const cand = titleIndex.get(tKey)
      if (cand && cand !== k) {
        const other = groups.get(cand)
        const oy = clean(other && other[0] && other[0].publishDate).slice(0, 4)
        if (!y || !oy || y === oy) {
          groups.get(cand).push(...arr)
          groups.delete(k)
          continue
        }
      }
      titleIndex.set(tKey, k)
    }
  }
  const merged = []
  for (const arr of groups.values()) {
    const sorted = arr.slice().sort((a, b) => (SOURCE_RANK[a.source] || 9) - (SOURCE_RANK[b.source] || 9))
    const base = { ...sorted[0] }
    base.authors = Array.isArray(base.authors) ? base.authors.slice() : []
    base.formats = Array.isArray(base.formats) ? base.formats.slice() : []
    base.sources = Array.isArray(base.sources) ? base.sources.slice() : []
    base._iaCandidates = Array.isArray(base._iaCandidates) ? base._iaCandidates.slice() : []
    for (const h of sorted.slice(1)) {
      if (!base.isbn13 && h.isbn13) base.isbn13 = h.isbn13
      if (!base.isbn10 && h.isbn10) base.isbn10 = h.isbn10
      if ((h.title || '').length > (base.title || '').length) { base.title = h.title; base.subtitle = base.subtitle || h.subtitle }
      if ((h.fullTitle || '').length > (base.fullTitle || '').length) base.fullTitle = h.fullTitle
      if (!base.authors.length && Array.isArray(h.authors) && h.authors.length) base.authors = h.authors.slice()
      if ((h.authors || []).join('').length > base.authors.join('').length) base.authors = h.authors.slice()
      if ((h.publisher || '').length > (base.publisher || '').length) base.publisher = h.publisher
      if (!base.publishDate && h.publishDate) base.publishDate = h.publishDate
      if (!base.language && h.language) base.language = h.language
      if (!base.pages && h.pages) base.pages = h.pages
      if (!base.coverUrl && h.coverUrl) base.coverUrl = h.coverUrl
      if ((h.description || '').length > (base.description || '').length) base.description = h.description
      if (!base.license && h.license) base.license = h.license
      if (!base.sourceUrl && h.sourceUrl) base.sourceUrl = h.sourceUrl
      if (!base.doi && h.doi) base.doi = h.doi
      if (!base.series && h.series) base.series = h.series
      if (!base.rating && h.rating) base.rating = h.rating
      if (!base.popularity && h.popularity) base.popularity = h.popularity
      if ((!Array.isArray(base.subjects) || !base.subjects.length) && Array.isArray(h.subjects) && h.subjects.length) base.subjects = h.subjects.slice()
      if (h.authorIds && typeof h.authorIds === 'object' && Object.keys(h.authorIds).length) base.authorIds = { ...(base.authorIds || {}), ...h.authorIds }
      if (h.rightsTier && (!base.rightsTier || base.rightsTier === 'catalog-only') && base.rightsTier !== 'public-domain') base.rightsTier = h.rightsTier
      if (h.externalOnly === false) base.externalOnly = false
      for (const f of h.formats || []) {
        if (!base.formats.some((x) => x.type === f.type && x.url === f.url)) base.formats.push(f)
      }
      for (const c of h._iaCandidates || []) {
        if (!base._iaCandidates.includes(c)) base._iaCandidates.push(c)
      }
      for (const s of h.sources || []) {
        if (!base.sources.some((x) => x.source === s.source && x.sourceId === s.sourceId)) base.sources.push(s)
      }
      if (h.downloadable && !base.downloadable && !base._needsIaVerify) {
        base.downloadable = true
        base.unavailableReason = ''
      }
    }
    // 优先可下载来源作为主 source
    const dl = sorted.find((h) => h.downloadable && (h.formats || []).length)
    if (dl) {
      base.source = dl.source
      base.sourceId = dl.sourceId
      base.sourceUrl = dl.sourceUrl || base.sourceUrl
    }
    if (!base.fullTitle) base.fullTitle = combineTitle(base.title, base.subtitle)
    base.key = makeKey(base)
    merged.push(base)
  }
  merged.sort((a, b) => {
    const da = a.downloadable ? 0 : 1
    const db = b.downloadable ? 0 : 1
    if (da !== db) return da - db
    const ra = SOURCE_RANK[a.source] || 9
    const rb = SOURCE_RANK[b.source] || 9
    if (ra !== rb) return ra - rb
    return String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN')
  })
  return merged
}

module.exports = {
  SOURCE_LABEL,
  ALLOWED_DOWNLOAD_HOSTS,
  getFetch,
  fetchJson,
  shortErr,
  cleanIsbn,
  isbn10to13,
  pickIsbn,
  authorsFrom,
  combineTitle,
  normText,
  makeKey,
  sanitizeKeyPart,
  mapGutendexBook,
  searchGutendex,
  mapOpenLibraryDoc,
  searchOpenLibrary,
  mapIaDoc,
  searchInternetArchive,
  verifyIaItem,
  mapGoogleVolume,
  searchGoogleBooks,
  mergeHits,
}
