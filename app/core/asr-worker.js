'use strict'

// SenseVoice 常驻转写进程：tools/transcribe.py --serve 单例 + 串行队列 + 空闲自动退出。
// 模型只加载一次；进程不可用/忙且参数不一致时返回 fallback 标记，由调用方回退单次进程。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const paths = require('./paths')

const IDLE_EXIT_MS = 5 * 60 * 1000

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

const state = {
  proc: null,
  ready: false,
  starting: null,
  queue: [],
  current: null,
  idleTimer: null,
  buf: '',
  lastErr: '',
  device: '',
  speed: '',
}

// 从设置读取 GPU 档位 / 加速档位；gpu → dml，cpu → cpu，auto → auto
function readAsrConfig(opts = {}) {
  let speed = 'balanced'
  let device = 'auto'
  try {
    const s = require('./settings').getAll() || {}
    if (['performance', 'balanced', 'quiet'].includes(String(s.transSpeed))) speed = String(s.transSpeed)
    const mode = ['auto', 'gpu', 'cpu'].includes(String(s.accelMode)) ? String(s.accelMode) : 'auto'
    device = mode === 'gpu' ? 'dml' : mode === 'cpu' ? 'cpu' : 'auto'
  } catch {}
  return {
    speed: opts.speed || speed,
    device: opts.device || device,
  }
}

function clearIdle() { if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null } }
function scheduleIdle() {
  clearIdle()
  if (!state.proc || state.current || state.queue.length) return
  state.idleTimer = setTimeout(() => { shutdown('idle') }, IDLE_EXIT_MS)
  try { state.idleTimer.unref && state.idleTimer.unref() } catch {}
}

function failAll(err) {
  const msg = String((err && err.message) || err || '常驻转写进程不可用')
  state.lastErr = msg
  if (state.current) fin(state.current, { ok: false, fallback: true, error: msg })
  state.current = null
  while (state.queue.length) fin(state.queue.shift(), { ok: false, fallback: true, error: msg })
  state.ready = false
  state.proc = null
  state.starting = null
  clearIdle()
}

function fin(job, res) {
  if (!job || job.done) return
  job.done = true
  try { if (job.timer) clearTimeout(job.timer) } catch {}
  try { if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort) } catch {}
  job.resolve(res)
}

function handleStdoutLine(line) {
  const s = String(line || '').trim()
  if (!s) return
  let msg = null
  if (s.startsWith('{')) { try { msg = JSON.parse(s) } catch {} }
  if (!msg) return
  if (msg.ready) { state.ready = true; return }
  if (msg.fatal) { failAll(msg.error || '模型预加载失败'); return }
  if (state.current) {
    const job = state.current
    state.current = null
    if (job.signal && job.signal.aborted) fin(job, { ok: false, canceled: true, error: 'canceled' })
    else fin(job, msg)
    pump()
    scheduleIdle()
  }
}

function spawnWorker(config) {
  const cfg = config && typeof config === 'object' ? config : readAsrConfig()
  const tools = toolsDir()
  const py = [path.join(tools, 'pyenv', 'Scripts', 'python.exe'), path.join(tools, 'pyenv', 'python.exe')].find((c) => { try { return fs.existsSync(c) } catch { return false } }) || path.join(tools, 'pyenv', 'Scripts', 'python.exe')
  const script = path.join(tools, 'transcribe.py')
  const svDir = path.join(tools, 'models', 'sensevoice-small')
  if (!fs.existsSync(py) || !fs.existsSync(script)) return Promise.reject(new Error('缺少语音转写运行环境或 transcribe.py，请在「设置 → 其他设置 → 安装 / 修复转写环境」配置系统环境'))
  const dummyOut = path.join(os.tmpdir(), `sb-asr-ready-${process.pid}.json`)
  const args = [script, '--serve', '--out', dummyOut, '--language', 'auto', '--device', cfg.device || 'auto', '--speed', cfg.speed || 'balanced']
  if (fs.existsSync(svDir)) args.push('--sensevoice-dir', svDir)
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    STUDY_TOOLS: tools,
    PYTHONPATH: [path.join(tools, 'vendor', 'knf'), path.join(tools, 'vendor', 'ortdml'), tools, process.env.PYTHONPATH || ''].filter(Boolean).join(path.delimiter),
  }
  const child = spawn(py, args, { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] })
  state.proc = child
  state.ready = false
  state.buf = ''
  state.device = cfg.device || 'auto'
  state.speed = cfg.speed || 'balanced'
  return new Promise((resolve, reject) => {
    let settled = false
    const okTimer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('常驻转写进程就绪超时')) } }, 120000)
    const checkReady = () => {
      if (!settled && state.ready) { settled = true; clearTimeout(okTimer); resolve(child) }
    }
    const origLine = handleStdoutLine
    state._readyResolve = checkReady
    child.stdout.on('data', (d) => {
      state.buf += String(d)
      let idx
      while ((idx = state.buf.indexOf('\n')) >= 0) {
        const line = state.buf.slice(0, idx)
        state.buf = state.buf.slice(idx + 1)
        origLine(line)
        checkReady()
      }
    })
    child.stderr.on('data', (d) => { state.lastErr = (state.lastErr + String(d)).slice(-1000) })
    child.on('error', (e) => { clearTimeout(okTimer); if (!settled) { settled = true; reject(e) } failAll(e) })
    child.on('close', (code) => {
      if (!settled) { settled = true; clearTimeout(okTimer); reject(new Error(`常驻转写进程提前退出 code=${code}`)) }
      if (state.proc === child) failAll(new Error(`常驻转写进程已退出 code=${code}`))
    })
  })
}

