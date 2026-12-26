#!/usr/bin/env node
// v1.17.2：转码日志卡三段重构回归测试
// 覆盖：阶段归属映射 / 到达顺序堆叠（不再回插中间）/ 同族原地更新 / 指示灯三态 / 每阶段 10 行阈值与滚动交接状态机 / 完成后停最新
// 用法：node tools/test-media-stages.cjs   退出码：0 全过；1 有失败
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
let pass = 0; const fails = []
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name) } else { fails.push(name); console.log('  ❌ ' + name) } }
function section(t) { console.log('\n== ' + t + ' ==') }
const APP = path.join(__dirname, '..', 'app', 'renderer', 'app.js')
const src = fs.readFileSync(APP, 'utf8')
function sliceFunction(code, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\(')
  const m = re.exec(code); if (!m) throw new Error('function not found: ' + name)
  let i = code.indexOf('{', m.index); let depth = 0, inStr = '', esc = false
  for (let j = i; j < code.length; j++) {
    const ch = code[j], nx = code[j + 1]
    if (inStr) { if (esc) { esc = false; continue } if (ch === '\\') { esc = true; continue } if (ch === inStr) inStr = ''; continue }
    if (ch === '/' && nx === '/') { const nl = code.indexOf('\n', j); j = nl < 0 ? code.length : nl; continue }
    if (ch === '/' && nx === '*') { const e = code.indexOf('*/', j + 2); j = e < 0 ? code.length : e + 1; continue }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue }
    if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) return code.slice(m.index, j + 1) }
  }
  throw new Error('unbalanced: ' + name)
}
// 最小 DOM 夹具（含 classList / getBoundingClientRect / scroll 字段）
class El {
  constructor(tag) { this.tag = tag; this.className = ''; this.children = []; this.dataset = {}; this._text = ''; this.style = {}; this.listeners = {}; this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this._rect = null; this.isConnected = true; this._attrs = {}
    const self = this
    this.classList = { add: (c) => { if (!(' ' + self.className + ' ').includes(' ' + c + ' ')) self.className = (self.className + ' ' + c).trim() }, remove: (c) => { self.className = (' ' + self.className + ' ').replace(' ' + c + ' ', ' ').trim() }, contains: (c) => (' ' + self.className + ' ').includes(' ' + c + ' ') }
  }
  appendChild(c) { this.children.push(c); return c }
  set textContent(v) { this._text = String(v) } get textContent() { return this._text || this.children.map((c) => c.textContent).join('') }
  setAttribute(k, v) { this._attrs[k] = String(v) } getAttribute(k) { return this._attrs[k] }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn) }
  dispatch(t, ev) { for (const fn of this.listeners[t] || []) fn(ev) }
  getBoundingClientRect() { if (this._rect) return this._rect; return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 } }
  querySelectorAll(sel) {
    const out = []
    const match = (n, s) => { if (s.startsWith('.')) return (' ' + String(n.className || '') + ' ').includes(' ' + s.slice(1) + ' ') || n.tag === s.slice(1); return n.tag === s }
    const walk = (n) => { for (const c of n.children || []) { if (match(c, sel)) out.push(c); walk(c) } }
    walk(this); return out
  }
  find(cls) { return this.querySelectorAll('.' + cls)[0] || null }
  findAll(cls) { return this.querySelectorAll('.' + cls) }
}
const rafQueue = []
const ctx = {
  el: (tag, cls, text) => { const e = new El(tag); if (cls) e.className = cls; if (text !== undefined) e._text = String(text); return e },
  Date, Math, Number, String, Boolean, Array, Object, RegExp, JSON, Map, Set, console,
  fmtElapsed: () => '00:00',
  requestAnimationFrame: (fn) => { rafQueue.push(fn) },
  stopMediaElapsedTimer: () => {}, ensureMediaElapsedTimer: () => {},
  _userPaused: false, _scrollFollow: true, _scrollBottomCalls: 0,
  scrollToBottom: () => { ctx._scrollBottomCalls++ },
  window: { addEventListener: () => {} },
  document: { getElementById: () => null, querySelectorAll: () => [] },
  _mediaCardState: { running: false },
}
vm.createContext(ctx)
const names = ['mediaSourceLabel', 'renderMediaSteps', 'mediaStepsForDisplay', 'mediaStepNormText', 'mediaProgressFamily', 'mediaFamilyDisplay', 'mediaStageOf', 'mediaBuildStageModel', 'mediaStageLamps', 'mediaIsTailLine', 'resolveWheelOwner', 'mediaStageLineEl', 'syncMediaStageOverflow']
const grab = (re) => src.match(re)[0]
const prelude = [grab(/const MEDIA_FINAL_STEP_RE = .*/), grab(/const MEDIA_STAGE_LIMIT = .*/), grab(/const MEDIA_STAGE_TITLES = .*/), grab(/const BATCH_STAGE_TYPES = .*/)].join('\n') + '\nconst _mediaStepWarned = new Set(); const MEDIA_STEP_ORDER = [];'
vm.runInContext(prelude, ctx)
vm.runInContext(names.map((n) => sliceFunction(src, n)).join('\n\n'), ctx)
function flushRaf() { while (rafQueue.length) { const f = rafQueue.shift(); try { f() } catch (e) { console.log('raf error', e) } } }

