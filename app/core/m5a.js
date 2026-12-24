'use strict'

// M5a（P2）：课件单元/课程级与视觉资产版权检查；演示原生动画/可点击目录/演示者视图；
// 研究分析图表与代码/可复现说明/海报；论文过程管理（投稿清单/cover letter/审稿回复/答辩预测/修改计划）
const schema = require('./artifacts/schema')

const AI_LABEL = schema.AI_LABEL
const TRANSITIONS = ['fade', 'push', 'wipe', 'none']
const ANIMATIONS = ['appear', 'fadeIn', 'flyIn']
const LICENSE_ALLOW = /(cc0|cc[- ]?by|cc[- ]?by[- ]?sa|public[- ]?domain|公版|self[- ]?drawn|自绘|原创|authorized|授权|unsplash|pexels|pixabay|wikimedia|openclipart|flaticon|免费商用)/i

function escHtml(s) {
  return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
function clean(s, max) { return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 200) }

// ---------- 课件：单元 / 课程级计划 ----------

function buildUnitPlan(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const title = clean(p.title || p.topic || '单元教学计划', 120)
  const subject = clean(p.subject || '', 60)
  const grade = clean(p.grade || '', 40)
  const weekCount = Math.max(1, Math.min(20, Number(p.weeks) || 4))
  let lessons = Array.isArray(p.lessons) ? p.lessons.map((l) => {
    const x = l && typeof l === 'object' ? l : { title: String(l || '') }
    return {
      title: clean(x.title || x.topic, 100),
      objectives: (Array.isArray(x.objectives) ? x.objectives : []).map((o) => clean(o, 160)).filter(Boolean).slice(0, 6),
      minutes: Math.max(10, Math.min(240, Number(x.minutes) || 45)),
      mode: clean(x.mode || 'BOPPPS', 40),
      assessment: clean(x.assessment || '课堂练习 + 出口条', 120),
    }
  }).filter((l) => l.title) : []
  if (!lessons.length) {
    lessons = Array.from({ length: weekCount }, (_, i) => ({ title: `${title} · 第 ${i + 1} 课时`, objectives: [`理解第 ${i + 1} 课核心概念`], minutes: 45, mode: 'BOPPPS', assessment: '课堂练习 + 出口条' }))
  }
  const perWeek = Math.max(1, Math.ceil(lessons.length / weekCount))
  const weeks = []
  for (let w = 0; w < weekCount; w++) {
    const ls = lessons.slice(w * perWeek, (w + 1) * perWeek)
    if (!ls.length) break
    weeks.push({
      week: w + 1,
      topic: clean(p.weekTopics && p.weekTopics[w] ? p.weekTopics[w] : (ls[0] ? ls[0].title.replace(/ · 第 \d+ 课时$/, '') : `第 ${w + 1} 周`), 100),
      goals: Array.from(new Set(ls.flatMap((l) => l.objectives))).slice(0, 4),
      lessons: ls,
      minutes: ls.reduce((n, l) => n + l.minutes, 0),
      assessment: clean(p.weekAssessments && p.weekAssessments[w] ? p.weekAssessments[w] : '形成性评价（课堂练习/提问/作业）', 160),
    })
  }
  const courseMap = weeks.map((w) => ({ week: w.week, topic: w.topic, lessonCount: w.lessons.length, minutes: w.minutes }))
  return {
    ok: true,
    unitPlan: { schemaVersion: 1, title, subject, grade, weeks, courseMap, totalLessons: lessons.length, totalMinutes: weeks.reduce((n, w) => n + w.minutes, 0), aiLabel: AI_LABEL, createdAt: Date.now() },
    aiLabel: AI_LABEL,
  }
}

// ---------- 视觉资产版权检查 ----------

