'use strict'

const http = require('node:http')
const { dispatchWebAskRequest } = require('./web-ask')

// 端口唯一真源：扩展端、主进程、验收脚本都从这里取
const DEFAULT_PORT = 39516
// /ext/web-ask 请求体上限：与原版 extserver.readBody 默认值一致（1MB）
const WEB_ASK_BODY_LIMIT = 1024 * 1024
// 握手 / 轮询 / 跳转队列
const HELLO_BODY_LIMIT = 64 * 1024
const POLL_BODY_LIMIT = 64 * 1024
const SEEK_BODY_LIMIT = 16 * 1024
const JOB_BODY_LIMIT = 128 * 1024
const CONNECTED_TTL_MS = 15000
const EXTENSION_STALE_MS = 5 * 60 * 1000
const JOB_TTL_MS = 60000
const MAX_JOBS = 80

function corsHeaders(req) {
  const origin = String((req && req.headers && req.headers.origin) || '*')
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Allow-Private-Network': 'true',
  }
}

function sendJson(req, res, status, obj) {
  try {
    const body = JSON.stringify(obj)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      ...corsHeaders(req),
    })
    res.end(body)
  } catch {}
}

// 读完请求体并解析 JSON（超限或格式错返回 null，不抛）
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) }
    })
    req.on('error', () => resolve(null))
  })
}

