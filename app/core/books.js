'use strict'

// 书籍检索服务：多源搜索/合并/权利校验 → 下载开放全文 → data/book 原子落盘 → 供聊天与专家素材读取。
// 所有网络与文件操作都在主进程完成；渲染层只拿元数据与事件。

const crypto = require('node:crypto')
const adapters = require('./books/adapters')
const store = require('./books/store')
const metadata = require('./books/metadata')
const extra = require('./books/adapters-extra')
const indexCore = require('./books/index')
const shelf = require('./books/shelf')
const reader = require('./books/reader')
const study = require('./books/study')

const HIT_CACHE = new Map()
const ACTIVE_TASKS = new Map()
let taskSeq = 0

function shortErr(e) {
  return adapters.shortErr(e)
}

// 不可用原因人话化：不把 timeout / fetch failed / http-401 等原始技术码暴露给使用者
function humanizeSourceError(err) {
  const s = String(err === undefined || err === null ? '' : err).trim()
  if (!s) return '暂时不可用'
  if (/^disabled$/i.test(s)) return '已停用'
  if (/timeout|timed out|abort|ETIMEDOUT/i.test(s)) return '网络不可达（当前网络无法连接该来源）'
  if (/fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket|network/i.test(s)) return '网络不可达'
  if (/http-401|http-403/i.test(s)) return '来源站拒绝访问（接口已停用或需授权）'
  if (/http-404/i.test(s)) return '来源站已无该接口/资源'
  if (/http-5\d\d/i.test(s)) return '来源站暂时故障（服务端错误）'
  if (/bad-json/i.test(s)) return '来源站返回数据格式异常'
  if (/fetch-unavailable/i.test(s)) return '当前环境无法联网'
  return '暂时不可用'
}

function publicHit(h) {
  const out = {}
  for (const k of Object.keys(h || {})) {
    if (k.startsWith('_')) continue
    out[k] = h[k]
  }
  out.formats = Array.isArray(h.formats) ? h.formats.filter((f) => f && f.type && f.url) : []
  out.authors = Array.isArray(h.authors) ? h.authors : []
  out.sources = Array.isArray(h.sources) ? h.sources : []
  return out
}

function sourceAllowedHost(source, host) {
  const h = String(host || '').toLowerCase()
  const list = adapters.ALLOWED_DOWNLOAD_HOSTS[source]
  if (!list) return false
  return list.some((re) => re.test(h))
}

function hostOfUrl(u) {
  try { return new URL(String(u)).hostname.toLowerCase() } catch { return '' }
}

