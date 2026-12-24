'use strict'

// 书籍检索 P0 新增数据源适配器（M3c / 计划 2.8）：
// Standard Ebooks(OPDS) / DOAB / OAPEN / OpenAlex Books / OpenStax / LibreTexts / Open Textbook Library /
// HathiTrust 公版（外部链接） / 中文外链（国家数字图书馆 / 书格 / Ctext，可配置；不爬取不逆向）
// 统一返回 { ok, hits } 或抛出错误；单源失败不影响其他源（books.js 汇总为 warnings）。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const base = require('./adapters')

const EXTRA_SOURCE_LABEL = {
  standardebooks: 'Standard Ebooks',
  doab: 'DOAB',
  oapen: 'OAPEN',
  openalex: 'OpenAlex Books',
  openstax: 'OpenStax',
  libretexts: 'LibreTexts',
  'open-textbooks': 'Open Textbook Library',
  hathitrust: 'HathiTrust 公版',
  'chinese-external': '中文外链（国家数字图书馆 / 书格 / Ctext）',
  shuge: '书格',
  ctext: 'Ctext（中国哲学书电子化计划）',
}

const EXTRA_ALLOWED_DOWNLOAD_HOSTS = {
  standardebooks: [/(^|\.)standardebooks\.org$/i],
  doab: [/(^|\.)doabooks\.org$/i, /(^|\.)doab\.org$/i],
  oapen: [/(^|\.)oapen\.org$/i],
  openalex: [/(^|\.)openalex\.org$/i, /(^|\.)doabooks\.org$/i, /(^|\.)oapen\.org$/i, /(^|\.)openstax\.org$/i, /(^|\.)libretexts\.org$/i, /(^|\.)standardebooks\.org$/i, /(^|\.)archive\.org$/i],
  openstax: [/(^|\.)openstax\.org$/i],
  libretexts: [/(^|\.)libretexts\.org$/i],
  'open-textbooks': [/(^|\.)open\.umn\.edu$/i],
  hathitrust: [/(^|\.)hathitrust\.org$/i],
  'chinese-external': [],
  shuge: [/(^|\.)shuge\.org$/i],
  ctext: [/(^|\.)ctext\.org$/i],
}

const EXTRA_SOURCE_RANK = {
  standardebooks: 1,
  doab: 2,
  oapen: 3,
  openalex: 4,
  openstax: 5,
  'open-textbooks': 6,
  libretexts: 7,
  hathitrust: 8,
  'chinese-external': 9,
  shuge: 1,
  ctext: 2,
}

const DEFAULT_SOURCES_CONFIG = {
  standardebooks: { enabled: true, feed: 'https://standardebooks.org/feeds/opds/all' },
  doab: { enabled: true, endpoint: 'https://directory.doabooks.org/rest/search?query=' },
  oapen: { enabled: true, endpoint: 'https://library.oapen.org/rest/search?query=' },
  openalex: { enabled: true, endpoint: 'https://api.openalex.org/works', mailto: 'studybuddy@example.invalid' },
  openstax: { enabled: true, endpoint: 'https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&fields=title,slug,authors,book_state,cover_color,high_resolution_pdf_url&limit=100' },
  libretexts: { enabled: true, endpoint: 'https://api.libretexts.org/endpoint/search?q=' },
  'open-textbooks': { enabled: true, endpoint: 'https://open.umn.edu/opentextbooks/search?term=' },
  hathitrust: { enabled: true, endpoint: 'https://babel.hathitrust.org/cgi/ls?q1=' },
  chinese: {
    enabled: true,
    links: {
      nlc: { label: '国家数字图书馆 OPAC', url: 'http://opac.nlc.cn/F?func=find-b&find_code=WRD&request=' },
      shuge: { label: '书格', url: 'https://www.shuge.org/?s=' },
      ctext: { label: '中国哲学书电子化计划 Ctext', url: 'https://ctext.org/searchbooks.pl?if=gb&searchu=' },
    },
  },
}

function booksRoot(deps) {
  if (deps && typeof deps.booksRoot === 'string' && deps.booksRoot.trim()) return path.resolve(deps.booksRoot.trim())
  return path.join(require('../paths').getDataDir(), 'book')
}
function configFile(deps) { return path.join(booksRoot(deps), 'sources.json') }

function mergeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const [k, v] of Object.entries(DEFAULT_SOURCES_CONFIG)) {
    if (k === 'chinese') {
      const rc = r.chinese && typeof r.chinese === 'object' ? r.chinese : {}
      const links = {}
      for (const [pid, pv] of Object.entries(v.links)) {
        const rp = rc.links && rc.links[pid] && typeof rc.links[pid] === 'object' ? rc.links[pid] : {}
        links[pid] = { label: String(rp.label || pv.label), url: String(rp.url || pv.url) }
      }
      out.chinese = { enabled: rc.enabled !== false, links }
      continue
    }
    const rv = r[k] && typeof r[k] === 'object' ? r[k] : {}
    out[k] = { ...v, ...rv, enabled: rv.enabled !== undefined ? Boolean(rv.enabled) : v.enabled }
  }
  return out
}

function readSourcesConfig(deps) {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(deps), 'utf8'))
    return mergeConfig(raw)
  } catch {
    return mergeConfig({})
  }
}