section('一、阶段归属映射（mediaStageOf）')
const stageCases = [
  ['已选择文件：a.mp4', 1], ['开始转成文字', 1], ['扩展下载｜开始下载：就你会玩', 1], ['扩展下载｜下载完成：就你会玩', 1], ['扩展请求抓取 · 已入队三级流水线', 1], ['正在转写第 2/5 个', 1], ['download-start · 下载中：a.mp4', 1], ['download-done · 下载完成 1 个 · 最近：a.mp4', 1], ['下载完成（12.3 MB）', 1], ['正在解析网址：https://x', 1], ['获取到本地视频路径：C:\\a.mp4', 1],
  ['探测时长', 2], ['正在转写音频（SenseVoice · 设备 dml · 档位 performance）…', 2], ['[transcribe] 加速档位｜performance', 2], ['SenseVoice｜常驻模式启动，预加载模型', 2], ['SenseVoice｜音频 6.9s（复用已加载模型）', 2], ['[vframe] 抽帧中 已用 3 秒', 2], ['转写完成｜SenseVoice 2 段', 2], ['正在写入课程日志…', 2], ['转写稿已保存：就你会玩.md（1 段）', 2], ['扩展转写｜开始转写：就你会玩', 2], ['扩展转写｜转写完成：就你会玩', 2], ['transcode-start · 正在转写：a.mp4', 2], ['transcode-done · 转写完成 1 个 · 最近：a.mp4', 2], ['语气词密度正常，无需精炼', 2],
  ['扩展 AI 修正｜开始：就你会玩', 3], ['扩展 AI 修正｜完成：英文语音识别测试', 3], ['正在总结日志内容进行文档重命名…', 3], ['AI 已重命名日志：英语语音识别测试', 3], ['离线模式：仅纯引擎转写，跳过 AI 修正与命名', 3], ['正在通读日志，识别涉及的内容与专有名词…', 3], ['正在生成 Total.md 索引摘要…', 3], ['已写入 Total.md：《就你会玩》', 3], ['AI 裁定 12/12：接受 9 处 / 保留原文 3 处', 3], ['ai-start · AI 修正中：a.mp4', 3], ['ai-done · AI 修正完成 1 个 · 最近：a.mp4', 3], ['正在从视频画面提取文字证据…', 3],
]
for (const [t, want] of stageCases) ok(ctx.mediaStageOf(t, '') === want, `「${t.slice(0, 26)}」→ 阶段${want}（实际 ${ctx.mediaStageOf(t, '')}）`)
ok(ctx.mediaStageOf('某个全新的未登记日志行', '') === 0, '未登记行返回 0（交给调用方按前一条已知阶段兜底）')
ok(ctx.mediaStageOf('', '') === 0, '空文本返回 0')
ok(ctx.mediaStageOf('[transcribe] 转成文字中', '') === 2, '[transcribe] 前缀（带方括号）→ 阶段2')

section('二、到达顺序堆叠（不再按 rank 回插中间）')
const m1 = { steps: [
  { key: 'a', text: '已选择文件：a.mp4', running: false, seq: 1 },
  { key: 'b', text: '开始转成文字', running: false, seq: 2 },
  { key: 'c', text: '扩展下载｜开始下载：a.mp4', running: false, seq: 3 },
  { key: 'd', text: '正在转写音频（SenseVoice · 设备 dml · 档位 performance）…', running: true, seq: 4 },
  { key: 'e', text: '扩展下载｜下载完成：a.mp4', running: false, seq: 5 }, // 迟到但属于阶段1：必须在阶段1内按到达顺序排在第4条之后，不能被插回第3条前
] }
const model1 = ctx.mediaBuildStageModel(m1)
const s1 = model1.stages[0].lines.map((l) => l.text)
ok(s1.length === 4, '阶段一 4 行（含迟到的下载完成）')
ok(s1[0] === '已选择文件：a.mp4' && s1[1] === '开始转成文字' && s1[2] === '扩展下载｜开始下载：a.mp4' && s1[3] === '扩展下载｜下载完成：a.mp4', '阶段一内部严格按到达顺序（迟到行追加在末尾，不回插）')
ok(model1.stages[1].lines.length === 1 && model1.stages[1].lines[0].running === true, '阶段二 1 行（正在转写音频）running')
ok(model1.stages[2].lines.length === 0, '阶段三 尚无日志')