async function searchBooks(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const mode = p.mode === 'id' ? 'id' : 'name'
  const rawQuery = String(p.query === undefined || p.query === null ? '' : p.query).trim()
  if (!rawQuery) {
    return { ok: false, error: 'empty-query', message: mode === 'id' ? '请输入图书 ID（仅阿拉伯数字）' : '请输入书名、作者或 ISBN' }
  }
  if (rawQuery.length > (mode === 'id' ? 20 : 120)) {
    return { ok: false, error: 'query-too-long', message: '输入过长，请精简后再搜索' }
  }
  const qInfo = metadata.normalizeQuery(rawQuery)
  const query = mode === 'id' ? rawQuery : (qInfo.query || rawQuery)
  if (mode === 'id') {
    if (!/^[0-9]+$/.test(query)) {
      return { ok: false, error: 'invalid-id', message: 'ID 仅支持阿拉伯数字（0-9）；ISBN-10 以 X 结尾请改用书名检索或输入 13 位 ISBN' }
    }
    const len = query.length
    if (!(len === 10 || len === 13 || (len >= 1 && len <= 6))) {
      return { ok: false, error: 'invalid-id-length', message: '未找到该 ID，请检查 ISBN 位数（ISBN-10 为 10 位、ISBN-13 为 13 位；纯数字 1~6 位可查 Project Gutenberg 编号）' }
    }
  }
  const limit = Math.max(1, Math.min(48, Number(p.limit) || 12))
  // 第103轮（§7）：搜索缓存键升级 v2——旧缓存里含「本应用不代下全文 / 需到书格获取…」等旧文案，升级后自动失效重取
  const cacheHash = crypto.createHash('sha1').update(`v2|${mode}|${query}|${limit}`).digest('hex').slice(0, 24)
  const finish = (rawHits, warnings, cached, tookMs, extras) => {
    const ex = extras && typeof extras === 'object' ? extras : {}
    const normalized = metadata.normalizeHits(rawHits, {})
    const academic = metadata.normalizeHits(Array.isArray(ex.academic) ? ex.academic : [], {})
    const externalLinks = Array.isArray(ex.externalLinks) ? ex.externalLinks : []
    const sourceIssues = Array.isArray(ex.sourceIssues) ? ex.sourceIssues : []
    const downloadedKeys = new Set(store.listBooks(d).map((b) => String(b.key)))
    const filters = p.filters && typeof p.filters === 'object' ? p.filters : p
    const isOnline = (h) => Boolean(h && !h.downloadable && (h.readOnline || h.onlineReadable))
    const access = String((filters && filters.access) || '').trim()
    let accessFiltered = normalized
    if (access === 'download') accessFiltered = normalized.filter((h) => h.downloadable)
    else if (access === 'online') accessFiltered = normalized.filter((h) => isOnline(h))
    else if (access === 'catalog') accessFiltered = normalized.filter((h) => !h.downloadable && !isOnline(h))
    const filtered = metadata.applyFilters(accessFiltered, filters, { downloadedKeys })
    const facets = metadata.buildFacets(filtered, { downloadedKeys })
    const sorted = metadata.sortHits(filtered, p.sort || 'relevance', qInfo.normalized || query)
    // 可在线阅读/下载全文排最前（稳定排序，保留相关性次序）
    const rank = (h) => (h.downloadable || isOnline(h) ? 0 : 1)
    sorted.sort((a, b) => rank(a) - rank(b))
    const pageSize = Math.max(1, Math.min(48, Number(p.pageSize) || limit))
    const paged = metadata.paginate(sorted, p.page || 1, pageSize)
    for (const h of paged.items) HIT_CACHE.set(String(h.key || ''), h)
    for (const h of academic) HIT_CACHE.set(String(h.key || ''), h)
    if (!d.noHistory) {
      try { shelf.addHistory({ query: rawQuery, mode, hits: paged.total }, d) } catch {}
    }
    let history = []
    let hot = []
    try { history = shelf.readHistory(d).items; hot = shelf.hotQueries(d) } catch {}
    const fullTextCount = normalized.filter((h) => h.downloadable || isOnline(h)).length
    const downloadableCount = normalized.filter((h) => h.downloadable).length
    const onlineCount = normalized.filter((h) => isOnline(h)).length
    const catalogOnlyCount = normalized.filter((h) => !h.downloadable && !isOnline(h)).length
    const summary = {
      mainTotal: normalized.length,
      fullTextCount,
      downloadableCount,
      onlineCount,
      catalogOnlyCount,
      academicCount: academic.length,
      externalLinksCount: externalLinks.length,
      catalogCount: catalogOnlyCount + academic.length + externalLinks.length,
      unavailableCount: sourceIssues.length,
    }
    return {
      ok: true,
      mode,
      query: rawQuery,
      normalizedQuery: { raw: rawQuery, query, normalized: qInfo.normalized, alias: qInfo.alias, naturalLanguage: qInfo.isNaturalLanguage, pinyin: qInfo.pinyin },
      hits: paged.items.map(publicHit),
      total: paged.total,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
      hasMore: paged.hasMore,
      facets,
      history,
      hot,
      academic: academic.map(publicHit),
      academicTotal: academic.length,
      externalLinks,
      sourceIssues,
      summary,
      warnings,
      cached,
      tookMs,
    }
  }
  if (!d.noCache) {
    const cached = store.readSearchCache(cacheHash, d)
    if (cached && cached.query === query && cached.mode === mode && Array.isArray(cached.hits)) {
      for (const h of cached.hits) HIT_CACHE.set(h.key, h)
      return finish(cached.hits, cached.warnings || [], true, 0, {
        academic: cached.academic || [],
        externalLinks: cached.externalLinks || [],
        sourceIssues: cached.sourceIssues || [],
      })
    }
  }
  const t0 = Date.now()
  const tasks = []
  if (mode === 'id') {
    const len = query.length
    if (len === 10 || len === 13) {
      tasks.push(['openlibrary', () => adapters.searchOpenLibrary({ query, limit, mode }, d)])
      tasks.push(['internet-archive', () => adapters.searchInternetArchive({ query, limit, mode }, d)])
      tasks.push(['google', () => adapters.searchGoogleBooks({ query, limit, mode }, d)])
    } else {
      tasks.push(['gutendex', () => adapters.searchGutendex({ query, limit, mode }, d)])
    }
  } else {
    tasks.push(['gutendex', () => adapters.searchGutendex({ query, limit, mode }, d)])
    tasks.push(['openlibrary', () => adapters.searchOpenLibrary({ query, limit, mode }, d)])
    tasks.push(['internet-archive', () => adapters.searchInternetArchive({ query, limit, mode }, d)])
    tasks.push(['google', () => adapters.searchGoogleBooks({ query, limit, mode }, d)])
  }
  // M3c 新增数据源（P0）：Standard Ebooks / DOAB / OAPEN / OpenAlex Books / OpenStax / LibreTexts / Open Textbook Library / HathiTrust / 中文外链
  if (d.extraSources !== false) {
    for (const [id, def] of Object.entries(extra.EXTRA_SOURCE_FNS)) {
      // 中文外链不再混入书目列表，改为结果里的 externalLinks「其它平台检索 / 购书」区
      if (id === 'chinese-external') continue
      if (mode === 'id' && def.mode !== 'both') continue
      tasks.push([id, () => def.fn({ query, limit, mode, normalized: qInfo }, d)])
    }
  }
  const settled = await Promise.allSettled(tasks.map(([, fn]) => fn()))
  const warnings = []
  const sourceIssues = []
  const all = []
  let okSources = 0
  tasks.forEach(([name], i) => {
    const r = settled[i]
    if (r.status === 'fulfilled' && r.value && r.value.ok !== false) {
      okSources++
      const hits = Array.isArray(r.value.hits) ? r.value.hits : []
      for (const h of hits) all.push(h)
    } else {
      const err = r.status === 'rejected' ? shortErr(r.reason) : (r.value && r.value.error) || 'failed'
      if (err === 'disabled') return
      const label = adapters.SOURCE_LABEL[name] || extra.EXTRA_SOURCE_LABEL[name] || name
      warnings.push(`${label} 暂不可用（${err}）`)
      sourceIssues.push({ source: name, label, reason: err, human: humanizeSourceError(err), retryable: true })
    }
  })
  if (!okSources) {
    return { ok: false, error: 'all-sources-failed', message: '所有图书来源都暂时不可用，请检查网络后重试', warnings, sourceIssues, tookMs: Date.now() - t0 }
  }
  let merged = adapters.mergeHits(all)

  // Internet Archive metadata 二次确认（权利/格式）；最多前 10 个需要确认的条目并行
  const needVerify = merged
    .filter((h) => Array.isArray(h._iaCandidates) && h._iaCandidates.length && (!h.downloadable || h._needsIaVerify))
    .slice(0, 10)
  await Promise.all(needVerify.map(async (h) => {
    const iaId = h._iaCandidates[0]
    const v = await adapters.verifyIaItem(iaId, d)
    if (v && v.ok && v.downloadable && v.formats.length) {
      h.downloadable = true
      h.unavailableReason = ''
      h.formats = [...(h.formats || []).filter((f) => f.source !== 'internet-archive'), ...v.formats]
      if (!h.license && v.license) h.license = v.license
      if (h.source !== 'gutendex') {
        h.source = 'internet-archive'
        h.sourceId = iaId
        h.sourceUrl = `https://archive.org/details/${encodeURIComponent(iaId)}`
        if (!h.sources.some((s) => s.source === 'internet-archive' && s.sourceId === iaId)) {
          h.sources.push({ source: 'internet-archive', sourceId: iaId, sourceUrl: h.sourceUrl })
        }
      }
    } else if (v && v.ok) {
      if (!h.downloadable) {
        h.downloadable = false
        h.unavailableReason = v.message || '仅目录，暂无合法全文'
      }
    } else if (!h.downloadable) {
      h.unavailableReason = '仅目录，暂无合法全文（开放全文来源暂时不可用）'
    }
    delete h._needsIaVerify
  }))

  const finalMap = new Map()
  for (const h of merged) {
    h.key = adapters.makeKey(h)
    delete h._ebookAccess
    delete h._needsIaVerify
    if (!finalMap.has(h.key)) finalMap.set(h.key, h)
  }
  merged = Array.from(finalMap.values())
  // OpenAlex 仅目录学术元数据归入「相关学术文献（仅目录）」；可下载 OA 的仍作为书目
  const isAcademicOnly = (h) => Boolean(h && h.source === 'openalex' && !h.downloadable && !h.readOnline && !h.onlineReadable)
  const academicRaw = merged.filter(isAcademicOnly)
  const bookRaw = merged.filter((h) => !isAcademicOnly(h))
  const normalizedAll = metadata.normalizeHits(bookRaw, {})
  const normalizedAcademic = metadata.normalizeHits(academicRaw, {})
  const externalLinks = mode === 'name' ? extra.externalPlatformLinks(query) : []
  if (!d.noCache) {
    store.writeSearchCache(cacheHash, { query, mode, hits: normalizedAll, academic: normalizedAcademic, externalLinks, sourceIssues, warnings }, d)
  }
  return finish(normalizedAll, warnings, false, Date.now() - t0, {
    academic: normalizedAcademic,
    externalLinks,
    sourceIssues,
  })
}

