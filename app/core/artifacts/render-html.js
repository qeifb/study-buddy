'use strict'

// ArtifactDoc → 单文件 HTML（M2a）：static 模式零 script / 零外链 / 零 @import；显式 + 隐式 AI 标识
const fs = require('node:fs')
const path = require('node:path')
const schema = require('./schema')
const provenance = require('../provenance')

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function appVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

const MODULE_LABEL = {
  outline: '知识导图', summary: '课程总结', advice: '学习建议', courseware: '教学课件', slides: '演示文稿',
  research: '学术研究', paper: '论文写作', booknotes: '读书笔记', flashcards: '记忆卡', studyplan: '学习计划',
}

function originBadge(origin) {
  const o = provenance.normalizeOrigin(origin)
  if (o === 'source') return ''
  return `<span class="origin origin-${o}">${esc(provenance.ORIGIN_LABELS[o] || o)}</span>`
}

function anchorAttr(anchors) {
  if (!Array.isArray(anchors) || !anchors.length) return ''
  const first = anchors[0] || {}
  const payload = anchors.map((a) => ({ sourceId: a.sourceId, locator: a.locator, quote: a.quote, verified: Boolean(a.verified), snapshotId: a.snapshotId }))
  const label = provenance.locatorLabel(first) || ''
  return ` data-anchor="${esc(JSON.stringify(payload))}" data-anchor-verified="${anchors.every((a) => a.verified) ? '1' : '0'}"${label ? ` data-anchor-label="${esc(label)}"` : ''}`
}

function renderItems(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
  return lines.map((l) => `<li>${esc(l)}</li>`).join('')
}