section('三、未登记行归属前一条已知阶段；终态/失败行永远在阶段三末尾')
const m2 = { steps: [
  { key: 'x', text: '自定义未知阶段行甲', running: false },
  { key: 'p', text: '探测时长', running: false },
  { key: 'u', text: '某个未登记的引擎细节行', running: false },
  { key: 'r', text: '转写完成：就你会玩 · 段数 1 · 日志保存成功：C:\\logs\\就你会玩.md', running: false },
  { key: 'u2', text: '日志保存成功：C:\\logs\\就你会玩.md', running: false },
] }
const model2 = ctx.mediaBuildStageModel(m2)
ok(model2.stages[0].lines.length === 1 && model2.stages[0].lines[0].text === '自定义未知阶段行甲', '首条未知行无前项 → 归阶段一')
ok(model2.stages[1].lines.length === 2 && model2.stages[1].lines[1].text === '某个未登记的引擎细节行', '未知行跟随前一条已知阶段（阶段二）')
ok(model2.stages[2].lines.length === 2 && model2.stages[2].lines[1].text === '日志保存成功：C:\\logs\\就你会玩.md', '终态行归阶段三末尾（到达顺序保持）')
const m3 = { steps: [ { key: 'a', text: '已选择文件：a.mp4', running: false }, { key: 'b', text: '正在转写音频…', running: false }, { key: 'e', text: '转写失败：模型不可用', running: false } ] }
const model3 = ctx.mediaBuildStageModel(m3)
ok(model3.stages[2].lines.length === 1 && /转写失败/.test(model3.stages[2].lines[0].text), '失败行归阶段三')

section('四、同族进度原地更新（保留最后一次，位置按首次到达顺序）')
const m4 = { steps: [
  { key: 'k1', text: '已选择文件：a.mp4', running: false },
  { key: 'k2', text: '正在转写第 1/5 个：a.mp4', running: true, progressFamily: 'batch-head' },
  { key: 'k3', text: '转码 5 · 已完成 0/5', running: false, progressFamily: 'batch-queue' },
  { key: 'k4', text: '正在转写第 2/5 个：b.mp4', running: true, progressFamily: 'batch-head' },
  { key: 'k5', text: '转码 5 · 已完成 1/5', running: false, progressFamily: 'batch-queue' },
] }
const model4 = ctx.mediaBuildStageModel(m4)
const s4 = model4.stages[0].lines.map((l) => l.text)
ok(s4.length === 3, '同族 5 条折叠为 3 行（头部 + 批量进度 + 队列进度）')
ok(s4[1] === '正在转写第 2/5 个：b.mp4' && s4[2] === '转码 5 · 已完成 1/5', '同族行保留最后一次文本，位置不变（原地更新）')
ok(model4.stages[0].lines[1].running === true, '运行中同族行保持 running')

section('五、状态指示灯三态（idle / running / done / failed）')
const L = (steps, extra) => ctx.mediaStageLamps(ctx.mediaBuildStageModel(Object.assign({ steps }, extra || {})), extra || {})
ok(JSON.stringify(L([])) === JSON.stringify(['idle', 'idle', 'idle']), '无日志 → 三灯全 idle')
const lA = L([{ key: 'a', text: '已选择文件：a.mp4', running: false }, { key: 'b', text: '正在转写音频…', running: true }])
ok(lA[0] === 'done' && lA[1] === 'running' && lA[2] === 'idle', '阶段一完成→常亮 done；阶段二进行中→running 闪烁；阶段三未开始 idle（实际 ' + lA.join(',') + '）')
const lB = L([{ key: 'a', text: '已选择文件：a.mp4', running: false }, { key: 'b', text: '正在转写音频…', running: false }, { key: 'c', text: '扩展 AI 修正｜完成：x', running: false }])
ok(JSON.stringify(lB) === JSON.stringify(['done', 'done', 'done']), '全部阶段无 running 行 → 三灯全常亮 done')
const lC = L([{ key: 'a', text: '已选择文件：a.mp4', running: false }, { key: 'b', text: '正在转写音频…', running: false }, { key: 'e', text: '转写失败：x', running: false, kind: 'err' }])
ok(lC[0] === 'done' && lC[1] === 'done' && lC[2] === 'failed', '失败 → 最后有日志阶段标 failed（此前完成阶段保持 done）')
const lD = L([{ key: 'a', text: '已选择文件：a.mp4', running: false }, { key: 'b', text: '正在转写音频…', running: true }], { error: '模型错误' })
ok(lD[1] === 'running' && lD[2] === 'idle', '进行中阶段仍 running，不被误标 failed')

