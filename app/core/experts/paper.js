'use strict'

// 论文写作 P0（计划 2.7）：8 体裁/格式检查 + 初稿模式强制确认 + AI 使用声明模板 + 引用核验 + 盲审匿名化（不提供去标识）
const fs = require('node:fs')
const path = require('node:path')
const common = require('./common')
const research = require('./research')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')
const p1 = require('./paper-p1')
const pq = require('./prompt-quality')

const PROMPT_VER = 3
const MODULE = 'paper'
const DRAFT_CONFIRM_TOKEN = 'AI-DRAFT-CONFIRMED'
const CITATION_STYLES = ['GB/T 7714-2015', 'APA', 'MLA', 'IEEE']
const DRAFT_BANNER = '【AI 生成初稿，需人工核对与修改】本稿由 AI 生成初稿，须逐段人工核对、修改并遵守学校《人工智能工具使用声明》要求。'

const DRAFT_CONFIRM_TEXT = [
  '即将使用「初稿模式」：',
  '1. 生成内容为「AI 生成初稿」，必须经你人工核对、修改后才能作为课程/学位论文提交；',
  '2. 产物将显著标注「AI 生成初稿，需人工核对与修改」，并附可编辑《AI 使用声明》模板（工具名称/版本、目的、范围边界、提示词摘要、责任声明）；',
  '3. 按厦门大学《使用人工智能工具声明》与中山大学「AI 使用声明单独成页」要求，本应用不提供任何去除 AI 标识/去标识的功能；',
  '4. 引用文献必须真实可核验，不得编造。',
  '确认后才会生成初稿。',
].join('\n')

const HARD_FORMAT = `JSON 结构：{"sections":[{"key":"模板 blueprint 的 key","title":"章节标题","blocks":[{"type":"paragraph|bullets|numbered|table|quote|callout|formula","text":"内容","origin":"source|inference|unstated","quote":"逐字原文（无则空串）","attrs":{}}]}],"argumentMap":[{"id":"arg1","claim":"论点","grounds":"依据","warrant":"推理","backing":"支撑","qualifier":"限定（如：在……条件下）","rebuttal":"反方/反驳","evidence":"证据","evidenceRefs":["ref1"]}],"evidenceTable":[{"claim":"主张","evidence":"证据","source":"来源","strength":"强|中|弱"}],"references":[{"id":"ref1","type":"article|book|inproceedings|thesis|report|webpage|misc","title":"题名","authors":["作者"],"year":"2024","journal":"期刊","publisher":"出版社","doi":"10.xxxx/xxxx","url":"https://…","key":"citationkey","note":""}]}。
硬规则：sections 与模板 blueprint 的 key 一一对应；argumentMap 每条须含依据(grounds)、推理(warrant)、反驳(rebuttal) 并关联真实文献编号(evidenceRefs)；引用文献必须真实可核验，不编造；无法确认的文献不列或标「待核实」。`

function appVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

function buildAiStatement(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const ver = String(p.toolVersion || appVersion() || '')
  const st = {
    schemaVersion: 1,
    universityTemplate: String(p.universityTemplate || '厦门大学《使用人工智能工具声明》/ 中山大学「AI 使用声明单独成页」兼容'),
    toolName: String(p.toolName || 'StudyBuddy 学伴答疑'),
    toolVersion: ver,
    purpose: String(p.purpose || '辅助论文结构梳理、资料整理、语言润色与格式检查'),
    scope: String(p.scope || '用于选题调研、提纲与结构建议、文献线索整理、语言表达检查；不替代作者的研究设计、数据分析与核心论证'),
    boundary: String(p.boundary || '不伪造数据与文献；不代替作者署名；不提供去标识/规避 AI 检测功能；所有 AI 生成内容须人工核对与修改'),
    promptSummary: String(p.promptSummary || '围绕论文题目、体裁模板与素材，要求按章节结构输出并标注原文/推断/未提及，禁止编造参考文献'),
    responsibility: String(p.responsibility || '作者对论文的全部内容、引用真实性、学术规范与最终定稿承担全部责任'),
    confirmed: p.confirmed === false ? false : true,
    separatePage: true,
    generatedAt: new Date().toISOString(),
    editable: true,
  }
  const text = [
    '《人工智能工具使用声明》',
    '（本声明单独成页，可按学校要求编辑）',
    '',
    `工具名称：${st.toolName}`,
    `工具版本：${st.toolVersion}`,
    `使用目的：${st.purpose}`,
    `使用范围与边界：${st.scope}；${st.boundary}`,
    `提示词摘要：${st.promptSummary}`,
    `责任声明：${st.responsibility}`,
    `声明日期：${st.generatedAt.slice(0, 10)}`,
  ].join('\n')
  return { ok: true, statement: st, text }
}

