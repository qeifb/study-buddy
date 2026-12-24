'use strict'

// 演示文稿 P1（计划 2.5）：设计系统（母版/主题/栅格/图表/表格/时间线/对比/引用/图标/讲者备注/讲义/时间估计）
// + AI 辅助（讲稿/逐字稿、Q&A 预演、答辩问题预测、按听众调整、双语、简化/扩写、排练反馈）+ 上游联动
const crypto = require('node:crypto')
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')

const MASTERS = [
  { id: 'academic-clean', name: '学术简约', palette: 'light', colors: { bg: '#ffffff', fg: '#1f2328', accent: '#2f5bd3' }, fonts: { title: 'Microsoft YaHei', body: 'Microsoft YaHei' }, grid: { cols: 12, rows: 6, gutter: 16 }, footer: 'StudyBuddy' },
  { id: 'dark-tech', name: '深色科技', palette: 'dark', colors: { bg: '#0f1218', fg: '#f3f6fb', accent: '#4d8bff' }, fonts: { title: 'Microsoft YaHei', body: 'Microsoft YaHei' }, grid: { cols: 12, rows: 6, gutter: 16 }, footer: 'StudyBuddy' },
  { id: 'vivid-pitch', name: '路演活力', palette: 'vivid', colors: { bg: '#1b1035', fg: '#ffffff', accent: '#ffb347' }, fonts: { title: 'Microsoft YaHei', body: 'Microsoft YaHei' }, grid: { cols: 12, rows: 6, gutter: 16 }, footer: 'StudyBuddy' },
  { id: 'academic-warm', name: '学术暖色', palette: 'academic', colors: { bg: '#fbf8f1', fg: '#2b2a26', accent: '#7a4b12' }, fonts: { title: 'SimSun', body: 'Microsoft YaHei' }, grid: { cols: 12, rows: 6, gutter: 16 }, footer: 'StudyBuddy' },
]

const LAYOUT_MINUTES = { cover: 0.5, toc: 0.5, section: 0.5, ending: 0.5, bullets: 1, table: 1.5, chart: 1.5, compare: 1.5, timeline: 1.5, quote: 0.5 }
const AUDIENCES = { student: '学生听众', teacher: '教师/同行', academic: '学术评委', industry: '行业/企业', executive: '管理层' }
const DESIGN_DEFAULT = { masterId: 'academic-clean', fonts: { title: 'Microsoft YaHei', body: 'Microsoft YaHei' }, grid: { cols: 12, rows: 6, gutter: 16 }, footer: 'StudyBuddy', logoText: '', handout: { includeNotes: true, slidesPerPage: 2 }, timing: { targetMinutes: 15, perSlide: {}, total: 0 }, elements: { charts: 0, tables: 0, timelines: 0, compares: 0, quotes: 0, icons: 0, images: 0 }, speakerNotes: true }

function normMaster(raw) {
  const m = raw && typeof raw === 'object' ? raw : {}
  const id = MASTERS.some((x) => x.id === m.id) ? m.id : 'academic-clean'
  const base = MASTERS.find((x) => x.id === id)
  const colors = m.colors && typeof m.colors === 'object' ? m.colors : {}
  return {
    id, name: String(m.name || base.name), palette: base.palette,
    colors: { bg: String(colors.bg || base.colors.bg), fg: String(colors.fg || base.colors.fg), accent: String(colors.accent || base.colors.accent) },
    fonts: { title: String((m.fonts && m.fonts.title) || base.fonts.title), body: String((m.fonts && m.fonts.body) || base.fonts.body) },
    grid: { cols: Math.max(4, Math.min(24, Number(m.grid && m.grid.cols) || base.grid.cols)), rows: Math.max(3, Math.min(12, Number(m.grid && m.grid.rows) || base.grid.rows)), gutter: Math.max(0, Math.min(48, Number(m.grid && m.grid.gutter) || base.grid.gutter)) },
    footer: String(m.footer !== undefined ? m.footer : base.footer).slice(0, 80),
  }
}

function estimateSlideMinutes(slide) {
  const s = slide && typeof slide === 'object' ? slide : {}
  const explicit = Number(s.minutes)
  const notes = String(s.notes || '')
  const base = LAYOUT_MINUTES[String(s.layout || 'bullets')] || 1
  if (explicit > 0) return Math.round(explicit * 10) / 10
  return Math.round((base + notes.length / 300) * 10) / 10
}

