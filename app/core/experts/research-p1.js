'use strict'

// 学术研究 P1（计划 2.6）：研究设计（PICO/FINER/问题假设/范围/方法论/数据计划/伦理声明）
// + 文献工作台（OpenAlex/Crossref/Semantic Scholar/DOAJ/arXiv/PubMed 公开 API，不爬 Google Scholar；
//   PRISMA 筛选、证据矩阵、主题综合、研究空白、引用网络/时间线、文献笔记、撤稿检查、来源质量、冲突证据并列、引用风格）
const crypto = require('node:crypto')
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')

const DESIGN_TEMPLATES = [
  { id: 'course-survey', name: '课程调研', approach: 'quantitative', method: '问卷调查 + 描述统计', sample: '选修本课程的本科生', dataSources: ['匿名问卷', '课程平台学习日志'], ethics: '知情同意、匿名化、可退出' },
  { id: 'experiment', name: '实验研究', approach: 'quantitative', method: '准实验（前测-后测对照组）', sample: '两个平行班学生', dataSources: ['前后测成绩', '课堂观察记录'], ethics: '知情同意、对照班补偿、数据脱敏' },
  { id: 'case-study', name: '案例研究', approach: 'qualitative', method: '半结构化访谈 + 文本分析', sample: '3~5 名典型教师/学生', dataSources: ['访谈录音转写', '教案与作业文本'], ethics: '匿名化、访谈材料仅用于本研究' },
  { id: 'literature-review', name: '文献综述', approach: 'mixed', method: '系统文献检索 + 主题综合', sample: '近 5 年公开文献', dataSources: ['OpenAlex/Crossref/DOAJ 等公开文献元数据'], ethics: '如实引用、不编造文献' },
  { id: 'action-research', name: '行动研究', approach: 'mixed', method: '计划-行动-观察-反思循环', sample: '本班学生与任课教师', dataSources: ['课堂记录', '学生反馈', '测验数据'], ethics: '知情同意、保护学生隐私' },
]
const FRAMEWORKS = ['PICO', 'FINER']
const CITATION_STYLES = ['GB/T 7714-2015', 'APA', 'MLA', 'IEEE']
const SOURCES = ['openalex', 'crossref', 'semantic-scholar', 'doaj', 'arxiv', 'pubmed']
const SOURCE_LABEL = { openalex: 'OpenAlex', crossref: 'Crossref', 'semantic-scholar': 'Semantic Scholar', doaj: 'DOAJ', arxiv: 'arXiv', pubmed: 'PubMed' }
const LIT_CACHE = new Map()

function hashKey(s) {
  return crypto.createHash('sha1').update(String(s || ''), 'utf8').digest('hex').slice(0, 24)
}
function strList(v, max, len) {
  return (Array.isArray(v) ? v : []).map((x) => String(x === undefined || x === null ? '' : x).trim()).filter(Boolean).slice(0, max || 12).map((s) => s.slice(0, len || 300))
}
function clean(s, max) { return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 1000) }

// ---------- 研究设计 ----------

function buildResearchDesign(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const topic = clean(p.topic || p.title, 160)
  if (!topic) return { ok: false, error: 'topic-required', message: '请先填写研究选题' }
  const tpl = DESIGN_TEMPLATES.find((x) => x.id === String(p.template || '')) || DESIGN_TEMPLATES[0]
  const picoRaw = p.pico && typeof p.pico === 'object' ? p.pico : {}
  const pico = {
    population: clean(picoRaw.population || p.population, 200),
    intervention: clean(picoRaw.intervention || p.intervention, 200),
    comparison: clean(picoRaw.comparison || p.comparison, 200),
    outcome: clean(picoRaw.outcome || p.outcome, 200),
  }
  const finerRaw = p.finer && typeof p.finer === 'object' ? p.finer : {}
  const finer = {
    feasible: finerRaw.feasible !== false && Boolean(p.feasible !== false),
    interesting: finerRaw.interesting !== false && Boolean(p.interesting !== false),
    novel: finerRaw.novel !== false && Boolean(p.novel !== false),
    ethical: finerRaw.ethical !== false && Boolean(p.ethical !== false),
    relevant: finerRaw.relevant !== false && Boolean(p.relevant !== false),
  }
  const framework = FRAMEWORKS.includes(String(p.framework || '').toUpperCase()) ? String(p.framework).toUpperCase() : 'PICO'
  const questions = strList(p.questions, 6, 300)
  if (!questions.length) questions.push(`「${topic}」的核心现状与影响因素是什么？`, `如何改进「${topic}」相关的教学/研究实践？`)
  const hypotheses = (Array.isArray(p.hypotheses) ? p.hypotheses : []).map((h) => {
    const x = h && typeof h === 'object' ? h : { text: String(h || '') }
    return { type: x.type === 'null' ? 'null' : 'alternative', text: clean(x.text, 300) }
  }).filter((h) => h.text)
  if (!hypotheses.length) hypotheses.push({ type: 'alternative', text: `基于「${topic}」的干预/方法能带来可观察的正向变化（需用数据检验）` })
  const scope = {
    included: strList(p.included || p.scope && p.scope.included, 10, 160).length ? strList(p.included || (p.scope && p.scope.included), 10, 160) : [`与「${topic}」直接相关的研究对象与材料`],
    excluded: strList(p.excluded || (p.scope && p.scope.excluded), 10, 160).length ? strList(p.excluded || (p.scope && p.scope.excluded), 10, 160) : ['与主题无关或无法核验来源的材料'],
    timeRange: clean(p.timeRange || (p.scope && p.scope.timeRange) || '近 5 年', 60),
    geography: clean(p.geography || (p.scope && p.scope.geography) || '不限（以可获取数据为准）', 100),
  }
  const methodRaw = p.methodology && typeof p.methodology === 'object' ? p.methodology : {}
  const methodology = {
    approach: ['quantitative', 'qualitative', 'mixed'].includes(String(methodRaw.approach || p.approach || tpl.approach)) ? String(methodRaw.approach || p.approach || tpl.approach) : tpl.approach,
    design: clean(methodRaw.design || p.method || tpl.method, 240),
    sampling: clean(methodRaw.sampling || p.sampling || tpl.sample, 240),
    instruments: strList(methodRaw.instruments || p.instruments, 8, 160).length ? strList(methodRaw.instruments || p.instruments, 8, 160) : ['问卷/访谈提纲/测验卷（按研究设计确定）'],
    analysis: strList(methodRaw.analysis || p.analysis, 8, 160).length ? strList(methodRaw.analysis || p.analysis, 8, 160) : ['描述统计 + 主题编码（按数据类型确定）'],
  }
  const dataRaw = p.dataPlan && typeof p.dataPlan === 'object' ? p.dataPlan : {}
  const dataPlan = {
    sources: strList(dataRaw.sources || p.dataSources, 8, 160).length ? strList(dataRaw.sources || p.dataSources, 8, 160) : tpl.dataSources,
    collection: clean(dataRaw.collection || p.collection || '按研究设计采集，记录时间、对象与原始材料', 300),
    storage: clean(dataRaw.storage || p.storage || '本地加密存储，仅研究团队可访问，保留原始备份', 240),
    privacy: clean(dataRaw.privacy || p.privacy || '去标识化处理，不公开可识别个人身份的信息', 240),
    missingData: clean(dataRaw.missingData || p.missingData || '记录缺失原因，报告中说明处理方式（如剔除或插补）', 240),
  }
  const ethicsRaw = p.ethics && typeof p.ethics === 'object' ? p.ethics : {}
  const ethics = {
    consent: clean(ethicsRaw.consent || p.consent || '知情同意：参与者自愿参加并可随时退出', 240),
    anonymity: clean(ethicsRaw.anonymity || p.anonymity || '匿名化：不收集/不公开可识别身份信息', 240),
    review: clean(ethicsRaw.review || p.review || '如需机构伦理审查，按所在单位要求提交', 240),
    conflicts: clean(ethicsRaw.conflicts || p.conflicts || '声明无利益冲突', 200),
    aiUse: clean(ethicsRaw.aiUse || p.aiUse || '如使用 AI 工具，须在论文中如实声明使用范围，AI 不替代研究设计与数据真实性责任', 300),
  }
  const timeline = (Array.isArray(p.timeline) && p.timeline.length ? p.timeline : [
    { phase: '选题与文献检索', weeks: 2, deliverable: '研究问题 + 文献清单' },
    { phase: '研究设计与工具编制', weeks: 2, deliverable: '研究设计 + 问卷/访谈提纲' },
    { phase: '数据收集', weeks: 3, deliverable: '原始数据与记录' },
    { phase: '数据分析与写作', weeks: 3, deliverable: '结果、讨论与初稿' },
    { phase: '修改与定稿', weeks: 2, deliverable: '定稿 + AI 使用声明' },
  ]).map((t) => {
    const x = t && typeof t === 'object' ? t : {}
    return { phase: clean(x.phase, 80), weeks: Math.max(0, Math.min(52, Number(x.weeks) || 0)), deliverable: clean(x.deliverable, 160) }
  }).filter((t) => t.phase)
  const picoFilled = Object.values(pico).filter(Boolean).length
  const finerFilled = Object.values(finer).filter(Boolean).length
  const design = {
    schemaVersion: 1, topic, template: tpl.id, templateName: tpl.name, framework,
    pico, finer, questions, hypotheses, scope, methodology, dataPlan, ethics, timeline,
    completeness: {
      pico: Math.round((picoFilled / 4) * 100) / 100,
      finer: Math.round((finerFilled / 5) * 100) / 100,
      questions: questions.length > 0,
      hypotheses: hypotheses.length > 0,
      ethics: Boolean(ethics.consent && ethics.anonymity),
    },
    createdAt: Date.now(),
  }
  return { ok: true, design, aiLabel: schema.AI_LABEL }
}