async function resolveDownloadForHit(hit, deps) {
  const h = hit || {}
  let formats = Array.isArray(h.formats) ? h.formats.slice() : []
  if (!formats.length && Array.isArray(h._iaCandidates) && h._iaCandidates.length) {
    const v = await adapters.verifyIaItem(h._iaCandidates[0], deps)
    if (v && v.ok && v.downloadable) formats = v.formats
  }
  // 格式优先：EPUB > TXT > HTML，PDF 后置（M3c / 计划 2.8）
  const order = ['epub', 'txt', 'html', 'pdf']
  for (const type of order) {
    const f = formats.find((x) => x && x.type === type && /^https?:\/\//i.test(String(x.url || '')))
    if (!f) continue
    const host = hostOfUrl(f.url)
    const src = f.source || h.source
    const allowed = sourceAllowedHost(src, host) || sourceAllowedHost(h.source, host) || (Array.isArray(h.sources) && h.sources.some((s) => sourceAllowedHost(s.source, host)))
    if (!allowed) continue
    return { ok: true, format: { ...f, source: src } }
  }
  return { ok: false, error: 'no-format', message: '这本书没有可下载的合法全文格式（仅目录）' }
}

function maxBytesForType(type) {
  if (type === 'epub' || type === 'pdf') return 100 * 1024 * 1024
  return 20 * 1024 * 1024
}

async function downloadFormatBuffer(format, signal, deps, onProgress) {
  const f = adapters.getFetch(deps)
  if (!f) throw Object.assign(new Error('fetch-unavailable'), { code: 'fetch-unavailable' })
  const url = String(format && format.url || '')
  if (!/^https?:\/\//i.test(url)) throw Object.assign(new Error('bad-url'), { code: 'bad-url' })
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; try { ctl.abort() } catch {} }, Math.max(5000, Number(deps && deps.downloadTimeoutMs) || 90000))
  if (typeof timer.unref === 'function') timer.unref()
  const onAbort = () => { try { ctl.abort() } catch {} }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal && signal.aborted) throw Object.assign(new Error('canceled'), { code: 'canceled', canceled: true })
      try {
        const res = await f(url, { method: 'GET', redirect: 'follow', signal: ctl.signal, headers: { accept: '*/*' } })
        if (!res.ok) throw Object.assign(new Error(`http-${res.status}`), { code: `http-${res.status}` })
        const finalUrl = String(res.url || url)
        const host = hostOfUrl(finalUrl)
        const src = format.source
        if (!sourceAllowedHost(src, host)) throw Object.assign(new Error('host-not-allowed'), { code: 'host-not-allowed' })
        const type = String(format.type || '').toLowerCase()
        const limit = maxBytesForType(type)
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > limit) throw Object.assign(new Error('too-large'), { code: 'too-large' })
        if (!buf.length) throw Object.assign(new Error('empty-file'), { code: 'empty-file' })
        if (type === 'epub') {
          if (!(buf[0] === 0x50 && buf[1] === 0x4b)) throw Object.assign(new Error('not-epub'), { code: 'not-epub' })
        } else if (type === 'pdf') {
          if (!(buf.slice(0, 5).toString('latin1') === '%PDF-')) throw Object.assign(new Error('not-pdf'), { code: 'not-pdf' })
        } else if (type === 'txt') {
          const head = buf.slice(0, 512).toString('utf8').trimStart().toLowerCase()
          if (head.startsWith('<!doctype html') || head.startsWith('<html')) throw Object.assign(new Error('error-page'), { code: 'error-page' })
        }
        try { if (typeof onProgress === 'function') onProgress(100) } catch {}
        return buf
      } catch (e) {
        lastErr = e
        const msg = String((e && e.message) || e)
        const transient = !(e && (e.code === 'host-not-allowed' || e.code === 'too-large' || e.code === 'not-epub' || e.code === 'error-page' || e.code === 'empty-file')) && /fetch failed|ECONNRESET|ETIMEDOUT|socket|network|http-5\d\d/i.test(msg + ' ' + String((e && e.code) || ''))
        if (attempt === 0 && transient && !(signal && signal.aborted) && !timedOut) {
          await new Promise((r) => setTimeout(r, 500))
          continue
        }
        throw e
      }
    }
    throw lastErr || new Error('download-failed')
  } catch (e) {
    if (timedOut) throw Object.assign(new Error('timeout'), { code: 'timeout' })
    if (signal && signal.aborted) throw Object.assign(new Error('canceled'), { code: 'canceled', canceled: true })
    throw e
  } finally {
    clearTimeout(timer)
    if (signal) { try { signal.removeEventListener('abort', onAbort) } catch {} }
  }
}