function renderTable(attrs, fallbackText) {
  const rows = Array.isArray(attrs && attrs.rows) ? attrs.rows : null
  if (!rows || !rows.length) return `<pre class="plain">${esc(fallbackText)}</pre>`
  const head = rows[0] || []
  const body = rows.slice(1)
  return `<table><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${(Array.isArray(r) ? r : [r]).map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
}

function renderBlock(b) {
  const x = b && typeof b === 'object' ? b : {}
  const type = String(x.type || 'paragraph')
  const text = String(x.text === undefined || x.text === null ? '' : x.text)
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  let inner = ''
  if (type === 'heading') inner = `<h3>${esc(text)}</h3>`
  else if (type === 'bullets') inner = `<ul>${renderItems(text || (Array.isArray(attrs.items) ? attrs.items.join('\n') : ''))}</ul>`
  else if (type === 'numbered') inner = `<ol>${renderItems(text || (Array.isArray(attrs.items) ? attrs.items.join('\n') : ''))}</ol>`
  else if (type === 'table' || type === 'chart') inner = renderTable(attrs, text)
  else if (type === 'quote') inner = `<blockquote>${esc(text)}</blockquote>`
  else if (type === 'callout') inner = `<div class="callout">${esc(text)}</div>`
  else if (type === 'formula' || type === 'code') inner = `<pre class="plain">${esc(text)}</pre>`
  else if (type === 'quiz') {
    const opts = Array.isArray(attrs.options) ? attrs.options : []
    inner = `<div class="quiz"><div class="q">${esc(text)}</div>${opts.length ? `<ol class="opts">${opts.map((o) => `<li>${esc(o)}</li>`).join('')}</ol>` : ''}${attrs.answer !== undefined && attrs.answer !== '' ? `<div class="ans">答案：${esc(Array.isArray(attrs.answer) ? attrs.answer.join('、') : attrs.answer)}</div>` : ''}${attrs.explanation ? `<div class="exp">解析：${esc(attrs.explanation)}</div>` : ''}</div>`
  } else if (type === 'flashcard') {
    inner = `<div class="flashcard"><div class="fc-q">${esc(text)}</div><div class="fc-a">${esc(attrs.back || attrs.answer || '')}</div></div>`
  } else if (type === 'timeline') {
    inner = `<ul class="timeline">${renderItems(text)}</ul>`
  } else if (type === 'image') {
    const dataUrl = String(attrs.dataUrl || '')
    const alt = esc(attrs.alt || text || '图片')
    if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)) inner = `<figure><img alt="${alt}" src="${dataUrl}"><figcaption>${esc(attrs.caption || text || '')}</figcaption></figure>`
    else inner = `<div class="img-ph">［图片］${esc(attrs.caption || text || attrs.alt || '')}</div>`
  } else if (type === 'reference') {
    inner = `<p class="ref">${esc(text)}</p>`
  } else if (type === 'note') {
    inner = `<div class="note">${esc(text)}</div>`
  } else {
    inner = `<p>${esc(text)}</p>`
  }
  const badges = `${originBadge(x.origin)}${x.locked ? '<span class="locked">已锁定</span>' : ''}`
  const comments = attrs && Array.isArray(attrs.comments) && attrs.comments.length
    ? `<div class="comments">${attrs.comments.map((c) => `<div class="cmt">批注：${esc(c.text || '')}</div>`).join('')}</div>`
    : ''
  return `<div class="blk blk-${esc(type)}" data-block-id="${esc(x.id || '')}" data-origin="${esc(provenance.normalizeOrigin(x.origin))}"${anchorAttr(x.anchors)}>${badges ? `<div class="blk-badges">${badges}</div>` : ''}${inner}${comments}</div>`
}

function renderNode(n, depth) {
  const x = n && typeof n === 'object' ? n : {}
  const badges = `${x.mastery ? `<span class="mastery mastery-${esc(x.mastery)}">${esc({ unlearned: '未学', fuzzy: '模糊', mastered: '掌握' }[x.mastery] || x.mastery)}</span>` : ''}${originBadge(x.origin)}${x.locked ? '<span class="locked">已锁定</span>' : ''}`
  const note = x.note ? `<div class="node-note">${esc(x.note)}</div>` : ''
  const gen = []
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  for (const q of Array.isArray(attrs.quiz) ? attrs.quiz : []) {
    gen.push(renderBlock({ id: q.id || '', type: 'quiz', text: q.question || '', origin: x.origin, attrs: { options: q.options, answer: q.answer, explanation: q.explanation } }))
  }
  for (const c of Array.isArray(attrs.flashcards) ? attrs.flashcards : []) {
    gen.push(renderBlock({ id: '', type: 'flashcard', text: c.front || '', origin: x.origin, attrs: { back: c.back || '' } }))
  }
  const extra = gen.length ? `<div class="node-extra">${gen.join('')}</div>` : ''
  const kids = Array.isArray(x.children) && x.children.length ? `<ul>${x.children.map((c) => renderNode(c, depth + 1)).join('')}</ul>` : ''
  return `<li class="node" data-block-id="${esc(x.id || '')}" data-origin="${esc(provenance.normalizeOrigin(x.origin))}"${anchorAttr(x.anchors)}><div class="node-text">${esc(x.text || '')}${badges ? ' ' + badges : ''}</div>${note}${extra}${kids}</li>`
}

function renderDocBody(artifact) {
  const doc = artifact.doc || {}
  const module = artifact.module
  const parts = []
  if (module === 'outline') {
    const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
    parts.push(nodes.length ? `<ul class="outline">${nodes.map((n) => renderNode(n, 0)).join('')}</ul>` : '<p class="empty">（导图为空）</p>')
    return parts.join('')
  }
  const renderSections = (list, cls) => {
    for (const sec of Array.isArray(list) ? list : []) {
      parts.push(`<section class="sec ${cls || ''}">${sec.title ? `<h2>${esc(sec.title)}</h2>` : ''}${(Array.isArray(sec.blocks) ? sec.blocks : []).map(renderBlock).join('')}${sec.notes ? `<div class="notes">讲稿：${esc(sec.notes)}</div>` : ''}</section>`)
    }
  }
  if (module === 'courseware' || module === 'slides') renderSections(module === 'courseware' ? doc.pages : doc.slides, module)
  else if (module === 'advice') {
    renderSections(doc.sections, 'advice')
    if (Array.isArray(doc.quiz) && doc.quiz.length) {
      parts.push(`<section class="sec quiz-sec"><h2>自测题</h2>${doc.quiz.map((q) => renderBlock({ id: q.id, type: 'quiz', text: q.question, origin: 'source', attrs: { options: q.options, answer: q.answer, explanation: q.explanation } })).join('')}</section>`)
    }
  } else if (module === 'booknotes') renderSections(doc.sections, 'booknotes')
  else if (Array.isArray(doc.sections) && doc.sections.length) renderSections(doc.sections, module)
  else if (Array.isArray(doc.blocks) && doc.blocks.length) parts.push(doc.blocks.map(renderBlock).join(''))
  else parts.push('<p class="empty">（暂无内容）</p>')
  if (module === 'paper' && doc.aiStatement && typeof doc.aiStatement === 'object' && Object.keys(doc.aiStatement).length) {
    parts.push(`<section class="sec ai-statement"><h2>AI 使用声明</h2><pre class="plain">${esc(JSON.stringify(doc.aiStatement, null, 2))}</pre></section>`)
  }
  return parts.join('')
}

function renderArtifactHtml(artifact, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const ver = appVersion()
  const title = String(a.title || '未命名产物')
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const nowIso = new Date().toISOString()
  const created = a.meta && a.meta.createdAt ? new Date(a.meta.createdAt).toISOString() : nowIso
  const srcRefs = Array.isArray(a.sourceRefs) ? a.sourceRefs : []
  const cu = a.contextUsage && typeof a.contextUsage === 'object' ? a.contextUsage : null
  const contextNote = cu && cu.truncated ? `<p class="context-note">素材已按相关段落截取：本次发送约 ${Number(cu.charsSent) || 0} 字，部分来源未全文使用。</p>` : ''
  const css = `:root{color-scheme:light}*{box-sizing:border-box}body{margin:0;background:#f6f7f9;color:#1f2328;font:15px/1.75 system-ui,"Microsoft YaHei",sans-serif}main{max-width:860px;margin:0 auto;padding:32px 24px 48px;background:#fff;min-height:100vh}header{border-bottom:1px solid #e3e6ea;padding-bottom:14px;margin-bottom:18px}h1{font-size:26px;line-height:1.3;margin:0 0 8px;font-weight:650}h2{font-size:19px;margin:26px 0 10px;font-weight:650}h3{font-size:16px;margin:16px 0 8px}.meta-line{font-size:12.5px;color:#66707a}.ai-banner{margin:12px 0 18px;padding:9px 12px;border:1px solid #e0b64a;background:#fff8e6;border-radius:8px;font-size:13px;color:#7a5a00}.blk{position:relative;margin:10px 0;padding:2px 0}.blk-badges{display:flex;gap:6px;margin-bottom:4px}.origin{font-size:11px;padding:1px 6px;border-radius:4px;background:#eef1f5;color:#4b5563}.origin-inference{background:#fff3cd;color:#7a5a00}.origin-external{background:#e7f0ff;color:#1d4ed8}.origin-unstated{background:#fde8e8;color:#b42318}.locked{font-size:11px;padding:1px 6px;border-radius:4px;background:#e5e7eb;color:#374151}.mastery{font-size:11px;padding:1px 6px;border-radius:4px;margin-left:4px;background:#eef1f5;color:#4b5563}.mastery-mastered{background:#dcfce7;color:#166534}.mastery-fuzzy{background:#fef3c7;color:#92400e}.outline,.outline ul{margin:4px 0;padding-left:22px}.node{margin:4px 0}.node-note,.notes,.comments,.exp,.context-note{font-size:12.5px;color:#66707a}.cmt{margin-top:2px}blockquote{margin:8px 0;padding:6px 12px;border-left:3px solid #c7ced8;background:#f7f8fa;color:#374151}pre.plain{margin:8px 0;padding:10px 12px;background:#f3f4f6;border-radius:6px;white-space:pre-wrap;word-break:break-word;font:13px/1.6 ui-monospace,Consolas,monospace}table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13.5px}th,td{border:1px solid #d5dae1;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f1f3f6}.callout{padding:8px 12px;border-left:3px solid #4d6bfe;background:#eef2ff;border-radius:4px}.quiz,.flashcard{margin:8px 0;padding:10px 12px;border:1px solid #e3e6ea;border-radius:8px;background:#fafbfc}.q,.fc-q{font-weight:600}.opts{margin:6px 0 0 20px}.ans{color:#166534;margin-top:4px}.img-ph{padding:10px;border:1px dashed #c7ced8;border-radius:6px;color:#66707a}.ref{font-size:13px}.empty{color:#66707a}figure{margin:8px 0}img{max-width:100%;height:auto}footer{margin-top:30px;padding-top:14px;border-top:1px solid #e3e6ea;font-size:12px;color:#66707a}.ai-footer{font-weight:600;color:#7a5a00;margin-bottom:6px}@media print{body{background:#fff}main{max-width:none;padding:0}}`
  return `<!DOCTYPE html>
<html lang="${esc(a.lang || 'zh-CN')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="StudyBuddy">
<meta name="ai-generated" content="${manual ? 'false' : 'true'}">
${manual ? '' : `<meta name="ai-tool" content="StudyBuddy">
<meta name="ai-version" content="${esc(ver)}">
<meta name="ai-generated-at" content="${esc(nowIso)}">
<meta name="ai-label" content="${esc(label)}">`}
<title>${esc(title)} · ${manual ? '学习成果' : 'AI 生成'}</title>
<style>${css}</style>
</head>
<body>
<main data-artifact-id="${esc(a.artifactId || '')}" data-module="${esc(a.module || '')}">
<header>
<h1>${esc(title)}</h1>
<div class="meta-line">${esc(MODULE_LABEL[a.module] || a.module || '产物')}${a.roleView ? ` · ${a.roleView === 'teacher' ? '教师版' : '学生版'}` : ''}${a.templateId ? ` · 模板 ${esc(a.templateId)}` : ''} · ${manual ? '创建于' : '生成于'} ${esc(created)}</div>
</header>
${manual ? '' : `<div class="ai-banner">${esc(label)}</div>`}
${renderDocBody(a)}
<footer>
${manual ? '' : `<div class="ai-footer">${esc(label)}</div>`}
${srcRefs.length ? `<div>参考素材：${srcRefs.map(esc).join('、')}</div>` : ''}
${contextNote}
<div>由 StudyBuddy v${esc(ver)} ${manual ? '创建' : '生成'} · ${esc(nowIso)}</div>
</footer>
</main>
</body>
</html>`
}

module.exports = { renderArtifactHtml, esc, appVersion, MODULE_LABEL }
