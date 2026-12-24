'use strict'

// ArtifactDoc → LaTeX（M3b / 论文 P0 导出）：零外链，文首与文件头含显式 + 隐式 AI 标识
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

function texEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_{}])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
}

function blockToTex(b) {
  const x = b && typeof b === 'object' ? b : {}
  const type = String(x.type || 'paragraph')
  const text = String(x.text === undefined || x.text === null ? '' : x.text)
  const attrs = x.attrs && typeof x.attrs === 'object' ? x.attrs : {}
  const origin = x.origin && x.origin !== 'source' ? `（${provenance.ORIGIN_LABELS[provenance.normalizeOrigin(x.origin)] || ''}）` : ''
  const lines = (t) => String(t || '').split(/\r?\n/).map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean)
  if (type === 'heading') return `\\subsection*{${texEsc(text)}}`
  if (type === 'bullets') return `\\begin{itemize}\n${lines(text).map((l) => `  \\item ${texEsc(l)}`).join('\n')}\n\\end{itemize}`
  if (type === 'numbered') return `\\begin{enumerate}\n${lines(text).map((l) => `  \\item ${texEsc(l)}`).join('\n')}\n\\end{enumerate}`
  if (type === 'quote') return `\\begin{quote}\n${texEsc(text)}\n\\end{quote}`
  if (type === 'callout') return `\\begin{quote}\\textbf{提示：}${texEsc(text)}\\end{quote}`
  if (type === 'formula') return `\\[\n${text}\n\\]`
  if (type === 'code') return `\\begin{verbatim}\n${text}\n\\end{verbatim}`
  if (type === 'table' || type === 'chart') {
    const rows = Array.isArray(attrs.rows) ? attrs.rows : null
    if (!rows || !rows.length) return `\\begin{verbatim}\n${text}\n\\end{verbatim}`
    const cols = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 1)))
    const spec = '|' + 'l|'.repeat(cols)
    const body = rows.map((r, ri) => {
      const cells = (Array.isArray(r) ? r : [r]).map((c) => texEsc(c))
      while (cells.length < cols) cells.push('')
      const line = cells.join(' & ') + ' \\\\'
      return ri === 0 ? line + '\n\\hline' : line
    }).join('\n')
    return `\\begin{longtable}{${spec}}\n\\hline\n${body}\n\\hline\n\\end{longtable}`
  }
  if (type === 'quiz') {
    const opts = Array.isArray(attrs.options) ? attrs.options : []
    const parts = [`\\textbf{题目：}${texEsc(text)}`]
    if (opts.length) parts.push(`\\begin{enumerate}\n${opts.map((o) => `  \\item ${texEsc(o)}`).join('\n')}\n\\end{enumerate}`)
    if (attrs.answer !== undefined && attrs.answer !== '') parts.push(`答案：${texEsc(Array.isArray(attrs.answer) ? attrs.answer.join('、') : attrs.answer)}`)
    if (attrs.explanation) parts.push(`解析：${texEsc(attrs.explanation)}`)
    return parts.join('\n\n')
  }
  if (type === 'flashcard') return `\\textbf{闪卡：}${texEsc(text)}\\par\n${texEsc(attrs.back || attrs.answer || '')}`
  if (type === 'reference') return `\\noindent ${texEsc(text)}\\par`
  if (type === 'timeline') return `\\begin{itemize}\n${lines(text).map((l) => `  \\item ${texEsc(l)}`).join('\n')}\n\\end{itemize}`
  if (type === 'image') return `\\begin{quote}[图片] ${texEsc(attrs.caption || text || attrs.alt || '')}\\end{quote}`
  return `${origin ? `\\textbf{${texEsc(origin)}} ` : ''}${texEsc(text)}`
}

