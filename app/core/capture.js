'use strict'

// 网课抓取：CDP 连接当前页面 → 探测视频/播放页 → 下载/转码 → 转写 → 写入课程日志。
// 同时提供 abort 作用域（切换章节时真中断）与扩展注入入口 captureLessonViaExtension。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const paths = require('./paths')
const media = require('./media')
const asrWorker = require('./asr-worker')
const pageShot = require('./page-shot')

class CaptureAborted extends Error {
  constructor(message) { super(message || '抓取已取消'); this.name = 'CaptureAborted'; this.aborted = true }
}
function isAbortError(e) {
  return !!(e && (e.name === 'CaptureAborted' || e.aborted === true || e instanceof CaptureAborted))
}

const activeScopes = new Set()
let transcribing = false

function beginAbortScope() {
  const controller = new AbortController()
  const scope = {
    controller,
    signal: controller.signal,
    aborted: false,
    abort(reason) { if (!scope.aborted) { scope.aborted = true; try { controller.abort(reason || 'aborted') } catch {} } },
  }
  activeScopes.add(scope)
  return scope
}
function endAbortScope(scope) {
  if (scope) {
    activeScopes.delete(scope)
    if (!scope.aborted) { scope.aborted = true; try { scope.controller.abort('ended') } catch {} }
    return
  }
  for (const s of Array.from(activeScopes)) { activeScopes.delete(s); s.abort('ended') }
}
function abortCapture(reason) {
  let did = false
  for (const s of Array.from(activeScopes)) { activeScopes.delete(s); s.abort(reason || '页面已切换'); did = true }
  transcribing = false
  return did
}
function isTranscribing() { return transcribing }

function toolsDir() {
  const cands = [
    process.env.STUDY_BUDDY_TOOLS && path.resolve(process.env.STUDY_BUDDY_TOOLS),
    path.join(paths.getRoot(), 'tools'),
    path.resolve(paths.APP_DIR, '..', 'tools'),
    process.resourcesPath ? path.join(process.resourcesPath, 'tools') : '',
  ].filter(Boolean)
  for (const d of cands) { try { if (fs.existsSync(d)) return d } catch {} }
  return cands[0] || ''
}

function checkAbort(signal) { if (signal && signal.aborted) throw new CaptureAborted('抓取已取消') }

// 与 core/media.js readTransOptions 同口径：读设置里的加速档位 / GPU 档位，仅用于转码日志展示
function readTransOptions() {
  try {
    const s = require('./settings').getAll() || {}
    const speed = ['performance', 'balanced', 'quiet'].includes(String(s.transSpeed)) ? String(s.transSpeed) : 'balanced'
    const mode = ['auto', 'gpu', 'cpu'].includes(String(s.accelMode)) ? String(s.accelMode) : 'auto'
    return { speed, device: mode === 'gpu' ? 'dml' : mode === 'cpu' ? 'cpu' : 'auto' }
  } catch { return { speed: 'balanced', device: 'auto' } }
}

// 极简 CDP 客户端（规格 5.9.1）：WebSocket JSON-RPC + 超时拒绝
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.waiters = new Map()
    this.closed = false
    try {
      ws.onmessage = (ev) => { try { this._onMessage(ev) } catch {} }
      ws.onerror = () => {}
      ws.onclose = () => this._failAll('CDP 连接已关闭')
    } catch {}
  }
  _onMessage(ev) {
    let msg = null
    try { msg = JSON.parse(String(ev && ev.data !== undefined ? ev.data : ev)) } catch { return }
    if (!msg || msg.id === undefined || msg.id === null) return
    const w = this.waiters.get(msg.id)
    if (!w) return
    this.waiters.delete(msg.id)
    try { clearTimeout(w.timer) } catch {}
    if (msg.error) w.reject(new Error(msg.error.message || 'CDP error'))
    else w.resolve(msg.result || {})
  }
  _failAll(reason) {
    this.closed = true
    for (const [id, w] of Array.from(this.waiters.entries())) {
      this.waiters.delete(id)
      try { clearTimeout(w.timer) } catch {}
      try { w.reject(new Error(reason || 'CDP 已关闭')) } catch {}
    }
  }
  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('CDP 连接已关闭'))
      const id = ++this.seq
      const timer = setTimeout(() => {
        if (this.waiters.has(id)) { this.waiters.delete(id); reject(new Error('CDP 超时：' + method)) }
      }, timeoutMs)
      this.waiters.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        this.waiters.delete(id)
        clearTimeout(timer)
        reject(e)
      }
    })
  }
  close() {
    try { this.closed = true; this.ws.close() } catch {}
    this._failAll('CDP 连接已关闭')
  }
}