function prepareDraft(input, deps) {
  const x = input && typeof input === 'object' ? input : {}
  const mode = x.mode === 'draft' ? 'draft' : 'coach'
  if (mode !== 'draft') return { ok: true, mode: 'coach', confirmed: false }
  if (x.confirmDraft !== true || x.confirmToken !== DRAFT_CONFIRM_TOKEN) {
    return {
      ok: false,
      error: 'draft-confirm-required',
      message: '初稿模式需要先阅读并确认 AI 使用声明与人工核对要求',
      confirmText: DRAFT_CONFIRM_TEXT,
      requiredToken: DRAFT_CONFIRM_TOKEN,
    }
  }
  const st = buildAiStatement({ purpose: x.purpose || (x.values && x.values.topic) || '', promptSummary: x.promptSummary, confirmed: true }, deps).statement
  return { ok: true, mode: 'draft', confirmed: true, aiStatement: st }
}

function normalizeSections(list, materials, template) {
  const incoming = Array.isArray(list) ? list : []
  const byKey = new Map()
  const byTitle = new Map()
  for (const s of incoming) {
    if (!s || typeof s !== 'object') continue
    if (s.key) byKey.set(String(s.key), s)
    if (s.title) byTitle.set(String(s.title), s)
  }
  const blueprint = template && Array.isArray(template.blueprint) ? template.blueprint : []
  const out = []
  const used = new Set()
  const normBlock = (raw) => {
    const x = raw && typeof raw === 'object' ? raw : { text: String(raw || '') }
    const ra = common.resolveBlockAnchors(x, materials, 'inference')
    return {
      type: schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph',
      text: String(x.text === undefined || x.text === null ? '' : x.text).slice(0, 6000),
      attrs: x.attrs && typeof x.attrs === 'object' ? { ...x.attrs } : {},
      origin: ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin),
      anchors: ra.anchors,
      locked: Boolean(x.locked),
    }
  }
  const mk = (sec, key, title) => ({
    key: String((sec && sec.key) || key || ''),
    title: String((sec && sec.title) || title || '章节'),
    blocks: ((sec && Array.isArray(sec.blocks)) ? sec.blocks : (sec && sec.text ? [{ type: 'paragraph', text: sec.text, origin: sec.origin, quote: sec.quote }] : [])).map(normBlock),
  })
  if (blueprint.length) {
    for (const bp of blueprint) {
      const sec = byKey.get(bp.key) || byTitle.get(bp.title) || null
      if (sec) used.add(sec)
      out.push(mk(sec, bp.key, bp.title))
    }
  }
  for (const s of incoming) {
    if (!s || typeof s !== 'object' || used.has(s)) continue
    if (blueprint.some((bp) => bp.key === s.key || bp.title === s.title)) continue
    out.push(mk(s, s.key || '', s.title || '补充'))
  }
  return out
}