function renderArtifactLatex(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const ver = appVersion()
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const nowIso = new Date().toISOString()
  const title = String(a.title || '未命名产物')
  const out = []
  if (!manual) {
    out.push(`% AI-Generated: true`)
    out.push(`% AI-Tool: StudyBuddy`)
    out.push(`% AI-Version: ${ver}`)
    out.push(`% AI-Label: ${label}`)
    out.push(`% AI-Generated-At: ${nowIso}`)
    out.push(`% 本文件由 StudyBuddy 从结构化产物导出；${label}`)
  } else {
    out.push(`% 本文件由 StudyBuddy 从学习成果导出（手动创建）`)
  }
  out.push('\\documentclass[12pt]{article}')
  out.push('\\usepackage[UTF8]{ctex}')
  out.push('\\usepackage[a4paper,margin=2.54cm]{geometry}')
  out.push('\\usepackage{longtable}')
  out.push('\\usepackage{hyperref}')
  out.push(`\\title{${texEsc(title)}}`)
  out.push(`\\author{StudyBuddy}`)
  out.push(`\\date{${nowIso.slice(0, 10)}}`)
  out.push('\\begin{document}')
  out.push('\\maketitle')
  if (!manual) out.push(`\\begin{center}\\fbox{${texEsc(label)}}\\end{center}`)
  if (a.roleView) out.push(`\\noindent 角色：${a.roleView === 'teacher' ? '教师版' : '学生版'}\\par`)
  if (a.templateId) out.push(`\\noindent 模板：${texEsc(a.templateId)}\\par`)
  const renderSections = (list) => {
    for (const sec of Array.isArray(list) ? list : []) {
      if (sec.title) out.push(`\\section*{${texEsc(sec.title)}}`)
      for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) out.push(blockToTex(b))
      if (sec.notes) out.push(`\\begin{quote}\\textbf{讲稿：}${texEsc(sec.notes)}\\end{quote}`)
    }
  }
  if (a.module === 'outline') {
    const walk = (nodes, depth) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        out.push(`${'\\quad '.repeat(depth)}\\textbullet\\ ${texEsc(n.text || '')}${n.origin && n.origin !== 'source' ? `（${provenance.ORIGIN_LABELS[provenance.normalizeOrigin(n.origin)]}）` : ''}\\par`)
        walk(n.children, depth + 1)
      }
    }
    walk(doc.nodes, 0)
  } else if (a.module === 'courseware' || a.module === 'slides') {
    renderSections(a.module === 'courseware' ? doc.pages : doc.slides)
  } else if (Array.isArray(doc.sections) && doc.sections.length) {
    renderSections(doc.sections)
  } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
    for (const b of doc.blocks) out.push(blockToTex(b))
  }
  if (doc.mode === 'draft') {
    out.push('\\begin{center}\\fbox{AI 生成初稿，需人工核对与修改}\\end{center}')
  }
  if (doc.aiStatement && typeof doc.aiStatement === 'object' && Object.keys(doc.aiStatement).length) {
    const st = doc.aiStatement
    out.push('\\newpage')
    out.push('\\section*{人工智能工具使用声明}')
    out.push('\\begin{quote}')
    out.push(`工具名称：${texEsc(st.toolName || '')}\\par`)
    out.push(`工具版本：${texEsc(st.toolVersion || '')}\\par`)
    out.push(`使用目的：${texEsc(st.purpose || '')}\\par`)
    out.push(`使用范围与边界：${texEsc(st.scope || '')}；${texEsc(st.boundary || '')}\\par`)
    out.push(`提示词摘要：${texEsc(st.promptSummary || '')}\\par`)
    out.push(`责任声明：${texEsc(st.responsibility || '')}\\par`)
    out.push('\\end{quote}')
  }
  out.push(`\\begin{center}\\small ${manual ? 'StudyBuddy' : texEsc(label)} v${ver} · ${nowIso}\\end{center}`)
  out.push('\\end{document}')
  out.push('')
  return out.join('\n')
}

module.exports = { renderArtifactLatex, texEsc, appVersion }