function writeSourcesConfig(patch, deps) {
  const cur = readSourcesConfig(deps)
  const p = patch && typeof patch === 'object' ? patch : {}
  const merged = mergeConfig({ ...cur, ...p, chinese: p.chinese ? { ...cur.chinese, ...p.chinese, links: { ...cur.chinese.links, ...(p.chinese.links || {}) } } : cur.chinese })
  try {
    fs.mkdirSync(path.dirname(configFile(deps)), { recursive: true })
    const tmp = `${configFile(deps)}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8')
    try { fs.renameSync(tmp, configFile(deps)) } catch { try { fs.rmSync(configFile(deps), { force: true }) } catch {}; fs.renameSync(tmp, configFile(deps)) }
  } catch {}
  return merged
}

function listSourcesStatus(deps) {
  const cfg = readSourcesConfig(deps)
  const out = []
  for (const [id, c] of Object.entries(cfg)) {
    if (id === 'chinese') {
      const links = Object.entries(c.links || {}).map(([pid, l]) => ({ id: pid, label: l.label, url: l.url }))
      out.push({ id: 'chinese-external', label: EXTRA_SOURCE_LABEL['chinese-external'], kind: 'external-link', enabled: c.enabled !== false, needsCredential: false, note: '仅生成外部检索链接，不爬取、不逆向；版权与可用性以来源站点为准', links })
    } else {
      out.push({ id, label: EXTRA_SOURCE_LABEL[id] || id, kind: 'api', enabled: c.enabled !== false, needsCredential: false, note: id === 'hathitrust' ? '仅公版目录/外部链接，本应用不提供下载' : (id === 'openalex' || id === 'doab' || id === 'oapen' ? '公开 API / 开放获取，无需凭据' : '公开接口，无需凭据') })
    }
  }
  return { ok: true, sources: out, config: cfg }
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const n = parseInt(h, 16); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '' })
    .replace(/&#(\d+);/g, (_, d) => { const n = Number(d); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '' })
}
function stripTags(s) { return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() }

async function fetchText(url, deps, opts) {
  const f = base.getFetch(deps)
  if (!f) throw new Error('fetch-unavailable')
  const o = opts && typeof opts === 'object' ? opts : {}
  const ctl = new AbortController()
  const timer = setTimeout(() => { try { ctl.abort() } catch {} }, Math.max(100, Number(o.timeoutMs) || Number(deps && deps.timeoutMs) || 12000))
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const res = await f(url, { method: 'GET', redirect: 'follow', headers: { accept: o.accept || '*/*', 'user-agent': 'StudyBuddy/1.6 (book-metadata)' }, signal: ctl.signal })
    const text = await res.text()
    if (!res.ok) throw new Error(`http-${res.status}`)
    return { text, url: String(res.url || url), status: res.status }
  } finally {
    clearTimeout(timer)
  }
}

function hashKey(prefix, s) {
  return `${prefix}-${crypto.createHash('sha1').update(String(s || '')).digest('hex').slice(0, 10)}`
}

function matchesQuery(hay, query, normalized) {
  const nq = String(normalized && normalized.normalized || query || '').toLowerCase()
  if (!nq) return true
  const h = String(hay || '').toLowerCase()
  if (h.includes(nq)) return true
  const meta = require('./metadata')
  const simp = meta.toSimplified(h).toLowerCase()
  if (simp.includes(nq)) return true
  if (meta.isPinyinQuery(nq)) {
    const py = meta.pinyinInitials(simp.replace(/\s+/g, ''))
    if (py && py.includes(nq)) return true
  }
  return false
}

// ---------- Standard Ebooks（OPDS Atom） ----------

async function searchStandardEbooks(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(60, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps).standardebooks
  if (!cfg.enabled) return { source: 'standardebooks', ok: false, error: 'disabled', hits: [] }
  const res = await fetchText(cfg.feed, deps, { accept: 'application/atom+xml, application/xml, text/xml' })
  const xml = res.text
  const entries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || []
  const hits = []
  for (const ent of entries) {
    const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(ent) || [])[1] || '')
    if (!title) continue
    const author = stripTags((/<author[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>/i.exec(ent) || [])[1] || '')
    const summary = stripTags((/<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(ent) || [])[1] || (/(?:<content[^>]*>)([\s\S]*?)<\/content>/i.exec(ent) || [])[1] || '')
    const idRaw = stripTags((/<id[^>]*>([\s\S]*?)<\/id>/i.exec(ent) || [])[1] || '')
    const lang = stripTags((/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(ent) || [])[1] || (/(?:<language[^>]*>)([\s\S]*?)<\/language>/i.exec(ent) || [])[1] || 'en')
    const links = ent.match(/<link\b[^>]*>/gi) || []
    let epub = ''
    let alt = ''
    let cover = ''
    for (const tag of links) {
      const href = (/\bhref\s*=\s*"([^"]*)"/i.exec(tag) || [])[1] || ''
      const rel = (/\brel\s*=\s*"([^"]*)"/i.exec(tag) || [])[1] || ''
      const type = (/\btype\s*=\s*"([^"]*)"/i.exec(tag) || [])[1] || ''
      if (/acquisition/.test(rel) && /epub/i.test(type) && !epub) epub = decodeEntities(href)
      if (rel === 'alternate' && href && !alt) alt = decodeEntities(href)
      if (/image/.test(rel) && href && !cover) cover = decodeEntities(href)
    }
    const sourceId = (idRaw || alt || epub || title).replace(/^urn:uuid:/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80)
    const hay = `${title} ${author} ${summary}`
    if (!matchesQuery(hay, o.query, o.normalized)) continue
    const formats = []
    if (/^https?:\/\//i.test(epub)) formats.push({ type: 'epub', url: epub, source: 'standardebooks' })
    const hit = {
      key: '',
      source: 'standardebooks',
      sourceId,
      title,
      fullTitle: title,
      authors: author ? [author] : [],
      publisher: 'Standard Ebooks',
      publishDate: '',
      language: lang,
      coverUrl: /^https?:\/\//i.test(cover) ? cover : '',
      description: summary.slice(0, 600),
      downloadable: formats.length > 0,
      unavailableReason: formats.length ? '' : '本应用不提供下载，请点击前往来源网址在线阅读/获取',
      formats,
      license: 'public-domain',
      rightsTier: 'public-domain',
      sourceUrl: /^https?:\/\//i.test(alt) ? alt : (sourceId ? `https://standardebooks.org/ebooks/${encodeURIComponent(sourceId)}` : cfg.feed),
      sources: [{ source: 'standardebooks', sourceId, sourceUrl: '' }],
    }
    hit.key = hit.isbn13 || hit.isbn10 || hashKey('std', sourceId)
    hit.sources[0].sourceUrl = hit.sourceUrl
    hits.push(hit)
    if (hits.length >= limit) break
  }
  return { source: 'standardebooks', ok: true, hits }
}