function normalizeDesignSystem(raw, doc) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const master = normMaster({
    id: x.masterId || (doc && doc.theme && doc.theme.masterId) || 'academic-clean',
    name: x.masterName,
    colors: x.colors,
    fonts: x.fonts,
    footer: x.footer,
    grid: x.grid,
  })
  const grid = x.grid && typeof x.grid === 'object' ? { cols: Number(x.grid.cols) || master.grid.cols, rows: Number(x.grid.rows) || master.grid.rows, gutter: Number(x.grid.gutter) || master.grid.gutter } : master.grid
  const slides = doc && Array.isArray(doc.slides) ? doc.slides : []
  const perSlide = {}
  const elements = { charts: 0, tables: 0, timelines: 0, compares: 0, quotes: 0, icons: 0, images: 0 }
  let total = 0
  slides.forEach((s, i) => {
    const m = estimateSlideMinutes(s)
    perSlide[s.id || s.key || ('s' + i)] = m
    total += m
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      if (!b) continue
      if (b.type === 'chart') elements.charts++
      else if (b.type === 'table') elements.tables++
      else if (b.type === 'image') elements.images++
      else if (b.type === 'quote') elements.quotes++
      if (b.attrs && b.attrs.icon) elements.icons++
    }
    if (s.layout === 'timeline') elements.timelines++
    if (s.layout === 'compare') elements.compares++
  })
  return {
    masterId: master.id,
    masterName: master.name,
    palette: master.palette,
    colors: master.colors,
    fonts: master.fonts,
    grid,
    footer: String(x.footer !== undefined ? x.footer : master.footer).slice(0, 80),
    logoText: String(x.logoText || '').slice(0, 40),
    handout: { includeNotes: x.handout ? x.handout.includeNotes !== false : true, slidesPerPage: Math.max(1, Math.min(6, Number(x.handout && x.handout.slidesPerPage) || 2)) },
    timing: { targetMinutes: Math.max(1, Math.min(240, Number(x.timing && x.timing.targetMinutes) || 15)), perSlide, total: Math.round(total * 10) / 10 },
    elements,
    speakerNotes: x.speakerNotes !== false,
  }
}

// 应用设计系统（母版 / 主题 / 栅格 / 页脚 / 品牌包 / 时间估计）
function applyDesignSystem(doc, opts, deps) {
  const src = doc && typeof doc === 'object' ? doc : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const out = JSON.parse(JSON.stringify(src))
  if (!Array.isArray(out.slides)) out.slides = []
  let master = normMaster({ id: o.masterId || (out.designSystem && out.designSystem.masterId) || (o.palette && MASTERS.find((m) => m.palette === o.palette) ? MASTERS.find((m) => m.palette === o.palette).id : 'academic-clean') })
  if (o.palette && ['dark', 'light', 'academic', 'vivid'].includes(o.palette)) {
    const hit = MASTERS.find((m) => m.palette === o.palette)
    if (hit && !o.masterId) master = normMaster({ id: hit.id })
  }
  if (o.brandId) {
    try {
      const res = common.templateStore.listBrands(common.coreDeps(deps))
      const brands = Array.isArray(res) ? res : (res && Array.isArray(res.brands) ? res.brands : [])
      const b = brands.find((x) => x && x.id === o.brandId)
      if (b) {
        master = normMaster({ ...master, colors: { bg: master.colors.bg, fg: master.colors.fg, accent: b.primary || master.colors.accent }, footer: b.footer || master.footer, fonts: { title: b.fontFamily || master.fonts.title, body: b.fontFamily || master.fonts.body } })
        if (b.name) master.name = `${b.name} 品牌包`
      }
    } catch {}
  }
  if (o.fonts && typeof o.fonts === 'object') master.fonts = { title: String(o.fonts.title || master.fonts.title), body: String(o.fonts.body || master.fonts.body) }
  const prevTheme = out.theme && typeof out.theme === 'object' ? out.theme : {}
  const titleSize = Math.max(12, Math.min(96, Number(prevTheme.titleSize) || 32))
  const bodySize = Math.max(10, Math.min(64, Number(prevTheme.bodySize) || 20))
  out.theme = { ...prevTheme, palette: master.palette, titleSize, bodySize, colors: { ...master.colors }, fonts: { ...master.fonts }, masterId: master.id }
  out.designSystem = normalizeDesignSystem({
    masterId: master.id,
    masterName: master.name,
    colors: master.colors,
    fonts: master.fonts,
    grid: o.grid || master.grid,
    footer: o.footer !== undefined ? o.footer : master.footer,
    logoText: o.logoText || '',
    handout: o.handout || (out.designSystem && out.designSystem.handout),
    timing: { targetMinutes: Number(o.targetMinutes) || (out.designSystem && out.designSystem.timing && out.designSystem.timing.targetMinutes) || 15 },
    speakerNotes: o.speakerNotes,
  }, out)
  // 每页补时间估计（写回 minutes，保留显式值）
  out.slides.forEach((s, i) => {
    if (!s || typeof s !== 'object') return
    const m = estimateSlideMinutes(s)
    if (!(Number(s.minutes) > 0)) s.minutes = m
  })
  out.designSystem = normalizeDesignSystem(out.designSystem, out)
  return { ok: true, doc: out, designSystem: out.designSystem }
}