function checkVisualAssets(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const blocks = []
  for (const key of ['pages', 'slides', 'sections']) {
    for (const sec of Array.isArray(doc[key]) ? doc[key] : []) {
      for (const b of Array.isArray(sec && sec.blocks) ? sec.blocks : []) {
        if (b && (b.type === 'image' || b.type === 'chart' || b.type === 'media')) blocks.push({ b, where: String(sec.title || sec.key || '') })
      }
    }
  }
  const assets = blocks.map(({ b, where }) => {
    const attrs = b.attrs && typeof b.attrs === 'object' ? b.attrs : {}
    const license = clean(attrs.license || '', 80)
    const source = clean(attrs.source || '', 160)
    const alt = clean(attrs.alt || attrs.caption || '', 120)
    const licensed = Boolean(license && LICENSE_ALLOW.test(license)) || Boolean(source && /自绘|原创|self|authorized|授权|unsplash|pexels|wikimedia|pixabay/i.test(source))
    return { blockId: b.id || '', where, type: b.type, text: clean(b.text, 80), alt, license, source, licensed, attribution: licensed ? `${clean(b.text || '图片', 40)}${license ? ' · ' + license : ''}${source ? ' · 来源：' + source : ''}` : '' }
  })
  const missing = assets.filter((x) => !x.licensed)
  const issues = []
  if (missing.length) issues.push({ dimension: 'license', severity: 'high', message: `${missing.length} 个图片/图表/媒体资产缺少可识别许可或来源`, fixHint: '为图片补充 license（CC0/CC-BY/公版/自绘/授权）或 source' })
  const missingAlt = assets.filter((x) => !x.alt)
  if (missingAlt.length) issues.push({ dimension: 'alt', severity: 'medium', message: `${missingAlt.length} 个资产缺少 alt 替代文本`, fixHint: '补充 attrs.alt' })
  return { ok: true, assets, counts: { total: assets.length, licensed: assets.length - missing.length, missing: missing.length, missingAlt: missingAlt.length }, issues, pass: missing.length === 0 && missingAlt.length === 0, aiLabel: AI_LABEL }
}

// ---------- 演示：原生动画 / 可点击目录 / 演示者视图 ----------

function applySlideMotion(doc, opts) {
  const src = doc && typeof doc === 'object' ? doc : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const out = JSON.parse(JSON.stringify(src))
  if (!Array.isArray(out.slides)) out.slides = []
  const transition = TRANSITIONS.includes(o.transition) ? o.transition : 'fade'
  const speed = ['fast', 'medium', 'slow'].includes(o.speed) ? o.speed : 'medium'
  const durationMs = speed === 'fast' ? 200 : (speed === 'slow' ? 700 : 400)
  const animate = o.animate !== false
  let animatedBlocks = 0
  out.slides.forEach((s, si) => {
    if (!s || typeof s !== 'object') return
    const layout = String(s.layout || '')
    const tr = layout === 'cover' || layout === 'section' ? (o.coverTransition || 'fade') : transition
    s.motion = { transition: tr, speed, durationMs, autoAdvance: Boolean(o.autoAdvance) }
    let order = 0
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      if (!b || typeof b !== 'object') continue
      if (layout === 'cover' && !animate) continue
      if (!b.attrs || typeof b.attrs !== 'object') b.attrs = {}
      const type = ANIMATIONS[(order + si) % ANIMATIONS.length]
      b.attrs.animation = { type, order: ++order, delayMs: order * 120, trigger: 'onClick' }
      animatedBlocks++
    }
  })
  out.motion = { transition, speed, durationMs, animate, animatedBlocks, slides: out.slides.length, aiLabel: AI_LABEL }
  return { ok: true, doc: out, motion: out.motion }
}

