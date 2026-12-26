'use strict'

// 第102轮 v1.15.5 隔离真机 E2E（Electron + CDP）：
//  §4 首次转码强制性能测试门（不可关/应用后放行/结果复用/失败出口/扩展 perfState+perfRun+capture 门）
//  §5 课程总结↔学习建议 切换动画无冲突/快速连点/无残影
//  §1 导入视频网址框分享文案自动提取 + 无链接提示
//  §3 首页/项目页冗余提示已从 DOM 删除（保护正控仍在）
// 运行：node tools/test-v1155-e2e.cjs
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const REAL_TOOLS = path.join(ROOT, 'tools')
const EVID = path.join(ROOT, 'evidence', '102-perf-gate-and-prompts')
const SHOTS = path.join(EVID, 'shots')
const TMP = path.join(ROOT, 'tmp-test')
const HOME = path.join(TMP, 'home-102-e2e')
const TOOLS = path.join(TMP, 'tools-102')
const FAIL_MARKER = path.join(TMP, 'perf-fail-102.marker')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = 39821
const CDP_PORT = 9493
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
const getJson = (url) => new Promise((resolve, reject) => { const req = http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d }); res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } }) }); req.on('error', reject); req.setTimeout(2500, () => { req.destroy(); reject(new Error('timeout')) }) })
function postJson(port, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {})
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch { resolve({ raw: b }) } })
    })
    req.on('error', reject)
    req.end(data)
  })
}
function getRaw(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET' }, (res) => {
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch { resolve({ raw: b }) } })
    })
    req.on('error', reject)
    req.end()
  })
}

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
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const evalRaw = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 30000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; return { ok: false, error: (d.exception && (d.exception.description || d.exception.value)) || d.text } }
    return { ok: true, value: r.result ? r.result.value : undefined }
  }
  const ev = async (expr, timeout) => { const r = await evalRaw(expr, timeout); if (!r.ok) throw new Error('eval failed: ' + String(r.error).slice(0, 300) + ' :: ' + expr.slice(0, 120)); return r.value }
  const shot = async (name) => { fs.mkdirSync(SHOTS, { recursive: true }); const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64')) }
  const close = async () => { try { ws.close() } catch {} }
  return { send, eval: evalRaw, ev, shot, errs, close }
}
async function waitFor(app, expr, timeout) {
  const t0 = Date.now()
  while (Date.now() - t0 < (timeout || 12000)) {
    const r = await app.eval(expr)
    if (r.ok && r.value) return r.value
    await sleep(150)
  }
  return null
}