function buildDoc(data, materials, template, opts) {
  const d = data && typeof data === 'object' ? data : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const mode = o.mode === 'draft' ? 'draft' : 'coach'
  const sections = normalizeSections(d.sections, materials, template)
  const references = (Array.isArray(d.references) ? d.references : []).map((r, i) => research.normalizeReference(r, i))
  const argumentMap = p1.normalizeArgumentMap(d.argumentMap)
  const evidenceTable = (Array.isArray(d.evidenceTable) ? d.evidenceTable : []).map((r) => {
    const x = r && typeof r === 'object' ? r : {}
    return { claim: String(x.claim || '').slice(0, 400), evidence: String(x.evidence || '').slice(0, 600), source: String(x.source || '').slice(0, 300), strength: String(x.strength || '').slice(0, 20) }
  }).filter((x) => x.claim)
  const aiStatement = o.aiStatement || (d.aiStatement && typeof d.aiStatement === 'object' ? d.aiStatement : buildAiStatement({ purpose: (o.values && o.values.topic) || '', confirmed: true }).statement)
  if (mode === 'draft') {
    if (!sections.length) sections.push({ key: 'draft', title: '初稿', blocks: [] })
    const first = sections[0]
    const hasBanner = first.blocks.some((b) => String(b.text || '').includes('AI 生成初稿，需人工核对与修改'))
    if (!hasBanner) first.blocks.unshift({ type: 'callout', text: DRAFT_BANNER, attrs: {}, origin: 'inference', anchors: [], locked: false })
  }
  return {
    mode,
    genre: String((template && template.id) || o.genre || ''),
    format: {
      citationStyle: CITATION_STYLES.includes(o.citationStyle) ? o.citationStyle : 'GB/T 7714-2015',
      pageMargin: '2.54cm',
      bodyFont: '宋体 小四',
      lineSpacing: 1.5,
      hasToc: true,
      hasPageNumbers: true,
    },
    sections,
    argumentMap,
    evidenceTable,
    references,
    aiStatement,
    blind: {},
  }
}

async function generate({ values, template, materials, profileSummary, model }, deps) {
  const v = values && typeof values === 'object' ? values : {}
  const mode = v._mode === 'draft' ? 'draft' : 'coach'
  const draftRule = mode === 'draft'
    ? '当前为「初稿模式」（用户已显式确认）：可生成可编辑初稿正文，但必须在开头显著标注「AI 生成初稿，需人工核对与修改」，附 AI 使用声明，引用真实可核验，不得提供去标识。'
    : '当前为「教练/反馈模式」（默认）：给结构方案、论证路径、证据与修改反馈，不代写整篇正文；如用户需要初稿，应提示其显式选择初稿模式并确认声明。'
  const user = common.buildBasePrompt({
    role: '你是论文写作导师：支持教练/反馈模式与初稿模式，坚守学术诚信，不编造文献与数据。',
    hardFormat: HARD_FORMAT,
    task: `按体裁模板生成论文写作产物。${draftRule}`,
    template,
    profileSummary,
    values: Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('_'))),
    materials,
    extraRules: [
      '双角色侧重：学生版侧重结构、论证、引用与格式自查；教师版侧重指导要点、rubric 评阅与格式模板。必须给出 argumentMap 与 evidenceTable；参考文献只列真实可核验条目，无法确认的标「待核实」。',
      pq.PAPER_RULES,
    ].join('\n'),
    selfCheck: pq.PAPER_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的论文写作导师，只输出合法 JSON。', user, maxTokens: 16384, retries: 1 })
  const doc = buildDoc(r.data, materials, template, { mode, aiStatement: v._aiStatement || null, citationStyle: v.citationStyle, values: v })
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if (!doc.sections.length || !valid.ok) throw Object.assign(new Error('模型返回的论文产物为空或缺少正文，请重试'), { code: 'empty-paper' })
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model }
}

function allBlocks(doc) {
  return schema.collectBlocks(doc || {}).map((e) => e.block)
}