// ---------- 排练反馈（确定性，基于时长/讲稿/字数） ----------

function rehearsal(artifact, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  const o = opts && typeof opts === 'object' ? opts : {}
  const target = Math.max(1, Math.min(240, Number(o.targetMinutes) || (doc.designSystem && doc.designSystem.timing && doc.designSystem.timing.targetMinutes) || 15))
  const per = []
  let totalMin = 0
  let notesMissing = 0
  let tooDense = 0
  let overBody = 0
  slides.forEach((s, i) => {
    const minutes = estimateSlideMinutes(s)
    totalMin += minutes
    const notes = String(s.notes || '')
    const bodyChars = (Array.isArray(s.blocks) ? s.blocks : []).reduce((n, b) => n + String((b && b.text) || '').length, 0)
    const notesChars = notes.length
    const wordsPerMin = minutes > 0 ? Math.round(notesChars / minutes) : 0
    const flags = []
    if (notesChars < 10) { flags.push('缺少讲稿'); notesMissing++ }
    if (bodyChars > 500) { flags.push('单页文字过多'); overBody++ }
    if (minutes > 0 && notesChars / minutes > 260) { flags.push('讲稿语速过快（>260 字/分钟）'); tooDense++ }
    per.push({ index: i + 1, title: String(s.title || ''), layout: String(s.layout || ''), minutes, bodyChars, notesChars, wordsPerMin, flags })
  })
  totalMin = Math.round(totalMin * 10) / 10
  const ratio = totalMin / target
  const timingOk = ratio >= 0.6 && ratio <= 1.5
  const suggestions = []
  if (!slides.length) suggestions.push('演示文稿为空')
  if (!timingOk) suggestions.push(ratio < 0.6 ? `总时长 ${totalMin} 分钟明显短于目标 ${target} 分钟：补充内容或讲稿` : `总时长 ${totalMin} 分钟超出目标 ${target} 分钟：精简页面或压缩讲稿`)
  if (notesMissing) suggestions.push(`${notesMissing} 页缺少讲稿：建议补充逐字稿（可点「生成讲稿」）`)
  if (overBody) suggestions.push(`${overBody} 页文字过多：每页建议 ≤400 字，拆页或改用图表`)
  if (tooDense) suggestions.push(`${tooDense} 页讲稿语速偏快：放慢语速或增加页面时长`)
  const penalty = (timingOk ? 0 : 0.25) + Math.min(0.3, notesMissing * 0.05) + Math.min(0.2, overBody * 0.05) + Math.min(0.15, tooDense * 0.05)
  const score = Math.max(0, Math.round((1 - penalty) * 100) / 100)
  return {
    ok: true, slideCount: slides.length, totalMinutes: totalMin, targetMinutes: target, ratio: Math.round(ratio * 100) / 100, timingOk,
    notesMissing, tooDense, overBody, score, perSlide: per, suggestions,
  }
}

// ---------- AI 辅助：讲稿 / Q&A / 答辩预测 / 听众调整 / 双语 / 简化扩写 ----------

function slideBrief(slides) {
  return (Array.isArray(slides) ? slides : []).map((s) => ({
    key: s.key || '',
    title: String(s.title || ''),
    layout: String(s.layout || ''),
    text: (Array.isArray(s.blocks) ? s.blocks : []).map((b) => String((b && b.text) || '')).join(' ').slice(0, 300),
    notes: String(s.notes || '').slice(0, 200),
  }))
}

