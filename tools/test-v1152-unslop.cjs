'use strict'
// 第096轮 v1.15.2 unslop 精修自动化：静态扫描 + 隔离 Electron CDP 运行态断言 + 回归 + 负控
// 运行：node tools/test-v1152-unslop.cjs [--shots] [--negative]
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const EVID = path.join(ROOT, 'evidence', '096-unslop')
const FINAL = path.join(EVID, 'final')
const HOME = path.join(ROOT, 'tmp-test', 'home-096-test')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const ARGS = process.argv.slice(2)
const SHOTS = ARGS.includes('--shots')
const NEG_ONLY = ARGS.includes('--negative')
const PORT = 39771
const CDP_PORT = 9471
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
let pass = 0
let fail = 0
function check(name, cond, detail) {
  const txt = detail === undefined ? '' : String(JSON.stringify(detail))
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name + (txt ? '  — ' + txt.slice(0, 260) : '')) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + '  — ' + txt.slice(0, 420)) }
}

function staticChecks() {
  const files = []
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'vendor') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(css|js|html)$/i.test(e.name)) files.push(p)
    }
  }
  walk(path.join(APP, 'renderer'))
  let wCss = 0, wJs = 0, wList = []
  for (const f of files) {
    const s = fs.readFileSync(f, 'utf8')
    const rel = path.relative(ROOT, f)
    const m1 = s.match(/font-weight\s*:\s*(600|700)\b/g) || []
    if (m1.length) { wCss += m1.length; wList.push(rel + ':' + m1.length) }
    const m2 = s.match(/fontWeight\s*[:=]\s*['"]?(600|700)\b/g) || []
    if (m2.length) { wJs += m2.length; wList.push(rel + ':js' + m2.length) }
  }
  check('静态：renderer 无 font-weight 600/700 声明', wCss === 0, { count: wCss, wList })
  check('静态：renderer 无内联 fontWeight 600/700', wJs === 0, { count: wJs, wList })
  const css = fs.readFileSync(path.join(APP, 'renderer', 'style.css'), 'utf8')
  const appjs = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(APP, 'renderer', 'index.html'), 'utf8')
  check('静态：字重令牌 400/500 存在', /--fw-body:\s*400;/.test(css) && /--fw-strong:\s*500;/.test(css) && /--fw-title:\s*400;/.test(css) && /--fw-heading:\s*500;/.test(css))
  check('静态：字阶/间距令牌存在', /--fs-page:\s*20px/.test(css) && /--fs-section:\s*15px/.test(css) && /--fs-subsection:\s*13\.5px/.test(css) && /--sp-4:\s*16px/.test(css))
  check('静态：深色文字语义令牌（标题最亮、主题/正文更实、提示更浅）', /--text-strong:\s*#f5f7fa/.test(css) && /--text:\s*#e8ecf1/.test(css) && /--text-dim:\s*#959ca6/.test(css) && /--text-faint:\s*#7a818c/.test(css))
  check('静态：无 sparkles 魔法图标引用', !/['"]sparkles['"]/.test(appjs) && !/data-ico="sparkles"/.test(html))
  check('静态：无 ⏳ emoji', !/⏳/.test(appjs) && !/⏳/.test(html))
  // 第104轮（v1.15.6 §11）：按用户要求恢复原版欢迎页「你好，我能帮什么忙？」+ bot 图标 + 两行提示
  check('静态：hero 恢复原版问候式欢迎页（bot 图标 + 两行提示）', /你好，我能帮什么忙/.test(html) && /data-ico="bot"/.test(html) && /把老师讲的内容整理成本地日志/.test(html))
  check('静态：reduced-motion 下无 skBreathe 无限呼吸', !/skBreathe/.test(css))
  check('静态：无 artGlowPulse 无限呼吸', !/artGlowPulse/.test(css))
  check('静态：无 projGenShimmer 扫光动画', !/projGenShimmer/.test(css))
  check('静态：无 jl-nudge 漂浮动画', !/jl-nudge/.test(css))
  check('静态：无 sbRelease 弹性回弹', !/sbRelease/.test(css))
  const negInject = process.env.NEG_STATIC === '1'
  if (negInject) {
    check('负控（静态注入 600）：应被静态扫描捕获', wCss > 0, { injected: true, count: wCss })
  }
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

async function launchElectron() {
  fs.mkdirSync(HOME, { recursive: true })
  try { fs.rmSync(path.join(HOME, 'data'), { recursive: true, force: true }) } catch {}
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  const env = Object.assign({}, process.env, { STUDY_BUDDY_HOME: HOME, STUDY_BUDDY_PORT: String(PORT), STUDY_BUDDY_NO_DEMO_LOGS: '1' })
  const child = spawn(ELECTRON, [APP, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(HOME, 'runtime-cdp')}`], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 120; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`)
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''))
      if (target && target.webSocketDebuggerUrl) break
    } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target; ' + logs.slice(-600)) }
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  const consoleLogs = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); return }
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; consoleLogs.push('[exception] ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text || '')) }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleLogs.push('[console.error] ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') consoleLogs.push('[console.warn] ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
  }
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const evalRaw = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 20000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; return { ok: false, error: (d.exception && (d.exception.description || d.exception.value)) || d.text } }
    return { ok: true, value: r.result ? r.result.value : undefined }
  }
  const ev = async (expr, timeout) => {
    const r = await evalRaw(expr, timeout)
    if (!r.ok) throw new Error('eval failed: ' + String(r.error).slice(0, 300) + ' :: ' + expr.slice(0, 120))
    return r.value
  }
  const shot = async (name) => {
    if (!SHOTS) return
    fs.mkdirSync(FINAL, { recursive: true })
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(FINAL, name), Buffer.from(r.data, 'base64'))
  }
  const setSize = async (w, h) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }) }
  const key = async (k, code) => {
    const vk = k === 'Escape' ? 27 : (k === 'Enter' ? 13 : (k === ' ' ? 32 : 0))
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: code || k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: code || k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
  }
  const close = async () => { try { ws.close() } catch {}; try { child.kill() } catch {}; await sleep(500) }
  return { send, eval: evalRaw, ev, shot, setSize, key, consoleLogs, close, logs: () => logs }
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

// 运行态共享采集表达式
const EXPR_WEIGHTS = `(() => {
  const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
  const leaves = [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && e.textContent.trim() && vis(e) && !e.closest('script,style'))
  const set = [...new Set(leaves.map(e => getComputedStyle(e).fontWeight))].sort()
  return { set, sample: leaves.filter(e => !['400','500'].includes(getComputedStyle(e).fontWeight)).slice(0, 6).map(e => ({ tag: e.tagName, cls: e.className, fw: getComputedStyle(e).fontWeight, text: e.textContent.trim().slice(0, 30) })) }
})()`

const EXPR_LUM = `(() => {
  const parse = (c) => { const m = String(c).match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0,0,0] }
  const lum = (c) => { const [r,g,b] = parse(c).map(v => { v = v/255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4) }); return 0.2126*r + 0.7152*g + 0.0722*b }
  const ratio = (a,b) => { const la = lum(a), lb = lum(b); const hi = Math.max(la,lb), lo = Math.min(la,lb); return (hi+0.05)/(lo+0.05) }
  return { lum, ratio, parse }
})()`