async function expandDesignWithAi(design, deps) {
  const d = design && typeof design === 'object' ? design : {}
  if (!common.aiAvailable(deps)) return { ok: true, design: d, aiUsed: false, note: '未配置在线 AI：保留结构化研究设计模板（未由 AI 扩写）' }
  try {
    const user = [
      '只输出一个 JSON 对象：{"questions":["研究问题"],"hypotheses":[{"type":"null|alternative","text":"假设"}],"methodology":{"sampling":"抽样","instruments":["工具"],"analysis":["分析方法"]}}。',
      '请基于以下研究设计补全/优化研究问题、假设与方法建议；不编造数据与文献。',
      JSON.stringify({ topic: d.topic, pico: d.pico, framework: d.framework, methodology: d.methodology }).slice(0, 4000),
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是严谨的研究方法导师，只输出合法 JSON。', user, maxTokens: 4000, retries: 1 })
    const out = JSON.parse(JSON.stringify(d))
    const qs = strList(r.data.questions, 6, 300)
    if (qs.length) out.questions = qs
    if (Array.isArray(r.data.hypotheses)) {
      const hs = r.data.hypotheses.map((h) => ({ type: h && h.type === 'null' ? 'null' : 'alternative', text: clean(h && h.text, 300) })).filter((h) => h.text)
      if (hs.length) out.hypotheses = hs
    }
    if (r.data.methodology && typeof r.data.methodology === 'object') {
      const m = r.data.methodology
      out.methodology = {
        ...out.methodology,
        sampling: clean(m.sampling || out.methodology.sampling, 240),
        instruments: strList(m.instruments, 8, 160).length ? strList(m.instruments, 8, 160) : out.methodology.instruments,
        analysis: strList(m.analysis, 8, 160).length ? strList(m.analysis, 8, 160) : out.methodology.analysis,
      }
    }
    out.aiExpanded = true
    return { ok: true, design: out, aiUsed: true, note: '研究设计由在线 AI 扩写，需人工核对' }
  } catch (e) {
    return { ok: true, design: d, aiUsed: false, note: `AI 扩写失败（${(e && e.code) || 'error'}），保留结构化设计` }
  }
}

// ---------- 引用格式化（GB/T 7714-2015 / APA / MLA / IEEE） ----------

function splitName(a) {
  const s = String(a || '').trim()
  if (!s) return { family: '', given: '' }
  if (s.includes(',')) {
    const [fam, giv] = s.split(',').map((x) => x.trim())
    return { family: fam || '', given: giv || '' }
  }
  const parts = s.split(/\s+/)
  if (parts.length === 1) return { family: s, given: '' }
  return { family: parts[parts.length - 1], given: parts.slice(0, -1).join(' ') }
}
function initials(given) {
  return String(given || '').split(/[\s.]+/).filter(Boolean).map((x) => x[0].toUpperCase() + '.').join(' ')
}
function authorsGB(authors) {
  const list = (Array.isArray(authors) ? authors : []).map((a) => String(a || '').trim()).filter(Boolean)
  if (!list.length) return '佚名'
  if (list.length <= 3) return list.join(', ')
  return list.slice(0, 3).join(', ') + ', 等'
}
function authorsAPA(authors) {
  const list = (Array.isArray(authors) ? authors : []).map(splitName).filter((x) => x.family)
  if (!list.length) return 'Anon.'
  const fmt = (n) => `${n.family}${n.given ? ', ' + initials(n.given) : ''}`
  if (list.length === 1) return fmt(list[0])
  if (list.length <= 20) return list.slice(0, -1).map(fmt).join(', ') + ', & ' + fmt(list[list.length - 1])
  return list.slice(0, 19).map(fmt).join(', ') + ', ... ' + fmt(list[list.length - 1])
}
function authorsMLA(authors) {
  const list = (Array.isArray(authors) ? authors : []).map((a) => String(a || '').trim()).filter(Boolean)
  if (!list.length) return 'Anon.'
  const inv = (name) => {
    const n = splitName(name)
    return n.given ? `${n.family}, ${n.given}` : n.family
  }
  if (list.length === 1) return inv(list[0])
  if (list.length === 2) return `${inv(list[0])}, and ${list[1]}`
  return `${inv(list[0])}, et al.`
}
function authorsIEEE(authors) {
  const list = (Array.isArray(authors) ? authors : []).map(splitName).filter((x) => x.family)
  if (!list.length) return 'Anon.'
  return list.map((n) => `${n.given ? initials(n.given) + ' ' : ''}${n.family}`).join(', ')
}
function typeCodeGB(type) {
  const t = String(type || '').toLowerCase()
  if (t === 'book') return 'M'
  if (t === 'inproceedings' || t === 'conference') return 'C'
  if (t === 'thesis') return 'D'
  if (t === 'report') return 'R'
  if (t === 'webpage') return 'EB/OL'
  if (t === 'article' || t === 'journal') return 'J'
  return 'Z'
}
function formatCitation(ref, style, index) {
  const r = ref && typeof ref === 'object' ? ref : {}
  const st = CITATION_STYLES.includes(style) ? style : 'GB/T 7714-2015'
  const title = String(r.title || '（无题名）').replace(/\s+/g, ' ').trim()
  const authors = Array.isArray(r.authors) ? r.authors : (r.authors ? [r.authors] : [])
  const year = String(r.year || 'n.d.')
  const venue = String(r.journal || r.booktitle || r.publisher || '').trim()
  const doi = String(r.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
  const url = String(r.url || (doi ? 'https://doi.org/' + doi : '')).trim()
  const n = Number(index) > 0 ? Number(index) : 1
  if (st === 'APA') return `${authorsAPA(authors)} (${year}). ${title}.${venue ? ' ' + venue + '.' : ''}${url ? ' ' + url : ''}`
  if (st === 'MLA') return `${authorsMLA(authors)} "${title}."${venue ? ' ' + venue + ',' : ''} ${year}.${url ? ' ' + url : ''}`
  if (st === 'IEEE') return `[${n}] ${authorsIEEE(authors)}, "${title},"${venue ? ' ' + venue + ',' : ''} ${year}.${doi ? ' doi: ' + doi + '.' : (url ? ' [Online]. Available: ' + url : '')}`
  return `[${n}] ${authorsGB(authors)}. ${title}[${typeCodeGB(r.type)}].${venue ? ' ' + venue + ',' : ''} ${year}.${doi ? ' DOI:' + doi + '.' : (url ? ' ' + url + '.' : '')}`
}
function formatBibliography(refs, style) {
  const list = Array.isArray(refs) ? refs.filter((r) => r && r.title) : []
  const st = CITATION_STYLES.includes(style) ? style : 'GB/T 7714-2015'
  const sorted = list.slice()
  if (st === 'APA' || st === 'MLA') sorted.sort((a, b) => String((a.authors && a.authors[0]) || '').localeCompare(String((b.authors && b.authors[0]) || '')))
  return { ok: true, style: st, count: sorted.length, entries: sorted.map((r, i) => formatCitation(r, st, i + 1)), text: sorted.map((r, i) => formatCitation(r, st, i + 1)).join('\n') }
}

// ---------- 文献检索（公开 API，不爬 Google Scholar） ----------

function timeoutFetch(fetchFn, url, opts, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => { try { ctl.abort() } catch {} }, Math.max(500, Number(timeoutMs) || 9000))
  if (typeof timer.unref === 'function') timer.unref()
  return Promise.resolve().then(() => fetchFn(url, { ...opts, signal: ctl.signal })).finally(() => clearTimeout(timer))
}
async function readJson(res) {
  if (res && typeof res.json === 'function') return res.json()
  if (res && typeof res.text === 'function') { try { return JSON.parse(await res.text()) } catch { return null } }
  return null
}
async function readText(res) {
  if (res && typeof res.text === 'function') return res.text()
  if (res && typeof res.json === 'function') return JSON.stringify(await res.json())
  return ''
}
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() }

