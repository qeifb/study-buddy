'use strict'

// M5b（P2）：书籍发现/推荐 · OPDS 订阅 · 网页剪藏 · 同步包导入导出 · 检索增强 · 跨书/跨产物对比 · 音频概览
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')
const store = require('./books/store')
const artStore = require('./artifacts/store')
const shelf = require('./books/shelf')
const indexCore = require('./books/index')
const reader = require('./books/reader')
const metadata = require('./books/metadata')
const schema = require('./artifacts/schema')

const AI_LABEL = schema.AI_LABEL

function dataDir(deps) { return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir() }
function exportsDir(deps) { return deps && typeof deps.exportsDir === 'string' && deps.exportsDir.trim() ? path.resolve(deps.exportsDir.trim()) : path.join(dataDir(deps), 'exports') }
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`
  fs.writeFileSync(tmp, data)
  try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
}
function clean(s, max) { return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 300) }
function escHtml(s) { return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
function hashId(s) { return crypto.createHash('sha1').update(String(s || '')).digest('hex').slice(0, 16) }

// ---------- 兴趣推荐（基于书架/阅读状态/画像，本地确定性） ----------

function keywordSet(text) {
  const set = new Set()
  for (const m of String(text || '').toLowerCase().match(/[a-z][a-z-]{2,}/g) || []) set.add(m)
  for (const chunk of String(text || '').split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length >= 2) { set.add(chunk); for (let i = 0; i + 2 <= chunk.length; i++) set.add(chunk.slice(i, i + 2)) }
  }
  return set
}

function recommendBooks(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const shelfMap = shelf.readShelf(deps).items || {}
  const items = Object.values(shelfMap).filter((x) => x && x.key)
  const books = store.listBooks(deps)
  const metaByKey = new Map(books.map((b) => [String(b.key), b]))
  const interestWeights = new Map()
  const addWeight = (kw, w) => { const k = String(kw || '').trim().toLowerCase(); if (!k || k.length < 2) return; interestWeights.set(k, (interestWeights.get(k) || 0) + w) }
  // 书架高权重：在读/想读/收藏/评分/标签
  for (const it of items) {
    const meta = metaByKey.get(String(it.key)) || {}
    const w = (it.status === 'reading' ? 3 : it.status === 'want' ? 2 : it.status === 'done' ? 1.5 : 1) + (it.favorite ? 2 : 0) + (Number(it.rating) || 0) * 0.5
    for (const k of keywordSet(`${it.title || meta.title || ''} ${(meta.authors || []).join(' ')} ${(it.tags || []).join(' ')}`)) addWeight(k, w)
  }
  // 阅读器高亮/生词/批注反映兴趣
  for (const b of books) {
    try {
      const st = reader.getReaderState(b.key, deps)
      if (st.ok) {
        const s = st.state
        const w = (s.highlights.length + s.notes.length + s.vocab.length) * 0.6 + (s.stats.readSeconds || 0) / 600
        if (w > 0) for (const k of keywordSet(`${s.highlights.map((h) => h.quote).join(' ')} ${s.notes.map((n) => n.text).join(' ')} ${s.vocab.map((v) => v.word).join(' ')}`)) addWeight(k, w)
      }
    } catch {}
  }
  // 画像目标/专业
  const profile = p.profile && typeof p.profile === 'object' ? p.profile : {}
  for (const k of keywordSet(`${profile.major || ''} ${(profile.goals || []).join(' ')} ${profile.stage || ''}`)) addWeight(k, 1.2)
  if (p.interests && typeof p.interests === 'string') for (const k of keywordSet(p.interests)) addWeight(k, 2)
  const topInterests = Array.from(interestWeights.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12)
  const shelfKeys = new Set(items.map((i) => String(i.key)))
  const candidates = Array.isArray(p.candidates) && p.candidates.length ? p.candidates : books.map((b) => ({ key: b.key, title: b.title || (b.meta && b.meta.title), authors: b.authors || (b.meta && b.meta.authors), tags: b.tags || (b.meta && b.meta.tags), subjects: b.subjects || (b.meta && b.meta.subjects) }))
  const recs = []
  for (const c of candidates) {
    if (!c || shelfKeys.has(String(c.key || '')) && !p.includeShelf) continue
    const kws = keywordSet(`${c.title || ''} ${(c.authors || []).join(' ')} ${(c.tags || []).join(' ')} ${(c.subjects || []).join(' ')} ${c.description || ''}`)
    let score = 0
    const hits = []
    for (const [kw, w] of topInterests) if (kws.has(kw)) { score += w; if (hits.length < 4) hits.push(kw) }
    if (!score) continue
    const meta = metaByKey.get(String(c.key || '')) || c
    recs.push({ key: String(c.key || ''), title: String(c.title || meta.title || ''), authors: c.authors || meta.authors || [], score: Math.round(score * 10) / 10, reason: `兴趣匹配：${hits.join('、')}`, downloaded: Boolean(meta.downloaded) || metaByKey.has(String(c.key || '')) || shelfKeys.has(String(c.key || '')), hits })
  }
  recs.sort((a, b) => b.score - a.score)
  return {
    ok: true, interests: topInterests.map(([kw, w]) => ({ keyword: kw, weight: Math.round(w * 10) / 10 })),
    recommendations: recs.slice(0, Math.max(1, Math.min(20, Number(p.limit) || 8))),
    note: topInterests.length ? '基于书架状态/评分/标签、阅读高亮与画像的本地兴趣推荐（可解释命中词）' : '书架与画像信息不足：先收藏/评分几本书或填写画像后再推荐',
  }
}

// ---------- OPDS 解析与订阅 ----------

function decodeXmlEnt(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}
function parseOpds(xml) {
  const s = String(xml || '')
  if (!/<feed\b/i.test(s)) return { ok: false, error: 'invalid-opds', message: '不是有效的 OPDS/Atom feed（缺少 <feed>）' }
  const feedTitle = decodeXmlEnt((/<feed\b[^>]*>[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>/i.exec(s) || [])[1] || '')
  const entries = []
  for (const m of s.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const body = m[1]
    const get = (tag) => decodeXmlEnt((new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body) || [])[1] || '')
    const links = []
    for (const lm of body.matchAll(/<link\b[^>]*>/gi)) {
      const tag = lm[0]
      const attr = (n) => { const r = new RegExp(`${n}\\s*=\\s*"([^"]*)"|${n}\\s*=\\s*'([^']*)'`, 'i').exec(tag); return r ? (r[1] !== undefined ? r[1] : r[2]) : '' }
      const href = attr('href')
      if (href) links.push({ rel: attr('rel') || 'alternate', type: attr('type') || '', href })
    }
    const id = get('id') || links[0] && links[0].href || get('title')
    const title = get('title')
    if (!title) continue
    const authors = Array.from(body.matchAll(/<author\b[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>/gi)).map((x) => decodeXmlEnt(x[1])).filter(Boolean)
    entries.push({ id: String(id).slice(0, 200), title: title.slice(0, 200), authors, summary: get('summary') || get('content') || '', updated: get('updated'), links })
  }
  return { ok: true, title: feedTitle, count: entries.length, entries }
}

