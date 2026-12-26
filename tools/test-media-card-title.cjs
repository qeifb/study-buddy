#!/usr/bin/env node
// v1.17.1：转码日志卡「视频名 + 任务来源」回归测试（图1 bug：最新日志没有视频名、看不出从哪入队）
// 用最小 DOM 夹具真实执行 renderer/app.js 里的 renderMediaSteps / mediaSourceLabel / extCaptureMapStep，不启动 Electron。
// 用法：node tools/test-media-card-title.cjs   退出码：0 全过；1 有失败
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

let pass = 0
const fails = []
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name) } else { fails.push(name); console.log('  ❌ ' + name) } }
function section(t) { console.log('\n== ' + t + ' ==') }

const APP = path.join(__dirname, '..', 'app', 'renderer', 'app.js')
const src = fs.readFileSync(APP, 'utf8')

// 按大括号配平切出函数原文（字符串/模板/注释内大括号不计数）
function sliceFunction(code, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\(')
  const m = re.exec(code)
  if (!m) throw new Error('function not found: ' + name)
  let i = code.indexOf('{', m.index)
  let depth = 0, inStr = '', inTpl = false, esc = false
  for (let j = i; j < code.length; j++) {
    const ch = code[j], nx = code[j + 1]
    if (inStr) { if (esc) { esc = false; continue } if (ch === '\\') { esc = true; continue } if (ch === inStr) inStr = ''; continue }
    if (ch === '/' && nx === '/') { const nl = code.indexOf('\n', j); j = nl < 0 ? code.length : nl; continue }
    if (ch === '/' && nx === '*') { const e = code.indexOf('*/', j + 2); j = e < 0 ? code.length : e + 1; continue }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return code.slice(m.index, j + 1) }
  }
  throw new Error('unbalanced: ' + name)
}

// 最小 DOM 夹具
class El {
  constructor(tag) { this.tag = tag; this.className = ''; this.children = []; this.dataset = {}; this._text = ''; this.style = {} }
  appendChild(c) { this.children.push(c); return c }
  set textContent(v) { this._text = String(v) } get textContent() { return this._text || this.children.map((c) => c.textContent).join('') }
  querySelectorAll(cls) {
    const out = []
    const walk = (n) => { for (const c of n.children || []) { if ((' ' + String(c.className || '') + ' ').includes(' ' + cls + ' ')) out.push(c); walk(c) } }
    walk(this); return out
  }
  find(cls) { return this.querySelectorAll(cls)[0] || null }
}

const ctx = {
  el: (tag, cls, text) => { const e = new El(tag); if (cls) e.className = cls; if (text !== undefined) e._text = String(text); return e },
  Date, Math, Number, String, Boolean, Array, Object, RegExp, JSON, Map, Set, console,
  fmtElapsed: () => '00:00',
  requestAnimationFrame: (fn) => { try { fn() } catch {} },
  stopMediaElapsedTimer: () => {},
  ensureMediaElapsedTimer: () => {},
  _userPaused: false, _scrollFollow: true,
  scrollToBottom: () => {},
  window: { addEventListener: () => {} },
  document: { getElementById: () => null, querySelectorAll: () => [] },
  _mediaCardState: { running: false },
}
vm.createContext(ctx)
const names = ['renderMediaSteps', 'mediaSourceLabel', 'mediaStepsForDisplay', 'mediaStepNormText', 'mediaProgressFamily', 'mediaFamilyDisplay', 'mediaStageOf', 'mediaBuildStageModel', 'mediaStageLamps', 'mediaIsTailLine', 'resolveWheelOwner', 'mediaStageLineEl', 'syncMediaStageOverflow', 'extCaptureMapStep']
const bundle = names.map((n) => sliceFunction(src, n)).join('\n\n')
// 需要的模块级常量：在 context 里补声明（与源文件同值口径）
vm.runInContext('const MEDIA_STEP_ORDER = []; const MEDIA_FINAL_STEP_RE = ' + src.match(/const MEDIA_FINAL_STEP_RE = .*/)[0].replace(/^const MEDIA_FINAL_STEP_RE = /, '') + '; const _mediaStepWarned = new Set(); const BATCH_STAGE_TYPES = new Set(); const MEDIA_STAGE_LIMIT = 10; const MEDIA_STAGE_TITLES = ' + src.match(/const MEDIA_STAGE_TITLES = .*/)[0].replace(/^const MEDIA_STAGE_TITLES = /, '').replace(/;$/, '') + ';', ctx)
vm.runInContext(bundle, ctx)

