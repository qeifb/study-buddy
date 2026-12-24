'use strict'

// 演示文稿 P0（计划 2.5）：8 叙事模板 + 质量检查（溢出 / 对比度 / 字号 / 一致性 / 图片 alt）
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')
const p1 = require('./slides-p1')
const pq = require('./prompt-quality')

const PROMPT_VER = 3
const MODULE = 'slides'

const PALETTES = {
  dark: { bg: '#0f1218', fg: '#f3f6fb', accent: '#4d8bff' },
  light: { bg: '#ffffff', fg: '#1f2328', accent: '#2f5bd3' },
  academic: { bg: '#fbf8f1', fg: '#2b2a26', accent: '#7a4b12' },
  vivid: { bg: '#1b1035', fg: '#ffffff', accent: '#ffb347' },
}

const HARD_FORMAT = `JSON 结构：{"theme":{"palette":"dark|light|academic|vivid","titleSize":32,"bodySize":20,"colors":{"bg":"#0f1218","fg":"#f3f6fb","accent":"#4d8bff"}},"slides":[{"key":"模板 blueprint 的 key","layout":"cover|toc|section|bullets|table|chart|compare|timeline|quote|ending","title":"页标题（≤30字，结论句/行动标题，不要写「背景/概述/总结」这类空标题）","blocks":[{"type":"paragraph|bullets|numbered|table|chart|image|quote|callout","text":"内容（bullets 每行一条，最多 6 条、每条 ≤ 40 字）","origin":"source|inference|unstated","quote":"逐字原文（无则空串）","attrs":{}}],"notes":"讲稿（逐页对应，口语化可直接照读，约 80~160 字）","minutes":1}]}。
- slides 必须覆盖模板 blueprint 的全部 key 且顺序一致；每页只讲一件事；正文总字数 ≤ 400 字（不含讲稿）。
- 图片块必须在 attrs.alt 写替代文本；图表块在 attrs 写 seriesName / unit / source。
- 来自素材的结论给逐字 quote 且 origin="source"，否则 origin="inference"；禁止编造素材外事实与数据。`

function normalizeBlock(raw, materials) {
  const x = raw && typeof raw === 'object' ? raw : { text: String(raw || '') }
  const type = schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph'
  const attrs = x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs) ? { ...x.attrs } : {}
  if (Array.isArray(x.rows) && !attrs.rows) attrs.rows = x.rows
  if (x.alt && !attrs.alt) attrs.alt = String(x.alt)
  if (x.seriesName && !attrs.seriesName) attrs.seriesName = String(x.seriesName)
  if (x.unit && !attrs.unit) attrs.unit = String(x.unit)
  if (x.source && !attrs.source) attrs.source = String(x.source)
  if (Array.isArray(x.values) && !attrs.values) attrs.values = x.values
  if (Array.isArray(x.labels) && !attrs.labels) attrs.labels = x.labels
  const ra = common.resolveBlockAnchors(x, materials, 'inference')
  const origin = ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin)
  return { type, text: String(x.text === undefined || x.text === null ? '' : x.text).slice(0, 3000), attrs, origin, anchors: ra.anchors, locked: Boolean(x.locked) }
}

function normalizeTheme(raw) {
  const t = raw && typeof raw === 'object' ? raw : {}
  const palette = Object.prototype.hasOwnProperty.call(PALETTES, t.palette) ? t.palette : 'dark'
  const base = PALETTES[palette]
  const colors = t.colors && typeof t.colors === 'object' ? t.colors : {}
  return {
    palette,
    titleSize: Math.max(12, Math.min(96, Number(t.titleSize) || 32)),
    bodySize: Math.max(10, Math.min(64, Number(t.bodySize) || 20)),
    colors: {
      bg: String(colors.bg || base.bg),
      fg: String(colors.fg || base.fg),
      accent: String(colors.accent || base.accent),
    },
  }
}

function normalizeSlide(raw, materials, key) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const blocksRaw = Array.isArray(x.blocks) ? x.blocks : (x.text ? [{ type: 'paragraph', text: x.text, origin: x.origin, quote: x.quote }] : [])
  return {
    key: String(x.key || key || ''),
    layout: ['cover', 'toc', 'section', 'bullets', 'table', 'chart', 'compare', 'timeline', 'quote', 'ending'].includes(x.layout) ? x.layout : 'bullets',
    title: String(x.title || '').slice(0, 120),
    blocks: blocksRaw.map((b) => normalizeBlock(b, materials)),
    notes: String(x.notes || x.script || '').slice(0, 3000),
    minutes: Math.max(0, Math.min(60, Number(x.minutes) || 0)),
    anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
  }
}