section('六、滚动交接状态机 resolveWheelOwner')
const W = (hasOverflow, scrollTop, scrollHeight, clientHeight, deltaY) => ctx.resolveWheelOwner({ hasOverflow, scrollTop, scrollHeight, clientHeight, deltaY })
ok(W(false, 0, 100, 100, 100) === 'page', '无溢出（≤10 行）→ 不拦截，归总页面')
ok(W(false, 0, 300, 300, -100) === 'page', '无溢出向上滚 → 总页面')
ok(W(true, 0, 500, 300, 100) === 'stage', '有溢出且未到底、向下滚 → 阶段滚动')
ok(W(true, 150, 500, 300, 100) === 'stage', '有溢出且接近底部、向下滚 → 阶段滚动')
ok(W(true, 200, 500, 300, 100) === 'page', '已滑到阶段底部仍向下 → 交给总页面')
ok(W(true, 100, 500, 300, -100) === 'stage', '有溢出且未到顶、向上滚 → 阶段滚动')
ok(W(true, 0, 500, 300, -100) === 'page', '已到阶段顶部仍向上 → 交给总页面')
ok(W(true, 100, 500, 300, 0) === 'page', 'deltaY=0（纯横向）→ 不接管')
ok(W(true, 199.6, 500, 300, 100) === 'page', '边界容差 0.5px：距底 <0.5 视为到底 → 总页面')
ok(W(true, 0.6, 500, 300, -100) === 'stage' && W(true, 0.4, 500, 300, -100) === 'page', '顶部容差：0.6px 仍由阶段响应，0.4px 交给总页面')

section('七、renderMediaSteps DOM：三段结构 + 灯 + 计数 + 每阶段 10 行阈值')
function steps(n, prefix, runningLast) { const a = []; for (let i = 1; i <= n; i++) a.push({ key: 'k' + i, text: `${prefix} 第${i}条`, running: Boolean(runningLast && i === n) }); return a }
const many = { title: '演示视频', source: 'ext', steps: [].concat(
  steps(3, '扩展下载｜开始下载：x'),
  steps(12, '探测时长').map((s, i) => ({ key: 'p' + i, text: '探测时长 第' + (i + 1) + ' 条' })),
  steps(10, '正在通读日志')
) }
rafQueue.length = 0
const card = ctx.renderMediaSteps(many)
const stages = card.findAll('media-stage')
ok(stages.length === 3, '渲染 3 个 .media-stage（实际 ' + stages.length + '）')
ok(card.find('media-card-head') && card.find('media-card-title').textContent === '视频：演示视频', '卡片头仍保留 视频：演示视频')
ok(card.children[0].className === 'media-card-head' && card.children[1].className === 'media-stage', '卡片头是第一子节点，随后是阶段一')
ok(stages[0].dataset.stage === '1' && stages[1].dataset.stage === '2' && stages[2].dataset.stage === '3', '三个阶段 data-stage=1/2/3')
ok(stages[0].find('media-stage-title').textContent === '阶段一 · 下载/视频选取', '阶段一标题文案')
ok(stages[1].find('media-stage-title').textContent === '阶段二 · 引擎/抽帧识别', '阶段二标题文案')
ok(stages[2].find('media-stage-title').textContent === '阶段三 · AI 入场修正日志', '阶段三标题文案')
ok(stages[0].find('media-stage-count').textContent === '3' && stages[1].find('media-stage-count').textContent === '12' && stages[2].find('media-stage-count').textContent === '10', '阶段计数 3 / 12 / 10')
ok(stages[0].find('media-stage-lamp').className.includes('done') && stages[1].find('media-stage-lamp').className.includes('done') && stages[2].find('media-stage-lamp').className.includes('done'), '全部行非 running → 三灯均 done（常亮）')
ok(stages[0].findAll('media-step-line').length === 3 && stages[1].findAll('media-step-line').length === 12 && stages[2].findAll('media-step-line').length === 10, '各阶段行数 3 / 12 / 10（不丢行）')
flushRaf()
const bodies = card.findAll('media-stage-body')
ok(bodies[0].dataset.scrollable === '0' && !bodies[0].className.includes('scrollable'), '阶段一 3 行（≤10）→ 不产生滚动机制')
ok(bodies[1].dataset.scrollable === '1' && bodies[1].className.includes('scrollable'), '阶段二 12 行（>10）→ 出现阶段内滚动')
ok(bodies[2].dataset.scrollable === '0' && !bodies[2].className.includes('scrollable'), '阶段三 恰好 10 行 → 不产生滚动（边界）')
ok(/^\d+px$/.test(String(bodies[1].style.maxHeight || '')), '阶段二设了像素 maxHeight（实际 ' + bodies[1].style.maxHeight + '）')
ok(bodies[1].style.overflowY === 'auto' && bodies[2].style.overflowY !== 'auto', '仅溢出阶段 overflowY=auto')
ok(card.dataset.finished === '1', '全部行非 running → 卡片标记 data-finished=1')
ok(bodies[1].scrollTop === bodies[1].scrollHeight, '完成后溢出阶段滚到底部（停在最新）')
ok(ctx._scrollBottomCalls === 1, '完成后外层未暂停跟随 → 调用一次 scrollToBottom（停在最新）')