async function generateScript(artifact, opts, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const target = Math.max(1, Number(opts && opts.targetMinutes) || 15)
  if (common.aiAvailable(deps)) {
    try {
      const brief = slideBrief(slides)
      const user = [
        '只输出一个 JSON 对象：{"scripts":[{"key":"页 key","notes":"该页逐字讲稿（口语化、可直接照读）"}]}。',
        `请为以下演示文稿生成逐页讲稿/逐字稿，总时长约 ${target} 分钟。要求：每页讲稿约 80~160 字（按每分钟约 220 字控制），结构含「开场承接 → 本页核心观点 → 依据/例子 → 过渡到下一页」；使用口语短句，不写书面长难句；只能使用页面已有信息，不编造页面之外的数据、文献或案例；页面没有数据时不要补数字；必要时用「举个例子（示意）」并说明是示例。`,
        JSON.stringify(brief).slice(0, 9000),
      ].join('\n')
      const r = await common.generateJson({ deps, system: '你是演讲教练，只输出合法 JSON。', user, maxTokens: 8192, retries: 1 })
      const list = Array.isArray(r.data.scripts) ? r.data.scripts : []
      const byKey = new Map(list.map((x) => [String((x && x.key) || ''), String((x && x.notes) || '')]))
      const out = JSON.parse(JSON.stringify(doc))
      let updated = 0
      out.slides.forEach((s, i) => {
        const t = byKey.get(String(s.key || '')) || byKey.get(String(i)) || ''
        if (t) { s.notes = t.slice(0, 3000); updated++ }
      })
      return { ok: true, doc: out, updated, mode: 'ai', aiUsed: true, note: '讲稿由在线 AI 生成，需人工核对与试讲调整' }
    } catch (e) {
      const code = (e && e.code) || 'script-ai-failed'
      return { ...offlineScript(doc, slides, target), note: `AI 讲稿生成失败（${code}），已降级为离线讲稿草稿（未使用 AI）` }
    }
  }
  return offlineScript(doc, slides, target)
}

function offlineScript(doc, slides, target) {
  const out = JSON.parse(JSON.stringify(doc))
  let updated = 0
  out.slides.forEach((s, i) => {
    if (String(s.notes || '').length >= 20) return
    const lines = (Array.isArray(s.blocks) ? s.blocks : []).map((b) => String((b && b.text) || '').replace(/\r?\n/g, '；')).filter(Boolean)
    s.notes = `【离线讲稿草稿·未使用 AI】本页主题「${String(s.title || '')}」。${lines.join('。') || '（请补充本页要点）'}`
    updated++
  })
  return { ok: true, doc: out, updated, mode: 'offline-draft', aiUsed: false, note: '未配置在线 AI：按页面要点拼接离线讲稿草稿（已明确标注，不冒充 AI 生成）', targetMinutes: target }
}

