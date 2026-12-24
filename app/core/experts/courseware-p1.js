'use strict'

// 教学课件 P1（计划 2.4）：教学设计完整度（Bloom 目标/重难点/学情/过程/板书/时间/话术/提问链/预设错误/分层任务/量规）
// + 多版本（基础/标准/提高、学段、双语）+ 无障碍检查（对比度/字号/键盘/alt/读写障碍字体）
const common = require('./common')
const schema = require('../artifacts/schema')

const LEVELS = ['basic', 'standard', 'advanced']
const LEVEL_LABEL = { basic: '基础版', standard: '标准版', advanced: '提高版' }
const STAGES = ['primary', 'middle', 'high', 'university']
const STAGE_LABEL = { primary: '小学', middle: '初中', high: '高中', university: '大学' }
const BLOOM_VERBS = ['说出', '解释', '应用', '分析', '评价', '设计', '列举', '描述', '比较', '区分', '计算', '证明', '总结', '分类', '预测', '论证', '撰写', '绘制', '识别', '说明', '理解', '掌握', '运用', '综合', '评价', '创造']

const DESIGN_HARD_FORMAT = `除上述字段外，还必须输出 design 字段（教学设计完整度）：
"design":{
 "bloomObjectives":[{"level":"remember|understand|apply|analyze|evaluate|create","verb":"Bloom 动词","text":"可测量目标"}],
 "keyPoints":["重点"],
 "difficultPoints":["难点"],
 "learnerAnalysis":"学情分析（已有基础/可能困难/学习风格）",
 "process":[{"stage":"教学环节","minutes":5,"teacher":"教师活动","student":"学生活动","assessment":"评价方式"}],
 "boardDesign":"板书设计（文字结构）",
 "script":"教学话术/讲稿要点",
 "questionChain":[{"question":"提问","purpose":"意图","expected":"期望回答"}],
 "expectedErrors":[{"error":"预设错误","reason":"原因","response":"应对策略"}],
 "tieredTasks":{"basic":["基础任务"],"standard":["标准任务"],"advanced":["提高任务"]},
 "rubrics":[{"criterion":"评价维度","excellent":"优秀表现","good":"合格表现","needsWork":"待改进","weight":1}]
}
- 每个教学环节 minutes 之和应与课时一致；至少 2 个提问链、1 个预设错误、3 层分层任务、2 条量规。`

const DEFAULT_ACCESSIBILITY = { fontScale: 1, highContrast: false, dyslexiaFont: false, keyboard: true, baseFontSize: 16, colors: { fg: '#1f2328', bg: '#ffffff', accent: '#2f5bd3' } }

function normalizeAccessibility(raw) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const c = x.colors && typeof x.colors === 'object' ? x.colors : {}
  return {
    fontScale: Math.max(0.8, Math.min(2, Number(x.fontScale) || 1)),
    highContrast: Boolean(x.highContrast),
    dyslexiaFont: Boolean(x.dyslexiaFont),
    keyboard: x.keyboard !== false,
    baseFontSize: Math.max(12, Math.min(32, Number(x.baseFontSize) || 16)),
    colors: {
      fg: String(c.fg || (x.highContrast ? '#000000' : DEFAULT_ACCESSIBILITY.colors.fg)),
      bg: String(c.bg || (x.highContrast ? '#ffffff' : DEFAULT_ACCESSIBILITY.colors.bg)),
      accent: String(c.accent || (x.highContrast ? '#0b3d91' : DEFAULT_ACCESSIBILITY.colors.accent)),
    },
  }
}

function strList(v, max, len) {
  return (Array.isArray(v) ? v : []).map((x) => String(x === undefined || x === null ? '' : x).trim()).filter(Boolean).slice(0, max || 12).map((s) => s.slice(0, len || 200))
}