function checkPaperFormat(artifact, opts, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const sections = Array.isArray(doc.sections) ? doc.sections : []
  const refs = Array.isArray(doc.references) ? doc.references : []
  const format = doc.format && typeof doc.format === 'object' ? doc.format : {}
  const checks = []
  const add = (id, label, passed, detail, severity) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: severity || 'medium' })
  const sectionText = (sec) => (Array.isArray(sec.blocks) ? sec.blocks : []).map((b) => String((b && b.text) || '')).join('\n')

  // 1) 体裁结构完整度
  let blueprint = []
  if (a.templateId) {
    try {
      const tpl = common.templateStore.getTemplate(a.templateId, common.coreDeps(deps || {}))
      if (tpl && tpl.ok && tpl.template && Array.isArray(tpl.template.blueprint)) blueprint = tpl.template.blueprint
    } catch {}
  }
  const missing = []
  if (blueprint.length) {
    for (const bp of blueprint) {
      const sec = sections.find((s) => s && (s.key === bp.key || s.title === bp.title || String(s.title || '').includes(bp.title)))
      if (!sec || sectionText(sec).trim().length < 10) missing.push(bp.title || bp.key)
    }
  } else if (!sections.length) missing.push('全部章节')
  const genreOk = missing.length === 0 && sections.length > 0
  add('genre-structure', '体裁结构完整度', genreOk, blueprint.length ? `模板 ${a.templateId} 共 ${blueprint.length} 个章节${missing.length ? '；缺少/为空：' + missing.slice(0, 4).join('、') : '，全部有实质内容'}` : `共 ${sections.length} 个章节`, 'high')

  // 2) 引用格式
  const style = String(format.citationStyle || '')
  const styleOk = CITATION_STYLES.includes(style)
  const incomplete = []
  for (const r of refs) {
    if (!r || !r.title || !Array.isArray(r.authors) || !r.authors.length || !r.year || !(r.journal || r.publisher || r.doi || r.url)) {
      incomplete.push(String((r && (r.title || r.id)) || '未命名条目').slice(0, 24))
    }
  }
  const citationFmtOk = styleOk && refs.length > 0 && incomplete.length === 0
  add('citation-format', '参考文献格式（' + (style || '未设置') + '）', citationFmtOk,
    !styleOk ? `引用风格不受支持：${style || '空'}（支持 ${CITATION_STYLES.join(' / ')}）` : (refs.length === 0 ? '没有参考文献' : (incomplete.length ? `有 ${incomplete.length} 条缺少题名/作者/年份/出处：${incomplete.slice(0, 3).join('、')}` : `${refs.length} 条均有题名/作者/年份/出处`)), 'high')

  // 3) 版式设置
  const ls = Number(format.lineSpacing)
  const layoutOk = Boolean(format.bodyFont && format.pageMargin) && Number.isFinite(ls) && ls >= 1.2 && ls <= 2.5 && typeof format.hasToc === 'boolean' && typeof format.hasPageNumbers === 'boolean'
  add('page-format', '版式设置（页边距/字体/行距/目录/页码）', layoutOk,
    layoutOk ? `页边距 ${format.pageMargin}；字体 ${format.bodyFont}；行距 ${ls}；目录 ${format.hasToc ? '有' : '无'}；页码 ${format.hasPageNumbers ? '有' : '无'}` : '版式字段缺失或行距不在 1.2~2.5 合理范围', 'medium')

  // 4) 引用核验
  const unverified = refs.filter((r) => {
    if (!r || (!r.doi && !r.url)) return true
    const st = r.verification && r.verification.status
    return st === 'unverifiable' || st === 'mismatch' || st === 'not-found' || st === 'broken'
  })
  add('citation-verified', '引用核验（不编造文献）', refs.length > 0 ? unverified.length === 0 : false,
    refs.length === 0 ? '没有参考文献' : `共 ${refs.length} 条；缺少 DOI/URL 或核验未通过 ${unverified.length} 条${unverified.length ? '：' + unverified.slice(0, 3).map((r) => String(r.title || r.id).slice(0, 20)).join('、') : ''}`, 'high')

  // 5) 摘要与关键词
  const blocks = allBlocks(doc)
  const allText = sections.map((s) => `${s.title || ''}\n${sectionText(s)}`).join('\n')
  const hasAbstract = sections.some((s) => /摘要/.test(String(s.title || '')) && sectionText(s).trim().length >= 20) || /摘要[:：]/.test(allText)
  const kwMatch = /关键词[:：]\s*([^\n]+)/.exec(allText)
  const kwList = kwMatch ? kwMatch[1].split(/[；;，,、\s]+/).map((x) => x.trim()).filter(Boolean) : []
  const kwOk = kwList.length >= 3 && kwList.length <= 5
  add('abstract-keywords', '摘要与关键词', hasAbstract && kwOk,
    `${hasAbstract ? '有摘要' : '缺少摘要'}；关键词 ${kwList.length} 个${kwOk ? '' : '（需 3~5 个）'}`, 'medium')

  // 6) AI 使用声明（初稿模式强制）
  const st = doc.aiStatement && typeof doc.aiStatement === 'object' ? doc.aiStatement : {}
  const hasStatement = Object.keys(st).length > 0 && Boolean(st.toolName && st.purpose && st.scope && st.responsibility)
  const bannerPresent = blocks.some((b) => String(b && b.text || '').includes('AI 生成初稿，需人工核对与修改'))
  const aiOk = doc.mode === 'draft' ? (hasStatement && st.confirmed !== false && bannerPresent) : hasStatement
  add('ai-statement', 'AI 使用声明与初稿标注', aiOk,
    doc.mode === 'draft'
      ? `${hasStatement ? '声明字段齐全' : '声明字段缺失'}；${bannerPresent ? '初稿显著标注已存在' : '缺少「AI 生成初稿，需人工核对与修改」标注'}`
      : `${hasStatement ? '已附 AI 使用声明模板' : '未附 AI 使用声明模板（教练模式可选）'}`, doc.mode === 'draft' ? 'high' : 'low')

  // 7) 盲审匿名化（如启用）
  const blind = doc.blind && typeof doc.blind === 'object' ? doc.blind : {}
  let blindOk = true
  let blindDetail = '未启用盲审匿名化'
  if (blind.applied) {
    const leaked = []
    if (a.author) leaked.push('artifact.author')
    if (doc.author) leaked.push('doc.author')
    if (doc.meta && doc.meta.author) leaked.push('doc.meta.author')
    for (const b of blocks) if (b && b.attrs && b.attrs.author) leaked.push('block.attrs.author')
    const keptStatement = Object.keys(st).length > 0
    blindOk = leaked.length === 0 && keptStatement
    blindDetail = leaked.length ? '仍残留作者信息：' + leaked.slice(0, 3).join('、') : (keptStatement ? '已去除作者信息且保留 AI 使用声明' : '匿名化后 AI 使用声明丢失')
  }
  add('blind-anonymize', '盲审匿名化（保留 AI 声明）', blindOk, blindDetail, 'high')

  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  const issues = checks.filter((c) => !c.passed).map((c) => ({ dimension: c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: c.id === 'genre-structure' ? '按体裁模板补全缺失章节' : c.id === 'citation-format' ? '补全参考文献著录字段或切换引用风格' : c.id === 'citation-verified' ? '补充真实 DOI/URL 并联网核验；无法核验的标「待核实」' : c.id === 'abstract-keywords' ? '补摘要与 3~5 个关键词' : c.id === 'ai-statement' ? '初稿模式需附 AI 使用声明并保留显著标注' : c.id === 'blind-anonymize' ? '检查并移除残留作者信息（保留声明）' : '按学校模板检查版式设置' }))
  return { ok: true, module: MODULE, checks, score, mode: doc.mode || 'coach', genre: doc.genre || a.templateId || '', issues }
}