async function qaPredict(artifact, opts, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const n = Math.max(1, Math.min(20, Number(opts && opts.count) || 6))
  const allText = slides.map((s) => `${s.title || ''} ${(Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text || '').join(' ')} ${s.notes || ''}`).join('\n')
  const normAll = provenance.normalizeForMatch(allText)
  if (common.aiAvailable(deps)) {
    try {
      const user = [
        `只输出一个 JSON 对象：{"questions":[{"question":"可能被问到的问题","answerHint":"回答要点（≤120 字）","basis":"source|inference","quote":"逐字摘自页面的依据（无则空串）"}]}。`,
        `请基于以下演示文稿预测 ${n} 个听众/答辩问题，并给出回答要点；有页面依据的给逐字 quote 且 basis="source"，否则 basis="inference"，不要编造文献/数据。`,
        JSON.stringify(slideBrief(slides)).slice(0, 9000),
      ].join('\n')
      const r = await common.generateJson({ deps, system: '你是答辩教练，只输出合法 JSON。', user, maxTokens: 4800, retries: 1 })
      const list = Array.isArray(r.data.questions) ? r.data.questions : []
      const questions = list.map((q) => {
        const x = q && typeof q === 'object' ? q : { question: String(q || '') }
        const quote = String(x.quote || '').trim()
        const verified = Boolean(quote) && normAll.includes(provenance.normalizeForMatch(quote))
        return { question: String(x.question || '').slice(0, 300), answerHint: String(x.answerHint || '').slice(0, 400), basis: verified ? 'source' : 'inference', quote: verified ? quote.slice(0, 300) : '', verified }
      }).filter((q) => q.question).slice(0, n)
      if (questions.length) return { ok: true, questions, mode: 'ai', aiUsed: true, note: '答辩问题预测由在线 AI 生成，basis 为 inference 的条目属于推测，需人工核对' }
    } catch (e) { /* 降级启发式 */ }
  }
  // 启发式离线预测（标 inference）
  const questions = []
  const heuristics = [
    (t) => `为什么「${t}」是必要的？能否结合一个具体例子说明？`,
    (t) => `「${t}」的依据是什么？如果条件变化，结论还成立吗？`,
    (t) => `「${t}」与前面内容有什么联系？可能的反例是什么？`,
  ]
  for (const s of slides) {
    const title = String(s.title || '').trim()
    if (!title || ['cover', 'toc', 'ending'].includes(String(s.layout || ''))) continue
    const hint = String(s.notes || '').slice(0, 160) || (Array.isArray(s.blocks) ? s.blocks.map((b) => String(b.text || '').slice(0, 60)).filter(Boolean).join('；').slice(0, 160) : '')
    questions.push({ question: heuristics[questions.length % heuristics.length](title), answerHint: hint || '结合本页内容作答，并说明依据', basis: 'inference', quote: '', verified: false })
    if (questions.length >= n) break
  }
  return { ok: true, questions, mode: 'heuristic-offline', aiUsed: false, note: '未配置在线 AI：按页面标题生成通用答辩问题（均标为推断，不代表 AI 预测）' }
}

async function audienceAdapt(artifact, opts, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const audience = Object.prototype.hasOwnProperty.call(AUDIENCES, String(opts && opts.audience)) ? String(opts.audience) : 'academic'
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const out = JSON.parse(JSON.stringify(doc))
  const hint = `【听众：${AUDIENCES[audience]}】`
  if (common.aiAvailable(deps)) {
    try {
      const user = [
        '只输出一个 JSON 对象：{"slides":[{"key":"页 key","notes":"按目标听众调整后的讲稿（≤300 字）","title":"可选：更贴合听众的标题"}]}。',
        `请把以下演示文稿调整给「${AUDIENCES[audience]}」：调整讲稿措辞、强调重点与开场/结尾；不编造页面之外的事实。`,
        JSON.stringify(slideBrief(slides)).slice(0, 9000),
      ].join('\n')
      const r = await common.generateJson({ deps, system: '你是演讲教练，只输出合法 JSON。', user, maxTokens: 6400, retries: 1 })
      const list = Array.isArray(r.data.slides) ? r.data.slides : []
      const byKey = new Map(list.map((x) => [String((x && x.key) || ''), x]))
      out.slides.forEach((s, i) => {
        const x = byKey.get(String(s.key || '')) || byKey.get(String(i))
        if (!x) return
        if (x.notes) s.notes = String(x.notes).slice(0, 3000)
        if (x.title) s.title = String(x.title).slice(0, 120)
      })
      out.audience = { key: audience, label: AUDIENCES[audience], aiUsed: true, at: Date.now() }
      return { ok: true, doc: out, audience, mode: 'ai', aiUsed: true, note: `已按「${AUDIENCES[audience]}」调整（在线 AI，需人工核对）` }
    } catch (e) { /* 降级 */ }
  }
  out.slides.forEach((s) => { if (!String(s.notes || '').includes(hint)) s.notes = `${hint}${String(s.notes || '')}`.slice(0, 3000) })
  out.audience = { key: audience, label: AUDIENCES[audience], aiUsed: false, at: Date.now() }
  return { ok: true, doc: out, audience, mode: 'offline', aiUsed: false, note: `未配置在线 AI：已在讲稿前标注听众「${AUDIENCES[audience]}」，未改写正文（不冒充 AI 调整）` }
}