function buildDoc(data, materials, template) {
  const d = data && typeof data === 'object' ? data : {}
  const incoming = Array.isArray(d.slides) ? d.slides : []
  const byKey = new Map()
  for (const s of incoming) if (s && typeof s === 'object' && s.key) byKey.set(String(s.key), s)
  const blueprint = template && Array.isArray(template.blueprint) ? template.blueprint : []
  const slides = []
  const used = new Set()
  if (blueprint.length) {
    for (const bp of blueprint) {
      const s = byKey.get(bp.key)
      if (s) used.add(s)
      const slide = s
        ? normalizeSlide(s, materials, bp.key)
        : normalizeSlide({ key: bp.key, layout: bp.key === 'cover' ? 'cover' : 'section', title: bp.title, blocks: [{ type: 'paragraph', text: `（待补充：${bp.promptHint || bp.title}）`, origin: 'inference' }] }, materials, bp.key)
      if (!slide.title) slide.title = bp.title || bp.key
      slides.push(slide)
    }
  }
  for (const s of incoming) {
    if (!s || typeof s !== 'object' || used.has(s)) continue
    if (blueprint.some((bp) => bp.key === s.key)) continue
    slides.push(normalizeSlide(s, materials, s.key || ''))
  }
  return {
    theme: normalizeTheme(d.theme),
    slides,
    designSystem: d.designSystem && typeof d.designSystem === 'object' ? { ...d.designSystem } : null,
    upstream: d.upstream && typeof d.upstream === 'object' ? { ...d.upstream } : null,
    qa: Array.isArray(d.qa) ? d.qa : [],
    audience: d.audience && typeof d.audience === 'object' ? { ...d.audience } : null,
    bilingual: d.bilingual && typeof d.bilingual === 'object' ? { ...d.bilingual } : null,
  }
}

async function generate({ values, template, materials, profileSummary, model }, deps) {
  const user = common.buildBasePrompt({
    role: '你是演示文稿设计师：按指定叙事模板组织有故事线的幻灯片，并给每页讲稿。',
    hardFormat: HARD_FORMAT,
    task: '按叙事模板生成幻灯片（theme + slides）。先定一句全篇叙事主张，再按「开场建立问题/张力 → 证据与机制展开 → 结论/行动」安排页面；页与页之间要有递进，每页只讲一个观点、标题写成可独立读懂的结论句/行动标题；每页给出讲稿 notes 与合理时长 minutes；控制单页文字量避免溢出。',
    template,
    profileSummary,
    values,
    materials,
    extraRules: [
      '双角色侧重：学生版突出展示逻辑与答辩要点；教师版突出授课节奏、讲者备注与课堂互动。不同叙事模板（讲授/答辩/开题/结题/读书报告/研究报告/项目汇报/路演）章节结构与页面顺序必须明显不同。每页必须给讲稿 notes 与建议时长 minutes；图表块给 attrs.seriesName/unit/source 与 values/labels；图片块给 attrs.alt 与 attrs.license 或 attrs.source。',
      pq.PPTX_RULES,
    ].join('\n'),
    selfCheck: pq.PPTX_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的演示文稿设计师，只输出合法 JSON。', user, maxTokens: 16384, retries: 1 })
  let doc = buildDoc(r.data, materials, template)
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if (!doc.slides.length || !valid.ok) throw Object.assign(new Error('模型返回的演示文稿为空或缺少正文，请重试'), { code: 'empty-slides' })
  const ds = p1.applyDesignSystem(doc, { masterId: (values && values.masterId) || '', palette: (values && values.palette) || (doc.theme && doc.theme.palette) || 'light', targetMinutes: values && values.targetMinutes }, deps)
  doc = ds.doc
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model, designSystem: doc.designSystem }
}

function parseHex(color) {
  const s = String(color || '').trim()
  let m = /^#([0-9a-f]{3})$/i.exec(s)
  if (m) return { r: parseInt(m[1][0] + m[1][0], 16), g: parseInt(m[1][1] + m[1][1], 16), b: parseInt(m[1][2] + m[1][2], 16) }
  m = /^#([0-9a-f]{6})$/i.exec(s)
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16) }
  return null
}

function luminance(rgb) {
  const f = (c) => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b)
}

function contrastRatio(fg, bg) {
  const a = parseHex(fg)
  const b = parseHex(bg)
  if (!a || !b) return null
  const l1 = luminance(a)
  const l2 = luminance(b)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100
}