const HLS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function fetchWithTimeout(url, opts, timeoutMs, signal) {
  const headers = (opts && opts.headers) || {}
  const ctl = new AbortController()
  let timer = null
  const onAbort = () => { try { ctl.abort(new CaptureAborted('抓取已取消')) } catch {} }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  timer = setTimeout(() => { try { ctl.abort(new Error('timeout')) } catch {} }, timeoutMs)
  return fetch(url, { ...(opts || {}), headers, signal: ctl.signal }).then(
    (res) => { clearTimeout(timer); return res },
    (err) => {
      clearTimeout(timer)
      if (signal && signal.aborted) throw new CaptureAborted('抓取已取消')
      throw err
    }
  )
}

function resolveSegUrl(baseUrl, line) {
  try { return new URL(line, baseUrl).href } catch { return line }
}

function parseM3u8Lines(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
}

function runMergeHlsPython(segDir, tsOut) {
  return new Promise((resolve) => {
    const tools = toolsDir()
    const script = path.join(tools, 'merge-hls.py')
    const pys = [
      path.join(tools, 'pyenv', 'Scripts', 'python.exe'),
      path.join(tools, 'pyenv', 'python.exe'),
    ]
    const py = pys.find((p) => { try { return fs.existsSync(p) } catch { return false } })
    if (!py || !fs.existsSync(script)) return resolve({ ok: false, error: 'merge-hls-unavailable' })
    const cp = spawn(py, [script, segDir, tsOut], { windowsHide: true })
    let err = ''
    cp.stderr.on('data', (d) => { err = (err + String(d)).slice(-1200) })
    cp.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }))
    cp.on('close', (code) => {
      if (code === 0 && fs.existsSync(tsOut) && fs.statSync(tsOut).size > 0) return resolve({ ok: true })
      resolve({ ok: false, error: (err.trim().split(/\r?\n/).pop() || `merge-hls 退出码 ${code}`).slice(0, 240) })
    })
  })
}

function concatFiles(files, outFile) {
  const fd = fs.openSync(outFile, 'w')
  try {
    for (const f of files) {
      const buf = fs.readFileSync(f)
      if (buf.length) fs.writeSync(fd, buf)
    }
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
}

function remuxToMp4(tsFile, outFile, signal) {
  return new Promise((resolve) => {
    const ffmpeg = path.join(toolsDir(), 'ffmpeg.exe')
    if (!fs.existsSync(ffmpeg)) return resolve({ ok: false, error: 'ffmpeg-missing' })
    const cp = spawn(ffmpeg, ['-y', '-v', 'error', '-i', tsFile, '-c', 'copy', outFile], { windowsHide: true })
    let err = ''
    cp.stderr.on('data', (d) => { err = (err + String(d)).slice(-1200) })
    const onAbort = () => { try { cp.kill() } catch {} }
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
    cp.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }))
    cp.on('close', (code) => {
      if (signal && signal.aborted) return resolve({ ok: false, canceled: true, error: 'canceled' })
      if (code !== 0 || !fs.existsSync(outFile)) return resolve({ ok: false, error: (err.trim().split(/\r?\n/).pop() || `ffmpeg 退出码 ${code}`).slice(0, 240) })
      resolve({ ok: true })
    })
  })
}