function normalizeOpenAlex(data) {
  const items = data && Array.isArray(data.results) ? data.results : []
  return items.map((w) => ({
    source: 'openalex', id: String(w.id || '').replace(/^https?:\/\/openalex\.org\//, ''), title: String(w.title || w.display_name || '').trim(),
    authors: (Array.isArray(w.authorships) ? w.authorships : []).map((a) => (a && a.author && a.author.display_name) || '').filter(Boolean),
    year: w.publication_year ? String(w.publication_year) : '', venue: (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || '',
    doi: String(w.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, ''), url: (w.primary_location && w.primary_location.landing_page_url) || w.doi || '',
    abstract: '', citedBy: Number(w.cited_by_count) || 0, openAccess: Boolean(w.open_access && w.open_access.is_oa), type: String(w.type || 'article'),
    isRetracted: Boolean(w.is_retracted),
  }))
}
function normalizeCrossref(data) {
  const items = data && data.message && Array.isArray(data.message.items) ? data.message.items : []
  return items.map((w) => {
    const upd = Array.isArray(w['update-to']) ? w['update-to'] : []
    return {
      source: 'crossref', id: String(w.DOI || ''), title: Array.isArray(w.title) ? String(w.title[0] || '') : String(w.title || ''),
      authors: (Array.isArray(w.author) ? w.author : []).map((a) => [a.given, a.family].filter(Boolean).join(' ') || a.name || '').filter(Boolean),
      year: (w.issued && w.issued['date-parts'] && w.issued['date-parts'][0] && w.issued['date-parts'][0][0]) ? String(w.issued['date-parts'][0][0]) : '',
      venue: Array.isArray(w['container-title']) ? String(w['container-title'][0] || '') : '', doi: String(w.DOI || '').toLowerCase(), url: String(w.URL || ''),
      abstract: stripTags(w.abstract || ''), citedBy: Number(w['is-referenced-by-count']) || 0, openAccess: false, type: String(w.type || 'article'),
      isRetracted: upd.some((u) => u && /retract/i.test(String(u.type || ''))),
    }
  })
}
function normalizeSemantic(data) {
  const items = data && Array.isArray(data.data) ? data.data : []
  return items.map((w) => ({
    source: 'semantic-scholar', id: String(w.paperId || ''), title: String(w.title || ''), authors: (Array.isArray(w.authors) ? w.authors : []).map((a) => (a && a.name) || '').filter(Boolean),
    year: w.year ? String(w.year) : '', venue: String(w.venue || ''), doi: String((w.externalIds && w.externalIds.DOI) || '').toLowerCase(), url: w.url || '',
    abstract: String(w.abstract || ''), citedBy: Number(w.citationCount) || 0, openAccess: Boolean(w.isOpenAccess), type: 'article', isRetracted: false,
  }))
}
function normalizeDoaj(data) {
  const items = data && Array.isArray(data.results) ? data.results : []
  return items.map((r) => {
    const b = (r && r.bibjson) || {}
    const doiObj = (Array.isArray(b.identifier) ? b.identifier : []).find((x) => x && String(x.type || '').toLowerCase() === 'doi')
    const links = Array.isArray(b.link) ? b.link : []
    const link = links.find((l) => l && l.url) || {}
    return {
      source: 'doaj', id: String(r.id || doiObj && doiObj.id || ''), title: String(b.title || ''), authors: (Array.isArray(b.author) ? b.author : []).map((a) => (a && a.name) || '').filter(Boolean),
      year: String(b.year || ''), venue: String((b.journal && b.journal.title) || ''), doi: String((doiObj && doiObj.id) || '').toLowerCase(), url: String(link.url || ''),
      abstract: String(b.abstract || ''), citedBy: 0, openAccess: true, type: 'article', isRetracted: false,
    }
  })
}
function normalizeArxiv(xml) {
  const out = []
  const blocks = String(xml || '').split(/<entry>/i).slice(1)
  for (const block of blocks) {
    const get = (tag) => { const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block); return m ? stripTags(m[1]) : '' }
    const id = get('id')
    const doiM = /<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i.exec(block)
    const authors = Array.from(block.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)).map((m) => stripTags(m[1]))
    out.push({
      source: 'arxiv', id, title: get('title'), authors, year: (get('published') || '').slice(0, 4), venue: 'arXiv', doi: doiM ? doiM[1].trim().toLowerCase() : '',
      url: id, abstract: get('summary'), citedBy: 0, openAccess: true, type: 'preprint', isRetracted: false,
    })
  }
  return out
}
function normalizePubmed(summaryData) {
  const result = summaryData && summaryData.result ? summaryData.result : {}
  const uids = Array.isArray(summaryData && summaryData.result && summaryData.result.uids) ? summaryData.result.uids : []
  return uids.map((uid) => {
    const w = result[uid] || {}
    const doi = (Array.isArray(w.articleids) ? w.articleids : []).find((x) => x && x.idtype === 'doi')
    return {
      source: 'pubmed', id: String(uid), title: String(w.title || ''), authors: (Array.isArray(w.authors) ? w.authors : []).map((a) => (a && a.name) || '').filter(Boolean),
      year: String(w.pubdate || '').slice(0, 4), venue: String(w.fulljournalname || ''), doi: String((doi && doi.value) || '').toLowerCase(),
      url: `https://pubmed.ncbi.nlm.nih.gov/${uid}/`, abstract: '', citedBy: 0, openAccess: false, type: 'article', isRetracted: false,
    }
  })
}

