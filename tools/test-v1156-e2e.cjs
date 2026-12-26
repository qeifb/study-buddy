'use strict'

// 第103轮 v1.15.5 隔离真机 E2E（Electron + CDP 真实鼠标）：
//  §1 单模型设置页（无通用/高级切换、旧高级配置迁移、纯文本模型保存成功）
//  §2 配置系统环境可选下载/配置入口 + 全部就绪约 1s 自动关闭 + 失败保持打开可重试
//  §3 【P0】下载引擎就绪 → 回对话页不卡死（连续 3 次 + 命中测试 + 抽帧截图）
//  §4 【P0】删除会话第二次右键失效（连续删除/cancel/框内点击/点外关闭）
//  §5 学习建议自测题默认折叠 + 看参考答案/收起答案 + 字号调大 + 切页签恢复折叠
//  §7 书籍检索统一口径（不提供下载，仅来源网址；无 API Key/可直接下载文案）
//  §9 【P0】Word 生成与所选视频无关：正控（本地假上游捕获提示词）与负控（未选素材/空日志立即报错且不调模型）
// 运行：node tools/test-v1156-e2e.cjs
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const REAL_TOOLS = path.join(ROOT, 'tools')
const EVID = path.join(ROOT, 'evidence', '103-model-env-freeze-delete')
const SHOTS = path.join(EVID, 'shots')
const TMP = path.join(ROOT, 'tmp-test')
const HOME = path.join(TMP, 'home-103-e2e')
const TOOLS = path.join(TMP, 'tools-103')
const TOOLS_BAD = path.join(TMP, 'tools-103-bad')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = 39731
const CDP_PORT = 9495
const CDP_PORT_BAD = 9496
const PROVIDER_PORT = 39732
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const results = []
function check(name, cond, detail) {
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 900)) }
}
async function section(name, fn) {
  console.log('\n--- ' + name + ' ---')
  try { await fn() } catch (e) {
    fail++
    const d = String((e && e.stack) || e).slice(0, 1000)
    results.push({ name: 'SECTION ' + name, ok: false, detail: d })
    console.log('FAIL  SECTION ' + name + ' — ' + d.slice(0, 600))
  }
}
const getJson = (url) => new Promise((resolve, reject) => { const req = http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d }); res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } }) }); req.on('error', reject); req.setTimeout(2500, () => { req.destroy(); reject(new Error('timeout')) }) })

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
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve: (v) => resolve(v), reject: (e) => reject(new Error((e && e.message ? e.message : String(e)) + ' @' + method)) }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const evalRaw = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 30000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; return { ok: false, error: (d.exception && (d.exception.description || d.exception.value)) || d.text } }
    return { ok: true, value: r.result ? r.result.value : undefined }
  }
  const ev = async (expr, timeout) => { const r = await evalRaw(expr, timeout); if (!r.ok) throw new Error('eval failed: ' + String(r.error).slice(0, 300) + ' :: ' + expr.slice(0, 120)); return r.value }
  const shot = async (name) => {
    fs.mkdirSync(SHOTS, { recursive: true })
    try {
      const r = await Promise.race([send('Page.captureScreenshot', { format: 'png' }), new Promise((_, rej) => setTimeout(() => rej(new Error('screenshot timeout')), 9000))])
      if (r && r.data) fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'))
    } catch (e) { console.log('SHOT-SKIP ' + name + ' — ' + (e && e.message ? e.message : e)) }
  }
  const mouse = async (type, x, y, button) => send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: button || 'none', clickCount: button && button !== 'none' ? 1 : 0 })
  const clickAt = async (x, y, button) => {
    const b0 = button || 'left'
    const b = ['left', 'right', 'middle'].includes(b0) ? b0 : 'left'
    const fx = Number(x), fy = Number(y)
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) throw new Error('clickAt non-finite: ' + x + ',' + y)
    try {
      await mouse('mouseMoved', fx, fy, 'none')
      await mouse('mousePressed', fx, fy, b)
      await mouse('mouseReleased', fx, fy, b)
    } catch (e) {
      const vp = await evalRaw(`({ w: window.innerWidth, h: window.innerHeight })`).catch(() => null)
      throw new Error('clickAt(' + Math.round(fx) + ',' + Math.round(fy) + ',' + b + ') failed: ' + (e && e.message ? e.message : e) + ' vp=' + JSON.stringify(vp && vp.value))
    }
  }
  const rectOf = async (expr) => ev(`(()=>{const el=${expr}; if(!el) return null; const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2}})()`)
  const clickEl = async (expr, button) => {
    // 真实鼠标：先把目标滚动进视口，避免元素在弹窗/详情折叠体下方被点到视口外
    await ev(`(() => { const el=${expr}; if (el && el.scrollIntoView) { try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch {} } })()`).catch(() => {})
    await sleep(90)
    const r = await rectOf(expr)
    if (!r || r.w < 1 || r.h < 1) throw new Error('clickEl: no visible rect for ' + expr + ' :: ' + JSON.stringify(r))
    const vp = await ev(`({ w: window.innerWidth, h: window.innerHeight })`)
    const x = Math.max(2, Math.min(vp.w - 2, r.cx))
    const y = Math.max(2, Math.min(vp.h - 2, r.cy))
    await clickAt(x, y, button)
    return r
  }
  const typeText = async (text) => { await send('Input.insertText', { text: String(text) }) }
  const close = async () => { try { ws.close() } catch {} }
  return { send, eval: evalRaw, ev, shot, errs, close, clickAt, clickEl, rectOf, typeText }
}
async function waitFor(app, expr, timeout) {
  const t0 = Date.now()
  while (Date.now() - t0 < (timeout || 12000)) {
    let r = null
    try { r = await app.eval(expr, Math.min(6000, timeout || 6000)) } catch { r = null }
    if (r && r.ok && r.value) return r.value
    await sleep(150)
  }
  return null
}