section('八、运行中状态：灯闪烁类名 + 活跃阶段自动跟到最新')
const runningMsg = { title: '运行中', source: 'ext', steps: [
  { key: 'a', text: '扩展下载｜开始下载：x', running: false },
  { key: 'b', text: '扩展下载｜下载完成：x', running: false },
  { key: 'c', text: '正在转写音频（SenseVoice · 设备 dml · 档位 performance）…', running: true, startedAt: Date.now() },
] }
rafQueue.length = 0
const cardR = ctx.renderMediaSteps(runningMsg)
flushRaf()
const stR = cardR.findAll('media-stage')
ok(stR[0].find('media-stage-lamp').className.includes('done'), '阶段一完成 → 常亮 done')
ok(stR[1].find('media-stage-lamp').className.includes('running'), '阶段二进行中 → running（CSS 闪烁）')
ok(stR[1].findAll('media-stage-body')[0].scrollTop === stR[1].findAll('media-stage-body')[0].scrollHeight, '运行中活跃阶段自动滚到底部')
ok(cardR.dataset.finished !== '1', '运行中不标记 finished')
ok(ctx._scrollBottomCalls === 1, '运行中不额外触发外层 scrollToBottom')

section('九、源码/CSS 断言')
ok(!/function mediaStepRank/.test(src) && !/return 100000/.test(src), '旧 rank 回插逻辑已移除（mediaStepRank / return 100000）')
ok(/\.sort\(\(a, b\) => a\.it\.i - b\.it\.i\)/.test(src), 'mediaBuildStageModel 按到达序号排序')
ok(/const MEDIA_STAGE_LIMIT = 10/.test(src), 'MEDIA_STAGE_LIMIT = 10')
ok(/resolveWheelOwner\(\{ hasOverflow, scrollTop: body\.scrollTop/.test(src) && /e\.preventDefault\(\)[\s\S]{0,120}body\.scrollTop \+= e\.deltaY/.test(src), '阶段 body 注册 wheel：owner=stage 时 preventDefault 并手动滚动')
ok(/sc\.scrollTop \+= e\.deltaY/.test(src), 'owner=page 时把滚动交给 #scroll')
const css = fs.readFileSync(path.join(__dirname, '..', 'app', 'renderer', 'style.css'), 'utf8')
ok(/\.media-stage-lamp\.running\{[^}]*animation:sbStageLampBlink/.test(css) && /@keyframes sbStageLampBlink/.test(css), 'CSS：running 灯有闪烁动画')
ok(/\.media-stage-lamp\.done\{[^}]*background:var\(--ok\)[^}]*animation:none/.test(css), 'CSS：done 灯常亮且无动画')
ok(/\.media-stage-body\.scrollable\{overflow-y:auto/.test(css) && /\.media-stage-body\{display:flex;flex-direction:column;gap:6px;flex:0 0 auto;max-height:none;overflow:visible\}/.test(css), 'CSS：默认不滚动，仅 .scrollable 才 overflow-y:auto')
ok(/\.media-steps\{max-height:none!important;overflow:visible!important/.test(css), 'CSS：卡片整体不再限高滚动（滚动交给各阶段）')

console.log(`\n=== test-media-stages 汇总 ===\n  ${pass} 通过 / ${fails.length} 失败（共 ${pass + fails.length} 项）`)
if (fails.length) { console.log('  失败项：' + fails.join(' | ')); process.exit(1) }
