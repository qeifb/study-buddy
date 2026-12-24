'use strict'

// 整页截图 / 分段截图 / 读取页面正文（外部 CDP 路线）。
// 走用户浏览器的 --remote-debugging-port：Page.captureScreenshot{captureBeyondViewport:true}
// 一次取整页，不滚动拼接、不挂扩展 debugger，不改变目标页 DOM。

const fs = require('node:fs')
const path = require('node:path')

const MAX_HEIGHT = 30000
const MAX_WIDTH = 8000
const TOTAL_BUDGET = 90000
const OPEN_WS_TIMEOUT = 10000
const COMMAND_TIMEOUT = 60000
const INTERNAL_URL_RE = /^(devtools|chrome-extension|chrome-untrusted|edge|about|chrome):/i

const running = new Map() // jobId -> { controller, canceled }

class CdpClient {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    this.closed = false
    ws.addEventListener('message', (ev) => this._onMessage(ev))
    ws.addEventListener('close', () => this._failAll('CDP 连接已关闭'))
    ws.addEventListener('error', () => this._failAll('CDP 连接错误'))
  }
  _onMessage(ev) {
    let msg
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    if (!msg || !msg.id || !this.pending.has(msg.id)) return
    const p = this.pending.get(msg.id)
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.error) p.reject(new Error(msg.error.message || 'CDP 命令失败'))
    else p.resolve(msg.result || {})
  }
  _failAll(reason) {
    if (this.closed) return
    this.closed = true
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)) }
    this.pending.clear()
  }
  send(method, params = {}, timeoutMs = COMMAND_TIMEOUT) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'))
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 命令超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) }
    })
  }
  close() { try { this.closed = true; this.ws.close() } catch {} }
}

function openWs(url, timeoutMs = OPEN_WS_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let ws
    try { ws = new WebSocket(url) } catch (e) { return reject(e) }
    const timer = setTimeout(() => { try { ws.close() } catch {}; reject(new Error('CDP websocket 连接超时')) }, timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(ws) }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP websocket 连接失败')) }, { once: true })
  })
}

async function listTabs(port, opts = {}) {
  if (!port) return []
  const allowInternal = !!opts.allowInternal
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) return []
    const arr = await res.json()
    return (Array.isArray(arr) ? arr : [])
      .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && t.url)
      .filter((t) => allowInternal || !INTERNAL_URL_RE.test(String(t.url)))
      .map((t) => ({ id: t.id, title: t.title || '', url: t.url, wsUrl: t.webSocketDebuggerUrl, type: t.type }))
  } catch {
    return []
  }
}

function pickTab(tabs, target) {
  const list = Array.isArray(tabs) ? tabs : []
  if (!list.length) return null
  if (!target) return list[0]
  if (typeof target === 'object') {
    if (target.id) { const t = list.find((x) => x.id === target.id); if (t) return t }
    if (target.tabId) { const t = list.find((x) => x.id === target.tabId); if (t) return t }
    if (target.tabUrl) {
      const exact = list.find((x) => String(x.url) === String(target.tabUrl))
      if (exact) return exact
      const pre = list.find((x) => String(x.url).startsWith(String(target.tabUrl).split('#')[0]))
      if (pre) return pre
    }
    if (target.url) {
      const exact = list.find((x) => String(x.url) === String(target.url))
      if (exact) return exact
      return list.find((x) => String(x.url).includes(String(target.url))) || null
    }
    if (target.urlContains) return list.find((x) => String(x.url).includes(String(target.urlContains))) || null
  }
  const s = String(target)
  return list.find((x) => x.id === s) ||
    list.find((x) => String(x.url) === s) ||
    list.find((x) => String(x.url).startsWith(s.split('#')[0])) ||
    list.find((x) => String(x.url).includes(s)) || null
}

async function readMetrics(cdp) {
  const r = await cdp.send('Page.getLayoutMetrics')
  const size = r.cssContentSize || r.contentSize || r.layoutViewport || {}
  const w = Math.max(1, Math.ceil(Number(size.width) || 1))
  const h = Math.max(1, Math.ceil(Number(size.height) || 1))
  return { width: w, height: h }
}