function applyClickableToc(doc) {
  const src = doc && typeof doc === 'object' ? doc : {}
  const out = JSON.parse(JSON.stringify(src))
  const slides = Array.isArray(out.slides) ? out.slides : (out.slides = [])
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const entries = []
  slides.forEach((s, i) => {
    if (!s || typeof s !== 'object') return
    const lay = String(s.layout || '')
    if (lay === 'toc' || lay === 'cover' || lay === 'ending') return
    entries.push({ index: i + 1, slideKey: String(s.key || `s${i}`), title: String(s.title || `第 ${i + 1} 页`).slice(0, 80) })
  })
  const tocBlocks = [{ id: schema.genId('b'), type: 'bullets', text: entries.map((e) => `${e.index}. ${e.title}`).join('\n'), attrs: { tocEntries: entries, clickable: true }, origin: 'inference', anchors: [], locked: false }]
  let toc = slides.find((s) => s && s.layout === 'toc')
  if (toc) {
    toc.blocks = tocBlocks
    toc.tocEntries = entries
  } else {
    toc = { id: schema.genId('slide'), key: 'toc', layout: 'toc', title: '目录', blocks: tocBlocks, notes: '点击目录条目可跳转到对应页', minutes: 0.5, anchors: [], tocEntries: entries }
    slides.splice(Math.min(1, slides.length), 0, toc)
  }
  return { ok: true, doc: out, tocEntries: entries, tocSlideKey: toc.key }
}

function slidePlan(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  let acc = 0
  return slides.map((s, i) => {
    const minutes = Number(s.minutes) > 0 ? Number(s.minutes) : 1
    const start = acc
    acc += minutes
    return { index: i + 1, key: String(s.key || `s${i}`), title: String(s.title || ''), layout: String(s.layout || ''), notes: String(s.notes || ''), minutes, startMinute: start, endMinute: acc, motion: s.motion || null }
  })
}

function presenterData(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const plan = slidePlan(a)
  const total = plan.reduce((n, s) => n + s.minutes, 0)
  return { ok: true, slides: plan.map((s, i) => ({ ...s, nextTitle: i + 1 < plan.length ? plan[i + 1].title : '', nextNotes: i + 1 < plan.length ? plan[i + 1].notes : '', percent: total ? Math.round((s.endMinute / total) * 100) : 0 })), totalMinutes: total, aiLabel: AI_LABEL }
}