async function downloadOne(key, taskId, signal, emit, deps) {
  const hit = HIT_CACHE.get(key)
  const safeK = (() => { try { return store.safeKey(key) } catch { return '' } })()
  if (!hit || !safeK) {
    return { key, status: 'failed', error: 'unknown-book', message: '书籍信息已过期，请重新搜索后再选择' }
  }
  const title = hit.title || hit.fullTitle || key
  if (store.exists(safeK, deps)) {
    emit({ type: 'progress', key, status: 'exists', progress: 100, title, message: '已存在，跳过' })
    return { key, status: 'exists', title, path: store.bookDir(safeK, deps), message: '已存在，跳过' }
  }
  if (!hit.downloadable) {
    return { key, status: 'failed', error: 'not-downloadable', title, message: hit.unavailableReason || '仅目录，暂无合法全文' }
  }
  if (signal && signal.aborted) return { key, status: 'canceled', title, message: '已取消' }
  emit({ type: 'progress', key, status: 'resolving', progress: 0, title, message: '解析下载来源…' })
  const resolved = await resolveDownloadForHit(hit, deps)
  if (!resolved.ok) return { key, status: 'failed', error: resolved.error || 'no-format', title, message: resolved.message || '没有可下载的合法全文' }
  emit({ type: 'progress', key, status: 'downloading', progress: 5, title, message: `下载中（${resolved.format.type.toUpperCase()}）…` })
  let buf
  try {
    buf = await downloadFormatBuffer(resolved.format, signal, deps, (pct) => {
      emit({ type: 'progress', key, status: 'downloading', progress: pct, title, message: `下载中 ${pct}%` })
    })
  } catch (e) {
    if (e && (e.canceled || e.code === 'canceled' || (signal && signal.aborted))) {
      return { key, status: 'canceled', title, message: '已取消' }
    }
    return { key, status: 'failed', error: (e && e.code) || 'download-failed', title, message: `下载失败：${shortErr(e)}` }
  }
  if (signal && signal.aborted) return { key, status: 'canceled', title, message: '已取消' }
  emit({ type: 'progress', key, status: 'extracting', progress: 90, title, message: '校验格式并提取正文…' })
  const saved = store.saveBook(hit, resolved.format, buf, { taskId, deps })
  if (!saved.ok) {
    return { key, status: 'failed', error: saved.error || 'save-failed', title, message: saved.message || '写入失败' }
  }
  if (saved.exists) {
    emit({ type: 'progress', key, status: 'exists', progress: 100, title, message: '已存在，跳过' })
    return { key, status: 'exists', title, path: saved.dir, message: '已存在，跳过' }
  }
  // 下载完成即建全文索引并登记书架（失败不阻断下载结果）
  try { indexCore.indexBook(key, deps) } catch {}
  try { shelf.updateShelfItem(key, { status: 'want', title }, deps) } catch {}
  emit({ type: 'progress', key, status: 'done', progress: 100, title, message: `完成（${saved.chars} 字）` })
  return { key, status: 'done', title, path: saved.dir, chars: saved.chars, format: resolved.format.type, message: '完成' }
}