let providerRequests = []
let providerServer = null
const FAKE_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>英伟达显卡日报观后感</title><style>
body{font-size:18px;line-height:1.7;margin:0;padding:24px;color:#222}
.page{width:1000px;margin:0 auto 20px;padding:20px;border:1px solid #ddd}
h1{font-size:30px}h2{font-size:22px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:8px}
</style></head><body>
<section class="page" data-page="1">
<h1>英伟达显卡日报观后感：销量暴跌背后的零售逻辑</h1>
<p>本文是关于视频《英伟达显卡美亚销量暴跌超过70%｜显卡日报》的观后感。相比单纯讨论价格，本文提出从零售渠道销量与涨价关系理解英伟达显卡市场的视角。</p>
<p>2026 年的这期显卡日报显示：英伟达显卡在美国亚马逊的月销量从去年六月的三万一千二百张跌到今年十月的八千九百张，累计跌幅达到百分之七十一点四七；与此同时 AMD 显卡在美亚的份额升至百分之四十七，黄仁勋宣布辞去 CEO 职务。</p>
<p>结构建议：以下内容只提供结构框架与写作判据，正文需由使用者结合视频内容自行补全。摘要部分应写明目的、方法、结果与结论四要素；关键词 3~5 个；引言要交代背景、研究空白、目的与贡献；参考文献按 GB/T 7714-2025 著录；结论与讨论要写局限性。</p>
</section>
<section class="page" data-page="2">
<h2>证据栏</h2>
<table><thead><tr><th>主张</th><th>证据类型</th><th>强度</th><th>状态</th></tr></thead>
<tbody><tr><td>英伟达美亚销量累计跌幅超过 70%</td><td>视频转写原文 [00:57]</td><td>高</td><td>已核实</td></tr>
<tr><td>AMD 在美亚显卡份额升至 47%</td><td>视频转写原文 [00:00]</td><td>中</td><td>已核实</td></tr>
<tr><td>黄仁勋宣布辞职</td><td>视频转写原文 [01:51]</td><td>中</td><td>待核实</td></tr></tbody></table>
<p>本内容由 AI 辅助生成，经人工审校；结构与人设由 AI 生成，最终内容责任由使用者承担。</p>
</section>
<section class="page" data-page="3">
<h2>五段写作结构</h2>
<p>第一段起：用一句话写出看完显卡日报最直接的感受；第二段述：概括英伟达显卡美亚销量暴跌超过70%、AMD 份额反超；第三段析：分析涨价与销量下滑的关系；第四段联：联系显卡市场与消费者选择；第五段收：回到观后感的中心句。</p>
</section></body></html>`

function startProvider() {
  return new Promise((resolve) => {
    providerServer = http.createServer((req, res) => {
      let body = ''
      req.on('data', (d) => { body += d })
      req.on('end', () => {
        providerRequests.push({ url: req.url, body: body.slice(0, 20000), at: Date.now() })
        if (String(req.url).includes('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash' }, { id: 'qwen4-max' }, { id: 'glm-5.4' }] }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const text = FAKE_HTML
        for (let i = 0; i < text.length; i += 120) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 120) }, finish_reason: null }] }) + '\n\n')
        }
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    providerServer.listen(PROVIDER_PORT, '127.0.0.1', () => resolve())
  })
}

function makeTools(dest, opts) {
  const o = opts || {}
  try { fs.rmSync(dest, { recursive: true, force: true }) } catch {}
  fs.mkdirSync(dest, { recursive: true })
  for (const dir of ['pyenv', 'vendor']) {
    const src = path.join(REAL_TOOLS, dir)
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dest, dir), 'junction')
  }
  if (!o.noModel) {
    const src = path.join(REAL_TOOLS, 'models')
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(dest, 'models'), 'junction')
  }
  for (const n of ['transcribe.py']) {
    const src = path.join(REAL_TOOLS, n)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, n))
  }
  if (o.modelDownloadFail) {
    fs.writeFileSync(path.join(dest, 'download-model.py'), 'import sys\nsys.stderr.write("模拟模型下载失败：网络不可用\\n")\nsys.exit(1)\n', 'utf8')
  } else {
    const src = path.join(REAL_TOOLS, 'download-model.py')
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, 'download-model.py'))
  }
  for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(dest, n), 'stub')
  const speech = path.join(REAL_TOOLS, 'perf-speech-120s.wav')
  if (fs.existsSync(speech)) fs.copyFileSync(speech, path.join(dest, 'perf-speech-120s.wav'))
  else fs.writeFileSync(path.join(dest, 'perf-speech-120s.wav'), Buffer.alloc(1024, 1))
  const bench = `import json, sys
args = sys.argv[1:]
out = args[args.index('--out') + 1] if '--out' in args else ''
data = {'ok': True, 'timing': 'warm', 'dur': 0.9, 'recommend': 'cpu', 'modes': [
 {'id': 'cpu', 'ok': True, 'wall': 1.2, 'rtf': 0.01, 'engine': 'sensevoice', 'provider': 'CPUExecutionProvider', 'load': 0.1},
 {'id': 'gpu', 'ok': True, 'wall': 1.2, 'rtf': 0.01, 'engine': 'sensevoice', 'provider': 'CPUExecutionProvider', 'load': 0.1},
 {'id': 'parallel', 'ok': True, 'wall': 1.2, 'rtf': 0.01, 'engine': 'sensevoice', 'provider': 'CPUExecutionProvider', 'load': 0.1}]}
with open(out, 'w', encoding='utf-8') as f: json.dump(data, f)
`
  fs.writeFileSync(path.join(dest, 'perf-bench.py'), bench, 'utf8')
}

function prepare() {
  fs.mkdirSync(TMP, { recursive: true })
  for (const p of [HOME]) { try { fs.rmSync(p, { recursive: true, force: true }) } catch {} }
  fs.mkdirSync(HOME, { recursive: true })
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  const DATA = path.join(HOME, 'data')
  const LOGS = path.join(DATA, 'log')
  // 1) 旧高级配置（主/备槽为空 + modelMode advanced + advModels 有值），baseUrl 指向本地假上游
  const settings = {
    apiKey: 'sk-fake-103-local', keyEnc: false,
    baseUrl: `http://127.0.0.1:${PROVIDER_PORT}/v1`,
    model: '', model2: '', model3: '', modelMode: 'advanced',
    advModels: { ll: { main: 'deepseek-v4.1-flash', b1: 'qwen4-max', b2: 'glm-5.4' }, vision: { main: 'qwen3-vl-plus' } },
    aiMode: 'standard', accelMode: 'auto', transSpeed: 'balanced', downloadEngine: 'auto',
    totalCheckEvery: 0, profile: {}, systemPrompt: '', perfTestedAt: '', perfResult: null,
  }
  fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')
  // 2) 会话：加入 5 个「删除测试-N」会话置顶（真实 data 只有 3 个，只写隔离副本）
  const chatsFile = path.join(DATA, 'chats.json')
  let cj = { version: 1, chats: [] }
  try { cj = JSON.parse(fs.readFileSync(chatsFile, 'utf8')) } catch {}
  const now = Date.now()
  const extra = []
  for (let i = 1; i <= 5; i++) {
    extra.push({ id: `del-test-0000-0000-0000-00000000000${i}`, title: `删除测试-${i}`, titleAuto: false, messages: [{ role: 'user', content: `测试会话 ${i}`, at: now }], lesson: null, createdAt: now, updatedAt: now + 5000 - i })
  }
  cj.chats = extra.concat(Array.isArray(cj.chats) ? cj.chats : [])
  fs.writeFileSync(chatsFile, JSON.stringify(cj, null, 2), 'utf8')
  // 3) 隔离空日志（负控 B：有合法头信息可被日志列表收录，但转写正文为空）
  try {
    fs.writeFileSync(path.join(LOGS, '空日志-隔离测试.md'), '# 空日志-隔离测试\n\n- 类型：视频转写\n- 时长：00:10\n- 转写段数：0\n\n## 转写稿\n\n\n<!-- @@TRANSCRIPT-END@@ -->\n\n---\n\n## 转写自动修订记录\n\n- 示例修订\n', 'utf8')
  } catch {}
  // 4) 学习建议缓存（覆盖全部日志；渲染层打开学习建议即可恢复）
  const advice = {
    level: 'medium', levelWhy: '本课内容偏概念与行业资讯，建议先记关键数据再理解原因。', nextStep: '先复述英伟达销量与 AMD 份额两组数据，再回看视频核对。',
    weakSpots: [{ point: '把销量跌幅与营收混淆', fix: '跌幅指美亚月销量从 31200 张跌到 8900 张，不等于营收。', sec: 57 }],
    reviewPath: [{ label: '先看核心数据', why: '记住英伟达美亚销量跌幅 71.47% 与 AMD 份额 47%。', sec: 57 }, { label: '再理解零售逻辑', why: '涨价无法在零售端提高营收。', sec: 57 }],
    quiz: [
      { question: '英伟达显卡在美亚的月销量跌幅大约是多少？', answer: '累计跌幅达到百分之七十一点四七（71.47%）。', sec: 57 },
      { question: 'AMD 在美国亚马逊显卡市场的份额升至多少？', answer: 'AMD 份额升至百分之四十七（47%）。', sec: 0 },
      { question: '视频结尾提到黄仁勋宣布了什么？', answer: '黄仁勋宣布辞去英伟达 CEO 职务。', sec: 111 },
    ],
  }
  const prepScript = `
const fs=require('fs'), path=require('path');
const lessons=require(${JSON.stringify(path.join(APP, 'core', 'lessons.js'))});
const ctx=require(${JSON.stringify(path.join(APP, 'core', 'context.js'))});
const _ll=lessons.listLogs();
const logs=Array.isArray(_ll)?_ll:(_ll&&Array.isArray(_ll.logs)?_ll.logs:[]);
const advice=${JSON.stringify(advice)};
let n=0;
for (const l of logs) {
  if (!l || !l.file) continue;
  const t=ctx.computeReviewCacheKey({file:l.file, kind:'advice'}, {dataDir:${JSON.stringify(DATA)}, logsDir:${JSON.stringify(LOGS)}});
  if (t && t.ok && t.cacheable && t.path) {
    fs.mkdirSync(path.dirname(t.path), {recursive:true});
    fs.writeFileSync(t.path, JSON.stringify(Object.assign({}, advice, { promptVer: t.promptVer, at: Date.now() }), null, 2));
    const d=new Date(); fs.utimesSync(t.path, d, d); n++;
  }
}
console.log('ADVICE_CACHES='+n+' LOGS='+logs.length);
`
  const r = spawnSync(process.execPath, ['-e', prepScript], { env: Object.assign({}, process.env, { STUDY_BUDDY_HOME: HOME }), encoding: 'utf8' })
  console.log('[prep] advice cache:', String(r.stdout || '').trim(), String(r.stderr || '').slice(0, 200))
  makeTools(TOOLS, {})
  makeTools(TOOLS_BAD, { noModel: true, modelDownloadFail: true })
}

