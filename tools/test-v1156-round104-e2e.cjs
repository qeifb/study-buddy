'use strict'

// 第104轮（v1.15.6）真实鼠标 + 真实节奏隔离真机验收（§18 强制）：
//  - 所有点击/输入/滚轮/键盘均通过 Windows 真实桌面输入（SetCursorPos + mouse_event + SendKeys，tools/real-mouse-104.ps1）
//  - CDP 仅用于读取 DOM 状态 / 计算控件坐标 / 收集 console 异常 / 辅助截图（不用于点击、不用于改状态）
//  - 每次操作间隔 320–650ms（真实用户节奏），异步等待基于可见状态
//  - 隔离 HOME（复制真实 data 只读）与隔离 tools（junction），不写真实 C:\Study\data
// 覆盖：§11 欢迎页 / §10 问候不联网 / §17 设置页转写环境+弹窗5项 / §13 功能按钮 3 轮开关不崩溃 / §14 待转码列表并入虚线框 / §12+§15 日志卡堆叠+12行滚动+计时器
// 运行：node tools/test-v1156-round104-e2e.cjs
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const REAL_TOOLS = path.join(ROOT, 'tools')
const EVID = path.join(ROOT, 'evidence', '104-v1156')
const SHOTS = path.join(EVID, 'shots')
const TMP = path.join(ROOT, 'tmp-test')
const HOME = path.join(TMP, 'home-104-e2e')
const TOOLS = path.join(TMP, 'tools-104')
const MEDIA_DIR = path.join(TMP, 'media-104')
const PS1 = path.join(ROOT, 'tools', 'real-mouse-104.ps1')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = 39841
const CDP_PORT = 9511
const PROVIDER_PORT = 39842

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1))
let pass = 0
let fail = 0
const results = []
const mouseLog = []
function check(name, cond, detail) {
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 700)) }
}
async function section(name, fn) {
  console.log('\n--- ' + name + ' ---')
  try { await fn() } catch (e) {
    fail++
    const d = String((e && e.stack) || e).slice(0, 1200)
    results.push({ name: 'SECTION ' + name, ok: false, detail: d })
    console.log('FAIL  SECTION ' + name + ' — ' + d.slice(0, 600))
  }
}

const getJson = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d }); res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } }) })
  req.on('error', reject); req.setTimeout(2500, () => { req.destroy(); reject(new Error('timeout')) })
})

async function attachCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  const errs = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); return }
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; errs.push((d.exception && d.exception.description) || d.text || 'exception') }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errs.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
  }
  const send = (method, params) => new Promise((resolve, reject) => {
    const i = ++id
    pending.set(i, { resolve, reject: (e) => reject(new Error(String((e && e.message) || e) + ' @' + method)) })
    ws.send(JSON.stringify({ id: i, method, params: params || {} }))
  })
  await send('Runtime.enable'); await send('Page.enable')
  const ev = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 30000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; throw new Error('eval failed: ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text)) }
    return r.result ? r.result.value : undefined
  }
  return { ev, errs, send, close: async () => { try { ws.close() } catch {} } }
}

async function waitFor(app, expr, timeoutMs = 10000, interval = 220) {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeoutMs) {
    try { last = await app.ev(expr) } catch (e) { last = undefined }
    if (last) return last
    await sleep(interval)
  }
  return last
}

/* ---------- 真实桌面输入（PowerShell Win32） ---------- */
let appPid = 0
function psRun(args, timeout = 30000) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args], { encoding: 'utf8', timeout })
  const out = String((r.stdout || '') + '\n' + (r.stderr || '')).trim()
  const lines = out.split(/\r?\n/).filter((l) => l.trim().startsWith('{'))
  let json = null
  for (let i = lines.length - 1; i >= 0; i--) { try { json = JSON.parse(lines[i]); break } catch {} }
  return json || { ok: false, raw: out.slice(0, 300) }
}
const rmInfo = () => psRun(['-Action', 'info', '-ProcId', String(appPid)])
const rmFocus = () => psRun(['-Action', 'focus', '-ProcId', String(appPid)])
const rmClick = (X, Y) => psRun(['-Action', 'click', '-ProcId', String(appPid), '-X', String(X), '-Y', String(Y)])
const rmRightClick = (X, Y) => psRun(['-Action', 'rightclick', '-ProcId', String(appPid), '-X', String(X), '-Y', String(Y)])
const rmMove = (X, Y) => psRun(['-Action', 'move', '-ProcId', String(appPid), '-X', String(X), '-Y', String(Y)])
const rmWheel = (X, Y, W) => psRun(['-Action', 'wheel', '-ProcId', String(appPid), '-X', String(X), '-Y', String(Y), '-Wheel', String(W)])
const rmKey = (t) => psRun(['-Action', 'key', '-ProcId', String(appPid), '-Text', t])
const rmPaste = (t) => psRun(['-Action', 'paste', '-ProcId', String(appPid), '-Text', t])
const rmRawPaste = (t) => psRun(['-Action', 'rawpaste', '-Text', t])
const rmRawKey = (t) => psRun(['-Action', 'rawkey', '-Text', t])
const rmShot = (name) => { fs.mkdirSync(SHOTS, { recursive: true }); return psRun(['-Action', 'shot', '-ProcId', String(appPid), '-Out', path.join(SHOTS, name)]) }

let scaleX = 1
let scaleY = 1
let app = null

async function syncScale() {
  const info = rmInfo()
  const win = await app.ev(`({ iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, title: document.title })`)
  if (info && info.ok && info.metrics && win.iw > 0) {
    scaleX = info.metrics.clientW / win.iw
    scaleY = info.metrics.clientH / win.ih
  }
  return { info, win, scaleX, scaleY }
}