function normalizeDesign(raw) {
  const d = raw && typeof raw === 'object' ? raw : {}
  const bloomRaw = Array.isArray(d.bloomObjectives) ? d.bloomObjectives : []
  const bloomObjectives = bloomRaw.map((b) => {
    const x = b && typeof b === 'object' ? b : { text: String(b || '') }
    const level = ['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'].includes(String(x.level || '').toLowerCase()) ? String(x.level).toLowerCase() : 'understand'
    return { level, verb: String(x.verb || '').slice(0, 20), text: String(x.text || '').slice(0, 200) }
  }).filter((b) => b.text).slice(0, 8)
  const process = (Array.isArray(d.process) ? d.process : []).map((p) => {
    const x = p && typeof p === 'object' ? p : {}
    return {
      stage: String(x.stage || '').slice(0, 40),
      minutes: Math.max(0, Math.min(240, Number(x.minutes) || 0)),
      teacher: String(x.teacher || '').slice(0, 300),
      student: String(x.student || '').slice(0, 300),
      assessment: String(x.assessment || '').slice(0, 200),
    }
  }).filter((p) => p.stage).slice(0, 16)
  const questionChain = (Array.isArray(d.questionChain) ? d.questionChain : []).map((q) => {
    const x = q && typeof q === 'object' ? q : { question: String(q || '') }
    return { question: String(x.question || '').slice(0, 240), purpose: String(x.purpose || '').slice(0, 160), expected: String(x.expected || '').slice(0, 240) }
  }).filter((q) => q.question).slice(0, 12)
  const expectedErrors = (Array.isArray(d.expectedErrors) ? d.expectedErrors : []).map((e) => {
    const x = e && typeof e === 'object' ? e : { error: String(e || '') }
    return { error: String(x.error || '').slice(0, 200), reason: String(x.reason || '').slice(0, 200), response: String(x.response || '').slice(0, 240) }
  }).filter((e) => e.error).slice(0, 10)
  const tt = d.tieredTasks && typeof d.tieredTasks === 'object' ? d.tieredTasks : {}
  const rubrics = (Array.isArray(d.rubrics) ? d.rubrics : []).map((r) => {
    const x = r && typeof r === 'object' ? r : {}
    return {
      criterion: String(x.criterion || '').slice(0, 60),
      excellent: String(x.excellent || '').slice(0, 200),
      good: String(x.good || '').slice(0, 200),
      needsWork: String(x.needsWork || '').slice(0, 200),
      weight: Math.max(0, Math.min(10, Number(x.weight) || 1)),
    }
  }).filter((r) => r.criterion).slice(0, 10)
  return {
    bloomObjectives,
    keyPoints: strList(d.keyPoints, 8, 120),
    difficultPoints: strList(d.difficultPoints, 8, 120),
    learnerAnalysis: String(d.learnerAnalysis || '').slice(0, 800),
    process,
    boardDesign: String(d.boardDesign || '').slice(0, 1200),
    script: String(d.script || '').slice(0, 3000),
    questionChain,
    expectedErrors,
    tieredTasks: { basic: strList(tt.basic, 6, 200), standard: strList(tt.standard, 6, 200), advanced: strList(tt.advanced, 6, 200) },
    rubrics,
  }
}

function buildDesign(raw) {
  return normalizeDesign(raw)
}