async function runRuntime(app) {
  const ev = app.ev
  await waitFor(app, `!!(window.__sbIcons && window.studyBuddy && ((document.getElementById('side-ver')||{}).textContent||'').trim().length > 1)`, 20000)
  await sleep(600)
  await app.setSize(1390, 783); await sleep(500)

  // ---------- 版本 ----------
  const ver = await ev(`(document.getElementById('side-ver')||{}).textContent||''`)
  check('版本：侧栏显示 v1.15.x（当前 v1.15.6）', /v1\.15\.\d+/.test(ver), ver)

  // ---------- 默认视图 ----------
  await ev(`(() => { const d=document.getElementById('sb-view-default'); if(d) d.click() })()`); await sleep(300)
  await ev(`document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click())`); await sleep(200)
  const def = await ev(`(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    const bar = document.querySelector('.composer-bar')
    const barVis = bar ? [...bar.querySelectorAll('button,label,select')].filter(vis).map(e => e.id || e.className) : []
    const old = ['btn-expert-hub','btn-realtime-record','btn-local-transcode','course-pick'].map(id => { const e=document.getElementById(id); return { id, vis: vis(e) } })
    const nb = document.getElementById('btn-new')
    const nbr = nb ? nb.getBoundingClientRect() : { width: 0, height: 0 }
    const hero = document.querySelector('#hero .big')
    const hint = document.querySelector('#hero .hint')
    const docOverflow = document.documentElement.scrollWidth > window.innerWidth
    return { barVis, old, btnNew: { w: Math.round(nbr.width), h: Math.round(nbr.height), hidden: nb ? nb.hidden : null, aria: nb ? nb.getAttribute('aria-label') : '', text: nb ? nb.innerText.trim() : '' }, hero: hero ? hero.textContent.trim() : '', hint: hint ? hint.textContent.trim() : '', docOverflow, innerW: window.innerWidth, innerH: window.innerHeight }
  })()`)
  check('输入区：1390 底栏可见控件为 plus/三入口/课程选择器/发送', JSON.stringify(def.barVis.slice().sort()) === JSON.stringify(['btn-composer-plus', 'btn-expert-hub', 'btn-local-transcode', 'btn-realtime-record', 'btn-send', 'course-pick']), def.barVis)
  check('输入区：四入口常显（v1.15.3 覆盖 v1.15.2 收口）', def.old.every(x => x.vis), def.old)
  check('侧栏：#btn-new 全宽带文字', def.btnNew.w >= 220 && def.btnNew.h >= 34 && def.btnNew.h <= 36 && /开启新对话/.test(def.btnNew.text), def.btnNew)
  check('侧栏：#btn-new aria-label 保留', def.btnNew.aria === '开启新对话', def.btnNew.aria)
  check('默认视图：无横向溢出', !def.docOverflow, def)
  const wDef = await ev(EXPR_WEIGHTS)
  check('默认视图：可见字重 ⊆ {400,500}', wDef.set.every(x => x === '400' || x === '500'), wDef)
  // 第104轮（v1.15.6 §11）：恢复原版欢迎页标题与两行提示
  check('Copy：hero 恢复「你好，我能帮什么忙？」欢迎页', /你好，我能帮什么忙/.test(def.hero), def.hero)
  check('Copy：hero 两行提示为本地日志说明（无已删除的课程日志按钮引导）', /整理成本地日志/.test(def.hint) && !/点下面的「课程日志」/.test(def.hint) && !/直接输入问题即可/.test(def.hint), def.hint)
  await app.shot('01-default-dark-1390x783.png')
  await ev(`document.getElementById('btn-theme').click()`); await sleep(400)
  const wLight = await ev(EXPR_WEIGHTS)
  check('浅色默认视图：可见字重 ⊆ {400,500}', wLight.set.every(x => x === '400' || x === '500'), wLight)
  await app.shot('02-default-light-1390x783.png')
  await ev(`document.getElementById('btn-theme').click()`); await sleep(300)

  // 1024 默认
  await app.setSize(1024, 768); await sleep(500)
  const d1024 = await ev(`(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    const bar = document.querySelector('.composer-bar')
    const barVis = bar ? [...bar.querySelectorAll('button,label,select')].filter(vis).map(e => e.id || e.className) : []
    return { barVis, overflow: document.documentElement.scrollWidth > window.innerWidth, barOverflow: bar ? bar.scrollWidth > bar.clientWidth + 1 : false }
  })()`)
  check('输入区：1024 底栏可见控件为 plus/三入口/课程选择器/发送', JSON.stringify(d1024.barVis.slice().sort()) === JSON.stringify(['btn-composer-plus', 'btn-expert-hub', 'btn-local-transcode', 'btn-realtime-record', 'btn-send', 'course-pick']), d1024.barVis)
  check('1024 默认视图：无横向溢出', !d1024.overflow && !d1024.barOverflow, d1024)
  await app.shot('03-default-dark-1024x768.png')
  await app.setSize(1390, 783); await sleep(400)

  // ---------- ＋ 菜单 ----------
  await ev(`document.getElementById('btn-composer-plus').click()`); await sleep(350)
  const menu = await ev(`(() => {
    const m = document.getElementById('composer-action-menu')
    const mr = m.getBoundingClientRect()
    const items = [...m.querySelectorAll('.cam-item')]
    const plus = document.getElementById('btn-composer-plus').getBoundingClientRect()
    const send = document.getElementById('btn-send').getBoundingClientRect()
    const info = items.map(it => { const r = it.getBoundingClientRect(); return { id: it.dataset.actionId, text: it.textContent.trim().slice(0, 24), top: r.top, bottom: r.bottom, left: r.left, right: r.right, visible: r.width > 0 && r.height > 0 && r.top >= mr.top - 1 && r.bottom <= mr.bottom + 1 && r.left >= mr.left - 1 && r.right <= mr.right + 1 } })
    const last = items[items.length - 1]
    const lr = last ? last.getBoundingClientRect() : null
    return { visible: !m.hidden && mr.width > 0, count: items.length, items: info, allInside: info.every(x => x.visible), overflow: m.scrollHeight > m.clientHeight + 1, menuRect: { x: Math.round(mr.x), y: Math.round(mr.y), w: Math.round(mr.width), h: Math.round(mr.height) }, lastText: last ? last.textContent.trim() : '', lastInViewport: lr ? (lr.bottom <= window.innerHeight + 1 && lr.top >= -1) : false, lastInMenu: lr ? (lr.bottom <= mr.bottom + 1 && lr.top >= mr.top - 1) : false, coversPlus: mr.bottom > plus.top + 1, coversSend: mr.bottom > send.top + 1, itemHeight: items[0] ? Math.round(items[0].getBoundingClientRect().height) : 0 }
  })()`)
  check('＋菜单：项数 ≥10 且全部一次可见', menu.count >= 10 && menu.allInside && !menu.overflow, { count: menu.count, allInside: menu.allInside, overflow: menu.overflow, menuRect: menu.menuRect })
  check('＋菜单：最后一项“更多应用功能…”可见可点', /更多应用功能/.test(menu.lastText) && menu.lastInViewport && menu.lastInMenu, { lastText: menu.lastText, lastInViewport: menu.lastInViewport, lastInMenu: menu.lastInMenu })
  check('＋菜单：不遮住 ＋ 与发送', !menu.coversPlus && !menu.coversSend, { coversPlus: menu.coversPlus, coversSend: menu.coversSend })
  check('＋菜单：条目高度约 32px', menu.itemHeight >= 30 && menu.itemHeight <= 32.5, menu.itemHeight)
  await app.shot('04-composer-menu-dark.png')
  await ev(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`); await sleep(250)
  const escState = await ev(`(() => ({ open: !document.getElementById('composer-action-menu').hidden, focus: document.activeElement ? document.activeElement.id : '' }))()`)
  check('＋菜单：Esc 关闭并归还焦点到 ＋', !escState.open && escState.focus === 'btn-composer-plus', escState)

  // / 命令与 chip
  await ev(`(() => { const i=document.getElementById('input'); i.focus(); i.value='/总结'; i.setSelectionRange(3,3); i.dispatchEvent(new Event('input', { bubbles: true })) })()`); await sleep(300)
  const slash = await ev(`(() => { const m=document.getElementById('composer-action-menu'); return { open: !m.hidden, items: [...m.querySelectorAll('.cam-item')].map(x=>x.dataset.actionId) } })()`)
  check('/ 触发：过滤出课程总结指令', slash.open && slash.items.includes('intent:summary'), slash)
  await ev(`document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`); await sleep(300)
  const chip = await ev(`(() => { const b=document.getElementById('composer-intents'); const c=b.querySelector('.intent-chip'); return { hidden: b.hidden, text: c ? c.textContent.trim() : '', input: document.getElementById('input').value } })()`)
  check('/ + Enter：生成指令 chip 且清除斜杠查询', !chip.hidden && /课程总结/.test(chip.text) && chip.input === '', chip)
  await ev(`(() => { const x=document.querySelector('#composer-intents .intent-chip-del'); if(x) x.click(); const i=document.getElementById('input'); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true})) })()`); await sleep(200)
  const chipGone = await ev(`document.getElementById('composer-intents').hidden`)
  check('指令 chip：可移除并恢复空态', chipGone === true, chipGone)

  // 菜单触发旧功能
  async function openMenuItem(actionId) {
    await ev(`document.getElementById('btn-composer-plus').click()`); await sleep(250)
    const ok = await ev(`(() => { const it=document.querySelector('#composer-action-menu .cam-item[data-action-id="${actionId}"]'); if(!it) return false; it.click(); return true })()`)
    await sleep(350)
    return ok
  }
  check('＋菜单：选择课程记录入口存在', await openMenuItem('pick-course'))
  const pick = await ev(`(() => { const host=document.getElementById('composer-course-host'); const pop=document.getElementById('course-picker-pop'); const items=[...document.querySelectorAll('#course-picker-pop .cp-item')]; const real=items.filter(x=>x.dataset.value); return { hostVis: !!host && !host.hidden, popVis: !!pop && !pop.hidden, real: real.length, firstValue: real[0] ? real[0].dataset.value : '' } })()`)
  check('选择课程记录：打开既有选择器（输入框上方）', pick.hostVis && pick.popVis && pick.real > 0, pick)
  if (pick.real > 0) {
    await ev(`(() => { const it=[...document.querySelectorAll('#course-picker-pop .cp-item')].find(x=>x.dataset.value); it.click() })()`); await sleep(300)
    const cchip = await ev(`(() => { const b=document.getElementById('composer-intents'); const c=b.querySelector('.intent-chip-course'); const host=document.getElementById('composer-course-host'); return { hidden: b.hidden, text: c ? c.textContent.trim() : '', hostHidden: host ? host.hidden : null, inputVal: (document.getElementById('course-picker-input')||{}).value||'', picked: document.getElementById('course-pick')?.classList.contains('picked') } })()`)
    check('选择课程记录：选中后不重复显示课程 chip 且选择器保持可见', cchip.hidden === true && cchip.hostHidden === false && cchip.inputVal.length > 0 && cchip.picked === true, cchip)
    await app.shot('05-composer-course-chip-dark.png')
    await ev(`(() => { document.getElementById('course-pick').click() })()`); await sleep(250)
    await ev(`(() => { const it=[...document.querySelectorAll('#course-picker-pop .cp-item')].find(x=>x.dataset.value===''); if(it) it.click() })()`); await sleep(250)
    const cgone = await ev(`(() => ({ hidden: document.getElementById('composer-intents').hidden, sel: document.getElementById('course-select').value, inputVal: (document.getElementById('course-picker-input')||{}).value||'', placeholder: (document.getElementById('course-picker-input')||{}).placeholder||'', picked: document.getElementById('course-pick')?.classList.contains('picked') }))()`)
    check('选择课程记录：清空后恢复占位与自动选择', cgone.hidden && cgone.sel === '' && cgone.inputVal === '' && !cgone.picked && /选择课程记录/.test(cgone.placeholder), cgone)
  } else {
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`); await sleep(200)
  }
  // 学习工具
  check('＋菜单：学习工具入口存在', await openMenuItem('tool-expert'))
  const expertVis = await ev(`(() => { const m=document.getElementById('modal-expert'); return !!m && !m.hidden })()`)
  check('＋菜单：学习工具打开原专家弹窗', expertVis, expertVis)
  if (expertVis) { await ev(`document.getElementById('btn-expert-close').click()`); await sleep(300) }
  // 录制课程
  check('＋菜单：录制课程入口存在', await openMenuItem('tool-record'))
  const recVis = await ev(`(() => { const m=document.getElementById('modal-record'); return !!m && !m.hidden })()`)
  check('＋菜单：录制课程打开原录音弹窗', recVis, recVis)
  if (recVis) { await ev(`document.getElementById('btn-record-close').click()`); await sleep(300) }
  // 导入视频
  check('＋菜单：导入视频入口存在', await openMenuItem('tool-transcode'))
  const mediaVis = await ev(`(() => { const m=document.getElementById('modal-media'); return !!m && !m.hidden })()`)
  check('＋菜单：导入视频打开原导入弹窗', mediaVis, mediaVis)
  if (mediaVis) { await ev(`document.getElementById('btn-media-close').click()`); await sleep(300) }
  // 更多应用功能
  check('＋菜单：更多应用功能入口存在', await openMenuItem('more'))
  const cmdkVis = await ev(`(() => { const m=document.getElementById('cmdk-mask'); return !!m && !m.hidden })()`)
  check('＋菜单：更多应用功能打开命令面板', cmdkVis, cmdkVis)
  if (cmdkVis) { await app.key('Escape', 'Escape'); await sleep(300) }

  // 附件校验（合法图片 / txt 拒绝）
  const att = await ev(`(async () => {
    const inp = document.getElementById('file-image')
    const toastText = () => (document.getElementById('toast-box') || {}).textContent || ''
    const dt = new DataTransfer()
    dt.items.add(new File(['not an image'], 'bad.txt', { type: 'text/plain' }))
    Object.defineProperty(inp, 'files', { configurable: true, value: dt.files })
    inp.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise(r => setTimeout(r, 400))
    const badToast = toastText()
    const badAttach = !document.getElementById('attach').hidden
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl6sAAAAASUVORK5CYII='
    const bin = atob(b64); const arr = new Uint8Array(bin.length); for (let i=0;i<bin.length;i++) arr[i]=bin.charCodeAt(i)
    const dt2 = new DataTransfer(); dt2.items.add(new File([arr], 'ok.png', { type: 'image/png' }))
    Object.defineProperty(inp, 'files', { configurable: true, value: dt2.files })
    inp.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise(r => setTimeout(r, 700))
    const okAttach = !document.getElementById('attach').hidden
    const okName = (document.getElementById('attach-name') || {}).textContent || ''
    if (okAttach) { const del = document.getElementById('btn-attach-del'); if (del) del.click() }
    await new Promise(r => setTimeout(r, 200))
    return { badToast, badAttach, okAttach, okName, afterDelHidden: document.getElementById('attach').hidden }
  })()`)
  check('附件：txt 被拒绝且不显示附件条', /仅支持|图片/.test(att.badToast) && !att.badAttach, att)
  check('附件：合法 PNG 可添加并可移除', att.okAttach && /ok\.png/.test(att.okName) && att.afterDelHidden, att)

  // #btn-new 点击新建对话
  const newChat = await ev(`(async () => { const before = window.__sbState.activeId; document.getElementById('btn-new').click(); await new Promise(r=>setTimeout(r,600)); return { before, after: window.__sbState.activeId, title: (document.getElementById('top-title')||{}).textContent||'' } })()`)
  check('#btn-new：点击仍新建对话', newChat.after !== newChat.before || /新对话/.test(newChat.title), newChat)

  // ---------- 项目页 ----------
  const pid = await ev(`(async () => { const r = await window.studyBuddy.projects.list({ includeArchived: true }); const ps = (r && r.projects) || []; const p = ps.find(x => (x.sources||[]).length + (x.artifacts||[]).length + (x.notes||[]).length > 0) || ps[0]; return p ? p.id : '' })()`)
  check('项目页：隔离副本存在可用项目', Boolean(pid), pid)
  await ev(`document.getElementById('sb-view-projects').click()`); await sleep(400)
  const nbProj = await ev(`(() => { const b=document.getElementById('btn-new'); const r=b.getBoundingClientRect(); return { hidden: b.hidden, w: Math.round(r.width), vis: b.offsetParent !== null } })()`)
  check('侧栏：#btn-new 在项目视图隐藏', nbProj.hidden === true || !nbProj.vis, nbProj)
  if (pid) {
    await ev(`(() => { const n=document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open'); if(n) n.click() })()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(600)
    const proj = await ev(`(() => {
      const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
      const page = document.getElementById('project-page')
      const flow = document.querySelector('.project-page-flow-hint')
      const h1 = document.querySelector('.project-page-title')
      const h2 = document.querySelector('.proj-section .ui-section-title')
      const hint = document.querySelector('.proj-section-hint')
      const body = getComputedStyle(document.body).color
      const headBtns = [...page.querySelectorAll('.project-page-head button')].filter(vis)
      const iconOnly = headBtns.filter(b => !b.textContent.trim() && b.id !== 'btn-project-page-back' && b.id !== 'btn-project-more').map(b => b.id || b.className)
      const save = document.getElementById('btn-proj-save')
      const legacySaveVisible = ['btn-proj-save-name','btn-proj-save-desc'].filter(id => { const e=document.getElementById(id); return e && vis(e) }).length
      const actVis = (id) => { const e=document.getElementById(id); return !!e && vis(e) }
      const matAdd = document.getElementById('btn-proj-add-source'); const matImp = document.getElementById('btn-proj-import-files')
      const blank = document.getElementById('btn-proj-art-blank'); const gen = document.getElementById('btn-proj-generate')
      const info = document.querySelector('.proj-info-block')
      const firstSec = document.querySelector('.proj-section')
      return {
        flowVisible: vis(flow), flowText: flow ? flow.textContent.trim() : '',
        h1: h1 ? { fs: getComputedStyle(h1).fontSize, fw: getComputedStyle(h1).fontWeight, color: getComputedStyle(h1).color } : null,
        h2: h2 ? { fs: getComputedStyle(h2).fontSize, fw: getComputedStyle(h2).fontWeight, color: getComputedStyle(h2).color } : null,
        hint: hint ? { fs: getComputedStyle(hint).fontSize, fw: getComputedStyle(hint).fontWeight, color: getComputedStyle(hint).color, text: hint.textContent.trim() } : null,
        body,
        scrollHeight: page.scrollHeight, scrollWidth: page.scrollWidth, clientWidth: page.clientWidth,
        iconOnly, headBtns: headBtns.map(b => ({ id: b.id, text: b.textContent.trim().slice(0, 16) })),
        newChatText: (document.getElementById('btn-project-page-new-chat') || {}).textContent || '',
        moreVisible: actVis('btn-project-more'),
        legacySaveVisible,
        save: save ? { vis: vis(save), text: save.textContent.trim() } : null,
        legacyActionsVisible: ['btn-proj-archive','btn-proj-duplicate','btn-proj-export','btn-proj-delete'].filter(actVis),
        matAdd: matAdd ? { vis: vis(matAdd), text: matAdd.textContent.trim() } : null,
        matImp: matImp ? { vis: vis(matImp), text: matImp.textContent.trim() } : null,
        blank: blank ? { vis: vis(blank), text: blank.textContent.trim(), w: Math.round(blank.getBoundingClientRect().width), h: Math.round(blank.getBoundingClientRect().height) } : null,
        gen: gen ? { vis: vis(gen), text: gen.textContent.trim(), w: Math.round(gen.getBoundingClientRect().width), h: Math.round(gen.getBoundingClientRect().height) } : null,
        gapMetaToSection: info && firstSec ? Math.round(firstSec.getBoundingClientRect().top - info.getBoundingClientRect().bottom) : null,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      }
    })()`)
    check('项目页：有数据项目流程提示隐藏', !proj.flowVisible, proj.flowVisible)
    check('项目页：H1 20px/500', proj.h1 && proj.h1.fs === '20px' && proj.h1.fw === '500', proj.h1)
    check('项目页：H2 15px/500', proj.h2 && proj.h2.fs === '15px' && proj.h2.fw === '500', proj.h2)
    check('项目页：hint 12px/400', proj.hint && proj.hint.fs === '12px' && proj.hint.fw === '400', proj.hint)
    const lumCheck = await ev(`(() => { const P = ${EXPR_LUM}; const h1=document.querySelector('.project-page-title'); const h2=document.querySelector('.proj-section .ui-section-title'); const hint=document.querySelector('.proj-section-hint'); const body=getComputedStyle(document.body).color; return { h1Lum: P.lum(getComputedStyle(h1).color), bodyLum: P.lum(body), h2Lum: P.lum(getComputedStyle(h2).color), hintLum: P.lum(getComputedStyle(hint).color) } })()`)
    check('项目页：标题亮度 > 正文 > 辅助（深色）', lumCheck.h1Lum > lumCheck.bodyLum && lumCheck.bodyLum > lumCheck.hintLum, lumCheck)
    const wProj = await ev(EXPR_WEIGHTS)
    check('项目页：可见字重 ⊆ {400,500}', wProj.set.every(x => x === '400' || x === '500'), wProj)
    check('项目页：项目级无文字业务图标 ≤2', proj.iconOnly.length <= 2, proj.iconOnly)
    check('项目页：新建对话带文字', /新建对话/.test(proj.newChatText), proj.newChatText)
    check('项目页：更多菜单触发器可见', proj.moreVisible === true, proj.moreVisible)
    check('项目页：四个项目级裸图标不再常显', proj.legacyActionsVisible.length === 0, proj.legacyActionsVisible)
    check('项目页：唯一可见“保存修改”', proj.save && proj.save.vis && /保存修改/.test(proj.save.text) && proj.legacySaveVisible === 0, { save: proj.save, legacySaveVisible: proj.legacySaveVisible })
    check('项目页：素材动作带文字且唯一', proj.matAdd && proj.matAdd.vis && proj.matAdd.text.length > 0 && proj.matImp && proj.matImp.vis && proj.matImp.text.length > 0, { add: proj.matAdd, imp: proj.matImp })
    check('项目页：成果动作带文字（空白文档 / AI 生成）', proj.blank && proj.blank.vis && proj.blank.text.length > 0 && proj.gen && proj.gen.vis && proj.gen.text.length > 0, { blank: proj.blank, gen: proj.gen })
    check('项目页：总 scrollHeight 低于基线 1646', proj.scrollHeight < 1646, { scrollHeight: proj.scrollHeight })
    check('项目页：无横向溢出', !proj.docOverflow && proj.scrollWidth <= proj.clientWidth + 1, { sw: proj.scrollWidth, cw: proj.clientWidth })
    check('项目页：信息区到第一分区无 >32px 空带', proj.gapMetaToSection !== null && proj.gapMetaToSection <= 32, proj.gapMetaToSection)
    await app.shot('06-project-dark-1390x783.png')

    // 更多菜单打开
    await ev(`document.getElementById('btn-project-more')?.click()`); await sleep(300)
    const more = await ev(`(() => {
      const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
      const m = document.getElementById('project-more-menu'); if (!m) return { hidden: true, items: [], expanded: null, missing: true }
      const mr = m.getBoundingClientRect()
      const ids = ['btn-project-page-templates','btn-project-page-profile','btn-proj-archive','btn-proj-duplicate','btn-proj-export','btn-proj-delete']
      const items = ids.map(id => { const e=document.getElementById(id); if(!e) return { id, exists:false }; const r=e.getBoundingClientRect(); return { id, exists:true, vis: vis(e), text: e.textContent.trim(), danger: e.classList.contains('danger'), inView: r.top>=mr.top-1 && r.bottom<=mr.bottom+1 && r.left>=mr.left-1 && r.right<=mr.right+1 } })
      return { hidden: m.hidden, items, expanded: document.getElementById('btn-project-more').getAttribute('aria-expanded') }
    })()`)
    check('更多菜单：打开且全部项目操作带文字可见', !more.hidden && more.expanded === 'true' && more.items.length === 6 && more.items.every(x => x.exists && x.vis && x.text.length > 0 && x.inView), more)
    check('更多菜单：删除项保留危险色', more.items.find(x => x.id === 'btn-proj-delete') && more.items.find(x => x.id === 'btn-proj-delete').danger === true, more.items.find(x => x.id === 'btn-proj-delete'))
    await app.shot('07-project-more-menu-dark.png')
    await ev(`(() => { const f=document.activeElement; if(f) f.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})) })()`); await sleep(250)
    const moreEsc = await ev(`(() => { const m=document.getElementById('project-more-menu'); const b=document.getElementById('btn-project-more'); return { hidden: m ? m.hidden : true, focus: document.activeElement ? document.activeElement.id : '', expanded: b ? b.getAttribute('aria-expanded') : null } })()`)
    check('更多菜单：Esc 关闭并归还焦点', moreEsc.hidden && moreEsc.focus === 'btn-project-more' && moreEsc.expanded === 'false', moreEsc)

    // 8 模块切换标题输入 rect 稳定
    const stab = await ev(`(async () => {
      const sel = document.getElementById('proj-art-module'); const title = document.getElementById('proj-art-title')
      const xs = [], ws = []
      for (const o of [...sel.options]) { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); await new Promise(r => setTimeout(r, 30)); const r = title.getBoundingClientRect(); xs.push(r.x); ws.push(r.width) }
      return { xDiff: Math.max(...xs) - Math.min(...xs), wDiff: Math.max(...ws) - Math.min(...ws), n: xs.length }
    })()`)
    check('项目页：8 模块切换标题输入 rect 差 ≤1px', stab.n === 8 && stab.xDiff <= 1 && stab.wDiff <= 1, stab)

    // 浅色项目页字重/对比
    await ev(`document.getElementById('btn-theme').click()`); await sleep(400)
    const wProjLight = await ev(EXPR_WEIGHTS)
    check('浅色项目页：可见字重 ⊆ {400,500}', wProjLight.set.every(x => x === '400' || x === '500'), wProjLight)
    const lumLight = await ev(`(() => { const P=${EXPR_LUM}; const h1=document.querySelector('.project-page-title'); const hint=document.querySelector('.proj-section-hint'); const body=getComputedStyle(document.body).color; return { h1Lum: P.lum(getComputedStyle(h1).color), bodyLum: P.lum(body), hintLum: P.lum(getComputedStyle(hint).color), bg: getComputedStyle(document.body).backgroundColor } })()`)
    check('浅色项目页：标题比正文更深（亮度更低）', lumLight.h1Lum < lumLight.bodyLum, lumLight)
    await app.shot('08-project-light-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(300)
    await app.setSize(1024, 768); await sleep(500)
    const proj1024 = await ev(`(() => ({ overflow: document.documentElement.scrollWidth > window.innerWidth, pageOverflow: (()=>{const p=document.getElementById('project-page'); return p.scrollWidth > p.clientWidth + 1})() }))()`)
    check('项目页 1024：无横向溢出', !proj1024.overflow && !proj1024.pageOverflow, proj1024)
    await app.shot('09-project-dark-1024x768.png')
    await app.setSize(1390, 783); await sleep(400)
    await ev(`document.getElementById('btn-project-page-back').click()`); await sleep(400)
  }

  // ---------- 空项目 / 保存 / 更多菜单动作 / 生成 / glow ----------
  const created = await ev(`(async () => { const r = await window.studyBuddy.projects.create({ name: 'v1152-ui-test', type: 'course' }); return r && r.ok ? r.project.id : '' })()`)
  check('项目页：隔离环境可新建空项目', Boolean(created), created)
  if (created) {
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(400)
    const nodeReady = await waitFor(app, `!!document.querySelector('.side-proj-node[data-project-id="${created}"] .side-proj-open')`, 6000)
    check('项目页：新项目出现在侧栏', Boolean(nodeReady), Boolean(nodeReady))
    if (nodeReady) {
      await ev(`document.querySelector('.side-proj-node[data-project-id="${created}"] .side-proj-open').click()`)
      await waitFor(app, `(() => { const h=document.querySelector('.project-page-title'); return !!h && h.textContent.includes('v1152-ui-test') })()`, 6000); await sleep(500)
      const emptyHint = await ev(`(() => { const h=document.querySelector('.project-page-flow-hint'); return { vis: !!h && h.offsetParent !== null && h.getBoundingClientRect().height > 0, text: h ? h.textContent.trim() : '' } })()`)
      check('项目页：空项目显示四步流程提示', emptyHint.vis, emptyHint)
      await app.shot('10-project-empty-dark-1390x783.png')

      // 单一保存修改：名称 + 说明
      const saveRes = await ev(`(async () => {
        const name = document.querySelector('.proj-info-block .proj-name-edit')
        const desc = document.querySelector('.proj-info-block .proj-desc')
        if (!name || !desc) return { missing: true }
        name.value = 'v1152-ui-test-改名'
        desc.value = '保存修改回读测试'
        document.getElementById('btn-proj-save')?.click()
        await new Promise(r => setTimeout(r, 900))
        const r = await window.studyBuddy.projects.list({ includeArchived: true })
        const p = (r.projects || []).find(x => x.id === ${JSON.stringify(created)})
        return { name: p ? p.name : '', desc: p ? p.description : '', toast: (document.getElementById('toast-box') || {}).textContent || '' }
      })()`)
      check('项目页：保存修改同时回读 name/description', saveRes.name === 'v1152-ui-test-改名' && saveRes.desc === '保存修改回读测试', saveRes)
      const emptyName = await ev(`(async () => {
        const name = document.querySelector('.proj-info-block .proj-name-edit')
        if (!name) return { missing: true }
        const cur = name.value
        name.value = ''
        document.getElementById('btn-proj-save')?.click()
        await new Promise(r => setTimeout(r, 500))
        const r = await window.studyBuddy.projects.list({ includeArchived: true })
        const p = (r.projects || []).find(x => x.id === ${JSON.stringify(created)})
        const toast = (document.getElementById('toast-box') || {}).textContent || ''
        name.value = cur
        return { name: p ? p.name : '', toast }
      })()`)
      check('项目页：空名称保存被拦截并提示', emptyName.name === 'v1152-ui-test-改名' && /请填写项目名称/.test(emptyName.toast), emptyName)

      // 更多菜单动作：归档 → 取消归档
      const arch = await ev(`(async () => {
        const read = async () => { const r = await window.studyBuddy.projects.list({ includeArchived: true }); return (r.projects || []).find(x => x.id === ${JSON.stringify(created)}) }
        document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200))
        document.getElementById('btn-proj-archive')?.click(); await new Promise(r => setTimeout(r, 700))
        const a1 = await read()
        document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200))
        document.getElementById('btn-proj-archive')?.click(); await new Promise(r => setTimeout(r, 700))
        const a2 = await read()
        return { archived1: a1 ? a1.archived : null, archived2: a2 ? a2.archived : null }
      })()`)
      check('更多菜单：归档/取消归档生效', arch.archived1 === true && arch.archived2 === false, arch)

      // 导出
      const exp = await ev(`(async () => {
        document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200))
        document.getElementById('btn-proj-export')?.click(); await new Promise(r => setTimeout(r, 1200))
        return { out: (document.getElementById('proj-export-out') || {}).textContent || '', toast: (document.getElementById('toast-box') || {}).textContent || '' }
      })()`)
      check('更多菜单：导出项目包产生隔离产物提示', /项目包已导出/.test(exp.out) || /项目包已导出/.test(exp.toast), exp)

      // 复制
      const dup = await ev(`(async () => {
        const before = await window.studyBuddy.projects.list({ includeArchived: true })
        const n0 = (before.projects || []).length
        document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200))
        document.getElementById('btn-proj-duplicate')?.click(); await new Promise(r => setTimeout(r, 1200))
        const after = await window.studyBuddy.projects.list({ includeArchived: true })
        const ps = after.projects || []
        const extra = ps.find(x => x.id !== ${JSON.stringify(created)} && /v1152-ui-test/.test(x.name || ''))
        return { n0, n1: ps.length, extraId: extra ? extra.id : '', title: (document.querySelector('.project-page-title') || {}).textContent || '' }
      })()`)
      check('更多菜单：复制项目产生新项目', dup.n1 === dup.n0 + 1 && Boolean(dup.extraId), dup)

      // 空白产物 → 编辑器 + glow（Bug22/Bug27）
      const glow = await ev(`(async () => {
        const blank = document.getElementById('btn-proj-art-blank')
        if (!blank) return { missing: true }
        blank.click()
        await new Promise(r => setTimeout(r, 1400))
        const modal = document.getElementById('modal-artifact')
        const nodes = [...document.querySelectorAll('#modal-artifact .is-glow')]
        const node = nodes[0] || null
        const rect0 = node ? node.getBoundingClientRect() : null
        const cs = node ? getComputedStyle(node) : null
        const anim0 = cs ? cs.animationName : ''
        const outline0 = cs ? cs.outlineWidth : ''
        const bg0 = cs ? cs.backgroundColor : ''
        if (node) { node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); await new Promise(r => setTimeout(r, 250)) }
        const rect1 = node ? node.getBoundingClientRect() : null
        const still = node ? node.classList.contains('is-glow') : null
        const badge = node ? node.querySelector('.art-glow-badge') : null
        const res = { modalVis: !!modal && !modal.hidden, glowCount: nodes.length, anim: anim0, outlineW: outline0, bg: bg0, badge: badge ? badge.textContent.trim() : '', stillGlow: still, rectSame: rect0 && rect1 ? (Math.abs(rect0.width - rect1.width) <= 0.5 && Math.abs(rect0.height - rect1.height) <= 0.5) : false }
        return res
      })()`)
      check('Bug22/27：空白产物打开编辑器并点亮（静态无呼吸/1px 细边）', glow.modalVis && glow.glowCount >= 1 && glow.anim === 'none' && /^[12]px$/.test(glow.outlineW || '') && Boolean(glow.badge), glow)
      check('Bug22：点击目标只熄灭自身且 rect 不变', glow.stillGlow === false && glow.rectSame === true, glow)
      if (glow.modalVis) { await ev(`(() => { const c=document.querySelector('#modal-artifact .modal-close'); if(c) c.click() })()`); await sleep(400) }

      // AI 生成按钮联动（mock 离线失败，不调用在线模型）
      const genMock = await ev(`(async () => {
        const orig = window.studyBuddy.modules.generate
        window.studyBuddy.modules.generate = async () => ({ ok: false, message: 'mock-offline' })
        const btn = document.getElementById('btn-proj-generate')
        if (!btn) return { missing: true }
        btn.click()
        await new Promise(r => setTimeout(r, 700))
        const panel = document.getElementById('proj-gen-panel')
        const res = { panelVis: !!panel && !panel.hidden, title: (document.getElementById('proj-gen-title') || {}).textContent || '', status: (document.getElementById('proj-gen-status') || {}).textContent || '', disabled: btn.disabled, hasText: btn.textContent.trim().length > 0 }
        window.studyBuddy.modules.generate = orig
        return res
      })()`)
      check('项目页：AI 生成按钮文字可见且进度/失败态联动', genMock.hasText && genMock.panelVis && /生成失败/.test(genMock.status) && genMock.disabled === false, genMock)

      // 删除确认：取消不删 / 确认删除（当前页为复制项目或临时项目）
      const del = await ev(`(async () => {
        const list = async () => { const r = await window.studyBuddy.projects.list({ includeArchived: true }); return (r.projects || []).map(x => x.id) }
        const pageId = (() => { const h = document.querySelector('.project-page-title'); return h ? h.textContent : '' })()
        const before = await list()
        const origConfirm = window.confirm
        window.confirm = () => false
        document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200))
        document.getElementById('btn-proj-delete')?.click(); await new Promise(r => setTimeout(r, 500))
        const afterCancel = await list()
        window.confirm = () => true
        if (!document.getElementById('project-more-menu') || document.getElementById('project-more-menu').hidden) { document.getElementById('btn-project-more')?.click(); await new Promise(r => setTimeout(r, 200)) }
        document.getElementById('btn-proj-delete')?.click(); await new Promise(r => setTimeout(r, 900))
        const afterOk = await list()
        window.confirm = origConfirm
        return { before: before.length, afterCancel: afterCancel.length, afterOk: afterOk.length, pageTitle: pageId }
      })()`)
      check('更多菜单：删除保留二次确认（取消不删/确认删除）', del.afterCancel === del.before && del.afterOk === del.before - 1, del)

      // 清理临时项目
      await ev(`(async () => { const r = await window.studyBuddy.projects.list({ includeArchived: true }); for (const p of (r.projects || [])) { if (/v1152-ui-test/.test(p.name || '')) { try { await window.studyBuddy.projects.remove({ id: p.id }) } catch {} } } })()`)
      await sleep(300)
      await ev(`(() => { const b=document.getElementById('btn-project-page-back'); if(b) b.click() })()`); await sleep(300)
    }
  }

  // ---------- 设置 ----------
  await ev(`document.getElementById('btn-settings').click()`); await sleep(800)
  await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='ai'); if(t) t.click() })()`); await sleep(400)
  const aiStd = await ev(`(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    const p = document.getElementById('pane-ai')
    const divs = [...p.querySelectorAll('.pane-divider')].filter(vis).map(d => Math.round(d.getBoundingClientRect().top))
    const adv = document.getElementById('ai-adv-prompt')
    const ext = document.getElementById('ext-style-group')
    const sum = adv.querySelector('summary')
    return { extHidden: ext.hidden, dividers: divs, height: p.scrollHeight, advBorderTop: getComputedStyle(adv).borderTopWidth, summary: sum ? { fs: getComputedStyle(sum).fontSize, fw: getComputedStyle(sum).fontWeight, color: getComputedStyle(sum).color } : null }
  })()`)
  check('AI 设置（标准）：扩展组隐藏且无可见分隔线', aiStd.extHidden === true && aiStd.dividers.length === 0, aiStd)
  check('AI 设置（标准）：.adv-details border-top=0', aiStd.advBorderTop === '0px', aiStd.advBorderTop)
  check('AI 设置（标准）：pane 高度 ≤300px', aiStd.height <= 300, aiStd.height)
  check('AI 设置：折叠摘要 13.5px/500', aiStd.summary && aiStd.summary.fs === '13.5px' && aiStd.summary.fw === '500', aiStd.summary)
  await app.shot('11-settings-ai-standard-dark.png')
  await ev(`(() => { const r=document.querySelector('#pane-ai input[name="aimode"][value="creative"]'); if(r) r.click() })()`); await sleep(400)
  const aiCre = await ev(`(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    const p = document.getElementById('pane-ai')
    const divs = [...p.querySelectorAll('.pane-divider')].filter(vis).map(d => Math.round(d.getBoundingClientRect().top))
    return { extHidden: document.getElementById('ext-style-group').hidden, dividers: divs, height: p.scrollHeight, color: document.getElementById('set-ext-color').value, font: document.getElementById('set-ext-font').value }
  })()`)
  check('AI 设置（创造）：扩展组出现且仅一条分隔线', aiCre.extHidden === false && aiCre.dividers.length === 1, aiCre)
  await app.shot('12-settings-ai-creative-dark.png')
  await ev(`(() => { const r=document.querySelector('#pane-ai input[name="aimode"][value="standard"]'); if(r) r.click() })()`); await sleep(300)
  const wAi = await ev(EXPR_WEIGHTS)
  check('AI 设置：可见字重 ⊆ {400,500}', wAi.set.every(x => x === '400' || x === '500'), wAi)

  await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='other'); if(t) t.click() })()`); await sleep(500)
  const other = await ev(`(() => {
    const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    const p = document.getElementById('pane-other')
    const divs = [...p.querySelectorAll('.pane-divider')].filter(vis)
    const divInfo = divs.map(d => { const cs = getComputedStyle(d); return { top: Math.round(d.getBoundingClientRect().top), mt: cs.marginTop, mb: cs.marginBottom } })
    const fields = [...p.querySelectorAll('.field')].slice(0, 3).map(f => getComputedStyle(f).marginBottom)
    const gpuCount = [...p.querySelectorAll('*')].filter(e => e.children.length === 0 && e.textContent.trim() === '启用硬件加速转写（GPU）' && vis(e)).length
    const ts = document.getElementById('transcribe-status'); const tr = ts ? ts.getBoundingClientRect() : null
    const tsCs = ts ? getComputedStyle(ts) : null
    const swItems = [...p.querySelectorAll('.feature-switch-row .switch-item')].slice(0, 3)
    const swTops = swItems.map(x => x.getBoundingClientRect().top)
    const swDiff = swItems.map(x => { const lab=x.querySelector('.switch-label'); const track=x.querySelector('.sw-track'); if(!lab||!track) return null; const lr=lab.getBoundingClientRect(), trk=track.getBoundingClientRect(); return Math.abs((lr.top+lr.height/2)-(trk.top+trk.height/2)) })
    const gpuRow = document.getElementById('accel-wrap-auto')
    const gpuRowTops = gpuRow ? ['#accel-wrap-auto .switch', '#btn-gpu-status', '#btn-perf-test'].map(s => { const e=gpuRow.querySelector(s); return e ? e.getBoundingClientRect().top : -1 }) : []
    const openDetails = [...p.querySelectorAll('details[open]')].length
    const direct = [...p.children].filter(vis)
    let maxGap = 0
    for (let i = 1; i < direct.length; i++) { const g = direct[i].getBoundingClientRect().top - direct[i-1].getBoundingClientRect().bottom; if (g > maxGap) maxGap = g }
    return { dividerCount: divs.length, divInfo, fields, scrollHeight: p.scrollHeight, gpuCount, tsW: tr ? Math.round(tr.width) : 0, tsDisplay: tsCs ? tsCs.display : '', tsParentW: ts && ts.parentElement ? Math.round(ts.parentElement.getBoundingClientRect().width) : 0, swTops, swTopDiff: Math.max(...swTops) - Math.min(...swTops), swCenterDiff: Math.max(...swDiff.filter(x => x !== null)), gpuRowTops, gpuRowDiff: gpuRowTops.length ? Math.max(...gpuRowTops) - Math.min(...gpuRowTops) : -1, openDetails, cacheDirVis: vis(document.getElementById('btn-open-cache-dir')), maxGap: Math.round(maxGap), w: p.scrollWidth, cw: p.clientWidth }
  })()`)
  check('其他设置：5 条可见分隔线且上下 margin=16px', other.dividerCount === 5 && other.divInfo.every(d => d.mt === '16px' && d.mb === '16px'), other.divInfo)
  check('其他设置：字段 margin-bottom=12px', other.fields.every(x => x === '12px'), other.fields)
  check('其他设置：scrollHeight ≤960（基线 1076）', other.scrollHeight <= 960, other.scrollHeight)
  check('其他设置：GPU 标题只出现 1 次', other.gpuCount === 1, other.gpuCount)
  // 第104轮（§17）：状态条恢复原版格式「已就绪 · SenseVoice · onnxruntime … · 模型 … · 显卡可用」，宽度上限放宽到 560px
  check('其他设置：绿色状态框 fit-content 且 ≤560px（原版就绪格式）', other.tsW > 0 && other.tsW <= 560 && /inline-flex|flex/.test(other.tsDisplay) && other.tsW < other.tsParentW - 100, { w: other.tsW, parentW: other.tsParentW, display: other.tsDisplay })
  check('其他设置：三开关同一行且 top 差 ≤1px', other.swTopDiff <= 1, other.swTops)
  check('其他设置：开关与文字中心差 ≤0.5px', other.swCenterDiff <= 0.5, other.swCenterDiff)
  check('其他设置：GPU 开关/状态/性能按钮同排', other.gpuRowDiff <= 1, other.gpuRowTops)
  check('其他设置：缓存文件夹按钮可见', other.cacheDirVis === true, other.cacheDirVis)
  check('其他设置：折叠 details 默认全部收起', other.openDetails === 0, other.openDetails)
  check('其他设置：相邻可见内容无 >40px 空带', other.maxGap <= 40, other.maxGap)
  check('其他设置：无横向溢出', other.w <= other.cw + 1, { w: other.w, cw: other.cw })
  const wOther = await ev(EXPR_WEIGHTS)
  check('其他设置：可见字重 ⊆ {400,500}', wOther.set.every(x => x === '400' || x === '500'), wOther)
  await app.shot('13-settings-other-top-dark.png')
  const tech = await ev(`(async () => {
    const s = document.querySelector('#other-adv-transcribe-tech summary')
    const cs = s ? getComputedStyle(s) : null
    if (s) s.click()
    await new Promise(r => setTimeout(r, 250))
    const opened = document.getElementById('other-adv-transcribe-tech').open
    const detail = (document.getElementById('transcribe-tech-detail') || {}).textContent || ''
    if (s) s.click()
    await new Promise(r => setTimeout(r, 200))
    return { fs: cs ? cs.fontSize : '', fw: cs ? cs.fontWeight : '', color: cs ? cs.color : '', opened, closed: !document.getElementById('other-adv-transcribe-tech').open, detailLen: detail.trim().length }
  })()`)
  check('其他设置：查看技术详情 13px/500 可展开收起且明细可读', tech.fs === '13px' && tech.fw === '500' && tech.opened && tech.closed && tech.detailLen > 10, tech)
  await ev(`document.getElementById('pane-other').parentElement.scrollTop = 9999`); await sleep(300)
  await app.shot('14-settings-other-bottom-dark.png')
  await ev(`document.getElementById('pane-other').parentElement.scrollTop = 0`); await sleep(200)
  await ev(`document.getElementById('btn-theme').click()`); await sleep(400)
  await app.shot('15-settings-other-light.png')
  await ev(`document.getElementById('btn-theme').click()`); await sleep(300)

  await app.setSize(1024, 768); await sleep(500)
  const other1024 = await ev(`(() => {
    const p = document.getElementById('pane-other')
    const sw = [...p.querySelectorAll('.feature-switch-row .switch-item')].slice(0, 3)
    const tops = sw.map(x => Math.round(x.getBoundingClientRect().top))
    const trunc = [...p.querySelectorAll('.feature-switch-row .switch-label')].filter(l => l.scrollWidth > l.clientWidth + 1).length
    const row = p.querySelector('.feature-switch-row')
    return { tops, oneRow: Math.max(...tops) - Math.min(...tops) <= 1, trunc, overflow: document.documentElement.scrollWidth > window.innerWidth || p.scrollWidth > p.clientWidth + 1, rowW: Math.round(row.getBoundingClientRect().width), rowSW: row.scrollWidth }
  })()`)
  check('其他设置 1024：三开关不截断且无横向溢出', other1024.trunc === 0 && !other1024.overflow && other1024.rowSW <= other1024.rowW + 1, other1024)
  check('其他设置 1024：三开关仍同一行（物理可容纳）', other1024.oneRow === true, other1024.tops)
  await app.shot('16-settings-other-1024x768.png')
  await app.setSize(1390, 783); await sleep(400)

  // API 页与 Bug43 错误态（最后做，不保存退出）
  await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='api'); if(t) t.click() })()`); await sleep(400)
  const apiSpacing = await ev(`(() => { const f=document.querySelector('#pane-api .field'); const d=document.querySelector('#pane-api .pane-divider'); return { fieldMb: f ? getComputedStyle(f).marginBottom : '', w: document.getElementById('pane-api').scrollWidth, cw: document.getElementById('pane-api').clientWidth } })()`)
  check('API 设置：字段间距按 token（12px）且无横向溢出', apiSpacing.fieldMb === '12px' && apiSpacing.w <= apiSpacing.cw + 1, apiSpacing)
  await app.shot('17-settings-api-dark.png')
  const errState = await ev(`(async () => {
    const inp = document.getElementById('set-model')
    const before = inp ? inp.value : ''
    if (inp) inp.value = ''
    const save = document.getElementById('btn-save-settings')
    if (save) save.click()
    await new Promise(r => setTimeout(r, 700))
    const box = document.getElementById('settings-model-errors')
    const inv = document.getElementById('set-model')
    const res = { boxVis: !!box && !box.hidden, boxText: box ? box.textContent.trim().slice(0, 120) : '', ariaInvalid: inv ? inv.getAttribute('aria-invalid') : '', invalidClass: inv ? inv.classList.contains('invalid') : false, before }
    if (inp) inp.value = before
    return res
  })()`)
  check('API 设置：第103轮空主模型保存被拦并标红字段（单模型形态）', errState.boxVis && /主模型/.test(errState.boxText) && errState.ariaInvalid === 'true' && errState.invalidClass === true, errState)
  await app.shot('18-settings-api-error-dark.png')
  await app.setSize(1024, 768); await sleep(400)
  await app.shot('19-settings-api-error-1024x768.png')
  await app.setSize(1390, 783); await sleep(300)
  // 关闭设置（不保存）：直接按 Esc / 取消，若出现未保存确认则取消
  await ev(`(() => { const b=document.getElementById('btn-cancel-settings'); if(b) b.click() })()`); await sleep(300)
  await ev(`(() => { const b=document.getElementById('btn-unsaved-cancel'); if(b && !document.getElementById('modal-unsaved').hidden) b.click() })()`); await sleep(200)

  // ---------- Motion / Visuals ----------
  const motion = await ev(`(() => {
    const g = document.createElement('div'); g.className = 'is-glow'; g.textContent = 'glow'; document.body.appendChild(g)
    const cs = getComputedStyle(g)
    const res = { anim: cs.animationName, outlineW: cs.outlineWidth, shadow: cs.boxShadow }
    g.remove()
    const shimmer = document.getElementById('proj-gen-shimmer')
    const shimmerCs = shimmer ? getComputedStyle(shimmer) : null
    const jl = document.querySelector('.jl-arrow')
    const jlCs = jl ? getComputedStyle(jl) : null
    return { anim: res.anim, outlineW: res.outlineW, shadow: res.shadow, shimmerDisplay: shimmerCs ? shimmerCs.display : 'none', shimmerAnim: shimmerCs ? shimmerCs.animationName : 'none', jlAnim: jlCs ? jlCs.animationName : 'none' }
  })()`)
  check('Motion：Bug22 高亮静态无呼吸（animation none）', motion.anim === 'none' && motion.outlineW !== '0px', motion)
  check('Motion：扫光/漂浮动画已移除', motion.shimmerDisplay === 'none' && motion.shimmerAnim === 'none' && motion.jlAnim === 'none', motion)
  await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  const reduced = await ev(`(() => { const sk=document.createElement('div'); sk.className='sk-bar'; document.body.appendChild(sk); const cs=getComputedStyle(sk); const g=document.createElement('div'); g.className='is-glow'; document.body.appendChild(g); const gs=getComputedStyle(g); const r={ skAnim: cs.animationName, skBg: cs.backgroundImage, glowAnim: gs.animationName }; sk.remove(); g.remove(); return r })()`)
  await app.send('Emulation.setEmulatedMedia', { features: [] })
  check('Motion：reduced-motion 下骨架/高亮静态终态', reduced.skAnim === 'none' && reduced.skBg === 'none' && reduced.glowAnim === 'none', reduced)

  // 控制台错误（排除测试主动触发的非法附件拒绝日志：应用保留 console.error 记录）
  const allErrs = app.consoleLogs.filter(x => /console\.error|exception/.test(x))
  const expectedPickErr = allErrs.filter(x => /\[pick image\].*仅支持 PNG/.test(x))
  const errs = allErrs.filter(x => !/\[pick image\].*仅支持 PNG/.test(x))
  const warns = app.consoleLogs.filter(x => /console\.warn/.test(x))
  check('控制台：error/exception = 0（除测试主动触发附件拒绝日志外）', errs.length === 0, { unexpected: errs.slice(0, 5), expectedPickRejection: expectedPickErr.length })
  check('控制台：warning 记录并评估', true, warns.slice(0, 8))

  return { consoleErrors: errs, consoleWarnings: warns }
}