function summarize(results) {
  const list = Array.isArray(results) ? results : []
  const success = list.filter((r) => r && r.status === 'done').length
  const exists = list.filter((r) => r && r.status === 'exists').length
  const canceled = list.filter((r) => r && r.status === 'canceled').length
  const failed = list.filter((r) => r && r.status === 'failed').length
  return { success, exists, canceled, failed, total: list.length }
}

function downloadBooks(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  let keys = Array.isArray(p.keys) ? p.keys.map((k) => String(k || '').trim()).filter(Boolean) : []
  keys = Array.from(new Set(keys))
  if (!keys.length) return { ok: false, error: 'no-selection', message: '请先选择可下载的书籍' }
  if (keys.length > 20) return { ok: false, error: 'too-many', message: '一次最多生成 20 本' }
  const concurrency = Math.max(1, Math.min(4, Number(p.concurrency) || 2))
  const rateDelayMs = Math.max(0, Math.min(2000, Number(p.rateDelayMs) || 0))
  const taskId = 'book-' + Date.now().toString(36) + '-' + (++taskSeq)
  const ctl = new AbortController()
  const task = { taskId, keys, startedAt: Date.now(), controller: ctl, active: true, results: [], concurrency, rateDelayMs }
  ACTIVE_TASKS.set(taskId, task)
  const emit = (ev) => {
    try { if (typeof d.onEvent === 'function') d.onEvent({ taskId, ...ev }) } catch {}
  }
  void (async () => {
    const results = new Array(keys.length).fill(null)
    try {
      emit({ type: 'start', keys, total: keys.length, concurrency })
      let idx = 0
      const worker = async () => {
        while (idx < keys.length) {
          const my = idx++
          const key = keys[my]
          if (ctl.signal.aborted) {
            const r = { key, status: 'canceled', message: '已取消' }
            results[my] = r
            emit({ type: 'progress', ...r })
            continue
          }
          let r
          try {
            r = await downloadOne(key, taskId, ctl.signal, emit, d)
          } catch (e) {
            r = { key, status: 'failed', error: 'exception', message: `处理失败：${shortErr(e)}` }
          }
          results[my] = r
          emit({ type: 'progress', ...r })
          if (rateDelayMs > 0 && !ctl.signal.aborted) await new Promise((res) => setTimeout(res, rateDelayMs))
        }
      }
      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      const finalResults = results.map((r, i) => r || { key: keys[i], status: 'failed', error: 'no-result', message: '未处理' })
      const sum = summarize(finalResults)
      task.results = finalResults
      emit({ type: 'done', results: finalResults, ...sum })
    } catch (e) {
      const finalResults = results.map((r, i) => r || { key: keys[i], status: 'failed', error: 'exception', message: shortErr(e) })
      const sum = summarize(finalResults)
      task.results = finalResults
      emit({ type: 'done', results: finalResults, ...sum, error: shortErr(e) })
    } finally {
      store.cleanupTaskTmp(taskId, d)
      task.active = false
      ACTIVE_TASKS.delete(taskId)
    }
  })()
  return { ok: true, started: true, taskId, keys, total: keys.length }
}

