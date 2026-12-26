'use strict'

// 第101轮 v1.15.4 隔离环境真机 E2E 验收（Electron + CDP）：
//  C: 配置系统环境（全量更名/一键下载全部/已装跳过/单项失败重试/DirectML 独立/旧通道兼容）
//  A/B: N51 AI 修改失败态/重试/AI 空壳（隔离假 provider）；N52/N53/N54 布局与高缩放(DSF)与 autoCollapse
// 运行：node tools/test-v1154-e2e.cjs
// 说明：全部写入 tmp-test/home-101-test 与 tmp-test/tools-101；真实 C:\Study\data 与 C:\Study\tools 不被修改（tools 仅被只读复制/junction）。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const REAL_TOOLS = path.join(ROOT, 'tools')
const EVID = path.join(ROOT, 'evidence', '101-system-env')
const SHOTS = path.join(EVID, 'shots')
const TMP = path.join(ROOT, 'tmp-test')
const HOME = path.join(TMP, 'home-101-test')
const TOOLS = path.join(TMP, 'tools-101')
const COUNTER = path.join(TMP, 'model-download-count.txt')
const FAIL_MARKER = path.join(TMP, 'model-fail-once.marker')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = 39811
const CDP_PORT = 9491
const CDP_PORT_B = 9492
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
const results = []
function check(name, cond, detail) {
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 500)) }
}
async function section(name, fn) {
  console.log('\n--- ' + name + ' ---')
  try { await fn() } catch (e) {
    fail++
    const d = String((e && e.stack) || e).slice(0, 900)
    results.push({ name: 'SECTION ' + name, ok: false, detail: d })
    console.log('FAIL  SECTION ' + name + ' — ' + d.slice(0, 500))
  }
}

function sha256(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return '' }
}
function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.setTimeout(2000, () => { req.destroy(); reject(new Error('timeout')) })
  })
}

async function attachCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  const consoleLogs = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); return }
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; consoleLogs.push('[exception] ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text || '')) }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleLogs.push('[console.error] ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
  }
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const evalRaw = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 30000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; return { ok: false, error: (d.exception && (d.exception.description || d.exception.value)) || d.text } }
    return { ok: true, value: r.result ? r.result.value : undefined }
  }
  const ev = async (expr, timeout) => {
    const r = await evalRaw(expr, timeout)
    if (!r.ok) throw new Error('eval failed: ' + String(r.error).slice(0, 300) + ' :: ' + expr.slice(0, 140))
    return r.value
  }
  const shot = async (name) => {
    fs.mkdirSync(SHOTS, { recursive: true })
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'))
  }
  const setView = async (w, h, dsf) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf || 1, mobile: false }) }
  const clearView = async () => { await send('Emulation.clearDeviceMetricsOverride') }
  const close = async () => { try { ws.close() } catch {} }
  return { send, eval: evalRaw, ev, shot, setView, clearView, consoleLogs, close }
}

async function waitFor(app, expr, timeout) {
  const t0 = Date.now()
  while (Date.now() - t0 < (timeout || 12000)) {
    const r = await app.eval(expr)
    if (r.ok && r.value) return r.value
    await sleep(180)
  }
  return null
}

/* ---------------- 隔离 stub 脚本 ---------------- */

function writeStubScripts() {
  fs.mkdirSync(TOOLS, { recursive: true })
  const ps1 = `$ErrorActionPreference='Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$ToolsDir=$PSScriptRoot
$Real=$env:SB101_REAL_TOOLS
Write-Host "[步骤] 检查 Python（隔离验收 stub）"
Write-Host "[步骤] 创建虚拟环境（stub：junction 复用真实 pyenv，仅用于隔离验收，不改真实目录）"
if (Test-Path (Join-Path $ToolsDir 'pyenv')) { cmd /c rmdir "$ToolsDir\\pyenv" | Out-Null }
cmd /c mklink /J "$ToolsDir\\pyenv" "$Real\\pyenv" | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "[失败] 无法创建 pyenv junction"; exit 2 }
if (Test-Path (Join-Path $ToolsDir 'vendor')) { cmd /c rmdir "$ToolsDir\\vendor" | Out-Null }
cmd /c mklink /J "$ToolsDir\\vendor" "$Real\\vendor" | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "[失败] 无法创建 vendor junction"; exit 3 }
Copy-Item (Join-Path $Real 'transcribe.py') (Join-Path $ToolsDir 'transcribe.py') -Force
Write-Host "[完成] 语音转写运行环境（stub）"
Write-Host "[步骤] 安装进度 100%"
exit 0
`
  // Windows PowerShell 5 读取无 BOM 的 UTF-8 中文脚本会按 ANSI 解析导致语法错误，这里补 UTF-8 BOM
  fs.writeFileSync(path.join(TOOLS, 'setup-transcribe.ps1'), '\ufeff' + ps1, 'utf8')
  const py = `import os, sys, time
args = sys.argv[1:]
dest = args[args.index('--dest') + 1] if '--dest' in args else os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models', 'sensevoice-small')
counter = os.environ.get('SB101_COUNTER_FILE')
if counter:
    with open(counter, 'a', encoding='utf-8') as f:
        f.write('run\\n')
fail = os.environ.get('SB101_MODEL_FAIL_FILE')
if fail and os.path.exists(fail):
    try:
        os.remove(fail)
    except Exception:
        pass
    sys.stderr.write('模拟断网：模型下载源不可达\\n')
    sys.stderr.flush()
    sys.exit(1)
os.makedirs(dest, exist_ok=True)
files = [('tokens.txt', 128), ('am.mvn', 256), ('model.int8.onnx', 4096)]
for i, (name, size) in enumerate(files):
    time.sleep(0.05)
    with open(os.path.join(dest, name), 'wb') as f:
        f.write(b'0' * size)
    sys.stdout.write('PROGRESS %d %d %s\\n' % (i + 1, len(files), name))
    sys.stdout.flush()
print('DONE')
`
  fs.writeFileSync(path.join(TOOLS, 'download-model.py'), py, 'utf8')
}

function startFakeProvider() {
  const state = { calls: 0, failMode: false }
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      state.calls++
      let payload = {}
      try { payload = JSON.parse(body) } catch {}
      const msgs = Array.isArray(payload.messages) ? payload.messages : []
      const sys = (msgs.find((m) => m.role === 'system') || {}).content || ''
      const user = (msgs.find((m) => m.role === 'user') || {}).content || ''
      const instruction = String(user).replace(/^修订指令：/, '')
      if (state.failMode) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock provider failure' } }))
        return
      }
      const marker = '当前 doc JSON：\n'
      const idx = sys.lastIndexOf(marker)
      let doc = null
      try { doc = JSON.parse(sys.slice(idx + marker.length)) } catch {}
      const nd = JSON.parse(JSON.stringify(doc || {}))
      if (instruction.includes('[shell]')) {
        const arr = nd.sections || nd.pages || nd.slides || []
        if (arr[0] && Array.isArray(arr[0].blocks)) arr[0].blocks.push({ id: 'b_shell01', type: 'bullets', text: '补充易错点（时间片轮转，素材未涉及，属通用操作系统知识）：', attrs: {}, origin: 'inference', anchors: [] })
      } else if (Array.isArray(nd.sections) && nd.sections[0] && Array.isArray(nd.sections[0].blocks) && nd.sections[0].blocks[0]) {
        nd.sections[0].blocks[0].text = String(nd.sections[0].blocks[0].text || '') + '（AI修改）'
      }
      const content = JSON.stringify({ doc: nd, summary: '修改 1 处' })
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
  })
}