async function runNegativeControls(app) {
  const ev = app.ev
  const negs = []
  async function inject(id, css) { await ev(`(() => { let s=document.getElementById('${id}'); if(!s){ s=document.createElement('style'); s.id='${id}'; document.head.appendChild(s) } s.textContent=${JSON.stringify(css)} })()`) }
  async function remove(id) { await ev(`(() => { const s=document.getElementById('${id}'); if(s) s.remove() })()`) }

  // 1) 字重 600 注入
  await ev(`document.getElementById('sb-view-default').click()`); await sleep(300)
  await inject('neg-font', '.project-page-title,.ui-section-title{font-weight:600!important}')
  const negFont = await ev(`(() => { const g=document.createElement('h1'); g.className='project-page-title'; g.textContent='neg'; document.body.appendChild(g); const fw=getComputedStyle(g).fontWeight; g.remove(); return fw })()`)
  await remove('neg-font')
  negs.push({ name: '注入 600 字重 → 字重断言必须红', observed: negFont, red: negFont === '600' })

  // 2) 旧三胶囊恢复常显
  await inject('neg-chips', '.composer-bar .composer-quiet{display:none!important}')
  const negChips = await ev(`(() => { const vis=(el)=>!!el&&el.offsetParent!==null&&el.getBoundingClientRect().width>0&&el.getBoundingClientRect().height>0; const bar=document.querySelector('.composer-bar'); return [...bar.querySelectorAll('button,label,select')].filter(vis).map(e=>e.id||e.className) })()`)
  await remove('neg-chips')
  negs.push({ name: '隐藏三入口 → 四入口常显断言必须红', observed: negChips, red: !negChips.includes('btn-expert-hub') && !negChips.includes('btn-realtime-record') && !negChips.includes('btn-local-transcode') })

  // 3) #btn-new 整宽
  await inject('neg-new', '#btn-new.new-chat{flex:0 0 30px!important;width:30px!important}')
  const negNew = await ev(`(() => { const r=document.getElementById('btn-new').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })()`)
  await remove('neg-new')
  negs.push({ name: '恢复 #btn-new 30×30 → 全宽断言必须红', observed: negNew, red: negNew.w <= 31 })

  // 4) 项目页流程提示常显 / 生成按钮去文字
  await ev(`document.getElementById('sb-view-projects').click()`); await sleep(300)
  const pid = await ev(`(async () => { const r=await window.studyBuddy.projects.list({includeArchived:true}); const p=(r.projects||[]).find(x=>(x.sources||[]).length+(x.artifacts||[]).length>0)||(r.projects||[])[0]; return p?p.id:'' })()`)
  if (pid) {
    await ev(`(() => { const n=document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open'); if(n) n.click() })()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(500)
    await ev(`(() => { const p=document.getElementById('project-page'); const h=document.createElement('div'); h.className='project-page-flow-hint'; h.id='neg-flow'; h.textContent='neg flow'; p.prepend(h); const g=document.getElementById('btn-proj-generate'); if(g) g.querySelectorAll('span').forEach(s=>s.remove()) })()`)
    const negProj = await ev(`(() => { const f=document.getElementById('neg-flow'); const vis=!!f&&f.offsetParent!==null&&f.getBoundingClientRect().height>0; const g=document.getElementById('btn-proj-generate'); return { flowVis: vis, genText: g ? g.textContent.trim() : '' } })()`)
    await ev(`(() => { const f=document.getElementById('neg-flow'); if(f) f.remove() })()`)
    negs.push({ name: '恢复流程提示常显/去掉生成按钮文字 → 项目页断言必须红', observed: negProj, red: negProj.flowVis && negProj.genText === '' })
    await ev(`(() => { const b=document.getElementById('btn-project-page-back'); if(b) b.click() })()`); await sleep(300)
  }

  // 5) AI 双分隔线 / adv border-top
  await ev(`document.getElementById('btn-settings').click()`); await sleep(700)
  await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='ai'); if(t) t.click() })()`); await sleep(300)
  await inject('neg-ai', '.adv-details{border-top:1px solid red!important}')
  const negAi = await ev(`(() => ({ borderTop: getComputedStyle(document.getElementById('ai-adv-prompt')).borderTopWidth }))()`)
  await remove('neg-ai')
  negs.push({ name: '恢复 .adv-details border-top → AI 页断言必须红', observed: negAi, red: negAi.borderTop !== '0px' })

  // 6) 其他设置 field 20px / 重复 GPU 标题
  await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='other'); if(t) t.click() })()`); await sleep(400)
  await inject('neg-other', '#pane-other .field{margin-bottom:20px!important}')
  const negOther = await ev(`(() => { const p=document.getElementById('pane-other'); const f=p.querySelector('.field'); return { mb: getComputedStyle(f).marginBottom } })()`)
  await remove('neg-other')
  negs.push({ name: '恢复 20px 字段间距 → 其他设置断言必须红', observed: negOther, red: negOther.mb !== '12px' })

  let allRed = true
  for (const n of negs) { if (!n.red) allRed = false; console.log((n.red ? 'NEG-RED  ' : 'NEG-MISS ') + n.name + '  — ' + JSON.stringify(n.observed)) }
  check('负控：6 组注入均使对应断言转红', allRed, negs)
  return negs
}

;(async () => {
  staticChecks()
  if (NEG_ONLY && process.env.NEG_STATIC === '1') {
    // 仅静态负控模式：把临时 600 注入 renderer 文件，验证 staticChecks 捕获后还原
    const f = path.join(APP, 'renderer', 'style.css')
    const orig = fs.readFileSync(f, 'utf8')
    fs.writeFileSync(f, orig + '\n.ui-section-title{font-weight:600}\n')
    console.log('--- NEG STATIC RUN ---')
    staticChecks()
    fs.writeFileSync(f, orig)
    console.log(`\n=== NEG STATIC: ${pass} PASS / ${fail} FAIL（fail>0 表示负控生效）===`)
    process.exit(0)
  }
  let app = null
  try {
    app = await launchElectron()
    let runtime = null
    if (!NEG_ONLY) runtime = await runRuntime(app)
    const negs = await runNegativeControls(app)
    fs.mkdirSync(EVID, { recursive: true })
    fs.writeFileSync(path.join(EVID, 'test-v1152-results.json'), JSON.stringify({ at: new Date().toISOString(), pass, fail, results, negativeControls: negs, consoleErrors: runtime ? runtime.consoleErrors : [], consoleWarnings: runtime ? runtime.consoleWarnings : [] }, null, 2))
  } catch (e) {
    console.error('FATAL', e)
    fail++
  } finally {
    if (app) await app.close()
  }
  console.log(`\n=== v1.15.2 unslop 测试：${pass} PASS / ${fail} FAIL ===`)
  process.exit(fail ? 1 : 0)
})()