function cancelBooks(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const want = String(p.taskId || '').trim()
  let n = 0
  for (const [id, task] of ACTIVE_TASKS) {
    if (want && id !== want) continue
    try { task.controller.abort() } catch {}
    n++
  }
  return { ok: true, canceled: n }
}

function currentBooksTask() {
  for (const task of ACTIVE_TASKS.values()) {
    if (!task.active) continue
    return { taskId: task.taskId, keys: task.keys, total: task.keys.length, startedAt: task.startedAt, active: true }
  }
  return null
}

function listBooks(deps) {
  const list = store.listBooks(deps)
  return list.map((b) => {
    const isLocal = /^(local-|calibre-)/.test(String(b.key || '')) || /user-import|calibre/.test(String(b.source || ''))
    const rightsTier = isLocal ? 'user-imported' : metadata.inferRightsTier({ source: b.source, downloadable: true })
    return { ...b, rightsTier, rightsLabel: metadata.RIGHTS_LABEL[rightsTier] || rightsTier }
  })
}

function readBook(key, deps) {
  return store.readBook(key, deps)
}

function resolveSource(sourceId, deps) {
  const raw = String(sourceId || '').trim()
  const key = raw.startsWith('book:') ? raw.slice(5) : raw
  const book = store.readBook(key, deps)
  if (!book || !book.ok) return { ok: false, error: 'not-found', message: (book && book.message) || '电子书不存在' }
  return {
    ok: true,
    kind: 'book',
    id: `book:${book.key}`,
    key: book.key,
    title: String((book.meta && (book.meta.title || book.meta.fullTitle)) || book.key),
    authors: Array.isArray(book.meta && book.meta.authors) ? book.meta.authors : [],
    publisher: String((book.meta && book.meta.publisher) || ''),
    text: book.text,
    chars: book.chars,
  }
}