async function searchSource(source, query, limit, yearFrom, fetchFn, mailto, timeoutMs) {
  const q = encodeURIComponent(query)
  const mail = encodeURIComponent(mailto)
  if (source === 'openalex') {
    const url = `https://api.openalex.org/works?search=${q}&per-page=${limit}&mailto=${mail}${yearFrom ? `&filter=from_publication_date:${yearFrom}-01-01` : ''}`
    const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`)
    return normalizeOpenAlex(await readJson(res))
  }
  if (source === 'crossref') {
    const url = `https://api.crossref.org/works?query=${q}&rows=${limit}&mailto=${mail}${yearFrom ? `&filter=from-pub-date:${yearFrom}-01-01` : ''}`
    const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`)
    return normalizeCrossref(await readJson(res))
  }
  if (source === 'semantic-scholar') {
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${q}&limit=${limit}&fields=title,authors,year,venue,abstract,externalIds,citationCount,isOpenAccess,url`
    const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`)
    return normalizeSemantic(await readJson(res))
  }
  if (source === 'doaj') {
    const url = `https://doaj.org/api/search/articles/${q}?pageSize=${limit}`
    const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`)
    return normalizeDoaj(await readJson(res))
  }
  if (source === 'arxiv') {
    const url = `https://export.arxiv.org/api/query?search_query=all:${q}&start=0&max_results=${limit}`
    const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/atom+xml' } }, timeoutMs)
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`)
    return normalizeArxiv(await readText(res))
  }
  if (source === 'pubmed') {
    const url1 = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${q}&retmax=${limit}&retmode=json`
    const res1 = await timeoutFetch(fetchFn, url1, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res1 || !res1.ok) throw new Error(`HTTP ${res1 && res1.status}`)
    const d1 = await readJson(res1)
    const ids = d1 && d1.esearchresult && Array.isArray(d1.esearchresult.idlist) ? d1.esearchresult.idlist : []
    if (!ids.length) return []
    const url2 = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json`
    const res2 = await timeoutFetch(fetchFn, url2, { headers: { accept: 'application/json' } }, timeoutMs)
    if (!res2 || !res2.ok) throw new Error(`HTTP ${res2 && res2.status}`)
    return normalizePubmed(await readJson(res2))
  }
  throw new Error('source-not-supported')
}

function dedupeRecords(records) {
  const out = []
  const byDoi = new Map()
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || !r.title) continue
    const doi = String(r.doi || '').toLowerCase().trim()
    if (doi && byDoi.has(doi)) {
      const hit = byDoi.get(doi)
      if (!hit.sources) hit.sources = [hit.source]
      if (!hit.sources.includes(r.source)) hit.sources.push(r.source)
      if (Number(r.citedBy) > Number(hit.citedBy)) hit.citedBy = Number(r.citedBy)
      if (!hit.abstract && r.abstract) hit.abstract = r.abstract
      if (!hit.url && r.url) hit.url = r.url
      continue
    }
    const copy = { ...r, sources: [r.source] }
    const dupIdx = out.findIndex((x) => !doi && !x.doi && provenance.normalizeForMatch(x.title) === provenance.normalizeForMatch(copy.title) && String(x.year || '') === String(copy.year || ''))
    if (dupIdx >= 0) {
      const hit = out[dupIdx]
      if (!hit.sources.includes(copy.source)) hit.sources.push(copy.source)
      continue
    }
    out.push(copy)
    if (doi) byDoi.set(doi, copy)
  }
  return out
}

async function searchLiterature(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const query = clean(p.query, 200)
  if (!query) return { ok: false, error: 'empty-query', message: '请输入文献检索关键词' }
  let sources = Array.isArray(p.sources) && p.sources.length ? p.sources.map(String) : SOURCES.slice()
  if (sources.some((s) => /google[\s_-]*scholar|scholar\.google/i.test(s))) {
    return { ok: false, error: 'source-not-supported', message: '不爬取 Google Scholar：请使用 OpenAlex / Crossref / Semantic Scholar / DOAJ / arXiv / PubMed 等公开 API' }
  }
  sources = sources.filter((s) => SOURCES.includes(s))
  if (!sources.length) return { ok: false, error: 'no-valid-source', message: `没有可用文献源（支持：${SOURCES.join(' / ')}）` }
  const limit = Math.max(1, Math.min(25, Number(p.limit) || 8))
  const yearFrom = /^\d{4}$/.test(String(p.yearFrom || '')) ? String(p.yearFrom) : ''
  const fetchFn = Object.prototype.hasOwnProperty.call(d, 'fetch') && d.fetch !== undefined ? (typeof d.fetch === 'function' ? d.fetch : null) : (typeof fetch === 'function' ? fetch : null)
  const cacheKey = hashKey(`${query}|${sources.join(',')}|${limit}|${yearFrom}`)
  if (!d.literatureCache && LIT_CACHE.has(cacheKey)) {
    return { ...LIT_CACHE.get(cacheKey), cached: true }
  }
  const mailto = String(p.mailto || 'studybuddy@example.invalid')
  const warnings = []
  const all = []
  const perSource = {}
  if (!fetchFn) {
    for (const s of sources) { perSource[s] = { ok: false, count: 0, error: 'fetch-unavailable' }; warnings.push({ source: s, error: 'fetch-unavailable' }) }
  } else {
    const results = await Promise.allSettled(sources.map((s) => searchSource(s, query, limit, yearFrom, fetchFn, mailto, d.timeoutMs)))
    results.forEach((res, i) => {
      const s = sources[i]
      if (res.status === 'fulfilled') {
        const list = Array.isArray(res.value) ? res.value.filter((x) => x && x.title) : []
        perSource[s] = { ok: true, count: list.length }
        for (const x of list) all.push(x)
      } else {
        const msg = String((res.reason && res.reason.message) || res.reason || 'failed').slice(0, 160)
        perSource[s] = { ok: false, count: 0, error: msg }
        warnings.push({ source: s, error: msg })
      }
    })
  }
  const merged = dedupeRecords(all).slice(0, Math.max(limit * 2, 20))
  const withQuality = merged.map((r) => ({ ...r, quality: scoreSourceQuality(r, p.now) }))
  const out = {
    ok: true, query, sources, perSource, warnings, total: withQuality.length, records: withQuality,
    note: '仅检索公开学术 API 元数据，不爬取 Google Scholar；摘要/结论字段可能为空，需点开原文核对',
  }
  if (!d.literatureCache) { LIT_CACHE.set(cacheKey, out); if (LIT_CACHE.size > 40) LIT_CACHE.delete(LIT_CACHE.keys().next().value) }
  return { ...out, cached: false }
}

// ---------- PRISMA 筛选 / 证据矩阵 / 主题综合 / 研究空白 / 引用网络 ----------

function screenRecords(records, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const criteria = o.criteria && typeof o.criteria === 'object' ? o.criteria : {}
  const decisions = o.decisions && typeof o.decisions === 'object' ? o.decisions : {}
  const yearFrom = /^\d{4}$/.test(String(criteria.yearFrom || '')) ? Number(criteria.yearFrom) : null
  const yearTo = /^\d{4}$/.test(String(criteria.yearTo || '')) ? Number(criteria.yearTo) : null
  const keywords = Array.isArray(criteria.keywords) ? criteria.keywords.map((k) => String(k).toLowerCase()).filter(Boolean) : []
  const excludeKeywords = Array.isArray(criteria.excludeKeywords) ? criteria.excludeKeywords.map((k) => String(k).toLowerCase()).filter(Boolean) : []
  const included = []
  const excluded = []
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || !r.title) continue
    const id = String(r.id || r.doi || r.title)
    const dec = decisions[id] || decisions[String(r.doi || '')] || decisions[String(r.title || '')]
    if (dec && dec.decision === 'exclude') { excluded.push({ id, title: r.title, reason: String(dec.reason || '人工排除') }); continue }
    if (dec && dec.decision === 'include') { included.push(r); continue }
    const hay = `${r.title || ''} ${r.abstract || ''} ${r.venue || ''}`.toLowerCase()
    const year = Number(String(r.year || '').slice(0, 4)) || 0
    if (yearFrom && (!year || year < yearFrom)) { excluded.push({ id, title: r.title, reason: `发表年份早于 ${yearFrom}` }); continue }
    if (yearTo && year && year > yearTo) { excluded.push({ id, title: r.title, reason: `发表年份晚于 ${yearTo}` }); continue }
    if (excludeKeywords.some((k) => hay.includes(k))) { excluded.push({ id, title: r.title, reason: '命中排除关键词' }); continue }
    if (keywords.length && !keywords.some((k) => hay.includes(k))) { excluded.push({ id, title: r.title, reason: '未命中纳入关键词' }); continue }
    included.push(r)
  }
  return { included, excluded }
}

function runPrisma(records, opts) {
  const list = Array.isArray(records) ? records.filter((r) => r && r.title) : []
  const o = opts && typeof opts === 'object' ? opts : {}
  const dupBefore = Number(o.duplicatesRemoved) || 0
  const { included, excluded } = screenRecords(list, o)
  const identified = list.length + dupBefore
  const counts = {
    identified,
    duplicatesRemoved: dupBefore,
    screened: list.length,
    excluded: excluded.length,
    included: included.length,
  }
  const flow = [
    { stage: 'identification', label: '识别记录', count: counts.identified },
    { stage: 'dedupe', label: '去重后筛选', count: counts.screened },
    { stage: 'excluded', label: '排除', count: counts.excluded },
    { stage: 'included', label: '纳入', count: counts.included },
  ]
  return { ok: true, counts, flow, includedRecords: included, excluded, criteria: o.criteria || {}, decisions: o.decisions || {} }
}

const METHOD_WORDS = ['随机对照', '准实验', '实验', '问卷调查', '问卷', '调查', '访谈', '案例研究', '案例', '回归', '元分析', '荟萃', '内容分析', '文本分析', '行动研究', '混合方法', 'rct', 'survey', 'interview', 'case study', 'regression', 'meta-analysis', 'experiment']

function extractMethod(text) {
  const t = String(text || '').toLowerCase()
  const hit = METHOD_WORDS.find((w) => t.includes(w))
  return hit || ''
}
function extractSample(text) {
  const s = String(text || '')
  const m = /(?:N\s*=\s*|样本(?:量)?[为是]?\s*|共\s*|纳入\s*)(\d{1,6})\s*(?:名|位|人|份|篇|项|个)?/.exec(s) || /(\d{1,6})\s*(?:participants|students|subjects|respondents|papers|articles)/i.exec(s)
  return m ? m[0].trim() : ''
}
function firstSentence(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const m = /^(.{12,220}?[。.!?！？])(\s|$)/.exec(s)
  return m ? m[1].trim() : s.slice(0, 160)
}
function findLimitations(text) {
  const sents = String(text || '').replace(/\s+/g, ' ').split(/(?<=[.!?。！？])\s+/).filter(Boolean)
  const hit = sents.filter((x) => /(局限|限制|不足|未来研究|有待|limitation|limited|future work|further research)/i.test(x))
  return hit.length ? hit.slice(0, 2).join(' ').slice(0, 240) : ''
}

function buildEvidenceMatrix(records, opts) {
  const list = Array.isArray(records) ? records : (records && Array.isArray(records.includedRecords) ? records.includedRecords : [])
  const rows = list.map((r) => {
    const method = String(r.method || extractMethod(`${r.title} ${r.abstract || ''}`)) || '待核实'
    const sample = String(r.sample || extractSample(`${r.abstract || ''} ${r.title || ''}`)) || '待核实'
    const conclusion = String(r.conclusion || firstSentence(r.abstract || r.title || '')) || '待核实'
    const limitations = String(r.limitations || findLimitations(r.abstract || '')) || '待核实'
    return {
      recordId: String(r.id || r.doi || r.title), title: String(r.title || ''), authors: Array.isArray(r.authors) ? r.authors : [], year: String(r.year || ''),
      venue: String(r.venue || ''), doi: String(r.doi || ''), url: String(r.url || ''),
      question: String(r.title || ''), method, sample, conclusion, limitations,
      stance: r.stance === 'controversy' ? 'controversy' : 'evidence',
      quality: r.quality || scoreSourceQuality(r, opts && opts.now),
    }
  })
  const methods = {}
  for (const r of rows) methods[r.method] = (methods[r.method] || 0) + 1
  return { ok: true, rows, total: rows.length, methods, pendingFields: rows.filter((r) => [r.method, r.sample, r.conclusion, r.limitations].includes('待核实')).length }
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'not', 'but', 'into', 'their', 'they', 'which', 'using', 'based', 'study', 'research', 'paper', 'analysis', 'results', 'show', 'shows', 'can', 'more', 'than', 'between', 'among', 'about', 'also', 'such', 'been', 'being', 'over', 'under', 'through', 'these', 'those', 'its', 'our', 'you', 'your', 'may', 'might', 'will', 'would', 'should', 'could', 'one', 'two', 'new', 'use', 'used', 'how', 'what', 'when', 'where', 'why', 'who', 'all', 'any', 'each', 'other', 'some', 'most', 'only', 'very', 'well', 'find', 'found', 'finding', 'findings', 'however', 'therefore', 'thus', 'while', 'although', 'because', 'since', 'both', 'there', 'here', 'then', 'them', 'his', 'her', 'him', 'she', 'he', 'it', 'is', 'to', 'of', 'in', 'on', 'by', 'as', 'at', 'an', 'a', 'or', 'be', 'do', 'does', 'did', 'no', 'yes'])
function extractKeywords(text, max) {
  const counts = new Map()
  const s = String(text || '')
  for (const m of s.toLowerCase().match(/[a-z][a-z-]{3,}/g) || []) {
    if (STOP.has(m) || m.length < 4) continue
    counts.set(m, (counts.get(m) || 0) + 1)
  }
  for (const chunk of s.split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length && i < 30; i++) {
      const g = chunk.slice(i, i + 2)
      counts.set(g, (counts.get(g) || 0) + 1)
    }
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, max || 8)
}

function synthesizeThemes(records, opts) {
  const list = Array.isArray(records) ? records : []
  const kwCount = new Map()
  for (const r of list) {
    const kws = extractKeywords(`${r.title || ''} ${r.abstract || ''}`, 12)
    for (const [k, c] of kws) kwCount.set(k, (kwCount.get(k) || 0) + c)
  }
  const top = Array.from(kwCount.entries()).sort((a, b) => b[1] - a[1]).slice(0, Math.max(3, Math.min(12, Number(opts && opts.themes) || 5)))
  const themes = []
  const used = new Set()
  for (const [kw] of top) {
    if (themes.length >= (Number(opts && opts.themes) || 5)) break
    if (used.has(kw)) continue
    const related = []
    const ids = []
    for (const r of list) {
      const hay = `${r.title || ''} ${r.abstract || ''}`.toLowerCase()
      if (hay.includes(kw)) { ids.push(String(r.id || r.doi || r.title)); related.push(String(r.title || '')) }
    }
    if (!ids.length) continue
    used.add(kw)
    themes.push({ theme: kw, keywords: [kw], recordIds: ids, count: ids.length, summary: `围绕「${kw}」的文献 ${ids.length} 篇，例如：${related.slice(0, 2).join('；')}` })
  }
  return { ok: true, themes, total: list.length }
}

const OPPOSITE_PAIRS = [['提高', '降低'], ['增加', '减少'], ['有效', '无效'], ['正向', '负向'], ['促进', '抑制'], ['improve', 'decrease'], ['increase', 'decrease'], ['positive', 'negative'], ['effective', 'ineffective'], ['benefit', 'harm']]

function findResearchGaps(records, opts) {
  const list = Array.isArray(records) ? records : []
  const themes = synthesizeThemes(list, { themes: 6 })
  const gaps = []
  for (const t of themes.themes) {
    if (t.count <= 1 && list.length >= 2) gaps.push({ type: 'understudied', label: '研究不足', detail: `主题「${t.theme}」仅 ${t.count} 篇文献涉及，可能缺乏系统研究`, evidence: t.recordIds })
  }
  // 冲突证据
  const conflicts = []
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const A = `${list[i].title || ''} ${list[i].abstract || ''}`.toLowerCase()
      const B = `${list[j].title || ''} ${list[j].abstract || ''}`.toLowerCase()
      for (const [x, y] of OPPOSITE_PAIRS) {
        if ((A.includes(x) && B.includes(y)) || (A.includes(y) && B.includes(x))) {
          conflicts.push({ a: String(list[i].title || ''), b: String(list[j].title || ''), reason: `结论方向可能相反（${x} / ${y}）`, recordIds: [String(list[i].id || list[i].title), String(list[j].id || list[j].title)] })
          break
        }
      }
      if (conflicts.length >= 8) break
    }
    if (conflicts.length >= 8) break
  }
  if (conflicts.length) gaps.push({ type: 'conflict', label: '冲突证据', detail: `发现 ${conflicts.length} 组结论方向可能不一致的文献，应并列呈现而非强行统一`, evidence: conflicts.flatMap((c) => c.recordIds), conflicts })
  // 方法缺口
  const methods = new Set(list.map((r) => extractMethod(`${r.title} ${r.abstract || ''}`)).filter(Boolean))
  if (list.length >= 2 && methods.size <= 1) gaps.push({ type: 'method', label: '方法单一', detail: `现有文献方法较单一（${Array.from(methods).join('、') || '未提取到方法'}），可尝试混合方法或新设计`, evidence: list.map((r) => String(r.id || r.title)) })
  // 时效缺口
  const nowY = new Date(opts && opts.now ? opts.now : Date.now()).getFullYear()
  const years = list.map((r) => Number(String(r.year || '').slice(0, 4)) || 0).filter(Boolean)
  if (years.length && Math.max(...years) < nowY - 5) gaps.push({ type: 'recency', label: '时效不足', detail: `最新文献发表于 ${Math.max(...years)} 年，距今超过 5 年`, evidence: list.map((r) => String(r.id || r.title)) })
  return { ok: true, gaps, conflicts, themes: themes.themes, total: list.length }
}

function citationNetwork(records) {
  const list = Array.isArray(records) ? records.filter((r) => r && r.title) : []
  const nodes = list.map((r) => ({ id: String(r.id || r.doi || r.title), title: String(r.title), year: String(r.year || ''), citedBy: Number(r.citedBy) || 0, source: String(r.source || '') }))
  const edges = []
  const idByDoi = new Map()
  for (const n of nodes) { const r = list.find((x) => String(x.id || x.doi || x.title) === n.id); if (r && r.doi) idByDoi.set(String(r.doi).toLowerCase(), n.id) }
  for (let i = 0; i < list.length; i++) {
    const refs = Array.isArray(list[i].references) ? list[i].references : []
    for (const ref of refs) {
      const target = idByDoi.get(String(ref).toLowerCase()) || nodes.find((n) => n.title && provenance.normalizeForMatch(n.title) === provenance.normalizeForMatch(ref))?.id
      if (target && target !== nodes[i].id) edges.push({ source: nodes[i].id, target, type: 'cites', weight: 1 })
    }
  }
  // 共享关键词形成主题共现边
  for (let i = 0; i < list.length; i++) {
    const A = new Set(extractKeywords(`${list[i].title || ''} ${list[i].abstract || ''}`, 8).map((x) => x[0]))
    for (let j = i + 1; j < list.length; j++) {
      const B = extractKeywords(`${list[j].title || ''} ${list[j].abstract || ''}`, 8).map((x) => x[0])
      const shared = B.filter((k) => A.has(k) && k.length >= 3)
      if (shared.length && !edges.some((e) => (e.source === nodes[i].id && e.target === nodes[j].id) || (e.source === nodes[j].id && e.target === nodes[i].id))) {
        edges.push({ source: nodes[i].id, target: nodes[j].id, type: 'co-keyword', weight: Math.min(1, 0.3 + shared.length * 0.15), keywords: shared.slice(0, 3) })
      }
    }
  }
  const byYear = new Map()
  for (const n of nodes) { const y = n.year || '未知'; if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(n.id) }
  const timeline = Array.from(byYear.entries()).sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([year, ids]) => ({ year, count: ids.length, recordIds: ids }))
  return { ok: true, nodes, edges, timeline }
}

// ---------- 撤稿检查 / 来源质量 / 冲突证据 ----------

async function checkRetractions(records, deps) {
  const list = Array.isArray(records) ? records : []
  const d = deps && typeof deps === 'object' ? deps : {}
  const fetchFn = typeof d.fetch === 'function' ? d.fetch : (typeof fetch === 'function' ? fetch : null)
  const results = []
  for (const r of list) {
    const id = String(r.id || r.doi || r.title || '')
    const doi = String(r.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').toLowerCase()
    if (!doi) {
      results.push({ recordId: id, title: r.title || '', doi: '', retracted: Boolean(r.isRetracted) || null, status: r.isRetracted ? 'retracted' : 'no-doi', label: r.isRetracted ? '已被撤稿（来源元数据标记）' : '无 DOI，无法自动核查撤稿' })
      continue
    }
    if (r.isRetracted === true) {
      results.push({ recordId: id, title: r.title || '', doi, retracted: true, status: 'retracted', label: '已被撤稿（检索源标记 is_retracted）' })
      continue
    }
    if (!fetchFn) {
      results.push({ recordId: id, title: r.title || '', doi, retracted: null, status: 'unchecked', label: '未检查（网络不可用）' })
      continue
    }
    try {
      const url = `https://api.openalex.org/works/doi:${encodeURIComponent(doi).replace(/%2F/gi, '/')}?mailto=studybuddy@example.invalid`
      const res = await timeoutFetch(fetchFn, url, { headers: { accept: 'application/json' } }, d.timeoutMs)
      if (res && res.ok) {
        const data = await readJson(res)
        const retracted = Boolean(data && data.is_retracted)
        results.push({ recordId: id, title: r.title || '', doi, retracted, status: retracted ? 'retracted' : 'clear', label: retracted ? '已被撤稿（OpenAlex）' : '未发现撤稿标记（OpenAlex）' })
      } else {
        results.push({ recordId: id, title: r.title || '', doi, retracted: null, status: 'unchecked', label: `撤稿检查未完成（HTTP ${res && res.status}）` })
      }
    } catch (e) {
      results.push({ recordId: id, title: r.title || '', doi, retracted: null, status: 'unchecked', label: '撤稿检查失败（网络不可达）' })
    }
  }
  const retracted = results.filter((x) => x.retracted === true)
  return { ok: true, results, summary: { total: results.length, retracted: retracted.length, clear: results.filter((x) => x.status === 'clear').length, unchecked: results.filter((x) => x.status === 'unchecked').length, noDoi: results.filter((x) => x.status === 'no-doi').length }, warnings: retracted.length ? [`发现 ${retracted.length} 篇撤稿文献，请勿引用`] : [] }
}