async function bilingual(artifact, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  const out = JSON.parse(JSON.stringify(doc))
  if (!common.aiAvailable(deps)) {
    return { ok: true, doc: out, mode: 'offline', aiUsed: false, note: '未配置在线 AI：未生成英文对照（不伪造英文内容）' }
  }
  try {
    const user = [
      '只输出一个 JSON 对象：{"slides":[{"key":"页 key","titleEn":"英文标题","notesEn":"英文讲稿摘要（≤120 词）"}]}。',
      '请为以下演示文稿生成中英双语对照，术语准确，不添加原意之外的事实。',
      JSON.stringify(slideBrief(slides)).slice(0, 9000),
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是双语演讲教练，只输出合法 JSON。', user, maxTokens: 6400, retries: 1 })
    const list = Array.isArray(r.data.slides) ? r.data.slides : []
    const byKey = new Map(list.map((x) => [String((x && x.key) || ''), x]))
    let updated = 0
    out.slides.forEach((s, i) => {
      const x = byKey.get(String(s.key || '')) || byKey.get(String(i))
      if (!x) return
      const en = [x.titleEn ? `EN: ${x.titleEn}` : '', x.notesEn ? `EN Notes: ${x.notesEn}` : ''].filter(Boolean).join('\n')
      if (en) { s.notes = `${String(s.notes || '')}\n${en}`.trim().slice(0, 3000); updated++ }
    })
    out.bilingual = { enabled: true, aiUsed: true, at: Date.now() }
    return { ok: true, doc: out, updated, mode: 'ai', aiUsed: true, note: '双语对照由在线 AI 生成，需人工核对' }
  } catch (e) {
    return { ok: false, error: (e && e.code) || 'bilingual-failed', message: String((e && e.message) || e) }
  }
}

async function rewriteSlide(artifact, payload, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  const idx = Number(payload && payload.slideIndex)
  const op = String((payload && payload.op) || 'simplify')
  if (!slides.length) return { ok: false, error: 'empty-slides', message: '演示文稿为空' }
  if (!(idx >= 0 && idx < slides.length)) return { ok: false, error: 'slide-not-found', message: '找不到该页' }
  if (!common.aiAvailable(deps)) return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法进行简化/扩写（不冒充 AI 改写）' }
  const s = slides[idx]
  try {
    const user = [
      '只输出一个 JSON 对象：{"title":"页标题","bullets":["要点1","要点2"]}。',
      op === 'expand' ? '请把本页要点扩写为 4~6 条更具体的要点（每条 ≤ 40 字），不添加页面之外的事实。' : '请把本页要点简化/精简为 2~4 条更短、更易懂的要点（每条 ≤ 20 字），保留关键术语。',
      JSON.stringify({ title: s.title, text: (Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text).join('\n') }).slice(0, 3000),
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是演示文稿编辑，只输出合法 JSON。', user, maxTokens: 2400, retries: 1 })
    const out = JSON.parse(JSON.stringify(doc))
    const target = out.slides[idx]
    if (r.data.title) target.title = String(r.data.title).slice(0, 120)
    const bullets = Array.isArray(r.data.bullets) ? r.data.bullets.map(String).filter(Boolean).slice(0, 8) : []
    if (bullets.length) {
      const bIdx = (Array.isArray(target.blocks) ? target.blocks : []).findIndex((b) => b && (b.type === 'bullets' || b.type === 'paragraph'))
      if (bIdx >= 0) target.blocks[bIdx].text = bullets.join('\n')
      else { if (!Array.isArray(target.blocks)) target.blocks = []; target.blocks.push({ id: schema.genId('b'), type: 'bullets', text: bullets.join('\n'), attrs: {}, origin: 'inference', anchors: [], locked: false }) }
    }
    return { ok: true, doc: out, op, slideIndex: idx, changed: true, mode: 'ai', aiUsed: true }
  } catch (e) {
    return { ok: false, error: (e && e.code) || 'rewrite-failed', message: String((e && e.message) || e) }
  }
}

// ---------- 上游联动（导图/总结/电子书/日志 → 演示；上游更新提示） ----------

function docText(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const lines = []
  if (a.module === 'outline') {
    const walk = (nodes, depth) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        lines.push(`${'  '.repeat(depth)}- ${n.text || ''}${n.note ? '：' + n.note : ''}`)
        walk(n.children, depth + 1)
      }
    }
    walk(doc.nodes, 0)
  } else if (a.module === 'courseware') {
    for (const o of Array.isArray(doc.objectives) ? doc.objectives : []) lines.push(`目标：${o}`)
    for (const p of Array.isArray(doc.pages) ? doc.pages : []) {
      lines.push(`## ${p.title || ''}`)
      for (const b of Array.isArray(p.blocks) ? p.blocks : []) if (b && b.text) lines.push(String(b.text))
    }
  } else if (Array.isArray(doc.sections)) {
    for (const sec of doc.sections) {
      lines.push(`## ${sec.title || ''}`)
      for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) if (b && b.text) lines.push(String(b.text))
    }
  }
  return lines.join('\n').slice(0, 60000)
}