// HLS 分段下载（规格 5.9.1）：
// 兼容旧签名 downloadHls(url, outFile, { referer, onProgress, signal })
// 与规格签名 downloadHls(url, destMp4, referer, onProgress, signal)。
// 自建 fetch 逐段下载（带 Referer/UA、进度、≥60% 容错），分段二进制拼接后调 merge-hls.py。
async function downloadHls(m3u8Url, destFile, referer, onProgress, signal) {
  let opts = {}
  if (referer && typeof referer === 'object') {
    opts = referer
    referer = opts.referer || ''
    onProgress = opts.onProgress
    signal = opts.signal
  } else if (typeof referer === 'function') {
    signal = onProgress
    onProgress = referer
    referer = ''
  }
  const ref = String(referer || opts.referer || 'https://mooc1.chaoxing.com/')
  const headers = { Referer: ref, 'User-Agent': HLS_UA }
  const progress = (pct, text) => { try { if (typeof onProgress === 'function') onProgress(pct, text) } catch {} }
  checkAbort(signal)
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hls-'))
  try {
    const masterRes = await fetchWithTimeout(String(m3u8Url), { headers }, 30000, signal)
    if (!masterRes.ok) throw new Error(`主 m3u8 请求失败：HTTP ${masterRes.status}`)
    const masterText = await masterRes.text()
    const mLines = parseM3u8Lines(masterText)
    let mediaUrl = String(m3u8Url)
    let mediaText = masterText
    const variantIdx = mLines.findIndex((l) => /^#EXT-X-STREAM-INF/i.test(l))
    if (variantIdx >= 0) {
      const variantLine = mLines.slice(variantIdx + 1).find((l) => !l.startsWith('#'))
      if (!variantLine) throw new Error('主列表缺少子列表地址')
      mediaUrl = resolveSegUrl(String(m3u8Url), variantLine)
      const mediaRes = await fetchWithTimeout(mediaUrl, { headers }, 30000, signal)
      if (!mediaRes.ok) throw new Error(`子 m3u8 请求失败：HTTP ${mediaRes.status}`)
      mediaText = await mediaRes.text()
    }
    const segLines = parseM3u8Lines(mediaText).filter((l) => !l.startsWith('#'))
    const segUrls = segLines.map((l) => resolveSegUrl(mediaUrl, l))
    if (!segUrls.length) throw new Error('m3u8 中没有分段')
    const segDir = path.join(workDir, 'seg')
    fs.mkdirSync(segDir, { recursive: true })
    const segFiles = []
    let ignored = 0
    for (let i = 0; i < segUrls.length; i++) {
      checkAbort(signal)
      const u = segUrls[i]
      const isM4s = /\.m4s(\?|$)/i.test(u)
      const segName = String(i).padStart(5, '0') + (isM4s ? '.m4s' : '.ts')
      const segPath = path.join(segDir, segName)
      try {
        const res = await fetchWithTimeout(u, { headers }, 60000, signal)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const buf = Buffer.from(await res.arrayBuffer())
        if (!buf.length) throw new Error('空分段')
        fs.writeFileSync(segPath, buf)
        segFiles.push(segPath)
      } catch (e) {
        if (isAbortError(e)) throw e
        if (signal && signal.aborted) throw new CaptureAborted('抓取已取消')
        // 直播 m3u8 持续追加：已下 ≥60% 时忽略末尾缺失分段
        if (i >= 1 && i / segUrls.length >= 0.6) {
          ignored++
        } else {
          throw new Error(`分段下载失败（第 ${i + 1}/${segUrls.length} 段）：${String((e && e.message) || e).slice(0, 160)}`)
        }
      }
      if ((i + 1) % 5 === 0 || i === segUrls.length - 1) {
        const pct = Math.round(((i + 1) / segUrls.length) * 100)
        progress(pct, `分段下载 ${i + 1}/${segUrls.length}`)
      }
    }
    if (!segFiles.length) throw new Error('全部分段下载失败')
    checkAbort(signal)
    const wantTs = !destFile || /\.ts$/i.test(String(destFile))
    let tsOut = wantTs && destFile ? String(destFile) : path.join(workDir, 'merged.ts')
    try { fs.mkdirSync(path.dirname(tsOut), { recursive: true }) } catch {}
    // 优先调 merge-hls.py；不可用或失败时退回 Node 二进制拼接（顺序与分段一致）
    let merged = await runMergeHlsPython(segDir, tsOut)
    if (!merged.ok) {
      concatFiles(segFiles, tsOut)
      merged = { ok: true, fallback: true }
    }
    checkAbort(signal)
    let finalFile = tsOut
    if (!wantTs) {
      const remux = await remuxToMp4(tsOut, String(destFile), signal)
      if (remux.ok) finalFile = String(destFile)
      else if (remux.canceled) throw new CaptureAborted('抓取已取消')
    }
    const bytes = fs.existsSync(finalFile) ? fs.statSync(finalFile).size : 0
    progress(100, '分段下载完成')
    return { ok: true, file: finalFile, tsFile: tsOut, bytes, segments: segFiles.length, ignored, dir: path.dirname(finalFile) }
  } catch (e) {
    if (isAbortError(e) || (signal && signal.aborted)) throw new CaptureAborted('抓取已取消')
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch {}
    return { ok: false, error: String((e && e.message) || e).slice(0, 240) }
  }
}

async function transcribe(file, opts = {}) {
  checkAbort(opts.signal)
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'file-not-found' }
  const say = (stage, text) => { try { if (typeof opts.onProgress === 'function') opts.onProgress(stage, String(text || '')) } catch {} }
  transcribing = true
  try {
    let r = null
    // 与 media.transcribeMedia 同构的起始阶段：扩展/抓取链路走常驻 worker 时，此前完全没有这两行日志
    say('probe', '探测时长')
    try {
      const t = readTransOptions()
      const dev = opts.device || t.device
      const spd = opts.speed || t.speed
      say('transcribe', `正在转写音频（SenseVoice · 设备 ${dev} · 档位 ${spd}）…`)
    } catch {}
    try { r = await asrWorker.transcribeViaWorker(file, opts) } catch {}
    if (!r || (!r.ok && r.fallback)) {
      // 回退单次进程（复用 media 的转写输出，不写日志）
      const tmpNotes = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-capture-asr-'))
      try {
        // 帧描述参数只在 transcribeAndSave 落盘后统一处理，避免单次回退路径重复抽帧/重复调模型
        const { chat, describeFn, frameDescFn, withFrames, vision, analyzeVision, ...asrOpts } = opts || {}
        // 回退单次进程：media.transcribeMedia 在保存时会发 stage='done'，会被扩展日志卡当成整卡终态提前结束（后续校对/改名另起新卡）——
        // 这里统一改写为 'save' 再向上转发；若上层未传 onProgress 则传一个丢弃回调，避免 done 泄漏。
        const relay = (stage, text) => { if (typeof opts.onProgress === 'function') { try { opts.onProgress(stage === 'done' ? 'save' : stage, text) } catch {} } }
        const single = await media.transcribeMedia(file, { ...asrOpts, notesDir: tmpNotes, onProgress: relay })
        if (single && single.ok) {
          r = { ok: true, segments: single.segments, chars: single.chars, segmentList: single.segmentList || [], duration: single.duration, engine: 'sensevoice-single' }
        } else r = single || { ok: false, error: 'transcribe-failed' }
      } finally { try { fs.rmSync(tmpNotes, { recursive: true, force: true }) } catch {} }
    }
    if (opts.signal && opts.signal.aborted) { say('transcribe', '已取消转写任务'); throw new CaptureAborted('抓取已取消') }
    if (r && r.ok) {
      const segs = Array.isArray(r.segmentList) ? r.segmentList : []
      return { ok: true, segments: segs.length || r.segments || 0, chars: r.chars || 0, text: r.text || segs.map((s) => s.text || '').join(''), segmentList: segs, duration: r.duration || 0, engine: r.engine || '' }
    }
    const fail = r || { ok: false, error: 'transcribe-failed' }
    say('transcribe', '转写失败：' + String((fail && (fail.error || fail.message)) || '未知原因').slice(0, 120))
    return fail
  } finally { transcribing = false }
}

