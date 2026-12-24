'use strict'

// 教学课件 P0（计划 2.4）：8 种教学模式模板驱动 + 质量检查（目标覆盖 / 难度 / 时长 / 溢出 / 答案完整性 / 引用来源）
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')
const p1 = require('./courseware-p1')
const pq = require('./prompt-quality')

const PROMPT_VER = 3
const MODULE = 'courseware'

const HARD_FORMAT = `JSON 结构：{"objectives":["可测量的学习目标（用 Bloom 动词：说出/解释/应用/分析/评价/设计）"],"pages":[{"key":"模板 blueprint 的 key","title":"页标题（≤30字，问题或结论句，一页一核心）","layout":"cover|content|activity|quiz|feedback|summary","blocks":[{"type":"paragraph|bullets|numbered|table|quote|callout|formula|image|quiz","text":"内容（bullets/numbered 每行一条；table 用 attrs.rows）","origin":"source|inference|unstated","quote":"逐字原文（无则空串）","attrs":{}}],"notes":"讲稿/教师话术（约 80~180 字，含提问、互动提示与过渡句）","minutes":5}],"interactions":[{"type":"quiz|vote|drag|hotspot|flip|timeline|compare|calculator|chart|media|progress","pageKey":"对应页 key","prompt":"任务/题干","options":[],"answer":"答案","explanation":"解析"}]}。
- pages 必须覆盖模板 blueprint 的全部 key 且顺序一致；每页正文 ≤ 700 字；学习目标 2~5 条。
- 含 quiz 页或 interactions 的题必须给 answer 与 explanation；练习页的答案不得与题干同页（放 feedback 页）。
- 来自素材的结论给逐字 quote 且 origin="source"，否则 origin="inference"；禁止编造素材外事实。`

function normalizeBlock(raw, materials) {
  const x = raw && typeof raw === 'object' ? raw : { text: String(raw || '') }
  const type = schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph'
  const attrs = x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs) ? { ...x.attrs } : {}
  if (Array.isArray(x.options) && !attrs.options) attrs.options = x.options.map(String)
  if (x.answer !== undefined && attrs.answer === undefined) attrs.answer = x.answer
  if (x.explanation !== undefined && attrs.explanation === undefined) attrs.explanation = String(x.explanation)
  if (Array.isArray(x.rows) && !attrs.rows) attrs.rows = x.rows
  if (x.alt && !attrs.alt) attrs.alt = String(x.alt)
  const ra = common.resolveBlockAnchors(x, materials, 'inference')
  const origin = ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin)
  return {
    type,
    text: String(x.text === undefined || x.text === null ? '' : x.text).slice(0, 4000),
    attrs,
    origin,
    anchors: ra.anchors,
    locked: Boolean(x.locked),
  }
}

function normalizePage(raw, materials, key) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const blocksRaw = Array.isArray(x.blocks) ? x.blocks : (x.text ? [{ type: 'paragraph', text: x.text, origin: x.origin, quote: x.quote }] : [])
  return {
    key: String(x.key || key || ''),
    title: String(x.title || '').slice(0, 120),
    layout: ['cover', 'content', 'activity', 'quiz', 'feedback', 'summary'].includes(x.layout) ? x.layout : 'content',
    blocks: blocksRaw.map((b) => normalizeBlock(b, materials)),
    notes: String(x.notes || x.script || '').slice(0, 3000),
    minutes: Math.max(0, Math.min(240, Number(x.minutes) || 0)),
    anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
  }
}

function buildDoc(data, materials, template) {
  const d = data && typeof data === 'object' ? data : {}
  const incoming = Array.isArray(d.pages) ? d.pages : []
  const byKey = new Map()
  for (const p of incoming) if (p && typeof p === 'object' && p.key) byKey.set(String(p.key), p)
  const blueprint = template && Array.isArray(template.blueprint) ? template.blueprint : []
  const pages = []
  const used = new Set()
  if (blueprint.length) {
    for (const bp of blueprint) {
      const p = byKey.get(bp.key)
      if (p) used.add(p)
      const page = normalizePage(p || { key: bp.key, title: bp.title, blocks: [] }, materials, bp.key)
      if (!page.title) page.title = bp.title || bp.key
      pages.push(page)
    }
  }
  for (const p of incoming) {
    if (!p || typeof p !== 'object' || used.has(p)) continue
    if (blueprint.some((bp) => bp.key === p.key)) continue
    pages.push(normalizePage(p, materials, p.key || ''))
  }
  const objectives = (Array.isArray(d.objectives) ? d.objectives : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10)
  const interactions = (Array.isArray(d.interactions) ? d.interactions : []).map((it) => {
    const x = it && typeof it === 'object' ? it : {}
    return {
      id: schema.genId('int'),
      type: ['quiz', 'vote', 'drag', 'hotspot', 'flip', 'timeline', 'compare', 'calculator', 'chart', 'media', 'progress'].includes(x.type) ? x.type : 'quiz',
      pageKey: String(x.pageKey || x.pageId || ''),
      prompt: String(x.prompt || x.question || '').slice(0, 600),
      options: Array.isArray(x.options) ? x.options.map(String).slice(0, 12) : [],
      answer: x.answer !== undefined && x.answer !== null ? x.answer : '',
      explanation: String(x.explanation || '').slice(0, 600),
    }
  }).filter((x) => x.prompt)
  const design = p1.buildDesign(d.design)
  const accessibility = p1.normalizeAccessibility(d.accessibility)
  const variant = d.variant && typeof d.variant === 'object' && !Array.isArray(d.variant) ? { ...d.variant } : null
  return { templateId: String((template && template.id) || ''), objectives, pages, interactions, design, accessibility, variant }
}