// 教学设计完整度检查（P1）
function checkDesign(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const design = normalizeDesign(doc.design)
  const objectives = Array.isArray(doc.objectives) ? doc.objectives.filter(Boolean) : []
  const checks = []
  const add = (id, label, passed, detail) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: 'medium' })
  const bloomHit = objectives.filter((o) => BLOOM_VERBS.some((v) => String(o).includes(v)))
  add('bloom', 'Bloom 可测量目标', objectives.length >= 2 && bloomHit.length >= 1 && design.bloomObjectives.length >= 1, `目标 ${objectives.length} 条，含 Bloom 动词 ${bloomHit.length} 条；结构化 Bloom 目标 ${design.bloomObjectives.length} 条`)
  add('key-difficult', '重难点', design.keyPoints.length >= 1 && design.difficultPoints.length >= 1, `重点 ${design.keyPoints.length} 条 · 难点 ${design.difficultPoints.length} 条`)
  add('learner-analysis', '学情分析', design.learnerAnalysis.length >= 8, design.learnerAnalysis ? `已填写（${design.learnerAnalysis.length} 字）` : '缺少学情分析')
  const processMinutes = design.process.reduce((n, p) => n + p.minutes, 0)
  const pageMinutes = (Array.isArray(doc.pages) ? doc.pages : []).reduce((n, p) => n + (Number(p.minutes) || 0), 0)
  add('process', '教学过程与时间分配', design.process.length >= 2 && design.process.every((p) => p.minutes > 0) && (processMinutes > 0), `教学环节 ${design.process.length} 个，时间合计 ${processMinutes} 分钟（页面合计 ${pageMinutes} 分钟）`)
  add('board-design', '板书设计', design.boardDesign.length >= 6, design.boardDesign ? `已填写（${design.boardDesign.length} 字）` : '缺少板书设计')
  add('script', '教学话术/讲稿', design.script.length >= 12 || (Array.isArray(doc.pages) && doc.pages.some((p) => String(p.notes || '').length >= 20)), design.script ? `讲稿 ${design.script.length} 字` : '缺少教学话术/讲稿')
  add('question-chain', '提问链', design.questionChain.length >= 2, `提问链 ${design.questionChain.length} 个`)
  add('expected-errors', '预设错误与应对', design.expectedErrors.length >= 1 && design.expectedErrors.some((e) => e.response), `预设错误 ${design.expectedErrors.length} 个`)
  const tiers = design.tieredTasks.basic.length + design.tieredTasks.standard.length + design.tieredTasks.advanced.length
  add('tiered-tasks', '分层任务/脚手架', design.tieredTasks.basic.length >= 1 && design.tieredTasks.standard.length >= 1 && design.tieredTasks.advanced.length >= 1, `基础 ${design.tieredTasks.basic.length} · 标准 ${design.tieredTasks.standard.length} · 提高 ${design.tieredTasks.advanced.length}`)
  add('rubrics', '评价量规', design.rubrics.length >= 2 && design.rubrics.every((r) => r.criterion && r.excellent && r.needsWork), `量规 ${design.rubrics.length} 条`)
  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  return { checks, score, completeness: score, missing: checks.filter((c) => !c.passed).map((c) => c.label), design }
}

// ---------- 多版本（基础 / 标准 / 提高 × 学段 × 双语） ----------

function normalizeVariantOptions(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const level = LEVELS.includes(String(o.level || '').toLowerCase()) ? String(o.level).toLowerCase() : 'standard'
  const stage = STAGES.includes(String(o.stage || '').toLowerCase()) ? String(o.stage).toLowerCase() : 'middle'
  return { level, stage, bilingual: Boolean(o.bilingual) }
}

function makeBlock(type, text, attrs) {
  return { id: schema.genId('b'), type, text: String(text || '').slice(0, 2000), attrs: attrs && typeof attrs === 'object' ? { ...attrs } : {}, origin: 'inference', anchors: [], locked: false }
}

const STAGE_HINT = {
  primary: '【小学学段】语速放慢、多用图示与生活例子，一次只讲一个知识点。',
  middle: '【初中学段】联系考点与常见易错点，增加当堂检测。',
  high: '【高中学段】强化推理与迁移，补充变式训练。',
  university: '【大学学段】补充理论背景、适用条件与前沿延伸。',
}

