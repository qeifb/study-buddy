'use strict'

// 书籍检索 IPC：搜索/列表/下载/取消/当前任务/封面代理；进度走 books:event。
const COVER_HOST_RE = [
  /(^|\.)covers\.openlibrary\.org$/i,
  /(^|\.)openlibrary\.org$/i,
  /(^|\.)gutenberg\.org$/i,
  /(^|\.)pglaf\.org$/i,
  /(^|\.)archive\.org$/i,
  /(^|\.)google\.com$/i,
  /(^|\.)googleusercontent\.com$/i,
  /(^|\.)standardebooks\.org$/i,
  /(^|\.)doabooks\.org$/i,
  /(^|\.)oapen\.org$/i,
  /(^|\.)openstax\.org$/i,
  /(^|\.)libretexts\.org$/i,
  /(^|\.)open\.umn\.edu$/i,
  /(^|\.)hathitrust\.org$/i,
]
const COVER_MAX_BYTES = 512 * 1024
const coverCache = new Map()

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase() } catch { return '' }
}

function coverHostAllowed(url) {
  const u = String(url || '')
  if (!/^https?:\/\//i.test(u)) return false
  const host = hostOf(u)
  return COVER_HOST_RE.some((re) => re.test(host))
}

function registerBooksIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerBooksIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('books', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('books:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getCore = () => {
    try { return deps.books || require('../core/books') } catch { return null }
  }
  const getFetch = () => (typeof deps.fetch === 'function' ? deps.fetch : (typeof fetch === 'function' ? fetch : null))
  const coreDeps = (extra) => ({ fetch: deps.fetch, booksRoot: deps.booksRoot, noCache: Boolean(deps.noCache), noHistory: Boolean(deps.noHistory), ...(extra || {}) })

  ipcMain.handle('books:search', async (_event, payload) => {
    const core = getCore()
    if (!core || typeof core.searchBooks !== 'function') return { ok: false, error: 'books-core-missing', message: '书籍检索服务未就绪' }
    const p = payload && typeof payload === 'object' ? payload : {}
    const mode = p.mode === 'id' ? 'id' : 'name'
    const q = String(p.query === undefined || p.query === null ? '' : p.query).trim()
    const r = await core.searchBooks({ ...p, mode, query: q }, coreDeps({ noCache: Boolean(deps.noCache || p.force) }))
    log(`search mode=${mode} q=${q.slice(0, 60)} ok=${Boolean(r && r.ok)} hits=${r && Array.isArray(r.hits) ? r.hits.length : 0} total=${r && r.total !== undefined ? r.total : '-'} ${r && r.error ? r.error : ''}`.trim())
    return r
  })

  ipcMain.handle('books:list', async () => {
    const core = getCore()
    if (!core || typeof core.listBooks !== 'function') return { ok: false, error: 'books-core-missing', books: [] }
    try {
      const books = core.listBooks(coreDeps())
      return { ok: true, books: Array.isArray(books) ? books : [] }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), books: [] }
    }
  })

  ipcMain.handle('books:download', async (_event, payload) => {
    const core = getCore()
    if (!core || typeof core.downloadBooks !== 'function') return { ok: false, error: 'books-core-missing', message: '书籍下载服务未就绪' }
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.downloadBooks({ keys: p.keys, concurrency: p.concurrency, rateDelayMs: p.rateDelayMs }, {
      fetch: deps.fetch,
      booksRoot: deps.booksRoot,
      downloadTimeoutMs: deps.downloadTimeoutMs,
      onEvent: (ev) => broadcast(ev),
    })
    if (r && r.ok) log(`download start task=${r.taskId} keys=${(r.keys || []).length} concurrency=${r.concurrency || ''}`)
    else log(`download rejected ${r && r.error ? r.error : ''}`)
    return r
  })

  ipcMain.handle('books:cancel', async (_event, payload) => {
    const core = getCore()
    if (!core || typeof core.cancelBooks !== 'function') return { ok: false, error: 'books-core-missing' }
    const r = core.cancelBooks(payload && typeof payload === 'object' ? payload : {})
    if (r && r.ok) log(`cancel requested canceled=${r.canceled || 0}`)
    return r
  })

  ipcMain.handle('books:current', async () => {
    const core = getCore()
    if (!core || typeof core.currentBooksTask !== 'function') return { ok: true, task: null }
    try {
      return { ok: true, task: core.currentBooksTask() || null }
    } catch {
      return { ok: true, task: null }
    }
  })

  ipcMain.handle('books:cover', async (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const url = String(p.url || '').trim()
    if (!url) return { ok: false, error: 'no-url' }
    if (!coverHostAllowed(url)) return { ok: false, error: 'host-not-allowed' }
    if (coverCache.has(url)) return { ok: true, dataUrl: coverCache.get(url), cached: true }
    const f = getFetch()
    if (!f) return { ok: false, error: 'fetch-unavailable' }
    const ctl = new AbortController()
    const timer = setTimeout(() => { try { ctl.abort() } catch {} }, 8000)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const res = await f(url, { method: 'GET', redirect: 'follow', signal: ctl.signal, headers: { accept: 'image/*' } })
      if (!res.ok) return { ok: false, error: `http-${res.status}` }
      const finalUrl = String(res.url || url)
      if (!coverHostAllowed(finalUrl)) return { ok: false, error: 'host-not-allowed' }
      const ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase()
      if (ct && !/^image\//.test(ct)) return { ok: false, error: 'not-image' }
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length || buf.length > COVER_MAX_BYTES) return { ok: false, error: 'too-large' }
      const mime = /png/i.test(ct) ? 'image/png' : /webp/i.test(ct) ? 'image/webp' : /gif/i.test(ct) ? 'image/gif' : 'image/jpeg'
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
      if (coverCache.size >= 200) {
        const first = coverCache.keys().next().value
        coverCache.delete(first)
      }
      coverCache.set(url, dataUrl)
      return { ok: true, dataUrl }
    } catch (e) {
      const msg = String((e && e.message) || e)
      return { ok: false, error: /abort|timeout/i.test(msg) ? 'timeout' : 'fetch-failed' }
    } finally {
      clearTimeout(timer)
    }
  })

  // ---------- M3c 书架 / 全文检索 / 本地导入 / Calibre / 历史 / 查重 / 备份 / 来源配置 ----------
  const shelfChannels = [
    ['books:shelf', (core, p) => core.getShelf(p, coreDeps())],
    ['books:shelfUpdate', (core, p) => core.updateShelf(p, coreDeps())],
    ['books:remove', (core, p) => core.removeBook(p, coreDeps())],
    ['books:importLocal', (core, p) => core.importLocalBooks(p, coreDeps())],
    ['books:calibreImport', (core, p) => core.calibreImport(p, coreDeps())],
    ['books:fulltextSearch', (core, p) => core.fulltextSearch(p, coreDeps())],
    ['books:indexStatus', (core) => core.indexStatus(coreDeps())],
    ['books:indexRebuild', (core) => core.rebuildIndex(coreDeps())],
    ['books:history', (core, p) => core.searchHistory(p, coreDeps())],
    ['books:dedupe', (core, p) => (p.action === 'merge' ? core.mergeDuplicates(p, coreDeps()) : core.findDuplicates(coreDeps()))],
    ['books:shelfBackup', (core, p) => (p.action === 'restore' ? core.restoreShelf(p, coreDeps()) : core.backupShelf(coreDeps()))],
    ['books:sources', (core, p) => core.booksSources(p, coreDeps())],
  ]
  // ---------- M4d（P1）阅读器 / 学习闭环 / 翻译 / TTS / 笔记导出 / 引用 / OCR / 预览 ----------
  const p1Channels = [
    ['books:toc', (core, p) => core.bookToc(p, coreDeps(p))],
    ['books:chapter', (core, p) => core.bookChapter(p, coreDeps(p))],
    ['books:readerState', (core, p) => core.bookReaderState(p, coreDeps(p))],
    ['books:fulltextEnhanced', (core, p) => core.bookFulltextSearch(p, coreDeps(p))],
    ['books:rag', (core, p) => core.bookRag(p, coreDeps(p))],
    ['books:ask', (core, p) => core.bookAsk(p, { ...coreDeps(p), chat: deps.chat, hasKey: deps.hasKey, dataDir: deps.dataDir })],
    ['books:askStop', (core, p) => core.bookAskStop(p)],
    ['books:study', (core, p) => core.bookStudy(p, { ...coreDeps(p), chat: deps.chat, hasKey: deps.hasKey })],
    ['books:translate', (core, p) => core.bookTranslate(p, { ...coreDeps(p), chat: deps.chat, hasKey: deps.hasKey })],
    ['books:tts', (core, p) => core.bookTts(p, { ...coreDeps(p), dataDir: deps.dataDir, runner: deps.ttsRunner })],
    ['books:notesExport', (core, p) => core.bookNotesExport(p, coreDeps(p))],
    ['books:cite', (core, p) => core.bookCite(p, coreDeps(p))],
    ['books:ocr', (core, p) => core.bookOcr(p, { ...coreDeps(p), ocrRunner: deps.ocrRunner })],
    ['books:preview', (core, p) => core.bookPreview(p, coreDeps(p))],
  ]
  for (const [channel, fn] of shelfChannels.concat(p1Channels)) {
    ipcMain.handle(channel, async (_e, payload) => {
      const core = getCore()
      if (!core) return { ok: false, error: 'books-core-missing', message: '书籍服务未就绪' }
      const p = payload && typeof payload === 'object' ? payload : {}
      try {
        const r = await fn(core, p)
        if (r && r.ok && ['books:shelfUpdate', 'books:remove', 'books:importLocal', 'books:calibreImport', 'books:indexRebuild', 'books:dedupe', 'books:shelfBackup', 'books:sources', 'books:readerState', 'books:study'].includes(channel)) {
          log(`${channel} ok ${p.action || ''}`.trim())
        }
        return r
      } catch (e) {
        const msg = String((e && e.message) || e)
        log(`${channel} failed ${msg.slice(0, 120)}`)
        return { ok: false, error: 'exception', message: msg }
      }
    })
  }

  return { isBusy: () => { const c = getCore(); return Boolean(c && typeof c.currentBooksTask === 'function' && c.currentBooksTask()) } }
}

module.exports = { registerBooksIpc, coverHostAllowed }