function opdsFile(deps) { return path.join(store.booksRoot(deps), 'opds.json') }
function opdsList(deps) {
  const raw = require('./projects').readJsonSafe(opdsFile(deps), false)
  return { ok: true, subscriptions: raw && Array.isArray(raw.subscriptions) ? raw.subscriptions : [] }
}
async function opdsSubscribe(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const url = clean(p.url, 400)
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'invalid-url', message: 'OPDS 订阅地址必须是 http(s) URL' }
  const fetchFn = Object.prototype.hasOwnProperty.call(deps, 'fetch') && deps.fetch !== undefined ? (typeof deps.fetch === 'function' ? deps.fetch : null) : (typeof fetch === 'function' ? fetch : null)
  let feed = null
  if (typeof p.xml === 'string' && p.xml.trim()) feed = parseOpds(p.xml)
  else if (fetchFn) {
    try {
      const res = await fetchFn(url, { headers: { accept: 'application/atom+xml, application/xml;q=0.9' } })
      if (!res || !res.ok) return { ok: false, error: `http-${res && res.status}`, message: 'OPDS 订阅源暂时不可用' }
      const xml = typeof res.text === 'function' ? await res.text() : ''
      feed = parseOpds(xml)
    } catch (e) { return { ok: false, error: 'fetch-failed', message: String((e && e.message) || e) } }
  } else return { ok: false, error: 'fetch-unavailable', message: '网络不可用，无法订阅 OPDS' }
  if (!feed || !feed.ok) return feed || { ok: false, error: 'invalid-opds' }
  const cur = opdsList(deps).subscriptions.slice()
  const item = { id: `opds_${hashId(url)}`, url, title: feed.title || url, count: feed.count, entries: feed.entries.slice(0, 40), updatedAt: Date.now() }
  const idx = cur.findIndex((x) => x.id === item.id)
  if (idx >= 0) cur[idx] = item; else cur.push(item)
  atomicWrite(opdsFile(deps), JSON.stringify({ schemaVersion: 1, subscriptions: cur }, null, 2))
  return { ok: true, subscription: { ...item, entries: undefined }, feed: { title: feed.title, count: feed.count, entries: feed.entries.slice(0, 20) } }
}
function opdsRemove(payload, deps) {
  const id = clean(payload && payload.id, 80)
  if (!id) return { ok: false, error: 'id-required', message: '缺少订阅编号' }
  const cur = opdsList(deps).subscriptions.filter((x) => x.id !== id)
  atomicWrite(opdsFile(deps), JSON.stringify({ schemaVersion: 1, subscriptions: cur }, null, 2))
  return { ok: true, subscriptions: cur }
}

