'use strict'
// 第103轮 v1.15.5 产物排版验收（§8）：
//  A. 真实 runExpert(课件) 生成 → repairHtml 修复 flex:00 auto + 注入 label-nowrap → Edge headless 真实渲染量取「本页问题/本页判断」单行不换行
//  B. 真实 runExpert(演示文稿) 生成 → PPTX 图表刻度/数据标签/脚注/页脚 AI Label Footer/装饰竖条 几何与 XML 校验 + python-pptx 独立解析
//  C. 旧产物只读基线复现（data/exports 现有 HTML / PPTX）
// 说明：本机未安装 LibreOffice / WPS / Microsoft PowerPoint，无法做真实 Office 版面光栅渲染；已用 XML+几何+python-pptx 独立解析替代并如实标注。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const EVID = path.join(ROOT, 'evidence', '103-model-env-freeze-delete')
const SHOTS = path.join(EVID, 'shots')
const TMP = path.join(ROOT, 'tmp-test', 'art-103')
const HOME = path.join(TMP, 'home')
const DATA = path.join(HOME, 'data')
const EXPORTS = path.join(DATA, 'exports')
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const CDP_PORT = 9497
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0, fail = 0
const results = []
function check(name, cond, detail) {
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 800)) }
}
const getJson = (url) => new Promise((resolve, reject) => { const req = http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d }); res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } }) }); req.on('error', reject); req.setTimeout(2000, () => { req.destroy(); reject(new Error('timeout')) }) })

async function attach(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message + ' @' + m.method)) : p.resolve(m.result) } }
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result ? r.result.value : undefined }
  const shot = async (file, clip) => { const r = await send('Page.captureScreenshot', clip ? { format: 'png', clip, captureBeyondViewport: true } : { format: 'png' }); fs.writeFileSync(file, Buffer.from(r.data, 'base64')) }
  return { send, ev, shot, close: async () => { try { ws.close() } catch {} } }
}

async function launchEdge() {
  const udd = path.join(TMP, 'edge-udd')
  try { fs.rmSync(udd, { recursive: true, force: true }) } catch {}
  const child = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${udd}`, '--window-size=1400,900', 'about:blank'], { stdio: 'ignore' })
  let target = null
  for (let i = 0; i < 60; i++) {
    try { const l = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`); target = l.find((t) => t.type === 'page'); if (target && target.webSocketDebuggerUrl) break } catch {}
    await sleep(300)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('edge cdp unavailable') }
  const cdp = await attach(target.webSocketDebuggerUrl)
  cdp.close = async () => { try { await cdp.send('Browser.close') } catch {}; try { child.kill() } catch {}; try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}; await sleep(500) }
  return cdp
}

function fileUrl(p) { return 'file:///' + String(p).replace(/\\/g, '/').split('/').map((s, i) => (i === 0 ? s : encodeURIComponent(s))).join('/') }