function prepareHome(providerPort) {
  fs.mkdirSync(TMP, { recursive: true })
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(TOOLS, { recursive: true, force: true }) } catch {}
  for (const f of [COUNTER, FAIL_MARKER]) { try { fs.rmSync(f, { force: true }) } catch {} }
  fs.mkdirSync(HOME, { recursive: true })
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  writeStubScripts()
  // 隔离 settings（不含任何真实凭据；baseUrl 指向本地假 provider，用于 N51 UI 验收；也用于校验 DirectML/GPU 等设置不被一键流程修改）
  const testSettings = {
    baseUrl: providerPort ? `http://127.0.0.1:${providerPort}/v1` : '', model: providerPort ? 'fake-model-101' : '', model2: '', model3: '', modelMode: 'general', apiKey: providerPort ? 'sk-test-fake-101-local' : '',
    aiMode: 'standard', accelMode: 'cpu', transSpeed: 'balanced', aiCacheClearOnExit: false,
    downloadEngine: 'auto', totalCheckEvery: 0,
    autoStartEnabled: false, mediaCacheAutoClear: false, systemPrompt: '',
  }
  fs.writeFileSync(path.join(HOME, 'data', 'settings.json'), JSON.stringify(testSettings, null, 2), 'utf8')
  // 在隔离数据里创建一个「长中文标题」项目，用于 N53/N54 项目工作台标题与徽章测试
  const projects = require(path.join(APP, 'core', 'projects.js'))
  const pdeps = { dataDir: path.join(HOME, 'data'), projectsRoot: path.join(HOME, 'data', 'projects') }
  const created = projects.createProject({ name: '操作系统期末复习综合项目（时间片轮转与进程调度专题）', type: 'course' }, pdeps)
  const longPid = created.project.id
  return { longPid, testSettings }
}