async function rectOf(sel, timeout = 8000) {
  const r = await waitFor(app, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const rc = el.getBoundingClientRect(); const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || rc.width < 1 || rc.height < 1) return null; if (el.closest('[hidden]')) return null; return { x: rc.left + rc.width / 2, y: rc.top + rc.height / 2, w: rc.width, h: rc.height, left: rc.left, top: rc.top } })()`, timeout, 120)
  return r || null
}

async function realClick(sel, label, opts) {
  const o = opts || {}
  const rc = await rectOf(sel, o.timeout || 8000)
  if (!rc) {
    mouseLog.push({ action: 'click', target: label || sel, ok: false, reason: 'not-visible' })
    throw new Error('realClick 目标不可见: ' + (label || sel))
  }
  await rmFocus()
  await sleep(rand(80, 160))
  const X = Math.round(rc.x * scaleX)
  const Y = Math.round(rc.y * scaleY)
  const r = rmClick(X, Y)
  await sleep(rand(o.settleMin || 360, o.settleMax || 680))
  mouseLog.push({ action: 'click', target: label || sel, sel, x: X, y: Y, ok: Boolean(r && r.ok) })
  if (!r || !r.ok) throw new Error('真实鼠标点击失败: ' + (r && r.error))
  return r
}

async function realAt(cssX, cssY, label, opts) {
  const o = opts || {}
  await rmFocus()
  await sleep(rand(70, 140))
  const r = rmClick(Math.round(cssX * scaleX), Math.round(cssY * scaleY))
  await sleep(rand(o.settleMin || 320, o.settleMax || 600))
  mouseLog.push({ action: 'click-xy', target: label, x: Math.round(cssX * scaleX), y: Math.round(cssY * scaleY), ok: Boolean(r && r.ok) })
  return r
}

async function realRightAt(cssX, cssY, label) {
  await rmFocus()
  await sleep(rand(70, 140))
  const r = rmRightClick(Math.round(cssX * scaleX), Math.round(cssY * scaleY))
  await sleep(rand(450, 700))
  mouseLog.push({ action: 'rightclick-xy', target: label, ok: Boolean(r && r.ok) })
  return r
}

async function allMasksClean() {
  return await app.ev(`(() => {
    const list = [...document.querySelectorAll('.modal-mask')]
    const open = list.filter((m) => !m.hidden && getComputedStyle(m).display !== 'none')
    const visible = list.filter((m) => { const cs = getComputedStyle(m); if (cs.display === 'none' || cs.visibility === 'hidden') return false; return parseFloat(cs.opacity || '1') > 0.01 })
    return { total: list.length, open: open.map((m) => m.id), visible: visible.map((m) => m.id) }
  })()`)
}

async function waitMaskOpen(id, timeout = 8000) {
  return await waitFor(app, `(() => { const m = document.getElementById(${JSON.stringify(id)}); if (!m || m.hidden) return false; const cs = getComputedStyle(m); return cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.95 })()`, timeout, 140)
}

async function waitMasksClosed(timeout = 6000) {
  return await waitFor(app, `(() => { const m = document.getElementById('modal-unsaved'); if (m && !m.hidden) return false; return [...document.querySelectorAll('.modal-mask')].every((x) => x.hidden && getComputedStyle(x).display === 'none') })()`, timeout, 160)
}

/* ---------- 假模型上游（本地 127.0.0.1） ---------- */
let providerServer = null
const providerRequests = []
const GREETING_REPLY = '你好！我是学伴答疑，很高兴见到你。可以点下方「学习工具」或直接输入问题。'
function startProvider() {
  return new Promise((resolve) => {
    providerServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        providerRequests.push({ url: req.url, body: body.slice(0, 20000), at: Date.now() })
        if (String(req.url).includes('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'qwen-vl-plus' }, { id: 'deepseek-v4.1-flash' }] }))
          return
        }
        let parsed = {}
        try { parsed = JSON.parse(body || '{}') } catch {}
        if (parsed && parsed.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ choices: [{ message: { content: '（连接/识图测试）可用' } }] }))
          return
        }
        const text = GREETING_REPLY
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        for (let i = 0; i < text.length; i += 8) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 8) }, finish_reason: null }] }) + '\n\n')
        }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    providerServer.listen(PROVIDER_PORT, '127.0.0.1', () => resolve())
  })
}

function makeTools(dest) {
  try { fs.rmSync(dest, { recursive: true, force: true }) } catch {}
  fs.mkdirSync(dest, { recursive: true })
  for (const dir of ['pyenv', 'vendor', 'models']) {
    const src = path.join(REAL_TOOLS, dir)
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dest, dir), 'junction')
  }
  for (const n of ['transcribe.py', 'download-model.py', 'perf-bench.py', 'perf-speech-120s.wav']) {
    const src = path.join(REAL_TOOLS, n)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, n))
  }
  for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']) {
    const src = path.join(REAL_TOOLS, n)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, n))
  }
}

function prepare() {
  fs.mkdirSync(TMP, { recursive: true })
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch {}
  fs.mkdirSync(HOME, { recursive: true })
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  const DATA = path.join(HOME, 'data')
  const settings = {
    apiKey: 'sk-fake-104-local', keyEnc: false,
    baseUrl: `http://127.0.0.1:${PROVIDER_PORT}/v1`,
    model: 'qwen-vl-plus', model2: 'deepseek-v4.1-flash', model3: '',
    aiMode: 'standard', accelMode: 'auto', transSpeed: 'balanced', downloadEngine: 'auto',
    totalCheckEvery: 0, profile: {}, systemPrompt: '', perfTestedAt: '', perfResult: null,
  }
  fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')

  // 夹具会话：日志卡（旧格式大量平铺步骤，需折叠/滚动）+ 计时器（running 步骤按秒计时）
  const chatsFile = path.join(DATA, 'chats.json')
  let cj = { version: 1, chats: [] }
  try { cj = JSON.parse(fs.readFileSync(chatsFile, 'utf8')) } catch {}
  const now = Date.now()
  const steps = []
  let seq = 0
  const push = (key, text, extra) => { seq++; steps.push(Object.assign({ key, text, kind: '', running: false, seq }, extra || {})) }
  push('start', '开始转成文字：显卡日报.mp4 等 8 个文件')
  for (let i = 1; i <= 8; i++) push('download-start', `download-start · download：显卡日报-第${i}期.mp4`)
  for (let i = 1; i <= 8; i++) push('download-done', `download-done · download：显卡日报-第${i}期.mp4`)
  for (let i = 1; i <= 3; i++) push('transcode-start', `transcode-start · transcribe：显卡日报-第${i}期.mp4`)
  push('transcribe', '正在转写音频（SenseVoice · 设备 dml · 档位 balanced）…')
  push('transcribe', '[transcribe] SenseVoice | 加载模型')
  for (let i = 1; i <= 14; i++) push('adjudicate-progress', `AI 裁定 ${i}/14：接受 ${i} 处 / 保留原文 0 处`)
  push('verify-search', '正在联网查证这 22 个专有名词的权威写法…')
  for (let i = 1; i <= 3; i++) push('verify-search', `已核对 ${i}/3 批…`)
  for (let i = 1; i <= 16; i++) push('frame-extract', `画面识别完成：第 ${i} 组成功 1/1 帧`)
  push('verify-done', '日志已保存到 C:\\Study\\data\\log\\英伟达显卡美亚销量暴跌超过70%｜显卡日报11月13日.md')
  const logCardChat = {
    id: 'rcpt-logcard-0104-0000-0000-000000000104', title: '日志卡测试-104', titleAuto: false, lesson: null, projectId: null,
    messages: [
      { role: 'user', content: '转码日志测试', at: now - 600000 },
      { role: 'assistant', kind: 'media-transcribe', at: now - 590000, title: '英伟达显卡美亚销量暴跌超过70%｜显卡日报11月13日', file: 'C:\\Study\\data\\log\\英伟达显卡美亚销量暴跌超过70%｜显卡日报11月13日.md', steps, content: '' },
    ],
    createdAt: now - 700000, updatedAt: now + 200000,
  }
  const timerChat = {
    id: 'rcpt-timer-0104-0000-0000-000000000104', title: '计时器测试-104', titleAuto: false, lesson: null, projectId: null,
    messages: [
      { role: 'user', content: '计时器日志测试', at: now - 500000 },
      { role: 'assistant', kind: 'media-transcribe', at: now - 490000, title: '计时器测试视频', file: '', steps: [{ key: 'frame-extract', text: '正在从视频画面提取文字证据…', kind: '', running: true, seq: 1, startedAt: now - 2000 }], content: '' },
    ],
    createdAt: now - 600000, updatedAt: now + 100000,
  }
  cj.chats = [logCardChat, timerChat].concat(Array.isArray(cj.chats) ? cj.chats : [])
  fs.writeFileSync(chatsFile, JSON.stringify(cj, null, 2), 'utf8')

  // 供真实文件选择框选择的 4 个文件（内容无关，不点开始转码）
  fs.rmSync(MEDIA_DIR, { recursive: true, force: true })
  fs.mkdirSync(MEDIA_DIR, { recursive: true })
  for (const n of ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4']) fs.writeFileSync(path.join(MEDIA_DIR, n), Buffer.alloc(2048, 1))
  makeTools(TOOLS)
}