async function wakeLazy(cdp) {
  try {
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const imgs = Array.from(document.images || []); for (const i of imgs) { try { i.loading = 'eager'; } catch {} } window.scrollTo(0, 0); return imgs.length; })()`,
      returnByValue: true,
    }, 5000)
  } catch {}
  try {
    await cdp.send('Runtime.evaluate', { expression: `new Promise(r => setTimeout(r, 120))`, awaitPromise: true, returnByValue: true }, 3000)
  } catch {}
}

async function connectTab(opts = {}) {
  const port = Number(opts.port) || 0
  if (!port) throw new Error('缺少浏览器调试端口')
  let tab = null
  if (opts.wsUrl) tab = { wsUrl: opts.wsUrl, id: opts.tabId || '', url: opts.tabUrl || opts.url || '' }
  else {
    const tabs = await listTabs(port, { allowInternal: !!opts.allowInternal })
    // 支持 tabUrl（B15 web-ask 传 pageUrl）与 tabId/target/url 多种定位；优先精确 URL 匹配
    tab = pickTab(tabs, opts.tabUrl || opts.tabId || opts.target || opts.url || null)
    if (!tab && opts.requireUrl) throw new Error('没有找到匹配的页面标签')
    if (!tab && tabs.length) tab = tabs[0]
  }
  if (!tab || !tab.wsUrl) throw new Error('找不到可用的页面标签')
  const ws = await openWs(tab.wsUrl)
  const cdp = new CdpClient(ws)
  return { cdp, tab }
}

async function pageInfo(cdp) {
  try {
    const r = await cdp.send('Runtime.evaluate', { expression: `JSON.stringify({ title: document.title || '', url: location.href || '', w: Math.max(document.documentElement.scrollWidth || 0, document.body ? document.body.scrollWidth : 0), h: Math.max(document.documentElement.scrollHeight || 0, document.body ? document.body.scrollHeight : 0) })`, returnByValue: true }, 8000)
    return JSON.parse((r.result && r.result.value) || '{}')
  } catch { return {} }
}

async function captureFullPage(opts = {}) {
  const jobId = String(opts.jobId || `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const job = { controller: new AbortController(), canceled: false }
  running.set(jobId, job)
  const t0 = Date.now()
  let client = null
  try {
    const outDir = opts.outputDir || opts.outDir || path.join(process.cwd(), 'data', 'page-shots')
    fs.mkdirSync(outDir, { recursive: true })
    if (opts.signal) {
      if (opts.signal.aborted) job.canceled = true
      else opts.signal.addEventListener('abort', () => { job.canceled = true; job.controller.abort() }, { once: true })
    }
    const { cdp, tab } = await connectTab(opts)
    client = cdp
    await cdp.send('Page.enable')
    await wakeLazy(cdp)
    const info = await pageInfo(cdp)
    const metrics = await readMetrics(cdp)
    const maxH = Number(opts.maxHeight) || MAX_HEIGHT
    const maxW = Number(opts.maxWidth) || MAX_WIDTH
    const width = Math.min(Math.max(metrics.width, info.w || 1), maxW)
    const fullHeight = Math.max(metrics.height, info.h || 1)
    const height = Math.min(fullHeight, maxH)
    if (job.canceled) return { ok: false, canceled: true, error: 'canceled', jobId }
    const shot = await cdp.send('Page.captureScreenshot', {
      format: opts.format === 'jpeg' || opts.format === 'jpg' ? 'jpeg' : 'png',
      quality: opts.quality,
      captureBeyondViewport: true,
      fromSurface: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    }, Math.max(15000, TOTAL_BUDGET - (Date.now() - t0)))
    if (job.canceled) return { ok: false, canceled: true, error: 'canceled', jobId }
    const ext = opts.format === 'jpeg' || opts.format === 'jpg' ? 'jpg' : 'png'
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const file = opts.file || path.join(outDir, `page-${stamp}-${Math.random().toString(36).slice(2, 7)}.${ext}`)
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
    const stat = fs.statSync(file)
    const out = {
      ok: true, jobId, file, bytes: stat.size, width, height,
      pageWidth: info.w || width, pageHeight: fullHeight,
      truncated: fullHeight > height, title: info.title || '', url: info.url || tab.url || '',
      elapsedMs: Date.now() - t0,
    }
    if (typeof opts.onProgress === 'function') { try { opts.onProgress({ stage: 'done', ...out }) } catch {} }
    return out
  } catch (e) {
    if (job.canceled) return { ok: false, canceled: true, error: 'canceled', jobId }
    return { ok: false, jobId, error: String((e && e.message) || e) }
  } finally {
    if (client) client.close()
    running.delete(jobId)
  }
}