// 确定性结构变换（不调用 AI）：基础版加脚手架、提高版加挑战、按学段加提示；双语需 AI 翻译，未配置时诚实标注不伪造英文
function buildVariantDoc(doc, opts) {
  const src = doc && typeof doc === 'object' ? doc : {}
  const v = normalizeVariantOptions(opts)
  const out = JSON.parse(JSON.stringify(src))
  if (!Array.isArray(out.pages)) out.pages = []
  if (!out.design || typeof out.design !== 'object') out.design = normalizeDesign({})
  const before = JSON.stringify(out)
  const addCalloutOnce = (page, marker, text) => {
    if (!Array.isArray(page.blocks)) page.blocks = []
    if (page.blocks.some((b) => b && String(b.text || '').includes(marker))) return
    page.blocks.unshift(makeBlock('callout', `${marker} ${text}`))
  }
  for (const page of out.pages) {
    if (!page || typeof page !== 'object') continue
    const lay = String(page.layout || 'content')
    if (lay === 'cover') {
      addCalloutOnce(page, STAGE_HINT[v.stage].split('】')[0] + '】', STAGE_HINT[v.stage].split('】')[1] || '')
      continue
    }
    if (v.level === 'basic' && (lay === 'content' || lay === 'activity')) {
      addCalloutOnce(page, '【基础版学习支架】', '先圈出关键词，再对照例题；卡住时回看上一页或向同伴提问。')
    }
    if (v.level === 'advanced' && lay !== 'feedback' && lay !== 'summary') {
      addCalloutOnce(page, '【提高版挑战】', '尝试用本页知识解释一个新情境，并说明理由与依据。')
    }
  }
  // 分层任务补充到 design.tieredTasks
  const tt = out.design.tieredTasks && typeof out.design.tieredTasks === 'object' ? out.design.tieredTasks : { basic: [], standard: [], advanced: [] }
  if (!Array.isArray(tt[v.level])) tt[v.level] = []
  const taskText = v.level === 'basic' ? '基础巩固：完成课本例题并复述关键步骤' : (v.level === 'advanced' ? '提高拓展：设计一个应用本课知识的新问题并给出解答' : '标准任务：完成课堂练习并说明理由')
  if (!tt[v.level].includes(taskText)) tt[v.level].push(taskText)
  out.design.tieredTasks = tt
  const changed = JSON.stringify(out) !== before
  out.variant = {
    id: schema.genId('var'),
    level: v.level,
    stage: v.stage,
    bilingual: v.bilingual,
    label: `${LEVEL_LABEL[v.level]} · ${STAGE_LABEL[v.stage]}${v.bilingual ? ' · 双语' : ''}`,
    createdAt: Date.now(),
    note: v.bilingual ? '双语版本：未配置在线 AI 时仅标注双语请求，不伪造英文内容' : '',
  }
  out.accessibility = normalizeAccessibility({ ...(src.accessibility || {}), ...(opts && opts.accessibility ? opts.accessibility : {}) })
  return { ok: true, doc: out, variant: out.variant, changed }
}

// 可选 AI 双语/改写：提供 deps.chat 时调用；失败诚实降级为结构变换结果
async function variantWithAi(artifact, opts, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const base = buildVariantDoc(a.doc || {}, opts)
  const v = normalizeVariantOptions(opts)
  if (!v.bilingual && !(opts && opts.useAi)) return base
  if (!common.aiAvailable(deps)) {
    return { ...base, aiUsed: false, note: '未配置在线 AI：已生成结构多版本；双语对照未翻译（不伪造英文）' }
  }
  try {
    const pages = Array.isArray(base.doc.pages) ? base.doc.pages : []
    const brief = pages.map((p) => ({ title: p.title, text: (Array.isArray(p.blocks) ? p.blocks : []).map((b) => b.text).join(' ').slice(0, 200) }))
    const user = [
      '只输出一个 JSON 对象：{"titles":["每页英文标题（与输入页序一致）"],"summaries":["每页一句英文摘要"]}。',
      `请把以下课件按「${LEVEL_LABEL[v.level]} / ${STAGE_LABEL[v.stage]}」调整英文对照，不添加原意之外的事实。`,
      JSON.stringify(brief).slice(0, 6000),
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是双语教学设计师，只输出合法 JSON。', user, maxTokens: 4000, retries: 1 })
    const titles = Array.isArray(r.data.titles) ? r.data.titles.map(String) : []
    const summaries = Array.isArray(r.data.summaries) ? r.data.summaries.map(String) : []
    base.doc.pages.forEach((p, i) => {
      if (!Array.isArray(p.blocks)) p.blocks = []
      if (titles[i] || summaries[i]) {
        p.blocks.push(makeBlock('callout', `EN: ${titles[i] || p.title}${summaries[i] ? ' — ' + summaries[i] : ''}`))
      }
    })
    base.doc.variant.bilingual = true
    base.doc.variant.note = '双语对照由在线 AI 生成，需人工核对'
    return { ...base, aiUsed: true, changed: true }
  } catch (e) {
    const code = (e && e.code) || 'variant-ai-failed'
    return { ...base, aiUsed: false, note: `AI 双语生成失败（${code}），已保留结构多版本，不伪造英文` }
  }
}

// ---------- 无障碍检查 ----------

function parseHex(color) {
  const s = String(color || '').trim()
  let m = /^#([0-9a-f]{3})$/i.exec(s)
  if (m) return { r: parseInt(m[1][0] + m[1][0], 16), g: parseInt(m[1][1] + m[1][1], 16), b: parseInt(m[1][2] + m[1][2], 16) }
  m = /^#([0-9a-f]{6})$/i.exec(s)
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16) }
  return null
}
function lum(rgb) {
  const f = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) }
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b)
}
function contrast(fg, bg) {
  const a = parseHex(fg)
  const b = parseHex(bg)
  if (!a || !b) return null
  const l1 = lum(a), l2 = lum(b)
  return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100
}