async function generate({ values, template, materials, profileSummary, model }, deps) {
  const user = common.buildBasePrompt({
    role: '你是教学课件设计师：按指定教学模式组织一节结构完整、目标—活动—评价对齐的课。',
    hardFormat: HARD_FORMAT + '\n' + p1.DESIGN_HARD_FORMAT,
    task: '按教学模式模板生成结构化课件（pages + objectives + interactions + design 教学设计）。objectives 用可测量 Bloom 动词写 2~5 条；每页只解决一个核心问题/要点，标题写成问题或结论句；页面、活动与评价对齐目标；给出讲稿/教师话术与合理时长（minutes）。',
    template,
    profileSummary,
    values,
    materials,
    extraRules: [
      '双角色侧重：教师版突出教学模式环节、课堂活动、提问链与评价；学生版突出可自学步骤、例题、答案与解析。学习目标必须可测量（Bloom 动词）。design 字段必须完整填写。',
      pq.COURSEWARE_RULES,
    ].join('\n'),
    selfCheck: pq.COURSEWARE_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的教学课件设计师，只输出合法 JSON。', user, maxTokens: 24576, retries: 1 })
  const doc = buildDoc(r.data, materials, template)
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if (!doc.pages.length || !valid.ok) throw Object.assign(new Error('模型返回的课件为空或缺少正文，请重试'), { code: 'empty-courseware' })
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model }
}

function textOfBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((b) => String((b && b.text) || '')).join('\n')
}

function keyTerms(s) {
  const out = []
  const seen = new Set()
  const push = (t) => { const k = String(t || '').trim(); if (k.length >= 2 && !seen.has(k)) { seen.add(k); out.push(k) } }
  for (const m of String(s || '').match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) || []) push(m.toLowerCase())
  for (const chunk of String(s || '').split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length && i < 30; i++) push(chunk.slice(i, i + 2))
  }
  return out
}