// ---------- 网页剪藏（合法抓取用户提供的 URL；SSRF 防护 + 净化） ----------

function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  return false
}
function htmlToArticle(html) {
  let s = String(html || '')
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|iframe|template)\b[\s\S]*?<\/\1\s*>/gi, '')
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(s) || /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(s)
  const title = decodeXmlEnt(titleM ? titleM[1] : '')
  const bodyM = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(s) || /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(s)
  let body = bodyM ? bodyM[1] : s
  body = body.replace(/<(nav|header|footer|aside|form)\b[\s\S]*?<\/\1\s*>/gi, '')
  const blocks = []
  for (const m of body.matchAll(/<(h[1-4]|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const tag = m[1].toLowerCase()
    const text = decodeXmlEnt(m[2])
    if (!text || text.length < 2) continue
    blocks.push(tag === 'h1' ? `# ${text}` : tag === 'h2' ? `## ${text}` : tag === 'h3' ? `### ${text}` : tag === 'h4' ? `#### ${text}` : tag === 'li' ? `- ${text}` : text)
  }
  const text = blocks.join('\n\n').slice(0, 200000)
  return { title: title || (blocks[0] || '').replace(/^#+\s*/, '').slice(0, 120) || '网页剪藏', text }
}

async function clipWeb(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const url = clean(p.url, 500)
  let parsed = null
  try { parsed = new URL(url) } catch { return { ok: false, error: 'invalid-url', message: '请输入合法的 http(s) 链接' } }
  if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: 'invalid-url', message: '仅支持 http(s) 链接' }
  if (isPrivateHost(parsed.hostname)) return { ok: false, error: 'private-host-blocked', message: '出于安全考虑，拒绝抓取本机/内网地址' }
  const fetchFn = Object.prototype.hasOwnProperty.call(deps, 'fetch') && deps.fetch !== undefined ? (typeof deps.fetch === 'function' ? deps.fetch : null) : (typeof fetch === 'function' ? fetch : null)
  if (!fetchFn) return { ok: false, error: 'fetch-unavailable', message: '网络不可用，无法剪藏网页' }
  let html = ''
  if (typeof p.html === 'string' && p.html.trim()) html = p.html
  else {
    try {
      const res = await fetchFn(url, { headers: { accept: 'text/html,application/xhtml+xml' } })
      if (!res || !res.ok) return { ok: false, error: `http-${res && res.status}`, message: '网页暂时无法访问' }
      html = typeof res.text === 'function' ? await res.text() : ''
    } catch (e) { return { ok: false, error: 'fetch-failed', message: String((e && e.message) || e) } }
  }
  if (html.length > 3 * 1024 * 1024) html = html.slice(0, 3 * 1024 * 1024)
  const art = htmlToArticle(html)
  if (!art.text || art.text.length < 20) return { ok: false, error: 'empty-article', message: '未能从网页中提取正文' }
  const id = `wc_${hashId(url + art.title)}`
  const dir = path.join(dataDir(deps), 'sources', 'webclip', id)
  fs.mkdirSync(dir, { recursive: true })
  atomicWrite(path.join(dir, 'meta.json'), JSON.stringify({ id: `webclip:${id}`, kind: 'webclip', title: art.title, url, chars: art.text.length, addedAt: Date.now(), aiLabel: AI_LABEL }, null, 2))
  atomicWrite(path.join(dir, 'content.md'), `# ${art.title}\n\n> 来源：${url}\n> 剪藏时间：${new Date().toISOString()} · 本内容由用户剪藏，AI 整理部分需人工核对\n\n${art.text}\n`)
  return { ok: true, sourceId: `webclip:${id}`, id, title: art.title, url, chars: art.text.length, preview: art.text.slice(0, 300), file: path.join(dir, 'content.md'), note: '网页正文已净化（去脚本/样式/导航）并保存为剪藏素材；仅抓取用户主动提供的公开 URL，不抓取内网地址' }
}
function listWebclips(deps) {
  const root = path.join(dataDir(deps), 'sources', 'webclip')
  const out = []
  try {
    for (const d of fs.readdirSync(root)) {
      const m = require('./projects').readJsonSafe(path.join(root, d, 'meta.json'), false)
      if (m && m.id) out.push(m)
    }
  } catch {}
  return { ok: true, clips: out }
}

// ---------- 同步包（书架 + 阅读状态 + 画像，不含书籍正文） ----------

function syncExport(payload, deps) {
  const shelfData = shelf.readShelf(deps)
  const books = store.listBooks(deps)
  const readerStates = {}
  for (const b of books) {
    try { const st = reader.getReaderState(b.key, deps); if (st.ok) readerStates[b.key] = st.state } catch {}
  }
  let profile = null
  try { profile = require('./profile').getProfile(deps) } catch {}
  const pkg = {
    schemaVersion: 1, kind: 'studybuddy-sync', exportedAt: Date.now(), aiLabel: AI_LABEL,
    shelf: shelfData, booksMeta: books.map((b) => ({ key: b.key, title: b.title || (b.meta && b.meta.title), authors: b.authors || (b.meta && b.meta.authors) || [], source: b.source || (b.meta && b.meta.source) || '', license: b.license || (b.meta && b.meta.license) || '', chosenFormat: b.chosenFormat || (b.meta && b.meta.chosenFormat) || '' })),
    readerStates, profile,
  }
  const file = path.join(exportsDir(deps), `sync-${Date.now().toString(36)}.json`)
  atomicWrite(file, JSON.stringify(pkg, null, 2))
  return { ok: true, file, bytes: fs.statSync(file).size, counts: { shelf: Object.keys(shelfData.items || {}).length, books: books.length, readerStates: Object.keys(readerStates).length, hasProfile: Boolean(profile) }, note: '同步包仅含书架/阅读进度/高亮批注生词/画像与书籍元数据，不含书籍正文' }
}

function syncImport(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  let pkg = null
  if (p.package && typeof p.package === 'object') pkg = p.package
  else if (p.filePath) pkg = require('./projects').readJsonSafe(String(p.filePath), false)
  else if (p.id) pkg = require('./projects').readJsonSafe(path.join(exportsDir(deps), `sync-${String(p.id).replace(/[^A-Za-z0-9]/g, '')}.json`), false)
  if (!pkg || pkg.kind !== 'studybuddy-sync' || pkg.schemaVersion !== 1) return { ok: false, error: 'sync-invalid', message: '同步包格式不受支持或已损坏' }
  const merged = { shelf: 0, readerStates: 0, profile: false }
  const curShelf = shelf.readShelf(deps)
  const byKey = new Map(Object.entries(curShelf.items || {}).map(([k, v]) => [String(k), { ...v, key: String(k) }]))
  const incomingItems = pkg.shelf && pkg.shelf.items ? (Array.isArray(pkg.shelf.items) ? pkg.shelf.items : Object.values(pkg.shelf.items)) : []
  for (const it of incomingItems) {
    if (!it || !it.key) continue
    const k = String(it.key)
    const prev = byKey.get(k)
    const incoming = { ...it, key: k }
    if (!prev) { byKey.set(k, incoming); merged.shelf++; continue }
    const pu = Number(prev.updatedAt) || 0
    const iu = Number(incoming.updatedAt) || 0
    if (iu > pu) { byKey.set(k, { ...prev, ...incoming }); merged.shelf++ }
  }
  try {
    shelf.writeShelf({ items: Object.fromEntries(byKey) }, deps)
  } catch {}
  for (const [k, st] of Object.entries(pkg.readerStates && typeof pkg.readerStates === 'object' ? pkg.readerStates : {})) {
    if (!store.exists(k, deps)) continue
    const cur = reader.getReaderState(k, deps)
    const curU = cur.ok && cur.state.stats ? Number(cur.state.stats.updatedAt) || 0 : 0
    const incU = st && st.stats ? Number(st.stats.updatedAt) || 0 : 0
    if (!cur.ok || incU >= curU) {
      const dir = path.join(store.booksRoot(deps), 'reader')
      fs.mkdirSync(dir, { recursive: true })
      atomicWrite(path.join(dir, `${store.safeKey(k)}.json`), JSON.stringify(st, null, 2))
      merged.readerStates++
    }
  }
  if (pkg.profile && p.mergeProfile !== false) {
    try {
      const curP = require('./profile').getProfile(deps)
      if (!curP || !curP.role || (pkg.profile.updatedAt || 0) > (curP.updatedAt || 0)) {
        require('./profile').setProfile(pkg.profile, deps)
        merged.profile = true
      }
    } catch {}
  }
  return { ok: true, merged, note: '同步包已合并（按 updatedAt 取较新记录；仅合并本机已下载书籍的阅读状态）' }
}

// ---------- 检索增强（同义词/别名/拼音/历史/相关推荐） ----------

const SYNONYMS = {
  '机器学习': ['machine learning', 'ML', '监督学习', '统计学习'],
  '深度学习': ['deep learning', '神经网络', 'neural network'],
  '人工智能': ['AI', 'artificial intelligence'],
  '统计': ['statistics', '概率', '回归'],
  '微积分': ['calculus', '导数', '积分'],
  '线性代数': ['linear algebra', '矩阵', '向量'],
  '算法': ['algorithm', '数据结构'],
  'python': ['编程', '程序设计', 'py'],
  '心理学': ['psychology', '认知'],
  '经济学': ['economics', '微观', '宏观'],
  '物理学': ['physics', '力学', '电磁'],
  '历史': ['history', '近代史', '世界史'],
}

function searchEnhance(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const raw = clean(p.query, 120)
  if (!raw) return { ok: false, error: 'empty-query', message: '请输入检索词' }
  const qInfo = metadata.normalizeQuery(raw)
  const expanded = []
  const push = (s, reason) => { const v = clean(s, 80); if (v && v !== raw && !expanded.some((x) => x.query === v)) expanded.push({ query: v, reason }) }
  for (const k of Object.keys(SYNONYMS)) {
    if (raw.toLowerCase().includes(k.toLowerCase()) || k.includes(raw)) {
      for (const s of SYNONYMS[k]) push(s, `同义/相关（${k}）`)
    }
  }
  if (qInfo.query && qInfo.query !== raw) push(qInfo.query, '繁简/别名归一化')
  if (qInfo.pinyin) push(qInfo.pinyin, '拼音首字母')
  const books = store.listBooks(deps)
  for (const b of books) {
    const t = String(b.title || (b.meta && b.meta.title) || '')
    if (t.toLowerCase().includes(raw.toLowerCase()) && t !== raw) push(t, '本机书籍标题')
    if (expanded.length >= 8) break
  }
  let history = []
  try { history = shelf.readHistory(deps).items || [] } catch {}
  const suggestions = []
  for (const h of history) {
    const q = String(h.query || '')
    if (q && q !== raw && (q.includes(raw) || raw.includes(q))) suggestions.push({ query: q, source: 'history' })
  }
  try { for (const q of shelf.hotQueries(deps) || []) { const hq = typeof q === 'string' ? q : (q && q.query); if (hq && hq !== raw && !suggestions.some((s) => s.query === hq)) suggestions.push({ query: hq, source: 'hot' }) } } catch {}
  return {
    ok: true, query: raw, normalized: { query: qInfo.query, pinyin: qInfo.pinyin, alias: qInfo.alias || '' },
    expanded: expanded.slice(0, 8), suggestions: suggestions.slice(0, 6),
    note: '检索增强：同义词/繁简别名/拼音首字母/本机书目标题/历史热词；不改变原查询语义，仅提供扩展建议',
  }
}

// ---------- 跨书 / 跨产物对比 ----------

function topKeywords(text, n) {
  const counts = new Map()
  for (const m of String(text || '').toLowerCase().match(/[a-z][a-z-]{3,}/g) || []) counts.set(m, (counts.get(m) || 0) + 1)
  for (const chunk of String(text || '').split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length && i < 200; i++) { const g = chunk.slice(i, i + 2); counts.set(g, (counts.get(g) || 0) + 1) }
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, n || 12).map(([k, c]) => ({ keyword: k, count: c }))
}
function shingleSet(text) {
  const s = String(text || '').replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i + 8 <= s.length; i++) set.add(s.slice(i, i + 8))
  return set
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return Math.round((inter / (a.size + b.size - inter)) * 100) / 100
}
function headingsOf(text) { return (String(text || '').match(/^#{1,3}\s+(.+)$/gm) || []).map((l) => l.replace(/^#{1,3}\s+/, '').trim()).slice(0, 30) }

function compareTexts(aTitle, aText, bTitle, bText) {
  const A = topKeywords(aText, 15)
  const B = topKeywords(bText, 15)
  const setA = new Set(A.map((x) => x.keyword))
  const setB = new Set(B.map((x) => x.keyword))
  const common = A.filter((x) => setB.has(x.keyword)).map((x) => x.keyword)
  const onlyA = A.filter((x) => !setB.has(x.keyword)).map((x) => x.keyword)
  const onlyB = B.filter((x) => !setA.has(x.keyword)).map((x) => x.keyword)
  const sim = jaccard(shingleSet(aText), shingleSet(bText))
  const hA = headingsOf(aText)
  const hB = headingsOf(bText)
  const rows = [
    { dimension: '字数', a: String(String(aText || '').length), b: String(String(bText || '').length) },
    { dimension: '章节数', a: String(hA.length), b: String(hB.length) },
    { dimension: '高频关键词 Top5', a: A.slice(0, 5).map((x) => x.keyword).join('、'), b: B.slice(0, 5).map((x) => x.keyword).join('、') },
    { dimension: '共同关键词', a: common.slice(0, 8).join('、') || '—', b: common.slice(0, 8).join('、') || '—' },
    { dimension: '各自独有关键词', a: onlyA.slice(0, 6).join('、') || '—', b: onlyB.slice(0, 6).join('、') || '—' },
    { dimension: '文本片段相似度', a: `${Math.round(sim * 100)}%`, b: `${Math.round(sim * 100)}%` },
  ]
  return { aTitle, bTitle, rows, similarity: sim, commonKeywords: common, onlyA, onlyB, headingsA: hA, headingsB: hB, verdict: sim >= 0.35 ? '内容重叠较高：适合对照阅读或去重' : (common.length >= 3 ? '主题相关但内容互补：适合跨书/跨材料对比学习' : '主题差异较大：可作为拓展阅读') }
}

function compareBooks(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const keys = Array.isArray(p.keys) ? p.keys.map(String) : [String(p.keyA || ''), String(p.keyB || '')]
  if (!keys[0] || !keys[1] || keys[0] === keys[1]) return { ok: false, error: 'two-books-required', message: '请选择两本不同的书进行对比' }
  const a = store.readBook(keys[0], deps)
  const b = store.readBook(keys[1], deps)
  if (!a || !a.ok || !b || !b.ok) return { ok: false, error: 'not-found', message: '至少有一本书未下载或不存在' }
  const cmp = compareTexts(a.meta.title || keys[0], a.text, b.meta.title || keys[1], b.text)
  return { ok: true, compare: cmp, aiLabel: AI_LABEL, note: '跨书对比基于本地全文的规则统计（关键词/标题/片段相似度），不替代人工精读' }
}

function compareArtifacts(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const cd = { dataDir: dataDir(deps), projectsRoot: deps.projectsRoot, exportsDir: exportsDir(deps), logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot }
  const a = artStore.getArtifact(String(p.projectId || ''), String(p.artifactIdA || p.a || ''), p.versionA, cd)
  const b = artStore.getArtifact(String(p.projectId || ''), String(p.artifactIdB || p.b || ''), p.versionB, cd)
  if (!a.ok || !b.ok) return { ok: false, error: 'artifact-not-found', message: '找不到要对比的产物' }
  const textOf = (art) => {
    const doc = art.doc || {}
    const lines = []
    if (Array.isArray(doc.sections)) for (const s of doc.sections) { lines.push(`## ${s.title || ''}`); for (const bl of s.blocks || []) if (bl && bl.text) lines.push(String(bl.text)) }
    if (Array.isArray(doc.nodes)) { const walk = (ns, d) => { for (const n of ns || []) { lines.push(`${'#'.repeat(Math.min(3, d + 1))} ${n.text || ''}`); walk(n.children, d + 1) } }; walk(doc.nodes, 0) }
    if (Array.isArray(doc.pages)) for (const pg of doc.pages) { lines.push(`## ${pg.title || ''}`); for (const bl of pg.blocks || []) if (bl && bl.text) lines.push(String(bl.text)) }
    if (Array.isArray(doc.slides)) for (const sl of doc.slides) { lines.push(`## ${sl.title || ''}`); for (const bl of sl.blocks || []) if (bl && bl.text) lines.push(String(bl.text)) }
    return lines.join('\n')
  }
  const cmp = compareTexts(a.artifact.title || a.artifact.artifactId, textOf(a.artifact), b.artifact.title || b.artifact.artifactId, textOf(b.artifact))
  return { ok: true, compare: cmp, artifacts: { a: a.artifact.artifactId, b: b.artifact.artifactId }, aiLabel: AI_LABEL, note: '跨产物对比基于结构化文本的规则统计，用于快速对照两份材料的主题与重叠度' }
}

// ---------- 音频概览（多源 → 双人对话脚本 → 可选本地 TTS；AI 优先，无 Key 明确离线摘录） ----------

async function audioOverview(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const title = clean(p.title || '音频概览', 120)
  const sourceTexts = []
  for (const k of Array.isArray(p.bookKeys) ? p.bookKeys : []) {
    const b = store.readBook(String(k), d)
    if (b && b.ok) sourceTexts.push({ id: 'book:' + b.key, title: b.meta.title || b.key, text: String(b.text || '').slice(0, 8000) })
  }
  if (p.projectId && Array.isArray(p.artifactIdList)) {
    const cd = { dataDir: dataDir(d), projectsRoot: d.projectsRoot, exportsDir: exportsDir(d), logsDir: d.logsDir, sourcesRoot: d.sourcesRoot }
    for (const aid of p.artifactIdList) {
      const g = artStore.getArtifact(String(p.projectId), String(aid), 0, cd)
      if (g && g.ok) {
        const doc = g.artifact.doc || {}
        const parts = []
        for (const sec of Array.isArray(doc.sections) ? doc.sections : []) { parts.push(sec.title || ''); for (const b of sec.blocks || []) if (b && b.text) parts.push(String(b.text)) }
        if (Array.isArray(doc.nodes)) { const walk = (ns) => { for (const n of ns || []) { parts.push(n.text || ''); walk(n.children) } }; walk(doc.nodes) }
        sourceTexts.push({ id: 'artifact:' + g.artifact.artifactId, title: g.artifact.title || aid, text: parts.join('\n').slice(0, 6000) })
      }
    }
  }
  if (typeof p.text === 'string' && p.text.trim()) sourceTexts.push({ id: 'text', title: title, text: p.text.slice(0, 8000) })
  if (!sourceTexts.length) return { ok: false, error: 'sources-required', message: '请提供至少一个音频概览来源（书籍/产物/文本）' }
  const merged = sourceTexts.map((s) => `《${s.title}》\n${s.text}`).join('\n\n').slice(0, 12000)
  const offlineScript = () => {
    const paras = merged.split(/\n+/).map((x) => x.trim()).filter((x) => x.length >= 20).slice(0, 8)
    const segments = [{ speaker: 'A', text: `欢迎收听「${title}」音频概览。今天我们基于 ${sourceTexts.length} 份材料做要点速览。` }]
    paras.forEach((t, i) => {
      segments.push({ speaker: 'B', text: `要点 ${i + 1}：${t.slice(0, 160)}` })
      if (i === 0) segments.push({ speaker: 'A', text: '可以再概括一下它为什么重要吗？' })
    })
    segments.push({ speaker: 'A', text: '以上内容由离线规则抽取生成，未使用 AI 扩写，请以原文为准。' })
    return segments
  }
  let segments = null
  let aiUsed = false
  let aiFailure = ''
  let aiFailureMsg = ''
  const mapSegments = (list) => (Array.isArray(list) ? list : [])
    .map((s) => ({ speaker: s && s.speaker === 'B' ? 'B' : 'A', text: String((s && s.text) || '').slice(0, 600) }))
    .filter((s) => s.text.trim())
  const failInfo = (e) => {
    const code = (e && e.code) || 'ai-call-failed'
    const msg = String((e && e.message) || '').replace(/\s+/g, ' ').trim().slice(0, 120)
    return { code, suffix: msg && msg !== code ? `：${msg}` : '' }
  }
  if (typeof d.overviewAi === 'function') {
    try {
      const out = await d.overviewAi({ title, sources: sourceTexts })
      if (out && typeof out === 'object' && out.ok === false) throw Object.assign(new Error(String(out.error || out.message || 'AI 调用失败')), { code: out.code || 'ai-call-failed' })
      if (out && typeof out === 'object' && out.aborted === true) throw Object.assign(new Error('用户已停止生成'), { code: 'aborted' })
      const mapped = out ? mapSegments(out.segments) : []
      if (mapped.length) { segments = mapped; aiUsed = true }
      else aiFailure = 'ai-empty'
    } catch (e) {
      const ft = failInfo(e)
      aiFailure = ft.code
      aiFailureMsg = ft.suffix
    }
  } else if (d.chat && (typeof d.hasKey !== 'function' || d.hasKey())) {
    try {
      const user = [
        '只输出一个 JSON 对象：{"segments":[{"speaker":"A|B","text":"对话内容"}]}。',
        `请基于以下材料生成一段 2~4 分钟的音频概览双人对话脚本（主持人 A 与讲解者 B），中文口语化、忠于材料、不编造数据；6~12 段。`,
        merged.slice(0, 9000),
      ].join('\n')
      const res = await d.chat({ messages: [{ role: 'system', content: '你是播客脚本编辑，只输出合法 JSON。' }, { role: 'user', content: user }], maxTokens: 4800, tokenKind: 'expert', skipPersona: true, enableSearch: false }, { tokenKind: 'expert' })
      if (res && typeof res === 'object' && res.ok === false) throw Object.assign(new Error(String(res.error || res.message || 'AI 调用失败')), { code: res.code || 'ai-call-failed' })
      if (res && typeof res === 'object' && res.aborted === true) throw Object.assign(new Error('用户已停止生成'), { code: 'aborted' })
      const raw = typeof res === 'string' ? res : (res && (res.reply || res.content || res.text) ? String(res.reply || res.content || res.text) : '')
      if (!raw.trim()) throw Object.assign(new Error('AI 返回空内容'), { code: 'ai-empty' })
      const parsed = require('./experts/common').extractJson(raw)
      if (parsed.ok && Array.isArray(parsed.data.segments) && parsed.data.segments.length) {
        const mapped = mapSegments(parsed.data.segments)
        if (mapped.length) { segments = mapped; aiUsed = true }
        else aiFailure = 'ai-empty'
      } else aiFailure = 'ai-bad-json'
    } catch (e) {
      const ft = failInfo(e)
      aiFailure = ft.code
      aiFailureMsg = ft.suffix
    }
  }
  if (!segments) segments = offlineScript()
  const scriptText = segments.map((s) => `${s.speaker === 'B' ? '讲解' : '主持'}：${s.text}`).join('\n')
  let audio = null
  let ttsNote = ''
  if (p.synthesize) {
    const summaryP1 = require('./experts/summary-p1')
    const r = summaryP1.synthesizeAudio(scriptText, { dataDir: dataDir(d), artifactId: 'audio-overview', version: Math.floor(Date.now() / 1000) % 100000, engine: p.engine, runner: typeof d.runner === 'function' ? d.runner : undefined })
    if (r.ok) audio = { file: r.file, bytes: r.bytes, engine: r.engine, engineLabel: r.engineLabel }
    else ttsNote = r.message || '本地 TTS 不可用'
  }
  return {
    ok: true, title, sources: sourceTexts.map((s) => ({ id: s.id, title: s.title, chars: s.text.length })), segments, script: scriptText,
    mode: aiUsed ? 'ai' : 'offline-extractive', aiUsed, audio, ttsNote: p.synthesize && !audio ? ttsNote : '',
    note: aiUsed
      ? '音频概览脚本由在线 AI 生成，需人工核对；朗读为本地 TTS 可选辅助'
      : (aiFailure
        ? `AI 调用失败（${aiFailure}）${aiFailureMsg}：脚本为离线原文摘录拼接（未使用 AI 生成），朗读为本地 TTS 可选辅助`
        : '未配置在线 AI：脚本为离线原文摘录拼接（未使用 AI 生成），朗读为本地 TTS 可选辅助'), aiLabel: AI_LABEL,
  }
}

module.exports = {
  AI_LABEL,
  recommendBooks,
  parseOpds,
  opdsSubscribe,
  opdsList,
  opdsRemove,
  isPrivateHost,
  htmlToArticle,
  clipWeb,
  listWebclips,
  syncExport,
  syncImport,
  searchEnhance,
  compareBooks,
  compareArtifacts,
  compareTexts,
  audioOverview,
}