function buildPresenterHtml(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const pd = presenterData(a)
  const label = (a.meta && a.meta.aiLabel) || AI_LABEL
  const payload = JSON.stringify({ title: a.title || '演示文稿', label, slides: pd.slides, totalMinutes: pd.totalMinutes }).replace(/</g, '\\u003c')
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ai-generated" content="true"><meta name="ai-tool" content="StudyBuddy"><meta name="ai-label" content="${escHtml(label)}">
<title>${escHtml(a.title || '演示文稿')} · 演示者视图</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#0b1020;color:#e5e7eb}
#wrap{display:grid;grid-template-columns:1.2fr .8fr;grid-template-rows:auto 1fr auto;height:100%;gap:10px;padding:12px}
#top{grid-column:1/3;display:flex;align-items:center;gap:12px;flex-wrap:wrap}#top .sp{flex:1}
#timer{font-size:28px;font-weight:800;font-variant-numeric:tabular-nums;color:#34d399}.warn{color:#fbbf24!important}
button{font:inherit;font-size:13px;padding:5px 10px;border:1px solid #475569;border-radius:6px;background:#1e293b;color:#e5e7eb;cursor:pointer}
#cur,#side{background:#111827;border:1px solid #334155;border-radius:12px;padding:14px;overflow:auto}
#cur h1{font-size:24px;margin:0 0 8px}#cur .meta{font-size:12px;color:#94a3b8}
#notes{white-space:pre-wrap;line-height:1.8;font-size:18px;margin-top:10px}
#side h2{font-size:15px;margin:0 0 8px;color:#93c5fd}#next{font-size:15px;line-height:1.6}#next .n{font-size:12px;color:#94a3b8;white-space:pre-wrap;margin-top:6px}
#list{list-style:none;padding:0;margin:12px 0 0;font-size:13px}#list li{padding:3px 0;color:#cbd5e1}#list li.cur{color:#34d399;font-weight:700}
#bar{grid-column:1/3;display:flex;align-items:center;gap:10px;font-size:12px;color:#94a3b8}
#prog{flex:1;height:8px;background:#1e293b;border-radius:6px;overflow:hidden}#prog i{display:block;height:100%;width:0;background:#4d8bfe}
</style></head><body>
<div id="wrap">
  <div id="top"><strong id="doc-title"></strong><span id="pos"></span><span class="sp"></span><span>剩余时间</span><span id="timer">00:00</span><button id="btn-pause" type="button">暂停/继续</button><button id="btn-reset" type="button">重置计时</button><button id="btn-prev" type="button">上一页</button><button id="btn-next" type="button">下一页</button></div>
  <div id="cur"><h1 id="title"></h1><div class="meta" id="meta"></div><div id="notes"></div></div>
  <div id="side"><h2>下一页</h2><div id="next"></div><h2 style="margin-top:14px">全部页面</h2><ul id="list"></ul></div>
  <div id="bar"><span id="label"></span><span id="prog"><i></i></span><span id="pct"></span></div>
</div>
<script>
(function(){
'use strict';
var D = ${payload};
var cur = 0, remaining = Math.round(D.totalMinutes * 60), running = true, last = Date.now();
function el(id){ return document.getElementById(id); }
function render(){
  var s = D.slides[cur] || { title: '', notes: '', index: 1, minutes: 1 };
  el('doc-title').textContent = D.title;
  el('pos').textContent = '第 ' + (cur + 1) + ' / ' + D.slides.length + ' 页';
  el('title').textContent = s.title || '';
  el('meta').textContent = '版式 ' + (s.layout || '') + ' · 建议 ' + (s.minutes || 1) + ' 分钟 · 本页 ' + (s.startMinute || 0) + '~' + (s.endMinute || 0) + ' 分钟';
  el('notes').textContent = s.notes || '（本页暂无讲稿）';
  el('next').innerHTML = '';
  var nt = document.createElement('div'); nt.textContent = s.nextTitle || '（已是最后一页）'; el('next').appendChild(nt);
  if (s.nextNotes){ var nn = document.createElement('div'); nn.className = 'n'; nn.textContent = s.nextNotes; el('next').appendChild(nn); }
  el('label').textContent = D.label + ' · StudyBuddy';
  el('list').innerHTML = '';
  D.slides.forEach(function(x, i){ var li = document.createElement('li'); li.textContent = (i + 1) + '. ' + x.title; if (i === cur) li.className = 'cur'; el('list').appendChild(li); });
  el('prog').firstChild.style.width = (s.percent || 0) + '%';
  el('pct').textContent = (s.percent || 0) + '%';
}
function tick(){
  var now = Date.now(); if (running){ remaining -= Math.round((now - last) / 1000); if (remaining < 0) remaining = 0; }
  last = now;
  var m = Math.floor(remaining / 60), sec = remaining % 60;
  var t = el('timer'); t.textContent = String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  t.className = remaining <= 60 ? 'warn' : '';
}
el('btn-prev').onclick = function(){ if (cur > 0){ cur--; render(); } };
el('btn-next').onclick = function(){ if (cur < D.slides.length - 1){ cur++; render(); } };
el('btn-pause').onclick = function(){ running = !running; last = Date.now(); };
el('btn-reset').onclick = function(){ remaining = Math.round(D.totalMinutes * 60); running = true; last = Date.now(); tick(); };
document.addEventListener('keydown', function(ev){
  var tag = (ev.target && ev.target.tagName || '').toLowerCase(); if (tag === 'input' || tag === 'textarea') return;
  if (ev.key === 'ArrowRight' || ev.key === 'PageDown' || ev.key === ' '){ ev.preventDefault(); el('btn-next').click(); }
  if (ev.key === 'ArrowLeft' || ev.key === 'PageUp'){ ev.preventDefault(); el('btn-prev').click(); }
  if (ev.key.toLowerCase() === 't'){ el('btn-pause').click(); }
});
render(); tick(); setInterval(tick, 1000);
window.__sbPresenter = { get cur(){ return cur; }, next: function(){ el('btn-next').click(); }, total: D.slides.length, remaining: function(){ return remaining; } };
})();
</script>
</body></html>`
  return { ok: true, html, slides: pd.slides.length, totalMinutes: pd.totalMinutes, aiLabel: label }
}

// ---------- 研究：分析图表 / 统计建议 / 代码 / 可复现说明 / 海报 ----------

function statsOf(values) {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b)
  if (!v.length) return { n: 0, mean: null, median: null, min: null, max: null, sd: null }
  const mean = v.reduce((a, b) => a + b, 0) / v.length
  const median = v.length % 2 ? v[Math.floor(v.length / 2)] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2
  const sd = v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1)) : 0
  return { n: v.length, mean: Math.round(mean * 100) / 100, median: Math.round(median * 100) / 100, min: v[0], max: v[v.length - 1], sd: Math.round(sd * 100) / 100 }
}

function researchAnalysis(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const title = clean(p.title || '研究数据分析', 120)
  const raw = Array.isArray(p.data) ? p.data : []
  const rows = raw.map((d) => {
    if (typeof d === 'number') return { label: String(rows_label(raw, d)), value: d }
    const x = d && typeof d === 'object' ? d : {}
    return { label: clean(x.label || x.name || '', 60), value: Number(x.value), group: clean(x.group || '', 40) }
  }).filter((r) => r.label && Number.isFinite(r.value))
  if (!rows.length) return { ok: false, error: 'data-required', message: '请提供至少一条数据（label + 数值 value）' }
  const values = rows.map((r) => r.value)
  const stats = statsOf(values)
  const groups = Array.from(new Set(rows.map((r) => r.group).filter(Boolean)))
  let methodSuggestion = '描述统计（均值/中位数/标准差）+ 可视化'
  if (p.x && Array.isArray(p.x) && Array.isArray(p.y) && p.x.length === p.y.length && p.x.length >= 3) methodSuggestion = '相关分析 / 线性回归（检查线性、残差与异常值；报告 r 或 R² 与 p 值）'
  else if (groups.length >= 2) methodSuggestion = '组间比较：独立样本 t 检验（2 组）或单因素方差分析（≥3 组），先检验正态性与方差齐性；非参数可用 Mann-Whitney U / Kruskal-Wallis'
  else if (String(p.dataType || '') === 'categorical') methodSuggestion = '分类数据：频数统计 + 卡方检验（期望频数 ≥5）'
  // 内联 SVG 柱状图
  const max = Math.max(1, ...values)
  const min = Math.min(0, ...values)
  const w = Math.max(360, rows.length * 84 + 80)
  const h = 240
  const bars = rows.map((r, i) => {
    const bh = Math.round(((r.value - min) / (max - min || 1)) * 150)
    const x = 60 + i * 84
    const y = 190 - bh
    return `<g><rect x="${x}" y="${y}" width="52" height="${Math.max(1, bh)}" rx="4" fill="#4d6bfe"><title>${escHtml(r.label)}: ${r.value}</title></rect><text x="${x + 26}" y="${y - 6}" font-size="11" text-anchor="middle" fill="#1f2328">${escHtml(r.value)}</text><text x="${x + 26}" y="208" font-size="11" text-anchor="middle" fill="#475467">${escHtml(r.label.slice(0, 8))}</text></g>`
  }).join('')
  const chartSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${escHtml(title)}"><title>${escHtml(title)} · AI 生成（需人工核对）</title><rect width="${w}" height="${h}" fill="#ffffff"/><line x1="50" y1="190" x2="${w - 20}" y2="190" stroke="#94a3b8"/><text x="60" y="18" font-size="12" fill="#1f2328">${escHtml(title)} · ${escHtml(AI_LABEL)}</text>${bars}</svg>`
  const py = [
    '# Python 可复现分析片段（StudyBuddy 生成，需人工核对）',
    'import pandas as pd',
    'from scipy import stats',
    'data = pd.DataFrame(' + JSON.stringify(rows) + ')',
    "print(data['value'].describe())",
    groups.length >= 2 ? "groups = [g['value'].tolist() for _, g in data.groupby('group')]\nprint(stats.f_oneway(*groups) if len(groups) > 2 else stats.ttest_ind(*groups[:2]))" : "print('建议先按组拆分后做 t 检验/方差分析')",
  ].join('\n')
  const rcode = [
    '# R 可复现分析片段（StudyBuddy 生成，需人工核对）',
    'df <- data.frame(' + JSON.stringify(rows) + ')',
    'summary(df$value)',
    'sd(df$value, na.rm = TRUE)',
  ].join('\n')
  const analysis = {
    title, rows, stats, groupCount: groups.length, methodSuggestion, chartSvg,
    code: { python: py, R: rcode },
    reproducibility: '数据来源与采集时间：____；分析环境：Python 3 / R 版本____；脚本与原始数据应一并归档，报告需说明缺失值与异常值处理方式。',
    aiLabel: AI_LABEL, createdAt: Date.now(),
  }
  return { ok: true, analysis, aiLabel: AI_LABEL }
}
function rows_label(raw, d) { return '项目 ' + (raw.indexOf(d) + 1) }

function buildResearchPoster(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const label = (a.meta && a.meta.aiLabel) || AI_LABEL
  const sections = Array.isArray(doc.sections) ? doc.sections : []
  const title = String(a.title || '研究海报')
  const blocksHtml = sections.map((s) => `<section><h2>${escHtml(s.title || '')}</h2>${(Array.isArray(s.blocks) ? s.blocks : []).map((b) => `<p>${escHtml(String(b.text || '').replace(/\n/g, '<br>'))}</p>`).join('')}</section>`).join('')
  const matrix = Array.isArray(doc.evidenceMatrix) ? doc.evidenceMatrix : []
  const matrixHtml = matrix.length ? `<section><h2>证据矩阵</h2><table><thead><tr><th>主张</th><th>立场</th><th>来源</th><th>说明</th></tr></thead><tbody>${matrix.map((r) => `<tr><td>${escHtml(r.claim || '')}</td><td>${escHtml(r.stanceLabel || r.stance || '')}</td><td>${escHtml((r.sources || []).join(', '))}</td><td>${escHtml(r.note || '')}</td></tr>`).join('')}</tbody></table></section>` : ''
  const refs = Array.isArray(doc.references) ? doc.references : []
  const refsHtml = refs.length ? `<section><h2>参考文献</h2><ol>${refs.map((r) => `<li>${escHtml([Array.isArray(r.authors) ? r.authors.join(', ') : '', r.title, r.year, r.journal || r.publisher || '', r.doi ? 'DOI:' + r.doi : ''].filter(Boolean).join('. '))}</li>`).join('')}</ol></section>` : ''
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="ai-generated" content="true"><meta name="ai-tool" content="StudyBuddy"><meta name="ai-label" content="${escHtml(label)}"><title>${escHtml(title)} · 海报</title><style>body{margin:0;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f1f5f9;color:#0f172a}.poster{max-width:1100px;margin:20px auto;background:#fff;border:1px solid #cbd5e1;border-radius:14px;padding:28px 32px}.poster h1{font-size:30px;margin:0 0 6px}.ai{font-size:12px;color:#7a5a00;background:#fff8e6;border:1px solid #e0b64a;border-radius:6px;padding:4px 8px;display:inline-block;margin-bottom:14px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}section{border-top:2px solid #4d6bfe;padding-top:8px}h2{font-size:17px;margin:4px 0 8px}p{font-size:14px;line-height:1.65;margin:6px 0}table{border-collapse:collapse;width:100%;font-size:12.5px}th,td{border:1px solid #cbd5e1;padding:4px 6px;text-align:left}footer{margin-top:16px;font-size:11px;color:#64748b}@media print{body{background:#fff}.poster{border:0;margin:0;max-width:none}}</style></head><body><div class="poster"><h1>${escHtml(title)}</h1><div class="ai">${escHtml(label)}</div><div class="grid">${blocksHtml}${matrixHtml}${refsHtml}</div><footer>${escHtml(label)} · StudyBuddy 海报（离线单文件，可打印）</footer></div></body></html>`
  return { ok: true, html, title, sections: sections.length, aiLabel: label }
}

// ---------- 论文：过程管理 ----------

const CHECKLISTS = {
  journal: ['论文题目与摘要（250 字内）符合期刊要求', '关键词 3~5 个', '作者信息与单位完整（盲审版已去除）', '图表清单与编号连续、有标题与来源', '参考文献格式符合期刊要求（GB/T 7714 / APA 等）', '所有引用真实可核验（DOI/URL）', 'AI 使用声明已填写并签字/单独成页', '投稿信 cover letter 已准备', '利益冲突与基金声明', '查重自查完成（正式查重以学校/期刊系统为准）'],
  conference: ['摘要符合会议字数与格式要求', '主题与会议 track 匹配', '页数限制符合模板', '匿名/非匿名版本按会议要求准备', '图表与参考文献格式符合模板', 'AI 使用声明符合会议要求', '答辩/海报材料准备', '注册与版权表'],
  thesis: ['封面/扉页信息完整', '中英文摘要与关键词', '目录、页码、页边距、字体行距符合学校模板', '文献综述独立成章', '研究方法/数据/伦理/局限章节完整', '参考文献格式统一（GB/T 7714）', '致谢与附录', 'AI 使用声明单独成页', '盲审版去作者信息且保留 AI 声明', '查重与格式检查完成'],
  course: ['题目与课程要求一致', '摘要/引言/正文/结论结构完整', '论证地图：论点-依据-推理-反驳', '参考文献真实可核验', '格式（字体/行距/页码）符合要求', 'AI 使用声明与初稿标注（如使用初稿模式）', '提交前查重自查'],
}

function paperProcess(artifact, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const genre = ['journal', 'conference', 'thesis', 'course'].includes(String(o.genre || doc.genre || '')) ? String(o.genre || doc.genre) : 'course'
  const title = String(a.title || o.title || '论文题目').slice(0, 160)
  const author = String(doc.author || o.author || '作者姓名')
  const sections = Array.isArray(doc.sections) ? doc.sections : []
  const filled = sections.filter((s) => Array.isArray(s.blocks) && s.blocks.some((b) => String(b && b.text || '').trim().length >= 20)).length
  const argCount = Array.isArray(doc.argumentMap) ? doc.argumentMap.length : 0
  const rubric = doc.rubric && typeof doc.rubric === 'object' ? doc.rubric : null
  const annotations = Array.isArray(doc.annotations) ? doc.annotations : []
  const stages = [
    { key: 'outline', label: '提纲', done: sections.length > 0, detail: `${sections.length} 个章节` },
    { key: 'argument', label: '论证地图', done: argCount > 0, detail: `${argCount} 条论点` },
    { key: 'draft', label: '初稿', done: filled >= Math.max(1, Math.ceil(sections.length * 0.8)) && filled > 0, detail: `${filled}/${sections.length} 章有实质内容` },
    { key: 'revision', label: '修改', done: Boolean(doc.writing || doc.aiStyle || doc.similarity), detail: doc.rubric ? `Rubric ${doc.rubric.total || '—'} 分` : '尚未评分' },
    { key: 'defense', label: '答辩准备', done: Boolean(doc.process && Array.isArray(doc.process.defenseQuestions) && doc.process.defenseQuestions.length), detail: '答辩问题预测与讲稿' },
  ]
  const checklist = (CHECKLISTS[genre] || CHECKLISTS.course).map((label, i) => ({ id: `chk_${i + 1}`, label, required: true, done: false }))
  const coverLetter = [
    `尊敬的编辑/评审专家：`,
    '',
    `您好！我们谨向贵刊/会议投稿题为《${title}》的论文。`,
    `本文围绕研究问题开展研究，主要贡献包括：①____；②____；③____。`,
    `我们声明：本文为原创成果，未在其他期刊/会议公开发表，不存在一稿多投与利益冲突；所有引用文献真实可核验；如使用 AI 工具，已在文中如实填写《AI 使用声明》并说明使用范围，AI 不替代作者的研究设计与数据真实性责任。`,
    '',
    `通讯作者：${author}`,
    `单位：____　邮箱：____　日期：____`,
    '',
    `（本模板由 StudyBuddy 生成，${AI_LABEL}）`,
  ].join('\n')
  const reviewerResponse = [
    '审稿意见回复模板（逐条回复）',
    '',
    '感谢审稿专家的宝贵意见。我们已逐条修改并在正文中标注修改位置：',
    '',
    '意见 1：____',
    '回复：感谢指出。我们已……（修改位置：第 __ 节第 __ 段）。',
    '',
    '意见 2：____',
    '回复：……',
    '',
    `（本模板由 StudyBuddy 生成，${AI_LABEL}）`,
  ].join('\n')
  const defenseQuestions = []
  const heur = [
    (t) => `为什么选择研究「${t}」？其理论意义与现实意义是什么？`,
    (t) => `「${t}」部分的研究方法与数据是否足以支撑结论？可能的局限是什么？`,
    (t) => `「${t}」与已有研究相比，创新点在哪里？`,
    (t) => `如果重新做这项研究，你会在「${t}」上做哪些改进？`,
  ]
  sections.slice(0, 6).forEach((s, i) => {
    const t = String(s.title || '').trim()
    if (!t) return
    defenseQuestions.push({ question: heur[i % heur.length](t), basis: 'inference', answerHint: `围绕「${t}」准备 2~3 句要点，并准备一处原文/数据依据` })
  })
  if (!defenseQuestions.length) defenseQuestions.push({ question: '请用三句话概括本文的核心问题、方法与结论。', basis: 'inference', answerHint: '问题—方法—结论各一句' })
  const revisionPlan = annotations.slice(0, 12).flatMap((a) => (a.comments || []).slice(0, 2).map((c, j) => ({ id: `rev_${a.blockId || 'b'}_${j}`, sectionKey: a.sectionKey || '', blockId: a.blockId || '', task: c.message, priority: c.severity === 'medium' ? 'high' : 'medium', status: 'todo' })))
  if (rubric && Array.isArray(rubric.criteria)) {
    for (const c of rubric.criteria) if (c.score < 75) revisionPlan.push({ id: `rev_rubric_${c.key}`, task: `${c.label}：${c.comments || '按 Rubric 建议改进'}`, priority: c.score < 60 ? 'high' : 'medium', status: 'todo' })
  }
  const process = { schemaVersion: 1, genre, stages, checklist, coverLetter, reviewerResponse, defenseQuestions, revisionPlan: revisionPlan.slice(0, 20), updatedAt: Date.now(), aiLabel: AI_LABEL }
  return { ok: true, process, aiLabel: AI_LABEL }
}

module.exports = {
  AI_LABEL,
  buildUnitPlan,
  checkVisualAssets,
  applySlideMotion,
  applyClickableToc,
  slidePlan,
  presenterData,
  buildPresenterHtml,
  researchAnalysis,
  buildResearchPoster,
  paperProcess,
  statsOf,
}