function checkSlides(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  const theme = normalizeTheme(doc.theme)
  const checks = []
  const add = (id, label, passed, detail, severity) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: severity || 'medium' })

  // 1) 溢出
  const overflow = []
  for (const s of slides) {
    const titleLen = String(s.title || '').length
    if (titleLen > 40) overflow.push(`「${String(s.title || '').slice(0, 14)}…」标题 ${titleLen} 字 > 40`)
    let total = 0
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      const text = String((b && b.text) || '')
      total += text.length
      if (b && (b.type === 'bullets' || b.type === 'numbered')) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        if (lines.length > 6) overflow.push(`「${String(s.title || '').slice(0, 14)}」要点 ${lines.length} 条 > 6`)
        for (const l of lines) if (l.length > 60) overflow.push(`「${String(s.title || '').slice(0, 14)}」要点过长 ${l.length} 字 > 60`)
      }
    }
    if (total > 500) overflow.push(`「${String(s.title || '').slice(0, 14)}」正文 ${total} 字 > 500`)
  }
  add('overflow', '版式溢出检查', overflow.length === 0, overflow.length ? overflow.slice(0, 4).join('；') : `全部 ${slides.length} 页在字数/要点预算内`, 'high')

  // 2) 对比度
  const cFg = contrastRatio(theme.colors.fg, theme.colors.bg)
  const cAccent = contrastRatio(theme.colors.accent, theme.colors.bg)
  const contrastOk = cFg !== null && cAccent !== null && cFg >= 4.5 && cAccent >= 3
  add('contrast', '对比度检查（WCAG）', contrastOk, cFg === null || cAccent === null ? '主题颜色不是合法十六进制颜色' : `正文/背景 ${cFg}:1（需 ≥4.5），强调色/背景 ${cAccent}:1（需 ≥3）`, 'high')

  // 3) 字号
  const fontOk = theme.titleSize >= 28 && theme.bodySize >= 16
  add('font-size', '字号检查', fontOk, `标题 ${theme.titleSize}px（需 ≥28），正文 ${theme.bodySize}px（需 ≥16）`, 'medium')

  // 4) 一致性
  let maxRun = 0
  let run = 0
  let prev = ''
  for (const s of slides) {
    const lay = String(s.layout || '')
    if (lay === prev && lay !== 'cover' && lay !== 'section') run++
    else run = 1
    prev = lay
    if (run > maxRun) maxRun = run
  }
  const hasPalette = Boolean(PALETTES[theme.palette])
  const consistent = hasPalette && maxRun <= 3 && slides.length > 0
  add('consistency', '版式一致性检查', consistent, `配色 ${theme.palette}（${hasPalette ? '已定义' : '未知'}）；同类版式最长连续 ${maxRun} 页（需 ≤3）`, 'medium')

  // 5) 图片 alt
  const missingAlt = []
  let imageCount = 0
  for (const s of slides) {
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      if (!b || b.type !== 'image') continue
      imageCount++
      const alt = String((b.attrs && (b.attrs.alt || b.attrs.caption)) || '').trim()
      if (!alt) missingAlt.push(`「${String(s.title || '').slice(0, 14)}」中的图片缺少 alt`)
    }
  }
  add('alt-text', '图片无障碍 alt 文本', missingAlt.length === 0, imageCount === 0 ? '没有图片块' : (missingAlt.length ? missingAlt.slice(0, 4).join('；') : `${imageCount} 张图片均有 alt`), 'medium')

  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  const issues = checks.filter((c) => !c.passed).map((c) => ({ dimension: c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: c.id === 'overflow' ? '精简单页文字或拆页' : c.id === 'contrast' ? '调整主题配色提高对比度' : c.id === 'font-size' ? '增大标题/正文字号' : c.id === 'consistency' ? '调整版式节奏或主题配色' : '为图片补充 alt 文本' }))
  return { ok: true, module: MODULE, checks, score, theme, slideCount: slides.length, estimatedMinutes: slides.reduce((n, s) => n + (Number(s.minutes) > 0 ? Number(s.minutes) : 1), 0), issues }
}

function analyze(artifact, deps) {
  const base = checkSlides(artifact)
  const extra = p1.checkSlidesP1(artifact, deps)
  const p1Checks = extra.checks.map((c) => ({ ...c, id: 'p1-' + c.id, label: 'P1·' + c.label }))
  const issues = base.issues.concat(extra.issues.map((i) => ({ ...i, dimension: 'p1-' + String(i.dimension || 'check') })))
  const stale = common.staleSources(artifact, deps)
  if (stale.stale) issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，演示文稿可能过期', fixHint: '重新生成或对照更新' })
  return { ...base, p1Checks, issues, designSystem: extra.designSystem, rehearsal: extra.rehearsal, upstream: extra.upstream, stale }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  PALETTES,
  HARD_FORMAT,
  buildDoc,
  generate,
  checkSlides,
  analyze,
  contrastRatio,
  normalizeTheme,
  p1,
}