function extractRelevantExcerpt(key, query, maxChars, deps) {
  const k = String(key || '').trim().replace(/^book:/, '')
  return store.extractRelevantExcerpt(k, query, maxChars, deps)
}

// ---------- M3c 书架 / 全文索引 / 本地导入 / 历史 / 来源配置 ----------

function getShelf(payload, deps) {
  return shelf.getShelf(payload, deps)
}

function updateShelf(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const key = String(p.key || '').trim()
  if (!key) return { ok: false, error: 'key-required', message: '缺少书籍 key' }
  return shelf.updateShelfItem(key, p.patch && typeof p.patch === 'object' ? p.patch : p, deps)
}

function removeBook(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const r = shelf.removeBook(String(p.key || ''), deps)
  if (r.ok) {
    try { HIT_CACHE.delete(String(p.key || '')) } catch {}
  }
  return r
}

function importLocalBooks(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const paths = Array.isArray(p.paths) ? p.paths : (p.path ? [p.path] : [])
  return shelf.importLocalFiles(paths, p, deps)
}

function calibreImport(payload, deps) {
  return shelf.calibreImport(payload, deps)
}

function fulltextSearch(payload, deps) {
  return indexCore.searchIndex(payload, deps)
}

function indexStatus(deps) {
  return indexCore.indexStatus(deps)
}