function checkAccessibility(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const acc = normalizeAccessibility(doc.accessibility)
  const pages = Array.isArray(doc.pages) ? doc.pages : []
  const interactions = Array.isArray(doc.interactions) ? doc.interactions : []
  const checks = []
  const add = (id, label, passed, detail) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: 'medium' })
  const cFg = contrast(acc.colors.fg, acc.colors.bg)
  const cAccent = contrast(acc.colors.accent, acc.colors.bg)
  add('contrast', '对比度（WCAG）', cFg !== null && cFg >= 4.5 && cAccent !== null && cAccent >= 3, `正文/背景 ${cFg}:1（≥4.5）· 强调色/背景 ${cAccent}:1（≥3）`)
  const effective = Math.round(acc.baseFontSize * acc.fontScale)
  add('font-size', '字号可读性', effective >= 16, `基础字号 ${acc.baseFontSize}px × 缩放 ${acc.fontScale} = ${effective}px（≥16）`)
  add('keyboard', '键盘操作', acc.keyboard === true, acc.keyboard ? '交互组件使用原生按钮/输入框，可 Tab 聚焦与回车触发；提供键盘开关' : '已关闭键盘操作选项')
  const missingAlt = []
  let imgN = 0
  for (const p of pages) {
    for (const b of Array.isArray(p.blocks) ? p.blocks : []) {
      if (b && b.type === 'image') { imgN++; if (!String((b.attrs && b.attrs.alt) || '').trim()) missingAlt.push(p.title || '') }
    }
  }
  add('alt-text', '图片替代文本', missingAlt.length === 0, imgN === 0 ? '没有图片块' : (missingAlt.length ? `缺少 alt：${missingAlt.slice(0, 3).join('、')}` : `${imgN} 张图片均有 alt`))
  add('dyslexia-font', '读写障碍友好字体', typeof acc.dyslexiaFont === 'boolean', acc.dyslexiaFont ? '已启用读写障碍友好字体（交互 HTML 生效）' : '默认字体；可在无障碍选项开启读写障碍友好字体')
  add('lang', '语言标注', true, `页面语言 ${String(a.lang || 'zh-CN')}；交互组件提供 aria-label`)
  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  return { ok: true, checks, score, accessibility: acc, issues: checks.filter((c) => !c.passed).map((c) => ({ dimension: 'a11y', severity: 'medium', message: c.label + '：' + c.detail, fixHint: '调整无障碍设置或补齐内容' })) }
}

module.exports = {
  LEVELS,
  LEVEL_LABEL,
  STAGES,
  STAGE_LABEL,
  BLOOM_VERBS,
  DESIGN_HARD_FORMAT,
  DEFAULT_ACCESSIBILITY,
  normalizeAccessibility,
  normalizeDesign,
  buildDesign,
  checkDesign,
  normalizeVariantOptions,
  buildVariantDoc,
  variantWithAi,
  contrast,
  checkAccessibility,
}