function prepare() {
  fs.mkdirSync(TMP, { recursive: true })
  for (const p of [HOME, TOOLS]) { try { fs.rmSync(p, { recursive: true, force: true }) } catch {} }
  try { fs.rmSync(FAIL_MARKER, { force: true }) } catch {}
  fs.mkdirSync(HOME, { recursive: true })
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  // 隔离 settings：不含 perfTestedAt（全新用户）；无真实凭据
  const settings = { baseUrl: '', model: '', model2: '', model3: '', modelMode: 'general', apiKey: '', aiMode: 'standard', accelMode: 'auto', transSpeed: 'balanced', downloadEngine: 'auto', totalCheckEvery: 0, profile: {} }
  fs.writeFileSync(path.join(HOME, 'data', 'settings.json'), JSON.stringify(settings, null, 2))
  // 隔离 tools：pyenv/vendor/models 用 junction 复用真实运行时；perf-bench.py 为快速 stub（不触碰真实 tools）
  fs.mkdirSync(TOOLS, { recursive: true })
  for (const dir of ['pyenv', 'vendor', 'models']) {
    const src = path.join(REAL_TOOLS, dir)
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(TOOLS, dir), 'junction')
  }
  for (const n of ['transcribe.py', 'download-model.py']) {
    const src = path.join(REAL_TOOLS, n)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(TOOLS, n))
  }
  // 轻量占位下载引擎（仅满足 isReady 存在性检查，实际转码不在本轮验收范围）
  for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(TOOLS, n), 'stub')
  const speech = path.join(REAL_TOOLS, 'perf-speech-120s.wav')
  if (fs.existsSync(speech)) fs.copyFileSync(speech, path.join(TOOLS, 'perf-speech-120s.wav'))
  else fs.writeFileSync(path.join(TOOLS, 'perf-speech-120s.wav'), Buffer.alloc(1024, 1))
  const bench = `import json, os, sys, time
args = sys.argv[1:]
out = args[args.index('--out') + 1] if '--out' in args else ''
fail = os.environ.get('SB1155_PERF_FAIL')
if fail and os.path.exists(fail):
    sys.stderr.write('模拟性能测试失败：perf-bench 故障\\n')
    sys.exit(1)
time.sleep(0.15)
data = {
  'ok': True, 'timing': 'warm', 'dur': 0.9, 'recommend': 'gpu', 'recGpu': True, 'gainVsSecond': 0.2, 'note': 'stub',
  'modes': [
    {'id': 'cpu', 'ok': True, 'wall': 1.4, 'rtf': 0.012, 'engine': 'sensevoice', 'provider': 'CPUExecutionProvider', 'load': 0.1},
    {'id': 'gpu', 'ok': True, 'wall': 1.0, 'rtf': 0.008, 'engine': 'sensevoice', 'provider': 'DmlExecutionProvider', 'load': 0.2},
    {'id': 'parallel', 'ok': True, 'wall': 1.1, 'rtf': 0.009, 'engine': 'sensevoice', 'provider': 'DmlExecutionProvider', 'load': 0.2},
  ],
}
with open(out, 'w', encoding='utf-8') as f:
    json.dump(data, f)
`
  fs.writeFileSync(path.join(TOOLS, 'perf-bench.py'), bench, 'utf8')
}