function rebuildIndex(deps) {
  return indexCore.rebuildIndex(deps)
}

function searchHistory(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.clear) return { ...shelf.clearHistory(deps), hot: shelf.hotQueries(deps) }
  return { ok: true, items: shelf.readHistory(deps).items, hot: shelf.hotQueries(deps) }
}

function findDuplicates(deps) {
  return shelf.findDuplicates(deps)
}

function mergeDuplicates(payload, deps) {
  return shelf.mergeDuplicates(payload, deps)
}

function backupShelf(deps) {
  return shelf.backupShelf(deps)
}

function restoreShelf(payload, deps) {
  return shelf.restoreShelf(payload, deps)
}

function booksSources(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.config && typeof p.config === 'object') {
    const cfg = extra.writeSourcesConfig(p.config, deps)
    return { ...extra.listSourcesStatus(deps), config: cfg, updated: true }
  }
  return extra.listSourcesStatus(deps)
}

// ---------- M4d（P1）：阅读器 / 结构解析 / RAG 问答 / AI 学习 / 翻译 / TTS / 笔记导出 / 引用 / OCR ----------

function bookToc(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.key && !p.bookKey) return { ok: false, error: 'key-required', message: '缺少书籍 key' }
  return reader.getToc(String(p.key || p.bookKey), deps, { force: Boolean(p.refresh) })
}

function bookChapter(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.key && !p.bookKey) return { ok: false, error: 'key-required', message: '缺少书籍 key' }
  return reader.getChapter(String(p.key || p.bookKey), Number(p.index !== undefined ? p.index : p.chapterIndex) || 0, deps)
}

function bookReaderState(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.key && !p.bookKey) return { ok: false, error: 'key-required', message: '缺少书籍 key' }
  const key = String(p.key || p.bookKey)
  if (p.patch || p.action) return reader.updateReaderState(key, p.patch || p, deps)
  return reader.getReaderState(key, deps)
}

function bookFulltextSearch(payload, deps) {
  return study.fulltextSearchEnhanced(payload, deps)
}

function bookRag(payload, deps) {
  return study.ragSearch(payload, deps)
}

function bookAsk(payload, deps) {
  return study.ask(payload, deps)
}

function bookAskStop(payload) {
  return study.stopAsk(payload)
}

function bookStudy(payload, deps) {
  return study.studyGenerate(payload, deps)
}

function bookTranslate(payload, deps) {
  return study.translateText(payload, deps)
}

function bookTts(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.action === 'status') return study.ttsStatus()
  return study.ttsChapter(p, deps)
}

function bookNotesExport(payload, deps) {
  return study.exportNotes(payload, deps)
}

function bookCite(payload, deps) {
  return study.citeBook(payload, deps)
}

function bookOcr(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.action === 'run') return study.runOcr(p, deps)
  return study.ocrStatus()
}

function bookPreview(payload, deps) {
  return study.previewOpenBook(payload, deps)
}

module.exports = {
  HIT_CACHE,
  ACTIVE_TASKS,
  bookToc,
  bookChapter,
  bookReaderState,
  bookFulltextSearch,
  bookRag,
  bookAsk,
  bookAskStop,
  bookStudy,
  bookTranslate,
  bookTts,
  bookNotesExport,
  bookCite,
  bookOcr,
  bookPreview,
  reader,
  study,
  searchBooks,
  humanizeSourceError,
  downloadBooks,
  cancelBooks,
  currentBooksTask,
  listBooks,
  readBook,
  resolveSource,
  extractRelevantExcerpt,
  resolveDownloadForHit,
  downloadFormatBuffer,
  publicHit,
  getShelf,
  updateShelf,
  removeBook,
  importLocalBooks,
  calibreImport,
  fulltextSearch,
  indexStatus,
  rebuildIndex,
  searchHistory,
  findDuplicates,
  mergeDuplicates,
  backupShelf,
  restoreShelf,
  booksSources,
  store,
  adapters,
  metadata,
  extra,
  indexCore,
  shelf,
}