async function transcribeAndSave(opts = {}) {
  const mediaPath = opts.mediaPath || opts.file
  if (!mediaPath || !fs.existsSync(mediaPath)) return { ok: false, error: '转写失败：媒体文件不存在' }
  const r = await transcribe(mediaPath, opts)
  if (!r || !r.ok) return r || { ok: false, error: 'transcribe-failed' }
  const title = opts.title || media.safeName(path.basename(mediaPath, path.extname(mediaPath)))
  const duration = Number(r.duration) || (await media.probeDurationSec(mediaPath))
  const isVideo = media.isVideoFile(mediaPath)
  const say = (stage, text) => { try { if (typeof opts.onProgress === 'function') opts.onProgress(stage, String(text || '')) } catch {} }
  say('save', '正在写入课程日志…')
  const written = media.writeMediaLog(opts.notesDir || paths.getLogsDir(), {
    title, segments: r.segmentList || [], duration, file: mediaPath, video: isVideo, source: opts.source || path.basename(mediaPath),
  })
  if (!written || !written.ok) { say('transcribe', '日志写入失败：' + String((written && written.error) || '未知原因').slice(0, 100)); return { ok: false, error: (written && written.error) || '日志写入失败' } }
  // 注意：这里不要发 stage='done'——extCaptureMapStep 把 stage 'done' 当整卡终态并调 mediaCardFinish（此时还未校对/改名，会提前结束卡片）；
  // 保存完成用 'save' 阶段文本即可，最终终态由 pipeline 的 ai-done / offline-done 发出。
  say('save', `转写稿已保存：${path.basename(written.file || '')}（${(r.segmentList || []).length} 段）`)
  const base = { ok: true, file: written.file, title, segments: (r.segmentList || []).length, chars: r.chars || 0, duration, segmentList: r.segmentList || [] }
  // 视频批量链路：显式开帧描述/理解（或传入 chat/describeFn/frameDescFn）时组合 vframe→描述器→B15 vision，并写入同一日志
  const wantFrames = isVideo && (opts.withFrames || typeof opts.frameDescFn === 'function' || typeof opts.chat === 'function' || typeof opts.describeFn === 'function' || opts.vision || opts.analyzeVision)
  if (!wantFrames) return base
  try {
    const fr = await media.describeVideo(mediaPath, { ...opts, title, segments: r.segmentList || [], logPath: written.file })
    if (fr && fr.ok) {
      return {
        ...base,
        frameEvidence: fr.frameEvidence, frameText: fr.frameEvidence,
        frameObservations: fr.observations || [], frameErrors: fr.errors || [],
        frameAttached: !!fr.frameAttached,
        ...(fr.vision ? { vision: fr.vision, visionText: fr.visionText || '', visionAttached: !!fr.visionAttached } : {}),
        ...(fr.warning ? { frameWarning: fr.warning } : {}),
      }
    }
    return { ...base, frameError: (fr && fr.error) || 'frame-desc-failed' }
  } catch (e) {
    return { ...base, frameError: String((e && e.message) || e) }
  }
}