function checkCourseware(artifact, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const pages = Array.isArray(doc.pages) ? doc.pages : []
  const objectives = Array.isArray(doc.objectives) ? doc.objectives.filter(Boolean) : []
  const interactions = Array.isArray(doc.interactions) ? doc.interactions : []
  const checks = []
  const add = (id, label, passed, detail, severity) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: severity || 'medium' })

  const allText = pages.map((p) => `${p.title || ''}\n${textOfBlocks(p.blocks)}\n${p.notes || ''}`).join('\n')
  const normAll = provenance.normalizeForMatch(allText)
  // 1) 目标覆盖
  let covered = 0
  const uncovered = []
  for (const obj of objectives) {
    const terms = keyTerms(obj)
    const hit = terms.length ? terms.some((t) => normAll.includes(provenance.normalizeForMatch(t))) : false
    if (hit) covered++
    else uncovered.push(obj)
  }
  const coverRatio = objectives.length ? covered / objectives.length : 0
  add('objective-coverage', '学习目标覆盖', objectives.length > 0 && coverRatio >= 0.6,
    objectives.length ? `目标 ${objectives.length} 条，正文覆盖 ${covered} 条（${Math.round(coverRatio * 100)}%）${uncovered.length ? '；未覆盖：' + uncovered.slice(0, 3).join(' / ') : ''}` : '没有学习目标（objectives 为空）', 'high')

  // 2) 阅读难度
  const sentences = allText.replace(/\r?\n/g, '。').split(/[。！？!?；;]+/).map((s) => s.trim()).filter((s) => s.length >= 4)
  const avgLen = sentences.length ? Math.round(sentences.reduce((n, s) => n + s.length, 0) / sentences.length) : 0
  const level = avgLen <= 24 ? '偏易' : avgLen <= 42 ? '适中' : '偏难'
  add('readability', '阅读难度', allText.length >= 100 && avgLen > 0 && avgLen <= 65,
    `平均句长 ${avgLen} 字，难度估计：${level}${allText.length < 100 ? '（正文内容不足 100 字）' : ''}`, 'medium')

  // 3) 时长估计
  const estimated = pages.reduce((n, p) => n + (Number(p.minutes) > 0 ? Number(p.minutes) : 5), 0)
  const expected = Math.max(10, Number(o.expectedMinutes) || 45)
  const durOk = estimated >= expected * 0.6 && estimated <= expected * 1.4
  add('duration', '时长估计', durOk, `估计 ${estimated} 分钟（每页未标时按 5 分钟计），目标约 ${expected} 分钟`, 'medium')

  // 4) 版式溢出（按页字符预算）
  const overflow = []
  for (const p of pages) {
    const titleLen = String(p.title || '').length
    const bodyLen = textOfBlocks(p.blocks).length
    const budget = p.layout === 'quiz' || p.layout === 'activity' ? 800 : 900
    if (titleLen > 40) overflow.push(`「${String(p.title || '').slice(0, 16)}…」标题 ${titleLen} 字 > 40`)
    if (bodyLen > budget) overflow.push(`「${String(p.title || '').slice(0, 16)}」正文 ${bodyLen} 字 > ${budget}`)
  }
  add('overflow', '版式溢出检查', overflow.length === 0, overflow.length ? overflow.slice(0, 4).join('；') : `全部 ${pages.length} 页在字符预算内`, 'medium')

  // 5) 答案完整性
  const missingAns = []
  let quizCount = 0
  for (const p of pages) {
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) {
      if (!b || b.type !== 'quiz') continue
      quizCount++
      const attrs = b.attrs || {}
      const hasAns = attrs.answer !== undefined && attrs.answer !== null && String(Array.isArray(attrs.answer) ? attrs.answer.join(',') : attrs.answer).trim() !== ''
      if (!hasAns || !attrs.explanation) missingAns.push(`「${String(p.title || '').slice(0, 16)}」中的题缺少${!hasAns ? '答案' : ''}${!hasAns && !attrs.explanation ? '与' : ''}${!attrs.explanation ? '解析' : ''}`)
    }
  }
  for (const it of interactions) {
    if (!['quiz', 'vote', 'drag', 'hotspot'].includes(it.type)) continue
    quizCount++
    if (it.answer === undefined || it.answer === null || String(Array.isArray(it.answer) ? it.answer.join(',') : it.answer).trim() === '') missingAns.push(`互动题「${String(it.prompt || '').slice(0, 16)}」缺少答案`)
  }
  const hasFeedback = pages.some((p) => p.layout === 'feedback')
  const ansOk = missingAns.length === 0 && (quizCount === 0 || hasFeedback || pages.some((p) => Array.isArray(p.blocks) && p.blocks.some((b) => b.type === 'quiz' && b.attrs && b.attrs.explanation)))
  add('answer-completeness', '答案完整性', ansOk, quizCount === 0 ? '没有题目' : (missingAns.length ? missingAns.slice(0, 4).join('；') : `共 ${quizCount} 道题均有答案/解析${hasFeedback ? '，含反馈页' : ''}`), 'high')

  // 6) 引用来源
  let srcBlocks = 0
  let verified = 0
  const unverified = []
  for (const p of pages) {
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) {
      if (!b || b.origin !== 'source') continue
      srcBlocks++
      const anchors = Array.isArray(b.anchors) ? b.anchors : []
      if (anchors.length && anchors.every((an) => an && an.verified)) verified++
      else unverified.push(String(b.text || '').slice(0, 24))
    }
  }
  add('citation', '引用来源检查', unverified.length === 0, srcBlocks ? `原文内容块 ${srcBlocks} 个，引文核验通过 ${verified} 个${unverified.length ? '；未通过：' + unverified.slice(0, 3).join(' / ') : ''}` : '没有标为原文的内容块（全部为推断/通用内容）', 'high')

  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  const issues = checks.filter((c) => !c.passed).map((c) => ({ dimension: c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: c.id === 'objective-coverage' ? '补全目标对应活动或调整目标' : c.id === 'overflow' ? '精简页面内容' : c.id === 'answer-completeness' ? '为每道题补答案与解析' : c.id === 'citation' ? '核对引文或改为推断' : '按提示调整' }))
  return { ok: true, module: MODULE, checks, score, estimatedMinutes: estimated, expectedMinutes: expected, readability: { avgSentenceLen: avgLen, level }, issues }
}

function analyze(artifact, deps) {
  const base = checkCourseware(artifact)
  const d = p1.checkDesign(artifact)
  const a = p1.checkAccessibility(artifact)
  const p1Checks = d.checks.map((c) => ({ ...c, id: 'design-' + c.id, label: '教学设计·' + c.label })).concat(a.checks.map((c) => ({ ...c, id: 'a11y-' + c.id, label: '无障碍·' + c.label })))
  const issues = base.issues.concat(
    d.checks.filter((c) => !c.passed).map((c) => ({ dimension: 'design', severity: c.severity, message: '教学设计·' + c.label + '：' + c.detail, fixHint: '补全教学设计字段（重难点/学情/过程/板书/提问链/预设错误/分层任务/量规）' })),
    a.issues
  )
  const stale = common.staleSources(artifact, deps)
  if (stale.stale) issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，课件可能过期', fixHint: '重新生成或对照更新' })
  return { ...base, p1Checks, issues, design: d, accessibility: a, stale }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  HARD_FORMAT,
  buildDoc,
  generate,
  checkCourseware,
  analyze,
  p1,
}