async function launch() {
  const env = Object.assign({}, process.env, {
    STUDY_BUDDY_HOME: HOME, STUDY_BUDDY_TOOLS_DIR: TOOLS, STUDY_BUDDY_PORT: String(PORT), STUDY_BUDDY_NO_DEMO_LOGS: '1',
  })
  const child = spawn(ELECTRON, [APP, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(HOME, 'runtime-cdp-' + CDP_PORT)}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  appPid = child.pid
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 160; i++) {
    try { const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`); target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || '')); if (target && target.webSocketDebuggerUrl) break } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target: ' + logs.slice(-400)) }
  const a = await attachCdp(target.webSocketDebuggerUrl)
  a.child = child
  a.logs = () => logs
  a.closeRaw = async () => { try { child.kill() } catch {}; try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}; await sleep(700) }
  await waitFor(a, `!!(window.studyBuddy && ((document.getElementById('side-ver') || {}).textContent || '').trim().length > 1)`, 35000)
  await sleep(1200)
  return a
}

function readAppLog() { try { return fs.readFileSync(path.join(HOME, 'data', 'app.log'), 'utf8') } catch { return '' } }

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  fs.mkdirSync(EVID, { recursive: true })
  prepare()
  await startProvider()
  app = await launch()
  const ev = app.ev
  const realSettingsBefore = (() => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
  const logBaseline = (() => { try { return fs.statSync(path.join(HOME, 'data', 'app.log')).size } catch { return 0 } })()
  try {
    const sc = await syncScale()
    await rmFocus()
    await sleep(400)
    // 真实鼠标点击窗口内容区使其真正置前（SetForegroundWindow 受前台锁限制时，真实点击可激活窗口）
    await realAt(Math.round(sc.win.iw * 0.55), 14, '窗口标题/顶部空白处激活窗口', { settleMin: 400, settleMax: 600 })
    await sleep(300)
    const info = rmInfo()
    check('真机：应用窗口真实可见且已置前（真实点击激活后）', info && info.ok && info.visible === true && info.foreground === true, info)
    check('真机：版本 v1.15.6 侧栏可见', /v?1\.15\.6/.test(await ev(`((document.getElementById('side-ver') || {}).textContent || '').trim()`)))
    check('真机：窗口客户区与 DOM 尺寸映射一致（真实鼠标坐标换算）', sc.scaleX > 0.5 && sc.scaleX < 4 && Math.abs(sc.info.metrics.clientW / sc.win.iw - sc.scaleX) < 0.05, { scaleX, scaleY, metrics: sc.info.metrics, win: sc.win })

    /* ================= §11 / §10 欢迎页 + 问候不联网 ================= */
    await section('§11/§10 真实鼠标：新对话欢迎页 + 真实输入「你好」不联网', async () => {
      await rmShot('00-before.png')
      await realClick('#btn-new', '开启新对话', { settleMin: 500, settleMax: 800 })
      const heroOpen = await waitFor(app, `(() => { const h = document.getElementById('hero'); return h && !h.hidden && getComputedStyle(h).display !== 'none' })()`, 8000)
      await sleep(500)
      const hero = await ev(`(() => {
        const h = document.getElementById('hero'); const big = h.querySelector('.big'); const hint = h.querySelector('.hint')
        const bs = big ? getComputedStyle(big) : null; const hs = hint ? getComputedStyle(hint) : null
        return { visible: !!h && !h.hidden && getComputedStyle(h).display !== 'none', bigText: big ? big.innerText.trim() : '', hasBotIcon: !!(big && big.querySelector('svg')), bigFont: bs ? bs.fontSize : '', bigWeight: bs ? bs.fontWeight : '', hintText: hint ? hint.innerText.trim() : '', hintFont: hs ? hs.fontSize : '', hintColor: hs ? hs.color : '', hintLH: hs ? hs.lineHeight : '' }
      })()`)
      await rmShot('01-hero-welcome.png')
      check('§11 新对话空态：欢迎页可见（bot 图标 + 「你好，我能帮什么忙？」）', heroOpen === true && hero.visible && /你好，我能帮什么忙/.test(hero.bigText) && hero.hasBotIcon === true, hero)
      check('§11 欢迎页两行提示（新版实际入口名，不写已删除的课程日志按钮）', /学习工具/.test(hero.hintText) && /导入视频 \/ 录制课程/.test(hero.hintText) && /整理成本地日志/.test(hero.hintText) && !/「课程日志」/.test(hero.hintText), hero.hintText)
      // 注：应用设计系统可见字重上限 500（unslop 约束）；欢迎页标题层级通过 25px + 强调色实现
      check('§11 欢迎页字号层级：big ≥ 19px 且为强调字重（500）；hint 13px / 行高 ≈1.8', parseFloat(hero.bigFont) >= 19 && Number(hero.bigWeight) >= 500 && parseFloat(hero.hintFont) === 13 && Math.abs(parseFloat(hero.hintLH) / parseFloat(hero.hintFont) - 1.8) < 0.15, { bigFont: hero.bigFont, bigWeight: hero.bigWeight, hintFont: hero.hintFont, hintLH: hero.hintLH })

      // 真实鼠标点击输入框 + 真实粘贴「你好」+ 真实点击发送
      await realClick('#input', '输入框', { settleMin: 300, settleMax: 500 })
      await rmPaste('你好')
      await sleep(rand(450, 700))
      const inputVal = await ev(`document.getElementById('input').value`)
      check('§10 真实键盘输入：输入框值为「你好」', inputVal === '你好', inputVal)
      const beforeReqs = providerRequests.length
      await realClick('#btn-send', '发送按钮', { settleMin: 400, settleMax: 700 })
      const replied = await waitFor(app, `(() => { const msgs = [...document.querySelectorAll('#thread .msg.assistant')]; if (!msgs.length) return false; const t = msgs[msgs.length - 1].innerText || ''; return t.length > 10 && !document.querySelector('#btn-send')?.classList.contains('stop') })()`, 25000, 350)
      await sleep(1000)
      const after = await ev(`(() => {
        const msgs = [...document.querySelectorAll('#thread .msg.assistant')]
        const last = msgs[msgs.length - 1]
        const txt = last ? last.innerText : ''
        const bar = last ? last.querySelector('.src-idbar') : null
        const hero = document.getElementById('hero')
        return { reply: txt.slice(0, 400), replyLen: txt.length, barText: bar ? bar.innerText : '', heroHidden: !!hero && hero.hidden, rawSearch: /【网页检索结果|【以下由应用代为联网检索|【网页检索结果｜/.test(txt), hasWiki: /zh\.wikipedia\.org|wiktionary/i.test(txt) }
      })()`)
      const logText = (() => { try { return fs.readFileSync(path.join(HOME, 'data', 'app.log'), 'utf8').slice(logBaseline) } catch { return '' } })()
      const newReqs = providerRequests.slice(beforeReqs)
      const lastReq = newReqs[newReqs.length - 1]
      const reqHasGreeting = lastReq && /你好/.test(String(lastReq.body || ''))
      check('§10 真实鼠标发送「你好」：模型直接回复，页面无原始检索结果/维基链接', replied === true && after.replyLen > 10 && /你好/.test(after.reply) && after.rawSearch === false && after.hasWiki === false, after)
      check('§10 问候不触发联网：app.log 无「联网兜底成功/网页检索结果」，来源条不显示已识别 URL/已联网检索', !/联网兜底成功/.test(logText) && !/【网页检索结果/.test(logText) && !/已联网检索到|已识别到 https?:/.test(after.barText), { bar: after.barText, logHit: (logText.match(/联网兜底成功/g) || []).length })
      check('§10 请求确实发给主模型且包含用户「你好」', newReqs.length >= 1 && reqHasGreeting === true, { n: newReqs.length })
      await rmShot('02-greeting-reply.png')

      await realClick('#btn-new', '再次开启新对话', { settleMin: 500, settleMax: 750 })
      const heroBack = await waitFor(app, `(() => { const h = document.getElementById('hero'); return h && !h.hidden && getComputedStyle(h).display !== 'none' })()`, 8000)
      await sleep(400)
      await rmShot('03-hero-restored.png')
      check('§11 发消息后 hero 隐藏 / 新建对话后重新出现', after.heroHidden === true && heroBack === true, { heroHiddenAfterSend: after.heroHidden, heroBack })
    })

    /* ================= §17 设置页：转写环境 + 配置弹窗 5 项 + OCR 一键安装 ================= */
    await section('§17 真实鼠标：其他设置转写环境恢复 + 配置弹窗 5 项 + OCR 引擎一键安装（真实 pip 安装 RapidOCR）', async () => {
      await realClick('#btn-settings', '设置按钮', { settleMin: 550, settleMax: 800 })
      const opened = await waitMaskOpen('modal-settings')
      check('§17 真实鼠标点击设置：抽屉可见且不透明', opened === true, opened)
      await realClick('#settings-tabs .tab[data-tab="other"]', '其他设置页签')
      await waitFor(app, `(() => { const p = document.getElementById('pane-other'); return p && !p.hidden && p.classList.contains('active') })()`, 6000)
      await sleep(600)
      const info = await ev(`(() => {
        const pane = document.getElementById('pane-other')
        const btn = document.getElementById('btn-setup-transcribe')
        const status = document.getElementById('transcribe-status')
        const text = pane ? pane.innerText : ''
        const btnTexts = [...pane.querySelectorAll('button')].map((b) => (b.innerText || '').trim())
        return {
          hasOldBtn: !!document.getElementById('btn-env-setup'),
          hasEnvDownloadBtn: btnTexts.some((t) => /下载引擎/.test(t)) || !!pane.querySelector('.env-download-btn'),
          hasEnvDownloadText: /下载引擎/.test(text),
          hasSection: /转写环境（抓取课程时把语音转成文字）/.test(text),
          btnText: btn ? btn.innerText.trim() : '', btnInRow: !!(btn && btn.closest('.test-row')),
          dlBtnHidden: !!(document.getElementById('btn-dl-model') && document.getElementById('btn-dl-model').hidden),
          statusText: status ? status.innerText.trim() : '', statusCls: status ? status.className : '',
          tipText: (document.getElementById('tip-transcribe') || {}).textContent || '',
          hasVisionWord: /识图引擎/.test(text),
        }
      })()`)
      await rmShot('04-settings-other.png')
      check('§17 设置页已删除「下载引擎」按钮（无 #btn-env-setup / 无下载引擎按钮）', info.hasOldBtn === false && info.hasEnvDownloadBtn === false, { hasOldBtn: info.hasOldBtn, hasEnvDownloadBtn: info.hasEnvDownloadBtn })
      check('§17 恢复原版小节「转写环境（抓取课程时把语音转成文字）」+ 文字按钮「安装 / 修复转写环境」', info.hasSection === true && info.btnText.includes('安装 / 修复转写环境') && info.btnInRow === true, { t: info.btnText })
      check('§17 无识图引擎项/文案；隐藏的「下载语音模型」按钮保留', info.hasVisionWord === false && info.dlBtnHidden === true, info)
      // 等待转写环境探测（真实 pyenv + 模型，最多 20s）
      const readyText = await waitFor(app, `(() => { const s = document.getElementById('transcribe-status'); const t = s ? s.innerText.trim() : ''; return /已就绪 · SenseVoice|可用|尚未就绪|还差/.test(t) ? t : '' })()`, 20000, 400)
      await sleep(400)
      const statusNow = await ev(`(() => { const s = document.getElementById('transcribe-status'); return { text: s ? s.innerText.trim() : '', cls: s ? s.className : '', w: s ? Math.round(s.getBoundingClientRect().width) : 0 } })()`)
      check('§17 状态条恢复原版就绪格式「已就绪 · SenseVoice · onnxruntime … · 模型 … · 显卡可用/…」', /已就绪 · SenseVoice/.test(statusNow.text) && /模型 /.test(statusNow.text) && /ok/.test(statusNow.cls) && statusNow.w <= 560, statusNow)
      await rmShot('05-settings-ready-status.png')

      await realClick('#btn-setup-transcribe', '安装 / 修复转写环境')
      const setupOpen = await waitMaskOpen('modal-setup')
      await sleep(700)
      const setup = await ev(`(() => {
        const m = document.getElementById('modal-setup')
        const rows = [...m.querySelectorAll('#env-items .env-item')].map((x) => ({ id: x.dataset.id, name: (x.querySelector('.env-item-name') || {}).textContent || '', tag: (x.querySelector('.env-tag') || {}).textContent || '' }))
        return { open: !m.hidden, rows, text: m.innerText, hasVision: /识图引擎/.test(m.innerText), btnAllText: (document.getElementById('btn-env-setup-all') || {}).textContent || '' }
      })()`)
      await rmShot('06-setup-modal-5items.png')
      check('§17 真实鼠标点「安装 / 修复转写环境」→ 打开「配置系统环境」弹窗', setupOpen === true && setup.open === true, setupOpen)
      check('§17 弹窗仅 5 项（runtime/model/engine/ghost/ocr），无第 6 项识图引擎', setup.rows.length === 5 && setup.rows.map((r) => r.id).join(',') === 'runtime,model,engine,ghost,ocr' && setup.hasVision === false, setup.rows)
      check('§17 弹窗未自动开始安装（未取得结果/未进入安装中）', !/正在安装|正在配置系统环境/.test(setup.btnAllText) && setup.rows.every((r) => r.tag === '一键必装' || r.tag === '可选'), { btn: setup.btnAllText })

      // 第104轮补充：OCR 引擎可选行提供真实「安装」按钮（一键安装本地 RapidOCR），不是假按钮
      const ocrBefore = await ev(`(() => {
        const row = document.querySelector('#env-items .env-item[data-id="ocr"]')
        if (!row) return null
        const btn = row.querySelector('.env-item-btn')
        const links = [...row.querySelectorAll('.env-link-btn')].map((b) => b.innerText.trim())
        return { state: row.dataset.state, installed: row.classList.contains('is-installed'), btnText: btn ? btn.innerText.trim() : '', hasBtn: !!btn, links, detail: (row.querySelector('.env-item-detail') || {}).innerText || '' }
      })()`)
      check('§17 补：OCR 行有真实「安装」按钮（data-id=ocr）+ 官方说明链接保留', ocrBefore && ocrBefore.hasBtn === true && ocrBefore.btnText === '安装' && ocrBefore.installed === false && ocrBefore.links.length >= 3 && /Tesseract/.test(ocrBefore.links.join(',')) && /RapidOCR/.test(ocrBefore.detail), ocrBefore)
      // 真实滚轮滚动弹窗到 OCR 行，再真实点击「安装」
      const ocrBtnSel = '#env-items .env-item[data-id="ocr"] .env-item-btn'
      let ocrRect = await rectOf(ocrBtnSel, 3000)
      const winH = await ev(`innerHeight`)
      let scrollTries = 0
      while (ocrRect && (ocrRect.top + ocrRect.h > winH - 12 || ocrRect.top < 8) && scrollTries < 10) {
        const bodyRc = await ev(`(() => { const b = document.querySelector('#modal-setup .modal-body') || document.querySelector('#modal-setup .modal'); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
        await rmMove(Math.round(bodyRc.x * scaleX), Math.round(bodyRc.y * scaleY))
        await sleep(160)
        rmWheel(Math.round(bodyRc.x * scaleX), Math.round(bodyRc.y * scaleY), -480)
        await sleep(420)
        scrollTries++
        ocrRect = await rectOf(ocrBtnSel, 1500)
      }
      if (ocrRect) {
        await realClick(ocrBtnSel, 'OCR 引擎-安装', { settleMin: 600, settleMax: 900 })
        const installing = await waitFor(app, `(() => { const row = document.querySelector('#env-items .env-item[data-id="ocr"]'); if (!row) return ''; if (row.classList.contains('is-installed') || row.dataset.state === 'done') return 'installed'; const btn = row.querySelector('.env-item-btn'); if (btn && /安装中/.test(btn.innerText)) return 'installing'; return '' })()`, 5000, 150)
        await rmShot('06b-ocr-installing-or-done.png')
        const ocrDone = await waitFor(app, `(() => { const row = document.querySelector('#env-items .env-item[data-id="ocr"]'); if (!row) return false; return row.classList.contains('is-installed') || row.dataset.state === 'done' })()`, 300000, 1000)
        await sleep(700)
        const ocrAfter = await ev(`(() => {
          const row = document.querySelector('#env-items .env-item[data-id="ocr"]')
          const btn = row ? row.querySelector('.env-item-btn') : null
          const badge = row ? row.querySelector('.env-item-badge') : null
          const detail = row ? (row.querySelector('.env-item-detail') || {}).innerText || '' : ''
          const log = document.getElementById('setup-log') ? document.getElementById('setup-log').textContent : ''
          return { installed: !!row && row.classList.contains('is-installed'), state: row ? row.dataset.state : '', btnText: btn ? btn.innerText.trim() : '', badge: badge ? badge.innerText.trim() : '', detail, logTail: log.slice(-500) }
        })()`)
        await rmShot('06c-ocr-installed.png')
        check('§17 补：真实鼠标点 OCR「安装」→ 真实 pip 安装 RapidOCR 成功并变为已安装', installing !== '' && ocrDone === true && ocrAfter.installed === true && /RapidOCR/.test(ocrAfter.detail) && /Successfully installed|Collecting|rapidocr/i.test(ocrAfter.logTail), { installing, ocrAfter: { installed: ocrAfter.installed, state: ocrAfter.state, btn: ocrAfter.btnText, detail: ocrAfter.detail, logTail: ocrAfter.logTail.slice(-180) } })
        const ocrFiles = fs.existsSync(path.join(TOOLS, 'ocr_py', 'rapidocr_onnxruntime')) && fs.existsSync(path.join(TOOLS, 'ocr_local.py'))
        check('§17 补：RapidOCR 安装到隔离目录 tools\\ocr_py（未污染真实 tools/pyenv）', ocrFiles === true)
        // 真实执行一次道具：用隔离 tools 的 RapidOCR 对真实截图做本地 OCR，验证能抽到中文文字
        const probe = spawnSync(process.execPath, ['-e', `
const vf = require(${JSON.stringify(path.join(APP, 'core/vframe.js'))});
(async () => {
  const r = await vf.localOcrFrame(${JSON.stringify(path.join(SHOTS, '04-settings-other.png'))}, {});
  console.log(JSON.stringify({ ok: r.ok, engine: r.engine || '', text: String(r.text || '').slice(0, 120), error: r.error || '' }));
})();
`], { env: Object.assign({}, process.env, { STUDY_BUDDY_TOOLS_DIR: TOOLS, STUDY_BUDDY_TOOLS: TOOLS }), encoding: 'utf8', timeout: 180000 })
        let probeJson = null
        try { probeJson = JSON.parse(String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()) } catch {}
        check('§17 补：本地 OCR 真实可用（RapidOCR 识别截图得到中文字符）', probeJson && probeJson.ok === true && probeJson.engine === 'rapidocr' && /[\u4e00-\u9fff]{2,}/.test(String(probeJson.text || '')), { probeJson, stderr: String(probe.stderr || '').slice(-200) })
      } else {
        check('§17 补：OCR 安装按钮可见（滚动后仍未找到）', false, { scrollTries })
      }

      // 关闭弹窗（真实点击 ×）
      await realClick('#btn-close-setup', '关闭配置弹窗', { settleMin: 1000, settleMax: 1300 })
      await sleep(350)
      const afterSetupClose = await allMasksClean()
      await rmShot('07-after-setup-close.png')
      check('§17 关闭配置弹窗后无残留遮罩/已返回对话页（不卡死）', afterSetupClose.visible.length === 0 && afterSetupClose.open.length === 0, afterSetupClose)
      // 打开配置弹窗时设置抽屉已被 hideAllModals 收起；如仍可见再用真实点击取消关闭
      const settingsStillOpen = await ev(`(() => { const m = document.getElementById('modal-settings'); return !!m && !m.hidden })()`)
      if (settingsStillOpen) {
        await realClick('#btn-cancel-settings', '设置-取消', { settleMin: 900, settleMax: 1200 })
        await sleep(350)
      }
      const afterSettingsClose = await allMasksClean()
      check('§17 关闭配置弹窗后设置已收起、无残留遮罩', afterSettingsClose.visible.length === 0 && afterSettingsClose.open.length === 0, afterSettingsClose)
    })

    /* ================= §13 功能按钮 3 轮开关（真实鼠标） ================= */
    await section('§13 真实鼠标：各功能按钮 打开→关闭→再打开 连续 3 轮不崩溃/可交互', async () => {
      const cycles = []
      const runCycles = async (label, openSel, maskId, closeSel, shotBase) => {
        const res = []
        for (let i = 1; i <= 3; i++) {
          await realClick(openSel, `${label} 第${i}轮打开`, { settleMin: 450, settleMax: 700 })
          const shown = await waitMaskOpen(maskId, 9000)
          await sleep(650)
          const state = await ev(`(() => {
            const m = document.getElementById(${JSON.stringify(maskId)})
            const panel = m.querySelector('.modal')
            const cs = getComputedStyle(m); const ps = panel ? getComputedStyle(panel) : null
            const r = panel ? panel.getBoundingClientRect() : { width: 0, height: 0, left: 0, top: 0 }
            const cx = Math.round(r.left + r.width / 2)
            const cy = Math.round(r.top + r.height / 2)
            const topEl = document.elementFromPoint(cx, cy)
            const topDesc = topEl ? (topEl.id || topEl.className || topEl.tagName) : ''
            return { hidden: m.hidden, display: cs.display, opacity: cs.opacity, pe: cs.pointerEvents, closing: m.dataset.closing || '', panelVisible: !!panel && r.width > 80 && r.height > 60, topInside: !!(topEl && (topEl === m || m.contains(topEl))), topDesc, panelAnim: panel ? panel.getAnimations().filter((a) => a.playState === 'running').length : 0 }
          })()`)
          if (i === 1) await rmShot(`08-${shotBase}-round1-open.png`)
          check(`§13 ${label} 第${i}轮：真实鼠标打开后可见可交互（opacity=1、无残留 closing、命中面板内）`, shown === true && state.hidden === false && state.display !== 'none' && parseFloat(state.opacity) > 0.95 && state.closing !== '1' && state.panelVisible === true && state.topInside === true, state)
          // 关闭（第 2 轮用 Esc 真实按键，其余用 ×/取消 按钮）
          if (i === 2) { await rmKey('{ESC}'); await sleep(rand(500, 750)) }
          else if (closeSel) await realClick(closeSel, `${label} 第${i}轮关闭`, { settleMin: 250, settleMax: 420 })
          await sleep(700)
          const closed = await waitMasksClosed(7000)
          const clean = await allMasksClean()
          let closeDiag = null
          if (!(closed === true && clean.visible.length === 0 && clean.open.length === 0)) {
            closeDiag = await ev(`(() => { const m = document.getElementById(${JSON.stringify(maskId)}); const btn = document.querySelector(${JSON.stringify(closeSel || '')}); let hit = null; if (btn) { const r = btn.getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); hit = el ? (el.id || el.className || el.tagName) : null } return { hidden: m ? m.hidden : null, closing: m ? (m.dataset.closing || '') : '', dbg: window.__sbModalDebug ? window.__sbModalDebug.state() : null, hit, btnRect: btn ? { x: Math.round(r0(btn).left), y: Math.round(r0(btn).top), w: Math.round(r0(btn).width) } : null } ; function r0(b){ return b.getBoundingClientRect() } })()`)
          }
          await sleep(rand(320, 520))
          if (i === 1) await rmShot(`09-${shotBase}-round1-closed.png`)
          check(`§13 ${label} 第${i}轮：关闭后所有遮罩 hidden 且无透明残留`, closed === true && clean.visible.length === 0 && clean.open.length === 0, { clean, closeDiag })
          res.push({ i, shown, closed })
        }
        cycles.push({ label, res })
        return res
      }
      await runCycles('设置', '#btn-settings', 'modal-settings', '#btn-cancel-settings', 'settings')
      // 设置第 3 轮：关闭后再真实点击一次确保回对话页可操作
      await realClick('#btn-new', '设置关闭后点开启新对话')
      const newOk = await waitFor(app, `(() => { const h = document.getElementById('hero'); return h && !h.hidden })()`, 6000)
      check('§13 设置关闭后回对话页可继续点击（开启新对话生效）', newOk === true)
      await runCycles('导入视频', '#btn-local-transcode', 'modal-media', '#btn-media-close', 'media')
      await runCycles('学习工具', '#btn-expert-hub', 'modal-expert', '#btn-expert-close', 'expert')
      await runCycles('录制课程', '#btn-realtime-record', 'modal-record', '#btn-record-close', 'record')
      // 配置系统环境：经 设置→其他设置→安装/修复转写环境 打开，再关设置（3 轮）
      const setupCycles = []
      for (let i = 1; i <= 3; i++) {
        await realClick('#btn-settings', `配置环境第${i}轮-打开设置`, { settleMin: 500, settleMax: 750 })
        await waitMaskOpen('modal-settings')
        await realClick('#settings-tabs .tab[data-tab="other"]', `配置环境第${i}轮-其他设置`)
        await realClick('#btn-setup-transcribe', `配置环境第${i}轮-打开弹窗`, { settleMin: 650, settleMax: 900 })
        const shown = await waitMaskOpen('modal-setup')
        await sleep(500)
        const rows = await ev(`document.querySelectorAll('#env-items .env-item').length`)
        if (i === 1) await rmShot('10-setup-reopen.png')
        check(`§13 配置系统环境 第${i}轮：真实鼠标打开可见且仍为 5 项`, shown === true && rows === 5, { shown, rows })
        await realClick('#btn-close-setup', `配置环境第${i}轮-关闭弹窗`, { settleMin: 900, settleMax: 1100 })
        await sleep(450)
        const clean = await allMasksClean()
        check(`§13 配置系统环境 第${i}轮：关闭后无残留遮罩`, clean.visible.length === 0 && clean.open.length === 0, clean)
        setupCycles.push({ i, shown, clean: clean.visible.length === 0 })
      }
      check('§13 真实鼠标连续 3 轮：设置/导入视频/学习工具/录制课程/配置系统环境 均无崩溃、无白屏、第二次第三次可正常打开', cycles.every((c) => c.res.every((r) => r.shown && r.closed)) && setupCycles.every((c) => c.shown), cycles.map((c) => c.label + ':' + c.res.map((r) => (r.shown ? 'O' : 'x') + (r.closed ? 'C' : 'x')).join('')).join(' '))
    })

    /* ================= §14 待转码列表并入拖拽虚线框 ================= */
    await section('§14 真实鼠标：导入视频待转码列表并入虚线拖拽框（真实文件选择框选 4 个文件）', async () => {
      await realClick('#btn-local-transcode', '导入视频', { settleMin: 500, settleMax: 750 })
      const shown = await waitMaskOpen('modal-media')
      await sleep(600)
      const initial = await ev(`(() => {
        const drop = document.getElementById('media-drop'); const picked = document.getElementById('media-picked'); const empty = document.getElementById('media-drop-empty')
        const d = getComputedStyle(drop)
        return { shown: !!drop, pickedHidden: picked ? picked.hidden : null, emptyHidden: empty ? empty.hidden : null, dropRect: drop ? { w: Math.round(drop.getBoundingClientRect().width), h: Math.round(drop.getBoundingClientRect().height) } : null, borderStyle: d.borderStyle }
      })()`)
      await rmShot('11-media-empty.png')
      check('§14 空态：仅一个虚线拖拽框（无独立列表盒）', shown === true && initial.pickedHidden === true && initial.emptyHidden === false && initial.borderStyle === 'dashed', initial)

      // 真实点击「选择文件…」→ 原生打开对话框 → 真实粘贴 4 个带引号路径 → Enter
      await realClick('#btn-media-pick', '选择文件…', { settleMin: 900, settleMax: 1200 })
      await sleep(700)
      const paths = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'].map((n) => path.join(MEDIA_DIR, n)).map((p) => `"${p}"`).join(' ')
      await rmRawPaste(paths)
      await sleep(300)
      await rmRawKey('{ENTER}')
      let pickedCount = await waitFor(app, `document.querySelectorAll('#media-picked-list .media-picked-item').length`, 6000, 250)
      if (pickedCount < 4) {
        await sleep(500)
        await rmRawPaste(paths)
        await sleep(250)
        await rmRawKey('{ENTER}')
        pickedCount = await waitFor(app, `document.querySelectorAll('#media-picked-list .media-picked-item').length`, 5000, 250)
      }
      await sleep(500)
      const afterPick = await ev(`(() => {
        const drop = document.getElementById('media-drop'); const picked = document.getElementById('media-picked')
        const items = [...document.querySelectorAll('#media-picked-list .media-picked-item')].map((x) => x.innerText.replace(/\\s+/g, ' ').trim())
        const pcs = picked ? getComputedStyle(picked) : null
        const cnt = document.getElementById('media-picked-count')
        return { count: items.length, items, inDrop: !!(picked && drop && drop.contains(picked)), pickedBorder: pcs ? pcs.borderTopStyle + '/' + pcs.borderTopWidth : '', pickedBg: pcs ? pcs.backgroundColor : '', dropHasFiles: drop.classList.contains('has-files'), dropBorder: getComputedStyle(drop).borderStyle, countText: cnt ? cnt.textContent : '', emptyHidden: document.getElementById('media-drop-empty').hidden, dropInsideCount: drop.querySelectorAll('.media-picked-item').length }
      })()`)
      await rmShot('12-media-4files-in-drop.png')
      check('§14 真实文件选择框选入 4 个文件：列表在 #media-drop 虚线框内部，无第二独立边框盒', afterPick.count === 4 && afterPick.inDrop === true && afterPick.dropInsideCount === 4 && afterPick.dropHasFiles === true && afterPick.dropBorder === 'dashed' && /4 个文件/.test(afterPick.countText) && afterPick.emptyHidden === true && (afterPick.pickedBorder.startsWith('none') || afterPick.pickedBorder.startsWith('0px')) && (afterPick.pickedBg === 'rgba(0, 0, 0, 0)' || afterPick.pickedBg === 'transparent'), afterPick)
      // 真实点击第 1 个 × 删除 → 3 个
      await realClick('#media-picked-list .media-picked-item .media-picked-item-del', '删除第 1 个文件')
      const afterDel = await ev(`({ count: document.querySelectorAll('#media-picked-list .media-picked-item').length, text: (document.getElementById('media-picked-count') || {}).textContent || '' })`)
      await rmShot('13-media-3files.png')
      check('§14 单项删除：4 → 3 且计数同步', afterDel.count === 3 && /3 个文件/.test(afterDel.text), afterDel)
      // 真实点击清空 → 回到空态
      await realClick('#btn-media-clear', '清空列表')
      await sleep(350)
      const afterClear = await ev(`(() => ({ count: document.querySelectorAll('#media-picked-list .media-picked-item').length, pickedHidden: document.getElementById('media-picked').hidden, emptyHidden: document.getElementById('media-drop-empty').hidden, dropHasFiles: document.getElementById('media-drop').classList.contains('has-files') }))()`)
      await rmShot('14-media-cleared.png')
      check('§14 清空：回到空态（虚线框图标+提示+选择文件按钮）', afterClear.count === 0 && afterClear.pickedHidden === true && afterClear.emptyHidden === false && afterClear.dropHasFiles === false, afterClear)
      // 真实点击取消关闭
      await realClick('#btn-media-cancel', '取消关闭导入视频', { settleMin: 800, settleMax: 1050 })
      await sleep(400)
      const clean = await allMasksClean()
      check('§14 关闭导入视频后无残留遮罩', clean.visible.length === 0, clean)
    })

    /* ================= §12/§15 日志卡堆叠 + 滚动 + 终态路径 ================= */
    await section('§12/§15 真实鼠标：旧转码日志卡折叠堆叠（N/N 单行 / 批量行合并 / 12 行滚动 / 终态路径）', async () => {
      await realClick('.chat-item[data-chat-id="rcpt-logcard-0104-0000-0000-000000000104"]', '打开日志卡测试会话', { settleMin: 700, settleMax: 1000 })
      const hasCard = await waitFor(app, `!!document.querySelector('#thread .media-steps')`, 8000)
      await sleep(700)
      const card = await ev(`(() => {
        const card = document.querySelector('#thread .media-steps')
        if (!card) return null
        const lines = [...card.querySelectorAll('.media-step-line')].map((l) => (l.querySelector('.media-step-text') || {}).textContent || '')
        const cs = getComputedStyle(card)
        const rc = card.getBoundingClientRect()
        return {
          lines, lineCount: lines.length,
          adj: lines.filter((t) => /^AI 裁定/.test(t)),
          batch: lines.filter((t) => /^已核对/.test(t)),
          dlStart: lines.filter((t) => /download-start/.test(t)),
          dlDone: lines.filter((t) => /download-done/.test(t)),
          frameLines: lines.filter((t) => /^画面识别完成/.test(t)),
          last: lines[lines.length - 1] || '',
          first: lines[0] || '',
          overflowY: cs.overflowY, clientH: card.clientHeight, scrollH: card.scrollHeight, maxH: cs.maxHeight, rectH: Math.round(rc.height),
          scrollable: card.scrollHeight > card.clientHeight + 2,
        }
      })()`)
      await rmShot('15-logcard-merged.png')
      check('§12/§15 旧记录折叠：AI 裁定 14 条合并为 1 行且显示最终 14/14', card && card.adj.length === 1 && /AI 裁定 14\/14/.test(card.adj[0]), card && card.adj)
      check('§12 已核对 3 批合并为 1 行且显示 3/3', card && card.batch.length === 1 && /已核对 3\/3 批/.test(card.batch[0]), card && card.batch)
      check('§15 download-start / download-done 各 8 条不再平铺（各合并为 1 行且保留计数/最近文件）', card && card.dlStart.length === 1 && card.dlDone.length === 1 && /8/.test(card.dlStart[0]) && /8/.test(card.dlDone[0]), card && { s: card.dlStart, d: card.dlDone })
      check('§12 日志卡最多约 12 行：高度 ≈328px（≤340）且内部可滚动（overflow-y:auto）', card && card.overflowY === 'auto' && card.clientH <= 340 && card.clientH >= 250 && card.scrollable === true && card.lineCount > 12, card && { clientH: card.clientH, scrollH: card.scrollH, lines: card.lineCount, maxH: card.maxH })
      check('§16 终态最后一行显示「日志已保存到 <完整绝对路径>」且排在画面识别完成之后', card && /^日志已保存到 C:\\Study\\data\\log\\.+\.md$/.test(card.last) && card.frameLines.length >= 10 && card.frameLines.length === card.lines.filter((t) => /^画面识别完成/.test(t)).length && card.last === card.lines[card.lines.length - 1], card && { last: card.last, frames: card.frameLines.length })
      // 真实滚轮滚动日志卡
      const cardRect = await rectOf('#thread .media-steps')
      if (cardRect) {
        await rmFocus()
        await sleep(150)
        await rmMove(Math.round(cardRect.x * scaleX), Math.round(cardRect.y * scaleY))
        await sleep(250)
        const wr = rmWheel(Math.round(cardRect.x * scaleX), Math.round(cardRect.y * scaleY), -360)
        await sleep(600)
        const st = await ev(`(() => { const c = document.querySelector('#thread .media-steps'); const sc = document.getElementById('scroll'); return { top: c ? Math.round(c.scrollTop) : -1, sh: c ? c.scrollHeight : 0, ch: c ? c.clientHeight : 0, pageTop: sc ? Math.round(sc.scrollTop) : -1, hover: (() => { const el = document.elementFromPoint(${Math.round(cardRect.x)}, ${Math.round(cardRect.y)}); return el ? (el.className || el.tagName) : '' })() } })()`)
        await rmShot('16-logcard-scrolled.png')
        check('§12 真实鼠标滚轮：日志卡内部滚动生效（scrollTop>0），可查看最早/最新行', st.top > 0, { st, wr })
      } else check('§12 真实鼠标滚轮：日志卡内部滚动生效', false, 'card rect not found')
    })

    /* ================= §12 计时器 ================= */
    await section('§12 真实鼠标：转码日志「正在从视频画面提取文字证据…」按秒计时器', async () => {
      await realClick('.chat-item[data-chat-id="rcpt-timer-0104-0000-0000-000000000104"]', '打开计时器测试会话', { settleMin: 600, settleMax: 900 })
      const t0 = await waitFor(app, `(() => { const l = document.querySelector('#thread .media-step-line.running'); const tm = l ? l.querySelector('.media-step-timer') : null; return tm ? tm.textContent.trim() : '' })()`, 8000)
      await sleep(300)
      await rmShot('17-timer-t0.png')
      const t0b = await ev(`(() => { const tm = document.querySelector('#thread .media-step-timer'); return tm ? tm.textContent.trim() : '' })()`)
      await sleep(3200)
      const t1 = await ev(`(() => { const tm = document.querySelector('#thread .media-step-timer'); const l = document.querySelector('#thread .media-step-line.running'); return { timer: tm ? tm.textContent.trim() : '', running: !!l, lineText: l ? (l.querySelector('.media-step-text') || {}).textContent : '' } })()`)
      await rmShot('18-timer-t3.png')
      await sleep(3200)
      const t2 = await ev(`(() => { const tm = document.querySelector('#thread .media-step-timer'); return tm ? tm.textContent.trim() : '' })()`)
      await rmShot('19-timer-t6.png')
      const sec = (s) => { const m = String(s).match(/(\d{2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : -1 }
      const s0 = sec(t0b); const s1 = sec(t1.timer); const s2 = sec(t2)
      check('§12 计时器：「正在从视频画面提取文字证据…」running 行显示「已等待 mm:ss」且每秒递增', /^已等待 \d{2}:\d{2}$/.test(t0b) && /^已等待 \d{2}:\d{2}$/.test(t1.timer) && /^已等待 \d{2}:\d{2}$/.test(t2) && t1.running === true && /正在从视频画面提取文字证据/.test(t1.lineText || '') && s0 >= 0 && s1 >= s0 && s2 > s1 && s2 - s0 >= 4 && s2 - s0 <= 9, { t0: t0b, t1: t1.timer, t2, s0, s1, s2 })
      check('§12 计时器：三次时点文本确实变化（0s / 3s / 6s 截图已保存）', t0b !== t1.timer && t1.timer !== t2, { t0b, t1: t1.timer, t2 })
      // 切走（新建对话）后计时节点消失
      await realClick('#btn-new', '计时器测试后开启新对话', { settleMin: 600, settleMax: 850 })
      await sleep(1200)
      const afterLeave = await ev(`({ timers: document.querySelectorAll('.media-step-timer').length, running: document.querySelectorAll('#thread .media-step-line.running').length })`)
      check('§12 离开会话后计时器节点/运行行清空（不残留 interval 计时显示）', afterLeave.timers === 0 && afterLeave.running === 0, afterLeave)
    })

    /* ================= 删除会话二次右键回归（真实鼠标） ================= */
    await section('§13/回归 真实鼠标：右键删除会话确认框立即可见（取消/确认两次）', async () => {
      const itemSel = '.chat-item[data-chat-id="rcpt-timer-0104-0000-0000-000000000104"]'
      const rc = await rectOf(itemSel, 6000)
      // 确保处于默认对话列表（非项目视图），若不可见则退回
      if (rc) {
        await realRightAt(rc.x, rc.y, '右键计时器测试会话')
        const menuShown = await waitFor(app, `(() => { const m = document.getElementById('chat-ctx'); return m && !m.hidden && getComputedStyle(m).display !== 'none' })()`, 4000)
        const delRect = await rectOf('#chat-ctx [data-act="delete"]', 3000)
        if (menuShown && delRect) {
          await realAt(delRect.x, delRect.y, '点击删除会话')
          const modalShown = await waitFor(app, `(() => { const m = document.getElementById('modal-del-chat'); if (!m || m.hidden) return false; const cs = getComputedStyle(m); return cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.9 })()`, 5000, 120)
          await sleep(450)
          await rmShot('20-del-modal-first.png')
          check('§13 真实鼠标右键删除：确认框第一次立即完整显示', modalShown === true, modalShown)
          await realClick('#btn-del-chat-cancel', '取消删除')
          await sleep(600)
          const stillThere = await ev(`!!document.querySelector(${JSON.stringify(itemSel)})`)
          check('§13 取消删除：目标会话仍在', stillThere === true)
          // 第二次右键删除（复现用户原问题：第二次必须也立即显示）
          const rc2 = await rectOf(itemSel, 5000)
          await sleep(rand(300, 500))
          await realRightAt(rc2.x, rc2.y, '第二次右键计时器测试会话')
          await waitFor(app, `(() => { const m = document.getElementById('chat-ctx'); return m && !m.hidden })()`, 4000)
          const delRect2 = await rectOf('#chat-ctx [data-act="delete"]', 3000)
          await realAt(delRect2.x, delRect2.y, '第二次点击删除会话')
          const modalShown2 = await waitFor(app, `(() => { const m = document.getElementById('modal-del-chat'); if (!m || m.hidden) return false; const cs = getComputedStyle(m); return cs.display !== 'none' && parseFloat(cs.opacity || '1') > 0.9 })()`, 5000, 120)
          await sleep(450)
          await rmShot('21-del-modal-second.png')
          check('§13 第二次右键删除：确认框同样立即显示（无需随机点一下）', modalShown2 === true, modalShown2)
          await realClick('#btn-del-chat-ok', '确认删除')
          const gone = await waitFor(app, `!document.querySelector(${JSON.stringify(itemSel)})`, 8000, 250)
          await sleep(500)
          await rmShot('22-del-done.png')
          check('§13 确认删除成功：会话从列表移除', gone === true)
        } else {
          check('§13 右键菜单/删除项可用', false, { menuShown, delRect })
        }
      } else {
        check('§13 右键删除会话（夹具会话可见）', false, 'chat item not visible')
      }
    })

    /* ================= 收尾：console/日志/真实 settings 哈希 ================= */
    await section('收尾：console 零未捕获异常 / app.log 无 renderer 错误 / 真实 settings 未写入', async () => {
      const errs = app.errs.slice()
      const rendererLogErr = (readAppLog().match(/\[renderer:(error|unhandledrejection)\]/g) || [])
      await rmShot('23-final-state.png')
      check('§18 Renderer console 零未捕获异常（Runtime.exceptionThrown / console.error）', errs.length === 0, errs.slice(0, 5))
      check('§18 app.log 无 [renderer:error] / [renderer:unhandledrejection] 落盘', rendererLogErr.length === 0, rendererLogErr)
      const realSettingsAfter = (() => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
      check('真实 C:\\Study\\data\\settings.json 哈希前后一致（隔离验收不写真实数据）', Boolean(realSettingsBefore) && realSettingsBefore === realSettingsAfter, { before: realSettingsBefore.slice(0, 12), after: realSettingsAfter.slice(0, 12) })
      // 真实鼠标验收操作记录汇总
      fs.writeFileSync(path.join(EVID, 'real-mouse-actions.json'), JSON.stringify({ at: new Date().toISOString(), appPid, window: rmInfo(), scaleX, scaleY, actions: mouseLog }, null, 2))
      const realActions = mouseLog.filter((a) => a.action.startsWith('click')).length
      check('§18 真实鼠标验收操作记录：全部通过 Windows 真实桌面输入完成（非 CDP 合成点击）', realActions >= 30 && mouseLog.every((a) => a.ok === true), { clickActions: realActions, totalLogged: mouseLog.length })
    })
  } catch (e) {
    fail++
    results.push({ name: 'FATAL', ok: false, detail: String((e && e.stack) || e) })
    console.log('FATAL  ' + String((e && e.stack) || e).slice(0, 800))
  } finally {
    fs.writeFileSync(path.join(EVID, 'e2e-results.json'), JSON.stringify({ at: new Date().toISOString(), version: '1.15.6', pass, fail, results, mouseActions: mouseLog.length, providerRequests: providerRequests.length }, null, 2))
    try { if (app) await app.closeRaw() } catch {}
    try { if (providerServer) providerServer.close() } catch {}
    console.log(`\n=== 第104轮 v1.15.6 真实鼠标真机 E2E：PASS ${pass} / FAIL ${fail}（真实桌面输入 ${mouseLog.filter((a) => a.action.startsWith('click')).length} 次） ===`)
    process.exit(fail ? 1 : 0)
  }
}

main().catch((e) => { console.error('FATAL-MAIN', e && e.stack || e); process.exit(2) })

