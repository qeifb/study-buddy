'use strict'

// 教学课件交互 HTML（M4b / 计划 2.4 P1）：离线单文件、内联脚本零网络、可打印讲义
// 支持互动组件：测验/投票/拖拽分类/热点标注/翻卡/时间线/对比表/计算器/互动图/音视频/进度追踪
const schema = require('../artifacts/schema')

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function appVersion() {
  try {
    const pkg = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch { return '' }
}

function plainText(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((b) => String((b && b.text) || '')).filter(Boolean).join('\n')
}

function renderBlockHtml(b, pageKey) {
  const x = b && typeof b === 'object' ? b : {}
  const type = String(x.type || 'paragraph')
  const text = esc(x.text || '')
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  if (type === 'bullets' || type === 'numbered') {
    const tag = type === 'numbered' ? 'ol' : 'ul'
    const items = String(x.text || '').split(/\r?\n/).map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
    return `<${tag}>${items.map((l) => `<li>${esc(l)}</li>`).join('')}</${tag}>`
  }
  if (type === 'table' || type === 'compare') {
    const rows = Array.isArray(attrs.rows) ? attrs.rows : []
    if (!rows.length) return `<p>${text}</p>`
    const head = Array.isArray(rows[0]) ? rows[0] : [rows[0]]
    const body = rows.slice(1).map((r) => `<tr>${(Array.isArray(r) ? r : [r]).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')
    return `<table class="cmp-table"><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table>`
  }
  if (type === 'quote') return `<blockquote>${text}</blockquote>`
  if (type === 'callout') return `<div class="callout">${text}</div>`
  if (type === 'formula' || type === 'code') return `<pre class="plain">${text}</pre>`
  if (type === 'image') {
    const alt = esc(attrs.alt || attrs.caption || '课件图片')
    const src = String(attrs.src || '')
    if (/^data:image\//i.test(src)) return `<figure><img src="${esc(src)}" alt="${alt}" style="max-width:100%"><figcaption>${esc(attrs.caption || alt)}</figcaption></figure>`
    return `<div class="img-placeholder" role="img" aria-label="${alt}">［图片占位：${alt}（离线不加载外链）］</div>`
  }
  if (type === 'chart') {
    const values = Array.isArray(attrs.values) ? attrs.values.map(Number).filter((n) => Number.isFinite(n)) : []
    const labels = Array.isArray(attrs.labels) ? attrs.labels.map(String) : []
    if (!values.length) return `<p>${text}</p>`
    const max = Math.max(1, ...values)
    const bars = values.map((v, i) => {
      const h = Math.round((v / max) * 120)
      return `<g><rect x="${i * 70 + 10}" y="${140 - h}" width="44" height="${h}" rx="4" fill="#4d6bfe"></rect><text x="${i * 70 + 32}" y="156" font-size="11" text-anchor="middle" fill="#475467">${esc(labels[i] || i + 1)}</text><text x="${i * 70 + 32}" y="${132 - h}" font-size="11" text-anchor="middle" fill="#1f2328">${esc(v)}</text></g>`
    }).join('')
    const w = Math.max(200, values.length * 70 + 20)
    return `<div class="chart-wrap"><svg viewBox="0 0 ${w} 165" width="${w}" height="165" role="img" aria-label="${esc(attrs.seriesName || '柱状图')}">${bars}</svg><div class="field-tip">${esc(attrs.seriesName || '')}${attrs.unit ? '（单位：' + esc(attrs.unit) + '）' : ''}${attrs.source ? ' · 来源：' + esc(attrs.source) : ''}</div></div>`
  }
  if (type === 'quiz') {
    const options = Array.isArray(attrs.options) ? attrs.options.map(String) : []
    const answer = attrs.answer === undefined || attrs.answer === null ? '' : attrs.answer
    const ansText = Array.isArray(answer) ? answer.join(',') : String(answer)
    const opts = options.map((o, i) => {
      const letter = String.fromCharCode(65 + i)
      return `<label class="q-opt"><input type="radio" name="q_${esc(x.id || pageKey)}" value="${esc(letter)}"> ${esc(letter)}. ${esc(o)}</label>`
    }).join('')
    return `<div class="quiz" data-quiz="${esc(x.id || pageKey)}" data-answer="${esc(ansText)}"><div class="q-title">${text}</div>${opts}<button type="button" class="btn q-check">检查答案</button><div class="q-feedback" aria-live="polite"></div><div class="q-exp" hidden>${attrs.explanation ? '解析：' + esc(attrs.explanation) : ''}</div></div>`
  }
  return `<p>${text}</p>`
}

function renderInteractionHtml(it, idx) {
  const x = it && typeof it === 'object' ? it : {}
  const id = `int_${idx}`
  const type = String(x.type || 'quiz')
  const prompt = esc(x.prompt || '')
  const options = Array.isArray(x.options) ? x.options.map(String) : []
  const answer = Array.isArray(x.answer) ? x.answer.join(',') : String(x.answer === undefined || x.answer === null ? '' : x.answer)
  const exp = x.explanation ? `<div class="q-exp" hidden>解析：${esc(x.explanation)}</div>` : ''
  if (type === 'quiz') {
    const opts = options.map((o, i) => `<label class="q-opt"><input type="radio" name="${id}" value="${String.fromCharCode(65 + i)}"> ${String.fromCharCode(65 + i)}. ${esc(o)}</label>`).join('')
    return `<div class="interactive quiz" data-interactive="${id}" data-type="quiz" data-answer="${esc(answer)}"><div class="int-tag">随堂测验</div><div class="q-title">${prompt}</div>${opts}<button type="button" class="btn q-check">提交答案</button><div class="q-feedback" aria-live="polite"></div>${exp}</div>`
  }
  if (type === 'vote') {
    const opts = options.map((o, i) => `<button type="button" class="btn vote-opt" data-vote="${i}">${esc(o)}</button>`).join('')
    return `<div class="interactive vote" data-interactive="${id}" data-type="vote"><div class="int-tag">课堂投票</div><div class="q-title">${prompt}</div><div class="vote-opts">${opts}</div><div class="vote-result" aria-live="polite"></div></div>`
  }
  if (type === 'drag') {
    // options 前一半为条目，后一半为分类；answer 可为 "条目:分类" 映射或默认平均分配
    const items = options.length >= 2 ? options.slice(0, Math.ceil(options.length / 2)) : ['条目一', '条目二']
    const cats = options.length >= 4 ? options.slice(Math.ceil(options.length / 2)) : ['分类 A', '分类 B']
    const itemHtml = items.map((o, i) => `<div class="drag-item" draggable="true" data-item="${i}" tabindex="0">${esc(o)}</div>`).join('')
    const catHtml = cats.map((c, i) => `<div class="drop-zone" data-cat="${i}" tabindex="0"><div class="drop-title">${esc(c)}</div><div class="drop-items"></div></div>`).join('')
    return `<div class="interactive drag" data-interactive="${id}" data-type="drag" data-answer="${esc(answer)}"><div class="int-tag">拖拽分类</div><div class="q-title">${prompt}</div><div class="drag-pool">${itemHtml}</div><div class="drop-zones">${catHtml}</div><div class="q-feedback" aria-live="polite"></div></div>`
  }
  if (type === 'hotspot') {
    const labels = options.length ? options : ['要点 1', '要点 2']
    const dots = labels.map((o, i) => `<button type="button" class="hotspot" style="left:${18 + i * 28}%;top:${30 + (i % 2) * 28}%" data-label="${esc(o)}" aria-label="${esc(o)}">${i + 1}</button>`).join('')
    return `<div class="interactive hotspot-wrap" data-interactive="${id}" data-type="hotspot"><div class="int-tag">热点标注</div><div class="q-title">${prompt}</div><div class="hotspot-canvas"><div class="hotspot-diagram" aria-hidden="true">互动示意图</div>${dots}</div><div class="hotspot-info" aria-live="polite">点击编号查看标注</div></div>`
  }
  if (type === 'flip') {
    const cards = (options.length ? options : ['概念', '解释']).map((o, i) => `<button type="button" class="flip-card" data-flip="${i}"><span class="flip-front">${esc(o)}</span><span class="flip-back">${esc((Array.isArray(x.answers) && x.answers[i]) || x.explanation || '点击查看要点')}</span></button>`).join('')
    return `<div class="interactive flip" data-interactive="${id}" data-type="flip"><div class="int-tag">翻卡</div><div class="q-title">${prompt}</div><div class="flip-grid">${cards}</div></div>`
  }
  if (type === 'timeline') {
    const steps = options.length ? options : ['步骤一', '步骤二']
    return `<div class="interactive" data-interactive="${id}" data-type="timeline"><div class="int-tag">时间线</div><div class="q-title">${prompt}</div><ol class="timeline-list">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>`
  }
  if (type === 'compare') {
    const half = Math.max(1, Math.floor(options.length / 2))
    const a = options.slice(0, half)
    const b = options.slice(half)
    return `<div class="interactive" data-interactive="${id}" data-type="compare"><div class="int-tag">对比表</div><div class="q-title">${prompt}</div><table class="cmp-table"><thead><tr><th>维度</th><th>要点 A</th><th>要点 B</th></tr></thead><tbody>${a.map((x1, i) => `<tr><td>${i + 1}</td><td>${esc(x1)}</td><td>${esc(b[i] || '—')}</td></tr>`).join('')}</tbody></table></div>`
  }
  if (type === 'calculator') {
    return `<div class="interactive calc" data-interactive="${id}" data-type="calculator"><div class="int-tag">计算器</div><div class="q-title">${prompt}</div><div class="calc-row"><input type="number" class="calc-a" aria-label="数值 A" placeholder="数值 A"> <select class="calc-op" aria-label="运算"><option value="+">＋</option><option value="-">－</option><option value="*">×</option><option value="/">÷</option></select> <input type="number" class="calc-b" aria-label="数值 B" placeholder="数值 B"> <button type="button" class="btn calc-go">计算</button></div><div class="calc-result" aria-live="polite"></div>${exp}</div>`
  }
  if (type === 'media') {
    return `<div class="interactive" data-interactive="${id}" data-type="media"><div class="int-tag">音视频嵌入</div><div class="q-title">${prompt}</div><div class="img-placeholder">离线单文件不加载外链音视频；请由教师在本机播放或嵌入本地文件。</div>${exp}</div>`
  }
  if (type === 'progress') {
    const steps = options.length ? options : ['完成本页学习']
    return `<div class="interactive progress" data-interactive="${id}" data-type="progress"><div class="int-tag">进度追踪</div><div class="q-title">${prompt}</div>${steps.map((s, i) => `<label class="prog-step"><input type="checkbox" class="prog-chk" data-step="${i}"> ${esc(s)}</label>`).join('')}<div class="prog-bar"><div class="prog-fill"></div></div><div class="prog-text" aria-live="polite">0 / ${steps.length}</div></div>`
  }
  return `<div class="interactive" data-interactive="${id}" data-type="${esc(type)}"><div class="int-tag">互动</div><div class="q-title">${prompt}</div>${exp}</div>`
}

function renderCoursewareInteractiveHtml(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
  const pages = Array.isArray(doc.pages) ? doc.pages : []
  if (!pages.length) return { ok: false, error: 'empty-courseware', message: '课件为空，无法导出交互 HTML' }
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const ver = appVersion()
  const nowIso = new Date().toISOString()
  const acc = doc.accessibility && typeof doc.accessibility === 'object' ? doc.accessibility : {}
  const interactions = Array.isArray(doc.interactions) ? doc.interactions : []
  const title = String(a.title || '教学课件')
  const objectives = Array.isArray(doc.objectives) ? doc.objectives : []
  const pagesHtml = pages.map((p, pi) => {
    const blocks = Array.isArray(p.blocks) ? p.blocks : []
    const body = blocks.map((b) => renderBlockHtml(b, p.key || ('p' + pi))).join('\n')
    const its = interactions.filter((it) => it && (it.pageKey === p.key || it.pageKey === p.id))
    const intHtml = its.map((it, ii) => renderInteractionHtml(it, `${pi}_${ii}`)).join('\n')
    return `<section class="page${pi === 0 ? ' active' : ''}" data-page="${pi}" data-key="${esc(p.key || '')}" aria-label="第 ${pi + 1} 页：${esc(p.title || '')}">
<div class="page-head"><span class="page-no">第 ${pi + 1} / ${pages.length} 页 · ${esc(p.layout || 'content')}${p.minutes ? ' · ' + esc(p.minutes) + ' 分钟' : ''}</span><h2>${esc(p.title || '')}</h2></div>
<div class="page-body">${body}</div>
${intHtml ? `<div class="page-interactions">${intHtml}</div>` : ''}
${p.notes ? `<div class="notes"><strong>教师话术 / 讲稿：</strong>${esc(p.notes)}</div>` : ''}
</section>`
  }).join('\n')
  const html = `<!DOCTYPE html>
<html lang="${esc(a.lang || 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ai-generated" content="${manual ? 'false' : 'true'}">
${manual ? '' : `<meta name="ai-tool" content="StudyBuddy">
<meta name="ai-version" content="${esc(ver)}">
<meta name="ai-generated-at" content="${esc(nowIso)}">
<meta name="ai-label" content="${esc(label)}">`}
<title>${esc(title)} · 互动课件（离线单文件）</title>
<style>
*{box-sizing:border-box}html,body{margin:0;font-family:system-ui,"Microsoft YaHei","PingFang SC",sans-serif;background:#f4f6fa;color:#1f2328}
body.dyslexia{font-family:"Comic Sans MS","Arial Rounded MT Bold",Verdana,sans-serif;letter-spacing:.03em}
body.hc{background:#000;color:#fff}body.hc .page{background:#000;color:#fff;border-color:#fff}body.hc .callout{background:#111;color:#fff;border-color:#ffd400}body.hc .btn{background:#000;color:#fff;border-color:#fff}
#top{position:sticky;top:0;z-index:5;display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px 12px;background:#fff;border-bottom:1px solid #d9e0ea}
#top .sp{flex:1}#top button,#top select{font:inherit;font-size:13px;padding:4px 8px;border:1px solid #cfd6e0;border-radius:6px;background:#fff;cursor:pointer}
main{max-width:920px;margin:0 auto;padding:18px 16px 40px}
.page{display:none;background:#fff;border:1px solid #d9e0ea;border-radius:12px;padding:20px 22px;margin-bottom:16px}
.page.active{display:block}
.page-head h2{margin:4px 0 10px;font-size:24px}.page-no{font-size:12px;color:#66707a}
.page-body p{line-height:1.75}.callout{padding:8px 12px;border-left:4px solid #4d6bfe;background:#eef2ff;border-radius:6px;margin:8px 0}
table.cmp-table{border-collapse:collapse;width:100%;margin:8px 0;font-size:14px}th,td{border:1px solid #d5dae1;padding:6px 8px;text-align:left}
.notes{margin-top:14px;padding:8px 10px;background:#f8fafc;border-radius:8px;font-size:13px;color:#475467;white-space:pre-wrap}
.btn{font:inherit;font-size:13px;padding:5px 10px;border:1px solid #4d6bfe;border-radius:6px;background:#4d6bfe;color:#fff;cursor:pointer}
.btn:hover{opacity:.9}.q-opt{display:block;margin:4px 0;cursor:pointer}.q-title{font-weight:650;margin-bottom:6px}
.interactive{border:1px dashed #9db4ff;border-radius:10px;padding:10px 12px;margin:10px 0;background:#f8faff}
.int-tag{display:inline-block;font-size:11px;color:#3b55d9;background:#e0e7ff;border-radius:4px;padding:1px 6px;margin-bottom:4px}
.q-feedback{margin-top:6px;font-size:13px;font-weight:600}.q-feedback.ok{color:#067647}.q-feedback.bad{color:#b42318}
.q-exp{margin-top:4px;font-size:12.5px;color:#475467}
.vote-opts{display:flex;gap:6px;flex-wrap:wrap}.vote-result{margin-top:6px;font-size:13px}
.drag-pool{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}.drag-item{padding:5px 10px;background:#fff;border:1px solid #cfd6e0;border-radius:8px;cursor:grab}
.drop-zones{display:flex;gap:10px;flex-wrap:wrap}.drop-zone{flex:1;min-width:160px;min-height:74px;border:1px dashed #9aa4b2;border-radius:8px;padding:6px;background:#fff}
.drop-title{font-size:12px;font-weight:700;color:#344054;margin-bottom:4px}.drop-items{display:flex;gap:6px;flex-wrap:wrap}
.hotspot-canvas{position:relative;height:140px;background:linear-gradient(135deg,#eef2ff,#f8faff);border-radius:8px;border:1px solid #d9e0ea}
.hotspot-diagram{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#98a2b3;font-size:13px}
.hotspot{position:absolute;width:26px;height:26px;border-radius:50%;border:2px solid #fff;background:#4d6bfe;color:#fff;cursor:pointer;font-weight:700}
.hotspot-info{margin-top:6px;font-size:13px;color:#344054}
.flip-grid{display:flex;gap:10px;flex-wrap:wrap}.flip-card{width:150px;height:90px;perspective:600px;border:0;background:none;cursor:pointer;padding:0}
.flip-card span{display:flex;align-items:center;justify-content:center;padding:8px;height:100%;border-radius:10px;border:1px solid #cfd6e0;background:#fff;font-size:13px;text-align:center}
.flip-card.flipped .flip-front{display:none}.flip-card .flip-back{display:none;background:#eef2ff}.flip-card.flipped .flip-back{display:flex}
.timeline-list{margin:6px 0;padding-left:22px}.calc-row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.calc-row input,.calc-row select{font:inherit;font-size:13px;padding:4px 6px;border:1px solid #cfd6e0;border-radius:6px;width:110px}
.calc-result{margin-top:6px;font-weight:650}.prog-step{display:block;margin:3px 0;font-size:13px}.prog-bar{height:10px;background:#e4e9f0;border-radius:6px;margin-top:6px;overflow:hidden}
.prog-fill{height:100%;width:0;background:#4d6bfe;transition:width .2s}.prog-text{font-size:12px;color:#475467;margin-top:3px}
.img-placeholder{padding:14px;border:1px dashed #cfd6e0;border-radius:8px;color:#66707a;font-size:13px;text-align:center;background:#fafbfc}
#foot{padding:8px 12px;font-size:12px;color:#5b6570;text-align:center}
@media print{#top{display:none}body{background:#fff}.page{display:block!important;border:0;padding:0;margin:0 0 18px;page-break-inside:avoid}.notes{background:#fff;border:1px solid #d9e0ea}.interactive{border-color:#9aa4b2}.q-exp{display:block!important}}
</style>
</head>
<body>
<div id="top">
  <strong>${esc(title)}</strong>
  <span class="page-indicator" id="page-ind">1 / ${pages.length}</span>
  <button type="button" id="btn-prev">上一页</button>
  <button type="button" id="btn-next">下一页</button>
  <button type="button" id="btn-print">打印讲义</button>
  <button type="button" id="btn-font-up" aria-label="增大字号">A+</button>
  <button type="button" id="btn-font-down" aria-label="减小字号">A-</button>
  <button type="button" id="btn-hc">高对比度</button>
  <button type="button" id="btn-dyslexia">读写障碍字体</button>
  <span class="sp"></span>
  <span class="field-tip" style="font-size:12px;color:#66707a">离线单文件 · 零网络</span>
</div>
<main>
<section class="objectives"><h2>学习目标</h2><ul>${objectives.map((o) => `<li>${esc(o)}</li>`).join('')}</ul></section>
${pagesHtml}
</main>
<div id="foot">${manual ? 'StudyBuddy' : esc(label)} · StudyBuddy v${esc(ver)} · 互动课件（离线单文件，可打印讲义）</div>
<script>
(function(){
'use strict';
var pages = Array.prototype.slice.call(document.querySelectorAll('.page'));
var cur = 0;
function show(i){ cur = Math.max(0, Math.min(pages.length - 1, i)); pages.forEach(function(p, k){ p.classList.toggle('active', k === cur); }); var ind = document.getElementById('page-ind'); if (ind) ind.textContent = (cur + 1) + ' / ' + pages.length; }
document.getElementById('btn-prev').onclick = function(){ show(cur - 1); };
document.getElementById('btn-next').onclick = function(){ show(cur + 1); };
document.getElementById('btn-print').onclick = function(){ try { window.print(); } catch (e) {} };
var fontPx = ${Number(acc.baseFontSize) || 16};
function applyFont(){ document.body.style.fontSize = fontPx + 'px'; }
document.getElementById('btn-font-up').onclick = function(){ fontPx = Math.min(30, fontPx + 2); applyFont(); };
document.getElementById('btn-font-down').onclick = function(){ fontPx = Math.max(12, fontPx - 2); applyFont(); };
document.getElementById('btn-hc').onclick = function(){ document.body.classList.toggle('hc'); };
document.getElementById('btn-dyslexia').onclick = function(){ document.body.classList.toggle('dyslexia'); };
${acc.dyslexiaFont ? "document.body.classList.add('dyslexia');" : ''}
${acc.highContrast ? "document.body.classList.add('hc');" : ''}
applyFont();

// 测验 / 互动测验：检查答案
document.querySelectorAll('.quiz').forEach(function(box){
  var btn = box.querySelector('.q-check'); if (!btn) return;
  btn.onclick = function(){
    var ans = String(box.getAttribute('data-answer') || '').toUpperCase().split(/[,，\\s]+/).filter(Boolean).sort().join(',');
    var picked = Array.prototype.slice.call(box.querySelectorAll('input[type=radio]:checked')).map(function(i){ return i.value.toUpperCase(); }).sort().join(',');
    var fb = box.querySelector('.q-feedback'); var exp = box.querySelector('.q-exp');
    if (!picked){ fb.textContent = '请先选择一个答案'; fb.className = 'q-feedback bad'; return; }
    var ok = ans && (picked === ans || (ans.length === 1 && picked === ans));
    fb.textContent = ok ? '回答正确！' : '再想一想（正确答案：' + (box.getAttribute('data-answer') || '') + '）';
    fb.className = 'q-feedback ' + (ok ? 'ok' : 'bad');
    if (exp) exp.hidden = false;
  };
});
// 投票
document.querySelectorAll('.vote').forEach(function(box){
  var counts = {};
  box.querySelectorAll('.vote-opt').forEach(function(btn){
    btn.onclick = function(){
      var k = btn.getAttribute('data-vote'); counts[k] = (counts[k] || 0) + 1;
      box.querySelector('.vote-result').textContent = '本机计票：' + Object.keys(counts).map(function(x){ var b = box.querySelector('[data-vote="' + x + '"]'); return (b ? b.textContent : x) + ' × ' + counts[x]; }).join(' · ');
    };
  });
});
// 拖拽分类（拖拽 + 键盘回车/空格切换分类）
document.querySelectorAll('.drag').forEach(function(box){
  var dragged = null;
  box.querySelectorAll('.drag-item').forEach(function(it){
    it.addEventListener('dragstart', function(ev){ dragged = it; try { ev.dataTransfer.setData('text/plain', it.textContent); } catch (e) {} });
    it.addEventListener('keydown', function(ev){ if (ev.key === 'Enter' || ev.key === ' '){ ev.preventDefault(); moveToNext(it); } });
  });
  function moveToNext(it){
    var zones = Array.prototype.slice.call(box.querySelectorAll('.drop-zone'));
    var idx = zones.indexOf(it.parentElement); var next = zones[(idx + 1) % zones.length];
    if (next) { next.querySelector('.drop-items').appendChild(it); check(); }
  }
  function check(){
    var zones = Array.prototype.slice.call(box.querySelectorAll('.drop-zone'));
    var placed = zones.reduce(function(n, z){ return n + z.querySelectorAll('.drag-item').length; }, 0);
    var fb = box.querySelector('.q-feedback');
    if (placed > 0){ fb.textContent = '已分类 ' + placed + ' 项（本机操作，不联网）'; fb.className = 'q-feedback ok'; }
  }
  zonesSetup(box, check, function(){ return dragged; });
});
function zonesSetup(box, onChange, getDragged){
  box.querySelectorAll('.drop-zone').forEach(function(z){
    z.addEventListener('dragover', function(ev){ ev.preventDefault(); });
    z.addEventListener('drop', function(ev){ ev.preventDefault(); var it = getDragged(); if (it){ z.querySelector('.drop-items').appendChild(it); onChange(); } });
  });
}
// 热点标注
document.querySelectorAll('.hotspot-wrap').forEach(function(box){
  box.querySelectorAll('.hotspot').forEach(function(btn){
    btn.onclick = function(){ var info = box.querySelector('.hotspot-info'); if (info) info.textContent = '标注 ' + btn.textContent + '：' + btn.getAttribute('data-label'); };
  });
});
// 翻卡
document.querySelectorAll('.flip-card').forEach(function(card){
  card.onclick = function(){ card.classList.toggle('flipped'); };
  card.onkeydown = function(ev){ if (ev.key === 'Enter' || ev.key === ' '){ ev.preventDefault(); card.classList.toggle('flipped'); } };
});
// 计算器
document.querySelectorAll('.calc').forEach(function(box){
  var btn = box.querySelector('.calc-go'); if (!btn) return;
  btn.onclick = function(){
    var a = Number(box.querySelector('.calc-a').value); var b = Number(box.querySelector('.calc-b').value); var op = box.querySelector('.calc-op').value;
    var out = box.querySelector('.calc-result'); var exp = box.querySelector('.q-exp');
    if (!isFinite(a) || !isFinite(b)){ out.textContent = '请输入两个数值'; return; }
    var r = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : (b === 0 ? NaN : a / b);
    out.textContent = isFinite(r) ? ('结果：' + Math.round(r * 10000) / 10000) : '除数不能为 0';
    if (exp) exp.hidden = false;
  };
});
// 进度追踪
document.querySelectorAll('.progress').forEach(function(box){
  var chks = Array.prototype.slice.call(box.querySelectorAll('.prog-chk'));
  function upd(){
    var done = chks.filter(function(c){ return c.checked; }).length;
    var fill = box.querySelector('.prog-fill'); var txt = box.querySelector('.prog-text');
    if (fill) fill.style.width = Math.round(done / Math.max(1, chks.length) * 100) + '%';
    if (txt) txt.textContent = done + ' / ' + chks.length;
  }
  chks.forEach(function(c){ c.addEventListener('change', upd); });
  upd();
});
// 键盘左右翻页（输入框聚焦时不拦截）
document.addEventListener('keydown', function(ev){
  var tag = (ev.target && ev.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
  if (ev.key === 'ArrowRight' || ev.key === 'PageDown'){ show(cur + 1); }
  if (ev.key === 'ArrowLeft' || ev.key === 'PageUp'){ show(cur - 1); }
});
window.__sbCourseware = { show: show, cur: function(){ return cur; }, total: pages.length };
})();
</script>
</body>
</html>`
  return { ok: true, html, pages: pages.length, interactions: interactions.length }
}

// 可打印讲义（静态 HTML，零脚本）：目标 + 每页内容 + 讲稿 + 互动题答案与解析
function renderHandoutHtml(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
  const isSlides = a.module === 'slides'
  const pages = isSlides ? (Array.isArray(doc.slides) ? doc.slides : []) : (Array.isArray(doc.pages) ? doc.pages : [])
  if (!pages.length) return { ok: false, error: 'empty-artifact', message: '内容为空，无法生成讲义' }
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const ver = appVersion()
  const nowIso = new Date().toISOString()
  const title = String(a.title || '讲义')
  const objectives = Array.isArray(doc.objectives) ? doc.objectives : []
  const design = doc.design && typeof doc.design === 'object' ? doc.design : {}
  const interactions = Array.isArray(doc.interactions) ? doc.interactions : []
  const parts = []
  parts.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">')
  parts.push(manual ? `<meta name="ai-generated" content="false">` : `<meta name="ai-generated" content="true"><meta name="ai-tool" content="StudyBuddy"><meta name="ai-version" content="${esc(ver)}"><meta name="ai-generated-at" content="${esc(nowIso)}"><meta name="ai-label" content="${esc(label)}">`)
  parts.push(`<title>${esc(title)} · 讲义（可打印）</title>`)
  parts.push('<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;color:#1f2328;line-height:1.65;max-width:860px;margin:0 auto;padding:24px}h1{font-size:24px;margin:0 0 6px}h2{font-size:18px;margin:20px 0 8px;border-bottom:1px solid #d9e0ea;padding-bottom:4px}h3{font-size:15px;margin:12px 0 6px}.meta{font-size:12px;color:#5b6570;margin-bottom:10px}.banner{border:1px solid #e0b64a;background:#fff8e6;color:#7a5a00;border-radius:8px;padding:6px 10px;font-size:12.5px;margin-bottom:12px}.callout{border-left:3px solid #4d6bfe;background:#eef2ff;padding:6px 10px;border-radius:6px;margin:6px 0}.notes{font-size:12.5px;color:#475467;background:#f8fafc;border-radius:6px;padding:6px 10px;margin-top:6px;white-space:pre-wrap}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #d5dae1;padding:5px 8px;text-align:left}.page{page-break-inside:avoid;margin-bottom:14px}.ans{font-size:13px;background:#f8fafc;border-radius:6px;padding:8px 10px;margin-top:10px}.foot{margin-top:18px;border-top:1px solid #d9e0ea;padding-top:8px;font-size:11px;color:#66707a}@media print{body{padding:0}.banner{border-color:#999}}</style></head><body>')
  parts.push(`<h1>${esc(title)} · 讲义</h1><div class="meta">${isSlides ? '演示讲义' : '教学课件讲义'} · ${pages.length} 页${a.roleView ? ' · ' + (a.roleView === 'teacher' ? '教师版' : '学生版') : ''} · ${manual ? '创建于' : '生成于'} ${esc(nowIso)}</div>${manual ? '' : `<div class="banner">${esc(label)}</div>`}`)
  if (objectives.length) parts.push(`<h2>学习目标</h2><ul>${objectives.map((o) => `<li>${esc(o)}</li>`).join('')}</ul>`)
  if (!isSlides && (design.keyPoints || design.difficultPoints)) parts.push(`<h2>重难点</h2><div>重点：${esc((design.keyPoints || []).join('；') || '—')}</div><div>难点：${esc((design.difficultPoints || []).join('；') || '—')}</div>`)
  pages.forEach((p, i) => {
    const blocks = Array.isArray(p.blocks) ? p.blocks : []
    parts.push(`<div class="page"><h2>${i + 1}. ${esc(p.title || '')}</h2>`)
    for (const b of blocks) parts.push(renderBlockHtml(b, p.key || ('p' + i)))
    if (p.notes) parts.push(`<div class="notes">讲稿：${esc(p.notes)}</div>`)
    parts.push('</div>')
  })
  const answers = []
  for (const it of interactions) {
    if (['quiz', 'vote', 'drag', 'hotspot'].includes(it.type) && it.prompt) answers.push(`<li>${esc(it.prompt)} → 答案：${esc(Array.isArray(it.answer) ? it.answer.join(',') : String(it.answer || ''))}${it.explanation ? '；解析：' + esc(it.explanation) : ''}</li>`)
  }
  if (answers.length) parts.push(`<div class="ans"><strong>互动题答案与解析</strong><ol>${answers.join('')}</ol></div>`)
  if (!isSlides && design.script) parts.push(`<h2>教学话术 / 讲稿</h2><div class="notes">${esc(design.script)}</div>`)
  parts.push(`<div class="foot">${manual ? 'StudyBuddy' : esc(label)} · StudyBuddy v${esc(ver)} · 可打印讲义（静态）</div></body></html>`)
  return { ok: true, html: parts.join('\n'), pages: pages.length }
}

module.exports = { renderCoursewareInteractiveHtml, renderHandoutHtml }