section('一、mediaSourceLabel 来源标签映射')
ok(ctx.mediaSourceLabel('ext') === '扩展下载（浏览器扩展）', 'ext → 扩展下载（浏览器扩展）')
ok(ctx.mediaSourceLabel('ext-page') === '扩展抓取（浏览器扩展）', 'ext-page → 扩展抓取（浏览器扩展）')
ok(ctx.mediaSourceLabel('url') === '网址转写', 'url → 网址转写')
ok(ctx.mediaSourceLabel('batch') === '批量转写', 'batch → 批量转写')
ok(ctx.mediaSourceLabel('local') === '导入视频/音频', 'local → 导入视频/音频')
ok(ctx.mediaSourceLabel('') === '' && ctx.mediaSourceLabel(undefined) === '', '空来源返回空串')

section('二、renderMediaSteps：正控——卡片顶部渲染视频名 + 来源')
const msg1 = { kind: 'ext-transcribe', title: '高级感配色的秘密：第三个颜色决定记忆点', source: 'ext', steps: [
  { key: 'ext:download-start', text: '扩展下载｜开始下载：就你会玩', running: false },
  { key: 'ext:transcode-done', text: '扩展转写｜转写完成：就你会玩', running: false },
  { key: 'result', text: '转写完成：高级感配色的秘密：第三个颜色决定记忆点 · 段数 1 · 日志保存成功：C:\\logs\\配色三色记忆点.md', running: false },
] }
const card1 = ctx.renderMediaSteps(msg1)
const head1 = card1.find('media-card-head')
ok(Boolean(head1), '卡片顶部存在 .media-card-head 头部')
const titleNode = card1.find('media-card-title')
const fromNode = card1.find('media-card-from')
ok(titleNode && titleNode.textContent === '视频：高级感配色的秘密：第三个颜色决定记忆点', '头部显示 视频：<视频名>（实际：' + (titleNode && titleNode.textContent) + '）')
ok(fromNode && fromNode.textContent === '来源：扩展下载（浏览器扩展）', '头部显示 来源：扩展下载（浏览器扩展）')
ok(card1.children[0] === head1, '头部是卡片第一个子节点（固定在步骤行之前）')
const lines1 = card1.querySelectorAll('media-step-line')
ok(lines1.length === 3, '步骤行仍为 3 行（头部不占用步骤）')
ok(lines1[2].textContent.includes('日志保存成功：C:\\logs\\配色三色记忆点.md'), '终态行保留日志保存路径')

section('三、负控：无标题不渲染头部；页面标题不当视频名（由 videoTitle 覆盖）')
const msg2 = { kind: 'ext-transcribe', title: '', source: '', steps: [{ key: 'result', text: '转写完成 · 段数 1', running: false }] }
const card2 = ctx.renderMediaSteps(msg2)
ok(!card2.find('media-card-head') && !card2.find('media-card-title'), '负控：title/source 为空时不渲染头部')
const msg3 = { kind: 'ext-transcribe', title: '就你会玩', source: 'ext', steps: [] }
const card3 = ctx.renderMediaSteps(msg3)
const t3 = card3.find('media-card-title')
ok(t3 && t3.textContent === '视频：就你会玩', '有 title 时显示视频行（此用例为页面标题兜底，正常会被真实 videoTitle 覆盖）')
// extCaptureMapStep 对 videoTitle 的处理由 updateExtCaptureCard 写入 msg.title，这里断言映射文案含传入标题
const mapped = ctx.extCaptureMapStep({ stage: 'pipeline-transcode-done', pipeline: { type: 'transcode-done' }, title: '高级感配色的秘密：第三个颜色决定记忆点' })
ok(mapped && mapped.line === '扩展转写｜转写完成：高级感配色的秘密：第三个颜色决定记忆点', 'extCaptureMapStep：pipeline-transcode-done 映射含视频名')
const mapped2 = ctx.extCaptureMapStep({ stage: 'pipeline-ai-done', pipeline: { type: 'ai-done' }, title: '配色三色记忆点', videoTitle: '配色三色记忆点' })
ok(mapped2 && mapped2.done === true && mapped2.line === '扩展 AI 修正｜完成：配色三色记忆点', 'extCaptureMapStep：pipeline-ai-done 终态文案含新名')