// ---------- DOAB / OAPEN（DSpace REST） ----------

function dspaceValue(item, keys) {
  const md = item && item.metadata && typeof item.metadata === 'object' ? item.metadata : {}
  for (const k of keys) {
    const v = md[k]
    if (Array.isArray(v) && v.length) {
      const first = v[0]
      const val = typeof first === 'object' && first ? (first.value !== undefined ? first.value : '') : first
      if (String(val || '').trim()) return String(val).trim()
    }
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (item && typeof item[k] === 'string' && item[k].trim()) return item[k].trim()
  }
  return ''
}
function dspaceValues(item, keys) {
  const md = item && item.metadata && typeof item.metadata === 'object' ? item.metadata : {}
  const out = []
  for (const k of keys) {
    const v = md[k]
    if (Array.isArray(v)) for (const x of v) {
      const val = typeof x === 'object' && x ? x.value : x
      if (String(val || '').trim()) out.push(String(val).trim())
    }
  }
  return Array.from(new Set(out))
}

function mapDspaceItem(item, source, deps) {
  if (!item || typeof item !== 'object') return null
  const title = String(item.name || item.title || dspaceValue(item, ['dc.title', 'title']) || '').trim()
  if (!title) return null
  const authors = dspaceValues(item, ['dc.contributor.author', 'dc.creator', 'dc.creator.author', 'authors']).map((a) => a.replace(/^(.+),\s*(.+)$/, '$2 $1'))
  const publisher = dspaceValue(item, ['dc.publisher', 'publisher'])
  const issued = dspaceValue(item, ['dc.date.issued', 'dc.date', 'date'])
  const year = (/(\d{4})/.exec(issued) || [])[1] || ''
  const isbnRaw = dspaceValue(item, ['dc.identifier.isbn', 'isbn'])
  const isbn = base.pickIsbn(isbnRaw)
  const doiRaw = dspaceValue(item, ['dc.identifier.doi', 'dc.identifier.uri']) || ''
  const doi = /(10\.\d{4,9}\/\S+)/i.test(doiRaw) ? (/(10\.\d{4,9}\/\S+)/i.exec(doiRaw) || [])[1].replace(/[.,;]+$/, '') : ''
  const handle = dspaceValue(item, ['dc.identifier.uri', 'handle', 'uri']) || (item.uuid ? `${source === 'doab' ? 'https://directory.doabooks.org' : 'https://library.oapen.org'}/handle/20.500.12854/${item.uuid}` : '')
  const abstract = dspaceValue(item, ['dc.description.abstract', 'description'])
  const language = dspaceValue(item, ['dc.language.iso', 'dc.language', 'language'])
  const subjects = dspaceValues(item, ['dc.subject.classification', 'dc.subject', 'dc.subject.other'])
  const formats = []
  const candidates = []
  // DSpace 7 bundles/bitstreams 或 metadata 中的直接文件链接
  const bitstreams = Array.isArray(item.bitstreams) ? item.bitstreams : (Array.isArray(item.files) ? item.files : [])
  for (const b of bitstreams) {
    const name = String((b && (b.name || b.fileName || b.filename)) || '')
    const link = String((b && (b.retrieveLink || b.url || b.contentUrl || b.link)) || '')
    if (!/^https?:\/\//i.test(link)) continue
    const ext = (path.extname(name || link).toLowerCase() || '')
    const type = ext === '.epub' ? 'epub' : ext === '.pdf' ? 'pdf' : ext === '.txt' ? 'txt' : ''
    if (type) candidates.push({ type, url: link, source })
  }
  for (const m of ['dc.identifier.uri', 'dc.identifier.url', 'dc.source.uri']) {
    const md = item.metadata && item.metadata[m]
    for (const x of Array.isArray(md) ? md : []) {
      const u = String(x && typeof x === 'object' ? x.value : x || '')
      if (!/^https?:\/\//i.test(u)) continue
      const ext = path.extname(u.split(/[?#]/)[0]).toLowerCase()
      const type = ext === '.epub' ? 'epub' : ext === '.pdf' ? 'pdf' : ext === '.txt' ? 'txt' : ''
      if (type) candidates.push({ type, url: u, source })
    }
  }
  // 去重并保持 epub > pdf > txt 优先级
  for (const t of ['epub', 'pdf', 'txt']) {
    const f = candidates.find((c) => c.type === t)
    if (f) formats.push(f)
  }
  const sourceId = String(item.uuid || item.id || (handle ? handle.split('/').pop() : '') || hashKey('d', title)).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80)
  const hit = {
    key: '',
    source,
    sourceId,
    isbn10: isbn.isbn10,
    isbn13: isbn.isbn13,
    title,
    fullTitle: title,
    authors,
    publisher,
    publishDate: issued,
    year,
    language,
    pages: Number(dspaceValue(item, ['dc.format.extent', 'pages'])) || null,
    coverUrl: '',
    description: abstract.slice(0, 600),
    subjects,
    series: '',
    doi,
    downloadable: formats.length > 0,
    unavailableReason: formats.length ? '' : '本应用不提供下载，请点击前往来源网址在线阅读/获取',
    formats,
    license: 'open-access',
    rightsTier: 'open',
    sourceUrl: /^https?:\/\//i.test(handle) ? handle : (source === 'doab' ? `https://directory.doabooks.org/handle/${encodeURIComponent(sourceId)}` : `https://library.oapen.org/handle/${encodeURIComponent(sourceId)}`),
    sources: [{ source, sourceId, sourceUrl: '' }],
  }
  hit.key = hit.isbn13 || hit.isbn10 || hashKey(source === 'doab' ? 'doab' : 'oapen', sourceId)
  hit.sources[0].sourceUrl = hit.sourceUrl
  return hit
}

async function searchDspace(source, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(40, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps)[source]
  if (!cfg || !cfg.enabled) return { source, ok: false, error: 'disabled', hits: [] }
  const q = String(o.query || '').trim()
  if (!q) return { source, ok: true, hits: [] }
  const url = `${cfg.endpoint}${encodeURIComponent(q)}${cfg.endpoint.includes('?') ? '&' : '?'}size=${limit}`
  const j = await base.fetchJson(url, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const items = Array.isArray(j) ? j : (Array.isArray(j && j.items) ? j.items : (Array.isArray(j && j.results) ? j.results : (Array.isArray(j && j._embedded && j._embedded.searchResult && j._embedded.searchResult._embedded && j._embedded.searchResult._embedded.objects) ? j._embedded.searchResult._embedded.objects.map((x) => x._embedded && x._embedded.indexableObject).filter(Boolean) : [])))
  const hits = items.map((it) => mapDspaceItem(it, source, deps)).filter(Boolean).slice(0, limit)
  return { source, ok: true, hits }
}
const searchDoab = (opts, deps) => searchDspace('doab', opts, deps)
const searchOapen = (opts, deps) => searchDspace('oapen', opts, deps)

// ---------- OpenAlex Books ----------

function mapOpenAlexWork(w) {
  if (!w || typeof w !== 'object') return null
  const title = String(w.display_name || w.title || '').trim()
  if (!title) return null
  const authors = (Array.isArray(w.authorships) ? w.authorships : []).map((a) => String((a && a.author && a.author.display_name) || '')).filter(Boolean)
  const authorIds = {}
  for (const a of Array.isArray(w.authorships) ? w.authorships : []) {
    const au = a && a.author
    if (au && au.id && au.display_name) authorIds[String(au.display_name)] = { openalex: String(au.id), orcid: String(au.orcid || '') }
  }
  const loc = w.primary_location && typeof w.primary_location === 'object' ? w.primary_location : {}
  const src = loc.source && typeof loc.source === 'object' ? loc.source : {}
  const oa = w.open_access && typeof w.open_access === 'object' ? w.open_access : {}
  const oaUrl = String(oa.oa_url || '')
  const formats = []
  if (/^https?:\/\//i.test(oaUrl)) {
    // 只把白名单主机上的开放全文计为可下载；其他仓库链接仅保留目录信息（避免「可下载」计数失真）
    const oaHost = (() => { try { return new URL(oaUrl).hostname.toLowerCase() } catch { return '' } })()
    const allowedHosts = (base.ALLOWED_DOWNLOAD_HOSTS.openalex || []).concat(EXTRA_ALLOWED_DOWNLOAD_HOSTS.openalex || [])
    if (allowedHosts.some((re) => re.test(oaHost))) {
      const ext = path.extname(oaUrl.split(/[?#]/)[0]).toLowerCase()
      const type = ext === '.epub' ? 'epub' : ext === '.pdf' ? 'pdf' : 'html'
      formats.push({ type, url: oaUrl, source: 'openalex' })
    }
  }
  const idRaw = String(w.id || '')
  const sourceId = idRaw.replace(/^https?:\/\/openalex\.org\//i, '') || hashKey('oa', title)
  const subjects = []
  for (const t of Array.isArray(w.topics) ? w.topics : []) if (t && t.display_name) subjects.push(String(t.display_name))
  for (const c of Array.isArray(w.concepts) ? w.concepts : []) if (c && c.display_name) subjects.push(String(c.display_name))
  const hit = {
    key: '',
    source: 'openalex',
    sourceId,
    title,
    fullTitle: title,
    authors,
    authorIds,
    publisher: String(src.display_name || loc.landing_page_url || ''),
    publishDate: String(w.publication_year || ''),
    year: String(w.publication_year || ''),
    language: String(w.language || ''),
    pages: Number(w.biblio && (w.biblio.first_page && w.biblio.last_page ? Math.max(1, Number(w.biblio.last_page) - Number(w.biblio.first_page) + 1) : 0)) || null,
    coverUrl: '',
    description: String(w.abstract_inverted_index ? '' : (w.description || '')).slice(0, 400),
    subjects: Array.from(new Set(subjects)).slice(0, 10),
    series: String(w.series || ''),
    doi: String(w.doi || '').replace(/^https?:\/\/doi\.org\//i, ''),
    popularity: Number(w.cited_by_count) || 0,
    rating: null,
    downloadable: formats.length > 0,
    unavailableReason: formats.length ? '' : '仅元数据（无开放获取全文链接）',
    formats,
    license: oa.license || 'open-access',
    rightsTier: 'open',
    sourceUrl: String(loc.landing_page_url || (idRaw ? idRaw : '') || `https://openalex.org/${sourceId}`),
    sources: [{ source: 'openalex', sourceId, sourceUrl: '' }],
  }
  hit.key = hit.doi ? hit.doi.replace(/[^A-Za-z0-9._-]+/g, '-') : hashKey('oa', sourceId)
  hit.sources[0].sourceUrl = hit.sourceUrl
  return hit
}

async function searchOpenAlexBooks(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(50, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps).openalex
  if (!cfg.enabled) return { source: 'openalex', ok: false, error: 'disabled', hits: [] }
  const q = String(o.query || '').trim()
  if (!q) return { source: 'openalex', ok: true, hits: [] }
  const filter = `type:book${o.mode === 'id' ? '' : `,title.search:${q}`}`
  const url = `${cfg.endpoint}?filter=${encodeURIComponent(filter)}&per-page=${limit}${cfg.mailto ? `&mailto=${encodeURIComponent(cfg.mailto)}` : ''}`
  const j = await base.fetchJson(url, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const list = Array.isArray(j && j.results) ? j.results : []
  const hits = list.map(mapOpenAlexWork).filter(Boolean).slice(0, limit)
  return { source: 'openalex', ok: true, hits }
}

// ---------- OpenStax ----------

async function searchOpenStax(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(50, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps).openstax
  if (!cfg.enabled) return { source: 'openstax', ok: false, error: 'disabled', hits: [] }
  const j = await base.fetchJson(cfg.endpoint, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const list = Array.isArray(j) ? j : (Array.isArray(j && j.data) ? j.data : (Array.isArray(j && j.items) ? j.items : (Array.isArray(j && j.results) ? j.results : [])))
  const hits = []
  for (const b of list) {
    if (!b || typeof b !== 'object') continue
    const meta = b.meta && typeof b.meta === 'object' ? b.meta : {}
    const title = String(b.title || meta.title || b.name || '').trim()
    if (!title) continue
    const slug = String(b.slug || meta.slug || b.id || '').trim()
    const rawAuthors = b.authors || meta.authors
    const authors = Array.isArray(rawAuthors) ? rawAuthors.map((x) => (typeof x === 'string' ? x : (x && (x.name || x.display_name)) || '')).filter(Boolean) : (rawAuthors ? [String(rawAuthors)] : (b.author ? [String(b.author)] : []))
    const hay = `${title} ${authors.join(' ')} ${slug}`
    if (!matchesQuery(hay, o.query, o.normalized)) continue
    const pdf = String(b.high_resolution_pdf_url || meta.high_resolution_pdf_url || b.pdf_url || b.pdf || '')
    const formats = /^https?:\/\//i.test(pdf) ? [{ type: 'pdf', url: pdf, source: 'openstax' }] : []
    const sourceId = slug || hashKey('os', title)
    const hit = {
      key: hashKey('os', sourceId),
      source: 'openstax',
      sourceId,
      title,
      fullTitle: title,
      authors,
      publisher: 'OpenStax',
      publishDate: String(b.publish_date || meta.publish_date || ''),
      language: 'en',
      coverUrl: '',
      description: String(b.description || meta.description || b.book_state || '').slice(0, 400),
      subjects: ['开放教材'],
      downloadable: formats.length > 0,
      unavailableReason: formats.length ? '' : '请在 OpenStax 站点在线获取开放教材（未提供直接 PDF 链接）',
      formats,
      license: 'CC BY',
      rightsTier: 'open',
      sourceUrl: slug ? `https://openstax.org/details/books/${encodeURIComponent(slug)}` : 'https://openstax.org/subjects',
      sources: [{ source: 'openstax', sourceId, sourceUrl: '' }],
    }
    hit.sources[0].sourceUrl = hit.sourceUrl
    hits.push(hit)
    if (hits.length >= limit) break
  }
  return { source: 'openstax', ok: true, hits }
}

// ---------- LibreTexts ----------

async function searchLibreTexts(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(40, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps).libretexts
  if (!cfg.enabled) return { source: 'libretexts', ok: false, error: 'disabled', hits: [] }
  const q = String(o.query || '').trim()
  if (!q) return { source: 'libretexts', ok: true, hits: [] }
  const j = await base.fetchJson(`${cfg.endpoint}${encodeURIComponent(q)}`, { deps, timeoutMs: (deps && deps.timeoutMs) || 12000 })
  const list = Array.isArray(j) ? j : (Array.isArray(j && j.results) ? j.results : (Array.isArray(j && j.items) ? j.items : (Array.isArray(j && j.hits) ? j.hits : [])))
  const hits = []
  for (const it of list) {
    if (!it || typeof it !== 'object') continue
    const title = String(it.title || it.name || '').trim()
    if (!title) continue
    const url = String(it.url || it.link || it.href || '')
    const sourceId = hashKey('lt', url || title)
    const pdf = String(it.pdfUrl || it.pdf_url || '')
    const formats = /^https?:\/\//i.test(pdf) ? [{ type: 'pdf', url: pdf, source: 'libretexts' }] : []
    const hit = {
      key: hashKey('lt', sourceId),
      source: 'libretexts',
      sourceId,
      title,
      fullTitle: title,
      authors: Array.isArray(it.authors) ? it.authors.map(String) : (it.author ? [String(it.author)] : []),
      publisher: 'LibreTexts',
      publishDate: String(it.date || it.year || ''),
      language: 'en',
      coverUrl: '',
      description: String(it.description || it.snippet || '').slice(0, 400),
      subjects: ['开放教材'],
      downloadable: formats.length > 0,
      unavailableReason: formats.length ? '' : '本应用不提供下载，请点击前往来源网址在线阅读',
      formats,
      license: 'open-access',
      rightsTier: 'open',
      externalOnly: true,
      sourceUrl: /^https?:\/\//i.test(url) ? url : 'https://libretexts.org/',
      sources: [{ source: 'libretexts', sourceId, sourceUrl: '' }],
    }
    hit.sources[0].sourceUrl = hit.sourceUrl
    hits.push(hit)
    if (hits.length >= limit) break
  }
  return { source: 'libretexts', ok: true, hits }
}

// ---------- Open Textbook Library ----------

async function searchOpenTextbookLibrary(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(40, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps)['open-textbooks']
  if (!cfg.enabled) return { source: 'open-textbooks', ok: false, error: 'disabled', hits: [] }
  const q = String(o.query || '').trim()
  if (!q) return { source: 'open-textbooks', ok: true, hits: [] }
  const res = await fetchText(`${cfg.endpoint}${encodeURIComponent(q)}`, deps, { accept: 'application/json, text/html;q=0.8' })
  const hits = []
  let parsedJson = null
  try { parsedJson = JSON.parse(res.text) } catch {}
  if (parsedJson) {
    const list = Array.isArray(parsedJson) ? parsedJson : (Array.isArray(parsedJson.results) ? parsedJson.results : (Array.isArray(parsedJson.items) ? parsedJson.items : []))
    for (const it of list) {
      const title = String(it && (it.title || it.name) || '').trim()
      if (!title) continue
      const url = String(it.url || it.link || '')
      const sourceId = hashKey('otl', url || title)
      hits.push({
        key: hashKey('otl', sourceId),
        source: 'open-textbooks',
        sourceId,
        title,
        fullTitle: title,
        authors: Array.isArray(it.authors) ? it.authors.map(String) : (it.author ? [String(it.author)] : []),
        publisher: 'Open Textbook Library',
        publishDate: String(it.year || it.publishDate || ''),
        language: String(it.language || 'en'),
        description: String(it.description || '').slice(0, 400),
        subjects: ['开放教材'],
        downloadable: false,
        unavailableReason: '本应用不提供下载，请点击前往来源网址在线阅读/获取',
        formats: [],
        license: 'open-access',
        rightsTier: 'open',
        externalOnly: true,
        sourceUrl: /^https?:\/\//i.test(url) ? url : 'https://open.umn.edu/opentextbooks',
        sources: [{ source: 'open-textbooks', sourceId, sourceUrl: '' }],
      })
      if (hits.length >= limit) break
    }
    for (const h of hits) h.sources[0].sourceUrl = h.sourceUrl
    return { source: 'open-textbooks', ok: true, hits }
  }
  // HTML 容错解析：抓取教材详情链接
  const re = /<a\b[^>]*href="([^"]*\/opentextbooks\/textbooks\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  const seen = new Set()
  while ((m = re.exec(res.text))) {
    const href = decodeEntities(m[1])
    const title = stripTags(m[2])
    if (!title || seen.has(href)) continue
    seen.add(href)
    if (!matchesQuery(title, q, o.normalized)) continue
    const sourceId = hashKey('otl', href)
    hits.push({
      key: hashKey('otl', sourceId),
      source: 'open-textbooks',
      sourceId,
      title,
      fullTitle: title,
      authors: [],
      publisher: 'Open Textbook Library',
      publishDate: '',
      language: 'en',
      description: '',
      subjects: ['开放教材'],
      downloadable: false,
      unavailableReason: '本应用不提供下载，请点击前往来源网址在线阅读/获取',
      formats: [],
      license: 'open-access',
      rightsTier: 'open',
      externalOnly: true,
      sourceUrl: /^https?:\/\//i.test(href) ? href : `https://open.umn.edu${href.startsWith('/') ? '' : '/'}${href}`,
      sources: [{ source: 'open-textbooks', sourceId, sourceUrl: '' }],
    })
    if (hits.length >= limit) break
  }
  for (const h of hits) h.sources[0].sourceUrl = h.sourceUrl
  return { source: 'open-textbooks', ok: true, hits }
}

// ---------- HathiTrust 公版（仅目录/外部链接） ----------

async function searchHathiTrust(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(40, Number(o.limit) || 12))
  const cfg = readSourcesConfig(deps).hathitrust
  if (!cfg.enabled) return { source: 'hathitrust', ok: false, error: 'disabled', hits: [] }
  const q = String(o.query || '').trim()
  if (!q) return { source: 'hathitrust', ok: true, hits: [] }
  const url = `${cfg.endpoint}${encodeURIComponent(q)};a=srchls;anyall1=all;lmt=ft`
  const res = await fetchText(url, deps, { accept: 'text/html, application/xhtml+xml' })
  const re = /<a\b[^>]*href="([^"]*\/cgi\/pt\?id=([^"&]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  const seen = new Set()
  const hits = []
  while ((m = re.exec(res.text))) {
    const href = decodeEntities(m[1])
    const id = decodeURIComponent(m[2] || '').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80)
    const title = stripTags(m[3])
    if (!id || !title || title.length < 2 || seen.has(id)) continue
    seen.add(id)
    const sourceUrl = `https://babel.hathitrust.org${href.startsWith('/') ? '' : '/'}${href}`
    hits.push({
      key: hashKey('ht', id),
      source: 'hathitrust',
      sourceId: id,
      title,
      fullTitle: title,
      authors: [],
      publisher: 'HathiTrust',
      publishDate: '',
      language: '',
      description: 'HathiTrust 公版/全视图条目（外部链接；本应用不提供下载）',
      subjects: [],
      downloadable: false,
      unavailableReason: '本应用不提供下载，请点击前往来源网址在线阅读',
      formats: [],
      license: 'public-domain',
      rightsTier: 'public-domain',
      externalOnly: true,
      sourceUrl,
      sources: [{ source: 'hathitrust', sourceId: id, sourceUrl }],
    })
    if (hits.length >= limit) break
  }
  return { source: 'hathitrust', ok: true, hits }
}

// ---------- 中文外链（不爬取、不逆向） ----------

function chineseExternalLinks(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const q = String(o.query || '').trim()
  const cfg = readSourcesConfig(deps).chinese
  if (!cfg.enabled || !q) return { source: 'chinese-external', ok: true, hits: [] }
  const hits = []
  for (const [pid, link] of Object.entries(cfg.links || {})) {
    if (!link || !link.url) continue
    const target = `${link.url}${encodeURIComponent(q)}`
    const sourceId = `${pid}:${q}`.slice(0, 80)
    hits.push({
      key: hashKey('zh', sourceId),
      source: 'chinese-external',
      sourceId,
      title: `在${link.label || pid}检索「${q}」`,
      fullTitle: `${link.label || pid} · 外部检索入口`,
      authors: [],
      publisher: link.label || pid,
      publishDate: '',
      language: 'zh',
      description: '外部链接检索入口（不爬取、不逆向；请在来源站点查看版权与可用性）',
      subjects: ['中文资源'],
      downloadable: false,
      unavailableReason: '本应用不提供下载，请点击前往来源网址在线阅读/获取',
      formats: [],
      license: 'external-link',
      rightsTier: 'catalog-only',
      externalOnly: true,
      sourceUrl: target,
      sources: [{ source: 'chinese-external', sourceId, sourceUrl: target }],
    })
  }
  return { source: 'chinese-external', ok: true, hits }
}

// ---------- 书格（WordPress REST API，国内可达，公版古籍） ----------

const SHUGE_API = {
  search: 'https://www.shuge.org/wp-json/wp/v2/search',
  portfolio: 'https://www.shuge.org/wp-json/wp/v2/portfolio/',
  timeoutMs: 7000,
}

function shugeDirectFormat(html) {
  const anchors = String(html || '').match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi) || []
  let direct = null
  let downloadPage = ''
  for (const tag of anchors) {
    const href = decodeEntities((/\bhref\s*=\s*["']([^"']+)["']/i.exec(tag) || [])[1] || '')
    const text = stripTags(tag)
    if (!/^https?:\/\//i.test(href)) continue
    const clean = href.split(/[?#]/)[0]
    const ext = path.extname(clean).toLowerCase()
    const type = ext === '.pdf' ? 'pdf' : ext === '.epub' ? 'epub' : ext === '.txt' ? 'txt' : ''
    if (type && !direct) {
      const host = (() => { try { return new URL(href).hostname.toLowerCase() } catch { return '' } })()
      if (/(^|\.)shuge\.org$/i.test(host)) direct = { type, url: href }
    }
    if (!downloadPage && /下载链接|下载/.test(text)) downloadPage = href
  }
  return { direct, downloadPage }
}

function cleanShugeSummary(rawHtml, plainText, title, excerptHtml) {
  const clean = (s) => String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const stripNoise = (s) => {
    let t = clean(s)
    // 去掉分页/导航/面包屑/菜单噪声（书格页面常见：上一页 下一页 1 2 3 … 撰自 类目 日期 等）
    t = t.replace(/上一页|下一页|尾页|首页|跳转|共\s*\d+\s*页/gi, ' ')
    t = t.replace(/(?:^|\s)\d{1,4}(?:\s+\d{1,4}){2,}(?=\s|$)/g, ' ')
    t = t.replace(/撰自\s*\S+|类目\s*[^/。；;]*|标签\s*[:：]?[^/。；;]*/g, ' ')
    t = t.replace(/相关推荐|猜你喜欢|广告|评论|分享到|扫一扫|关注我们|返回顶部|网站地图/g, ' ')
    t = t.replace(/\s+/g, ' ').trim()
    return t
  }
  const candidates = []
  if (excerptHtml) candidates.push(stripNoise(excerptHtml))
  if (rawHtml) {
    const ps = String(rawHtml).match(/<p\b[^>]*>([\s\S]*?)<\/p>/gi) || []
    for (const p of ps.slice(0, 6)) candidates.push(stripNoise(p))
  }
  candidates.push(stripNoise(plainText))
  let best = ''
  for (const c of candidates) {
    const t = String(c || '').replace(/^[\s:：\-—|]+|[\s:：\-—|]+$/g, '')
    if (t.length >= 18 && !/^(上一页|下一页|首页)/.test(t)) { best = t; break }
  }
  if (best) {
    if (best.length > 150) {
      const cut = best.slice(0, 150)
      const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf('.'))
      best = (lastStop >= 80 ? cut.slice(0, lastStop + 1) : cut) + (best.length > 150 ? '…' : '')
    }
    return best
  }
  return `书格收录的公版古籍：《${title || '未命名'}》，可到书格查看详情与获取方式。`
}

async function searchShuge(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(12, Number(o.limit) || 6))
  const q = String(o.query || '').trim()
  if (!q) return { source: 'shuge', ok: true, hits: [] }
  const j = await base.fetchJson(`${SHUGE_API.search}?search=${encodeURIComponent(q)}&per_page=${Math.max(limit * 2, 10)}`, { deps, timeoutMs: SHUGE_API.timeoutMs })
  const list = Array.isArray(j) ? j : (Array.isArray(j && j.items) ? j.items : [])
  const picked = []
  for (const it of list) {
    if (!it || !it.id || !it.title) continue
    const isPortfolio = String(it.subtype || it.type || '') === 'portfolio' || /\/view\//i.test(String(it.url || ''))
    if (!isPortfolio) continue
    picked.push(it)
    if (picked.length >= limit) break
  }
  const details = await Promise.all(picked.map(async (it) => {
    try {
      const d = await base.fetchJson(`${SHUGE_API.portfolio}${encodeURIComponent(String(it.id))}`, { deps, timeoutMs: SHUGE_API.timeoutMs })
      return { it, detail: d && typeof d === 'object' ? d : null }
    } catch {
      return { it, detail: null }
    }
  }))
  const hits = []
  for (const { it, detail } of details) {
    const title = stripTags((detail && detail.title && detail.title.rendered) || it.title || '')
    if (!title) continue
    const html = String((detail && detail.content && detail.content.rendered) || '')
    const plain = stripTags(html)
    const excerptHtml = String((detail && detail.excerpt && detail.excerpt.rendered) || '')
    const summaryText = cleanShugeSummary(html, plain, title, excerptHtml)
    const { direct, downloadPage } = shugeDirectFormat(html)
    const sourceId = String(it.id)
    const sourceUrl = String(it.url || (detail && detail.link) || `https://www.shuge.org/view/${encodeURIComponent(String(it.slug || sourceId))}/`)
    const formats = direct ? [{ type: direct.type, url: direct.url, source: 'shuge' }] : []
    const hit = {
      key: hashKey('shuge', sourceId),
      source: 'shuge',
      sourceId,
      title,
      fullTitle: title,
      authors: ['书格'],
      publisher: '书格',
      publishDate: String((detail && detail.date) || '').slice(0, 10),
      language: 'zh',
      coverUrl: '',
      description: summaryText,
      subjects: ['公有领域古籍'],
      downloadable: formats.length > 0,
      readOnline: false,
      onlineReadable: false,
      unavailableReason: formats.length ? '' : '本应用不提供下载，请点击前往来源网址在线阅读/获取',
      formats,
      license: '公有领域古籍 · 来源：书格',
      rightsTier: 'public-domain',
      externalOnly: formats.length === 0,
      sourceUrl,
      actionUrl: formats.length ? formats[0].url : (downloadPage || sourceUrl),
      downloadPage: downloadPage || '',
      sources: [{ source: 'shuge', sourceId, sourceUrl }],
    }
    hits.push(hit)
  }
  return { source: 'shuge', ok: true, hits }
}

// ---------- Ctext 官方 API（国内可达，可在线阅读；无 apikey 不下载全文） ----------

const CTEXT_API = {
  search: 'https://api.ctext.org/searchtexts',
  info: 'https://api.ctext.org/gettextinfo',
  timeoutMs: 7000,
}

function ctextBookUrl(urn) {
  const u = String(urn || '').replace(/^ctp:/i, '')
  if (!u) return 'https://ctext.org/zhs'
  if (/^wb\d+$/i.test(u)) return `https://ctext.org/wiki.pl?if=gb&res=${encodeURIComponent(u.slice(2))}`
  return `https://ctext.org/${u.split('/').map((s) => encodeURIComponent(s)).join('/')}/zh`
}

async function searchCtext(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const limit = Math.max(1, Math.min(10, Number(o.limit) || 5))
  const q = String(o.query || '').trim()
  if (!q) return { source: 'ctext', ok: true, hits: [] }
  const j = await base.fetchJson(`${CTEXT_API.search}?title=${encodeURIComponent(q)}`, { deps, timeoutMs: CTEXT_API.timeoutMs })
  const books = Array.isArray(j && j.books) ? j.books : []
  const picked = []
  const seen = new Set()
  for (const b of books) {
    if (!b || !b.urn || !b.title) continue
    const urn = String(b.urn).trim()
    if (!/^ctp:/i.test(urn) || seen.has(urn)) continue
    seen.add(urn)
    picked.push({ title: String(b.title).trim(), urn })
    if (picked.length >= limit) break
  }
  const withInfo = await Promise.all(picked.map(async (b) => {
    try {
      const info = await base.fetchJson(`${CTEXT_API.info}?urn=${encodeURIComponent(b.urn)}`, { deps, timeoutMs: CTEXT_API.timeoutMs })
      return { ...b, info: info && typeof info === 'object' ? info : null }
    } catch {
      return { ...b, info: null }
    }
  }))
  const hits = withInfo.map((b) => {
    const info = b.info || {}
    const title = stripTags(info.title || info.toptitle || b.title)
    const dynasty = (info.dynasty && info.dynasty.from && info.dynasty.from.name) || ''
    const sourceUrl = ctextBookUrl(b.urn)
    const sourceId = b.urn
    return {
      key: hashKey('ctext', sourceId),
      source: 'ctext',
      sourceId,
      title,
      fullTitle: title,
      authors: [],
      publisher: '中国哲学书电子化计划（Ctext）',
      publishDate: dynasty,
      language: 'zh',
      coverUrl: '',
      description: `Ctext 公共领域古籍${dynasty ? '（' + dynasty + '）' : ''}，可在线阅读。`,
      subjects: ['古籍', '在线全文'],
      downloadable: false,
      readOnline: true,
      onlineReadable: true,
      unavailableReason: '本应用不提供下载，请点击前往 Ctext 在线阅读',
      formats: [],
      license: 'public-domain',
      rightsTier: 'public-domain',
      externalOnly: true,
      sourceUrl,
      actionUrl: sourceUrl,
      sources: [{ source: 'ctext', sourceId, sourceUrl }],
    }
  })
  return { source: 'ctext', ok: true, hits }
}

// ---------- 其它平台检索 / 购书（可达入口；不混入书目列表） ----------

function externalPlatformLinks(query) {
  const q = String(query || '').trim()
  const enc = encodeURIComponent(q)
  return [
    { id: 'ncpssd', label: '国家哲学社会科学文献中心（NCPSSD）', url: 'https://www.ncpssd.cn/', desc: '社科期刊/文献检索与在线阅读（部分需注册）', group: 'search' },
    { id: 'shidianguji', label: '识典古籍', url: 'https://www.shidianguji.com/', desc: '古籍影像与整理本在线阅读', group: 'search' },
    { id: 'gjzyk', label: '中华古籍资源库（国家图书馆）', url: 'http://read.nlc.cn/', desc: '国图古籍影像资源库（国图 OPAC/文津搜索当前网络不可达，已改用此入口）', group: 'search' },
    { id: 'smartedu', label: '国家中小学智慧教育平台', url: 'https://basic.smartedu.cn/', desc: '中小学电子教材与课程资源', group: 'search' },
    { id: 'douban', label: '豆瓣读书', url: q ? `https://search.douban.com/book/subject_search?search_text=${enc}` : 'https://book.douban.com/', desc: '书目信息与读者评价', group: 'bookstore' },
    { id: 'kongfz', label: '孔夫子旧书网', url: q ? `https://search.kongfz.com/product_result/?key=${enc}` : 'https://www.kongfz.com/', desc: '旧书/古籍购买', group: 'bookstore' },
    { id: 'dangdang', label: '当当', url: q ? `https://search.dangdang.com/?key=${enc}` : 'https://www.dangdang.com/', desc: '纸质书/电子书购买', group: 'bookstore' },
    { id: 'jd', label: '京东图书', url: q ? `https://search.jd.com/Search?keyword=${enc}&enc=utf-8` : 'https://book.jd.com/', desc: '纸质书/电子书购买', group: 'bookstore' },
  ]
}

const EXTRA_SOURCE_FNS = {
  standardebooks: { mode: 'name', fn: searchStandardEbooks },
  doab: { mode: 'both', fn: searchDoab },
  oapen: { mode: 'both', fn: searchOapen },
  openalex: { mode: 'name', fn: searchOpenAlexBooks },
  openstax: { mode: 'name', fn: searchOpenStax },
  libretexts: { mode: 'name', fn: searchLibreTexts },
  'open-textbooks': { mode: 'name', fn: searchOpenTextbookLibrary },
  hathitrust: { mode: 'name', fn: searchHathiTrust },
  shuge: { mode: 'name', fn: searchShuge },
  ctext: { mode: 'name', fn: searchCtext },
  'chinese-external': { mode: 'name', fn: chineseExternalLinks },
}

module.exports = {
  EXTRA_SOURCE_LABEL,
  EXTRA_ALLOWED_DOWNLOAD_HOSTS,
  EXTRA_SOURCE_RANK,
  DEFAULT_SOURCES_CONFIG,
  EXTRA_SOURCE_FNS,
  readSourcesConfig,
  writeSourcesConfig,
  listSourcesStatus,
  searchStandardEbooks,
  searchDoab,
  searchOapen,
  searchOpenAlexBooks,
  searchOpenStax,
  searchLibreTexts,
  searchOpenTextbookLibrary,
  searchHathiTrust,
  chineseExternalLinks,
  searchShuge,
  searchCtext,
  shugeDirectFormat,
  cleanShugeSummary,
  ctextBookUrl,
  externalPlatformLinks,
  mapOpenAlexWork,
  mapDspaceItem,
  matchesQuery,
}