// B01 扩展抓取入口（已核对 background.js 13:52:53）：内容页「下载」→ content.js 发消息
// sb-capture-lesson → background.js handleCaptureLesson → POST /ext/captureLesson（body:{tabId,mode,downloadOnly,srcs,pageUrl,pageTitle,title}）
// → 应用 main.js handleExtCapture → core/capture.downloadHls 或 core/urldl.downloadAudio → core/capture.transcribeAndSave。
// 应用侧没有反向推送扩展的 RPC（chrome.runtime 消息由内容页发起）；此处若被 ipc/capture 直接调用且未注入 ext.captureLesson，
// 返回结构化说明供界面走「扩展面板点击下载」路径，不伪造成功。
async function captureLessonViaExtension(opts = {}) {
  const ext = opts.ext
  if (ext && typeof ext.captureLesson === 'function') {
    return ext.captureLesson({ tabId: opts.tabId, reuse: opts.reuse !== false })
  }
  return {
    ok: false,
    error: 'capture-extension-rpc-missing',
    message: '扩展抓取由内容页发起：sb-capture-lesson → POST /ext/captureLesson → 应用 handleExtCapture（下载→转写）；应用侧无反向 RPC，请在扩展面板点击「下载」',
    endpoint: '/ext/captureLesson',
    tabId: opts.tabId || null,
  }
}