section('四、源码级断言：扩展事件写入 title/source + videoTitle 优先 + 主进程回写真实标题')
const iUpd = src.indexOf('function updateExtCaptureCard(ev)')
const iUpdEnd = src.indexOf('function initCaptureEventsOnce()', iUpd)
const updBody = src.slice(iUpd, iUpdEnd > iUpd ? iUpdEnd : iUpd + 4000)
ok(/const realVideoTitle = String\(ev\.videoTitle \|\| ''\)\.trim\(\)\.slice\(0, 120\)/.test(updBody), 'updateExtCaptureCard 读取 ev.videoTitle')
ok(/if \(msg && realVideoTitle\) msg\.title = realVideoTitle/.test(updBody), 'updateExtCaptureCard 用真实 videoTitle 覆盖 msg.title')
ok(/if \(msg && !msg\.source\) msg\.source = String\(ev\.source \|\| 'ext'\)/.test(updBody), 'updateExtCaptureCard 写入 source（默认 ext，非 downloadOnly 不误标）')
ok(/mediaCardFinish\(\{ ok: true, file: String\(ev\.file \|\| ''\), title: String\(ev\.videoTitle \|\| ev\.title \|\| msg\.title \|\| ''\)/.test(updBody), '终态 mediaCardFinish 使用 videoTitle 优先')
const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8')
ok(/const realTitle = String\(\(r && r\.title\) \|\| ''\)\.trim\(\)/.test(mainSrc), 'main.js buildExtPipeline.download 读取下载解析出的真实标题 r.title')
ok(/job\.videoTitle = realTitle/.test(mainSrc) && /if \(job\.titleIsPage \|\| !job\.title\) job\.title = realTitle/.test(mainSrc), 'main.js 回写 job.videoTitle / job.title（仅页面标题或空时覆盖）')
ok(/title: job\.videoTitle \|\| job\.title \|\| '网页视频'/.test(mainSrc), 'main.js transcribe 优先用 job.videoTitle 写入日志')
ok(/videoTitle: String\(\(job && job\.videoTitle\) \|\| trInfo\.title \|\| \(job && job\.title\) \|\| ''\)/.test(mainSrc), 'main.js emit 事件带 videoTitle（job.videoTitle 真实视频名优先）')
ok(/source: String\(\(job && job\.source\) \|\| 'ext'\)/.test(mainSrc), 'main.js emit 事件带 source')
ok(/const titleIsPage = Boolean\(ctx\.titleIsPage\)/.test(mainSrc), 'makeExtCaptureAdapter 判定 titleIsPage')
const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8')
ok(/outItem\.titleSource = 'page'/.test(bgSrc), '扩展 background.js 对短视频页面标题标记 titleSource=page')
ok(/titleSource: String\(msg\.titleSource\)/.test(bgSrc), '扩展 handleCaptureLesson 透传 titleSource')
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'style.css'), 'utf8')
ok(/\.media-card-head\s*\{/.test(cssSrc) && /\.media-card-title\s*\{/.test(cssSrc) && /\.media-card-from\s*\{/.test(cssSrc), 'style.css 定义 .media-card-head/.media-card-title/.media-card-from')
ok(!/\.media-card-title[^{]*\{[^}]*font-weight/.test(cssSrc) && !/\.media-card-from[^{]*\{[^}]*font-weight/.test(cssSrc), '头部样式不用 font-weight 加粗')

console.log('\n=== test-media-card-title 汇总 ===')
console.log('  ' + pass + ' 通过 / ' + fails.length + ' 失败（共 ' + (pass + fails.length) + ' 项）')
if (fails.length) { console.log('  失败项：'); fails.forEach((f) => console.log('   - ' + f)); process.exit(1) }
process.exit(0)