async function ensureWorker(config) {
  const cfg = config && typeof config === 'object' ? config : readAsrConfig()
  if (state.proc && state.ready && state.device === (cfg.device || 'auto') && state.speed === (cfg.speed || 'balanced')) return state.proc
  if (state.starting) return state.starting
  state.starting = spawnWorker(cfg).then((c) => { state.starting = null; return c }).catch((e) => { state.starting = null; throw e })
  return state.starting
}

function pump() {
  if (state.current || !state.queue.length || !state.proc || !state.ready) return
  const job = state.queue.shift()
  state.current = job
  clearIdle()
  try {
    state.proc.stdin.write(JSON.stringify({ media: job.mediaPath, out: job.outPath, language: job.language || 'auto' }) + '\n')
  } catch (e) {
    state.current = null
    fin(job, { ok: false, fallback: true, error: String((e && e.message) || e) })
    pump()
  }
}

async function transcribeViaWorker(mediaPath, opts = {}) {
  const cfg = readAsrConfig(opts)
  // 设置里的 GPU / 速度档位变化时重启常驻进程，保证新参数真实生效
  if (state.proc && state.ready && (state.device !== cfg.device || state.speed !== cfg.speed)) {
    try { await shutdown('config-changed') } catch {}
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-asr-'))
  const outPath = path.join(tmpDir, 'result.json')
  const job = {
    mediaPath, outPath, language: opts.language || 'auto', done: false,
    signal: opts.signal || null, timer: null,
  }
  const promise = new Promise((resolve) => { job.resolve = resolve })
  if (opts.signal) {
    job.onAbort = () => {
      if (job.done) return
      if (state.current === job) { try { shutdown('cancel') } catch {} }
      fin(job, { ok: false, canceled: true, error: 'canceled' })
    }
    if (opts.signal.aborted) { job.onAbort(); return finish(); }
    opts.signal.addEventListener('abort', job.onAbort, { once: true })
  }
  job.timer = setTimeout(() => { fin(job, { ok: false, fallback: true, error: '常驻转写超时' }); if (state.current === job) shutdown('timeout') }, Number(opts.timeoutMs) || 30 * 60000)
  function finish() {
    return promise.then((msg) => {
      if (msg && msg.ok) {
        let payload = null
        try { payload = JSON.parse(fs.readFileSync(outPath, 'utf8')) } catch {}
        const segments = payload && Array.isArray(payload.segments) ? payload.segments : []
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
        return { ok: true, segments: segments.length, chars: Number(msg.chars) || 0, text: (payload && payload.text) || '', segmentList: segments, duration: Number(msg.duration) || (payload && payload.duration) || 0, elapsed: msg.elapsed || 0, language: msg.language || '', engine: 'sensevoice-worker' }
      }
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
      return msg || { ok: false, fallback: true, error: '常驻转写无响应' }
    })
  }
  try {
    await ensureWorker(cfg)
  } catch (e) {
    fin(job, { ok: false, fallback: true, error: String((e && e.message) || e) })
    return finish()
  }
  state.queue.push(job)
  pump()
  return finish()
}

function shutdown(reason) {
  clearIdle()
  const child = state.proc
  state.proc = null
  state.ready = false
  state.starting = null
  failAll(new Error(`常驻转写进程关闭(${reason || 'shutdown'})`))
  if (!child) return Promise.resolve({ ok: true })
  return new Promise((resolve) => {
    let done = false
    const finish = () => { if (!done) { done = true; resolve({ ok: true }) } }
    try { child.stdin.write(JSON.stringify({ cmd: 'exit' }) + '\n') } catch {}
    setTimeout(() => { try { child.kill() } catch {}; finish() }, 600)
    child.once('close', finish)
  })
}

module.exports = { transcribeViaWorker, shutdown, _internal: { ensureWorker, state } }