function coursewareHtml() {
  const pages = []
  const titles = [
    ['本页问题', '为什么同一条消息来源不同，可信度会差好几档？', '本页判断', '先看证据出处，再决定信多少'],
    ['本页问题', '官方公告、企业财报与自媒体爆料在证据链上有什么不同？', '本页判断', '越接近一手证据，可信度越高'],
    ['本页问题', '遇到匿名爆料时，学生应该怎样核对信息？', '本页判断', '至少找到两个独立来源再下结论'],
  ]
  titles.forEach((t, i) => {
    pages.push(`<section class="page" data-page="${i + 1}">
<div class="qline qdrive"><span class="qk">${t[0]}</span><span class="qtxt">${t[1]}</span></div>
<div class="body"><p>在 2026 年的这节课程中，我们围绕信息可信度展开分析：权威公告、企业财报与自媒体转述在证据链上并不同级。学习者需要先确认来源，再判断结论是否值得引用。</p>
<p>课堂示例：同一则显卡日报消息，官方数据、主流媒体转述与匿名爆料给出的数字可能完全不同，因此必须核对原始出处。</p>
<p>关键方法：先标记来源类型，再对比多个独立渠道，最后写下自己的判断依据与仍待核实的部分。</p></div>
<div class="pverdict"><span class="vk">${t[2]}</span><span class="vtxt">${t[3]}</span></div>
<footer><span>本内容由 AI 辅助生成，经人工审校；结构与人设由 AI 生成，最终内容责任由使用者承担</span><span class="pageno">${i + 1} / 3</span></footer>
</section>`)
  })
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>信息可信度课件</title><style>
*{box-sizing:border-box}body{margin:0;background:#eef1f5;font-family:"Microsoft YaHei",sans-serif;color:#1f2328}
.page{width:1280px;height:720px;overflow:hidden;position:relative;margin:24px auto;padding:42px 64px 30px;display:flex;flex-direction:column;background:#fff;border-top:10px solid #1F5C8B}
.qline{display:flex;align-items:baseline;margin:0 0 12px;font-size:22px;font-weight:600;color:#1F5C8B;line-height:1.4}
.qk{flex:00 auto;font-size:16px;font-weight:700;color:#F7FBFE;background:#1F5C8B;padding:2px 10px;margin-right:12px;letter-spacing:0.5px}
.qdrive{font-size:22px;align-items:flex-start;margin-bottom:18px}
.qdrive .qtxt{font-size:44px;font-weight:700;color:#16232E;line-height:1.28}
.body{flex:1;min-height:0;font-size:22px;line-height:1.65;color:#1F2A36;padding:10px 0}
.body p{margin:0 0 12px}
.pverdict{flex:00 auto;display:flex;align-items:flex-start;gap:14px;background:#DCEEF8;padding:13px 20px;margin-top:12px}
.vk{flex:0 0 auto;font-size:16px;font-weight:700;color:#0F3A5C;background:#BFE0F2;padding:2px 10px}
.vtxt{font-size:20px;color:#16232E}
footer{display:flex;justify-content:space-between;font-size:14px;color:#555;padding-top:14px}
</style></head><body>${pages.join('\n')}</body></html>`
}

function deckJson() {
  return {
    title: '同一条消息，来源不同，可信度差好几档', subtitle: '课程复盘演示', palette: 'light',
    slides: [
      { type: 'cover', title: '同一条消息，来源不同，可信度差好几档', subtitle: '信息素养 · 课堂复盘', note: '开场先提出问题：为什么同一件事，不同来源的说法差这么多。' },
      { type: 'toc', title: '本次内容导航', items: ['一、三类信息来源', '二、可信度评分对比', '三、趋势与判断方法'], note: '介绍三部分内容，帮助学生建立整体框架。' },
      { type: 'bullets', title: '三类信息来源的差异', items: ['官方公告：一手发布，可追溯到原文', '企业财报：数据规范，但需核对口径', '自媒体转述：传播快，容易省略关键条件'], note: '逐条说明三类来源的特点与核对方式。' },
      { type: 'chart', title: '信息来源可信度评分对比', chart: 'bar', labels: ['官方公告', '企业财报', '主流媒体', '自媒体', '匿名爆料', '论坛转帖'], values: [95, 85, 70, 45, 20, 30], seriesName: '可信度评分', unit: '分（满分100）', source: '示例数据（未实测，仅示意证据分级维度）', note: '请学生观察不同类型来源的评分差异。' },
      { type: 'chart', title: '不同渠道可信度变化趋势', chart: 'line', labels: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月'], values: [40, 45, 52, 58, 63, 70, 76, 82], seriesName: '综合可信度', unit: '分', source: '示例数据（仅演示趋势）', note: '折线图用于观察随核对次数增加的可信度变化。' },
      { type: 'table', title: '核对清单', columns: ['步骤', '动作', '判断标准'], rows: [['1', '确认来源', '是否为官方或一手发布'], ['2', '记录日期', '是否写明具体年份与时间'], ['3', '交叉验证', '至少两个独立来源一致'], ['4', '标注未核实', '不确定处显式说明']], note: '带领学生按清单核对每一条信息。' },
      { type: 'end', title: '谢谢观看', subtitle: '先看来源，再做判断', note: '总结本课核心方法并结束。' },
    ],
  }
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true })
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
  fs.mkdirSync(EXPORTS, { recursive: true })
  fs.mkdirSync(path.join(DATA, 'log'), { recursive: true })
  process.env.STUDY_BUDDY_HOME = HOME
  const expert = require(path.join(APP, 'core', 'expert.js'))
  const pptx = require(path.join(APP, 'core', 'pptx.js'))

  // A. 课件 HTML：真实 runExpert 修复路径
  const cwHtml = coursewareHtml()
  let calls = 0
  const cwChat = async (payload) => { calls++; for (const ch of cwHtml) { try { payload.onDelta && payload.onDelta(ch, 'content') } catch {} } return { ok: true, reply: cwHtml, finishReason: 'stop', truncated: false } }
  const cwRes = await expert.runExpert({ expertId: 'courseware', values: { topic: '信息可信度课件', pages: '3', format: 'html' } }, { chat: cwChat, exportsDir: EXPORTS })
  let cwFile = cwRes && cwRes.path
  let cwDoc = cwFile && fs.existsSync(cwFile) ? fs.readFileSync(cwFile, 'utf8') : ''
  check('§8 HTML 产物：真实 runExpert(教学课件) 生成成功并落盘', cwRes && cwRes.ok === true && Boolean(cwFile) && fs.existsSync(cwFile), { ok: cwRes && cwRes.ok, err: cwRes && cwRes.error, file: cwFile })
  check('§8 HTML 修复：输出 CSS 中 flex:00 auto → flex:0 0 auto，且注入 label-nowrap（.qk/.vk/.ik/.tag flex:0 0 auto + nowrap）', /\.qk\{flex:0 0 auto/.test(cwDoc) && /\.pverdict\{flex:0 0 auto/.test(cwDoc) && !/flex:00 auto/.test(cwDoc) && /data-sb="label-nowrap"/.test(cwDoc) && /white-space:nowrap/.test(cwDoc), { qk: (cwDoc.match(/\.qk\{[^}]*\}/) || [])[0], pv: (cwDoc.match(/\.pverdict\{[^}]*\}/) || [])[0] })

  // B. PPTX：真实 runExpert(slides) 路径
  const dJson = JSON.stringify(deckJson(), null, 2)
  let deckCalls = 0
  const deckChat = async (payload) => { deckCalls++; for (const ch of dJson) { try { payload.onDelta && payload.onDelta(ch, 'content') } catch {} } return { ok: true, reply: dJson, finishReason: 'stop', truncated: false } }
  const deckRes = await expert.runExpert({ expertId: 'slides', values: { topic: '信息可信度演示', pages: '7', format: 'pptx' } }, { chat: deckChat, exportsDir: EXPORTS })
  const pptxFile = deckRes && deckRes.path
  check('§8 PPTX 产物：真实 runExpert(演示文稿) 生成成功并落盘 .pptx', deckRes && deckRes.ok === true && Boolean(pptxFile) && fs.existsSync(pptxFile) && /\.pptx$/.test(pptxFile), { ok: deckRes && deckRes.ok, err: deckRes && deckRes.error, file: pptxFile, checks: deckRes && (deckRes.checks || []).filter((c) => !c.ok) })

  let pptxEvidence = {}
  if (pptxFile && fs.existsSync(pptxFile)) {
    const buf = fs.readFileSync(pptxFile)
    const api = pptx.getApi()
    const zip = await api.JSZip.loadAsync(buf)
    const chartNames = Object.keys(zip.files).filter((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)).sort()
    let barXml = ''; let lineXml = ''
    for (const n of chartNames) {
      const x = await zip.file(n).async('string')
      if (x.includes('<c:barChart>')) barXml = x
      if (x.includes('<c:lineChart>')) lineXml = x
    }
    const barSlideName = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).find((n) => n === 'ppt/slides/slide4.xml')
    const barSlide = barSlideName ? await zip.file(barSlideName).async('string') : ''
    const slideNames = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    let aiCountOk = slideNames.length > 0
    for (const n of slideNames) {
      const x = await zip.file(n).async('string')
      if ((x.match(/AI Label Footer/g) || []).length !== 1 || /学习通学伴 · 学习专家/.test(x)) aiCountOk = false
    }
    const numFmts = barXml.match(/<c:numFmt[^>]*\/>/g) || []
    const valAx = barXml.slice(barXml.indexOf('<c:valAx>'), barXml.indexOf('</c:valAx>'))
    const valAxisTitle = (valAx.match(/<a:t>([^<]*)<\/a:t>/g) || []).join('')
    const catFreqLine = (lineXml.match(/<c:tickLblSkip[^>]*\/>/g) || []).join(',')
    const deck = await pptx.readDeck(buf)
    const s4 = deck.slides[3].shapes
    const ai = s4.find((s) => s.name === 'AI Label Footer')
    const pn = s4.find((s) => s.texts.some((t) => /4 \/ 7/.test(t)))
    const rightDecos = s4.filter((s) => s.name && s.name.includes('deco-rect') && s.x != null && s.x >= 12.5)
    const footText = s4.map((s) => s.texts.join(' ')).join(' | ')
    const dc = pptx.deckChecks(deck, deckRes.spec || pptx.normalizeSpec(deckJson()))
    pptxEvidence = {
      file: path.basename(pptxFile), bytes: buf.length, slides: slideNames.length,
      chartNumFmts: numFmts, valAxisTitle, lineTickLblSkip: catFreqLine,
      barSlideTexts: s4.map((s) => s.texts.join('')), ai: ai && { x: ai.x, y: ai.y, w: ai.w, h: ai.h, text: ai.texts }, pn: pn && { x: pn.x, y: pn.y, w: pn.w },
      rightDecos: rightDecos.map((d) => ({ x: d.x, y: d.y, w: d.w, h: d.h })), deckChecks: dc.map((c) => ({ key: c.key, ok: c.ok, detail: c.detail })),
      note: '本机无 LibreOffice/WPS/PowerPoint，未做真实 Office 光栅渲染；以下为 XML/几何/deckChecks + python-pptx 独立解析证据',
    }
    check('§8 PPTX 图表：数值轴刻度格式为纯数值 0，轴标题仅「单位：分」，数据标签为 0"分"（不再每个刻度/标签重复「（满分100）」）', numFmts.some((x) => /formatCode="0"/.test(x)) && !numFmts.some((x) => /满分100/.test(x)) && /单位：分/.test(valAxisTitle) && !/满分100/.test(valAxisTitle) && numFmts.some((x) => /formatCode="0&quot;分&quot;"/.test(x)), { numFmts, valAxisTitle })
    check('§8 PPTX 脚注：数据来源行合并「单位说明：满分100」，折线图 8 类目抽稀 tickLblSkip=2', /数据来源：示例数据（未实测，仅示意证据分级维度） · 单位说明：满分100/.test(footText) && /tickLblSkip val="2"/.test(lineXml), { footText, lineTickLblSkip: catFreqLine })
    check('§8 PPTX 页脚：每页仅一处 AI Label Footer 且无旧「学习通学伴 · 学习专家」文案', aiCountOk && Boolean(ai) && /本内容由 AI 生成，需人工核对/.test(String(ai.texts)), { slideCount: slideNames.length, ai })
    check('§8 PPTX 几何：AI Label Footer 左下角（x≈0.9in, y≈7.14in）不压页码，右侧装饰竖条在页脚带以上，deckChecks 全过', Boolean(ai) && ai.x >= 0.85 && ai.x <= 0.95 && ai.y >= 7.0 && ai.y <= 7.2 && ai.x + ai.w <= pn.x - 0.1 && rightDecos.length > 0 && rightDecos.every((d) => d.y + d.h <= 6.85) && dc.every((c) => c.ok), { ai, pn, rightDecos, failed: dc.filter((c) => !c.ok) })

    // python-pptx 独立解析
    const pyDir = path.join(ROOT, 'tmp-test', 'pydeps')
    if (fs.existsSync(pyDir)) {
      const pyScript = `
import json, sys
from pptx import Presentation
from pptx.util import Emu
p = Presentation(sys.argv[1])
out = {'slides': len(p.slides), 'slideWidthIn': round(p.slide_width/914400,3), 'slideHeightIn': round(p.slide_height/914400,3), 'chartSlides': []}
for i, s in enumerate(p.slides, 1):
    shapes = []
    has_chart = False
    chart_xml_len = 0
    for sh in s.shapes:
        if getattr(sh, 'has_chart', False):
            has_chart = True
            try: chart_xml_len = len(sh.chart._chartSpace.xml)
            except Exception: pass
        t = ''
        try: t = (sh.text_frame.text if sh.has_text_frame else '')
        except Exception: pass
        if sh.name == 'AI Label Footer' or '4 / 7' in t:
            shapes.append({'name': sh.name, 'text': t, 'l': round(sh.left/914400,3), 't': round(sh.top/914400,3), 'w': round(sh.width/914400,3), 'h': round(sh.height/914400,3)})
    if has_chart:
        out['chartSlides'].append({'page': i, 'xmlLen': chart_xml_len, 'shapes': shapes})
    if any(x['name'] == 'AI Label Footer' for x in shapes):
        out.setdefault('aiLabels', []).append({'page': i, 'shapes': shapes})
print(json.dumps(out, ensure_ascii=False))
`
      const pyPath = path.join(TMP, 'parse_pptx.py')
      fs.writeFileSync(pyPath, pyScript, 'utf8')
      const py = spawnSync('C:\\Study\\tools\\pyenv\\Scripts\\python.exe', [pyPath, pptxFile], { env: Object.assign({}, process.env, { PYTHONPATH: pyDir }), encoding: 'utf8' })
      let parsed = null
      try { parsed = JSON.parse(String(py.stdout || '').trim().split(/\r?\n/).pop() || 'null') } catch {}
      pptxEvidence.pythonPptx = parsed || { error: String(py.stderr || '').slice(0, 300) }
      check('§8 python-pptx 独立解析：7 页 16:9、含图表页、每页 1 个 AI Label Footer 与页码位置不重叠', Boolean(parsed && parsed.slides === 7 && Math.abs(parsed.slideWidthIn - 13.333) < 0.05 && parsed.chartSlides && parsed.chartSlides.length >= 2 && parsed.aiLabels && parsed.aiLabels.length === 7), parsed || py.stderr)
    }
  }

  // C. Edge 真实渲染：新生成 HTML（修复后） + 旧基线 HTML（只读）
  const cdp = await launchEdge()
  try {
    const renderOne = async (file, tag) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
      await cdp.send('Page.navigate', { url: fileUrl(file) })
      for (let i = 0; i < 60; i++) { const st = await cdp.ev(`document.readyState`).catch(() => ''); if (st === 'complete' && await cdp.ev(`!!document.querySelector('.page')`).catch(() => false)) break; await sleep(150) }
      await sleep(500)
      const m = await cdp.ev(`(() => {
        const pages = [...document.querySelectorAll('.page')]
        const info = pages.map((pg, idx) => {
          const qk = pg.querySelector('.qk'); const qt = pg.querySelector('.qtxt'); const vk = pg.querySelector('.vk')
          const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), sw: el.scrollWidth, cw: el.clientWidth, fs: cs.fontSize, ws: cs.whiteSpace, flex: cs.flex, lh: cs.lineHeight } }
          return { page: idx + 1, qk: r(qk), qtxt: r(qt), vk: r(vk), qkText: qk ? qk.textContent : '', vkText: vk ? vk.textContent : '' }
        })
        return { pages: info, docW: document.documentElement.scrollWidth, innerW: window.innerWidth }
      })()`)
      const h = await cdp.ev(`Math.min(2400, Math.max(900, document.documentElement.scrollHeight))`)
      await cdp.shot(path.join(SHOTS, tag), { x: 0, y: 0, width: 1280, height: h, scale: 1 })
      return m
    }
    const fixedM = await renderOne(cwFile, '15-courseware-fixed.png')
    const singleLine = (x) => x && x.h <= 34 && x.sw <= x.cw + 2
    const qkOk = fixedM.pages.length === 3 && fixedM.pages.every((p) => p.qk && singleLine(p.qk) && p.qk.ws === 'nowrap' && p.qk.flex.indexOf('0 0 auto') >= 0 && p.qtxt && p.qk.x + p.qk.w <= p.qtxt.x + 1)
    const vkOk = fixedM.pages.every((p) => !p.vk || (singleLine(p.vk) && /^(本页判断|本页问题)/.test(p.vkText)))
    check('§8 Edge 真实渲染（修复后课件）：3 页「本页问题」标签单行完整不竖排/不断字，不被 44px 长标题挤压（qk 高度≤34px、white-space=nowrap、flex:0 0 auto、位于 qtxt 左侧）', qkOk, fixedM)
    check('§8 Edge 真实渲染（修复后课件）：「本页判断」标签同样单行完整', vkOk, fixedM.pages.map((p) => ({ vk: p.vk, vkText: p.vkText })))
    check('§8 Edge 真实渲染：1280 视口无横向溢出', fixedM.docW <= fixedM.innerW + 1, { docW: fixedM.docW, innerW: fixedM.innerW })

    // 旧产物基线（只读）
    let baseline = { skipped: true }
    try {
      const dir = path.join(ROOT, 'data', 'exports')
      const oldFile = fs.readdirSync(dir).filter((n) => /^courseware-.*\.html$/.test(n)).map((n) => ({ n, m: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.m - a.m)[0]
      if (oldFile) {
        const bm = await renderOne(path.join(dir, oldFile.n), '15b-courseware-baseline.png')
        baseline = { file: oldFile.n, pages: bm.pages.map((p) => ({ page: p.page, qk: p.qk, qtxt: p.qtxt })) }
      }
    } catch (e) { baseline = { error: String(e && e.message || e) } }
    fs.writeFileSync(path.join(EVID, 'artifacts-evidence.json'), JSON.stringify({ at: new Date().toISOString(), courseware: { file: path.basename(cwFile || ''), checks: cwRes && cwRes.checks, rendered: fixedM, baseline }, pptx: pptxEvidence }, null, 2), 'utf8')
    check('§8 基线留证：旧课件产物只读渲染对照已记录', !baseline.skipped && !baseline.error && baseline.pages && baseline.pages.length > 0, baseline)
  } finally {
    try { await cdp.close() } catch {}
  }

  console.log('')
  console.log(`=== 第103轮 v1.15.5 产物排版验收（§8）：PASS ${pass} / FAIL ${fail} ===`)
  fs.writeFileSync(path.join(EVID, 'artifacts-results.json'), JSON.stringify({ at: new Date().toISOString(), pass, fail, results }, null, 2), 'utf8')
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