function scoreSourceQuality(record, now) {
  const r = record && typeof record === 'object' ? record : {}
  const nowY = new Date(now || Date.now()).getFullYear()
  const year = Number(String(r.year || '').slice(0, 4)) || 0
  let score = 0
  const factors = []
  if (year && nowY - year <= 5) { score += 0.3; factors.push('近 5 年') } else if (year) factors.push('超过 5 年')
  if (Number(r.citedBy) >= 20) { score += 0.25; factors.push('被引 ≥20') } else if (Number(r.citedBy) > 0) { score += 0.1; factors.push('有被引') }
  if (r.venue && String(r.venue).length >= 3) { score += 0.2; factors.push('有发表出处') }
  if (r.doi) { score += 0.15; factors.push('有 DOI') }
  if (r.openAccess) { score += 0.1; factors.push('开放获取') }
  if (r.isRetracted) { score = 0; factors.length = 0; factors.push('已撤稿') }
  score = Math.round(Math.min(1, score) * 100) / 100
  const tier = r.isRetracted ? 'retracted' : (score >= 0.7 ? 'high' : score >= 0.4 ? 'medium' : 'low')
  const tierLabel = { high: '高质量', medium: '中等', low: '较低', retracted: '已撤稿' }[tier]
  return { score, tier, tierLabel, factors, recencyYears: year ? nowY - year : null }
}