function contentHash(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj || {})).digest('hex')
}

function checkUpstream(artifact, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const up = a.doc && a.doc.upstream && typeof a.doc.upstream === 'object' ? a.doc.upstream : null
  if (!up || !up.artifactId) return { ok: true, hasUpstream: false, stale: false }
  try {
    const got = common.store.getArtifact(a.projectId || '', up.artifactId, 0, common.coreDeps(deps))
    if (!got || !got.ok) return { ok: true, hasUpstream: true, stale: true, reason: 'upstream-missing', upstream: up }
    const curHash = contentHash(got.artifact.doc)
    const stale = curHash !== up.contentHash || (got.meta && Number(got.meta.latestVersion) !== Number(up.version))
    return { ok: true, hasUpstream: true, stale, reason: stale ? 'upstream-changed' : '', upstream: up, currentVersion: got.meta ? got.meta.latestVersion : 0, linkedVersion: up.version }
  } catch {
    return { ok: true, hasUpstream: true, stale: false, upstream: up }
  }
}

async function generateFromUpstream(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const projectId = String(p.projectId || '').trim()
  if (!common.projects.validProjectId(projectId)) return { ok: false, error: 'invalid-project-id', message: '项目编号无效' }
  const upId = String(p.upstreamArtifactId || p.fromArtifactId || '').trim()
  const got = common.store.getArtifact(projectId, upId, 0, common.coreDeps(deps))
  if (!got.ok) return { ok: false, error: 'upstream-not-found', message: '找不到上游产物（请先生成导图或总结）' }
  const up = got.artifact
  const text = docText(up)
  if (!text.trim()) return { ok: false, error: 'upstream-empty', message: '上游产物内容为空，无法生成演示文稿' }
  const template = common.resolveTemplate('slides', p.templateId || '', deps)
  const profileCtx = common.profileContext(deps)
  const modelInfo = common.resolveModel(deps, 'strong')
  const values = { ...(p.values && typeof p.values === 'object' ? p.values : {}), topic: String(p.topic || p.title || up.title || template.name).slice(0, 120) }
  const materials = [{ id: 'artifact:' + up.artifactId, kind: 'webclip', title: String(up.title || '上游产物'), text, chars: text.length, totalChars: text.length, truncated: false }]
  const slidesMod = require('./slides')
  let gen
  try {
    gen = await slidesMod.generate({ values, template, materials, profileSummary: profileCtx.summary, profile: profileCtx.profile, model: modelInfo.model, roleView: p.roleView || null }, deps)
  } catch (e) {
    const code = (e && e.code) || 'generate-failed'
    if (code === 'ai-not-configured') return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法从上游产物生成演示文稿（不冒充 AI 生成）' }
    return { ok: false, error: code, message: String((e && e.message) || e) }
  }
  if (!gen || !gen.ok) return gen || { ok: false, error: 'empty-result', message: '没有生成可用内容' }
  let doc = common.schema.normalizeDoc('slides', gen.doc)
  const design = applyDesignSystem(doc, { masterId: p.masterId || 'academic-clean', targetMinutes: p.targetMinutes || 15 }, deps)
  doc = design.doc
  doc.upstream = {
    artifactId: up.artifactId, version: got.meta.latestVersion, title: String(up.title || ''), module: String(up.module || ''),
    contentHash: contentHash(up.doc), linkedAt: Date.now(),
  }
  const title = String(p.title || values.topic || template.name || '演示文稿').slice(0, 120)
  const save = common.saveGenerated({
    projectId, module: 'slides', title, doc, templateId: template.id, promptVer: gen.promptVer || slidesMod.PROMPT_VER, model: modelInfo.model,
    sourceRefs: [...(Array.isArray(up.sourceRefs) ? up.sourceRefs : []), 'artifact:' + up.artifactId],
    contextUsage: { charsSent: text.length, truncated: false, sources: [{ sourceId: 'artifact:' + up.artifactId, charsUsed: text.length, totalChars: text.length, range: [] }] },
    roleView: p.roleView || null, note: `联动生成自 ${up.module} ${up.artifactId} v${got.meta.latestVersion}`,
  }, deps)
  if (!save || !save.ok) return save || { ok: false, error: 'save-failed', message: '保存失败' }
  return {
    ok: true, module: 'slides', projectId, artifactId: save.artifactId, version: save.version, artifact: save.artifact,
    templateId: template.id, templateName: template.name, model: modelInfo.model, cached: false,
    upstream: doc.upstream, designSystem: doc.designSystem,
  }
}