async function captureSegments(opts = {}) {
  const jobId = String(opts.jobId || `seg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const job = { controller: new AbortController(), canceled: false }
  running.set(jobId, job)
  const t0 = Date.now()
  let client = null
  try {
    const outDir = opts.outputDir || opts.outDir || path.join(process.cwd(), 'data', 'page-shots')
    fs.mkdirSync(outDir, { recursive: true })
    const { cdp, tab } = await connectTab(opts)
    client = cdp
    await cdp.send('Page.enable')
    await wakeLazy(cdp)
    const info = await pageInfo(cdp)
    const metrics = await readMetrics(cdp)
    const maxH = Number(opts.maxHeight) || MAX_HEIGHT
    const maxW = Number(opts.maxWidth) || MAX_WIDTH
    const width = Math.min(Math.max(metrics.width, info.w || 1), maxW)
    const fullHeight = Math.min(Math.max(metrics.height, info.h || 1), maxH)
    const segH = Math.max(200, Number(opts.segmentHeight) || 1600)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const files = []
    let y = 0
    let idx = 0
    while (y < fullHeight) {
      if (job.canceled || (opts.signal && opts.signal.aborted)) return { ok: false, canceled: true, error: 'canceled', jobId, files }
      if (Date.now() - t0 > (Number(opts.budgetMs) || TOTAL_BUDGET)) return { ok: false, error: '截图超时', jobId, files }
      const h = Math.min(segH, fullHeight - y)
      const shot = await cdp.send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true, fromSurface: true,
        clip: { x: 0, y, width, height: h, scale: 1 },
      }, COMMAND_TIMEOUT)
      const file = path.join(outDir, `seg-${stamp}-${String(idx + 1).padStart(2, '0')}.png`)
      const dataUrl = `data:image/png;base64,${shot.data}`
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
      const bytes = fs.statSync(file).size
      // files[] 兼容旧消费方；segments[{dataUrl}] 供 B15 web-ask collectSegmentShots 直接消费
      files.push({ file, index: idx, y, width, height: h, bytes, dataUrl })
      idx++
      y += h
      if (typeof opts.onProgress === 'function') { try { opts.onProgress({ stage: 'segment', index: idx, y, totalHeight: fullHeight, file, dataUrl }) } catch {} }
      if (opts.maxSegments && idx >= Number(opts.maxSegments)) break
    }
    const segments = files.map((f) => ({ index: f.index, y: f.y, width: f.width, height: f.height, bytes: f.bytes, file: f.file, dataUrl: f.dataUrl }))
    return {
      ok: true, jobId, files, segments, fallbackUsed: false,
      width, height: fullHeight, pageHeight: fullHeight,
      title: info.title || '', url: info.url || tab.url || '', elapsedMs: Date.now() - t0,
    }
  } catch (e) {
    if (job.canceled) return { ok: false, canceled: true, error: 'canceled', jobId }
    return { ok: false, jobId, error: String((e && e.message) || e) }
  } finally {
    if (client) client.close()
    running.delete(jobId)
  }
}

function cancelCapture(jobId) {
  if (jobId && running.has(String(jobId))) {
    const j = running.get(String(jobId))
    j.canceled = true
    try { j.controller.abort() } catch {}
    return { ok: true, jobId: String(jobId) }
  }
  for (const j of running.values()) { j.canceled = true; try { j.controller.abort() } catch {} }
  return { ok: true, canceledAll: true, count: running.size }
}

function listRunning() {
  return Array.from(running.entries()).map(([jobId, j]) => ({ jobId, canceled: !!j.canceled }))
}

async function readPageTextViaCdp(opts = {}) {
  let client = null
  try {
    const { cdp } = await connectTab(opts)
    client = cdp
    const r = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({ title: document.title || '', url: location.href || '', host: location.host || '', text: (document.body && document.body.innerText) || (document.documentElement && document.documentElement.innerText) || '' })`,
      returnByValue: true,
    }, 12000)
    const data = JSON.parse((r.result && r.result.value) || '{}')
    const text = String(data.text || '')
    return { ok: true, text, title: data.title || '', url: data.url || '', host: data.host || '', chars: text.length }
  } catch (e) {
    return { ok: false, text: '', title: '', url: '', host: '', chars: 0, error: String((e && e.message) || e) }
  } finally {
    if (client) client.close()
  }
}

module.exports = {
  captureFullPage,
  captureSegments,
  cancelCapture,
  listRunning,
  listTabs,
  pickTab,
  readPageTextViaCdp,
  MAX_HEIGHT,
  MAX_WIDTH,
  TOTAL_BUDGET,
  INTERNAL_URL_RE,
}