function conflictingEvidence(matrixRows) {
  const rows = Array.isArray(matrixRows) ? matrixRows : (matrixRows && Array.isArray(matrixRows.rows) ? matrixRows.rows : [])
  const conflicts = []
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const A = `${rows[i].question || ''} ${rows[i].conclusion || ''}`.toLowerCase()
      const B = `${rows[j].question || ''} ${rows[j].conclusion || ''}`.toLowerCase()
      for (const [x, y] of OPPOSITE_PAIRS) {
        if ((A.includes(x) && B.includes(y)) || (A.includes(y) && B.includes(x))) {
          conflicts.push({ a: rows[i], b: rows[j], reason: `结论方向可能相反（${x} / ${y}）`, note: '并列展示，不强行统一结论' })
          break
        }
      }
    }
  }
  return { ok: true, conflicts, count: conflicts.length, rule: '冲突证据并列展示，不强行统一' }
}

// ---------- 文献笔记 ----------

function addLiteratureNote(notes, payload) {
  const list = Array.isArray(notes) ? notes.slice() : []
  const p = payload && typeof payload === 'object' ? payload : {}
  const recordId = clean(p.recordId || p.id, 120)
  if (!recordId) return { ok: false, error: 'record-required', message: '缺少文献编号' }
  const idx = list.findIndex((n) => n && n.recordId === recordId)
  const note = {
    recordId,
    title: clean(p.title, 300),
    note: clean(p.note, 2000),
    tags: strList(p.tags, 10, 40),
    rating: Math.max(0, Math.min(5, Number(p.rating) || 0)),
    updatedAt: Date.now(),
  }
  if (idx >= 0) list[idx] = note
  else list.push(note)
  return { ok: true, notes: list, note }
}