// P1 质量检查扩展：图片许可 / 设计系统 / 时间估计 / 无障碍（alt 已有）+ 上游过期
function checkSlidesP1(artifact, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const slides = Array.isArray(doc.slides) ? doc.slides : []
  const theme = doc.theme && typeof doc.theme === 'object' ? doc.theme : {}
  const checks = []
  const add = (id, label, passed, detail) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: 'medium' })
  const missingLicense = []
  let imgN = 0
  for (const s of slides) {
    for (const b of Array.isArray(s.blocks) ? s.blocks : []) {
      if (!b || b.type !== 'image') continue
      imgN++
      const attrs = b.attrs || {}
      const license = String(attrs.license || attrs.source || '').trim()
      if (!license) missingLicense.push(String(s.title || '').slice(0, 14))
    }
  }
  add('image-license', '图片许可/来源', missingLicense.length === 0, imgN === 0 ? '没有图片块' : (missingLicense.length ? `缺少许可/来源：${missingLicense.slice(0, 3).join('、')}` : `${imgN} 张图片均标注许可/来源`))
  const ds = normalizeDesignSystem(doc.designSystem, doc)
  const dsOk = Boolean(doc.designSystem && doc.designSystem.masterId && ds.fonts && ds.grid && ds.timing.total > 0)
  add('design-system', '设计系统一致性', dsOk, dsOk ? `母版 ${ds.masterName}（${ds.masterId}）· 字体 ${ds.fonts.title}/${ds.fonts.body} · 栅格 ${ds.grid.cols}×${ds.grid.rows} · 页脚 ${ds.footer || '—'}` : '未应用设计系统（母版/栅格/时间估计）')
  const target = ds.timing.targetMinutes || 15
  const ratio = ds.timing.total / target
  add('timing', '逐页时间估计', ds.timing.total > 0 && ratio >= 0.5 && ratio <= 1.6, `估计总时长 ${ds.timing.total} 分钟（目标 ${target} 分钟，每页已估算）`)
  const reh = rehearsal(a, { targetMinutes: target })
  add('rehearsal', '讲稿与语速', reh.notesMissing === 0 && reh.tooDense === 0, `缺讲稿 ${reh.notesMissing} 页 · 语速过快 ${reh.tooDense} 页 · 排练得分 ${reh.score}`)
  const up = checkUpstream(a, deps)
  add('upstream', '上游产物同步', !up.stale, up.hasUpstream ? (up.stale ? `上游产物已更新（联动 v${up.linkedVersion} → 当前 v${up.currentVersion}），演示文稿标为「需更新」` : `上游产物未变化（v${up.linkedVersion}）`) : '未关联上游产物')
  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  return { checks, score, designSystem: ds, rehearsal: reh, upstream: up, issues: checks.filter((c) => !c.passed).map((c) => ({ dimension: c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: c.id === 'image-license' ? '为图片补充许可/来源' : c.id === 'design-system' ? '应用设计系统' : c.id === 'timing' ? '调整页数或目标时长' : c.id === 'rehearsal' ? '补充讲稿或精简文字' : '上游产物已更新，建议重新生成演示文稿' })) }
}

module.exports = {
  MASTERS,
  LAYOUT_MINUTES,
  AUDIENCES,
  DESIGN_DEFAULT,
  normMaster,
  estimateSlideMinutes,
  normalizeDesignSystem,
  applyDesignSystem,
  rehearsal,
  generateScript,
  offlineScript,
  qaPredict,
  audienceAdapt,
  bilingual,
  rewriteSlide,
  docText,
  contentHash,
  checkUpstream,
  generateFromUpstream,
  checkSlidesP1,
}