async function captureLesson(opts = {}) {
  const conn = opts.conn || {}
  const port = Number(conn.port) || 0
  if (!port) throw new Error('缺少浏览器调试端口')
  const onStage = (s, t) => { try { if (typeof opts.onStage === 'function') opts.onStage(s, t) } catch {} }
  checkAbort(opts.signal)
  onStage('connect', '正在读取当前页面…')
  const tabs = await pageShot.listTabs(port)
  const tab = pageShot.pickTab(tabs, { url: 'chaoxing' }) || tabs[0]
  if (!tab) throw new Error('没有找到可抓取的页面标签')
  const ws = await new Promise((resolve, reject) => {
    const socket = new WebSocket(tab.wsUrl)
    const t = setTimeout(() => { try { socket.close() } catch {}; reject(new Error('CDP 连接超时')) }, 8000)
    socket.addEventListener('open', () => { clearTimeout(t); resolve(socket) }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(t); reject(new Error('CDP 连接失败')) }, { once: true })
  })
  try {
    let seq = 0
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      const h = (ev) => { try { const m = JSON.parse(String(ev.data)); if (m.id === id) { socket.removeEventListener('message', h); clearTimeout(timer); m.error ? reject(new Error(m.error.message || 'CDP error')) : resolve(m.result || {}) } } catch {} }
      const timer = setTimeout(() => { socket.removeEventListener('message', h); reject(new Error('CDP 超时')) }, 15000)
      socket.addEventListener('message', h)
      socket.send(JSON.stringify({ id, method, params }))
    })
    checkAbort(opts.signal)
    const r = await send('Runtime.evaluate', {
      expression: `JSON.stringify({ title: document.title || '', url: location.href || '', text: (document.body && document.body.innerText) || '', videos: Array.from(document.querySelectorAll('video')).map(v => v.currentSrc || v.src || '').filter(Boolean) })`,
      returnByValue: true,
    })
    const info = JSON.parse((r.result && r.result.value) || '{}')
    const srcs = Array.isArray(info.videos) ? info.videos : []
    if (!srcs.length) return { ok: false, error: 'no-video', message: '当前页面没有找到可下载的视频源' }
    checkAbort(opts.signal)
    onStage('download', '发现视频源，开始下载转码…')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-capture-'))
    let dl = null
    try {
      if (/\.m3u8(\?|$)/i.test(srcs[0])) dl = await downloadHls(srcs[0], path.join(dir, 'lesson.mp4'), info.url || '', (pct, text) => onStage('download', text || `下载中 ${pct}%`), opts.signal)
      else {
        // 直链媒体：ffmpeg 拉取转音频
        const ff = path.join(toolsDir(), 'ffmpeg.exe')
        const out = path.join(dir, 'lesson.wav')
        const args = ['-y', '-v', 'error', '-i', srcs[0], '-vn', '-c:a', 'pcm_s16le', out]
        const cp = spawn(ff, args, { windowsHide: true })
        const err = await new Promise((resolve) => { let e = ''; cp.stderr.on('data', (d) => { e += String(d) }); const onAbort = () => { try { cp.kill() } catch {} }; if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true }); cp.on('close', (code) => resolve(code === 0 ? '' : (e.trim().split(/\r?\n/).pop() || `ffmpeg code=${code}`))) })
        dl = err ? { ok: false, error: err.slice(0, 200) } : { ok: true, file: out, bytes: fs.existsSync(out) ? fs.statSync(out).size : 0 }
      }
      if (!dl || !dl.ok) return { ok: false, error: (dl && dl.error) || '下载失败' }
      checkAbort(opts.signal)
      onStage('transcribe', '开始语音转写…')
      const res = await transcribeAndSave({ mediaPath: dl.file, title: info.title || '课程抓取', notesDir: opts.notesDir || paths.getLogsDir(), signal: opts.signal, onProgress: (s, t) => onStage(s, t) })
      return { ...res, url: info.url || '', title: info.title || '' }
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
  } finally {
    try { socket.close() } catch {}
  }
}

module.exports = {
  Cdp,
  captureLesson,
  captureLessonViaExtension,
  downloadHls,
  transcribe,
  isTranscribing,
  transcribeAndSave,
  beginAbortScope,
  endAbortScope,
  abortCapture,
  isAbortError,
  CaptureAborted,
}