function analyzeP1(artifact, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const lit = doc.literature && typeof doc.literature === 'object' ? doc.literature : {}
  const records = Array.isArray(lit.records) ? lit.records : []
  const checks = []
  const add = (id, label, passed, detail, severity) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: severity || 'medium' })
  add('research-design', '研究设计完整度', Boolean(doc.design && doc.design.topic && doc.design.methodology && doc.design.ethics), doc.design ? `选题「${doc.design.topic}」· 模板 ${doc.design.templateName || doc.design.template} · 问题 ${(doc.design.questions || []).length} 条 · 假设 ${(doc.design.hypotheses || []).length} 条` : '尚未填写研究设计', 'medium')
  const retracted = records.filter((r) => r && r.isRetracted)
  add('retraction', '撤稿检查', retracted.length === 0, records.length ? (retracted.length ? `发现 ${retracted.length} 篇撤稿文献，禁止引用` : `已检索 ${records.length} 篇，未发现撤稿标记`) : '尚未检索文献', 'high')
  const withDoi = records.filter((r) => r && r.doi).length
  add('literature-quality', '文献来源质量', records.length > 0 && withDoi / records.length >= 0.5, records.length ? `共 ${records.length} 篇；有 DOI ${withDoi} 篇；高质量 ${records.filter((r) => r.quality && r.quality.tier === 'high').length} 篇` : '尚未检索文献', 'medium')
  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  return { ok: true, module: 'research', checks, score, issues: checks.filter((c) => !c.passed).map((c) => ({ dimension: 'p1-' + c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: '补全研究设计/文献检索/撤稿检查' })) }
}

module.exports = {
  DESIGN_TEMPLATES,
  FRAMEWORKS,
  CITATION_STYLES,
  SOURCES,
  SOURCE_LABEL,
  buildResearchDesign,
  expandDesignWithAi,
  formatCitation,
  formatBibliography,
  searchLiterature,
  dedupeRecords,
  screenRecords,
  runPrisma,
  buildEvidenceMatrix,
  extractMethod,
  extractSample,
  synthesizeThemes,
  findResearchGaps,
  citationNetwork,
  checkRetractions,
  scoreSourceQuality,
  conflictingEvidence,
  addLiteratureNote,
  analyzeP1,
  extractKeywords,
}
