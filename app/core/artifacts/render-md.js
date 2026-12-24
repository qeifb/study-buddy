'use strict'

// ArtifactDoc → Markdown（M2a）：frontmatter 含 AI 隐式标识 + 文首显式标注
const schema = require('./schema')
const provenance = require('../provenance')

function appVersion() {
  try {
    const pkg = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

function yamlStr(s) {
  return JSON.stringify(String(s === undefined || s === null ? '' : s))
}

function blockToMd(b) {
  const x = b && typeof b === 'object' ? b : {}
  const type = String(x.type || 'paragraph')
  const text = String(x.text === undefined || x.text === null ? '' : x.text).trim()
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  const badge = x.origin && x.origin !== 'source' ? `〔${provenance.ORIGIN_LABELS[provenance.normalizeOrigin(x.origin)]}〕` : ''
  const lock = x.locked ? '〔已锁定〕' : ''
  const prefix = (badge || lock) ? `${badge}${lock} ` : ''
  const items = (raw) => String(raw || '').split(/\r?\n/).map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
  if (type === 'heading') return `### ${prefix}${text}`
  if (type === 'bullets') return items(text).map((l) => `- ${prefix}${l}`).join('\n')
  if (type === 'numbered') return items(text).map((l, i) => `${i + 1}. ${prefix}${l}`).join('\n')
  if (type === 'quote') return `> ${prefix}${text.replace(/\n/g, '\n> ')}`
  if (type === 'callout') return `> **提示**：${prefix}${text.replace(/\n/g, '\n> ')}`
  if (type === 'formula' || type === 'code') return '```\n' + text + '\n```'
  if (type === 'table' || type === 'chart') {
    const rows = Array.isArray(attrs.rows) ? attrs.rows : null
    if (!rows || !rows.length) return `\`\`\`\n${text}\n\`\`\``
    const head = rows[0] || []
    const lines = [`| ${head.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`]
    for (const r of rows.slice(1)) lines.push(`| ${(Array.isArray(r) ? r : [r]).map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`)
    return lines.join('\n')
  }
  if (type === 'quiz') {
    const opts = Array.isArray(attrs.options) ? attrs.options : []
    const lines = [`**题目**：${prefix}${text}`]
    opts.forEach((o, i) => lines.push(`${String.fromCharCode(65 + i)}. ${o}`))
    if (attrs.answer !== undefined && attrs.answer !== '') lines.push(`答案：${Array.isArray(attrs.answer) ? attrs.answer.join('、') : attrs.answer}`)
    if (attrs.explanation) lines.push(`解析：${attrs.explanation}`)
    return lines.join('\n')
  }
  if (type === 'flashcard') return `**记忆卡**：${prefix}${text}\n\n${attrs.back || attrs.answer || ''}`
  if (type === 'reference') return `- ${prefix}${text}`
  if (type === 'timeline') return items(text).map((l) => `- ${prefix}${l}`).join('\n')
  if (type === 'note') return `> 注：${prefix}${text}`
  return `${prefix}${text}`
}

function nodeLines(n, depth, out) {
  const x = n && typeof n === 'object' ? n : {}
  const badge = x.origin && x.origin !== 'source' ? `〔${provenance.ORIGIN_LABELS[provenance.normalizeOrigin(x.origin)]}〕` : ''
  const mastery = x.mastery ? `〔${{ unlearned: '未学', fuzzy: '模糊', mastered: '掌握' }[x.mastery] || x.mastery}〕` : ''
  out.push(`${'  '.repeat(depth)}- ${badge}${mastery}${String(x.text || '').replace(/\n/g, ' ')}`)
  if (x.note) out.push(`${'  '.repeat(depth + 1)}- 笔记：${String(x.note).replace(/\n/g, ' ')}`)
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  for (const q of Array.isArray(attrs.quiz) ? attrs.quiz : []) {
    if (q && q.question) out.push(`${'  '.repeat(depth + 1)}- 自测：${String(q.question).replace(/\n/g, ' ')}（答案：${Array.isArray(q.answer) ? q.answer.join('、') : String(q.answer || '')}）`)
  }
  for (const c of Array.isArray(attrs.flashcards) ? attrs.flashcards : []) {
    if (c && c.front) out.push(`${'  '.repeat(depth + 1)}- 记忆卡：${String(c.front).replace(/\n/g, ' ')} → ${String(c.back || '').replace(/\n/g, ' ')}`)
  }
  for (const c of Array.isArray(x.children) ? x.children : []) nodeLines(c, depth + 1, out)
}

function renderArtifactMd(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const ver = appVersion()
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const nowIso = new Date().toISOString()
  const fmLines = [
    '---',
    `title: ${yamlStr(a.title || '未命名产物')}`,
    `module: ${yamlStr(a.module || '')}`,
    `artifact-id: ${yamlStr(a.artifactId || '')}`,
    `ai-generated: ${manual ? 'false' : 'true'}`,
  ]
  if (!manual) {
    fmLines.push(`ai-tool: ${yamlStr('StudyBuddy')}`, `ai-version: ${yamlStr(ver)}`, `ai-generated-at: ${yamlStr(nowIso)}`, `ai-label: ${yamlStr(label)}`)
  }
  fmLines.push('---')
  const fm = fmLines.join('\n')
  const parts = [fm, '', `# ${String(a.title || '未命名产物')}`, '']
  if (!manual) parts.push(`> ${label}`, '')
  if (a.roleView) parts.push(`- 角色：${a.roleView === 'teacher' ? '教师版' : '学生版'}`)
  if (a.templateId) parts.push(`- 模板：${a.templateId}`)
  if (Array.isArray(a.sourceRefs) && a.sourceRefs.length) parts.push(`- 参考素材：${a.sourceRefs.join('、')}`)
  parts.push('')
  const renderSections = (list) => {
    for (const sec of Array.isArray(list) ? list : []) {
      if (sec.title) parts.push(`## ${sec.title}`, '')
      for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) parts.push(blockToMd(b), '')
      if (sec.notes) parts.push(`> 讲稿：${sec.notes}`, '')
    }
  }
  if (a.module === 'outline') {
    const lines = []
    for (const n of Array.isArray(doc.nodes) ? doc.nodes : []) nodeLines(n, 0, lines)
    parts.push(lines.join('\n') || '（导图为空）', '')
  } else if (a.module === 'courseware' || a.module === 'slides') {
    renderSections(a.module === 'courseware' ? doc.pages : doc.slides)
  } else if (a.module === 'advice') {
    renderSections(doc.sections)
    if (Array.isArray(doc.quiz) && doc.quiz.length) {
      parts.push('## 自测题', '')
      for (const q of doc.quiz) parts.push(blockToMd({ type: 'quiz', text: q.question, origin: 'source', attrs: { options: q.options, answer: q.answer, explanation: q.explanation } }), '')
    }
  } else if (Array.isArray(doc.sections) && doc.sections.length) {
    renderSections(doc.sections)
  } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
    for (const b of doc.blocks) parts.push(blockToMd(b), '')
  } else {
    parts.push('（暂无内容）', '')
  }
  if (!manual) parts.push('---', '', `*${label}*`, '')
  return parts.join('\n')
}

module.exports = { renderArtifactMd }