async function launch() {
  const env = Object.assign({}, process.env, {
    STUDY_BUDDY_HOME: HOME, STUDY_BUDDY_TOOLS_DIR: TOOLS, STUDY_BUDDY_PORT: String(PORT), STUDY_BUDDY_NO_DEMO_LOGS: '1', SB1155_PERF_FAIL: FAIL_MARKER,
  })
  const child = spawn(ELECTRON, [APP, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(HOME, 'runtime-cdp')}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 160; i++) {
    try { const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`); target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || '')); if (target && target.webSocketDebuggerUrl) break } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target: ' + logs.slice(-500)) }
  const app = await attachCdp(target.webSocketDebuggerUrl)
  app.child = child
  app.logs = () => logs
  const wsClose = app.close
  app.close = async () => { try { await wsClose() } catch {}; try { child.kill() } catch {}; try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}; await sleep(600) }
  await waitFor(app, `!!(window.studyBuddy && (document.getElementById('side-ver')||{}).textContent||'').trim().length > 1`, 30000)
  await sleep(900)
  return app
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  prepare()
  const settingsFile = path.join(HOME, 'data', 'settings.json')
  const realSettingsBefore = (() => { try { return require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
  let app = null
  try {
    app = await launch()
    const ev = app.ev

    /* ============ §1 UI 文案抽取 ============ */
    await section('§1 导入视频网址框：分享文案自动提取/无链接提示', async () => {
      const share = '4.38 :0pm VYm:/ 10/24 U@l.CU 弃用几千字保姆规则？ / 38行Skill深度实测 # AI新星计划 # 提示词 # 抖音前沿科技首发计划  https://v.douyin.com/Pbo88RTPq08/ 复制此链接，打开Dou音搜索，直接观看视频！'
      await ev(`document.getElementById('btn-local-transcode').click()`)
      await waitFor(app, `!document.getElementById('modal-media').hidden`, 5000)
      await sleep(350)
      const r = await ev(`(() => {
        const i = document.getElementById('url-input')
        i.value = ${JSON.stringify(share)}
        i.dispatchEvent(new Event('input', { bubbles: true }))
        const btn = document.getElementById('btn-media-start')
        const st = document.getElementById('url-status')
        const extracted = { value: i.value, disabled: btn.disabled, status: st ? st.textContent : '' }
        i.value = '纯文字没有网址 复制打开抖音'
        i.dispatchEvent(new Event('input', { bubbles: true }))
        i.dispatchEvent(new Event('blur', { bubbles: true }))
        const noUrl = { disabled: btn.disabled, status: st ? st.textContent : '' }
        i.value = 'http://example.com/a?x=1&y=2。'
        i.dispatchEvent(new Event('input', { bubbles: true }))
        const httpOk = { value: i.value, disabled: btn.disabled }
        return { extracted, noUrl, httpOk }
      })()`)
      check('§1 首页网址框：粘贴抖音分享文案自动提取为短链且按钮可点、提示已提取', r.extracted.value === 'https://v.douyin.com/Pbo88RTPq08/' && r.extracted.disabled === false && /已从文案中提取网址/.test(r.extracted.status), r.extracted)
      check('§1 首页网址框：无链接文本按钮禁用并提示「没识别到网址」', r.noUrl.disabled === true && /没识别到网址/.test(r.noUrl.status), r.noUrl)
      check('§1 首页网址框：http:// 链接与尾部全角标点可识别', r.httpOk.value === 'http://example.com/a?x=1&y=2' && r.httpOk.disabled === false, r.httpOk)
      await app.shot('01-url-extract.png')
      // 关掉导入弹窗
      await ev(`document.getElementById('btn-media-cancel').click()`)
      await sleep(450)
    })

    /* ============ §4 首次性能测试强制门 ============ */
    await section('§4 首次转码强制性能测试门（不可关闭 → 应用后放行 → 复用 → 失败出口）', async () => {
      // 扩展侧先验证全新 home：/ext/perfState needTest=true；/ext/captureLesson 被强制门拦截
      const st0 = await getRaw(PORT, '/ext/perfState')
      check('§4 扩展 /ext/perfState：全新 home needTest=true', st0 && st0.state && st0.state.needTest === true, st0)
      const cap0 = await postJson(PORT, '/ext/captureLesson', { tabId: 1, srcs: ['http://127.0.0.1:9/a.mp4'], title: 'x', pageUrl: 'https://example.com/' })
      check('§4 扩展 /ext/captureLesson：未做性能测试时返回 perf-test-required（不静默绕过）', cap0 && cap0.ok === false && cap0.error === 'perf-test-required' && cap0.needTest === true, cap0)
      // 触发 UI 首次转码：导入视频 → 网址 → 开始转成文字
      await ev(`document.getElementById('btn-local-transcode').click()`)
      await waitFor(app, `!document.getElementById('modal-media').hidden`, 5000)
      await sleep(300)
      await ev(`(() => { const i=document.getElementById('url-input'); i.value='http://127.0.0.1:9/never.mp4'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('btn-media-start').click() })()`)
      const opened = await waitFor(app, `!document.getElementById('mask-perf').hidden`, 8000)
      check('§4 首次点「开始转成文字」→ 必先弹出性能测试强制弹窗', opened === true)
      await waitFor(app, `document.getElementById('perf-rows') && document.getElementById('perf-rows').querySelectorAll('tr').length === 3 && !document.getElementById('perf-apply').disabled`, 20000)
      await sleep(300)
      const forced = await ev(`(() => { const close=document.getElementById('perf-close'); const st=document.getElementById('perf-state'); return { closeDisplay: close ? getComputedStyle(close).display : '', rows: document.querySelectorAll('#perf-rows tr').length, applyDisabled: document.getElementById('perf-apply').disabled, checked: (document.querySelector('#perf-rows input[name=perfmode]:checked')||{}).value||'', gate: window.__sbPerfGateState(), title: (document.querySelector('#mask-perf .modal-head')||{}).textContent||'', sub: (document.querySelector('#mask-perf .modal-sub')||{}).textContent||'' } })()`)
      check('§4 三档全部列出（CPU/GPU/自动），默认选中推荐档 gpu，× 隐藏', forced.rows === 3 && forced.applyDisabled === false && forced.checked === 'gpu' && forced.closeDisplay === 'none' && /开始转码前先做一次性能测试/.test(forced.title), forced)
      check('§4 强制模式说明文案（首次必须测试/应用后开始）', /首次使用必须先完成一次性能测试/.test(forced.sub) && forced.gate.force === true && forced.gate.pending >= 1, { sub: forced.sub, gate: forced.gate })
      // 尝试 × / Esc / 遮罩 均不能关闭
      await ev(`(() => { const c=document.getElementById('perf-close'); if(c) c.click(); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})); const mask=document.getElementById('mask-perf'); mask.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true})); })()`)
      await sleep(350)
      const stillOpen = await ev(`!document.getElementById('mask-perf').hidden`)
      check('§4 强制模式：点 × / 按 Esc / 点遮罩均无法跳过', stillOpen === true)
      await app.shot('02-perf-gate-forced.png')
      // 点「应用所选模式」
      await ev(`document.getElementById('perf-apply').click()`)
      const closed = await waitFor(app, `document.getElementById('mask-perf').hidden === true`, 8000)
      await sleep(600)
      const sAfter = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
      check('§4 应用所选模式 → 写入 perfTestedAt/accelMode/perfResult(timing=warm) 并关闭弹窗', closed === true && Boolean(sAfter.perfTestedAt) && sAfter.accelMode === 'gpu' && sAfter.perfResult && sAfter.perfResult.timing === 'warm' && Array.isArray(sAfter.perfResult.modes) && sAfter.perfResult.modes.length === 3, { closed, testedAt: sAfter.perfTestedAt, accelMode: sAfter.accelMode, timing: sAfter.perfResult && sAfter.perfResult.timing })
      check('§4 应用后转码继续（导入视频弹窗关闭 / 门已释放）', await ev(`document.getElementById('modal-media').hidden === true && window.__sbPerfGateState().force === false`))
      // 取消刚启动的后台网址转写并等队列空闲，避免影响后续扩展 perfRun 的「正在转码中」保护
      try { await ev(`window.studyBuddy.url.cancel()`) } catch {}
      await waitFor(app, `window.studyBuddy.media.current().then((r) => !(r && r.queue && r.queue.busy))`, 20000)
      await sleep(400)
      // 已有有效结果：再次调用守卫直接放行且不弹窗
      await ev(`document.getElementById('mask-perf').hidden = true`)
      const gate2 = await ev(`(async () => { const ok = await window.__sbEnsurePerfTested(); return { ok, force: window.__sbPerfGateState().force, hidden: document.getElementById('mask-perf').hidden } })()`)
      check('§4 已有有效结果后再次转码：直接放行、不再弹窗', gate2.ok === true && gate2.force === false && gate2.hidden === true, gate2)
      // 旧冷计时结果作废：改 timing=cold → needTest=true；并制造三档全失败 → 弹窗给原因与关闭出口
      await ev(`(async () => { await window.studyBuddy.settings.set({ perfResult: { timing: 'cold', modes: [{ id: 'cpu', ok: true }] } }) })()`)
      fs.writeFileSync(FAIL_MARKER, 'fail')
      const nt = await ev(`window.studyBuddy.perf.needTest()`)
      check('§4 旧冷计时(timing!=warm)结果作废：needTest=true', nt && nt.ok && nt.needTest === true, nt && { needTest: nt.needTest })
      await ev(`(() => { window.__gateRes = null; window.__sbEnsurePerfTested().then((v) => { window.__gateRes = v }) })()`)
      await waitFor(app, `!document.getElementById('mask-perf').hidden && /性能测试失败/.test((document.getElementById('perf-state')||{}).textContent||'')`, 20000)
      await sleep(500)
      const failUi = await ev(`(() => { const st=document.getElementById('perf-state'); const note=document.getElementById('perf-note'); const c=document.getElementById('perf-close'); return { state: st ? st.textContent : '', note: note ? note.textContent : '', closeDisplay: c ? getComputedStyle(c).display : '', gate: window.__sbPerfGateState() } })()`)
      check('§4 三档全失败：显示人话原因 + 怎么修 + 允许关闭（不卡死）', /性能测试失败/.test(failUi.state) && /怎么修/.test(failUi.note) && failUi.closeDisplay !== 'none' && failUi.gate.force === true && failUi.gate.failed === true, failUi)
      await app.shot('03-perf-gate-failed.png')
      await ev(`document.getElementById('perf-close').click()`)
      const failedClosed = await waitFor(app, `document.getElementById('mask-perf').hidden === true`, 5000)
      await sleep(300)
      const gateRes = await ev(`window.__gateRes === false`)
      const sCold = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
      check('§4 失败关闭后：放入本次转码（守卫返回 false）且未写假结果/未卡死', failedClosed === true && gateRes === true && !sCold.perfResult || sCold.perfResult.timing === 'cold', { failedClosed, gateRes, timing: sCold.perfResult && sCold.perfResult.timing })
      // 扩展 /ext/perfRun 可触发并保存（移除失败标记）；/ext/perfState 转为 false
      fs.rmSync(FAIL_MARKER, { force: true })
      const run = await postJson(PORT, '/ext/perfRun', { speed: 'balanced' })
      const st1 = await getRaw(PORT, '/ext/perfState')
      const sRun = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
      check('§4 扩展 /ext/perfRun：后台跑三模式并自动保存最佳模式；/ext/perfState → needTest=false', run && run.ok === true && run.ran === true && run.needTest === false && st1 && st1.state && st1.state.needTest === false && sRun.perfResult && sRun.perfResult.timing === 'warm' && sRun.accelMode === 'gpu', { run, needTest: st1 && st1.state && st1.state.needTest, saved: sRun.accelMode, timing: sRun.perfResult && sRun.perfResult.timing })
      const cap1 = await postJson(PORT, '/ext/captureLesson', { tabId: 1, srcs: [], title: 'x', pageUrl: 'https://example.com/' })
      check('§4 已测后 /ext/captureLesson 不再返回 perf-test-required', !(cap1 && cap1.error === 'perf-test-required'), cap1)
    })

    /* ============ §5 动画冲突 ============ */
    await section('§5 学习工具 课程总结↔学习建议 切换动画无冲突/无抽搐', async () => {
      await ev(`document.getElementById('btn-expert-hub').click()`)
      await waitFor(app, `!document.getElementById('modal-expert').hidden`, 6000)
      await sleep(600)
      // 先切到 summary 稳定
      await ev(`document.querySelector('.expert-tab[data-review-view="summary"]').click()`)
      await sleep(900)
      const sample = async (targetView) => ev(`(async () => {
        const frames = []
        document.querySelector('.expert-tab[data-review-view="${targetView}"]').click()
        const t0 = performance.now()
        const raf = () => new Promise((r) => requestAnimationFrame(r))
        while (performance.now() - t0 < 720) {
          const vis = ['outline-tree', 'summary-pane', 'advice-pane'].map((id) => { const e = document.getElementById(id); return { id, vis: !!e && !e.hidden && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0 } }).filter((x) => x.vis).map((x) => x.id)
          const anims = document.getAnimations().map((a) => { let t = null; try { t = a.effect && a.effect.target } catch {}; if (!t) return null; const pane = t.closest && t.closest('#outline-tree,#summary-pane,#advice-pane'); const isPane = t.id === 'outline-tree' || t.id === 'summary-pane' || t.id === 'advice-pane'; return { targetId: t.id || '', isPane, inPaneChild: Boolean(pane && !isPane), dur: a.effect ? a.effect.getTiming().duration : 0 } }).filter(Boolean)
          frames.push({ t: Math.round(performance.now() - t0), vis, paneAnims: anims.filter((a) => a.isPane).length, childAnims: anims.filter((a) => a.inPaneChild).length, otherReviewAnims: anims.filter((a) => !a.isPane && !a.inPaneChild).length })
          await raf()
        }
        const finalVis = ['outline-tree', 'summary-pane', 'advice-pane'].filter((id) => { const e = document.getElementById(id); return e && !e.hidden && e.getBoundingClientRect().width > 0 })
        return { frames, finalVis, ghosts: document.querySelectorAll('.expert-swap-ghost').length, active: (document.querySelector('.expert-tab.active')||{}).textContent||'' }
      })()`, 15000)
      const sw1 = await sample('advice')
      const multiVis = sw1.frames.filter((f) => f.vis.length !== 1).length
      const childOverlap = sw1.frames.filter((f) => f.childAnims > 0 && f.paneAnims > 0).length
      const anyChild = sw1.frames.reduce((n, f) => Math.max(n, f.childAnims), 0)
      check('§5 课程总结→学习建议：每帧仅一个 pane 可见（无旧/新同时显示/残影）', sw1.frames.length > 10 && multiVis === 0 && sw1.finalVis.length === 1 && sw1.finalVis[0] === 'advice-pane' && sw1.ghosts === 0 && /学习建议/.test(sw1.active), { frames: sw1.frames.length, multiVis, finalVis: sw1.finalVis, ghosts: sw1.ghosts, active: sw1.active })
      check('§5 课程总结→学习建议：无父子双层动画叠加（pane 级动画期间 pane 内子元素无并发动画）', childOverlap === 0 && anyChild === 0, { childOverlap, anyChild, sample: sw1.frames.filter((f) => f.childAnims > 0).slice(0, 3) })
      await app.shot('04-review-summary-to-advice.png')
      const sw2 = await sample('summary')
      check('§5 学习建议→课程总结：反向切换同样每帧单 pane、无父子叠加/残影', sw2.frames.filter((f) => f.vis.length !== 1).length === 0 && sw2.frames.reduce((n, f) => Math.max(n, f.childAnims), 0) === 0 && sw2.finalVis.length === 1 && sw2.finalVis[0] === 'summary-pane' && sw2.ghosts === 0, { frames: sw2.frames.length, finalVis: sw2.finalVis, ghosts: sw2.ghosts })
      // 知识导图→课程总结→学习建议 连切
      await ev(`document.querySelector('.expert-tab[data-review-view="map"]').click()`); await sleep(900)
      await ev(`document.querySelector('.expert-tab[data-review-view="summary"]').click()`); await sleep(120)
      await ev(`document.querySelector('.expert-tab[data-review-view="advice"]').click()`); await sleep(1000)
      const chain = await ev(`(() => { const vis=['outline-tree','summary-pane','advice-pane'].filter(id=>{const e=document.getElementById(id); return e&&!e.hidden&&e.getBoundingClientRect().width>0}); return { vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length, active:(document.querySelector('.expert-tab.active')||{}).textContent||'', running: document.getAnimations().filter(a=>{let t=null; try{t=a.effect&&a.effect.target}catch{}; return t&&t.closest&&t.closest('#outline-tree,#summary-pane,#advice-pane')}).length } })()`)
      check('§5 知识导图→课程总结→学习建议 快速连切：最终态唯一正确 pane、无 ghost/残留动画', chain.vis.length === 1 && chain.vis[0] === 'advice-pane' && chain.ghosts === 0 && /学习建议/.test(chain.active) && chain.running === 0, chain)
      // 快速连点 4 次
      const rapid = await ev(`(async () => {
        const sels=['summary','advice','summary','advice']
        for (let i=0;i<sels.length;i++){ document.querySelector('.expert-tab[data-review-view="'+sels[i]+'"]').click(); await new Promise(r=>setTimeout(r,55)) }
        await new Promise(r=>setTimeout(r,1100))
        const vis=['outline-tree','summary-pane','advice-pane'].filter(id=>{const e=document.getElementById(id); return e&&!e.hidden&&e.getBoundingClientRect().width>0})
        return { vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length, active:(document.querySelector('.expert-tab.active')||{}).textContent||'', running: document.getAnimations().filter(a=>{let t=null; try{t=a.effect&&a.effect.target}catch{}; return t&&t.closest&&t.closest('#outline-tree,#summary-pane,#advice-pane')}).length }
      })()`, 15000)
      check('§5 快速连点：最后一次点击生效、无抽搐残影/白屏', rapid.vis.length === 1 && rapid.vis[0] === 'advice-pane' && /学习建议/.test(rapid.active) && rapid.ghosts === 0 && rapid.running === 0, rapid)
      // reduced motion：立即终态
      await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      const red = await ev(`(async () => { document.querySelector('.expert-tab[data-review-view="summary"]').click(); await new Promise(r=>setTimeout(r,80)); const vis=['outline-tree','summary-pane','advice-pane'].filter(id=>{const e=document.getElementById(id); return e&&!e.hidden&&e.getBoundingClientRect().width>0}); const running=document.getAnimations().filter(a=>a.playState==='running').length; return { vis, running } })()`)
      await app.send('Emulation.setEmulatedMedia', { features: [] })
      check('§5 reduced-motion：立即切换终态且无动画', red.vis.length === 1 && red.vis[0] === 'summary-pane' && red.running === 0, red)
      await ev(`document.getElementById('btn-expert-close').click()`); await sleep(500)
    })

    /* ============ §3 DOM 降噪 ============ */
    await section('§3 提示说明降噪：首页/项目页/设置页无被删长句且保护正控仍在', async () => {
      await ev(`(() => { const p=document.getElementById('btn-project-page-back'); if(p) p.click(); document.getElementById('btn-new')?.click() })()`)
      await sleep(400)
      const home = await ev(`({ text: document.body.innerText || '', hero: (document.querySelector('.hero')||{}).innerText || '', topHint: (document.getElementById('top-hint')||{}).textContent || '', foot: (document.querySelector('.foot-note')||{}).innerText || '' })`)
      check('§3 首页：已删除 hero 长副标题/四步流程，保留隐私披露与 AI 免责声明', !/直接输入问题即可/.test(home.text) && !/选定课程记录时只参考该门课/.test(home.text) && /课程记录保存在本机；调用 AI 时会将相关片段发送给你配置的模型服务商/.test(home.topHint) && /AI 生成内容仅供参考/.test(home.foot), { hero: home.hero.slice(0, 80), topHint: home.topHint.slice(0, 40) })
      // 打开设置→API/其他 检查旧长说明清除 & 保留查询不消耗额度
      await ev(`document.getElementById('btn-settings').click()`); await sleep(550)
      const settingsInfo = await ev(`(() => { const m=document.querySelector('#modal-settings'); const hint=document.getElementById('general-mode-hint'); return { text: m ? m.innerText : '', adv: hint ? hint.textContent : '', paneTitle: (document.querySelector('#pane-api .pane-title')||{}).innerText||'' } })()`)
      const settingsText = settingsInfo.text
      check('§3 设置页：API/AI 长说明已压缩，保留「查询可用模型不消耗额度」与测试真实请求提醒', !/保存后即可使用 AI 答疑/.test(settingsText) && !/用于分析课程、回答问题/.test(settingsInfo.paneTitle) && /查询可用模型不消耗额度/.test(settingsText) && /纯文本模型也可保存/.test(settingsInfo.adv), { paneTitle: settingsInfo.paneTitle, adv: settingsInfo.adv })
      await ev(`document.getElementById('btn-cancel-settings')?.click()`); await sleep(450)
    })

    await app.close(); app = null
  } finally {
    if (app) { try { await app.close() } catch {} }
    fs.rmSync(FAIL_MARKER, { force: true })
  }
  const realAfter = (() => { try { return require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
  check('隔离：真实 data/settings.json 未被触碰', realAfter === realSettingsBefore, { before: realSettingsBefore.slice(0, 10), after: realAfter.slice(0, 10) })
  try { fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(TOOLS, { recursive: true, force: true }) } catch {}
  fs.writeFileSync(path.join(EVID, 'e2e-results.json'), JSON.stringify({ pass, fail, results, at: new Date().toISOString() }, null, 2))
  console.log(`\n=== 第102轮 E2E：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