function createExtServer(options = {}) {
  const {
    port = DEFAULT_PORT,
    onLog,
    existingServer,
    product = '学伴答疑',
    edition = 'contest',
    appVersion = '',
    webAsk,
    webAskHandler,
    captureLesson,
    captureLessonHandler,
    currentChat,
    currentChatGetter,
    showWindow,
    showHandler,
    pipeline,
    pipelineHandler,
    captureStatus,
    captureStatusGetter,
    captureTasks,
  } = options

  // 网页答疑处理器：支持 options.webAsk / options.webAskHandler 注入，也可创建后用 setWebAskHandler 补注入
  let handlerFn = typeof webAsk === 'function' ? webAsk : (typeof webAskHandler === 'function' ? webAskHandler : null)
  // 扩展请求下载转码处理器：支持 options.captureLesson / options.captureLessonHandler 或 setCaptureHandler 注入
  let captureHandler = typeof captureLesson === 'function' ? captureLesson
    : (typeof captureLessonHandler === 'function' ? captureLessonHandler : null)
  // 当前会话 id 读取器（扩展 /ext/currentChat 用）
  let currentChatFn = typeof currentChat === 'function' ? currentChat : (typeof currentChatGetter === 'function' ? currentChatGetter : null)
  // 唤醒已有窗口处理器（副实例 → 主实例 /app/show）
  let showFn = typeof showWindow === 'function' ? showWindow : (typeof showHandler === 'function' ? showHandler : null)
  // 三级流水线控制（/ext/pipeline）
  let pipelineObj = pipeline && typeof pipeline === 'object' ? pipeline : (pipelineHandler && typeof pipelineHandler === 'object' ? pipelineHandler : null)
  // 扩展下载任务状态查询（/ext/captureStatus）
  let captureStatusFn = typeof captureStatus === 'function' ? captureStatus : (typeof captureStatusGetter === 'function' ? captureStatusGetter : null)
  let captureTasksFn = typeof captureTasks === 'function' ? captureTasks : null
  // 规格 5.10.4 补路由：取消指定抓取 / 入队 / 探针 / 性能测试触发与查询（可创建后 setter 注入）
  let captureAbortFn = typeof options.captureAbort === 'function' ? options.captureAbort : null
  let perfRunFn = typeof options.perfRun === 'function' ? options.perfRun : null
  let perfStateFn = typeof options.perfState === 'function' ? options.perfState : null

  // 扩展实例（/ext/hello + /ext/poll 刷新 lastSeen）与通用任务队列
  const instances = new Map()
  const jobs = []
  let jobSeq = 0

  const log = (text) => {
    if (typeof onLog !== 'function') return
    try { onLog('ext', text) } catch {}
  }

  const notifyJob = (job) => {
    try { if (job && typeof job.onUpdate === 'function') job.onUpdate(job) } catch {}
  }

  const isFinished = (job) => Boolean(job && (job.finishedAt || job.status === 'done' || job.status === 'failed'))

  const prune = () => {
    const t = Date.now()
    for (const [id, inst] of instances) {
      if (t - inst.lastSeen > EXTENSION_STALE_MS) instances.delete(id)
    }
    while (jobs.length > MAX_JOBS) {
      const idx = jobs.findIndex((j) => isFinished(j))
      jobs.splice(idx >= 0 ? idx : 0, 1)
    }
    for (let i = jobs.length - 1; i >= 0; i--) {
      const j = jobs[i]
      if (j.finishedAt && t - j.finishedAt > JOB_TTL_MS) jobs.splice(i, 1)
      else if (!j.finishedAt && t - j.at > Math.max(JOB_TTL_MS, (Number(j.timeoutMs) || 0) + 5000)) {
        try { if (j.timer) clearTimeout(j.timer) } catch {}
        jobs.splice(i, 1)
      }
    }
  }

  const activeInstances = () => {
    prune()
    const t = Date.now()
    return Array.from(instances.values())
      .filter((inst) => t - inst.lastSeen <= CONNECTED_TTL_MS)
      .sort((a, b) => b.lastSeen - a.lastSeen)
  }

  const statusSnapshot = () => {
    const active = activeInstances()
    const last = active[0] || null
    return {
      connected: active.length > 0,
      connectedCount: active.length,
      lastHello: last ? {
        instanceId: last.instanceId,
        version: last.version,
        pageUrl: last.pageUrl,
        pageTitle: last.pageTitle,
        tabs: Array.isArray(last.tabs) ? last.tabs : [],
        diag: last.diag && typeof last.diag === 'object' ? last.diag : { allTabs: 0, courseTabs: 0, winIds: [] },
        firstSeen: last.firstSeen,
        lastSeen: last.lastSeen,
        lastPollAt: last.lastPollAt || 0,
      } : null,
      pendingJobs: jobs.filter((j) => !isFinished(j)).length,
      serverTime: Date.now(),
    }
  }

  const sanitizeTabs = (tabs) => {
    if (!Array.isArray(tabs)) return []
    return tabs.slice(0, 40).map((t) => {
      const o = t && typeof t === 'object' ? t : {}
      const id = Number(o.id)
      const winId = Number(o.windowId)
      return {
        id: Number.isFinite(id) ? id : null,
        url: String(o.url || '').slice(0, 500),
        title: String(o.title || '').slice(0, 200),
        active: Boolean(o.active),
        windowId: Number.isFinite(winId) ? winId : null,
      }
    })
  }

  const sanitizeDiag = (diag) => {
    const d = diag && typeof diag === 'object' ? diag : {}
    const winIds = Array.isArray(d.winIds) ? d.winIds.map(Number).filter(Number.isFinite).slice(0, 20) : []
    return {
      allTabs: Number(d.allTabs) || 0,
      courseTabs: Number(d.courseTabs) || 0,
      winIds,
    }
  }

  const touchInstance = (instanceId, patch) => {
    const id = String(instanceId || '').trim().slice(0, 128)
    if (!id) return null
    const t = Date.now()
    let inst = instances.get(id)
    if (!inst) {
      inst = {
        instanceId: id, version: '', pageUrl: '', pageTitle: '', tabs: [], diag: { allTabs: 0, courseTabs: 0, winIds: [] },
        firstSeen: t, lastSeen: t, lastPollAt: 0, _loggedPoll: false,
      }
      instances.set(id, inst)
    }
    inst.lastSeen = t
    if (patch && typeof patch === 'object') {
      for (const k of ['version', 'pageUrl', 'pageTitle']) {
        if (patch[k] !== undefined) inst[k] = String(patch[k] || '').slice(0, 300)
      }
      if (patch.tabs !== undefined) inst.tabs = sanitizeTabs(patch.tabs)
      if (patch.diag !== undefined) inst.diag = sanitizeDiag(patch.diag)
    }
    return inst
  }

  const publicJob = (j) => ({
    id: j.id,
    type: j.type,
    tabId: j.tabId,
    args: j.args && typeof j.args === 'object' ? j.args : {},
    ...(j.sec !== undefined ? { sec: j.sec } : {}),
    ...(j.source !== undefined ? { source: j.source } : {}),
    at: j.at,
  })

  const enqueue = (type, opts = {}) => {
    const o = opts && typeof opts === 'object' ? opts : {}
    const id = `${String(type || 'job').replace(/[^a-z0-9_-]/gi, '') || 'job'}-${Date.now().toString(36)}-${++jobSeq}`
    const job = {
      id,
      type: String(type || ''),
      tabId: o.tabId === undefined || o.tabId === null ? null : o.tabId,
      args: o.args && typeof o.args === 'object' ? o.args : {},
      ...(o.sec !== undefined ? { sec: o.sec } : {}),
      ...(o.source !== undefined ? { source: o.source } : {}),
      at: Date.now(),
      status: 'queued',
      dispatched: false,
      timeoutMs: Number(o.timeoutMs) || 0,
      onUpdate: typeof o.onUpdate === 'function' ? o.onUpdate : null,
      result: undefined,
      error: '',
      note: '',
      finishedAt: 0,
      timer: null,
    }
    jobs.push(job)
    if (job.timeoutMs > 0) {
      job.timer = setTimeout(() => {
        if (isFinished(job)) return
        job.status = 'failed'
        job.error = 'timeout'
        job.finishedAt = Date.now()
        job.dispatched = false
        job.timer = null
        notifyJob(job)
        log(`[ext/job] 超时 ${job.id} type=${job.type} timeoutMs=${job.timeoutMs}`)
      }, job.timeoutMs)
      try { if (job.timer && typeof job.timer.unref === 'function') job.timer.unref() } catch {}
    }
    prune()
    return job.id
  }

  const getJob = (id) => jobs.find((j) => String(j.id) === String(id)) || null

  const clearFinished = () => {
    for (let i = jobs.length - 1; i >= 0; i--) {
      if (isFinished(jobs[i])) jobs.splice(i, 1)
    }
  }

  const probe = (payload) => new Promise((resolve) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    if (!activeInstances().length) return resolve({ ok: false, error: 'no-extension' })
    const tabId = Number.isInteger(Number(p.tabId)) && p.tabId !== '' && p.tabId !== null && p.tabId !== undefined ? Number(p.tabId) : null
    let settled = false
    const done = (r) => {
      if (settled) return
      settled = true
      clearFinished()
      resolve(r)
    }
    const id = enqueue('probe', {
      tabId,
      args: { tabId },
      timeoutMs: Number(p.timeoutMs) || 20000,
      onUpdate: (job) => {
        if (job.status === 'done') done({ ok: true, result: job.result })
        else if (job.status === 'failed') done({ ok: false, error: job.error || 'probe-failed' })
      },
    })
    if (!id) done({ ok: false, error: 'enqueue-failed' })
  })

  const isAllowedHost = (hostHeader) => {
    if (!hostHeader) return false
    const host = String(hostHeader).toLowerCase()
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`
  }

  const handler = async (req, res) => {
    try {
      // Host 校验：漏掉会导致页面内所有 /ext/* 调用静默失败且服务端无日志
      if (!isAllowedHost(req.headers.host)) {
        sendJson(req, res, 403, { ok: false, error: 'forbidden-host' })
        return
      }

      let url
      try {
        url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
      } catch {
        sendJson(req, res, 400, { ok: false, error: 'bad-request' })
        return
      }

      // 扩展端带 content-type: application/json 的 POST 会触发 CORS 预检
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders(req))
        res.end()
        return
      }

      if (url.pathname === '/ext/status') {
        if (req.method !== 'GET') {
          sendJson(req, res, 405, { ok: false, error: 'method-not-allowed' })
          return
        }
        sendJson(req, res, 200, {
          ok: true,
          product,
          edition,
          appVersion,
          port,
          ...statusSnapshot(),
          endpoints: ['/ext/status', '/ext/hello', '/ext/poll', '/ext/seek', '/ext/web-ask', '/ext/captureLesson', '/ext/captureStatus', '/ext/currentChat', '/ext/job/:id', '/ext/pipeline', '/ext/captureAbort', '/ext/enqueue', '/ext/probe', '/ext/perfRun', '/ext/perfState'],
        })
        return
      }

      // 扩展握手：POST /ext/hello
      if (req.method === 'POST' && url.pathname === '/ext/hello') {
        const body = await readBody(req, HELLO_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        const instanceId = String(b.instanceId || '').trim()
        if (!instanceId) {
          sendJson(req, res, 400, { ok: false, error: 'missing-instance-id' })
          return
        }
        const inst = touchInstance(instanceId, {
          version: b.version,
          pageUrl: b.pageUrl,
          pageTitle: b.pageTitle,
          tabs: b.tabs,
          diag: b.diag,
        })
        log(`[ext/hello] instanceId=${inst.instanceId} version=${inst.version || '-'} page=${(inst.pageTitle || inst.pageUrl || '-').slice(0, 60)} tabs=${inst.tabs.length}`)
        sendJson(req, res, 200, {
          ok: true,
          product,
          edition,
          appVersion,
          port,
          instanceId: inst.instanceId,
          connected: true,
          pollIntervalMs: 2000,
          serverTime: Date.now(),
          endpoints: ['/ext/status', '/ext/hello', '/ext/poll', '/ext/seek', '/ext/web-ask', '/ext/captureLesson', '/ext/captureStatus', '/ext/currentChat', '/ext/job/:id', '/ext/pipeline', '/ext/captureAbort', '/ext/enqueue', '/ext/probe', '/ext/perfRun', '/ext/perfState'],
        })
        return
      }

      // 当前会话 id（扩展网页答疑写回用）
      if (req.method === 'POST' && url.pathname === '/ext/currentChat') {
        try {
          const id = typeof currentChatFn === 'function' ? String(currentChatFn() || '') : ''
          sendJson(req, res, 200, { ok: true, chatId: id })
        } catch (err) {
          sendJson(req, res, 200, { ok: false, chatId: '', error: String((err && err.message) || err) })
        }
        return
      }

      // 通用任务回报：POST /ext/job/:id（body: {id,status:'running'|'done'|'failed',result?,error?,note?}）
      if (req.method === 'POST' && url.pathname.startsWith('/ext/job/')) {
        let id = ''
        try { id = decodeURIComponent(url.pathname.slice('/ext/job/'.length)) } catch { id = url.pathname.slice('/ext/job/'.length) }
        const body = await readBody(req, JOB_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        if (!id && b.id) id = String(b.id)
        const job = getJob(id)
        if (!job) {
          sendJson(req, res, 404, { ok: false, error: 'job-not-found', id })
          return
        }
        const status = String(b.status || '')
        if (status === 'running' || status === 'done' || status === 'failed') {
          job.status = status
          if (b.result !== undefined) job.result = b.result
          if (b.error !== undefined) job.error = String(b.error || '')
          if (b.note !== undefined) job.note = String(b.note || '')
          if (status === 'done' || status === 'failed') {
            job.finishedAt = Date.now()
            if (job.timer) { try { clearTimeout(job.timer) } catch {}; job.timer = null }
          }
          notifyJob(job)
          log(`[ext/job] ${job.id} status=${status}${job.error ? ' error=' + job.error : ''}`)
        }
        sendJson(req, res, 200, { ok: true, id: job.id, status: job.status })
        return
      }

      // 扩展轮询任务：POST /ext/poll（body: { instanceId, ack?: [jobId] }）
      if (req.method === 'POST' && url.pathname === '/ext/poll') {
        const body = await readBody(req, POLL_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        const instanceId = String(b.instanceId || '').trim()
        const inst = instanceId ? touchInstance(instanceId, { pageUrl: b.pageUrl, pageTitle: b.pageTitle }) : null
        if (inst) inst.lastPollAt = Date.now()
        const ackList = Array.isArray(b.ack) ? b.ack : (Array.isArray(b.ackJobIds) ? b.ackJobIds : [])
        if (ackList.length) {
          const ackSet = new Set(ackList.map((x) => String(x)))
          for (let i = jobs.length - 1; i >= 0; i--) {
            if (ackSet.has(String(jobs[i].id))) {
              try { if (jobs[i].timer) clearTimeout(jobs[i].timer) } catch {}
              jobs.splice(i, 1)
            }
          }
        }
        prune()
        const deliver = []
        for (const j of jobs) {
          if (isFinished(j) || j.dispatched) continue
          j.dispatched = true
          deliver.push(publicJob(j))
        }
        if (inst && (deliver.length > 0 || !inst._loggedPoll)) {
          inst._loggedPoll = true
          log(`[ext/poll] instanceId=${inst.instanceId} jobs=${deliver.length} pending=${jobs.filter((j) => !isFinished(j)).length}`)
        }
        sendJson(req, res, 200, {
          ok: true,
          connected: activeInstances().length > 0,
          instanceId: instanceId || '',
          jobs: deliver,
          pollIntervalMs: 2000,
          serverTime: Date.now(),
        })
        return
      }

      // 应用时间戳跳转：POST /ext/seek（body: { sec, source? }）→ 入队等待扩展轮询执行
      if (req.method === 'POST' && url.pathname === '/ext/seek') {
        const body = await readBody(req, SEEK_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        const sec = Number(b.sec)
        if (!Number.isFinite(sec) || sec < 0) {
          sendJson(req, res, 400, { ok: false, error: 'bad-sec' })
          return
        }
        const active = activeInstances()
        if (!active.length) {
          sendJson(req, res, 503, { ok: false, error: 'no-extension' })
          return
        }
        const jobId = enqueue('seek', {
          tabId: null,
          args: { sec: Math.floor(sec) },
          sec: Math.floor(sec),
          source: String(b.source || 'app').slice(0, 40),
          timeoutMs: 0,
        })
        log(`[ext/seek] 入队 sec=${Math.floor(sec)} job=${jobId} pending=${jobs.filter((j) => !isFinished(j)).length}`)
        sendJson(req, res, 200, {
          ok: true,
          queued: true,
          jobId,
          pendingJobs: jobs.filter((j) => !isFinished(j)).length,
          connectedCount: active.length,
          serverTime: Date.now(),
        })
        return
      }

      // 扩展请求下载转码：POST /ext/captureLesson（扩展 background.js:757 调用）
      if (req.method === 'POST' && url.pathname === '/ext/captureLesson') {
        const body = await readBody(req, 64 * 1024)
        if (typeof captureHandler !== 'function') {
          sendJson(req, res, 503, { ok: false, error: 'no-app', message: '应用未就绪（captureHandler 未注册）' })
          return
        }
        // 第102轮（§4）：首次转码（含扩展下载转写）前必须已有有效性能测试结果
        if (perfStateFn) {
          try {
            const st = await perfStateFn()
            if (st && st.needTest === true) {
              sendJson(req, res, 200, { ok: false, error: 'perf-test-required', needTest: true, message: '首次使用请先完成一次性能测试：在应用中开始任意转码，或调用扩展接口 /ext/perfRun' })
              return
            }
          } catch {}
        }
        try {
          const out = await captureHandler({ body: body && typeof body === 'object' ? body : {} })
          sendJson(req, res, (out && out.status) || 200, (out && out.payload) || { ok: true })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: 'capture-exception', message: String((err && err.message) || err) })
        }
        return
      }

      // 唤醒已有窗口（副实例 → 主实例，与原版 extserver /app/show 对齐）
      if (req.method === 'POST' && url.pathname === '/app/show') {
        if (typeof showFn !== 'function') {
          sendJson(req, res, 503, { ok: false, error: 'no-show-handler' })
          return
        }
        try {
          showFn()
          sendJson(req, res, 200, { ok: true })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 扩展下载任务状态查询：GET/POST /ext/captureStatus?jobId=… 或 {jobId,chapterId}
      if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/ext/captureStatus') {
        let q = {}
        if (req.method === 'GET') {
          q = { jobId: url.searchParams.get('jobId') || '', chapterId: url.searchParams.get('chapterId') || '' }
        } else {
          const body = await readBody(req, SEEK_BODY_LIMIT)
          q = body && typeof body === 'object' ? body : {}
        }
        if (typeof captureStatusFn !== 'function') {
          sendJson(req, res, 503, { ok: false, error: 'no-app', message: 'captureStatus 未注册' })
          return
        }
        try {
          const task = captureStatusFn({ jobId: String(q.jobId || ''), chapterId: String(q.chapterId || '') })
          sendJson(req, res, 200, { ok: true, found: Boolean(task), task: task || null, serverTime: Date.now() })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 三级流水线控制：POST /ext/pipeline（action: status | cancel | begin | end）
      if (req.method === 'POST' && url.pathname === '/ext/pipeline') {
        const body = await readBody(req, SEEK_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        if (!pipelineObj) {
          sendJson(req, res, 503, { ok: false, error: 'no-app', message: 'pipelineHandler 未注册' })
          return
        }
        const action = String(b.action || 'status')
        try {
          if (action === 'cancel') {
            const out = typeof pipelineObj.cancel === 'function' ? pipelineObj.cancel(String(b.reason || 'ext-cancel')) : { ok: true, canceled: 0 }
            sendJson(req, res, 200, { ok: true, action, ...(out && typeof out === 'object' ? out : {}) })
            return
          }
          const st = typeof pipelineObj.state === 'function' ? pipelineObj.state() : null
          const tasks = typeof captureTasksFn === 'function' ? captureTasksFn() : (typeof pipelineObj.tasks === 'function' ? pipelineObj.tasks() : undefined)
          sendJson(req, res, 200, { ok: true, action, state: st, ...(st && typeof st === 'object' ? st : {}), ...(tasks !== undefined ? { tasks } : {}) })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 扩展端网页答疑：POST /ext/web-ask（契约 §3.15.1）
      if (req.method === 'POST' && url.pathname === '/ext/web-ask') {
        const body = await readBody(req, WEB_ASK_BODY_LIMIT)
        const out = await dispatchWebAskRequest(body, { webAskHandler: handlerFn, log })
        sendJson(req, res, out.status, out.json)
        return
      }

      // 取消指定抓取任务：POST /ext/captureAbort（规格 5.10.4）
      if (req.method === 'POST' && url.pathname === '/ext/captureAbort') {
        const body = await readBody(req, SEEK_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        try {
          if (captureAbortFn) {
            const out = await captureAbortFn(b)
            sendJson(req, res, 200, { ok: true, ...(out && typeof out === 'object' ? out : { canceled: Boolean(out) }) })
            return
          }
          if (pipelineObj && typeof pipelineObj.cancel === 'function') {
            const out = pipelineObj.cancel(String(b.reason || 'ext-capture-abort'))
            sendJson(req, res, 200, { ok: true, ...(out && typeof out === 'object' ? out : {}) })
            return
          }
          sendJson(req, res, 200, { ok: true, canceled: 0, note: 'no-abort-handler' })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 入队抓取任务：POST /ext/enqueue（规格 5.10.4）
      if (req.method === 'POST' && url.pathname === '/ext/enqueue') {
        const body = await readBody(req, JOB_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        try {
          const type = String(b.type || 'capture')
          const tabId = b.tabId === undefined || b.tabId === null ? null : b.tabId
          const jobId = enqueue(type, { tabId, args: b.args && typeof b.args === 'object' ? b.args : b, timeoutMs: Number(b.timeoutMs) || 0 })
          sendJson(req, res, 200, { ok: true, jobId, type, pendingJobs: jobs.filter((j) => !isFinished(j)).length })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 页面探测：POST /ext/probe（规格 5.10.4）
      if (req.method === 'POST' && url.pathname === '/ext/probe') {
        const body = await readBody(req, SEEK_BODY_LIMIT)
        const out = await probe(body && typeof body === 'object' ? body : {})
        sendJson(req, res, 200, out)
        return
      }

      // 性能测试触发：POST /ext/perfRun（规格 5.10.4）
      if (req.method === 'POST' && url.pathname === '/ext/perfRun') {
        const body = await readBody(req, SEEK_BODY_LIMIT)
        const b = body && typeof body === 'object' ? body : {}
        try {
          if (!perfRunFn) {
            sendJson(req, res, 200, { ok: false, error: 'no-perf-runner' })
            return
          }
          const out = await perfRunFn(b)
          sendJson(req, res, 200, { ok: true, ...(out && typeof out === 'object' ? out : { result: out }) })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      // 性能测试状态：GET|POST /ext/perfState（规格 5.10.4）
      if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/ext/perfState') {
        try {
          const st = perfStateFn ? await perfStateFn() : null
          sendJson(req, res, 200, { ok: true, state: st || null, serverTime: Date.now() })
        } catch (err) {
          sendJson(req, res, 500, { ok: false, error: String((err && err.message) || err) })
        }
        return
      }

      sendJson(req, res, 404, { ok: false, error: 'not-found' })
    } catch (err) {
      log(`处理请求失败: ${err && err.stack ? err.stack : err}`)
      sendJson(req, res, 500, { ok: false, error: 'internal-error' })
    }
  }

  // 探测成功的 server 就地复用，绝不 close 后重新 listen
  let server
  let reused = false
  if (existingServer && existingServer.listening) {
    server = existingServer
    reused = true
    server.on('request', handler)
    log(`复用已监听的本地服务 127.0.0.1:${port}`)
  } else {
    server = existingServer || http.createServer()
    server.on('request', handler)
    if (!server.listening) server.listen(port, '127.0.0.1')
  }

  return {
    port,
    server,
    reused,
    // 与原版 extserver 对齐：创建后仍可补注入 / 替换 webAsk 处理器
    setWebAskHandler(fn) {
      handlerFn = typeof fn === 'function' ? fn : null
    },
    hasWebAskHandler: () => typeof handlerFn === 'function',
    setCaptureHandler(fn) {
      captureHandler = typeof fn === 'function' ? fn : null
    },
    hasCaptureHandler: () => typeof captureHandler === 'function',
    setCurrentChatGetter(fn) {
      currentChatFn = typeof fn === 'function' ? fn : null
    },
    setShowHandler(fn) {
      showFn = typeof fn === 'function' ? fn : null
    },
    setPipelineHandler(obj) {
      pipelineObj = obj && typeof obj === 'object' ? obj : null
    },
    setCaptureAbortHandler(fn) {
      captureAbortFn = typeof fn === 'function' ? fn : null
    },
    setPerfRunner(fn, stateFn) {
      perfRunFn = typeof fn === 'function' ? fn : null
      if (stateFn !== undefined) perfStateFn = typeof stateFn === 'function' ? stateFn : null
    },
    // 通用任务队列（B01 扩展通用任务 RPC 协议）
    enqueue,
    getJob,
    state: () => ({ lastHello: statusSnapshot().lastHello, jobs: jobs.map((j) => ({
      id: j.id, type: j.type, tabId: j.tabId, args: j.args, sec: j.sec, source: j.source,
      status: j.status, dispatched: j.dispatched, at: j.at, result: j.result, error: j.error, note: j.note, finishedAt: j.finishedAt,
    })) }),
    clearFinished,
    probe,
    // 供主进程/测试读取扩展连接与任务队列状态（不改变现有接口）
    getStatus: () => statusSnapshot(),
    enqueueSeek(sec, source) {
      const n = Number(sec)
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'bad-sec' }
      if (!activeInstances().length) return { ok: false, error: 'no-extension' }
      const jobId = enqueue('seek', {
        tabId: null,
        args: { sec: Math.floor(n) },
        sec: Math.floor(n),
        source: String(source || 'app').slice(0, 40),
        timeoutMs: 0,
      })
      return { ok: true, jobId, pendingJobs: jobs.filter((j) => !isFinished(j)).length }
    },
  }
}

module.exports = { DEFAULT_PORT, createExtServer }