async function launchElectron(opts) {
  const o = opts || {}
  const env = Object.assign({}, process.env, {
    STUDY_BUDDY_HOME: HOME,
    STUDY_BUDDY_TOOLS_DIR: TOOLS,
    STUDY_BUDDY_PORT: String(o.port || PORT),
    STUDY_BUDDY_NO_DEMO_LOGS: '1',
    SB101_REAL_TOOLS: REAL_TOOLS,
    SB101_COUNTER_FILE: COUNTER,
    SB101_MODEL_FAIL_FILE: FAIL_MARKER,
  })
  const args = [APP, `--remote-debugging-port=${o.cdpPort || CDP_PORT}`, `--user-data-dir=${path.join(HOME, o.userData || 'runtime-cdp')}`]
  if (Array.isArray(o.extraArgs)) args.push(...o.extraArgs)
  const child = spawn(ELECTRON, args, { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 160; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${o.cdpPort || CDP_PORT}/json/list`)
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''))
      if (target && target.webSocketDebuggerUrl) break
    } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target; ' + logs.slice(-600)) }
  const app = await attachCdp(target.webSocketDebuggerUrl)
  app.child = child
  app.logs = () => logs
  app.cdpPort = o.cdpPort || CDP_PORT
  const wsClose = app.close
  app.close = async () => { try { await wsClose() } catch {}; try { child.kill() } catch {}; try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}; await sleep(800) }
  await waitFor(app, `!!(window.studyBuddy && (document.getElementById('side-ver')||{}).textContent||'').trim().length > 1`, 30000)
  await sleep(900)
  return app
}

/* ---------------- 页面测量工具（在渲染层执行） ---------------- */

const JS_MEASURE_SWITCHES = `(() => {
  const row = document.querySelector('#pane-other .feature-switch-row')
  if (!row) return { error: 'no-row' }
  const items = [...row.querySelectorAll('.switch-item')]
  const rects = items.map((el) => {
    const l = el.querySelector('.switch-label')
    const parts = [...el.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0)
    const minX = parts.length ? Math.min(...parts.map((r) => r.left)) : el.getBoundingClientRect().left
    const minY = parts.length ? Math.min(...parts.map((r) => r.top)) : el.getBoundingClientRect().top
    const maxR = parts.length ? Math.max(...parts.map((r) => r.right)) : el.getBoundingClientRect().right
    const maxB = parts.length ? Math.max(...parts.map((r) => r.bottom)) : el.getBoundingClientRect().bottom
    const r = el.getBoundingClientRect()
    return { x: Math.min(minX, r.left), y: Math.min(minY, r.top), w: Math.max(maxR, r.right) - Math.min(minX, r.left), h: Math.max(maxB, r.bottom) - Math.min(minY, r.top), right: Math.max(maxR, r.right), bottom: Math.max(maxB, r.bottom), boxW: r.width, boxH: r.height, text: (l ? l.textContent : '').trim(), input: !!el.querySelector('input[type=checkbox]'), vis: r.width > 0 && r.height > 0 }
  })
  const overlaps = []
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i], b = rects[j]
    const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.x, b.x))
    const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y))
    if (ix * iy > 1) overlaps.push([i, j, Math.round(ix * iy)])
  }
  const pane = document.getElementById('pane-other')
  const pr = pane.getBoundingClientRect()
  const outOfPane = rects.filter((r) => r.right > pr.right + 1 || r.x < pr.left - 1).length
  return { count: rects.length, rects, overlaps, outOfPane, rowWrap: getComputedStyle(row).flexWrap, pane: { left: pr.left, right: pr.right, width: pr.width }, vw: window.innerWidth }
})()`

const JS_MEASURE_TABS = `(() => {
  const pick = document.getElementById('expert-pick')
  if (!pick) return { error: 'no-pick' }
  const pr = pick.getBoundingClientRect()
  const tabs = [...pick.querySelectorAll('.expert-tab')]
  const rects = tabs.map((t) => { const r = t.getBoundingClientRect(); return { text: (t.textContent || '').trim(), x: r.left, y: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height, clipped: r.left < pr.left - 1 || r.right > pr.right + 1 || r.bottom > pr.bottom + 1 } })
  return { count: tabs.length, rects, clipped: rects.filter((r) => r.clipped).map((r) => r.text), pick: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, w: pr.width, h: pr.height }, scrollW: pick.scrollWidth, clientW: pick.clientWidth, vw: window.innerWidth, bodyWidth: document.body.clientWidth }
})()`

const JS_MEASURE_HEAD = `(() => {
  const page = document.getElementById('project-page')
  const title = page.querySelector('.project-page-title')
  const wrap = page.querySelector('.project-page-title-wrap')
  const badge = page.querySelector('.proj-badge.active-badge')
  const actions = page.querySelector('.project-page-actions')
  if (!title) return { error: 'no-title' }
  const tr = title.getBoundingClientRect()
  const cs = getComputedStyle(title)
  const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) * 1.3) || 20
  const br = badge ? badge.getBoundingClientRect() : null
  const wr = wrap.getBoundingClientRect()
  return {
    title: title.textContent, titleW: tr.width, titleH: tr.height, lines: Math.round(tr.height / lh * 10) / 10, whiteSpace: cs.whiteSpace,
    wrapW: wr.width, wrapH: wr.height,
    badge: br ? { top: br.top, left: br.left, w: br.width, h: br.height, sameRow: Math.abs(br.top - tr.top) < lh * 1.2 } : null,
    actions: actions ? { w: actions.getBoundingClientRect().width, top: actions.getBoundingClientRect().top } : null,
    firstRowH: Math.max(tr.height, br ? br.height : 0), vw: window.innerWidth
  }
})()`

const JS_MEASURE_FOOT = `(() => {
  const foot = document.querySelector('.foot-note')
  const hint = document.querySelector('.foot-hint-center')
  if (!foot || !hint) return { error: 'no-foot' }
  const hr = hint.getBoundingClientRect()
  const fr = foot.getBoundingClientRect()
  const cs = getComputedStyle(hint)
  const lh = parseFloat(cs.lineHeight) || 16
  return { hint: { w: hr.width, h: hr.height, top: hr.top, bottom: hr.bottom, scrollW: hint.scrollWidth, clientW: hint.clientWidth, textOverflow: cs.textOverflow, whiteSpace: cs.whiteSpace, lines: Math.round(hr.height / lh * 10) / 10 }, foot: { w: fr.width, bottom: fr.bottom }, vh: window.innerHeight, vw: window.innerWidth, text: hint.textContent }
})()`

const JS_MEASURE_TOP = `(() => {
  const t = document.getElementById('top-title')
  if (!t) return { error: 'no-title' }
  const r = t.getBoundingClientRect()
  const cs = getComputedStyle(t)
  const hint = document.getElementById('top-hint')
  const hcs = hint ? getComputedStyle(hint) : null
  return { text: t.textContent, w: r.width, h: r.height, scrollW: t.scrollWidth, clientW: t.clientWidth, clipped: t.scrollWidth > t.clientWidth + 1, flexShrink: cs.flexShrink, hintDisplay: hcs ? hcs.display : '', vw: window.innerWidth, dpr: window.devicePixelRatio }
})()`

async function openSettingsOther(app, tab) {
  const ev = app.ev
  try { await waitFor(app, `document.getElementById('modal-settings').hidden === true`, 3500) } catch {}
  await ev(`(() => { if (document.querySelector('#modal-settings').hidden) document.getElementById('btn-settings').click() })()`)
  await waitFor(app, `!document.getElementById('modal-settings').hidden`, 6000)
  await sleep(500)
  const which = tab || 'other'
  await ev(`(() => { const t=document.querySelector('#settings-tabs .tab[data-tab="${which}"]'); if(t) t.click() })()`)
  await sleep(600)
}

async function closeSettings(app) {
  const ev = app.ev
  await ev(`(() => { const m=document.getElementById('modal-settings'); if (m && !m.hidden) { const b=document.getElementById('btn-cancel-settings'); if (b) b.click() } })()`)
  try { await waitFor(app, `document.getElementById('modal-settings').hidden === true`, 3000) } catch {}
  await sleep(250)
}

async function ensureSidebar(app) {
  const ev = app.ev
  await ev(`(() => { const m=document.getElementById('modal-settings'); if (m && !m.hidden) document.getElementById('btn-cancel-settings')?.click(); document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click()) })()`)
  try { await waitFor(app, `document.getElementById('modal-settings').hidden === true`, 3000) } catch {}
  await sleep(350)
  await ev(`(() => { if (document.body.classList.contains('side-collapsed')) { const b=document.getElementById('btn-side-show'); if (b) b.click() } })()`)
  await sleep(350)
}

async function openProjectPage(app, pid) {
  const ev = app.ev
  await ensureSidebar(app)
  await ev(`(() => { const v=document.getElementById('sb-view-projects'); if (v) v.click() })()`)
  await sleep(450)
  const sel = `.side-proj-open[data-project-id="${pid}"]`
  const ok = await waitFor(app, `!!document.querySelector(${JSON.stringify(sel)})`, 5000)
  if (!ok) {
    // 项目列表可能未刷新，点「项目」视图两次
    await ev(`(() => { const v=document.getElementById('sb-view-default'); if(v) v.click(); const p=document.getElementById('sb-view-projects'); if(p) p.click() })()`)
    await sleep(500)
  }
  await ev(`(() => { const b=document.querySelector(${JSON.stringify(sel)}); if (b) b.click() })()`)
  const shown = await waitFor(app, `!document.getElementById('project-page').hidden && !!document.querySelector('#project-page .project-page-title')`, 6000)
  await sleep(350)
  return shown
}

async function goHome(app) {
  const ev = app.ev
  await ev(`(() => { const m=document.getElementById('modal-settings'); if (m && !m.hidden) document.getElementById('btn-cancel-settings')?.click(); const p=document.getElementById('btn-project-page-back'); if (p) p.click(); document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click()) })()`)
  // 等所有弹窗/抽屉退场完成，避免下一场景在关闭动画中误操作
  try { await waitFor(app, `document.getElementById('modal-settings').hidden === true && document.getElementById('modal-expert').hidden === true && document.getElementById('modal-setup').hidden === true`, 4000) } catch {}
  await sleep(350)
  await ev(`(() => { const b=document.getElementById('btn-new'); if (b) b.click() })()`)
  await sleep(400)
}

async function main() {
  const baselineRealSettingsHash = sha256(path.join(ROOT, 'data', 'settings.json'))
  const baselineRealToolsHash = (() => {
    const h = crypto.createHash('sha256')
    for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe', 'transcribe.py', 'download-model.py', 'setup-transcribe.ps1']) {
      const f = path.join(REAL_TOOLS, n)
      h.update(n + ':' + (fs.existsSync(f) ? sha256(f) : 'missing'))
    }
    return h.digest('hex')
  })()

  fs.mkdirSync(SHOTS, { recursive: true })
  const provider = await startFakeProvider()
  const ctx = prepareHome(provider.port)
  ctx.provider = provider
  const settingsFile = path.join(HOME, 'data', 'settings.json')
  const isolatedSettingsHash0 = sha256(settingsFile)
  fs.writeFileSync(path.join(EVID, 'baseline.json'), JSON.stringify({ realSettingsHash: baselineRealSettingsHash, realToolsHash: baselineRealToolsHash, isolatedSettingsHash0, longPid: ctx.longPid, at: new Date().toISOString() }, null, 2))

  let app = null
  try {
    app = await launchElectron({})
    const ev = app.ev

    /* ================= C: 配置系统环境 ================= */
    await section('C1/C2 设置页「配置系统环境」与全量更名', async () => {
      check('启动：侧栏版本 v1.15.4', await ev(`(document.getElementById('side-ver')||{}).textContent||''`).then((v) => /1\.15\.4/.test(v)))
      await openSettingsOther(app, 'other')
      const info = await ev(`(() => {
        const pane = document.getElementById('pane-other')
        const title = pane.querySelector('.ui-section-title')
        const btn = document.getElementById('btn-env-setup')
        const status = document.getElementById('transcribe-status')
        const text = pane.innerText || ''
        return { sectionTitle: title ? title.textContent.trim() : '', btnText: btn ? btn.textContent.trim() : '', btnAria: btn ? btn.getAttribute('aria-label') : '', status: status ? status.textContent.trim() : '', oldVisible: /语音转文字环境|转写环境/.test(text), hasAutostart: !!document.getElementById('set-ghost-autostart'), hasGoto: !!document.getElementById('btn-env-goto') }
      })()`)
      check('C2：设置→其他设置显示「配置系统环境」+「下载引擎」主按钮', info.sectionTitle === '配置系统环境' && /下载引擎/.test(info.btnText) && /配置系统环境/.test(info.btnAria), info)
      check('C2：页面无「语音转文字环境/转写环境」旧可见文案', info.oldVisible === false, info)
      check('C2：状态文案已更名为配置系统环境且提示下载引擎', /配置系统环境|下载引擎/.test(info.status), info.status)
      check('C3 高级下载区：保留 Ghost 检测/开关、移除自动启动 GUI 开关、提供前往入口', info.hasAutostart === false && info.hasGoto === true, info)
      const statusApi = await ev(`window.studyBuddy.env.status()`)
      check('C3：env:status 返回 6 项（3 必装缺失 + 3 可选）', statusApi && statusApi.ok && statusApi.items.length === 6 && statusApi.summary.requiredInstalled === 0 && statusApi.summary.ready === false, statusApi && statusApi.summary)
      const before = await ev(`Promise.all([window.studyBuddy.settings.get(), (async()=>{ return document.getElementById('chk-accel') ? { checked: document.getElementById('chk-accel').checked, disabled: document.getElementById('chk-accel').disabled } : null })()])`)
      ctx.accelBefore = before
      await app.shot('01-settings-other-env-empty.png')
      fs.writeFileSync(path.join(EVID, 'c1-settings-state.json'), JSON.stringify({ info, statusApi }, null, 2))
    })

    await section('C3 清空/隔离 tools 后点一次「下载引擎」→ 一键安装全部', async () => {
      check('前置：隔离 tools 目录为空（无 pyenv/模型/引擎）', !fs.existsSync(path.join(TOOLS, 'pyenv')) && !fs.existsSync(path.join(TOOLS, 'yt-dlp.exe')) && !fs.existsSync(path.join(TOOLS, 'models', 'sensevoice-small')))
      // 点一次「下载引擎」
      await ev(`document.getElementById('btn-env-setup').click()`)
      const modalShown = await waitFor(app, `!document.getElementById('modal-setup').hidden`, 6000)
      check('点击「下载引擎」打开配置系统环境面板', modalShown === true)
      const done = await waitFor(app, `(() => { const r=document.getElementById('setup-result'); return r && /系统环境已就绪|配置结束|配置失败/.test(r.textContent || '') })()`, 90000)
      check('一键下载流程结束（90s 内）', done === true)
      await sleep(600)
      const ui = await ev(`(() => {
        const result = document.getElementById('setup-result')
        const overall = document.getElementById('env-overall')
        const log = document.getElementById('setup-log')
        const rows = [...document.querySelectorAll('#env-items .env-item')].map((el) => ({ id: el.dataset.id, state: el.dataset.state, installed: el.classList.contains('is-installed'), text: el.innerText.replace(/\\s+/g, ' ').trim().slice(0, 160) }))
        return { title: (document.querySelector('#modal-setup .modal-head')||{}).textContent||'', result: result ? result.textContent : '', resultCls: result ? result.className : '', overall: overall ? overall.textContent : '', overallCls: overall ? overall.className : '', logLen: log ? log.textContent.length : 0, logHead: log ? log.textContent.slice(0, 500) : '', logTail: log ? log.textContent.slice(-400) : '', rows, retryHidden: document.getElementById('btn-env-retry-failed').hidden, btnText: document.getElementById('btn-env-setup-all').textContent }
      })()`)
      check('面板标题「配置系统环境」且列出全部 6 项（3 必装 + 3 可选）', /配置系统环境/.test(ui.title) && ui.rows.length === 6 && ui.rows.filter((r) => ['runtime', 'model', 'engine'].includes(r.id)).every((r) => r.state === 'done' && r.installed) && ui.rows.filter((r) => ['ghost', 'ocr', 'vision'].includes(r.id)).length === 3, ui.rows)
      check('一键完成提示「系统环境已就绪」且总览 ok', /系统环境已就绪/.test(ui.result) && /ok/.test(ui.resultCls) && /系统环境已就绪/.test(ui.overall) && /ok/.test(ui.overallCls), { result: ui.result, overall: ui.overall })
      check('日志真实反映安装阶段（stub 脚本输出 + 模型进度 + 引擎复制）', /检查 Python/.test(ui.logHead + ui.logTail) || /隔离验收 stub/.test(ui.logHead + ui.logTail), ui.logHead)
      const logFull = await ev(`document.getElementById('setup-log').textContent`)
      check('日志含「正在安装 N/总」与模型 PROGRESS 文案', /正在安装 \d\/3 · /.test(logFull) && /模型|PROGRESS/.test(logFull), logFull.slice(0, 300))
      check('隔离 tools 落盘：pyenv/transcribe.py/vendor 模型三件 yt-dlp+ffmpeg+ffprobe', fs.existsSync(path.join(TOOLS, 'pyenv', 'Scripts', 'python.exe')) && fs.existsSync(path.join(TOOLS, 'transcribe.py')) && fs.existsSync(path.join(TOOLS, 'vendor', 'ortdml')) && fs.existsSync(path.join(TOOLS, 'models', 'sensevoice-small', 'tokens.txt')) && fs.existsSync(path.join(TOOLS, 'models', 'sensevoice-small', 'am.mvn')) && fs.existsSync(path.join(TOOLS, 'models', 'sensevoice-small', 'model.int8.onnx')) && ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe'].every((n) => fs.existsSync(path.join(TOOLS, n)) && fs.statSync(path.join(TOOLS, n)).size > 0))
      const statusAfter = await ev(`window.studyBuddy.env.status()`)
      check('env:status 完成态 ready=true 3/3', statusAfter && statusAfter.ok && statusAfter.summary.ready === true && statusAfter.summary.requiredInstalled === 3, statusAfter && statusAfter.summary)
      const after = await ev(`Promise.all([window.studyBuddy.settings.get(), (async()=>{ return true })()])`)
      check('DirectML/GPU 配置未被一键流程修改（settings.json 字节一致 + accelMode 不变）', sha256(settingsFile) === isolatedSettingsHash0 && after[0].accelMode === ctx.testSettings.accelMode && after[0].downloadEngine === ctx.testSettings.downloadEngine, { hashSame: sha256(settingsFile) === isolatedSettingsHash0, accel: after[0].accelMode })
      await app.shot('02-env-modal-ready.png')
      fs.writeFileSync(path.join(EVID, 'c3-oneclick-result.json'), JSON.stringify({ ui, statusAfter, logTail: logFull.slice(-1500) }, null, 2))
      fs.writeFileSync(path.join(EVID, 'c3-oneclick-log.txt'), logFull, 'utf8')
    })

    await section('C3 重跑一键下载：已装项跳过不重复下载', async () => {
      const count1 = fs.existsSync(COUNTER) ? fs.readFileSync(COUNTER, 'utf8').split('\n').filter(Boolean).length : 0
      const ytMtime = fs.statSync(path.join(TOOLS, 'yt-dlp.exe')).mtimeMs
      await ev(`document.getElementById('btn-env-setup-all').click()`)
      const done = await waitFor(app, `(() => { const r=document.getElementById('setup-result'); return r && /系统环境已就绪|配置结束|配置失败/.test(r.textContent || '') })()`, 30000)
      await sleep(500)
      const rerun = await ev(`(() => ({ result: document.getElementById('setup-result').textContent, rows: [...document.querySelectorAll('#env-items .env-item')].map((el) => ({ id: el.dataset.id, state: el.dataset.state, err: (el.querySelector('.env-item-error')||{}).textContent || '' })), retryHidden: document.getElementById('btn-env-retry-failed').hidden }))()`)
      const count2 = fs.existsSync(COUNTER) ? fs.readFileSync(COUNTER, 'utf8').split('\n').filter(Boolean).length : 0
      check('重跑：提示已就绪且跳过 3 项、成功 0 项', done === true && /成功 0 项、跳过 3 项/.test(rerun.result), rerun.result)
      check('重跑：模型下载脚本未再次执行、引擎文件未重写', count2 === count1 && fs.statSync(path.join(TOOLS, 'yt-dlp.exe')).mtimeMs === ytMtime, { count1, count2, mtimeSame: fs.statSync(path.join(TOOLS, 'yt-dlp.exe')).mtimeMs === ytMtime })
      check('重跑：3 项必装行状态为 skipped/已安装（无失败）', ['runtime', 'model', 'engine'].every((id) => { const r = rerun.rows.find((x) => x.id === id); return r && ['skipped', 'done', 'installed'].includes(r.state) && !r.err }), rerun.rows)
    })

    await section('C3 单项失败不中断 + 原因/重试按钮 → 重试成功', async () => {
      // 清掉模型目录制造「模型缺失」，并写失败标记让下一次模型下载失败一次
      const modelDir = path.join(TOOLS, 'models', 'sensevoice-small')
      fs.rmSync(modelDir, { recursive: true, force: true })
      fs.writeFileSync(FAIL_MARKER, 'fail-once')
      await ev(`document.getElementById('btn-env-setup-all').click()`)
      const done = await waitFor(app, `(() => { const r=document.getElementById('setup-result'); return r && /失败 1 项|系统环境已就绪|配置结束/.test(r.textContent || '') })()`, 60000)
      await sleep(600)
      const fui = await ev(`(() => {
        const result = document.getElementById('setup-result')
        const rows = [...document.querySelectorAll('#env-items .env-item')].map((el) => ({ id: el.dataset.id, cls: el.className, state: el.dataset.state, err: (el.querySelector('.env-item-error')||{}).textContent || '', text: el.innerText.replace(/\\s+/g,' ').slice(0, 160) }))
        const retry = document.getElementById('btn-env-retry-failed')
        return { result: result.textContent, resultCls: result.className, rows, retryHidden: retry.hidden, retryText: retry.textContent, log: document.getElementById('setup-log').textContent.slice(-500) }
      })()`)
      const modelRow = fui.rows.find((x) => x.id === 'model')
      check('单项失败：整体提示成功 0 项/跳过 2 项/失败 1 项且给出原因', done === true && /失败 1 项/.test(fui.result) && /模拟断网|退出码/.test(fui.result + fui.log), fui.result)
      check('单项失败：只标 model 失败并给失败原因，其它已装项照常跳过', modelRow && /is-failed/.test(modelRow.cls) && modelRow.state === 'failed' && /失败原因：/.test(modelRow.err) && ['runtime', 'engine'].every((id) => { const r = fui.rows.find((x) => x.id === id); return r && /is-installed/.test(r.cls) && r.state === 'skipped' }), fui.rows.map((r) => ({ id: r.id, cls: r.cls, state: r.state })))
      check('单项失败：出现「重试失败项」按钮，其它状态未误报', fui.retryHidden === false && /重试失败项/.test(fui.retryText) && !fs.existsSync(FAIL_MARKER), { retryHidden: fui.retryHidden, retryText: fui.retryText, markerGone: !fs.existsSync(FAIL_MARKER) })
      await app.shot('03-env-modal-failed.png')
      fs.writeFileSync(path.join(EVID, 'c3-failure-result.json'), JSON.stringify(fui, null, 2))
      // 点重试失败项
      await ev(`document.getElementById('btn-env-retry-failed').click()`)
      const done2 = await waitFor(app, `(() => { const r=document.getElementById('setup-result'); return r && /系统环境已就绪/.test(r.textContent || '') })()`, 45000)
      await sleep(500)
      const rui = await ev(`(() => ({ result: document.getElementById('setup-result').textContent, resultCls: document.getElementById('setup-result').className, rows: [...document.querySelectorAll('#env-items .env-item')].map((el) => ({ id: el.dataset.id, state: el.dataset.state, installed: el.classList.contains('is-installed'), err: (el.querySelector('.env-item-error')||{}).textContent || '' })) }))()`)
      check('重试失败项：仅模型重新安装成功，提示系统环境已就绪（成功 1 项、跳过 2 项）', done2 === true && /系统环境已就绪/.test(rui.result) && /成功 1 项、跳过 2 项/.test(rui.result), rui.result)
      check('重试后：model 行恢复已安装且无失败文案', fs.existsSync(path.join(TOOLS, 'models', 'sensevoice-small', 'model.int8.onnx')) && ['runtime', 'model', 'engine'].every((id) => { const r = rui.rows.find((x) => x.id === id); return r && r.installed && !r.err }) && rui.rows.every((r) => !r.err), rui.rows)
      await app.shot('04-env-modal-retried.png')
    })

    await section('C3 兼容：旧通道/设置保存加载仍可用', async () => {
      const compat = await ev(`(async () => {
        const t = await window.studyBuddy.transcribe.status()
        const e = await window.studyBuddy.env.status()
        const d = await window.studyBuddy.settings.get()
        return { hasSetup: typeof window.studyBuddy.transcribe.setup === 'function', hasModelDl: typeof window.studyBuddy.transcribe.downloadModel === 'function', hasEnv: typeof window.studyBuddy.env.setupAll === 'function', transcribeOk: t && typeof t === 'object', envOk: !!e.ok, dml: d.accelMode, engine: d.downloadEngine }
      })()`)
      check('兼容：btn-setup-transcribe/transcribe.setup/model:download 通道仍在，transcribe.status 可调用', compat.hasSetup && compat.hasModelDl && compat.hasEnv && compat.transcribeOk === true, compat)
      check('兼容：设置读取不受新面板影响（accelMode/downloadEngine 原样）', compat.dml === 'cpu' && compat.engine === 'auto', compat)
      // 打开设置保存一次（不改值），确认设置保存/加载正常且 hash 不变
      await openSettingsOther(app, 'other')
      await ev(`document.getElementById('btn-save-settings').click()`)
      await sleep(900)
      check('兼容：设置保存成功且设置字节不变（未写破坏性字段）', sha256(settingsFile) === isolatedSettingsHash0, { same: sha256(settingsFile) === isolatedSettingsHash0 })
      await closeSettings(app)
      // 关闭 env 面板
      await ev(`(() => { const m=document.getElementById('modal-setup'); if (m && !m.hidden) document.getElementById('btn-close-setup').click() })()`)
      await sleep(450)
      check('关闭配置系统环境面板', await ev(`document.getElementById('modal-setup').hidden`))
    })

    /* ================= A/B: N50/N51 AI 修改 UI ================= */
    await section('N50/N51 AI 修改 UI（隔离假 provider）：成功/失败清旧状态+错误码+重试/空壳拒绝', async () => {
      const ev2 = app.ev
      const pid = ctx.longPid
      const adviceDoc = { sections: [{ id: 'sec_0001', key: 'plan', title: '复习路线', blocks: [{ id: 'b_plan01', type: 'paragraph', text: '第一阶段 2 小时', origin: 'source', anchors: [] }] }], quiz: [] }
      const aid = await ev2(`(async () => { const r = await window.studyBuddy.artifacts.create({ projectId: ${JSON.stringify(pid)}, module: 'advice', title: 'n51-ui-advice', doc: ${JSON.stringify(adviceDoc)} }); return r && r.ok ? r.artifactId : '' })()`)
      check('N51 UI：隔离项目创建 advice 夹具成果', Boolean(aid), aid)
      await ev2(`(() => { document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click()); document.getElementById('btn-project-page-back')?.click() })()`)
      await sleep(450)
      let seen = false
      for (let attempt = 0; attempt < 3 && !seen; attempt++) {
        await openProjectPage(app, pid)
        await sleep(500)
        seen = await ev2(`(document.getElementById('project-page').innerText || '').includes('n51-ui-advice')`)
        if (!seen) { await ev2(`document.getElementById('btn-project-page-back')?.click()`); await sleep(400) }
      }
      const clicked = await ev2(`(() => { const target='n51-ui-advice'; for (const el of document.querySelectorAll('#project-page *')) { if (el.children.length===0 && (el.textContent||'').trim()===target) { let p=el.parentElement; while(p && !p.querySelector('button[aria-label="打开产物编辑器"]')) p=p.parentElement; if (p) { const b=p.querySelector('button[aria-label="打开产物编辑器"]'); if (b) { b.click(); return true } } } } const b=document.querySelector('#project-page button[aria-label="打开产物编辑器"]'); if (b) { b.click(); return true } return false })()`)
      await waitFor(app, `!!document.getElementById('art-ai-revise') && !document.getElementById('modal-artifact').hidden`, 8000)
      await sleep(650)
      check('N51 UI：打开产物编辑器并显示 AI 修改卡', Boolean(clicked) && Boolean(await ev2(`!!document.getElementById('art-ai-revise')`)))

      // 1) 成功：建立 v2 并写入「AI 修改完成：v2」
      await ev2(`(() => { const i=document.getElementById('art-ai-revise-input'); i.value='把第一阶段改成 1.5 小时'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click() })()`)
      const ok1 = await waitFor(app, `!!document.getElementById('art-ai-revise-result') && /已更新为 v2/.test(document.getElementById('art-ai-revise-result').textContent||'')`, 12000)
      const st1 = await ev2(`({ status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', artStatus:(document.getElementById('art-status')||{}).textContent||'', retryHidden: document.getElementById('art-ai-revise-retry') ? document.getElementById('art-ai-revise-retry').hidden : null, version:(document.getElementById('art-version-current')||{}).textContent||'' })`)
      check('N51 UI：成功修改建立 v2，状态栏显示「AI 修改完成：v2」且无重试按钮', ok1 === true && /已更新为 v2/.test(st1.status) && /AI 修改完成：v2/.test(st1.artStatus) && st1.retryHidden === true, st1)

      // 2) 失败：清旧「AI 修改完成：vN」、展示错误码、保留输入、出现重试按钮
      ctx.provider.state.failMode = true
      await ev2(`(() => { const i=document.getElementById('art-ai-revise-input'); i.value='把第二阶段改成 1 小时'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click() })()`)
      const failAppeared = await waitFor(app, `(() => { const s=document.getElementById('art-ai-revise-status'); const r=document.getElementById('art-ai-revise-retry'); return s && /错误码/.test(s.textContent||'') && r && r.hidden===false })()`, 12000)
      const st2 = await ev2(`({ status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', artStatus:(document.getElementById('art-status')||{}).textContent||'', retryHidden: document.getElementById('art-ai-revise-retry') ? document.getElementById('art-ai-revise-retry').hidden : null, hasResult: !!document.getElementById('art-ai-revise-result'), input:(document.getElementById('art-ai-revise-input')||{}).value||'', version:(document.getElementById('art-version-current')||{}).textContent||'' })`)
      check('N51 UI：失败清掉旧「AI 修改完成：vN」并列状态，展示错误码并出现重试按钮', failAppeared === true && /错误码：ai-failed/.test(st2.status) && st2.artStatus === '' && st2.retryHidden === false && st2.hasResult === false && st2.input.length > 0 && /当前 v2/.test(st2.version), st2)
      await app.shot('12-n51-revise-failed.png')

      // 3) 重试：恢复 provider → 点重试成功 v3
      ctx.provider.state.failMode = false
      await ev2(`document.getElementById('art-ai-revise-retry').click()`)
      const okRetry = await waitFor(app, `!!document.getElementById('art-ai-revise-result') && /已更新为 v3/.test(document.getElementById('art-ai-revise-result').textContent||'')`, 12000)
      const stR = await ev2(`({ result:(document.getElementById('art-ai-revise-result')||{}).textContent||'', status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', artStatus:(document.getElementById('art-status')||{}).textContent||'' })`)
      check('N51 UI：点击重试使用原指令重新调用并成功生成 v3', okRetry === true && /已更新为 v3/.test(stR.result) && /AI 修改完成：v3/.test(stR.artStatus), stR)

      // 4) N50 空壳：仅引导语的 bullets 被拒（ai-empty-shell），版本不变，原始返回落盘
      await ev2(`(() => { const i=document.getElementById('art-ai-revise-input'); i.value='补充时间片轮转易错点 [shell]'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click() })()`)
      const shellDone = await waitFor(app, `(() => { const s=document.getElementById('art-ai-revise-status'); return s && /ai-empty-shell/.test(s.textContent||'') })()`, 12000)
      const st3 = await ev2(`({ status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', version:(document.getElementById('art-version-current')||{}).textContent||'', retryHidden: document.getElementById('art-ai-revise-retry') ? document.getElementById('art-ai-revise-retry').hidden : null, artStatus:(document.getElementById('art-status')||{}).textContent||'' })`)
      check('N50 UI：仅引导语的 bullets 空壳被判失败（错误码 ai-empty-shell）且版本不变、可重试', shellDone === true && /缺少条目正文/.test(st3.status) && /当前 v3/.test(st3.version) && st3.retryHidden === false && st3.artStatus === '', st3)
      let rawFile = ''
      const walkRaw = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkRaw(p); else if (e.name === 'ai-revise-last-raw.json') rawFile = p } }
      try { walkRaw(path.join(HOME, 'data', 'projects')) } catch {}
      let rawText = ''
      try { rawText = fs.readFileSync(rawFile, 'utf8') } catch {}
      check('N50/N51 UI：模型原始返回落盘到隔离产物目录 ai-revise-last-raw.json', /ai-revise-last-raw\.json$/.test(rawFile) && /ai-empty-shell/.test(rawText) && /补充易错点/.test(rawText), rawFile)
      await app.shot('13-n51-shell-rejected.png')
      await ev2(`document.querySelector('#modal-artifact .modal-close')?.click()`)
      await sleep(450)
      fs.writeFileSync(path.join(EVID, 'n50-n51-ui.json'), JSON.stringify({ st1, st2, stR, st3, rawFile, rawPreview: rawText.slice(0, 600) }, null, 2))
    })

    /* ================= A/B: 布局与 DSF ================= */
    await section('N52/N53/N54 布局矩阵（960/640/1100 + DSF 1.5/1.75）', async () => {
      const scenarios = [
        { name: '960x790 dsf1', w: 960, h: 790, dsf: 1 },
        { name: '640x790 dsf1', w: 640, h: 790, dsf: 1 },
        { name: '1100x790 dsf1.25', w: 1100, h: 790, dsf: 1.25 },
        { name: '1100x790 dsf1.5', w: 1100, h: 790, dsf: 1.5 },
        { name: '960x790 dsf1.5', w: 960, h: 790, dsf: 1.5 },
        { name: '1390x783 dsf1.75', w: 1390, h: 783, dsf: 1.75 },
        { name: '1100x790 dsf1.75', w: 1100, h: 790, dsf: 1.75 },
        { name: '786x790 dsf1.25', w: 786, h: 790, dsf: 1.25 }
      ]
      const matrix = []
      for (const sc of scenarios) {
        await app.setView(sc.w, sc.h, sc.dsf)
        await sleep(350)
        // 回首页 + 关闭弹窗
        await goHome(app)
        // 顶栏标题不压成「新…」
        const top = await ev(JS_MEASURE_TOP)
        // 脚注不被中间省略
        const foot = await ev(JS_MEASURE_FOOT)
        // 设置→其他设置 三开关
        await openSettingsOther(app, 'other')
        const sw = await ev(JS_MEASURE_SWITCHES)
        // 设置切页签滚动重置（先滚到中部再切回其他）
        if (sc.name === '1390x783 dsf1.75' || sc.name === '960x790 dsf1') {
          await ev(`(() => { const mb=document.querySelector('#modal-settings .modal-body'); if (mb) mb.scrollTop = 420 })()`)
          await ev(`document.querySelector('#settings-tabs .tab[data-tab="api"]').click()`)
          await sleep(500)
          await ev(`document.querySelector('#settings-tabs .tab[data-tab="other"]').click()`)
          await sleep(700)
        }
        const scrollReset = await ev(`(() => { const mb=document.querySelector('#modal-settings .modal-body'); const pane=document.getElementById('pane-other'); const row=document.querySelector('#pane-other .feature-switch-row'); const mr=mb.getBoundingClientRect(); const rr=row?row.getBoundingClientRect():null; return { scrollTop: mb.scrollTop, rowVisible: !!rr && rr.width > 0 && rr.top >= mr.top - 2 && rr.bottom <= mr.bottom + 2, rowTop: rr?rr.top:null, bodyTop: mr.top, paneActive: pane.classList.contains('active'), paneDisplay: getComputedStyle(pane).display, paneCls: pane.className, tabsActive: [...document.querySelectorAll('#settings-tabs .tab.active')].map(x=>x.dataset.tab) } })()`)
        if (['640x790 dsf1', '1100x790 dsf1.5', '960x790 dsf1'].includes(sc.name)) await app.shot(`05-switches-${sc.w}x${sc.h}-dsf${sc.dsf}.png`)
        await closeSettings(app)
        // 学习工具页签
        await ev(`document.getElementById('btn-expert-hub').click()`)
        const expOpen = await waitFor(app, `!document.getElementById('modal-expert').hidden`, 6000)
        await sleep(550)
        const tabs = expOpen ? await ev(JS_MEASURE_TABS) : { error: 'not-open' }
        if (['640x790 dsf1', '960x790 dsf1', '1100x790 dsf1.5', '1100x790 dsf1.75'].includes(sc.name)) await app.shot(`06-expert-tabs-${sc.w}x${sc.h}-dsf${sc.dsf}.png`)
        await ev(`(() => { const b=document.getElementById('btn-expert-close'); if (b) b.click() })()`)
        await sleep(450)
        // 项目工作台标题/徽章
        let head = null
        try {
          const opened = await openProjectPage(app, ctx.longPid)
          if (opened) head = await ev(JS_MEASURE_HEAD)
        } catch (e) { head = { error: String(e && e.message || e) } }
        if (['640x790 dsf1', '1390x783 dsf1.75', '1100x790 dsf1.75', '960x790 dsf1.5'].includes(sc.name)) await app.shot(`07-project-${sc.w}x${sc.h}-dsf${sc.dsf}.png`)
        await ev(`(() => { const b=document.getElementById('btn-project-page-back'); if (b) b.click() })()`)
        await sleep(300)
        matrix.push({ sc: sc.name, top, foot, sw, scrollReset, tabs, head })
        check(`N54 顶栏「新对话」不被压缩（${sc.name}）`, top && top.text === '新对话' && !top.clipped && top.w >= 34, top)
        check(`N54 脚注不被「…」截断（${sc.name}）`, foot && foot.hint && foot.hint.textOverflow !== 'ellipsis' && foot.hint.scrollW <= foot.hint.clientW + 1 && foot.hint.lines <= 2.5, foot)
        check(`N52 三开关不重叠不溢出（${sc.name}）`, sw && sw.count >= 3 && sw.overlaps.length === 0 && sw.outOfPane === 0 && sw.rects.slice(0, 3).every((r) => r.vis && r.input && r.w > 40), sw)
        check(`N54 切页签滚动回到顶部且三开关行可见（${sc.name}）`, scrollReset && scrollReset.scrollTop === 0 && scrollReset.rowVisible === true, scrollReset)
        check(`N53 学习工具页签全部可见（≥8 个，无横向裁切）（${sc.name}）`, tabs && tabs.count >= 8 && tabs.clipped.length === 0 && tabs.scrollW <= tabs.clientW + 1, tabs)
        check(`N53 项目标题不竖排、活动中徽章不掉行（${sc.name}）`, head && head.title && head.lines <= 2 && head.titleW > 60 && head.whiteSpace === 'nowrap' && head.badge && head.badge.sameRow === true, head)
      }
      fs.writeFileSync(path.join(EVID, 'layout-matrix.json'), JSON.stringify(matrix, null, 2))
    })

    await section('N53 640×360 矮视口 hero 标题不被顶出', async () => {
      await app.setView(640, 360, 1)
      await sleep(350)
      await goHome(app)
      await sleep(400)
      const h = await ev(`(() => { const hero=document.getElementById('hero'); const big=hero?hero.querySelector('.big'):null; if(!hero||!big) return {error:'no-hero'}; const hr=hero.getBoundingClientRect(); const br=big.getBoundingClientRect(); return { heroHidden: hero.hidden, bigText: big.textContent.trim(), bigTop: br.top, bigBottom: br.bottom, bigH: br.height, bigW: br.width, heroTop: hr.top, vh: window.innerHeight, vw: window.innerWidth, visible: br.top >= 0 && br.bottom <= window.innerHeight && br.width > 100 && br.height > 0 } })()`)
      check('N53 640×360：hero 标题完整位于视口内', h && h.visible === true && h.bigTop >= 0 && h.bigBottom <= h.vh, h)
      await app.shot('08-hero-640x360.png')
      await app.setView(640, 790, 1)
      await sleep(300)
      await goHome(app)
      await app.shot('09-home-640x790.png')
    })

    await section('负控：注入旧样式故障时测量必须判红', async () => {
      await app.setView(640, 790, 1)
      await sleep(300)
      const inject = async (id, css) => ev(`(() => { let s=document.getElementById('${id}'); if(!s){ s=document.createElement('style'); s.id='${id}'; document.head.appendChild(s) } s.textContent=${JSON.stringify(css)} })()`)
      const remove = async (id) => ev(`(() => { const s=document.getElementById('${id}'); if(s) s.remove() })()`)
      // 1) 旧 grid 三开关覆盖（含旧 label nowrap/ellipsis 规则）
      await openSettingsOther(app, 'other')
      await inject('neg101-sw', '#pane-other .feature-switch-row{display:grid!important;grid-template-columns:repeat(3,minmax(0,1fr)) auto!important;flex-wrap:nowrap!important;gap:8px!important}#pane-other .feature-switch-row .switch-item{flex:none!important;justify-self:start!important;min-width:auto!important;max-width:none!important;white-space:nowrap!important}#pane-other .feature-switch-row .switch-item .switch-label{white-space:nowrap!important;overflow:visible!important;text-overflow:clip!important}')
      await sleep(250)
      const negSw = await ev(JS_MEASURE_SWITCHES)
      await remove('neg101-sw')
      await closeSettings(app)
      // 2) 旧项目标题允许折行 + 窄容器
      await openProjectPage(app, ctx.longPid)
      await inject('neg101-title', '#project-page .project-page-title{white-space:normal!important;flex:1 1 20px!important;width:24px!important;min-width:0!important;overflow-wrap:anywhere!important}')
      await sleep(250)
      const negHead = await ev(JS_MEASURE_HEAD)
      await remove('neg101-title')
      await ev(`(() => { const b=document.getElementById('btn-project-page-back'); if (b) b.click() })()`)
      await sleep(300)
      // 3) 旧页签不换行裁切
      await ev(`document.getElementById('btn-expert-hub').click()`)
      await waitFor(app, `!document.getElementById('modal-expert').hidden`, 5000)
      await sleep(450)
      await inject('neg101-tabs', '#expert-pick.expert-pick{flex-wrap:nowrap!important;overflow-x:auto!important;overflow-y:hidden!important}')
      await sleep(250)
      const negTabs = await ev(JS_MEASURE_TABS)
      await remove('neg101-tabs')
      await ev(`document.getElementById('btn-expert-close')?.click()`)
      await sleep(350)
      // 4) 旧脚注省略号
      await goHome(app)
      await inject('neg101-foot', '.foot-note .foot-hint-center{white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important;display:block!important;max-width:120px!important;flex:0 0 120px!important;min-width:0!important}')
      await sleep(250)
      const negFoot = await ev(JS_MEASURE_FOOT)
      await remove('neg101-foot')
      const neg = { switchesRed: negSw.overlaps.length > 0 || negSw.outOfPane > 0, headRed: negHead.lines >= 3 || negHead.titleW <= 60, tabsRed: negTabs.clipped.length > 0 || negTabs.scrollW > negTabs.clientW + 1, footRed: negFoot.hint.textOverflow === 'ellipsis' || negFoot.hint.scrollW > negFoot.hint.clientW + 1 }
      check('负控：旧三开关 grid/竖排标题/页签裁切/脚注省略号均能被测量判红', neg.switchesRed && neg.headRed && neg.tabsRed && neg.footRed, neg)
      fs.writeFileSync(path.join(EVID, 'negative-controls.json'), JSON.stringify({ neg, negSw, negHead, negTabs, negFoot }, null, 2))
    })

    await app.close()
    app = null

    /* ================= 真实 --force-device-scale-factor=1.5（模拟 Windows 150% 缩放） ================= */
    await section('真实 DSF 1.5 启动：autoCollapse DIP 判定与布局', async () => {
      app = await launchElectron({ cdpPort: CDP_PORT_B, port: PORT + 1, userData: 'runtime-cdp-b', extraArgs: ['--force-device-scale-factor=1.5'] })
      const ev = app.ev
      const envInfo = await ev(`({ innerW: window.innerWidth, innerH: window.innerHeight, availW: screen.availWidth, availH: screen.availHeight, dpr: window.devicePixelRatio })`)
      fs.writeFileSync(path.join(EVID, 'dsf15-environment.json'), JSON.stringify(envInfo, null, 2))
      check('真实 DSF1.5：devicePixelRatio=1.5 且屏幕可用区为 DIP', envInfo.dpr === 1.5 && envInfo.availW > 0 && envInfo.availH > 0, envInfo)
      // 真实 DSF 下默认宽度：三开关/页签/标题
      await openSettingsOther(app, 'other')
      const sw = await ev(JS_MEASURE_SWITCHES)
      check('真实 DSF1.5：设置→其他设置三开关不重叠不溢出', sw && sw.overlaps.length === 0 && sw.outOfPane === 0 && sw.rects.slice(0, 3).every((r) => r.vis && r.input), sw)
      await app.shot('10-real-dsf15-settings-other.png')
      await closeSettings(app)
      const top = await ev(JS_MEASURE_TOP)
      check('真实 DSF1.5：顶栏「新对话」不被压缩', top && top.text === '新对话' && !top.clipped && top.w >= 34, top)
      await ev(`document.getElementById('btn-expert-hub').click()`)
      await waitFor(app, `!document.getElementById('modal-expert').hidden`, 5000)
      await sleep(500)
      const tabs = await ev(JS_MEASURE_TABS)
      check('真实 DSF1.5：学习工具页签全部可见', tabs && tabs.count >= 8 && tabs.clipped.length === 0 && tabs.scrollW <= tabs.clientW + 1, tabs)
      await app.shot('11-real-dsf15-expert-tabs.png')
      await ev(`document.getElementById('btn-expert-close')?.click()`)
      await sleep(400)

      // autoCollapse：使用与渲染一致的 DIP 尺寸比较；不修改窗口大小
      const state0 = await ev(`window.studyBuddy.windowState()`)
      const m0 = await ev(`(() => { const a = window.innerWidth * window.innerHeight, b = screen.availWidth * screen.availHeight; return { ratio: a / b, innerW: window.innerWidth, innerH: window.innerHeight, availW: screen.availWidth, availH: screen.availHeight } })()`)
      await ev(`window.__sbAutoCollapseBySize()`)
      await sleep(500)
      const collapsed0 = await ev(`document.body.classList.contains('side-collapsed')`)
      const state1 = await ev(`window.studyBuddy.windowState()`)
      const expectSmall0 = m0.ratio < 0.50
      check('autoCollapse：真实 DSF1.5 下判定与 DIP 视口/屏幕比例一致（不误判）', collapsed0 === expectSmall0, { m0, collapsed0, expectSmall0, bounds0: state0.bounds, bounds1: state1.bounds })
      check('autoCollapse：判定过程不修改窗口大小（bounds 前后一致）', JSON.stringify(state0.bounds) === JSON.stringify(state1.bounds), { b0: state0.bounds, b1: state1.bounds })
      // 再触发一次小窗口/大窗口切换：用 Emulation 不可靠（window.innerWidth 变但窗口实际不变），改用真实窗口最小尺寸：尝试用 window.resizeTo 缩小
      const resized = await ev(`(async () => { try { window.resizeTo(640, 560) } catch {} await new Promise(r=>setTimeout(r,600)); const ws = await window.studyBuddy.windowState(); return { innerW: window.innerWidth, innerH: window.innerHeight, bounds: ws.bounds, availW: screen.availWidth, availH: screen.availHeight } })()`)
      await ev(`window.__sbAutoCollapseBySize()`)
      await sleep(500)
      const collapsedSmall = await ev(`document.body.classList.contains('side-collapsed')`)
      const ratioResized = resized.innerW * resized.innerH / (resized.availW * resized.availH)
      check('autoCollapse：真实缩小窗口后按 DIP 比例 <50% 才收起侧栏', collapsedSmall === (ratioResized < 0.50), { resized, ratioResized, collapsedSmall })
      // 恢复窗口
      await ev(`(async () => { try { window.resizeTo(1280, 688) } catch {} await new Promise(r=>setTimeout(r,600)) })()`)
      await ev(`window.__sbAutoCollapseBySize()`)
      await sleep(500)
      const collapsedBack = await ev(`document.body.classList.contains('side-collapsed')`)
      const mBack = await ev(`(() => ({ ratio: window.innerWidth * window.innerHeight / (screen.availWidth * screen.availHeight), innerW: window.innerWidth, innerH: window.innerHeight }))()`)
      check('autoCollapse：恢复大窗口后按 DIP 比例 ≥50% 重新展开侧栏', collapsedBack === (mBack.ratio < 0.50), { mBack, collapsedBack })
      fs.writeFileSync(path.join(EVID, 'autocollapse-real-dsf15.json'), JSON.stringify({ m0, collapsed0, expectSmall0, bounds0: state0.bounds, bounds1: state1.bounds, resized, ratioResized, collapsedSmall, mBack, collapsedBack, logTail: String(app.logs()).slice(-1200) }, null, 2))
      await app.close()
      app = null
    })
  } finally {
    if (app) { try { await app.close() } catch {} }
    try { provider.server.close() } catch {}
    // 清理临时 electron 进程
    try {
      const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${path.basename(TMP)}*101-test*' -or $_.CommandLine -like '*tools-101*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch {} }`], { encoding: 'utf8', timeout: 15000 })
      void ps
    } catch {}
  }

  // 断言真实数据未被触碰
  const realSettingsAfter = sha256(path.join(ROOT, 'data', 'settings.json'))
  const realToolsAfter = (() => {
    const h = crypto.createHash('sha256')
    for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe', 'transcribe.py', 'download-model.py', 'setup-transcribe.ps1']) {
      const f = path.join(REAL_TOOLS, n)
      h.update(n + ':' + (fs.existsSync(f) ? sha256(f) : 'missing'))
    }
    return h.digest('hex')
  })()
  check('隔离保证：真实 data/settings.json 哈希前后一致', realSettingsAfter === baselineRealSettingsHash, { before: baselineRealSettingsHash.slice(0, 12), after: realSettingsAfter.slice(0, 12) })
  check('隔离保证：真实 tools 关键文件哈希前后一致（仅读取）', realToolsAfter === baselineRealToolsHash)

  fs.writeFileSync(path.join(EVID, 'e2e-results.json'), JSON.stringify({ pass, fail, results, at: new Date().toISOString() }, null, 2))
  console.log(`\n=== 第101轮 v1.15.4 隔离 E2E：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