async function launch(opts) {
  const o = opts || {}
  const tools = o.tools || TOOLS
  const cdpPort = o.cdpPort || CDP_PORT
  const home = o.home || HOME
  const env = Object.assign({}, process.env, {
    STUDY_BUDDY_HOME: home, STUDY_BUDDY_TOOLS_DIR: tools, STUDY_BUDDY_PORT: String(o.port || PORT), STUDY_BUDDY_NO_DEMO_LOGS: '1',
  })
  const child = spawn(ELECTRON, [APP, `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${path.join(home, 'runtime-cdp-' + cdpPort)}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 160; i++) {
    try { const list = await getJson(`http://127.0.0.1:${cdpPort}/json/list`); target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || '')); if (target && target.webSocketDebuggerUrl) break } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target: ' + logs.slice(-500)) }
  const app = await attachCdp(target.webSocketDebuggerUrl)
  app.child = child
  app.logs = () => logs
  const wsClose = app.close
  app.close = async () => { try { await wsClose() } catch {}; try { child.kill() } catch {}; try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}; await sleep(600) }
  await waitFor(app, `!!(window.studyBuddy && (document.getElementById('side-ver')||{}).textContent||'').trim().length > 1`, 30000)
  await sleep(1000)
  return app
}

function readAppLog(home) {
  try { return fs.readFileSync(path.join(home || HOME, 'data', 'app.log'), 'utf8') } catch { return '' }
}
function listExports(home) {
  try { return fs.readdirSync(path.join(home || HOME, 'data', 'exports')) } catch { return [] }
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  prepare()
  await startProvider()
  const DATA = path.join(HOME, 'data')
  const realSettingsBefore = (() => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
  let app = null
  try {
    app = await launch()
    const ev = app.ev

    /* ================= §1 单模型设置页 ================= */
    await section('§1 模型配置：无通用/高级切换、旧高级配置迁移、纯文本模型保存成功', async () => {
      const ver = await ev(`(document.getElementById('side-ver')||{}).textContent||''`)
      check('§1 版本：界面显示 v1.15.5', /1\.15\.5/.test(ver), ver)
      const diskAfterBoot = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'))
      check('§1 迁移：启动读取旧高级配置后主/备槽正确（ll.main→model, b1→model2, b2→model3），apiKey/baseUrl 保留', diskAfterBoot.model === 'deepseek-v4.1-flash' && diskAfterBoot.model2 === 'qwen4-max' && diskAfterBoot.model3 === 'glm-5.4' && diskAfterBoot.apiKey === 'sk-fake-103-local' && /127\.0\.0\.1:39732/.test(diskAfterBoot.baseUrl), { model: diskAfterBoot.model, model2: diskAfterBoot.model2, model3: diskAfterBoot.model3, modelMode: diskAfterBoot.modelMode })

      await app.clickEl(`document.getElementById('btn-settings')`)
      await waitFor(app, `!document.getElementById('modal-settings').hidden`, 5000)
      await sleep(500)
      // 确认真实点击打开了设置
      const open = await ev(`({ hidden: document.getElementById('modal-settings').hidden, op: getComputedStyle(document.getElementById('modal-settings')).opacity })`)
      check('§1 设置抽屉：真实鼠标点击设置可打开', open.hidden === false, open)
      const dom = await ev(`(() => {
        const ids = ['model-mode-switch','btn-mode-general','btn-mode-advanced','model-pane-advanced','adv-col-ll','adv-col-vision','set-ll-main','set-ll-b1','set-ll-b2','set-vs-main','set-vs-b1','set-vs-b2','btn-test-ll','btn-test-vs','adv-mode-hint']
        const present = ids.filter((id) => document.getElementById(id))
        const pane = document.getElementById('pane-api')
        const txt = pane ? pane.innerText : ''
        const vis = (id) => { const e = document.getElementById(id); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && !e.hidden }
        return {
          present, txt,
          model: document.getElementById('set-model')?.value, m2: document.getElementById('set-model-2')?.value, m3: document.getElementById('set-model-3')?.value,
          visModel: vis('set-model'), visM2: vis('set-model-2'), visM3: vis('set-model-3'), visList: vis('btn-list-models'), visTest: vis('btn-test-api'),
          hint: (document.getElementById('general-mode-hint')||{}).textContent || '',
        }
      })()`)
      check('§1 DOM：无「通用/高级」切换、无高级分栏/六个高级输入/两个高级测试按钮', dom.present.length === 0, dom.present)
      check('§1 设置页：仅主模型 + 备用 2/3 + 查可用模型 + 连接测试可见，文案不再出现通用/高级模式', dom.visModel && dom.visM2 && dom.visM3 && dom.visList && dom.visTest && !/通用模式|高级模式|大语言模型|识图模型|切到「高级」/.test(dom.txt) && /纯文本模型也可保存/.test(dom.hint), { vis: [dom.visModel, dom.visM2, dom.visM3, dom.visList, dom.visTest], hint: dom.hint, bad: (dom.txt.match(/通用模式|高级模式|大语言模型|识图模型/g) || []) })
      check('§1 回填：迁移后的主/备模型显示在设置页', dom.model === 'deepseek-v4.1-flash' && dom.m2 === 'qwen4-max' && dom.m3 === 'glm-5.4', { model: dom.model, m2: dom.m2, m3: dom.m3 })
      await app.shot('01-settings-single-model.png')

      // 纯文本模型保存成功
      await app.clickEl(`document.getElementById('btn-save-settings')`)
      await waitFor(app, `document.getElementById('modal-settings').hidden`, 5000)
      await sleep(500)
      const diskSaved = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'))
      const toastTxt = await ev(`(document.getElementById('toast')||document.body).innerText||''`)
      check('§1 保存：纯文本模型 deepseek-v4.1-flash 保存成功（抽屉关闭、无模型错误、已落盘）', diskSaved.model === 'deepseek-v4.1-flash' && diskSaved.model2 === 'qwen4-max' && diskSaved.model3 === 'glm-5.4' && /设置已保存/.test(toastTxt), { model: diskSaved.model, toast: toastTxt.slice(0, 60) })
    })

    /* ================= §2 可选入口 + 自动关闭 ================= */
    await section('§2/§3 配置系统环境：可选入口真实可点 + 全部就绪自动关闭 + 回对话页不卡死', async () => {
      // 打开设置 → 其他设置 → 展开高级下载 → 前往配置系统环境（只查看，不跑安装）
      await app.clickEl(`document.getElementById('btn-settings')`)
      await waitFor(app, `!document.getElementById('modal-settings').hidden`, 5000)
      await sleep(400)
      await app.clickEl(`document.querySelector('#settings-tabs .tab[data-tab="other"]')`)
      await sleep(400)
      await app.clickEl(`document.getElementById('btn-setup-transcribe')`)
      await waitFor(app, `!document.getElementById('modal-setup').hidden && document.querySelectorAll('#env-items .env-item').length >= 6`, 8000)
      await sleep(400)
      const opts = await ev(`(() => {
        const rows = [...document.querySelectorAll('#env-items .env-item')]
        const info = {}
        for (const r of rows) {
          const id = r.dataset.id
          info[id] = { name: (r.querySelector('.env-item-name')||{}).textContent || '', tag: (r.querySelector('.env-tag')||{}).textContent || '', desc: (r.querySelector('.env-item-desc')||{}).textContent || '', installed: r.classList.contains('is-installed'), buttons: [...r.querySelectorAll('button')].map(b => ({ text: b.textContent.trim(), url: b.getAttribute('data-env-url') || '', act: b.getAttribute('data-env-action') || '' })) }
        }
        return { count: rows.length, info }
      })()`)
      const g = opts.info.ghost || {}; const o = opts.info.ocr || {}; const v = opts.info.vision || {}
      check('§2 可选入口：ghost 有「前往官网 / 下载发布页」https 官方链接，且不再写「仅状态检测，不参与一键下载」', g.buttons && g.buttons.length === 2 && g.buttons.every((b) => /^https:\/\/github\.com\/XiaoYouChR\/Ghost-Downloader-3/.test(b.url)) && !/仅状态检测/.test(g.desc), g)
      check('§2 可选入口：ocr 有 Tesseract(UB Mannheim) / Docling / MinerU 官方入口，说明检测方式', o.buttons && o.buttons.length === 3 && o.buttons.some((b) => /UB-Mannheim\/tesseract\/wiki/.test(b.url)) && o.buttons.some((b) => /docling-project\/docling/.test(b.url)) && o.buttons.some((b) => /opendatalab\/MinerU/.test(b.url)) && /OCR_TESSERACT_BIN|SB_OCR_BIN/.test(o.desc), o)
      check('§2 可选入口：vision 标签为「配置项」并有「去配置」按钮（非下载项）', v.tag === '配置项' && v.buttons.length === 1 && v.buttons[0].text === '去配置' && v.buttons[0].act === 'goto-api', v)
      await app.shot('02-setup-options-links.png')

      // 外链按钮真实点击（stub window.open 记录，不真正拉起浏览器）
      const linkTest = await ev(`(() => {
        window.__openedUrls = []
        const orig = window.open
        window.open = (u) => { window.__openedUrls.push(String(u)); return {} }
        window.__restoreOpen = () => { window.open = orig }
        return true
      })()`)
      await app.clickEl(`document.querySelector('#env-items .env-item[data-id="ghost"] .env-link-btn')`)
      await sleep(250)
      const ghostOpened = await ev(`window.__openedUrls.slice()`)
      await ev(`window.__openedUrls = []`)
      await app.clickEl(`document.querySelector('#env-items .env-item[data-id="ocr"] .env-link-btn')`)
      await sleep(250)
      const ocrOpened = await ev(`window.__openedUrls.slice()`)
      await ev(`window.__restoreOpen()`)
      check('§2 外链：ghost / ocr 入口真实点击走 window.open 且仅 http/https 官方 URL', ghostOpened[0] === 'https://github.com/XiaoYouChR/Ghost-Downloader-3' && ocrOpened[0] === 'https://github.com/UB-Mannheim/tesseract/wiki', { ghostOpened, ocrOpened })

      // vision 去配置 → 跳转 API 设置
      await app.clickEl(`document.querySelector('#env-items .env-item[data-id="vision"] .env-link-btn')`)
      await sleep(800)
      const afterGoto = await ev(`({ setupHidden: document.getElementById('modal-setup').hidden, settingsHidden: document.getElementById('modal-settings').hidden, activeTab: (document.querySelector('#settings-tabs .tab.active')||{}).dataset?.tab || '', paneApiActive: document.getElementById('pane-api')?.classList.contains('active') })`)
      check('§2 去配置：vision 去配置关闭环境弹窗并打开设置 → API 设置', afterGoto.setupHidden === true && afterGoto.settingsHidden === false && afterGoto.activeTab === 'api' && afterGoto.paneApiActive === true, afterGoto)
      // 关掉设置抽屉
      await ev(`document.getElementById('btn-cancel-settings')?.click()`)
      await sleep(450)
      await ev(`(() => { const u=document.getElementById('btn-unsaved-cancel'); if (u && !document.getElementById('modal-unsaved').hidden) u.click() })()`)
      await sleep(350)
      await waitFor(app, `document.getElementById('modal-settings').hidden`, 3000)

      // 连续 3 次：设置 → 其他 → 下载引擎 → 全部就绪自动关闭 → 回对话页可点击
      const cycleResults = []
      for (let round = 1; round <= 3; round++) {
        await app.clickEl(`document.getElementById('btn-settings')`)
        await waitFor(app, `!document.getElementById('modal-settings').hidden`, 5000)
        await sleep(420)
        await app.clickEl(`document.querySelector('#settings-tabs .tab[data-tab="other"]')`)
        await sleep(420)
        const rBefore = await app.rectOf(`document.getElementById('btn-env-setup')`)
        if (!rBefore || rBefore.w < 1) throw new Error('btn-env-setup 不可见')
        await app.clickAt(rBefore.cx, rBefore.cy)
        const opened = await waitFor(app, `!document.getElementById('modal-setup').hidden`, 6000)
        const readyText = await waitFor(app, `(() => { const el=document.getElementById('setup-result'); return el && /系统环境已就绪/.test(el.textContent||'') ? el.textContent : '' })()`, 10000)
        if (round === 1) {
          await app.shot('03-setup-ready-modal.png')
          const mid = await ev(`({ setupHidden: document.getElementById('modal-setup').hidden, settingsHidden: document.getElementById('modal-settings').hidden, bodyCls: document.body.className, result: (document.getElementById('setup-result')||{}).textContent||'' })`)
          check('§3 第1次：就绪弹窗出现且显示已就绪结果，原设置抽屉已收起', !!opened && /系统环境已就绪（成功 0 项、跳过 3 项）/.test(readyText || '') && mid.settingsHidden === true && /系统环境已就绪/.test(mid.result), { opened, readyText, mid })
        }
        const closed = await waitFor(app, `document.getElementById('modal-setup').hidden === true`, 6000)
        await sleep(220)
        const state = await ev(`(() => {
          const mask = document.getElementById('modal-setup')
          const cs = mask ? getComputedStyle(mask) : null
          const hits = {}
          const sel = { newChat: '#btn-new', settings: '#btn-settings', input: '#input', expert: '#btn-expert-hub', local: '#btn-local-transcode' }
          for (const k of Object.keys(sel)) {
            const el = document.querySelector(sel[k])
            if (!el) { hits[k] = { missing: true }; continue }
            const r = el.getBoundingClientRect()
            const cx = r.x + r.width / 2, cy = r.y + r.height / 2
            const stack = document.elementsFromPoint(cx, cy)
            hits[k] = { top: (stack[0] && (stack[0].id || stack[0].className || stack[0].tagName)) || '', hasMask: stack.some((x) => x && x.classList && x.classList.contains('modal-mask')), inTarget: stack[0] === el || el.contains(stack[0]) }
          }
          const anims = [...document.querySelectorAll('.modal-mask:not([hidden])')].length
          return { setupHidden: mask.hidden, display: cs ? cs.display : '', opacity: cs ? cs.opacity : '', pointerEvents: cs ? cs.pointerEvents : '', bodyCls: document.body.className, hits, openMasks: anims }
        })()`)
        const hitOk = ['newChat', 'settings', 'input', 'expert', 'local'].every((k) => state.hits[k] && state.hits[k].hasMask === false && state.hits[k].inTarget === true)
        // 回到对话页后真实点击「开启新对话」验证可用
        const beforeChats = await ev(`(window.__sbState && Array.isArray(window.__sbState.chats)) ? window.__sbState.chats.length : -1`)
        await app.clickEl(`document.getElementById('btn-new')`)
        await sleep(450)
        const afterNew = await ev(`({ modalOpen: [...document.querySelectorAll('.modal-mask')].filter(m => !m.hidden).length, activeId: (window.__sbState||{}).activeId || '' })`)
        cycleResults.push({ round, closed: !!closed, setupHidden: state.setupHidden, display: state.display, opacity: state.opacity, bodyCls: state.bodyCls, hitOk, hits: state.hits, modalOpen: afterNew.modalOpen })
        if (round === 1) {
          await app.shot('04-after-setup-return-chat.png')
          // 输入框真实点击 + 输入
          await app.clickEl(`document.getElementById('input')`)
          await sleep(200)
          await app.typeText('环境就绪后输入正常')
          await sleep(250)
          const typed = await ev(`({ focused: document.activeElement === document.getElementById('input'), val: document.getElementById('input').value })`)
          check('§3 回对话页：真实点击输入框可聚焦并输入文字（应用未卡死）', typed.focused === true && /环境就绪后输入正常/.test(typed.val), typed)
          await ev(`(() => { const i=document.getElementById('input'); i.value=''; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
        }
        if (!closed) break
      }
      check('§3 连续 3 次：下载引擎就绪退出设置回对话页均自动关闭弹窗且无卡死', cycleResults.length === 3 && cycleResults.every((c) => c.closed && c.setupHidden && c.display === 'none' && c.hitOk && c.modalOpen === 0), cycleResults)
      check('§3 命中测试：回对话页后 5 个主要控件（新对话/设置/输入框/学习工具/导入视频）顶层均为目标控件且不含透明 .modal-mask', cycleResults[0] && cycleResults[0].hitOk === true, cycleResults[0] && cycleResults[0].hits)
      const errNow = app.errs.slice()
      check('§3 Renderer console 无未捕获异常', errNow.length === 0, errNow.slice(0, 5))

      // 清理刚新建的空会话（避免影响后面删除测试计数，通过 UI 删除新建的「新对话」不必要——留在隔离环境即可）
    })

    /* ================= §4 删除会话 ================= */
    await section('§4 【P0】删除会话：第二次右键立即弹出确认框、框内点击不关闭、点外关闭、连续删除', async () => {
      const titleOf = (t) => `[...document.querySelectorAll('#chat-list .chat-item')].find(x => ((x.querySelector('.name')||{}).textContent||'').trim() === ${JSON.stringify(t)})`
      const hasChat = async (t) => ev(`!!(${titleOf(t)})`)

      // 取消流程：删除测试-1
      await app.clickEl(`(${titleOf('删除测试-1')})`, 'right')
      await waitFor(app, `!document.getElementById('chat-ctx').hidden`, 3000)
      await app.clickEl(`document.querySelector('#chat-ctx [data-act="delete"]')`)
      await waitFor(app, `!document.getElementById('modal-del-chat').hidden`, 3000)
      await sleep(260)
      const firstOpen = await ev(`(() => { const m=document.getElementById('modal-del-chat'); const cs=getComputedStyle(m); const p=m.querySelector('.modal.confirm'); const r=p.getBoundingClientRect(); return { hidden:m.hidden, opacity:cs.opacity, display:cs.display, pw:r.width, ph:r.height, px:r.x, py:r.y } })()`)
      check('§4 取消流程：右键→删除会话后确认框立即完整显示（opacity≥0.9，面板可见）', firstOpen.hidden === false && Number(firstOpen.opacity) >= 0.9 && firstOpen.display !== 'none' && firstOpen.pw > 200 && firstOpen.ph > 80, firstOpen)
      await app.shot('05-delete-confirm.png')
      // 点框内（正文区域）不关闭
      await app.clickAt(firstOpen.px + firstOpen.pw / 2, firstOpen.py + firstOpen.ph * 0.45)
      await sleep(320)
      const stillOpen = await ev(`({ hidden: document.getElementById('modal-del-chat').hidden })`)
      check('§4 确认框：点框内任意位置不关闭', stillOpen.hidden === false, stillOpen)
      await app.clickEl(`document.getElementById('btn-del-chat-cancel')`)
      await waitFor(app, `document.getElementById('modal-del-chat').hidden`, 3000)
      await sleep(250)
      check('§4 取消：点取消关闭确认框且目标会话仍在', await hasChat('删除测试-1') === true)

      // 点框外关闭（删除测试-1 仍在）
      await app.clickEl(`(${titleOf('删除测试-1')})`, 'right')
      await waitFor(app, `!document.getElementById('chat-ctx').hidden`, 3000)
      await app.clickEl(`document.querySelector('#chat-ctx [data-act="delete"]')`)
      await waitFor(app, `!document.getElementById('modal-del-chat').hidden`, 3000)
      await sleep(260)
      await app.clickAt(8, 8)
      await waitFor(app, `document.getElementById('modal-del-chat').hidden`, 3000)
      await sleep(250)
      check('§4 点框外：关闭确认框且会话未被删除', await hasChat('删除测试-1') === true)

      // 连续删除 删除测试-1..4
      const delSeq = []
      for (const t of ['删除测试-1', '删除测试-2', '删除测试-3', '删除测试-4']) {
        const exists = await hasChat(t)
        if (!exists) { delSeq.push({ t, exists: false }); continue }
        await app.clickEl(`(${titleOf(t)})`, 'right')
        await waitFor(app, `!document.getElementById('chat-ctx').hidden`, 3000)
        await app.clickEl(`document.querySelector('#chat-ctx [data-act="delete"]')`)
        const vis = await waitFor(app, `!document.getElementById('modal-del-chat').hidden`, 2500)
        await sleep(240)
        const st = await ev(`(() => { const m=document.getElementById('modal-del-chat'); const cs=getComputedStyle(m); const p=m.querySelector('.modal.confirm').getBoundingClientRect(); return { hidden:m.hidden, opacity:cs.opacity, display:cs.display, pw:p.width, ph:p.height } })()`)
        await app.clickEl(`document.getElementById('btn-del-chat-ok')`)
        await waitFor(app, `document.getElementById('modal-del-chat').hidden`, 4000)
        const gone = await waitFor(app, `!(${titleOf(t)})`, 4000)
        await sleep(300)
        delSeq.push({ t, visibleImmediate: !!vis && st.hidden === false && Number(st.opacity) >= 0.88 && st.display !== 'none' && st.pw > 200, gone: !!gone, vis, st })
      }
      await app.shot('06-delete-after-4.png')
      check('§4 连续删除 4 个会话：每次确认框立即完整显示（无第二次失效/无需再点一下）且删除成功', delSeq.length === 4 && delSeq.every((d) => d.visibleImmediate && d.gone), delSeq)
      const remain = await ev(`[...document.querySelectorAll('#chat-list .chat-item .name')].map(x => x.textContent.trim())`)
      check('§4 删除后列表：前 4 个测试会话已移除，第 5 个仍在', !remain.includes('删除测试-1') && !remain.includes('删除测试-4') && remain.includes('删除测试-5'), remain)
      const errDel = app.errs.slice()
      check('§4 Renderer console 无未捕获异常', errDel.length === 0, errDel.slice(0, 5))
    })

    /* ================= §5 学习建议自测题 ================= */
    await section('§5 学习建议：自测题默认折叠/看参考答案/收起答案 + 字号调大 + 切换页签恢复折叠', async () => {
      await app.clickEl(`document.getElementById('btn-expert-hub')`)
      await waitFor(app, `!document.getElementById('modal-expert').hidden`, 5000)
      await sleep(700)
      await app.clickEl(`document.querySelector('#expert-pick [data-review-view="advice"]')`)
      const hasQuiz = await waitFor(app, `document.querySelectorAll('#advice-pane .adv-quiz-item').length >= 3`, 8000)
      await sleep(500)
      const init = await ev(`(() => {
        const pane = document.getElementById('advice-pane')
        const items = [...pane.querySelectorAll('.adv-quiz-item')]
        const cs = (sel) => { const e = pane.querySelector(sel); return e ? getComputedStyle(e).fontSize : '' }
        return {
          hasQuiz: items.length, paneHidden: pane.hidden,
          answers: items.map((it) => { const a = it.querySelector('.adv-quiz-a'); const b = it.querySelector('.adv-quiz-toggle'); return { hidden: a ? a.hidden : null, offset: a ? a.offsetParent === null : null, display: a ? getComputedStyle(a).display : '', btn: b ? b.textContent : '', focusable: b ? b.tagName === 'BUTTON' && b.type === 'button' : false, aria: b ? b.getAttribute('aria-expanded') : '' } }),
          innerText: pane.innerText,
          secChips: pane.querySelectorAll('.rv-sec').length,
          fonts: { rvItem: cs('.rv-item'), rvTerm: cs('.rv-term'), rvFix: cs('.rv-fix'), rvSecTitle: cs('.rv-sec-title'), rvHeadline: cs('.rv-headline'), rvMeta: cs('.rv-meta'), rvLevel: cs('.rv-level'), quizQ: cs('.adv-quiz-q'), quizA: cs('.adv-quiz-a'), quizBtn: cs('.adv-quiz-toggle') },
          overflow: { paneSW: pane.scrollWidth, paneCW: pane.clientWidth, docSW: document.documentElement.scrollWidth, innerW: window.innerWidth },
        }
      })()`)
      const allHidden = init.answers.length === 3 && init.answers.every((a) => a.hidden === true && a.offset === true && a.display === 'none' && a.btn === '看参考答案' && a.focusable && a.aria === 'false')
      check('§5 初始：3 道自测题答案全部默认折叠（hidden/offsetParent=null），按钮为可聚焦 button「看参考答案」', init.hasQuiz === 3 && allHidden, init.answers)
      check('§5 初始：页面可见文本不含答案文字（不靠淡色遮挡，答案未揭示不可读）', !/累计跌幅达到百分之七十一点四七/.test(init.innerText) && !/黄仁勋宣布辞去/.test(init.innerText) && init.innerText.includes('英伟达显卡在美亚的月销量跌幅大约是多少'), init.innerText.slice(0, 120))
      const f = init.fonts
      check('§5 字号：学习建议生成内容已调大（rv-item/term/fix 15px、q 15px、a 14.5px、btn 13.5px、sec-title 13.5px、headline 16px、meta 13px、level 12.5px；生成内容不显示时间戳徽标）', f.rvItem === '15px' && f.rvTerm === '15px' && f.rvFix === '15px' && f.rvSecTitle === '13.5px' && f.rvHeadline === '16px' && f.rvMeta === '13px' && f.rvLevel === '12.5px' && f.quizQ === '15px' && f.quizA === '14.5px' && f.quizBtn === '13.5px' && init.secChips === 0, f)
      check('§5 布局：960 宽前默认视口无横向溢出', init.overflow.paneSW <= init.overflow.paneCW + 1 && init.overflow.docSW <= init.overflow.innerW + 1, init.overflow)
      await app.shot('07-advice-quiz-collapsed.png')

      // 真实点击第 1 题按钮：显示答案，按钮变收起答案，其它题仍折叠
      await app.clickEl(`document.querySelector('#advice-pane .adv-quiz-item .adv-quiz-toggle')`)
      await sleep(300)
      const after1 = await ev(`(() => { const pane=document.getElementById('advice-pane'); const items=[...pane.querySelectorAll('.adv-quiz-item')]; const one=(it)=>{ const a=it.querySelector('.adv-quiz-a'); const b=it.querySelector('.adv-quiz-toggle'); return { hidden:a.hidden, offset:a.offsetParent===null, display:getComputedStyle(a).display, btn:b.textContent, aria:b.getAttribute('aria-expanded'), text:a.textContent } }; return { items: items.map(one), innerText: pane.innerText } })()`)
      check('§5 点击后：第 1 题答案可见、按钮变「收起答案」、其它题仍折叠、可见文本出现答案', after1.items[0].hidden === false && after1.items[0].offset === false && after1.items[0].display !== 'none' && after1.items[0].btn === '收起答案' && after1.items[0].aria === 'true' && after1.items[1].hidden === true && after1.items[2].hidden === true && /累计跌幅达到百分之七十一点四七/.test(after1.innerText), after1.items)
      await app.shot('08-advice-quiz-revealed.png')

      // 再次点击收起
      await app.clickEl(`document.querySelector('#advice-pane .adv-quiz-item .adv-quiz-toggle')`)
      await sleep(300)
      const after2 = await ev(`(() => { const pane=document.getElementById('advice-pane'); const it=pane.querySelector('.adv-quiz-item'); const a=it.querySelector('.adv-quiz-a'); const b=it.querySelector('.adv-quiz-toggle'); return { hidden:a.hidden, display:getComputedStyle(a).display, btn:b.textContent, aria:b.getAttribute('aria-expanded'), hasAnswer:/累计跌幅达到百分之七十一点四七/.test(pane.innerText) } })()`)
      check('§5 再点收起：答案重新隐藏、按钮恢复「看参考答案」', after2.hidden === true && after2.display === 'none' && after2.btn === '看参考答案' && after2.aria === 'false' && after2.hasAnswer === false, after2)

      // 键盘触发：聚焦按钮后 Enter 揭示
      const focusedNow = await ev(`(() => { const b=document.querySelector('#advice-pane .adv-quiz-toggle'); b.focus(); return { active: document.activeElement === b, tag: document.activeElement ? document.activeElement.tagName : '' } })()`)
      await app.send('Input.dispatchKeyEvent', { type: 'keyDown', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r' })
      await app.send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' })
      await sleep(320)
      const byKey = await ev(`(() => { const it=document.querySelector('#advice-pane .adv-quiz-item'); const a=it.querySelector('.adv-quiz-a'); const b=it.querySelector('.adv-quiz-toggle'); return { hidden:a.hidden, btn:b.textContent, active: document.activeElement === b } })()`)
      check('§5 键盘：按钮聚焦后按 Enter 可揭示答案（原生 button 可键盘触发）', focusedNow.active === true && byKey.hidden === false && byKey.btn === '收起答案', { focusedNow, byKey })

      // 切换页签再回来：默认折叠
      await app.clickEl(`document.querySelector('#expert-pick [data-review-view="summary"]')`)
      await sleep(600)
      await app.clickEl(`document.querySelector('#expert-pick [data-review-view="advice"]')`)
      await waitFor(app, `!document.getElementById('advice-pane').hidden`, 4000)
      await sleep(600)
      const back = await ev(`(() => { const items=[...document.querySelectorAll('#advice-pane .adv-quiz-item')]; return items.map(it => { const a=it.querySelector('.adv-quiz-a'); const b=it.querySelector('.adv-quiz-toggle'); return { hidden:a.hidden, btn:b.textContent } }) })()`)
      check('§5 切换页签返回：自测题恢复默认全部折叠（看参考答案）', back.length === 3 && back.every((x) => x.hidden === true && x.btn === '看参考答案'), back)

      // 960 / 640 宽度无横向溢出（Emulation 视口切换）
      const overs = []
      for (const [w, h] of [[960, 1032], [640, 900]]) {
        await app.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
        await sleep(450)
        const o = await ev(`(() => { const pane=document.getElementById('advice-pane'); return { w: window.innerWidth, paneSW: pane.scrollWidth, paneCW: pane.clientWidth, bodySW: document.body.scrollWidth, bodyCW: document.body.clientWidth, docSW: document.documentElement.scrollWidth } })()`)
        overs.push(o)
        if (w === 960) await app.shot('09-advice-960x1032.png')
      }
      await app.send('Emulation.clearDeviceMetricsOverride')
      await sleep(350)
      check('§5 溢出检查：960×1032 与 640 宽无横向溢出/截断', overs.every((o) => o.paneSW <= o.paneCW + 1 && o.bodySW <= o.bodyCW + 1 && o.docSW <= o.w + 1), overs)
      const errQuiz = app.errs.slice()
      check('§5 Renderer console 无未捕获异常', errQuiz.length === 0, errQuiz.slice(0, 5))
    })

    /* ================= §7 书籍检索口径 ================= */
    await section('§7 书籍检索：统一「不提供下载，仅来源网址/在线阅读」口径', async () => {
      await app.clickEl(`document.querySelector('#expert-pick [data-book-tab="1"]')`)
      await waitFor(app, `!document.getElementById('book-search-panel').hidden && document.getElementById('book-query')`, 6000)
      await sleep(500)
      const before = await ev(`({ btnTitle: (document.getElementById('btn-expert-hub')||{}).title || '', listText: (document.getElementById('book-list')||{}).innerText || '' })`)
      // 真实点击输入框并输入「西游记」
      await app.clickEl(`document.getElementById('book-query')`)
      await sleep(200)
      await app.typeText('西游记')
      await sleep(250)
      await app.clickEl(`document.getElementById('btn-book-search')`)
      const got = await waitFor(app, `(() => { const s=document.getElementById('book-summary'); const st=window.__sbBooks.state(); return (st.hits > 0 && s && !s.hidden) ? st.hits : 0 })()`, 60000)
      await sleep(800)
      const book = await ev(`(() => {
        const panel = document.getElementById('book-search-panel')
        const sum = (document.getElementById('book-summary')||{}).innerText || ''
        const cards = [...document.querySelectorAll('#book-list .book-card')]
        const first = cards[0]
        const cta = first ? first.querySelector('.book-cta') : null
        return {
          state: window.__sbBooks.state(),
          sumText: sum,
          panelText: panel ? panel.innerText : '',
          cards: cards.length,
          checks: document.querySelectorAll('#book-list .book-check').length,
          toolbarHidden: document.getElementById('book-toolbar').hidden,
          genHidden: document.getElementById('book-generate') ? true : (document.getElementById('btn-book-generate').hidden && document.getElementById('btn-book-generate').disabled),
          ctaText: cta ? cta.textContent : '',
          badgeTexts: first ? [...first.querySelectorAll('.book-badge')].map(x => x.textContent) : [],
          filterOptions: [...(document.getElementById('book-filter-dl')?.options || [])].map(o => ({ v: o.value, t: o.textContent })),
          summaryHidden: document.getElementById('book-summary').hidden,
        }
      })()`)
      const forbidden = ['可直接下载', '下载并生成', '配置 Ctext API Key', '需在来源站阅读或配置', '本应用不代下', '可下载', '生成电子书']
      const hitsBad = forbidden.filter((w) => (book.panelText + '\n' + book.sumText).includes(w))
      check('§7 真实搜索「西游记」：有结果且汇总行统一为「可在线阅读 X 本 · 仅来源网址/书目信息 Z 条（本应用不提供下载）」', got > 0 && new RegExp('找到 \\d+ 条图书信息：可在线阅读 \\d+ 本 · 仅来源网址/书目信息 \\d+ 条（本应用不提供下载）').test(book.sumText), { got, sum: book.sumText })
      check('§7 文案：检索结果/汇总再无「可直接下载 / 下载并生成 / API Key / 可下载 / 生成电子书」字样', hitsBad.length === 0 && book.cards > 0, hitsBad)
      check('§7 功能：无勾选框 .book-check、#book-toolbar 隐藏、生成按钮隐藏禁用、卡片按钮为「在线阅读（来源站）」或「打开来源网址」', book.checks === 0 && book.toolbarHidden === true && book.genHidden === true && /^(在线阅读（来源站）|打开来源网址)$/.test(book.ctaText), { checks: book.checks, toolbarHidden: book.toolbarHidden, genHidden: book.genHidden, cta: book.ctaText })
      check('§7 筛选：阅读方式选项改为 全部 / 可在线阅读 / 仅来源网址/书目信息（无 可直接下载）', book.filterOptions.some((o) => o.v === 'online' && /可在线阅读/.test(o.t)) && book.filterOptions.some((o) => o.v === 'catalog' && /仅来源网址\/书目信息/.test(o.t)) && !book.filterOptions.some((o) => /可直接下载/.test(o.t)), book.filterOptions)
      check('§7 徽标：无「可直接下载」徽标，卡片徽标为 可在线阅读 / 仅来源网址/书目信息', !book.badgeTexts.some((t) => /可直接下载/.test(t)) && book.badgeTexts.some((t) => /可在线阅读|仅来源网址\/书目信息/.test(t)), book.badgeTexts)
      // 点击卡片/按钮 → 只打开来源网址（stub window.open）
      await ev(`(() => { window.__openedUrls=[]; const orig=window.open; window.open=(u)=>{ window.__openedUrls.push(String(u)); return {} }; window.__restoreOpen=()=>{ window.open=orig } })()`)
      await app.clickEl(`document.querySelector('#book-list .book-card .book-cta')`)
      await sleep(250)
      const url1 = await ev(`window.__openedUrls.slice()`)
      await ev(`window.__openedUrls = []`)
      await ev(`(() => { const c=document.querySelector('#book-list .book-card'); if (c) c.scrollIntoView({ block: 'center' }) })()`)
      await sleep(180)
      const firstRect = await app.rectOf(`document.querySelector('#book-list .book-card')`)
      const vpNow = await ev(`({ w: window.innerWidth, h: window.innerHeight })`)
      const cardX = Math.max(4, Math.min(vpNow.w - 4, firstRect.x + 18))
      const cardY = Math.max(4, Math.min(vpNow.h - 4, firstRect.y + firstRect.h - 12))
      await app.clickAt(cardX, cardY)
      await sleep(250)
      const url2 = await ev(`window.__openedUrls.slice()`)
      await ev(`window.__restoreOpen()`)
      check('§7 点击行为：卡片按钮与卡片本体点击均只打开 http/https 来源网址（不再下载/勾选）', url1.length === 1 && /^https?:\/\//.test(url1[0]) && url2.length === 1 && /^https?:\/\//.test(url2[0]), { url1, url2 })
      await app.shot('10-books-no-download.png')
    })

    /* ================= §9 Word 素材读取与开工前拒绝（GUI + 本地假上游） ================= */
    await section('§9 【P0】Word 生成素材：负控 A/B 立即报错不调模型；正控提示词包含视频正文并落盘 docx', async () => {
      await app.clickEl(`document.querySelector('#expert-pick [data-expert-id="paper"]')`)
      await waitFor(app, `!document.getElementById('expert-source-bar').hidden && !document.getElementById('expert-form').hidden`, 5000)
      await sleep(500)
      const formInfo = await ev(`(() => { const topic=document.querySelector('#expert-form [data-field-key="topic"]'); const fmt=document.querySelector('#expert-form [data-field-key="format"]'); const src=document.getElementById('expert-source-select'); return { hasTopic: !!topic, hasFmt: !!fmt, opts: src ? [...src.options].map(o => ({ v: o.value, t: o.textContent })) : [] } })()`)
      const nvOpt = formInfo.opts.find((o) => /英伟达显卡美亚销量暴跌/.test(o.t))
      const emptyOpt = formInfo.opts.find((o) => /空日志-隔离测试/.test(o.t))
      check('§9 素材来源：论文写作表单可选到带修订记录尾部的真实日志与隔离空日志', Boolean(nvOpt) && Boolean(emptyOpt), { count: formInfo.opts.length, nv: nvOpt && nvOpt.t.slice(0, 40), empty: emptyOpt && emptyOpt.t })

      // 负控 A：不选素材 + 题目「总结500字观后感」
      await app.clickEl(`document.querySelector('#expert-form [data-field-key="topic"]')`)
      await ev(`(() => { const t=document.querySelector('#expert-form [data-field-key="topic"]'); t.value=''; t.dispatchEvent(new Event('input', { bubbles: true })); const s=document.getElementById('expert-source-select'); s.value=''; s.dispatchEvent(new Event('change', { bubbles: true })); const f=document.querySelector('#expert-form [data-field-key="format"]'); if (f) { f.value='docx'; f.dispatchEvent(new Event('change', { bubbles: true })) } })()`)
      await app.typeText('总结500字观后感')
      await sleep(250)
      const reqBeforeA = providerRequests.length
      const exportsBeforeA = listExports().length
      await app.clickEl(`document.getElementById('btn-expert-go')`)
      const negA = await waitFor(app, `(() => { const o=document.getElementById('expert-out'); const r=document.getElementById('expert-result'); return (r && !r.hidden && o && /无法开工/.test(o.innerText||'')) ? { out:o.innerText, resHidden:r.hidden, progressHidden:document.getElementById('expert-progress').hidden } : null })()`, 8000)
      await sleep(400)
      const reqAfterA = providerRequests.length
      const exportsAfterA = listExports().length
      check('§9 负控A：不选素材点生成 → 立即报「无法开工：需要具体的视频/作品素材…」，不调用模型、不落盘', Boolean(negA) && /需要具体的视频\/作品素材/.test(negA.out) && /本次未调用 AI，也未生成文档/.test(negA.out) && reqAfterA === reqBeforeA && exportsAfterA === exportsBeforeA, { negA: negA && negA.out.slice(0, 160), reqBeforeA, reqAfterA, exportsBeforeA, exportsAfterA })
      await app.shot('11-expert-material-required.png')

      // 负控 B：选隔离空日志
      await ev(`(() => { const t=document.querySelector('#expert-form [data-field-key="topic"]'); t.value='课程学习总结'; t.dispatchEvent(new Event('input', { bubbles: true })); const s=document.getElementById('expert-source-select'); s.value=${JSON.stringify(emptyOpt ? emptyOpt.v : '')}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await sleep(250)
      const reqBeforeB = providerRequests.length
      await app.clickEl(`document.getElementById('btn-expert-go')`)
      const negB = await waitFor(app, `(() => { const o=document.getElementById('expert-out'); const r=document.getElementById('expert-result'); return (r && !r.hidden && o && /无法开工|读取失败/.test(o.innerText||'')) ? { out:o.innerText, resHidden:r.hidden } : null })()`, 8000)
      await sleep(400)
      const reqAfterB = providerRequests.length
      check('§9 负控B：选空日志点生成 → 立即报素材读取失败/内容为空，不调用模型、不落盘', Boolean(negB) && /所选素材读取失败或内容为空/.test(negB.out) && /本次未调用 AI/.test(negB.out) && reqAfterB === reqBeforeB && listExports().length === exportsBeforeA, { negB: negB && negB.out.slice(0, 160), reqBeforeB, reqAfterB })
      await app.shot('12-expert-material-unreadable.png')

      // 正控：选真实结构日志 + 题目「总结500字观后感」+ Word(docx)
      await ev(`(() => { const t=document.querySelector('#expert-form [data-field-key="topic"]'); t.value='总结500字观后感'; t.dispatchEvent(new Event('input', { bubbles: true })); const s=document.getElementById('expert-source-select'); s.value=${JSON.stringify(nvOpt ? nvOpt.v : '')}; s.dispatchEvent(new Event('change', { bubbles: true })); const f=document.querySelector('#expert-form [data-field-key="format"]'); if (f) { f.value='docx'; f.dispatchEvent(new Event('change', { bubbles: true })) } })()`)
      await sleep(300)
      const reqBeforeC = providerRequests.length
      await app.clickEl(`document.getElementById('btn-expert-go')`)
      const pos = await waitFor(app, `(() => { const o=document.getElementById('expert-out'); const r=document.getElementById('expert-result'); return (r && !r.hidden && o && /Word 文档|docx|打开/.test(o.innerText||'')) ? { out:o.innerText, checks: document.getElementById('expert-checks').innerText, busy: (window.__sbGenLock||{}).busy } : null })()`, 30000)
      await sleep(600)
      const reqNew = providerRequests.slice(reqBeforeC)
      const allPrompt = reqNew.map((r) => r.body).join('\n')
      const exportsNow = listExports()
      let docxCheck = { ok: false }
      try {
        const files = fs.readdirSync(path.join(HOME, 'data', 'exports')).filter((n) => /^paper-.*\.docx$/.test(n)).map((n) => ({ n, m: fs.statSync(path.join(HOME, 'data', 'exports', n)).mtimeMs })).sort((a, b) => b.m - a.m)
        if (files.length) {
          const target = path.join(HOME, 'data', 'exports', files[0].n)
          const src = fs.readFileSync(path.join(APP, 'vendor', 'pptx', 'jszip.js'), 'utf8')
          const mod = { exports: {} }
          new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, path.join(APP, 'vendor', 'pptx'))
          const Z = mod.exports.default || mod.exports
          const zip = await Z.loadAsync(fs.readFileSync(target))
          const xml = await zip.file('word/document.xml').async('string')
          const plain = xml.replace(/<[^>]+>/g, '')
          docxCheck = { ok: /英伟达|AMD|黄仁勋/.test(plain) && /观后感/.test(plain), file: files[0].n, bytes: fs.statSync(target).size, sample: plain.slice(0, 120) }
        }
      } catch (e) { docxCheck = { ok: false, error: String(e && e.message || e) } }
      const logNow = readAppLog()
      check('§9 正控：素材读取成功 chars>0 且日志含「素材读取成功」，不再出现「素材读取失败（降级为凭空拟大纲）」', /\[expert\] 素材读取成功 chars=\d+/.test(logNow) && !/素材读取失败（降级为凭空拟大纲）/.test(logNow.split('素材读取成功').pop().slice(0, 4000)))
      check('§9 正控：发往模型的提示词包含视频正文要点（英伟达显卡销量跌幅 / AMD / 黄仁勋）', /英伟达显卡销量累计跌幅|显卡销量累计跌幅|百分之七十一点四七/.test(allPrompt) && /AMD/.test(allPrompt) && /黄仁勋/.test(allPrompt), { prompts: reqNew.length, has: { nv: /英伟达/.test(allPrompt), amd: /AMD/.test(allPrompt), jensen: /黄仁勋/.test(allPrompt) } })
      check('§9 正控：生成成功并落盘 Word(docx)，正文包含视频相关内容（非通用写作模板）且提示词/结果区可见', Boolean(pos) && /Word 文档|docx/.test(pos.out) && docxCheck.ok === true, { pos: pos && pos.out.slice(0, 160), docxCheck })
      await app.shot('13-expert-positive-docx.png')
    })

    await app.close(); app = null

    /* ================= §2 失败分支（独立启动，tools 缺模型且下载失败） ================= */
    await section('§2 失败分支：仍有必需项失败时弹窗保持打开并显示失败项原因与重试', async () => {
      const homeBad = path.join(TMP, 'home-103-bad')
      try { fs.rmSync(homeBad, { recursive: true, force: true }) } catch {}
      fs.mkdirSync(homeBad, { recursive: true })
      fs.cpSync(path.join(ROOT, 'data'), path.join(homeBad, 'data'), { recursive: true })
      const s = {
        apiKey: '', keyEnc: false, baseUrl: '', model: 'deepseek-v4.1-flash', model2: '', model3: '',
        aiMode: 'standard', accelMode: 'auto', transSpeed: 'balanced', downloadEngine: 'auto', totalCheckEvery: 0, profile: {},
      }
      fs.writeFileSync(path.join(homeBad, 'data', 'settings.json'), JSON.stringify(s, null, 2), 'utf8')
      const app2 = await launch({ tools: TOOLS_BAD, home: homeBad, cdpPort: CDP_PORT_BAD, port: PORT + 10 })
      try {
        await app2.clickEl(`document.getElementById('btn-settings')`)
        await waitFor(app2, `!document.getElementById('modal-settings').hidden`, 5000)
        await sleep(450)
        await app2.clickEl(`document.querySelector('#settings-tabs .tab[data-tab="other"]')`)
        await sleep(450)
        await app2.clickEl(`document.getElementById('btn-env-setup')`)
        await waitFor(app2, `!document.getElementById('modal-setup').hidden`, 6000)
        const failedShown = await waitFor(app2, `(() => { const r=document.getElementById('setup-result'); return r && /失败 1 项/.test(r.textContent||'') ? true : false })()`, 30000)
        await sleep(1800)
        const after = await app2.ev(`(() => {
          const mask = document.getElementById('modal-setup')
          const btnAll = document.getElementById('btn-env-setup-all')
          const btnRetry = document.getElementById('btn-env-retry-failed')
          const row = document.querySelector('#env-items .env-item[data-id="model"]')
          return {
            hidden: mask.hidden, display: getComputedStyle(mask).display,
            result: (document.getElementById('setup-result')||{}).textContent || '',
            btnAllText: btnAll ? btnAll.textContent : '', btnAllMode: btnAll ? (btnAll.dataset.mode||'') : '',
            retryVisible: btnRetry ? !btnRetry.hidden : false, retryText: btnRetry ? btnRetry.textContent : '',
            rowErr: row ? (row.querySelector('.env-item-error')||{}).textContent || '' : '',
            rowState: row ? row.dataset.state : '',
          }
        })()`)
        check('§2 失败分支：仍有必需项失败时弹窗不自动关闭，显示失败项原因与重试按钮', failedShown && after.hidden === false && after.display !== 'none' && /失败 1 项/.test(after.result) && /SenseVoice/.test(after.result) && after.retryVisible === true && /重试失败项（1）/.test(after.retryText) && /失败原因：/.test(after.rowErr) && /退出码 1|模拟模型下载失败/.test(after.rowErr) && after.btnAllText === '下载引擎（一键下载全部）' && after.btnAllMode === 'install', after)
        await app2.shot('14-setup-failed-branch.png')
        await app2.clickEl(`document.getElementById('btn-close-setup')`)
        await waitFor(app2, `document.getElementById('modal-setup').hidden`, 4000)
        const closed = await app2.ev(`document.getElementById('modal-setup').hidden`)
        check('§2 失败分支：用户点 × 可立即关闭弹窗', closed === true)
      } finally { try { await app2.close() } catch {} }
    })

    const realAfter = (() => { try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'data', 'settings.json'))).digest('hex') } catch { return '' } })()
    check('隔离：真实 data/settings.json 未被触碰（哈希前后一致）', realAfter === realSettingsBefore && realSettingsBefore.length === 64, { before: realSettingsBefore.slice(0, 12), after: realAfter.slice(0, 12) })
  } finally {
    if (app) { try { await app.close() } catch {} }
    try { if (providerServer) providerServer.close() } catch {}
  }
  fs.mkdirSync(EVID, { recursive: true })
  fs.writeFileSync(path.join(EVID, 'e2e-results.json'), JSON.stringify({ at: new Date().toISOString(), version: '1.15.5', pass, fail, results }, null, 2), 'utf8')
  console.log('')
  console.log(`=== 第103轮 v1.15.5 隔离真机 E2E：PASS ${pass} / FAIL ${fail} ===`)
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