function analyze(artifact, deps) {
  const r = checkPaperFormat(artifact, {}, deps)
  const doc = (artifact && artifact.doc) || {}
  const refs = Array.isArray(doc.references) ? doc.references : []
  r.references = {
    total: refs.length,
    withDoi: refs.filter((x) => x && x.doi).length,
    withUrl: refs.filter((x) => x && x.url).length,
    verified: refs.filter((x) => x && x.verification && x.verification.status === 'verified').length,
  }
  const stale = common.staleSources(artifact, deps)
  if (stale.stale) r.issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，论文产物可能过期', fixHint: '重新生成或对照更新' })
  try {
    const extra = p1.checkP1(doc, {}, deps)
    r.p1Checks = extra.checks
    r.argument = extra.argument
    r.fallacies = extra.fallacies
    r.writing = extra.writing
    r.rubric = extra.rubric
    r.aiStyle = extra.aiStyle
    r.issues = r.issues.concat(extra.issues)
  } catch {}
  return { ...r, stale }
}

async function blindAnonymize(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.projectId || !p.artifactId) return { ok: false, error: 'missing-target', message: '缺少产物编号' }
  const got = common.store.getArtifact(String(p.projectId), String(p.artifactId), p.version, common.coreDeps(deps))
  if (!got.ok) return got
  const art = JSON.parse(JSON.stringify(got.artifact))
  const doc = art.doc || (art.doc = {})
  const removed = []
  const names = new Set()
  const takeName = (v, label) => {
    const s = String(v || '').trim()
    if (s) { names.add(s); removed.push(label) }
  }
  takeName(art.author, 'artifact.author')
  takeName(doc.author, 'doc.author')
  takeName(doc.authorName, 'doc.authorName')
  takeName(doc.affiliation, 'doc.affiliation')
  if (doc.meta && typeof doc.meta === 'object') {
    takeName(doc.meta.author, 'doc.meta.author')
    takeName(doc.meta.affiliation, 'doc.meta.affiliation')
    delete doc.meta.author
    delete doc.meta.affiliation
  }
  if (doc.cover && typeof doc.cover === 'object') {
    takeName(doc.cover.author, 'doc.cover.author')
    delete doc.cover.author
  }
  delete art.author
  delete doc.author
  delete doc.authorName
  delete doc.affiliation
  // 移除可能暴露身份的章节（致谢/作者简介），保留摘要/正文/AI 使用声明
  if (Array.isArray(doc.sections)) {
    const before = doc.sections.length
    doc.sections = doc.sections.filter((s) => {
      const t = String((s && s.title) || '')
      if (/致谢|作者简介|作者信息|个人简历/.test(t)) { removed.push(`section:${t}`); return false }
      return true
    })
    if (doc.sections.length !== before) removed.push('sections-pruned')
  }
  // 清除块级作者字段，并把正文中出现的作者姓名替换为「作者」
  for (const b of allBlocks(doc)) {
    if (b && b.attrs && typeof b.attrs === 'object' && b.attrs.author !== undefined) {
      delete b.attrs.author
      removed.push('block.attrs.author')
    }
    if (b && typeof b.text === 'string') {
      let text = b.text
      for (const n of names) if (n.length >= 2 && text.includes(n)) text = text.split(n).join('作者')
      b.text = text
    }
  }
  doc.blind = { applied: true, at: Date.now(), removed: Array.from(new Set(removed)) }
  // 保留 AI 使用声明与 AI 标识（不提供去标识）
  const statementKept = Boolean(doc.aiStatement && typeof doc.aiStatement === 'object' && Object.keys(doc.aiStatement).length)
  const aiLabelKept = Boolean(art.meta && art.meta.aiLabel && art.meta.aiGenerated !== false)
  const saved = common.store.saveVersion(p.projectId, art, { reason: 'repair', editor: 'user', parentVersion: got.meta.latestVersion, note: '盲审匿名化（保留 AI 使用声明与 AI 标识）' }, common.coreDeps(deps))
  if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed' }
  return { ok: true, artifactId: saved.artifactId, removed: doc.blind.removed, retained: { aiStatement: statementKept, aiLabel: aiLabelKept }, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  DRAFT_CONFIRM_TOKEN,
  DRAFT_CONFIRM_TEXT,
  DRAFT_BANNER,
  CITATION_STYLES,
  HARD_FORMAT,
  appVersion,
  buildAiStatement,
  prepareDraft,
  buildDoc,
  generate,
  checkPaperFormat,
  analyze,
  blindAnonymize,
  p1,
}
