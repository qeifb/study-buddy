'use strict'

// 学伴答疑扩展 · MV3 后台服务
// 职责：发现本机应用端口 → /ext/hello 握手 → /ext/poll 轮询任务（时间戳跳转）→ /ext/web-ask 网页答疑
// 完整能力：截图（可见区/整页长图/分段）、静默预检、视频资源嗅探聚合、下载转写（/ext/captureLesson）。

const DEFAULT_PORT = 39516
const FALLBACK_PORTS = [39516, 39526, 39531, 39536]
const POLL_INTERVAL_MS = 2000
// 问题32：hello 周期约 8~10s，TTL 必须留足余量（≥3 倍），否则两次 hello 之间连接状态会周期性翻假
const HELLO_TTL_MS = 30000
const MAX_SHOT_PAGES = 12

const instanceId = `sb-ext-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const ackedBuffer = new Set()
const keepAlivePorts = new Set()

const state = {
  port: DEFAULT_PORT,
  activePort: 0,
  lockedPort: 0,
  connected: false,
  product: '学伴答疑',
  edition: '',
  appVersion: '',
  instanceId,
  lastHello: 0,
  lastOkAt: 0,
  failStreak: 0,
  lastHelloPageUrl: '',
  lastPollAt: 0,
  lastError: '',
  jobsHandled: 0,
  lastJob: null,
  startedAt: Date.now(),
  prechecks: {},
  autoAllowed: {},
  lastPrecheck: null,
  lastCapture: null,
  lastSniff: null,
  webAccess: true,
}

let ticking = false
let lastTickAt = 0
let precheckBusy = false

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function storageGet(keys) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(keys, (out) => resolve(out || {}))
    } catch {
      resolve({})
    }
  })
}

function storageSet(obj) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(obj, () => resolve(true))
    } catch {
      resolve(false)
    }
  })
}

async function getConfiguredPort() {
  const out = await storageGet(['sbPort'])
  const n = Number(out && out.sbPort)
  return Number.isFinite(n) && n > 0 && n < 65536 ? Math.round(n) : 0
}

async function fetchJson(port, path, options = {}, timeoutMs = 2500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: options.method || 'GET',
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      signal: ctrl.signal,
    })
    let data = null
    try { data = await res.json() } catch {}
    return { ok: res.ok, status: res.status, data }
  } catch (err) {
    const msg = String(err && err.message ? err.message : err)
    const aborted = Boolean(ctrl.signal && ctrl.signal.aborted)
    const code = aborted || /abort|timed out|timeout/i.test(msg)
      ? 'timeout'
      : (/Failed to fetch|ECONNREFUSED|fetch failed|network|ERR_CONNECTION/i.test(msg) ? 'offline' : '')
    return { ok: false, status: 0, error: msg, code }
  } finally {
    clearTimeout(timer)
  }
}

async function discoverPort() {
  const configured = await getConfiguredPort()
  const fixed = configured || Number(state.lockedPort) || 0
  const ports = []
  const add = (p) => {
    const n = Number(p)
    if (Number.isFinite(n) && n > 0 && n < 65536 && !ports.includes(n)) ports.push(n)
  }
  // 固定端口只做优先项，不再独占探测：旧实例/旧测试端口失效时仍要能回退到默认端口（修复「应用已打开但重试一直连不上」）
  if (fixed) add(fixed)
  for (const p of [state.activePort, ...FALLBACK_PORTS, DEFAULT_PORT]) add(p)
  const probes = await Promise.all(ports.map(async (p) => ({ port: p, res: await fetchJson(p, '/ext/status', {}, 1200) })))
  const alive = probes.filter((x) => x.res && x.res.ok && x.res.data && x.res.data.ok)
  if (!alive.length) {
    state.activePort = 0
    state.lockedPort = 0
    if (fixed) state.port = fixed
    return null
  }
  let chosen = null
  if (fixed) chosen = alive.find((x) => x.port === fixed) || null
  // 多实例同时在线时优先高端口（隔离测试实例优先于默认 39516），避免隔离验证误连主控实例
  if (!chosen) chosen = alive.slice().sort((a, b) => b.port - a.port)[0]
  if (!chosen) { state.activePort = 0; return null }
  state.activePort = chosen.port
  state.port = chosen.port
  state.lockedPort = chosen.port
  return chosen.res.data
}

async function getActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    if (tabs && tabs[0]) return tabs[0]
  } catch {}
  try {
    const tabs = await chrome.tabs.query({ active: true })
    return tabs && tabs[0] ? tabs[0] : null
  } catch {
    return null
  }
}

let lastConnBroadcast = null
let lastTabsBroadcastAt = 0
function broadcast() {
  const st = publicState()
  try {
    chrome.runtime.sendMessage({ type: 'sb-state', state: st }).catch(() => {})
  } catch {}
  // chrome.runtime.sendMessage 不会发给 content script：连接状态变化（或每隔 10s）用 tabs.sendMessage 同步给已注入面板
  const nowB = Date.now()
  if (lastConnBroadcast !== st.connected || nowB - lastTabsBroadcastAt > 10000) {
    lastConnBroadcast = st.connected
    lastTabsBroadcastAt = nowB
    try {
      chrome.tabs.query({}, (tabs) => {
        const list = Array.isArray(tabs) ? tabs : []
        for (const t of list) {
          if (!t || !Number.isInteger(t.id) || !/^https?:\/\//i.test(String(t.url || ''))) continue
          try { chrome.tabs.sendMessage(t.id, { type: 'sb-state', state: st }).catch(() => {}) } catch {}
        }
      })
    } catch {}
  }
}

function publicState() {
  return {
    ...state,
    prechecks: undefined,
    instanceId,
    extVersion: chrome.runtime.getManifest().version,
    connected: Boolean(state.connected && Date.now() - Math.max(Number(state.lastHello) || 0, Number(state.lastOkAt) || 0) <= HELLO_TTL_MS),
    pollIntervalMs: POLL_INTERVAL_MS,
  }
}

function pickSeekError(errors) {
  const list = (errors || []).map((e) => String((e && e.error) || '')).filter(Boolean)
  if (!list.length) return ''
  for (const k of ['bad-sec', 'no-video', 'video-not-ready']) {
    if (list.includes(k)) return k
  }
  const meaningful = list.find((x) => x !== 'no-content-script')
  return meaningful || list[0]
}

async function listFrames(tabId) {
  try {
    if (chrome.webNavigation && typeof chrome.webNavigation.getAllFrames === 'function') {
      const frames = await chrome.webNavigation.getAllFrames({ tabId })
      if (Array.isArray(frames) && frames.length) {
        return frames
          .filter((f) => f && typeof f.frameId === 'number')
          .map((f) => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url || '', errorOccurred: Boolean(f.errorOccurred) }))
      }
    }
  } catch {}
  return [{ frameId: 0, parentFrameId: -1, url: '', errorOccurred: false }]
}

async function injectContentScripts(tabId) {
  try {
    if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') return false
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] })
    return true
  } catch {
    return false
  }
}

async function seekInTabFrames(tab, sec, jobId) {
  const frames = await listFrames(tab.id)
  const errors = []
  let framesTried = 0
  for (const frame of frames) {
    if (frame.errorOccurred) continue
    framesTried++
    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: 'sb-seek', sec, jobId }, { frameId: frame.frameId })
      if (resp && resp.ok) {
        return {
          ok: true,
          result: {
            ...resp,
            frameId: frame.frameId,
            frameUrl: resp.pageUrl || frame.url || '',
            frameTitle: resp.pageTitle || '',
          },
          errors,
          framesTried,
          framesTotal: frames.length,
        }
      }
      if (resp && resp.error) errors.push({ frameId: frame.frameId, error: resp.error })
    } catch (err) {
      const msg = String(err && err.message ? err.message : err)
      errors.push({
        frameId: frame.frameId,
        error: /Receiving end does not exist|Could not establish|No tab with id/i.test(msg) ? 'no-content-script' : msg,
      })
    }
  }
  return { ok: false, result: null, errors, framesTried, framesTotal: frames.length }
}

async function reportJob(jobId, patch) {
  if (!jobId) return { ok: false, error: 'missing-job-id' }
  let port = state.activePort || (await discoverPort() ? state.activePort : 0)
  if (!port) return { ok: false, error: 'app-not-connected' }
  const r = await fetchJson(port, `/ext/job/${encodeURIComponent(String(jobId))}`, {
    method: 'POST',
    body: { id: jobId, ...(patch && typeof patch === 'object' ? patch : {}) },
  }, 3000)
  return { ok: Boolean(r && r.ok), status: r && r.status }
}

function probeInPage050() {
  const VIDEO_EXT_RE = /(^|\/)[^/?#]*\.(mp4|m4v|webm|ogv|ogg|mov|m3u8|mpd|flv|ts)([?#]|$)/i
  const STREAM_RE = /^(blob:|data:video\/)/i
  const clean = (s) => String(s || '').replace(/\u200b/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  let isTop = false
  try { isTop = window.top === window } catch { isTop = false }
  const vids = []
  const seen = new Set()
  const add = (v, extra) => {
    if (!v) return
    const raw = String(v.currentSrc || v.src || (v.querySelector && (v.querySelector('source[src]') || {}).src) || '').trim()
    if (!raw || seen.has(raw)) return
    seen.add(raw)
    let r = null
    try { r = v.getBoundingClientRect() } catch {}
    let hidden = false
    let decorative = false
    try {
      const cs = getComputedStyle(v)
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) hidden = true
      const w = r ? r.width : 0
      const h = r ? r.height : 0
      if (w < 80 || h < 60) hidden = true
      const dur = Number.isFinite(v.duration) ? v.duration : 0
      if (v.muted && v.loop && !v.controls && dur > 0 && dur < 20) decorative = true
    } catch {}
    vids.push({
      src: raw,
      kind: /m3u8/i.test(raw) ? 'hls' : (/mpd/i.test(raw) ? 'dash' : (/^blob:/i.test(raw) ? 'blob' : 'video')),
      duration: Number.isFinite(v.duration) ? Number(v.duration) : 0,
      width: r ? Math.round(r.width) : 0,
      height: r ? Math.round(r.height) : 0,
      readyState: Number(v.readyState) || 0,
      paused: Boolean(v.paused),
      currentTime: Number(v.currentTime) || 0,
      muted: Boolean(v.muted),
      loop: Boolean(v.loop),
      controls: Boolean(v.controls),
      hidden,
      decorative,
      semantic: false,
      title: clean(v.getAttribute('title') || v.getAttribute('aria-label') || ''),
      ...(extra || {}),
    })
  }
  try { for (const v of document.querySelectorAll('video')) add(v) } catch {}
  const headings = []
  try { for (const h of document.querySelectorAll('h1,h2,h3,.chapter-title,.course-title,[class*="chapter"],[class*="courseName"]')) { const t = clean(h.textContent || '').slice(0, 120); if (t) headings.push(t) } } catch {}
  const courseCandidates = {}
  try {
    const og = document.querySelector('meta[property="og:title"]')
    if (og && og.content) courseCandidates.ogTitle = clean(og.content).slice(0, 120)
    const m = /course_?id=(\d+)/i.exec(location.href)
    if (m) courseCandidates.courseId = m[1]
  } catch {}
  const topTitle = clean(document.title || '')
  let font = null
  let decodedTitle = topTitle
  let decodedChapter = isTop ? (headings.find((x) => /第.+章|节|课时/.test(x)) || headings[0] || '') : ''
  try {
    const fd = window.__sbFontDecrypt
    if (fd && typeof fd.diag === 'function') font = fd.diag()
    if (fd && typeof fd.decodeText === 'function') {
      const dt = fd.decodeText(topTitle)
      if (dt && dt.detected && dt.hit > 0 && dt.decoded) decodedTitle = clean(dt.decoded)
      if (decodedChapter) {
        const dc = fd.decodeText(decodedChapter)
        if (dc && dc.detected && dc.hit > 0 && dc.decoded) decodedChapter = clean(dc.decoded)
      }
    }
  } catch {}
  return {
    isTop,
    url: location.href,
    title: decodedTitle || topTitle,
    rawTitle: topTitle,
    chapterTitle: decodedChapter,
    courseTitle: isTop ? (courseCandidates.ogTitle || '') : '',
    courseCandidates,
    font,
    bodyLen: clean((document.body && document.body.innerText) || '').length,
    videos: vids,
    tracks: [],
  }
}

async function probeTabAllFrames(tabId) {
  const withTimeout = (p, ms, tag) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('probe-timeout:' + tag)), ms))])
  let results = []
  try {
    results = await withTimeout(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: probeInPage050 }), 8000, 'allFrames')
  } catch {
    try {
      results = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: probeInPage050 }), 8000, 'mainFrame')
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) }
    }
  }
  const frames = (results || []).map((r) => r && r.result).filter(Boolean)
  const VIDEO_EXT_RE = /(^|\/)[^/?#]*\.(mp4|m4v|webm|ogv|ogg|mov|m3u8|mpd|flv|ts)([?#]|$)/i
  const STREAM_RE = /^(blob:|data:video\/)/i
  const isMediaSrc = (s) => VIDEO_EXT_RE.test(String(s || ''))
  const isStream = (s) => STREAM_RE.test(String(s || ''))
  const pickable = (v) => v && isMediaSrc(v.src) && !v.hidden && !v.decorative && !v.semantic
  const streamable = (v) => v && isStream(v.src) && !v.hidden && !v.decorative && !v.semantic
  const allVideos = frames.flatMap((f) => f.videos || [])
  const video = allVideos.find(pickable) || null
  const streamVideo = allVideos.find(streamable) || null
  const withVideo = frames.find((f) => (f.videos || []).some(pickable))
  const top = frames.find((f) => f.isTop) || frames[0] || {}
  const fontInfo = frames.map((f) => f.font).find((f) => f && f.fontDetected) || frames.map((f) => f.font).find(Boolean) || null
  return {
    frames: frames.length,
    video,
    streamVideo,
    font: fontInfo,
    videoFrameUrl: withVideo ? withVideo.url : '',
    videoResources: frames.flatMap((f) => (f.videos || []).map((v) => ({
      ...v,
      pageUrl: f.url || '',
      pageHost: (() => { try { return new URL(f.url || '').hostname } catch { return '' } })(),
    }))),
    tracks: frames.flatMap((f) => f.tracks || []),
    chapterTitle: top.chapterTitle || '',
    courseTitle: top.courseTitle || '',
    courseCandidates: top.courseCandidates || {},
    title: top.title || '',
    url: top.url || '',
    bodyLen: top.bodyLen || 0,
    allVideos,
    frameTitles: frames.map((f) => ({ top: Boolean(f.isTop), title: f.title || '', chapter: f.chapterTitle || '' })),
  }
}

function courseTitleScanInPage() {
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()
  const found = []
  try {
    for (const el of document.querySelectorAll('h1,h2,.course-title,[class*="courseName"],[class*="course-name"],[class*="title"]')) {
      const t = clean(el.textContent || '').slice(0, 60)
      if (t && t.length >= 2) found.push({ text: t, tag: el.tagName })
    }
  } catch {}
  return { title: clean(document.title || ''), url: location.href, found: found.slice(0, 20) }
}

async function listCourseTabs() {
  let tabs = []
  try { tabs = await chrome.tabs.query({}) } catch {}
  return (tabs || [])
    .filter((t) => t && t.id && /^https?:\/\//i.test(t.url || ''))
    .map((t) => ({ id: t.id, url: t.url, title: t.title || '', active: Boolean(t.active), windowId: t.windowId }))
    .slice(0, 40)
}

async function handleJob(job) {
  if (!job || !job.type) return
  const type = String(job.type)
  const jobId = job.id ? String(job.id) : ''
  const args = job.args && typeof job.args === 'object' ? job.args : {}
  const tabId = Number.isInteger(job.tabId) ? job.tabId : (Number.isInteger(args.tabId) ? args.tabId : null)

  if (type === 'seek' || type === 'seekTo') {
    const sec = Number(type === 'seekTo' ? args.sec : (job.sec !== undefined ? job.sec : args.sec))
    if (!Number.isFinite(sec) || sec < 0) { ackedBuffer.add(jobId); return }
    let tabs = []
    try { tabs = await chrome.tabs.query({}) } catch {}
    const allHttp = (tabs || [])
      .filter((t) => t && t.id && typeof t.url === 'string' && /^https?:\/\//i.test(t.url))
      .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))
    const preferred = allHttp.filter((t) => /chaoxing\.com|xuexitong\.com|mooc1|mooc2|^https?:\/\/(127\.0\.0\.1|localhost)/i.test(t.url))
    const candidates = (preferred.length ? preferred : allHttp).slice(0, 10)
    const errors = []
    let result = null
    let framesTried = 0
    let framesTotal = 0
    for (const tab of candidates) {
      const attempt = await seekInTabFrames(tab, sec, jobId)
      framesTried += attempt.framesTried
      framesTotal += attempt.framesTotal
      errors.push(...attempt.errors)
      if (attempt.ok) { result = attempt.result; break }
      const injected = await injectContentScripts(tab.id)
      if (injected) {
        await sleep(150)
        const retry = await seekInTabFrames(tab, sec, jobId)
        framesTried += retry.framesTried
        framesTotal += retry.framesTotal
        errors.push(...retry.errors)
        if (retry.ok) { result = retry.result; break }
      }
    }
    const ok = Boolean(result && result.ok)
    const bestError = ok ? '' : (candidates.length === 0 ? 'no-tab' : (pickSeekError(errors) || 'no-frame-response'))
    state.jobsHandled = Number(state.jobsHandled || 0) + 1
    state.lastJob = {
      id: jobId,
      sec: Math.floor(sec),
      ok,
      currentTime: result && typeof result.currentTime === 'number' ? result.currentTime : null,
      duration: result && typeof result.duration === 'number' ? result.duration : null,
      error: bestError,
      frameId: result ? result.frameId : null,
      frameUrl: result ? result.frameUrl : '',
      frameTitle: result ? result.frameTitle || '' : '',
      framesTotal,
      framesTried,
      at: Date.now(),
    }
    if (ok) ackedBuffer.add(jobId)
    if (type === 'seekTo' && jobId) {
      if (ok) await reportJob(jobId, { status: 'done', result: { ok: true, currentTime: result.currentTime, duration: result.duration, tabId: result.frameId } })
      else await reportJob(jobId, { status: 'failed', error: bestError })
    }
    broadcast()
    return
  }

  if (type === 'probe' || type === 'findVideo') {
    const target = tabId !== null ? tabId : (await getActiveTab() || {}).id
    if (!Number.isInteger(target)) { if (jobId) await reportJob(jobId, { status: 'failed', error: 'no-tab' }); return }
    if (jobId) await reportJob(jobId, { status: 'running', note: type === 'findVideo' ? '正在定位视频' : '正在读取页面结构' })
    const info = await probeTabAllFrames(target)
    if (jobId) {
      if (info && info.ok === false) await reportJob(jobId, { status: 'failed', error: info.error || 'probe-failed' })
      else await reportJob(jobId, { status: 'done', result: info })
    }
    state.lastProbe = { tabId: target, at: Date.now(), frames: info && info.frames, video: Boolean(info && info.video) }
    broadcast()
    return
  }

  if (type === 'listTabs') {
    const tabs = await listCourseTabs()
    if (jobId) await reportJob(jobId, { status: 'done', result: { tabs } })
    return
  }

  if (type === 'courseTitleAnyTab') {
    let tabs = []
    try { tabs = await chrome.tabs.query({ url: ['*://*.chaoxing.com/*', '*://*.xuexitong.com/*'] }) } catch {}
    const out = []
    for (const t of (tabs || []).slice(0, 12)) {
      if (!t || !t.id) continue
      try {
        const res = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: courseTitleScanInPage })
        const r = res && res[0] && res[0].result
        out.push({ tabId: t.id, url: t.url || '', title: (r && r.title) || t.title || '', found: (r && r.found) || [] })
      } catch (e) {
        out.push({ tabId: t.id, url: t.url || '', title: t.title || '', error: String(e && e.message ? e.message : e), found: [] })
      }
    }
    if (jobId) await reportJob(jobId, { status: 'done', result: { tabs: out } })
    return
  }

  if (type === 'courseName') {
    const target = tabId !== null ? tabId : (await getActiveTab() || {}).id
    if (!Number.isInteger(target)) { if (jobId) await reportJob(jobId, { status: 'failed', error: 'no-tab' }); return }
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId: target }, func: courseTitleScanInPage })
      const r = res && res[0] && res[0].result
      if (jobId) await reportJob(jobId, { status: 'done', result: { courseTitle: r && r.title || '', found: (r && r.found) || [], url: r && r.url || '' } })
    } catch (e) {
      if (jobId) await reportJob(jobId, { status: 'failed', error: String(e && e.message ? e.message : e) })
    }
    return
  }

  // 规格 5.10.2 深度探测/页面状态组：按 job.type 分派到对应页面函数
  if (['probeInPage', 'deepProbePauseInPage', 'armPauseHookInPage', 'readPauseHookInPage', 'focusStateInPage', 'testPlayInPage', 'clickVideoTabInPage', 'readPlayStateInPage', 'probePauseMechanismInPage', 'dumpChapterDomInPage', 'courseTitleInPage', 'courseNameInPage', 'findVideoTab'].includes(type)) {
    try {
      const target = tabId !== null ? tabId : ((await findVideoTab()) || {}).id
      if (!Number.isInteger(target)) { if (jobId) await reportJob(jobId, { status: 'failed', error: 'no-tab' }); return }
      let result = null
      if (type === 'probeInPage') result = await probeInPage(target)
      else if (type === 'findVideoTab') result = await findVideoTab()
      else {
        const fnMap = {
          deepProbePauseInPage,
          armPauseHookInPage,
          readPauseHookInPage,
          focusStateInPage,
          testPlayInPage,
          clickVideoTabInPage,
          readPlayStateInPage,
          probePauseMechanismInPage,
          dumpChapterDomInPage,
          courseTitleInPage,
          courseNameInPage,
        }
        const res = await chrome.scripting.executeScript({ target: { tabId: target, allFrames: true }, func: fnMap[type], args: [args && typeof args === 'object' ? args : {}] })
        const list = (res || []).map((x) => ({ frameId: x.frameId, result: x.result }))
        result = { ok: true, frames: list, value: list.length ? list[0].result : null }
      }
      if (jobId) await reportJob(jobId, { status: 'done', result })
    } catch (e) {
      if (jobId) await reportJob(jobId, { status: 'failed', error: String(e && e.message ? e.message : e) })
    }
    return
  }

  if (jobId) await reportJob(jobId, { status: 'failed', error: 'unsupported-job-type:' + type })
}

/* ---------- 截图能力：html2canvas 静默整页 / 可见区 / 滚动拼接 / 分段 ---------- */

const HTML2CANVAS_FILE = 'lib/html2canvas.min.js'
const SHOT_TOAST_ID = 'sb-shot-toast'
const STITCH_OVERLAP_RATIO = 0.15
const STITCH_MAX_SHOTS = 40
const SHOT_TOAST_TEXT = '正在整页截图，页面会自动滚动，请不要操作'

function captureVisible(winId) {
  return new Promise((resolve) => {
    try {
      const cb = (dataUrl) => {
        const err = chrome.runtime.lastError
        if (err) return resolve({ ok: false, error: err.message || 'captureVisibleTab failed' })
        resolve({ ok: Boolean(dataUrl), dataUrl: dataUrl || '' })
      }
      if (Number.isInteger(winId)) chrome.tabs.captureVisibleTab(winId, { format: 'png' }, cb)
      else chrome.tabs.captureVisibleTab({ format: 'png' }, cb)
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
    }
  })
}

async function captureVisibleOnce(winId, timeoutMs = 8000) {
  return Promise.race([
    captureVisible(winId),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'capture-visible-timeout' }), timeoutMs)),
  ])
}

/** captureVisibleTab 每秒约 2 次配额上限：遇到配额/超时错误时退避重试 */
async function captureVisibleRetry(winId, timeoutMs = 10000, retries = 4) {
  let lastErr = ''
  for (let attempt = 0; attempt <= retries; attempt++) {
    const shot = await captureVisibleOnce(winId, timeoutMs)
    if (shot && shot.ok && shot.dataUrl) return shot.dataUrl
    lastErr = (shot && shot.error) || 'captureVisibleTab failed'
    if (attempt < retries) {
      const wait = /quota|MAX_CAPTURE|too many/i.test(lastErr)
        ? Math.min(2200, 700 * (attempt + 1))
        : 400 * (attempt + 1)
      await sleep(wait)
    }
  }
  throw new Error(lastErr || 'captureVisibleTab failed')
}

async function getTabWindowId(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId)
    return tab && Number.isInteger(tab.windowId) ? tab.windowId : null
  } catch {
    return null
  }
}

async function getMetrics(tabId) {
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        scrollY: window.scrollY || 0,
        innerHeight: window.innerHeight || 0,
        innerWidth: window.innerWidth || 0,
        scrollHeight: Math.max(
          document.documentElement ? document.documentElement.scrollHeight : 0,
          document.body ? document.body.scrollHeight : 0
        ),
        scrollWidth: Math.max(
          document.documentElement ? document.documentElement.scrollWidth : 0,
          document.body ? document.body.scrollWidth : 0,
          window.innerWidth || 0
        ),
        dpr: window.devicePixelRatio || 1,
        url: location.href,
        title: document.title || '',
      }),
    })
    return res && res[0] && res[0].result ? res[0].result : null
  } catch {
    return null
  }
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/* ---------- html2canvas 页面内渲染（首发，静默、不滚动、不受配额/活动页限制） ---------- */

async function ensureHtml2canvas(tabId) {
  try {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => typeof window.html2canvas,
    })
    if (probe && probe[0] && probe[0].result === 'function') return true
  } catch {}
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: [HTML2CANVAS_FILE],
    })
  } catch (e) {
    throw new Error('注入 html2canvas 失败：' + String((e && e.message) || e))
  }
  const again = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => typeof window.html2canvas,
  })
  if (!(again && again[0] && again[0].result === 'function')) {
    throw new Error('注入后页面主世界仍无 html2canvas（web_accessible_resources 可能未声明）')
  }
  return true
}

async function captureByHtml2Canvas(tabId, opts = {}) {
  await ensureHtml2canvas(tabId)
  const maxEdge = Number(opts.maxEdge) > 0 ? Number(opts.maxEdge) : 8000
  const scale = Number(opts.scale) > 0 ? Number(opts.scale) : 1
  const rs = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: (cfg) => {
      return (async () => {
        try {
          const el = document.body || document.documentElement
          const w = Math.max(el.scrollWidth || 0, document.documentElement.scrollWidth || 0, window.innerWidth || 0)
          const h = Math.max(el.scrollHeight || 0, document.documentElement.scrollHeight || 0, window.innerHeight || 0)
          // 长图空白修复：渲染期间临时隐藏 fixed/sticky（含 100vh 遮罩/固定悬浮层），避免被 html2canvas 拉成整页高度或重复铺白；
          // 同时强制 scrollX/scrollY=0（html2canvas 默认按当前滚动偏移内容，会导致长图顶部出现与滚动距离等高的空白）
          const savedFixed = []
          try {
            for (const node of document.querySelectorAll('body *')) {
              if (node.hasAttribute && node.hasAttribute('data-sb-shot-toast')) continue
              const cs = getComputedStyle(node)
              if (cs.position === 'fixed' || cs.position === 'sticky') {
                savedFixed.push({ el: node, vis: node.style.visibility })
                node.style.visibility = 'hidden'
              }
            }
          } catch {}
          const prevSx = Number(window.scrollX) || 0
          const prevSy = Number(window.scrollY) || 0
          try { window.scrollTo(0, 0) } catch {}
          let cv = null
          try {
            cv = await window.html2canvas(el, {
              backgroundColor: '#ffffff',
              scale: cfg.scale,
              logging: false,
              useCORS: true,
              allowTaint: true,
              scrollX: 0,
              scrollY: 0,
              windowWidth: w,
              windowHeight: h,
            })
          } finally {
            try { window.scrollTo(prevSx, prevSy) } catch {}
            for (const f of savedFixed) { try { f.el.style.visibility = f.vis || '' } catch {} }
          }
          if (!cv) throw new Error('html2canvas 未返回画布')
          let out = cv
          const longEdge = Math.max(cv.width, cv.height)
          if (longEdge > cfg.maxEdge) {
            const k = cfg.maxEdge / longEdge
            const c2 = document.createElement('canvas')
            c2.width = Math.max(1, Math.round(cv.width * k))
            c2.height = Math.max(1, Math.round(cv.height * k))
            const ctx = c2.getContext('2d')
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, c2.width, c2.height)
            ctx.drawImage(cv, 0, 0, c2.width, c2.height)
            out = c2
          }
          return { ok: true, dataUrl: out.toDataURL('image/jpeg', 0.9), w: out.width, h: out.height, srcW: cv.width, srcH: cv.height }
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) }
        }
      })()
    },
    args: [{ scale, maxEdge }],
  })
  const r = rs && rs[0] && rs[0].result
  if (!r || !r.ok || !r.dataUrl) throw new Error('html2canvas 渲染失败：' + ((r && r.error) || '未返回图片'))
  return r
}

/* ---------- 滚动拼接期间：页内提示条 / fixed·sticky·lazy·滚动条处理 / settle ---------- */

async function showShotToast(tabId, text) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (cfg) => {
        try {
          let el = document.getElementById(cfg.id)
          if (!el) {
            el = document.createElement('div')
            el.id = cfg.id
            el.setAttribute('data-sb-shot-toast', '1')
            document.documentElement.appendChild(el)
          }
          el.style.cssText = [
            'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:2147483647',
            'padding:18px 24px', 'box-sizing:border-box',
            'background:rgba(24,26,32,.96)', 'color:#fff',
            'font:600 17px/1.5 -apple-system,Microsoft YaHei,sans-serif',
            'text-align:center', 'letter-spacing:0.5px',
            'box-shadow:0 6px 24px rgba(0,0,0,.45)',
            'border-bottom:2px solid #4560e8',
            'pointer-events:none', 'user-select:none',
          ].join(';')
          el.textContent = cfg.text
          return true
        } catch { return false }
      },
      args: [{ id: SHOT_TOAST_ID, text: String(text || SHOT_TOAST_TEXT) }],
    })
  } catch {}
}

async function setShotToastVisible(tabId, on) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (cfg) => {
        const el = document.getElementById(cfg.id)
        if (!el) return
        el.style.visibility = cfg.on ? 'visible' : 'hidden'
      },
      args: [{ id: SHOT_TOAST_ID, on: Boolean(on) }],
    })
  } catch {}
}

async function hideShotToast(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (id) => {
        const el = document.getElementById(id)
        if (el && el.parentNode) el.parentNode.removeChild(el)
      },
      args: [SHOT_TOAST_ID],
    })
  } catch {}
}

async function enterShotMode(tabId) {
  try {
    const rs = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const saved = { fixed: [], lazy: [], htmlOverflow: '', htmlScrollBehavior: '' }
        try {
          const all = document.querySelectorAll('body *')
          for (const el of all) {
            // 提示条自身是 fixed，不能隐藏（截图前会单独 setShotToastVisible(false)）
            if (el.hasAttribute && el.hasAttribute('data-sb-shot-toast')) continue
            const cs = getComputedStyle(el)
            // 长图空白修复：fixed/sticky 只隐藏不改 static（改 static 会让 fixed 全屏遮罩/悬浮层进入文档流，把页面撑高约一屏且内容下移，导致长图顶部大片空白、底部截断）
            if (cs.position === 'fixed' || cs.position === 'sticky') {
              saved.fixed.push({ el, vis: el.style.visibility })
              el.style.visibility = 'hidden'
            }
          }
          for (const im of document.querySelectorAll('img[loading], iframe[loading]')) {
            saved.lazy.push({ el: im, loading: im.getAttribute('loading') })
            im.setAttribute('loading', 'eager')
          }
          saved.htmlOverflow = document.documentElement.style.overflow
          document.documentElement.style.overflow = 'hidden'
          // 避免页面 smooth 滚动导致 scrollTo 后未到位、拼接位置错位
          saved.htmlScrollBehavior = document.documentElement.style.scrollBehavior
          document.documentElement.style.scrollBehavior = 'auto'
        } catch {}
        window.__sbShotSaved = saved
        return { fixed: saved.fixed.length, lazy: saved.lazy.length }
      },
    })
    return (rs && rs[0] && rs[0].result) || { fixed: 0, lazy: 0 }
  } catch {
    return { fixed: 0, lazy: 0 }
  }
}

async function exitShotMode(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const s = window.__sbShotSaved
        if (!s) return 0
        try {
          for (const f of s.fixed || []) { try { f.el.style.visibility = f.vis || '' } catch {} }
          for (const l of s.lazy || []) {
            try {
              if (l.loading == null) l.el.removeAttribute('loading')
              else l.el.setAttribute('loading', l.loading)
            } catch {}
          }
          document.documentElement.style.overflow = s.htmlOverflow || ''
          document.documentElement.style.scrollBehavior = s.htmlScrollBehavior || ''
          window.__sbShotSaved = null
        } catch {}
        return (s.fixed || []).length
      },
    })
  } catch {}
}

/** 滚到指定位置并等页面稳定（rAF×2 + 短轮询实际 scrollY），返回实际落点 */
async function scrollToAndSettle(tabId, y) {
  let actual = y
  try {
    const rs = await chrome.scripting.executeScript({
      target: { tabId },
      func: (yy) => new Promise((resolve) => {
        window.scrollTo(0, yy)
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY || 0)))
      }),
      args: [y],
    })
    const v = rs && rs[0] && rs[0].result
    if (Number.isFinite(v)) actual = Number(v)
  } catch {}
  await sleep(90)
  try {
    const cur = await chrome.scripting.executeScript({ target: { tabId }, func: () => window.scrollY || 0 })
    const v = cur && cur[0] && cur[0].result
    if (Number.isFinite(v)) actual = Number(v)
  } catch {}
  return actual
}

/** 预滚动唤醒懒加载图片（只有确实存在未加载图片时才滚） */
async function wakeLazyByScrolling(tabId, m) {
  let pending = 0
  try {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const imgs = [...document.querySelectorAll('img')]
        return { pending: imgs.filter((i) => !i.complete || i.naturalWidth === 0).length }
      },
    })
    pending = (probe && probe[0] && probe[0].result && probe[0].result.pending) || 0
  } catch {}
  if (!pending) return
  const stepH = Math.max(200, Math.floor((Number(m.vh) || 600) * 1.2))
  try {
    for (let y = 0; y < (Number(m.h) || 0); y += stepH) {
      await chrome.scripting.executeScript({ target: { tabId }, func: (yy) => window.scrollTo(0, yy), args: [y] })
      await sleep(40)
    }
    await chrome.scripting.executeScript({ target: { tabId }, func: () => window.scrollTo(0, 0) })
  } catch {}
  await sleep(250)
}

/** captureVisibleTab 只对活动且窗口在前台的标签页回调：先激活+聚焦，结束还原 */
async function activateForCapture(tabId, winId) {
  const saved = { tabId: null, windowId: null }
  try {
    const t = await chrome.tabs.get(tabId)
    saved.windowId = t && Number.isInteger(t.windowId) ? t.windowId : (Number.isInteger(winId) ? winId : null)
    if (t && t.active) {
      if (saved.windowId != null) { try { await chrome.windows.update(saved.windowId, { focused: true }) } catch {} }
      saved.tabId = null
    } else {
      let act = []
      try { act = await chrome.tabs.query({ active: true, windowId: saved.windowId }) } catch {}
      saved.tabId = act && act[0] ? act[0].id : null
      await chrome.tabs.update(tabId, { active: true })
      if (saved.windowId != null) { try { await chrome.windows.update(saved.windowId, { focused: true }) } catch {} }
    }
    await sleep(600)
  } catch {}
  return saved
}

async function restoreActivation(saved) {
  if (!saved) return
  try {
    if (saved.tabId != null) await chrome.tabs.update(saved.tabId, { active: true })
  } catch {}
}

async function stitchShots(shots, metrics) {
  try {
    if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return null
    const bitmaps = []
    for (const s of shots) {
      const res = await fetch(s.dataUrl)
      const blob = await res.blob()
      bitmaps.push(await createImageBitmap(blob))
    }
    const bmW = bitmaps[0].width
    const scale = bmW / Math.max(1, Number(metrics.innerWidth) || bmW)
    const fullH = Math.min(Math.round((Number(metrics.scrollHeight) || 0) * scale), 16000)
    const canvas = new OffscreenCanvas(bmW, Math.max(1, fullH))
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    for (let i = 0; i < bitmaps.length; i++) {
      const dy = Math.round((Number(shots[i].y) || 0) * scale)
      ctx.drawImage(bitmaps[i], 0, dy)
      try { bitmaps[i].close() } catch {}
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' })
    const buf = await blob.arrayBuffer()
    return { dataUrl: 'data:image/png;base64,' + arrayBufferToBase64(buf), width: bmW, height: fullH }
  } catch {
    return null
  }
}

async function captureStitched(tabId, winId) {
  const metrics = await getMetrics(tabId)
  if (!metrics) throw new Error('无法读取页面尺寸')
  const m = {
    w: Number(metrics.scrollWidth) || Number(metrics.innerWidth) || 0,
    h: Math.max(Number(metrics.scrollHeight) || 0, Number(metrics.innerHeight) || 0),
    vw: Number(metrics.innerWidth) || 0,
    vh: Number(metrics.innerHeight) || 0,
    sy: Number(metrics.scrollY) || 0,
  }
  if (!m.vw || !m.vh || !m.h) throw new Error('无法读取页面尺寸')
  let overlap = Math.max(40, Math.round(m.vh * STITCH_OVERLAP_RATIO))
  let stride = Math.max(1, m.vh - overlap)
  let steps = Math.min(STITCH_MAX_SHOTS, Math.max(1, Math.ceil((m.h - overlap) / stride)))
  const shots = []
  let entered = false
  let savedActivation = null
  try {
    savedActivation = await activateForCapture(tabId, winId)
    try { await wakeLazyByScrolling(tabId, m) } catch {}
    try { await enterShotMode(tabId); entered = true } catch {}
    try { await showShotToast(tabId, SHOT_TOAST_TEXT) } catch {}
    // 进入截图模式后（fixed/sticky 已隐藏、懒加载图片已唤醒）重新量页面尺寸：用最新 scrollHeight 建画布/算步数，避免旧高度导致底部截断或顶部空白
    try {
      const mm = await getMetrics(tabId)
      if (mm) {
        const vw2 = Number(mm.innerWidth) || m.vw
        const vh2 = Number(mm.innerHeight) || m.vh
        const h2 = Math.max(Number(mm.scrollHeight) || 0, vh2)
        const w2 = Math.max(Number(mm.scrollWidth) || 0, vw2)
        m.vw = vw2
        m.vh = vh2
        m.h = h2
        m.w = w2
      }
    } catch {}
    overlap = Math.max(40, Math.round(m.vh * STITCH_OVERLAP_RATIO))
    stride = Math.max(1, m.vh - overlap)
    steps = Math.min(STITCH_MAX_SHOTS, Math.max(1, Math.ceil((m.h - overlap) / stride)))
    let lastCapAt = 0
    for (let i = 0; i < steps; i++) {
      const y = i === 0 ? 0 : Math.min(i * stride, Math.max(0, m.h - m.vh))
      let actualY = await scrollToAndSettle(tabId, y)
      // 平滑滚动/页面滚动钩子可能让首帧未到位：偏差过大再等一次
      if (Math.abs(actualY - y) > 8) actualY = await scrollToAndSettle(tabId, y)
      // captureVisibleTab 约每秒 2 次上限：主动留出间隔，遇到配额错误再由重试退避
      const gap = 560 - (Date.now() - lastCapAt)
      if (gap > 0) await sleep(gap)
      // 截图前隐藏提示条，并留出一帧重绘时间，避免把提示条截进长图
      try { await setShotToastVisible(tabId, false) } catch {}
      await sleep(90)
      const dataUrl = await captureVisibleRetry(winId, 10000, 4)
      lastCapAt = Date.now()
      try { await setShotToastVisible(tabId, true) } catch {}
      shots.push({ y: actualY, dataUrl })
      if (actualY + m.vh >= m.h - 1) break
    }
  } finally {
    try { await hideShotToast(tabId) } catch {}
    if (entered) { try { await exitShotMode(tabId) } catch {} }
    try {
      await chrome.scripting.executeScript({ target: { tabId }, func: (yy) => window.scrollTo(0, yy), args: [m.sy || 0] })
    } catch {}
    try { await restoreActivation(savedActivation) } catch {}
  }
  if (!shots.length) throw new Error('capture-empty')
  const segments = shots.map((s) => s.dataUrl)
  const stitched = shots.length > 1 ? await stitchShots(shots, { ...metrics, innerWidth: m.vw, innerHeight: m.vh, scrollWidth: m.w, scrollHeight: m.h }) : null
  if (stitched) {
    return {
      dataUrl: stitched.dataUrl,
      segments,
      pages: shots.length,
      width: stitched.width,
      height: stitched.height,
      stitchOk: true,
    }
  }
  return {
    dataUrl: shots[0].dataUrl,
    segments,
    pages: shots.length,
    width: Math.round(m.vw * (Number(metrics.dpr) || 1)),
    height: Math.round(m.h * (Number(metrics.dpr) || 1)),
    stitchOk: false,
  }
}

async function captureFullPage(tabId, opts = {}) {
  /* 只有显式 allowScroll:true 才允许滚动页面；默认一律 noScroll */
  const allowScroll = opts.allowScroll === true
  const noScroll = !allowScroll || Boolean(opts.noScroll)
  const skipLib = Boolean(opts.skipLib)
  const metrics = await getMetrics(tabId)
  if (!metrics) return { ok: false, error: 'metrics-failed' }
  const winId = Number.isInteger(opts.windowId) ? opts.windowId : await getTabWindowId(tabId)
  const visibleResult = async (mode, warning) => {
    const shot = await captureVisibleOnce(winId, 8000)
    if (!shot.ok || !shot.dataUrl) return { ok: false, error: shot.error || 'capture-visible-failed' }
    return {
      ok: true,
      mode,
      dataUrl: shot.dataUrl,
      segments: [shot.dataUrl],
      pages: 1,
      width: Math.round((Number(metrics.innerWidth) || 0) * (Number(metrics.dpr) || 1)),
      height: Math.round(Math.min(Number(metrics.scrollHeight) || 0, Number(metrics.innerHeight) || 0) * (Number(metrics.dpr) || 1)),
      scrollHeight: Number(metrics.scrollHeight) || 0,
      warning: warning || '',
    }
  }

  /* ① 首发 html2canvas 页面内渲染：一次成型、无拼缝、不改 fixed、不滚动 */
  let libErr = ''
  if (!skipLib) {
    try {
      const r = await captureByHtml2Canvas(tabId, opts)
      if (r && r.dataUrl) {
        return {
          ok: true,
          mode: 'html2canvas',
          dataUrl: r.dataUrl,
          segments: [r.dataUrl],
          pages: 1,
          width: r.w,
          height: r.h,
          naturalWidth: r.srcW,
          naturalHeight: r.srcH,
          scrollHeight: Number(metrics.scrollHeight) || 0,
          warning: '',
        }
      }
    } catch (e) {
      libErr = String((e && e.message) || e)
    }
  }

  /* ② noScroll：不滚动页面，html2canvas 失败则退回可见区并带 warning */
  if (noScroll) {
    try {
      return await visibleResult(
        'visible-noscroll',
        libErr ? ('html2canvas 不可用（' + libErr.slice(0, 120) + '），已用可见区截图（未滚动页面）') : '',
      )
    } catch (e0) {
      return { ok: false, error: '可见区截图失败：' + String((e0 && e0.message) || e0) }
    }
  }

  /* ③ allowScroll：html2canvas 失败时才滚动拼接 */
  try {
    const st = await captureStitched(tabId, winId)
    if (st && st.dataUrl) {
      return {
        ok: true,
        mode: st.stitchOk === false ? 'segments' : 'stitched',
        dataUrl: st.dataUrl,
        segments: st.segments,
        pages: st.pages,
        width: st.width,
        height: st.height,
        scrollHeight: Number(metrics.scrollHeight) || 0,
        warning: libErr ? ('html2canvas 不可用（' + libErr.slice(0, 120) + '），已降级为滚动拼接') : '',
      }
    }
  } catch (e) {
    const stitchErr = String((e && e.message) || e)
    try {
      return await visibleResult(
        'visible-fallback',
        '整页拼接失败（' + stitchErr + '），已降级为可见区截图（仅含当前视口内容）',
      )
    } catch (e2) {
      return { ok: false, error: '整页拼接失败：' + stitchErr + '；可见区截图也失败：' + String((e2 && e2.message) || e2) }
    }
  }
  return { ok: false, error: 'capture-empty' }
}

/* ---------- 页面信息 / 嗅探聚合 / 静默预检 ---------- */

function pageInfoFromScript() {
  const vids = Array.from(document.querySelectorAll('video'))
  let video = null
  if (vids.length) {
    let best = vids[0]
    let bestScore = -1
    for (const v of vids) {
      const r = v.getBoundingClientRect()
      const area = Math.max(0, r.width) * Math.max(0, r.height)
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
      const score = area + (dur > 0 ? 1000 : 0) + (v.readyState >= 1 ? 500 : 0)
      if (score > bestScore) { best = v; bestScore = score }
    }
    video = {
      currentTime: Number(best.currentTime) || 0,
      duration: Number.isFinite(best.duration) ? Number(best.duration) : null,
      paused: Boolean(best.paused),
    }
  }
  return {
    pageTitle: document.title || '',
    pageUrl: location.href,
    host: location.host,
    pageText: String((document.body && document.body.innerText) || '').slice(0, 20000),
    videos: vids.length,
    video,
  }
}

function sniffFromScript() {
  const VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogv|ogg|mov|m3u8|mpd|flv|ts)(\?|#|$)/i
  const items = []
  const seen = new Set()
  const add = (src, meta) => {
    let raw = String(src || '').trim()
    if (!raw || !/^(https?:|blob:)/i.test(raw)) return
    // blob: 本地流无法被下载器访问：改用页面地址
    if (/^blob:/i.test(raw)) {
      const fb = /^https?:\/\//i.test(location.href) ? location.href : ''
      raw = fb
      if (!raw) return
    }
    if (seen.has(raw)) return
    seen.add(raw)
    items.push({
      src: raw,
      kind: meta && meta.kind === 'video' && !/\.(mp4|m3u8|webm|mov|m4v|flv|ts)(\?|#|$)/i.test(raw) ? 'page' : ((meta && meta.kind) || (/\.m3u8/i.test(raw) ? 'hls' : (/^blob:/i.test(raw) ? 'blob' : 'video'))),
      isStream: /m3u8|mpd/i.test(raw) || Boolean(meta && meta.isStream),
      title: (meta && meta.title) || raw.split('/').pop().split('?')[0] || raw.slice(0, 60),
      host: (() => { try { return new URL(raw).host } catch { return '' } })(),
      pageUrl: location.href,
      pageTitle: document.title || '',
    })
  }
  for (const v of document.querySelectorAll('video')) {
    const src = v.currentSrc || v.src || ''
    if (src) add(src, { title: v.title || v.getAttribute('aria-label') || '' })
    else {
      const key = 'page:' + location.href
      if (!seen.has(key)) {
        seen.add(key)
        items.push({ src: '', kind: 'page', isStream: true, title: v.title || '页面视频', host: location.host, pageUrl: location.href, pageTitle: document.title || '' })
      }
    }
  }
  for (const s of document.querySelectorAll('video source[src], a[href]')) {
    const raw = s.src || s.href || ''
    if (VIDEO_EXT_RE.test(raw)) add(raw, { title: String(s.textContent || '').trim().slice(0, 80) })
  }
  try {
    for (const e of performance.getEntriesByType('resource')) {
      if (e && VIDEO_EXT_RE.test(String(e.name || ''))) add(e.name, {})
    }
  } catch {}
  return { ok: true, pageUrl: location.href, pageTitle: document.title || '', host: location.host, items: items.slice(0, 30) }
}

async function getFrameInfo(tabId, frame) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'sb-get-page' }, { frameId: frame.frameId })
    if (resp && resp.ok && resp.page) {
      return { ...resp.page, frameId: frame.frameId, parentFrameId: frame.parentFrameId, frameUrl: resp.page.pageUrl || frame.url || '' }
    }
  } catch {}
  try {
    if (chrome.scripting && typeof chrome.scripting.executeScript === 'function') {
      const results = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frame.frameId] }, func: pageInfoFromScript })
      const r = results && results[0] && results[0].result
      if (r) return { ...r, frameId: frame.frameId, parentFrameId: frame.parentFrameId, frameUrl: r.pageUrl || frame.url || '' }
    }
  } catch {}
  return null
}

async function getPageInfoFromTab(tab) {
  const base = {
    pageTitle: (tab && tab.title) || '',
    pageUrl: (tab && tab.url) || '',
    host: '',
    pageText: '',
    pageTextLen: 0,
    videos: 0,
    video: null,
    frames: 1,
  }
  try { base.host = base.pageUrl ? new URL(base.pageUrl).host : '' } catch {}
  if (!tab || !tab.id) return base
  const frames = await listFrames(tab.id)
  const infos = []
  for (const frame of frames) {
    if (frame.errorOccurred) continue
    const info = await getFrameInfo(tab.id, frame)
    if (info) infos.push(info)
  }
  if (!infos.length) return base
  const top = infos.find((i) => i.frameId === 0) || infos.find((i) => i.parentFrameId === -1) || infos[0]
  const totalVideos = infos.reduce((s, i) => s + (Number(i.videos) || 0), 0)
  const videoHosts = infos
    .filter((i) => i.video && Number(i.videos) > 0)
    .sort((a, b) => (Number(b.video && b.video.duration) || 0) - (Number(a.video && a.video.duration) || 0))
  const videoHost = videoHosts[0] || infos.find((i) => i.video) || null
  const seen = new Set()
  const texts = []
  for (const i of [top, ...infos.filter((x) => x !== top)]) {
    const t = String(i.pageText || '').trim()
    if (t && !seen.has(t)) { seen.add(t); texts.push(t) }
  }
  const merged = texts.join('\n\n').slice(0, 20000)
  const fontFrame = infos.find((i) => i.font && i.font.detected) || infos.find((i) => i.font) || null
  let fontInfo = fontFrame ? { ...fontFrame.font } : null
  if (fontInfo && fontFrame) {
    fontInfo.frameId = fontFrame.frameId
    fontInfo.frameUrl = fontFrame.frameUrl || fontFrame.pageUrl || ''
    fontInfo.frameTitle = fontFrame.pageTitle || ''
  }
  return {
    pageTitle: top.pageTitle || base.pageTitle,
    pageUrl: top.pageUrl || base.pageUrl,
    host: top.host || base.host,
    pageText: merged,
    pageTextLen: merged.length,
    font: fontInfo,
    videos: totalVideos,
    frames: infos.length,
    video: videoHost ? videoHost.video : null,
    videoFrameId: videoHost ? videoHost.frameId : null,
    videoFrameTitle: videoHost ? videoHost.pageTitle || '' : '',
    videoFrameUrl: videoHost ? videoHost.frameUrl || '' : '',
  }
}

async function getSniffForTab(tab, force) {
  if (!tab || !tab.id) return { ok: true, items: [] }
  if (!force && state.lastSniff && state.lastSniff.tabId === tab.id && state.lastSniff.url === (tab.url || '') && Date.now() - state.lastSniff.at < 5000) {
    return { ok: true, items: state.lastSniff.items }
  }
  const frames = await listFrames(tab.id)
  const items = []
  const seen = new Set()
  let framesOk = 0
  let topMeta = null
  const metaList = []
  for (const frame of frames) {
    if (frame.errorOccurred) continue
    let resp = null
    try {
      resp = await chrome.tabs.sendMessage(tab.id, { type: 'sb-sniff-local' }, { frameId: frame.frameId })
    } catch {}
    if (!resp || !resp.ok) {
      try {
        const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frame.frameId] }, func: sniffFromScript })
        const r = results && results[0] && results[0].result
        if (r && r.ok) resp = r
      } catch {}
    }
    if (!resp || !resp.ok) continue
    framesOk++
    const meta = { frameId: frame.frameId, pageUrl: resp.pageUrl || frame.url || '', pageTitle: resp.pageTitle || '', pageHeading: resp.pageHeading || '' }
    metaList.push(meta)
    if (frame.frameId === 0) topMeta = meta
    for (const it of (resp.items || [])) {
      if (!it) continue
      const key = it.src ? it.src : ('page:' + (it.pageUrl || resp.pageUrl || ''))
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ ...it, frameId: frame.frameId, frameUrl: frame.url || '', framePageTitle: resp.pageTitle || '', framePageHeading: resp.pageHeading || '' })
    }
  }
  if (!framesOk) {
    try {
      const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: sniffFromScript })
      for (const r of (results || [])) {
        const v = r && r.result
        if (!v || !v.ok) continue
        for (const it of (v.items || [])) {
          const key = it.src ? it.src : ('page:' + (it.pageUrl || v.pageUrl || ''))
          if (seen.has(key)) continue
          seen.add(key)
          items.push(it)
        }
      }
    } catch {}
  }
  // 标题兜底：过滤「清晰度/倍速/知识点/学生学习页面…」等控件词与泛化词，优先顶层页面标题/章节标题
  const isNoiseTitle = (t) => {
    const s = String(t || '').trim()
    if (!s) return true
    const UI = /^(清晰度|倍速|标清|高清|超清|蓝光|原画|全屏|暂停|播放|继续播放|音量|静音|字幕|设置|下载|选集|自动|默认|流畅|准高清|超高清|画质|线路|倍速播放|全屏播放|退出全屏|网页全屏|剧场|宽屏|小窗|知识点|知识点讲解|讨论|笔记|目录|章节|详情|评价|问答|课件|资料|任务点|作业|考试|测验|阅读|拓展|更多|上一节|下一节|返回|刷新|收藏|分享|举报|学生学习页面|章节详情|课程详情|在线学习|视频|视频播放器|播放器|视频资源|页面视频|视频画面|video|video player|player|media)$/i
    return UI.test(s)
  }
  const pickValid = (...list) => {
    for (const x of list) {
      const s = String(x || '').trim()
      if (s && !isNoiseTitle(s)) return s
    }
    return ''
  }
  const topHeading = pickValid(topMeta && topMeta.pageHeading, topMeta && topMeta.pageTitle)
  const anyHeading = pickValid(...metaList.map((m) => m.pageHeading), ...metaList.map((m) => m.pageTitle))
  const tabTitle = pickValid(tab.title)
  const fallbackTitle = pickValid(topHeading, tabTitle, anyHeading)
  const out = items.map((it) => {
    if (!it) return it
    let title = String(it.title || '').trim()
    // 兜底：仍为 blob: 的项统一替换为顶层页面地址，避免下载器收到 blob 链接报错
    if (/^blob:/i.test(String(it.src || ''))) {
      const topUrl = /^https?:\/\//i.test(String(tab.url || '')) ? String(tab.url) : ''
      const pu = /^https?:\/\//i.test(String(it.pageUrl || '')) ? String(it.pageUrl) : topUrl
      if (pu) {
        try { it.host = new URL(pu).host } catch {}
        it.src = pu
        it.kind = 'page'
        it.isStream = true
      }
    }
    const ownHeading = pickValid(it.framePageHeading, it.framePageTitle)
    const isSubFrame = it.frameId !== undefined && it.frameId !== null && it.frameId !== 0
    if (isSubFrame) {
      // 子帧（播放器/内容 iframe）标题不可靠：优先使用顶层页面标题/章节标题
      const prefer = pickValid(topHeading, ownHeading, tabTitle, anyHeading)
      if (prefer) title = prefer
      else if (isNoiseTitle(title)) title = pickValid(tabTitle) || title
    } else if (isNoiseTitle(title)) {
      title = pickValid(topHeading, ownHeading, tabTitle) || title
    }
    // 2026-12-26（图1 bug）：抖音用户主页等页面里，嗅探项标题会被顶层页面标题（如「就你会玩」）覆盖；
    // 标记 titleSource='page' 让应用端知道这只是页面标题，真实视频名以下载解析结果（desc/标题）为准。
    const pageTitleLike = Boolean(fallbackTitle && title === fallbackTitle) || Boolean(tab.title && title === String(tab.title).trim())
    const isShortVideoHost = /douyin\.com|iesdouyin\.com/i.test(String(tab.url || it.pageUrl || ''))
    const outItem = { ...it, title: title || it.title || '视频' }
    if (pageTitleLike && isShortVideoHost) outItem.titleSource = 'page'
    return outItem
  }).slice(0, 40)
  state.lastSniff = { tabId: tab.id, url: tab.url || '', items: out, at: Date.now() }
  return { ok: true, items: out, pageUrl: tab.url || '', pageTitle: fallbackTitle || topHeading || tab.title || '' }
}

async function runPrecheck(tab, force, opts = {}) {
  if (!tab || !tab.id) return null
  const url = String(tab.url || '')
  if (!/^https?:/i.test(url)) return null
  const existing = state.prechecks[tab.id]
  if (!force && existing && existing.url === url) return existing
  const page = (opts && opts.page && typeof opts.page === 'object') ? opts.page : await getPageInfoFromTab(tab)
  const textLen = Number(page.pageTextLen || (page.pageText || '').length || 0)
  const blocked = typeof page.pageBlocked === 'boolean' ? page.pageBlocked : (textLen < 40)
  const blockReason = String(page.blockReason || '')
  const sniff = await getSniffForTab(tab, true)
  const out = {
    tabId: tab.id,
    url,
    title: page.pageTitle || tab.title || '',
    textLen,
    blocked,
    blockReason,
    videos: Number(page.videos) || 0,
    frames: Number(page.frames) || 0,
    sniffCount: (sniff.items || []).length,
    font: page.font || null,
    shotOk: null,
    shotMode: '',
    warning: '',
    reason: '',
    at: Date.now(),
  }
  if (opts && opts.prescan && typeof opts.prescan === 'object') {
    const ps = opts.prescan
    out.shotOk = Boolean(ps.ok)
    out.shotMode = String(ps.mode || '')
    out.warning = String(ps.warning || '')
    out.reason = ps.ok ? '' : String(ps.reason || 'capture-failed')
  } else if (blocked && !(opts && opts.noCapture)) {
    const shot = await captureFullPage(tab.id, { noScroll: true })
    out.shotOk = Boolean(shot && shot.ok)
    out.shotMode = (shot && shot.mode) || ''
    out.warning = (shot && shot.warning) || ''
    out.reason = out.shotOk ? '' : ((shot && shot.error) || 'capture-failed')
  }
  state.prechecks[tab.id] = out
  state.lastPrecheck = out
  return out
}

async function handleWebAsk(question, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const q = String(question || '').trim()
  const image = typeof o.image === 'string' && o.image ? o.image : null
  if (!q && !image) return { ok: false, error: '问题不能为空', code: 'business' }
  let port = state.activePort || (await discoverPort() ? state.activePort : 0)
  if (!port) return { ok: false, code: 'offline', error: '应用未启动或本地服务未监听' }
  const tab = await getActiveTab()
  // 新版 content.js 会直接把 readPageText 的结果（含 Shadow DOM / iframe / blocked 判定）传上来；
  // popup 直接提问没有页面字段时再回退到从当前 tab 采集。
  const hasProvidedPage = typeof o.pageText === 'string' && (o.pageText.length > 0 || Boolean(o.pageTitle) || Boolean(o.pageUrl))
  let page = null
  if (hasProvidedPage) {
    page = {
      pageTitle: String(o.pageTitle || ''),
      pageUrl: String(o.pageUrl || ''),
      host: String(o.host || ''),
      pageText: String(o.pageText || ''),
    }
  } else {
    page = await getPageInfoFromTab(tab)
  }
  const textLen = String(page.pageText || '').length
  const blocked = o.pageBlocked !== undefined ? Boolean(o.pageBlocked) : (textLen < 40)
  let imageOut = image
  let autoCaptured = Boolean(o.autoCaptured)
  let captureFailed = String(o.captureFailed || '')
  let blockReason = ''
  if (blocked) blockReason = String(o.blockReason || '页面正文过少')
  // 用户主动提问且正文抓取不全：先静默 html2canvas 整页（noScroll），失败才滚动拼接兜底。
  // 新版 content.js 已在面板侧执行过降级链（captureAttempted=true），这里不再重复截图。
  let autoCaptureMode = ''
  let autoCaptureWarning = ''
  if (!imageOut && !o.silent && !o.captureAttempted && tab && tab.id && blocked) {
    let shot = await captureFullPage(tab.id, { noScroll: true })
    if (!(shot && shot.ok && shot.dataUrl)) {
      shot = await captureFullPage(tab.id, { allowScroll: true })
    }
    if (shot && shot.ok && shot.dataUrl) {
      imageOut = shot.dataUrl
      autoCaptured = true
      autoCaptureMode = shot.mode || ''
      autoCaptureWarning = shot.warning || ''
    } else {
      captureFailed = (shot && shot.error) || 'capture-failed'
    }
  }
  // 向应用查询当前会话 id（用于网页答疑写回同一会话）；端点未实现时静默忽略
  let chatId = String(o.chatId || '')
  if (!chatId) {
    try {
      const cc = await fetchJson(port, '/ext/currentChat', { method: 'POST', body: {} }, 5000)
      if (cc && cc.ok && cc.data && cc.data.ok && cc.data.chatId) chatId = String(cc.data.chatId)
    } catch {}
  }
  const r = await fetchJson(port, '/ext/web-ask', {
    method: 'POST',
    body: {
      kind: 'web-ask',
      question: q,
      pageText: page.pageText || '',
      pageTitle: page.pageTitle || '',
      pageUrl: page.pageUrl || '',
      host: page.host || '',
      image: imageOut || undefined,
      pageBlocked: blocked,
      autoCaptured,
      captureFailed: captureFailed || undefined,
      blockReason: blockReason || undefined,
      ifrDiag: o.ifrDiag || undefined,
      silent: Boolean(o.silent),
      chatId,
      instanceId: o.instanceId || instanceId,
    },
  }, 180000)
  const pageOut = {
    pageTitle: page.pageTitle,
    pageUrl: page.pageUrl,
    pageTextLen: textLen,
    autoCaptured,
    autoCaptureMode,
    autoCaptureWarning,
    captureFailed,
    blockReason,
  }
  if (r.ok && r.data) {
    if (r.data.ok === false) {
      return { ok: false, code: r.data.code || 'business', error: r.data.error || '应用返回失败', status: r.status, page: pageOut }
    }
    return { ok: true, ...r.data, page: pageOut }
  }
  const code = r.code || (r.status === 0 ? 'offline' : 'business')
  return { ok: false, code, error: (r.data && r.data.error) || r.error || '请求失败', status: r.status, page: pageOut }
}

async function pollCaptureStatus(tabId, statusUrl, jobId, title, pollAfterMs) {
  let path = String(statusUrl || '')
  if (!path && jobId) path = `/ext/captureStatus?jobId=${encodeURIComponent(jobId)}`
  if (!path) return
  if (!path.startsWith('/')) path = '/' + path
  const interval = Math.max(1200, Math.min(5000, Number(pollAfterMs) || 2000))
  let lastStage = ''
  for (let i = 0; i < 100; i++) {
    await sleep(interval)
    const port = state.activePort || state.port
    if (!port) return
    const r = await fetchJson(port, path, { method: 'GET' }, 3000)
    if (!r.ok || !r.data || r.data.ok === false) continue
    if (r.data.found === false) continue
    const task = r.data.task && typeof r.data.task === 'object' ? r.data.task : (r.data.data && typeof r.data.data === 'object' ? r.data.data : r.data)
    const st = String(task.status || '').toLowerCase()
    const reason = String(task.reason || '')
    const detail = String(task.detail || '')
    if (st && st !== lastStage) {
      lastStage = st
      if (state.lastCapture && state.lastCapture.jobId === jobId) {
        state.lastCapture = {
          ...state.lastCapture,
          status: st,
          file: task.file || state.lastCapture.file || '',
          segments: task.segments !== undefined ? task.segments : state.lastCapture.segments,
          error: task.error || '',
          reason,
          detail,
          stage: task.stage || state.lastCapture.stage || '',
        }
      }
      broadcast()
    }
    if (st === 'done' || st === 'failed' || st === 'canceled' || st === 'error') {
      const payload = {
        type: 'sb-capture-status',
        jobId,
        status: st,
        title: task.title || title || '',
        file: task.file || '',
        segments: task.segments !== undefined && task.segments !== null ? Number(task.segments) : null,
        error: task.error || '',
        reason,
        detail,
        stage: task.stage || '',
      }
      if (state.lastCapture && state.lastCapture.jobId === jobId) {
        state.lastCapture = {
          ...state.lastCapture,
          status: st,
          title: payload.title || state.lastCapture.title,
          file: payload.file || state.lastCapture.file || '',
          segments: payload.segments,
          error: payload.error || '',
          reason: payload.reason,
          detail: payload.detail,
          stage: payload.stage || state.lastCapture.stage || '',
        }
      }
      try { await chrome.tabs.sendMessage(Number(tabId), payload) } catch {}
      broadcast()
      return
    }
  }
}

async function handleCaptureLesson(msg, sender) {
  let tabId = Number.isInteger(msg && msg.tabId) ? msg.tabId : null
  if (tabId == null && sender && sender.tab && Number.isInteger(sender.tab.id) && /^https?:/i.test(sender.tab.url || '')) {
    tabId = sender.tab.id
  }
  if (tabId == null) {
    const t = await getActiveTab()
    tabId = t && Number.isInteger(t.id) ? t.id : null
  }
  if (tabId == null) return { ok: false, error: 'missing-tabId' }
  let port = state.activePort || (await discoverPort() ? state.activePort : 0)
  if (!port) return { ok: false, error: '应用未启动或本地服务未监听' }
  const pageUrlMsg = /^https?:\/\//i.test(String((msg && msg.pageUrl) || '')) ? String(msg.pageUrl).trim() : ''
  const rawSrcs = Array.isArray(msg && msg.srcs) ? msg.srcs.filter((x) => typeof x === 'string' && x) : []
  const httpSrcs = rawSrcs.filter((x) => /^https?:\/\//i.test(x))
  const srcs = httpSrcs.length ? httpSrcs : (pageUrlMsg ? [pageUrlMsg] : [])
  const body = {
    tabId,
    mode: String((msg && msg.mode) || ''),
    downloadOnly: true,
    srcs,
    pageUrl: pageUrlMsg,
    pageTitle: String((msg && msg.pageTitle) || ''),
    title: String((msg && msg.title) || ''),
    ...(msg && msg.titleSource ? { titleSource: String(msg.titleSource) } : {}),
  }
  const r = await fetchJson(port, '/ext/captureLesson', { method: 'POST', body }, 15000)
  const ok = Boolean(r.ok && r.data && r.data.ok !== false)
  const error = ok ? '' : ((r.data && r.data.error) || r.error || ('HTTP ' + r.status))
  const data = r.data && typeof r.data === 'object' ? r.data : {}
  state.lastCapture = {
    ok, error, srcs, title: body.title || data.title || '', status: ok ? (data.status || (data.queued ? 'queued' : 'done')) : 'failed',
    jobId: data.jobId || '', chapterId: data.chapterId || '', file: data.file || '', segments: data.segments,
    reason: data.reason || '', detail: data.detail || '', message: data.message || '', needTest: Boolean(data.needTest), stage: data.stage || '', httpStatus: r.status, at: Date.now(),
  }
  broadcast()
  if (ok) {
    const jid = String(data.jobId || '')
    const st = String(data.status || '').toLowerCase()
    if (jid && (data.queued || data.duplicate || st === 'queued' || st === 'running')) {
      pollCaptureStatus(tabId, data.statusUrl, jid, body.title || data.title || '', data.pollAfterMs).catch(() => {})
    }
    return { ok: true, queued: Boolean(data.queued), status: st || (data.queued ? 'queued' : 'done'), ...data }
  }
  if (r.status === 404) return { ok: false, error: '应用端未提供 /ext/captureLesson 接口（请确认应用已更新）', status: r.status }
  if (data && data.message) return { ok: false, error, message: data.message, needTest: Boolean(data.needTest), status: r.status }
  return { ok: false, error, status: r.status }
}

/* 问题32：tick 串行化 —— 同一时刻只允许一个 tick 运行；
 * force=true（sb-refresh/切页签等）在已有 tick 运行时排队，等当前 tick 完成后再补跑一次强制刷新，
 * 禁止绕过 ticking 保护并发读写 state（否则旧失败结果会覆盖新成功状态，导致面板闪离线）。 */
let tickPromise = null
let tickQueuedForce = false

function tick(force) {
  const now = Date.now()
  if (ticking) {
    if (force) tickQueuedForce = true
    return tickPromise || Promise.resolve()
  }
  if (!force && now - lastTickAt < 900) return Promise.resolve()
  ticking = true
  lastTickAt = now
  tickPromise = (async () => {
    try {
      await tickInner()
    } catch (err) {
      state.lastError = String(err && err.message ? err.message : err)
    } finally {
      ticking = false
      tickPromise = null
    }
    if (tickQueuedForce) {
      tickQueuedForce = false
      await tick(true)
    }
  })()
  return tickPromise
}

/* 单次失败不立即置离线：连续失败 ≥3 次，或距上次成功通信超过 12s 才判离线 */
function markConnFailure(reason) {
  state.failStreak = (Number(state.failStreak) || 0) + 1
  state.lastError = reason || state.lastError
  const lastOk = Math.max(Number(state.lastOkAt) || 0, Number(state.lastHello) || 0)
  const stale = !lastOk || Date.now() - lastOk > 12000
  const wasConnected = state.connected
  if (state.failStreak >= 3 || stale) state.connected = false
  if (wasConnected !== state.connected) broadcast()
}

function markConnOk() {
  state.failStreak = 0
  state.lastOkAt = Date.now()
  state.connected = true
  state.lastError = ''
}

async function tickInner() {
  let status = null
  if (state.activePort) {
    const r = await fetchJson(state.activePort, '/ext/status', {}, 1500)
    if (r.ok && r.data && r.data.ok) {
      status = r.data
      state.lastOkAt = Date.now()
      state.failStreak = 0
    } else {
      state.activePort = 0
    }
  }
  if (!status) status = await discoverPort()
  if (!status) {
    markConnFailure('应用未启动或本地服务未监听')
    return
  }
  const port = state.activePort || state.port
  const tab = await getActiveTab()
  const tabUrl = tab && tab.url ? tab.url : ''
  const needHello = !state.connected || Date.now() - state.lastHello > 8000 || tabUrl !== state.lastHelloPageUrl
  if (needHello) {
    let allTabs = []
    try { allTabs = await chrome.tabs.query({}) } catch {}
    const httpTabs = (allTabs || []).filter((t) => t && t.id && /^https?:\/\//i.test(t.url || ''))
    const courseTabs = httpTabs
      .filter((t) => /chaoxing\.com|xuexitong\.com|mooc1|mooc2|^https?:\/\/(127\.0\.0\.1|localhost)/i.test(t.url || ''))
      .slice(0, 30)
      .map((t) => ({ id: t.id, url: t.url, title: t.title || '', active: Boolean(t.active), windowId: t.windowId }))
    const winIds = Array.from(new Set(httpTabs.map((t) => t.windowId).filter((x) => Number.isInteger(x))))
    const hello = await fetchJson(port, '/ext/hello', {
      method: 'POST',
      body: {
        instanceId,
        version: chrome.runtime.getManifest().version,
        pageUrl: tabUrl,
        pageTitle: tab && tab.title ? tab.title : '',
        tabs: courseTabs,
        diag: { allTabs: httpTabs.length, courseTabs: courseTabs.length, winIds },
      },
    }, 2500)
    if (!hello.ok || !hello.data || !hello.data.ok) {
      markConnFailure((hello.data && hello.data.error) || hello.error || '握手失败')
      return
    }
    state.port = port
    state.product = hello.data.product || status.product || '学伴答疑'
    state.edition = hello.data.edition || status.edition || ''
    state.appVersion = hello.data.appVersion || status.appVersion || ''
    state.lastHello = Date.now()
    state.lastHelloPageUrl = tabUrl
    markConnOk()
  }
  const poll = await fetchJson(port, '/ext/poll', {
    method: 'POST',
    body: {
      instanceId,
      ack: Array.from(ackedBuffer),
      pageUrl: tab && tab.url ? tab.url : '',
      pageTitle: tab && tab.title ? tab.title : '',
    },
  }, 2500)
  if (poll.ok && poll.data && poll.data.ok) {
    ackedBuffer.clear()
    state.lastPollAt = Date.now()
    markConnOk()
    const jobs = []
    if (Array.isArray(poll.data.jobs)) jobs.push(...poll.data.jobs)
    if (poll.data.job && typeof poll.data.job === 'object') jobs.push(poll.data.job)
    for (const job of jobs) {
      try { await handleJob(job) } catch (err) {
        const jid = job && job.id ? String(job.id) : ''
        if (jid) await reportJob(jid, { status: 'failed', error: String(err && err.message ? err.message : err) })
      }
    }
  } else {
    markConnFailure((poll.data && poll.data.error) || poll.error || '轮询失败')
  }
  // 静默预检：每个页面地址只跑一次；只有「自动识别开 + 面板开」才允许自动截图
  if (tab && tab.id && /^https?:/i.test(tabUrl)) {
    const cached = state.prechecks[tab.id]
    if (!precheckBusy && (!cached || cached.url !== tabUrl)) {
      precheckBusy = true
      const allowShot = Boolean(state.autoAllowed[tab.id])
      runPrecheck(tab, false, { noCapture: !allowShot })
        .then(() => broadcast())
        .catch(() => {})
        .finally(() => { precheckBusy = false })
    }
  }
  broadcast()
}

/* ---------- 规格 5.10.2：网页答疑注入 / 心跳轮询 / 深度探测 / CDP 截图 ---------- */

async function sendToTab(tabId, message, opts) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, opts && typeof opts === 'object' ? opts : {})
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
}

function isCourseSite(url) {
  return /chaoxing\.com|xuexitong\.com|chaoxing\.cn|mooc1|mooc2|ananas|fanya/i.test(String(url || ''))
}

function shouldInjectWebAsk(url) {
  return /^https?:\/\//i.test(String(url || ''))
}

function isExpectedInjectSkip(err) {
  return /Cannot access|chrome:\/\/|edge:\/\/|Receiving end does not exist|Frame with ID|No tab with id|The extensions gallery/i.test(String(err && err.message ? err.message : err || ''))
}

async function injectWebAsk(tabId) {
  if (!Number.isInteger(tabId)) return { ok: false, error: 'bad-tab' }
  try {
    // 路线 A：面板内联在 content.js，注入前由 __sbExtInjected 幂等守卫防重复
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['title-util.js', 'content.js', 'focus-mode.js'] })
    return { ok: true, injected: true }
  } catch (e) {
    // 某些页面存在受限子帧时 allFrames 会整体失败，退回只注入主帧
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['title-util.js', 'content.js', 'focus-mode.js'] })
      return { ok: true, injected: true, mainFrameOnly: true }
    } catch (e2) {
      if (isExpectedInjectSkip(e2)) return { ok: false, skipped: true, error: String(e2 && e2.message ? e2.message : e2) }
      return { ok: false, error: String(e2 && e2.message ? e2.message : e2) }
    }
  }
}

let _injectAllBusy = false
let _lastInjectAllAt = 0
async function injectWebAskToAllTabs(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const now = Date.now()
  if (_injectAllBusy) return { ok: true, skipped: 'busy', tabs: [], count: 0 }
  if (!o.force && now - _lastInjectAllAt < 3000) return { ok: true, skipped: 'rate-limit', tabs: [], count: 0 }
  _injectAllBusy = true
  _lastInjectAllAt = now
  try {
    let tabs = []
    try { tabs = await chrome.tabs.query({}) } catch {}
    const targets = (tabs || [])
      .filter((t) => t && t.id && shouldInjectWebAsk(t.url) && !t.discarded)
      .slice(0, 30)
    const out = []
    for (const t of targets) {
      try {
        const r = await injectWebAsk(t.id)
        out.push({ tabId: t.id, ...r })
      } catch (e) {
        out.push({ tabId: t.id, ok: false, error: String(e && e.message ? e.message : e) })
      }
    }
    return { ok: true, tabs: out, count: out.filter((x) => x.ok).length }
  } finally {
    _injectAllBusy = false
  }
}

async function heartbeat() {
  try { await tick(true) } catch {}
  return { ok: true, connected: Boolean(state.connected), at: Date.now() }
}

async function poll() {
  try { await tick(true) } catch {}
  return { ok: true, connected: Boolean(state.connected), lastPollAt: state.lastPollAt || 0 }
}

let _kickTimer = null
function kick() {
  if (_kickTimer) return
  _kickTimer = setTimeout(() => { _kickTimer = null; try { tick(true) } catch {} }, 120)
}

async function findVideoTab() {
  let tabs = []
  try { tabs = await chrome.tabs.query({}) } catch {}
  const http = (tabs || []).filter((t) => t && t.id && /^https?:\/\//i.test(t.url || ''))
  const preferred = http.filter((t) => isCourseSite(t.url) || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(t.url))
  const pool = preferred.length ? preferred : http
  for (const t of pool.slice(0, 12)) {
    try {
      const res = await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: () => document.querySelectorAll('video').length })
      const n = (res || []).reduce((s, x) => s + (Number(x && x.result) || 0), 0)
      if (n > 0) return { id: t.id, url: t.url || '', title: t.title || '', videos: n }
    } catch {}
  }
  return pool[0] ? { id: pool[0].id, url: pool[0].url || '', title: pool[0].title || '', videos: 0 } : null
}

async function probeInPage(tabId) {
  return probeTabAllFrames(tabId)
}

function deepProbePauseInPage() {
  const vs = Array.from(document.querySelectorAll('video'))
  return {
    ok: true,
    url: location.href,
    title: document.title || '',
    videos: vs.length,
    states: vs.map((v) => ({
      paused: Boolean(v.paused), muted: Boolean(v.muted), ended: Boolean(v.ended),
      currentTime: Number(v.currentTime) || 0, duration: Number(v.duration) || 0,
      readyState: Number(v.readyState) || 0, rate: Number(v.playbackRate) || 1,
      src: String(v.currentSrc || v.src || '').slice(0, 200),
    })),
    hook: window.__sbPauseHook || null,
  }
}

function armPauseHookInPage() {
  try {
    if (window.__sbPauseHook && window.__sbPauseHook.armed) return { ok: true, already: true }
    const hook = { armed: true, events: [], at: Date.now() }
    const vs = Array.from(document.querySelectorAll('video'))
    for (const v of vs) {
      const origPause = v.pause.bind(v)
      try {
        v.pause = function patchedPause() {
          hook.events.push({ type: 'pause', at: Date.now(), currentTime: Number(v.currentTime) || 0 })
          if (hook.events.length > 40) hook.events.shift()
          return origPause()
        }
      } catch {}
      v.addEventListener('pause', () => {
        hook.events.push({ type: 'pause-event', at: Date.now(), currentTime: Number(v.currentTime) || 0 })
        if (hook.events.length > 40) hook.events.shift()
      })
    }
    window.__sbPauseHook = hook
    return { ok: true, armed: true, videos: vs.length }
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
}

function readPauseHookInPage() {
  return { ok: true, hook: window.__sbPauseHook || null }
}

function focusStateInPage() {
  return {
    ok: true,
    hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : null,
    visibilityState: document.visibilityState || '',
    hidden: Boolean(document.hidden),
    activeTag: document.activeElement ? String(document.activeElement.tagName || '').toLowerCase() : '',
    url: location.href,
  }
}

function testPlayInPage() {
  const v = document.querySelector('video')
  if (!v) return Promise.resolve({ ok: false, error: 'no-video' })
  try {
    const p = v.play()
    return Promise.resolve(p).then(() => ({ ok: true, paused: Boolean(v.paused), currentTime: Number(v.currentTime) || 0 })).catch((e) => ({ ok: false, error: String(e && e.message ? e.message : e) }))
  } catch (e) {
    return Promise.resolve({ ok: false, error: String(e && e.message ? e.message : e) })
  }
}

function clickVideoTabInPage() {
  const re = /视频|课程视频|任务点|章节视频/
  const els = Array.from(document.querySelectorAll('a,button,li,div,span')).filter((el) => {
    const t = String(el.textContent || '').trim()
    return t && t.length <= 20 && re.test(t)
  })
  const target = els.find((el) => typeof el.click === 'function')
  if (!target) return { ok: false, error: 'no-video-tab' }
  try { target.click(); return { ok: true, text: String(target.textContent || '').trim() } } catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) } }
}

function readPlayStateInPage() {
  const v = document.querySelector('video')
  if (!v) return { ok: false, error: 'no-video' }
  return {
    ok: true,
    paused: Boolean(v.paused), muted: Boolean(v.muted), ended: Boolean(v.ended),
    currentTime: Number(v.currentTime) || 0, duration: Number(v.duration) || 0,
    readyState: Number(v.readyState) || 0, rate: Number(v.playbackRate) || 1,
  }
}

function probePauseMechanismInPage() {
  const vs = Array.from(document.querySelectorAll('video'))
  return {
    ok: true,
    videos: vs.length,
    hookArmed: Boolean(window.__sbPauseHook && window.__sbPauseHook.armed),
    states: vs.map((v) => ({ paused: Boolean(v.paused), autoplay: v.autoplay, muted: Boolean(v.muted), controls: v.controls })),
    scripts: Array.from(document.scripts || []).length,
  }
}

function dumpChapterDomInPage() {
  const pick = (sel, max) => Array.from(document.querySelectorAll(sel)).slice(0, max).map((el) => ({
    tag: String(el.tagName || '').toLowerCase(),
    cls: String(el.className || '').slice(0, 80),
    id: String(el.id || ''),
    text: String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
  }))
  return {
    ok: true,
    url: location.href,
    title: document.title || '',
    h1: pick('h1,h2', 6),
    links: pick('a[href]', 40),
    items: pick('li,.chapter,.posCatalog_name,.catalog_name', 60),
    videos: document.querySelectorAll('video').length,
  }
}

function courseTitleInPage() {
  const h = document.querySelector('h1, .course-title, .chapter-title')
  return {
    ok: true,
    title: String((h && h.textContent) || document.title || '').replace(/\s+/g, ' ').trim().slice(0, 160),
    docTitle: document.title || '',
    url: location.href,
  }
}

function courseNameInPage() {
  const meta = document.querySelector('meta[name="courseName"], meta[property="og:title"]')
  const h = document.querySelector('h1, .course-title')
  const name = (meta && meta.content) || (h && h.textContent) || document.title || ''
  return { ok: true, courseName: String(name).replace(/\s+/g, ' ').trim().slice(0, 160), url: location.href }
}

// 规格 5.10.2：CDP 截图（需 manifest debugger 权限；try/catch + finally detach）
async function __captureCdp(tabId, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  if (!Number.isInteger(tabId)) return { ok: false, error: 'bad-tab' }
  if (!chrome.debugger || typeof chrome.debugger.attach !== 'function') return { ok: false, error: 'debugger-unavailable' }
  const target = { tabId }
  let attached = false
  try {
    await chrome.debugger.attach(target, '1.3')
    attached = true
    const params = { format: 'png', fromSurface: true }
    if (o.clip && typeof o.clip === 'object') params.clip = o.clip
    const res = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', params)
    const dataUrl = res && res.data ? 'data:image/png;base64,' + res.data : ''
    return dataUrl ? { ok: true, dataUrl, via: 'cdp' } : { ok: false, error: 'empty-shot' }
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) }
  } finally {
    if (attached) { try { await chrome.debugger.detach(target) } catch {} }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg && msg.type
  if (type === 'sb-keepalive-ping') {
    tick(false).catch(() => {})
    sendResponse({ ok: true })
    return false
  }
  if (type === 'sb-get-state') {
    sendResponse({ ok: true, state: publicState() })
    return false
  }
  if (type === 'sb-font-status') {
    ;(async () => {
      try {
        const tab = sender && sender.tab && /^https?:/i.test(sender.tab.url || '') ? sender.tab : await getActiveTab()
        if (!tab || !tab.id) return sendResponse({ ok: false, error: 'no-tab', font: null, frames: [] })
        const frames = await listFrames(tab.id)
        const results = []
        for (const frame of frames) {
          if (frame.errorOccurred) continue
          try {
            const r = await chrome.tabs.sendMessage(tab.id, { type: 'sb-font-local' }, { frameId: frame.frameId })
            if (r && r.ok && r.font) {
              results.push({
                frameId: frame.frameId,
                frameUrl: r.frameUrl || frame.url || '',
                frameTitle: r.frameTitle || '',
                font: { ...r.font, frameId: frame.frameId, frameUrl: r.frameUrl || frame.url || '', frameTitle: r.frameTitle || '' },
              })
            }
          } catch {}
        }
        const detected = results.filter((x) => x.font && x.font.detected)
        const withHit = detected.filter((x) => Number(x.font.hit) > 0)
        const pool = withHit.length ? withHit : detected
        pool.sort((a, b) => (Number(b.font.hit) || 0) - (Number(a.font.hit) || 0) || (Number(b.font.charsetSize) || 0) - (Number(a.font.charsetSize) || 0))
        const best = pool[0] || results[0] || null
        sendResponse({
          ok: true,
          pageUrl: tab.url || '',
          font: best ? best.font : null,
          frames: results,
          framesWithFont: detected.length,
        })
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e), font: null, frames: [] })
      }
    })()
    return true
  }
  if (type === 'sb-auto-state') {
    const tabId = sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null
    if (tabId != null) state.autoAllowed[tabId] = Boolean(msg.autoRecog && msg.open)
    sendResponse({ ok: true, allowed: tabId != null ? Boolean(state.autoAllowed[tabId]) : false })
    return false
  }
  if (type === 'sb-web-access-state') {
    sendResponse({ ok: true, enabled: state.webAccess !== false })
    return false
  }
  if (type === 'sb-web-access-set') {
    ;(async () => {
      try {
        const enabled = Boolean(msg.enabled)
        state.webAccess = enabled
        await storageSet({ sbWebAccess: enabled })
        let injected = 0
        let tabs = []
        try { tabs = await chrome.tabs.query({}) } catch {}
        for (const t of (tabs || [])) {
          if (!t || !t.id || !/^https?:\/\//i.test(t.url || '')) continue
          try {
            await chrome.tabs.sendMessage(t.id, { type: 'sb-web-access-changed', enabled })
            injected++
          } catch {
            if (enabled) {
              const r = await injectWebAsk(t.id)
              if (r && r.ok) injected++
            }
          }
        }
        broadcast()
        sendResponse({ ok: true, enabled, injected })
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
      }
    })()
    return true
  }
  if (type === 'sb-tabs-videos') {
    ;(async () => {
      try {
        let tabs = []
        try { tabs = await chrome.tabs.query({}) } catch {}
        const pages = (tabs || []).filter((t) => t && t.id && /^https?:\/\//i.test(t.url || ''))
        const out = []
        let total = 0
        for (const t of pages.slice(0, 12)) {
          let count = 0
          try {
            const frames = await listFrames(t.id)
            for (const f of frames) {
              if (f.errorOccurred) continue
              try {
                const r = await chrome.tabs.sendMessage(t.id, { type: 'sb-count-videos' }, { frameId: f.frameId })
                if (r && r.ok) count += Number(r.count) || 0
              } catch {}
            }
            if (!count) {
              try {
                const res = await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, func: () => document.querySelectorAll('video').length })
                count = (res || []).reduce((s, x) => s + (Number(x && x.result) || 0), 0)
              } catch {}
            }
          } catch {}
          total += count
          out.push({ id: t.id, title: t.title || '', url: t.url || '', active: Boolean(t.active), count })
        }
        out.sort((a, b) => Number(b.active) - Number(a.active) || b.count - a.count)
        sendResponse({ ok: true, total, tabs: out })
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e), total: 0, tabs: [] })
      }
    })()
    return true
  }
  if (type === 'sb-refresh') {
    // 手动重试强制清空端口缓存并重新发现，避免旧 activePort/lockedPort 把重试卡死
    state.activePort = 0
    if (msg && msg.resetLock) state.lockedPort = 0
    tick(true).then(() => sendResponse({ ok: true, state: publicState() })).catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }))
    return true
  }
  if (type === 'sb-set-port') {
    const n = Number(msg.port)
    if (!Number.isFinite(n) || n < 1 || n > 65535) { sendResponse({ ok: false, error: '端口无效' }); return false }
    storageSet({ sbPort: Math.round(n) }).then(() => {
      state.port = Math.round(n)
      state.activePort = 0
      state.lockedPort = 0
      tick(true).then(() => sendResponse({ ok: true, state: publicState() })).catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }))
    })
    return true
  }
  if (type === 'sb-get-page') {
    getActiveTab().then((tab) => getPageInfoFromTab(tab)).then((page) => sendResponse({ ok: true, page })).catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }))
    return true
  }
  if (type === 'sb-web-ask') {
    handleWebAsk(msg.question, msg).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, code: 'business', error: String(e && e.message ? e.message : e) }))
    return true
  }
  if (type === 'sb-capture-visible') {
    const winId = sender && sender.tab && Number.isInteger(sender.tab.windowId) ? sender.tab.windowId : null
    captureVisible(winId).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }))
    return true
  }
  if (type === 'sb-capture-fullpage') {
    ;(async () => {
      try {
        const tabId = Number.isInteger(msg.tabId) ? msg.tabId
          : (sender && sender.tab && Number.isInteger(sender.tab.id) ? sender.tab.id : null)
        if (tabId == null) return sendResponse({ ok: false, error: 'missing-tabId' })
        const winId = sender && sender.tab && Number.isInteger(sender.tab.windowId) ? sender.tab.windowId : undefined
        const r = await captureFullPage(tabId, {
          noScroll: Boolean(msg.noScroll),
          allowScroll: Boolean(msg.allowScroll),
          windowId: winId,
        })
        sendResponse(r)
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
      }
    })()
    return true
  }
  if (type === 'sb-precheck') {
    ;(async () => {
      try {
        const tab = sender && sender.tab && /^https?:/i.test(sender.tab.url || '') ? sender.tab : await getActiveTab()
        const r = await runPrecheck(tab, true, {
          noCapture: Boolean(msg.noCapture),
          prescan: msg.prescan || null,
          page: msg.page && typeof msg.page === 'object' ? msg.page : null,
        })
        broadcast()
        sendResponse({ ok: true, precheck: r })
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e) })
      }
    })()
    return true
  }
  if (type === 'sb-sniff') {
    ;(async () => {
      try {
        const tab = sender && sender.tab && /^https?:/i.test(sender.tab.url || '') ? sender.tab : await getActiveTab()
        const r = await getSniffForTab(tab, Boolean(msg.force))
        sendResponse(r)
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message ? e.message : e), items: [] })
      }
    })()
    return true
  }
  if (type === 'sb-capture-lesson') {
    handleCaptureLesson(msg, sender).then((r) => sendResponse(r)).catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }))
    return true
  }
  return false
})

chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== 'sb-keepalive') return
  keepAlivePorts.add(port)
  port.onMessage.addListener(() => { tick(false).catch(() => {}) })
  port.onDisconnect.addListener(() => {
    try { void chrome.runtime.lastError } catch {}
    keepAlivePorts.delete(port)
  })
})

try {
  chrome.alarms.create('sb-poll', { periodInMinutes: 0.5 })
  chrome.alarms.onAlarm.addListener((alarm) => { if (alarm && alarm.name === 'sb-poll') tick(false).catch(() => {}) })
} catch {}

try {
  chrome.tabs.onActivated.addListener(() => { tick(true).catch(() => {}) })
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => { if (changeInfo && changeInfo.status === 'complete') tick(true).catch(() => {}) })
  chrome.tabs.onRemoved.addListener((tabId) => { try { delete state.prechecks[tabId]; delete state.autoAllowed[tabId] } catch {} })
} catch {}

try {
  chrome.runtime.onInstalled.addListener(() => {
    tick(true).catch(() => {})
    // 扩展安装/更新/重载后旧页面里的 content script 上下文已失效：自动重新注入新脚本并清理旧残留
    injectWebAskToAllTabs({ force: true }).catch(() => {})
  })
  chrome.runtime.onStartup.addListener(() => {
    tick(true).catch(() => {})
    injectWebAskToAllTabs({ force: true }).catch(() => {})
  })
} catch {}

storageGet(['sbWebAccess']).then((o) => {
  state.webAccess = !(o && o.sbWebAccess === false)
}).catch(() => {})

setInterval(() => { tick(false).catch(() => {}) }, POLL_INTERVAL_MS)
tick(true).catch(() => {})
