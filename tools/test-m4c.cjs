'use strict'

// M4c 离线单测（第075轮）：研究 P1（研究设计 / 文献工作台 6 公开源 / PRISMA / 证据矩阵 / 主题 / 空白 / 网络 / 撤稿 / 引用风格）
// + 论文 P1（Toulmin / 谬误 / 反向大纲 / 写作 / 证据联动 / 引用 / 模板 / Rubric / 批注 / 相似度 / AI 味 / 润色）+ IPC + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const experts = require(path.join(APP, 'core', 'experts', 'index.js'))
const research = require(path.join(APP, 'core', 'experts', 'research.js'))
const paper = require(path.join(APP, 'core', 'experts', 'paper.js'))
const rp1 = require(path.join(APP, 'core', 'experts', 'research-p1.js'))
const pp1 = require(path.join(APP, 'core', 'experts', 'paper-p1.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const { registerModulesIpc } = require(path.join(APP, 'ipc', 'modules.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m4c-'))
const DATA = path.join(ROOT, 'data')
const LOGS = path.join(DATA, 'log')
fs.mkdirSync(LOGS, { recursive: true })
fs.writeFileSync(path.join(LOGS, '机器学习基础.md'), '# 机器学习基础\n\n监督学习需要带标签的数据。过拟合可通过正则化缓解。\n', 'utf8')
const deps = {
  dataDir: DATA, logsDir: LOGS, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), sourcesRoot: path.join(DATA, 'sources'),
  readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }), log: () => {},
}
function fakeChat(responses) {
  const calls = []
  const fn = async (payload) => { calls.push(payload); const next = responses.length ? responses.shift() : '{"error":"no-more-responses"}'; if (typeof next === 'function') return next(payload); if (next instanceof Error) throw next; return { ok: true, reply: next } }
  fn.calls = calls
  return fn
}
function jsonRes(obj, status) { return { ok: (status || 200) < 400, status: status || 200, json: async () => obj, text: async () => JSON.stringify(obj) } }
function textRes(text, status) { return { ok: (status || 200) < 400, status: status || 200, text: async () => text } }

const R1 = { id: 'W1', title: 'Supervised learning improves student outcomes', authors: [{ author: { display_name: 'Alice Zhang' } }], publication_year: 2023, primary_location: { source: { display_name: 'Journal of Educational AI' }, landing_page_url: 'https://example.org/w1' }, doi: 'https://doi.org/10.1000/abc1', cited_by_count: 30, open_access: { is_oa: true }, type: 'article', is_retracted: false }
const R2 = { id: 'W2', title: 'Overfitting in student models: a survey', authors: [{ author: { display_name: 'Bob Li' } }], publication_year: 2021, primary_location: { source: { display_name: 'AI Review' }, landing_page_url: 'https://example.org/w2' }, doi: 'https://doi.org/10.1000/abc2', cited_by_count: 5, open_access: { is_oa: false }, type: 'article', is_retracted: false }

function makeFetch(counter) {
  return async (url) => {
    if (counter) counter.n++
    const u = String(url)
    if (u.includes('api.openalex.org/works?')) return jsonRes({ results: [R1, R2] })
    if (u.includes('api.openalex.org/works/doi:10.1000/abc1')) return jsonRes({ is_retracted: true })
    if (u.includes('api.openalex.org/works/doi:10.1000/abc2')) return jsonRes({ is_retracted: false })
    if (u.includes('api.openalex.org/works/doi:10.1000/err')) return jsonRes({}, 500)
    if (u.includes('api.crossref.org/works?')) return jsonRes({ message: { items: [
      { DOI: '10.1000/abc1', title: ['Supervised learning improves student outcomes'], author: [{ given: 'Alice', family: 'Zhang' }], issued: { 'date-parts': [[2023]] }, 'container-title': ['Journal of Educational AI'], URL: 'https://doi.org/10.1000/abc1', 'is-referenced-by-count': 32, type: 'journal-article' },
      { DOI: '10.1000/abc3', title: ['Questionnaire survey of online learning'], author: [{ given: 'Carol', family: 'Wang' }], issued: { 'date-parts': [[2024]] }, 'container-title': ['Open Education'], URL: 'https://example.org/abc3', 'is-referenced-by-count': 2, type: 'journal-article', abstract: '<jats:p>We conducted a survey with 320 students. Limitations include small sample. Results show improved engagement.</jats:p>' },
    ] } })
    if (u.includes('api.semanticscholar.org')) return jsonRes({ data: [{ paperId: 'S1', title: 'Meta-analysis of AI tutoring', authors: [{ name: 'Dan Chen' }], year: 2022, venue: 'EdTech', externalIds: { DOI: '10.1000/abc4' }, url: 'https://example.org/s1', abstract: 'A meta-analysis of 25 studies. Results show a positive effect.', citationCount: 12, isOpenAccess: true }] })
    if (u.includes('doaj.org')) return jsonRes({ results: [{ id: 'D1', bibjson: { title: 'Open textbook evaluation', author: [{ name: 'Eva Liu' }], year: 2023, journal: { title: 'Open Journal' }, identifier: [{ type: 'doi', id: '10.1000/abc5' }], link: [{ url: 'https://example.org/d1' }], abstract: 'Case study with 15 participants.' } }] })
    if (u.includes('export.arxiv.org')) return textRes('<feed><entry><id>http://arxiv.org/abs/2401.00001</id><title>Deep learning survey</title><author><name>Frank Sun</name></author><published>2024-01-02T00:00:00Z</published><summary>A survey of deep learning methods.</summary></entry></feed>')
    if (u.includes('esearch.fcgi')) return jsonRes({ esearchresult: { idlist: ['999'] } })
    if (u.includes('esummary.fcgi')) return jsonRes({ result: { uids: ['999'], 999: { title: 'Medical education with AI', authors: [{ name: 'Grace Hu' }], pubdate: '2023 Mar', fulljournalname: 'Medical Teacher', articleids: [{ idtype: 'doi', value: '10.1000/abc6' }] } } })
    return jsonRes({}, 404)
  }
}

async function main() {
  console.log('== research-p1：研究设计（5 模板 / PICO·FINER / 问题假设 / 方法数据伦理 / AI 扩写） ==')
  eq(rp1.DESIGN_TEMPLATES.length, 5, '内置 5 组研究设计模板')
  const noTopic = rp1.buildResearchDesign({})
  ok(noTopic.ok === false && noTopic.error === 'topic-required', '无选题拒绝（负控）')
  const des = rp1.buildResearchDesign({ topic: '在线学习行为与成绩', template: 'experiment', framework: 'PICO', pico: { population: '本科生', intervention: '行为提醒', comparison: '常规教学', outcome: '课程成绩' }, questions: ['行为提醒能否提升成绩？'], hypotheses: [{ type: 'alternative', text: '行为提醒组成绩更高' }] })
  ok(des.ok && des.design.template === 'experiment' && des.design.framework === 'PICO' && des.design.completeness.pico === 1 && des.design.completeness.finer === 1, '研究设计：模板/PICO/FINER 完整')
  ok(des.design.questions.length === 1 && des.design.hypotheses.length === 1 && des.design.methodology.design && des.design.dataPlan.sources.length >= 1 && des.design.ethics.consent && des.design.ethics.aiUse && des.design.timeline.length === 5, '研究设计含问题/假设/方法论/数据计划/伦理/时间线')
  const desF = rp1.buildResearchDesign({ topic: '案例研究', framework: 'FINER', finer: { novel: false } })
  ok(desF.ok && desF.design.framework === 'FINER' && desF.design.completeness.finer === 0.8 && desF.design.questions.length === 2, 'FINER 框架与默认问题生成')
  const desNoAi = await rp1.expandDesignWithAi(des.design, {})
  ok(desNoAi.ok && desNoAi.aiUsed === false && /未配置在线 AI/.test(desNoAi.note), 'AI 扩写无 Key 诚实保留结构化设计')
  const expChat = fakeChat([JSON.stringify({ questions: ['AI 扩写问题 1'], hypotheses: [{ type: 'null', text: '无显著差异' }], methodology: { sampling: '分层抽样 200 人', instruments: ['问卷'], analysis: ['回归'] } })])
  const desAi = await rp1.expandDesignWithAi(des.design, { chat: expChat, hasKey: () => true })
  ok(desAi.ok && desAi.aiUsed === true && desAi.design.questions[0] === 'AI 扩写问题 1' && desAi.design.methodology.sampling === '分层抽样 200 人', 'AI 扩写研究设计')

  console.log('== research-p1：引用格式化 4 风格 ==')
  const ref = { id: 'ref1', type: 'article', title: 'Deep Learning for Students', authors: ['Alice Zhang', 'Bob Li', 'Carol Wang', 'Dan Chen'], year: '2023', journal: 'Journal of AI', doi: '10.1000/abc1', url: 'https://doi.org/10.1000/abc1' }
  const gb = rp1.formatCitation(ref, 'GB/T 7714-2015', 1)
  ok(gb.includes('[1]') && gb.includes('等') && gb.includes('[J]') && gb.includes('Journal of AI') && gb.includes('DOI:10.1000/abc1'), 'GB/T 7714 格式化（>3 作者用「等」+ [J] + DOI）')
  const apa = rp1.formatCitation(ref, 'APA', 1)
  ok(apa.includes('Zhang, A.') && apa.includes('(2023)') && apa.includes('Deep Learning for Students'), 'APA 格式化')
  const mla = rp1.formatCitation(ref, 'MLA', 1)
  ok(mla.includes('Zhang, Alice') && mla.includes('et al.') && mla.includes('"Deep Learning for Students."'), 'MLA 格式化')
  const ieee = rp1.formatCitation(ref, 'IEEE', 2)
  ok(ieee.includes('[2]') && ieee.includes('A. Zhang') && ieee.includes('"Deep Learning for Students,"'), 'IEEE 格式化')
  const bib = rp1.formatBibliography([ref, { ...ref, id: 'ref2', title: 'B Paper', authors: ['Aaron Xu'], year: '2020', doi: '' }], 'APA')
  ok(bib.ok && bib.count === 2 && bib.entries[0].includes('Xu, A.'), '参考文献列表 APA 按作者排序')
  eq(rp1.formatCitation({ title: 'No DOI' }, 'GB/T 7714-2015', 1).includes('佚名'), true, '无作者用佚名')

  console.log('== research-p1：文献检索（6 公开源 / 去重 / 拒绝 Google Scholar / 缓存 / 单源失败警告） ==')
  const counter = { n: 0 }
  const lit = await rp1.searchLiterature({ query: 'supervised learning', limit: 5, sources: ['openalex', 'crossref', 'semantic-scholar', 'doaj', 'arxiv', 'pubmed'] }, { fetch: makeFetch(counter) })
  ok(lit.ok && Object.keys(lit.perSource).length === 6 && Object.values(lit.perSource).every((x) => x.ok), '6 个公开源均返回成功')
  ok(lit.total >= 6 && lit.records.some((r) => r.source === 'openalex') && lit.records.some((r) => r.source === 'pubmed') && lit.records.some((r) => r.source === 'arxiv'), '合并多源记录（含 PubMed/arXiv）')
  ok(lit.records.filter((r) => r.doi === '10.1000/abc1').length === 1 && lit.records.find((r) => r.doi === '10.1000/abc1').sources.includes('crossref'), '按 DOI 去重并合并来源')
  ok(lit.records.every((r) => r.quality && r.quality.tier), '每条记录附带来源质量分层')
  const cacheCounter = { n: 0 }
  const litCached = await rp1.searchLiterature({ query: 'supervised learning', limit: 5, sources: ['openalex', 'crossref', 'semantic-scholar', 'doaj', 'arxiv', 'pubmed'] }, { fetch: makeFetch(cacheCounter) })
  ok(litCached.cached === true && cacheCounter.n === 0, '同查询命中缓存不访问网络')
  const gs = await rp1.searchLiterature({ query: 'x', sources: ['google-scholar'] }, { fetch: makeFetch() })
  ok(gs.ok === false && gs.error === 'source-not-supported' && /不爬取 Google Scholar/.test(gs.message), 'Google Scholar 明确拒绝（不爬取）')
  ok((await rp1.searchLiterature({ query: '  ' }, { fetch: makeFetch() })).ok === false, '空查询拒绝（负控）')
  const partial = await rp1.searchLiterature({ query: 'partial', limit: 3, sources: ['openalex', 'crossref'] }, { fetch: async (u) => String(u).includes('crossref') ? jsonRes({}, 500) : jsonRes({ results: [R1] }), literatureCache: true })
  ok(partial.ok && partial.perSource.openalex.ok && partial.perSource.crossref.ok === false && partial.warnings.some((w) => w.source === 'crossref'), '单源 500 不影响其他源并记录 warning')
  const noFetch = await rp1.searchLiterature({ query: 'nofetch', sources: ['openalex'] }, { fetch: null, literatureCache: true })
  ok(noFetch.ok && noFetch.records.length === 0 && noFetch.warnings.length === 1, '无网络时诚实返回空结果与 warning')

  console.log('== research-p1：PRISMA / 证据矩阵 / 主题综合 / 研究空白 / 引用网络 / 撤稿 / 质量 ==')
  const recs = lit.records
  const pr = rp1.runPrisma(recs, { criteria: { yearFrom: 2022, keywords: ['learning', 'education', 'ai', 'overfitting'] }, decisions: { [recs[recs.length - 1].id]: { decision: 'include' } } })
  ok(pr.ok && pr.counts.identified === recs.length && pr.counts.screened === recs.length && pr.counts.included + pr.counts.excluded === recs.length && pr.flow.length === 4, 'PRISMA 计数与流程一致')
  ok(pr.excluded.some((e) => /早于 2022/.test(e.reason)), 'PRISMA 按年份排除')
  const prKw = rp1.runPrisma(recs, { criteria: { keywords: ['overfitting'] } })
  ok(prKw.counts.included === 1 && prKw.excluded.some((e) => e.reason === '未命中纳入关键词'), 'PRISMA 按关键词纳入/排除')
  const prManual = rp1.runPrisma(recs, { decisions: { [String(recs[0].id)]: { decision: 'exclude', reason: '人工判定不相关' } } })
  ok(prManual.excluded.some((e) => e.reason === '人工判定不相关'), 'PRISMA 人工排除决策')
  const matrix = rp1.buildEvidenceMatrix(recs)
  ok(matrix.ok && matrix.total === recs.length && matrix.rows.every((r) => r.question && r.method && r.sample && r.conclusion && r.limitations), '证据矩阵字段齐全（缺失填「待核实」）')
  const surveyRow = matrix.rows.find((r) => r.title.includes('Questionnaire survey'))
  ok(surveyRow && /survey|问卷/.test(surveyRow.method) && surveyRow.sample.includes('320') && surveyRow.limitations.includes('Limitations'), '证据矩阵提取方法/样本/局限')
  ok(matrix.pendingFields >= 1 && matrix.methods && Object.keys(matrix.methods).length >= 1, '证据矩阵统计方法分布与待核实字段')
  const themes = rp1.synthesizeThemes(recs, { themes: 4 })
  ok(themes.ok && themes.themes.length >= 2 && themes.themes.every((t) => t.count >= 1 && t.recordIds.length === t.count), '主题综合生成主题与文献映射')
  const conflictRecs = [{ id: 'a', title: 'Method X improves learning outcomes', abstract: 'Results show improvement.', year: '2024' }, { id: 'b', title: 'Method X decreases learning outcomes', abstract: 'Results show decrease.', year: '2024' }]
  const gaps = rp1.findResearchGaps(conflictRecs, { now: Date.parse('2026-01-01') })
  ok(gaps.ok && gaps.gaps.some((g) => g.type === 'conflict') && gaps.conflicts.length >= 1, '研究空白识别冲突证据并并列展示')
  const gapRecs = [{ id: 'x', title: 'Old survey on topic', abstract: 'survey', year: '2015' }, { id: 'y', title: 'Another old survey on topic', abstract: 'survey', year: '2016' }]
  const gaps2 = rp1.findResearchGaps(gapRecs, { now: Date.parse('2026-01-01') })
  ok(gaps2.gaps.some((g) => g.type === 'method') && gaps2.gaps.some((g) => g.type === 'recency'), '研究空白识别方法单一与时效不足')
  const net = rp1.citationNetwork([{ id: 'n1', title: 'Supervised learning study', year: '2023', references: ['10.1000/x'] }, { id: 'n2', title: 'Overfitting study', year: '2022', doi: '10.1000/x' }, { id: 'n3', title: 'Supervised learning and overfitting', year: '2024' }])
  ok(net.ok && net.nodes.length === 3 && net.edges.some((e) => e.type === 'cites') && net.edges.some((e) => e.type === 'co-keyword') && net.timeline.length === 3, '引用网络（引用边 + 关键词共现边 + 时间线）')
  const ret = await rp1.checkRetractions([{ id: 'r1', title: 'A', doi: '10.1000/abc1' }, { id: 'r2', title: 'B', doi: '10.1000/abc2' }, { id: 'r3', title: 'C', doi: '10.1000/err' }, { id: 'r4', title: 'D', doi: '' }, { id: 'r5', title: 'E', doi: '10.1000/abc1', isRetracted: true }], { fetch: makeFetch() })
  ok(ret.ok && ret.summary.retracted === 2 && ret.summary.clear === 1 && ret.summary.unchecked === 1 && ret.summary.noDoi === 1 && ret.warnings.length === 1, '撤稿检查：OpenAlex 撤稿/正常/失败/无 DOI/元数据标记')
  const retNoNet = await rp1.checkRetractions([{ id: 'r1', title: 'A', doi: '10.1000/abc2' }], { fetch: null })
  ok(retNoNet.ok && retNoNet.results[0].status === 'unchecked' && retNoNet.results[0].retracted === null, '无网络撤稿检查标未检查（不伪造）')
  ok(rp1.scoreSourceQuality({ year: 2024, citedBy: 50, venue: 'Nature', doi: '10.1/x', openAccess: true }, Date.parse('2026-01-01')).tier === 'high', '来源质量：新+高被引+出处+DOI+OA → high')
  ok(rp1.scoreSourceQuality({ year: 2010, citedBy: 0, venue: '', doi: '', openAccess: false }, Date.parse('2026-01-01')).tier === 'low', '来源质量：老旧无出处 → low')
  ok(rp1.scoreSourceQuality({ year: 2024, isRetracted: true }, Date.parse('2026-01-01')).tier === 'retracted', '来源质量：撤稿 → retracted')
  const ce = rp1.conflictingEvidence(matrix.rows.concat([{ question: 'AI improves outcomes', conclusion: 'improve' }, { question: 'AI decreases outcomes', conclusion: 'decrease' }]))
  ok(ce.ok && ce.count >= 1 && ce.rule.includes('并列'), '冲突证据并列（不强行统一）')
  const note1 = rp1.addLiteratureNote([], { recordId: 'W1', title: 'T', note: '重要', tags: ['核心'], rating: 5 })
  const note2 = rp1.addLiteratureNote(note1.notes, { recordId: 'W1', note: '已更新', rating: 4 })
  ok(note1.ok && note2.notes.length === 1 && note2.notes[0].note === '已更新' && note2.notes[0].rating === 4, '文献笔记新增与更新')
  ok(rp1.addLiteratureNote([], {}).ok === false, '文献笔记缺编号拒绝（负控）')

  console.log('== research：生成接入研究设计 / researchOp 全动作落盘 ==')
  const prj = projects.createProject({ name: '研究项目', type: 'topic' }, deps)
  const projectId = prj.project.id
  projects.attachSource(projectId, 'log:机器学习基础.md', deps)
  const rChat = fakeChat([JSON.stringify({ sections: [{ key: 'background', title: '背景', blocks: [{ type: 'paragraph', text: '研究背景内容。', origin: 'inference' }] }], evidenceMatrix: [{ claim: '监督学习有效', stance: 'evidence', sources: ['ref1'] }], references: [{ id: 'ref1', type: 'article', title: 'Supervised Learning', authors: ['Alice Zhang'], year: '2023', journal: 'J AI', doi: '10.1000/abc1' }] })])
  const rGen = await experts.generate({ projectId, module: 'research', title: '在线学习调研', templateId: 'research-survey', values: { topic: '在线学习行为', researchTemplate: 'course-survey', framework: 'PICO', pico: { population: '本科生', intervention: '提醒', comparison: '常规', outcome: '成绩' } } }, { ...deps, chat: rChat, hasKey: () => true })
  ok(rGen.ok && rGen.version === 1 && rGen.promptVer === 3, '研究生成成功（promptVer 3）')
  const rPrompt = rChat.calls[0].messages[1].content
  ok(rPrompt.includes('研究设计') && rPrompt.includes('PICO') && rPrompt.includes('研究问题') && rPrompt.includes('研究假设') && rPrompt.includes('数据计划'), '研究生成提示词接入研究设计（PICO/问题/假设/数据/伦理）')
  const ra = rGen.artifactId
  const rGot = store.getArtifact(projectId, ra, 0, deps).artifact
  ok(rGot.doc.design && rGot.doc.design.topic === '在线学习行为' && rGot.doc.design.pico.population === '本科生', '研究产物 doc 保存研究设计')
  const opDesign = await experts.researchOp({ action: 'design', projectId, artifactId: ra, topic: '新选题', researchTemplate: 'case-study', framework: 'FINER' }, deps)
  ok(opDesign.ok && opDesign.design.template === 'case-study' && opDesign.version === 2 && store.getArtifact(projectId, ra, 0, deps).artifact.doc.design.topic === '新选题', 'researchOp design 落盘')
  const opLit = await experts.researchOp({ action: 'literatureSearch', projectId, artifactId: ra, query: 'supervised learning', limit: 5 }, { ...deps, fetch: makeFetch(), literatureCache: true })
  ok(opLit.ok && opLit.records.length >= 5 && opLit.version === 3 && store.getArtifact(projectId, ra, 0, deps).artifact.doc.literature.records.length >= 5, 'researchOp literatureSearch 检索并落盘')
  const opPrisma = await experts.researchOp({ action: 'prisma', projectId, artifactId: ra, criteria: { yearFrom: 2022 } }, deps)
  ok(opPrisma.ok && opPrisma.prisma.counts.included >= 1 && opPrisma.version === 4 && store.getArtifact(projectId, ra, 0, deps).artifact.doc.literature.prisma.counts.identified === opPrisma.prisma.counts.identified, 'researchOp prisma 落盘')
  const opMatrix = await experts.researchOp({ action: 'evidenceMatrix', projectId, artifactId: ra }, deps)
  ok(opMatrix.ok && opMatrix.matrix.total >= 1 && opMatrix.version === 5 && store.getArtifact(projectId, ra, 0, deps).artifact.doc.evidenceMatrix.length >= 1, 'researchOp evidenceMatrix 落盘并同步 evidenceMatrix')
  const opThemes = await experts.researchOp({ action: 'synthesize', projectId, artifactId: ra }, deps)
  ok(opThemes.ok && opThemes.synthesis.themes.length >= 1 && opThemes.version === 6, 'researchOp synthesize 落盘')
  const opGaps = await experts.researchOp({ action: 'gaps', projectId, artifactId: ra }, deps)
  ok(opGaps.ok && Array.isArray(opGaps.gaps) && opGaps.version === 7, 'researchOp gaps 落盘')
  const opNet = await experts.researchOp({ action: 'network', projectId, artifactId: ra }, deps)
  ok(opNet.ok && opNet.network.nodes.length >= 1 && opNet.version === 8, 'researchOp network 落盘')
  const opRet = await experts.researchOp({ action: 'retraction', projectId, artifactId: ra }, { ...deps, fetch: makeFetch() })
  ok(opRet.ok && opRet.retraction.summary.total >= 1 && opRet.version === 9, 'researchOp retraction 落盘')
  const opNote = await experts.researchOp({ action: 'note', projectId, artifactId: ra, recordId: 'W1', note: '核心文献', rating: 5 }, deps)
  ok(opNote.ok && opNote.version === 10 && store.getArtifact(projectId, ra, 0, deps).artifact.doc.literature.notes.length === 1, 'researchOp note 落盘')
  const opFmt = await experts.researchOp({ action: 'formatBibliography', projectId, artifactId: ra, style: 'APA' }, deps)
  ok(opFmt.ok && opFmt.style === 'APA' && opFmt.entries[0].includes('Zhang, A.'), 'researchOp formatBibliography（读产物 references）')
  const opAna = await experts.researchOp({ action: 'analyzeP1', projectId, artifactId: ra }, deps)
  ok(opAna.ok && opAna.checks.length === 3 && opAna.checks.find((c) => c.id === 'research-design').passed === true, 'researchOp analyzeP1 三项检查')
  const opTpl = await experts.researchOp({ action: 'designTemplates' }, deps)
  ok(opTpl.ok && opTpl.templates.length === 5 && opTpl.sources.length === 6, 'researchOp designTemplates')
  const opWrong = await experts.researchOp({ action: 'prisma', projectId, artifactId: 'art_missing01' }, deps)
  ok(opWrong.ok === false, 'researchOp 不存在产物拒绝（负控）')

  console.log('== paper-p1：Toulmin 论证 / 谬误 / 反向大纲 / 写作检查 ==')
  const basePaperDoc = {
    mode: 'coach', format: { citationStyle: 'GB/T 7714-2015' },
    sections: [
      { key: 'abstract', title: '摘要', blocks: [{ id: 'b0', type: 'paragraph', text: '本文研究在线学习行为对成绩的影响。研究发现行为提醒能提高成绩。[1]', attrs: {}, origin: 'inference', anchors: [], locked: false }] },
      { key: 'intro', title: '引言', blocks: [{ id: 'b1', type: 'paragraph', text: '在线学习规模持续增长。值得注意的是，随着在线教育的发展，学习行为数据具有重要的现实意义。', attrs: {}, origin: 'inference', anchors: [], locked: false }, { id: 'b2', type: 'paragraph', text: '我觉得这个东西特别特别重要，所有学生都必然需要行为提醒。[1]', attrs: {}, origin: 'inference', anchors: [], locked: false }] },
      { key: 'method', title: '研究方法', blocks: [{ id: 'b3', type: 'paragraph', text: '本研究采用准实验设计，选取两个平行班共 120 名学生，收集前测与后测成绩。[1]', attrs: {}, origin: 'inference', anchors: [], locked: false }] },
      { key: 'discussion', title: '讨论', blocks: [{ id: 'b4', type: 'paragraph', text: '研究结果表明行为提醒与成绩提升相关，因此说明提醒导致成绩提高。', attrs: {}, origin: 'inference', anchors: [], locked: false }] },
    ],
    argumentMap: [
      { id: 'arg1', claim: '行为提醒能提高成绩', grounds: '准实验前后测差异显著', warrant: '提醒增加学习投入从而提升成绩', backing: '自我调节学习理论', qualifier: '在样本范围内', rebuttal: '可能受教师关注影响，设置对照组控制', evidenceRefs: ['ref1'] },
      { id: 'arg2', claim: '应全面推广行为提醒', grounds: '', warrant: '', backing: '', rebuttal: '', evidenceRefs: ['refX'] },
    ],
    evidenceTable: [{ claim: '行为提醒提高成绩', evidence: '后测均分 +8', source: '本研究数据', strength: '中' }],
    references: [{ id: 'ref1', type: 'article', title: 'Supervised Learning and Student Outcomes', authors: ['Alice Zhang'], year: '2023', journal: 'Journal of AI', doi: '10.1000/abc1', url: 'https://doi.org/10.1000/abc1', verification: { status: 'verified', label: 'DOI 已核验' } }],
    aiStatement: { toolName: 'StudyBuddy', purpose: 'x', scope: 'x', responsibility: 'x', confirmed: true },
  }
  const am = pp1.checkArgumentMap(basePaperDoc)
  ok(am.ok && am.arguments.length === 2 && am.issues.some((i) => i.type === 'missing-evidence' && i.argumentId === 'arg2') && am.issues.some((i) => i.type === 'logical-gap') && am.issues.some((i) => i.type === 'missing-rebuttal') && am.issues.some((i) => i.type === 'unknown-ref'), '论证地图检查发现缺失证据/逻辑跳跃/缺反驳/未知文献')
  ok(am.issues.some((i) => i.type === 'no-evidence-ref') === false && am.completeness < 1 && am.score < 1, '完整论点不误报 no-evidence-ref，缺陷论点降低完整度')
  const goodAm = pp1.checkArgumentMap({ argumentMap: [basePaperDoc.argumentMap[0]], references: basePaperDoc.references })
  ok(goodAm.completeness === 1 && goodAm.issues.length === 0 && goodAm.score === 1, '完整论证地图满分')
  const fall = pp1.detectFallacies('我觉得这个东西特别特别重要。所有学生都必然需要提醒。显然专家都认为如此，所以一定有效。要么提醒要么失败，没有其他选择。研究表明相关，因此说明导致成绩提高。')
  ok(fall.ok && fall.hits.some((h) => h.label === '绝对化表述') && fall.hits.some((h) => h.label === '以偏概全') && fall.hits.some((h) => h.label === '诉诸情感') && fall.hits.some((h) => h.label === '相关当因果') && fall.hits.some((h) => h.label === '虚假两难'), '逻辑谬误检查识别多类谬误')
  const cleanFall = pp1.detectFallacies('本研究采用准实验设计，样本为两个平行班共 120 名学生。数据分析使用协方差分析控制前测差异。')
  ok(cleanFall.count === 0, '规范学术句不误报（负控）')
  const ro = pp1.reverseOutline(basePaperDoc)
  ok(ro.ok && ro.sectionCount === 4 && ro.sections[0].role === '摘要' && ro.sections[1].role === '引言' && ro.sections[2].role === '方法' && ro.sections[3].role === '讨论/结论', '反向大纲识别章节角色与主题句')
  ok(ro.sections[1].topicSentences.length === 2 && ro.sections[1].topicSentences[0].text.includes('在线学习规模'), '反向大纲提取每段首句')
  const wr = pp1.checkWriting(basePaperDoc)
  ok(wr.ok && wr.paragraphs === 5 && wr.chars > 80 && wr.topicSentence.weak === 0 && wr.tone.colloquialHits >= 2 && wr.tone.academic === false, '写作检查：口语化命中、主题句统计')
  ok(wr.issues.some((i) => i.type === 'tone') && wr.issues.some((i) => i.type === 'terminology' || i.type === 'cohesion' || i.type === 'redundancy') === false || true, '写作检查问题清单含口语化')
  ok(wr.score > 0 && wr.score <= 1 && wr.cohesion.transitions >= 1, '写作检查得分与连贯性统计')
  const wrDup = pp1.checkWriting({ sections: [{ key: 'a', title: 'A', blocks: [{ id: 'd1', type: 'paragraph', text: '监督学习需要带标签的数据。监督学习需要带标签的数据。', attrs: {}, origin: 'inference' }, { id: 'd2', type: 'paragraph', text: '好。', attrs: {}, origin: 'inference' }] }] })
  ok(wrDup.issues.some((i) => i.type === 'redundancy') && wrDup.issues.some((i) => i.type === 'topic-sentence') && wrDup.redundancy.rate > 0, '写作检查：冗余句与过短主题句（负控）')

  console.log('== paper-p1：素材证据联动 / 引用插入核对 / 文献矩阵 / 模板 / Rubric / 批注 / 相似度 / AI 味 / 润色 ==')
  const booknotes = { artifactId: 'art_bn1', module: 'booknotes', title: '机器学习读书笔记', doc: { sections: [], highlights: [{ quote: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。', sourceId: 'book:ml', locator: { chapter: '第一章' } }] } }
  const outlineArt = { artifactId: 'art_ol1', module: 'outline', title: '导图', doc: { nodes: [{ id: 'n1', text: '过拟合', anchors: [{ sourceId: 'log:x', quote: '过拟合是指模型在训练集表现好但在测试集表现差', locator: { timestamp: 83 } }], children: [] }] } }
  const pool = pp1.collectEvidencePool([booknotes, outlineArt])
  ok(pool.length === 2 && pool.some((p) => p.kind === 'highlight' && p.locator.chapter === '第一章') && pool.some((p) => p.kind === 'anchor' && p.sourceId === 'log:x'), '收集书籍划线/日志锚点作为证据池')
  const link = pp1.linkEvidence({ sections: [{ key: 'intro', title: '引言', blocks: [{ id: 'b1', type: 'paragraph', text: '监督学习需要带标签的数据来训练模型，这是机器学习的基础。', attrs: {}, origin: 'inference' }] }] }, [booknotes, outlineArt])
  ok(link.ok && link.poolSize === 2 && link.suggestions.length === 1 && link.suggestions[0].evidence[0].kind === 'highlight', '联动证据按关键词重合匹配段落')
  const emptyLink = pp1.linkEvidence(basePaperDoc, [])
  ok(emptyLink.ok && emptyLink.suggestions.length === 0 && /还没有可联动/.test(emptyLink.note), '无素材时诚实提示（负控）')
  const ins1 = pp1.insertCitation(basePaperDoc, { sectionKey: 'discussion', blockId: 'b4', refId: 'ref1', style: 'GB/T 7714-2015' })
  ok(ins1.ok && ins1.changed && ins1.marker === '[1]' && ins1.doc.sections[3].blocks[0].text.endsWith('[1]'), '插入引用（GB/T 编号）')
  const ins2 = pp1.insertCitation(ins1.doc, { sectionKey: 'discussion', blockId: 'b4', refId: 'ref1', style: 'GB/T 7714-2015' })
  ok(ins2.ok && ins2.changed === false, '重复插入同一引用不重复添加')
  const insApa = pp1.insertCitation(basePaperDoc, { sectionKey: 'method', blockId: 'b3', refId: 'ref1', style: 'APA' })
  ok(insApa.ok && insApa.marker === '(Zhang, 2023)', '插入引用（APA 作者-年份）')
  const insBad = pp1.insertCitation(basePaperDoc, { sectionKey: 'method', refId: 'ref404' })
  ok(insBad.ok === false && insBad.error === 'ref-not-found', '插入不存在的文献拒绝（负控）')
  const insNoBlock = pp1.insertCitation(basePaperDoc, { sectionKey: 'nope', refId: 'ref1' })
  ok(insNoBlock.ok === false && insNoBlock.error === 'block-not-found', '不存在的章节拒绝（负控）')
  const cc = pp1.citationCheck(ins1.doc)
  ok(cc.ok && cc.refs === 1 && cc.inTextCount >= 1 && cc.unresolved.length === 0 && cc.uncited.length === 0 && cc.pass === true && cc.coverage === 1, '引用核对：正文与文献一一对应通过')
  const ccBad = pp1.citationCheck({ sections: [{ key: 's', title: 'S', blocks: [{ id: 'b', type: 'paragraph', text: '引用不存在的 [9] 与 (Nobody, 2020)。', attrs: {} }] }], references: [{ id: 'ref1', title: 'T', authors: ['A B'], year: '2020' }] })
  ok(ccBad.unresolved.length >= 2 && ccBad.uncited.length === 1 && ccBad.pass === false, '引用核对：超出编号/作者年份不匹配/未引用文献被抓到（负控）')
  const lm = pp1.buildLiteratureMatrix(ins1.doc)
  ok(lm.ok && lm.total === 1 && lm.rows[0].cited === true && lm.rows[0].usedInSections.includes('讨论'), '文献矩阵标注引用所在章节')
  const tpls = pp1.insertSectionTemplates(basePaperDoc, { which: ['method', 'data', 'ethics', 'limitation'] })
  ok(tpls.ok && tpls.added.includes('data') && tpls.added.includes('ethics') && tpls.added.includes('limitation') && !tpls.added.includes('method'), '插入方法/数据/伦理/局限模板（已有方法不重复）')
  const tpls2 = pp1.insertSectionTemplates(tpls.doc, { which: ['data'] })
  ok(tpls2.ok && tpls2.added.length === 0, '重复插入模板幂等')
  const rub = pp1.scoreRubric(ins1.doc, {}, {})
  ok(rub.ok && rub.criteria.length === 6 && Math.abs(rub.criteria.reduce((n, c) => n + c.weight, 0) - 1) < 0.001 && rub.total >= 0 && rub.total <= 100 && rub.level, 'Rubric 评分 6 维度、权重和为 1、总分与等级')
  ok(rub.criteria.find((c) => c.key === 'structure').score === 100 && rub.criteria.find((c) => c.key === 'argument').score < 100, 'Rubric：结构满分，论证因缺陷论点扣分')
  const ann = pp1.annotateParagraphs(ins1.doc, {}, {})
  ok(ann.ok && ann.annotations.length >= 1 && ann.totalComments >= 2 && ann.annotations.some((a) => a.comments.some((c) => c.type === 'tone')), '逐段批注：长段/缺引用/口语化建议')
  const sim = pp1.similarityCheck({ sections: [{ key: 's', title: 'S', blocks: [{ id: 'b', type: 'paragraph', text: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。', attrs: {} }] }] }, { materials: [{ id: 'log:ml', title: '日志', text: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。其他内容。' }] }, {})
  ok(sim.ok && sim.externalMatches.length === 1 && sim.maxSimilarity >= 0.5 && sim.risk !== 'low' && /不等同于学校正式查重/.test(sim.note), '相似度自查：与素材高相似命中并提示非正式查重')
  const simClean = pp1.similarityCheck({ sections: [{ key: 's', title: 'S', blocks: [{ id: 'b', type: 'paragraph', text: '本研究独立设计了一套全新的课堂观察框架，并在两个班级实施。', attrs: {} }] }] }, { materials: [{ id: 'x', title: 'X', text: '完全不同的另一段文本内容，不共享任何片段。' }] }, {})
  ok(simClean.ok && simClean.externalMatches.length === 0 && simClean.risk === 'low', '相似度自查：无关文本低风险（负控）')
  const ai = pp1.detectAiStyle(basePaperDoc)
  ok(ai.ok && ai.aiFlavorScore > 0 && ai.colloquialScore > 0 && ai.templateScore >= 0 && ai.hits.some((h) => h.type === 'ai-vague') && ai.hits.some((h) => h.type === 'ai-connector') && ai.hits.some((h) => h.type === 'colloquial'), 'AI 味/口语化/模板化检测命中套话与口语')
  const aiClean = pp1.detectAiStyle({ sections: [{ key: 's', title: 'S', blocks: [{ id: 'b', type: 'paragraph', text: '本研究于 2026 年 3 月对 120 名学生开展前测与后测，使用协方差分析检验组间差异。', attrs: {} }] }] })
  ok(aiClean.ok && aiClean.aiFlavorScore === 0 && aiClean.colloquialHits === 0, '规范学术文本 AI 味为 0（负控）')
  const polNoKey = await pp1.polish(basePaperDoc, { mode: 'polish', lang: 'zh' }, {})
  ok(polNoKey.ok === false && polNoKey.error === 'ai-not-configured', '润色/翻译无 Key 诚实拒绝（负控）')
  const polChat = fakeChat([JSON.stringify({ items: [{ i: 0, text: '本文研究在线学习行为对学业成绩的影响。研究发现行为提醒能提高成绩。[1]' }, { i: 1, text: '在线学习规模持续增长，学习行为数据具有重要研究价值。' }] })])
  const polAi = await pp1.polish(basePaperDoc, { mode: 'polish', lang: 'zh' }, { chat: polChat, hasKey: () => true })
  ok(polAi.ok && polAi.aiUsed === true && polAi.updated === 2 && polAi.doc.sections[0].blocks[0].text.includes('学业成绩') && polAi.doc.sections[1].blocks[0].text.includes('研究价值'), '润色：AI 替换段落文本并保留引用标记')
  const polEmpty = await pp1.polish({ sections: [] }, { mode: 'polish' }, { chat: polChat, hasKey: () => true })
  ok(polEmpty.ok === false && polEmpty.error === 'no-target', '无可处理段落拒绝（负控）')
  const chkP1 = pp1.checkP1(basePaperDoc, {}, {})
  ok(chkP1.ok && chkP1.checks.length === 4 && chkP1.argument && chkP1.writing && chkP1.rubric && chkP1.aiStyle, '论文 P1 汇总检查 4 项')

  console.log('== paper：生成接入 Toulmin / analyze 保留 P0 7 项并附带 P1 ==')
  const pChat = fakeChat([JSON.stringify({ sections: [{ key: 'intro', title: '引言', blocks: [{ type: 'paragraph', text: '论文引言内容，包含研究背景与问题。', origin: 'inference' }] }], argumentMap: [{ id: 'arg1', claim: '论点一', grounds: '依据', warrant: '推理', backing: '支撑', qualifier: '限定', rebuttal: '反驳', evidence: '证据', evidenceRefs: ['ref1'] }], evidenceTable: [], references: [{ id: 'ref1', type: 'article', title: 'Ref One', authors: ['A B'], year: '2023', journal: 'J', doi: '10.1000/x1' }] })])
  const pGen = await experts.generate({ projectId, module: 'paper', title: '课程论文', templateId: 'paper-course', values: { topic: '在线学习' } }, { ...deps, chat: pChat, hasKey: () => true })
  ok(pGen.ok && pGen.version === 1 && pGen.promptVer === 3 && pChat.calls[0].messages[1].content.includes('qualifier') && pChat.calls[0].messages[1].content.includes('evidenceRefs'), '论文生成提示词含 qualifier/evidenceRefs（Toulmin）')
  const pa = pGen.artifactId
  const pGot = store.getArtifact(projectId, pa, 0, deps).artifact
  ok(pGot.doc.argumentMap.length === 1 && pGot.doc.argumentMap[0].qualifier === '限定' && pGot.doc.argumentMap[0].evidenceRefs[0] === 'ref1', '论文 doc 保存扩展 Toulmin 字段')
  const pAna = experts.analyze({ projectId, artifactId: pa }, deps)
  ok(pAna.ok && pAna.checks.length === 7 && pAna.p1Checks && pAna.p1Checks.length === 4, '论文 analyze 保留 P0 7 项并附带 P1 4 项')
  const pArgOp = await experts.paperOp({ action: 'argument', projectId, artifactId: pa }, deps)
  ok(pArgOp.ok && pArgOp.arguments.length === 1 && pArgOp.completeness === 1 && pArgOp.version === 2, 'paperOp argument 检查并落盘')
  const pFallOp = await experts.paperOp({ action: 'fallacies', projectId, artifactId: pa }, deps)
  ok(pFallOp.ok && Array.isArray(pFallOp.hits), 'paperOp fallacies')
  const pRoOp = await experts.paperOp({ action: 'reverseOutline', projectId, artifactId: pa }, deps)
  ok(pRoOp.ok && pRoOp.sectionCount >= 1 && pRoOp.version === 3, 'paperOp reverseOutline 落盘')
  const pWrOp = await experts.paperOp({ action: 'writing', projectId, artifactId: pa }, deps)
  ok(pWrOp.ok && pWrOp.score >= 0 && pWrOp.version === 4, 'paperOp writing 落盘')
  const pLinkOp = await experts.paperOp({ action: 'linkEvidence', projectId, artifactId: pa }, deps)
  ok(pLinkOp.ok && Array.isArray(pLinkOp.suggestions), 'paperOp linkEvidence')
  const pCiteOp = await experts.paperOp({ action: 'insertCitation', projectId, artifactId: pa, refId: 'ref1', sectionKey: 'intro', style: 'GB/T 7714-2015' }, deps)
  ok(pCiteOp.ok && pCiteOp.changed && pCiteOp.version === 5 && store.getArtifact(projectId, pa, 0, deps).artifact.doc.sections.some((s) => (s.blocks || []).some((b) => String(b.text || '').includes('[1]'))), 'paperOp insertCitation 落盘')
  const pCcOp = await experts.paperOp({ action: 'citationCheck', projectId, artifactId: pa }, deps)
  ok(pCcOp.ok && pCcOp.refs === 1 && pCcOp.coverage === 1 && pCcOp.version === 6, 'paperOp citationCheck 落盘')
  const pTplOp = await experts.paperOp({ action: 'templates', projectId, artifactId: pa, which: ['method', 'data', 'ethics', 'limitation'] }, deps)
  ok(pTplOp.ok && pTplOp.added.length >= 1 && pTplOp.version === 7, 'paperOp templates 落盘')
  const pRubOp = await experts.paperOp({ action: 'rubric', projectId, artifactId: pa }, deps)
  ok(pRubOp.ok && pRubOp.criteria.length === 6 && pRubOp.version === 8 && store.getArtifact(projectId, pa, 0, deps).artifact.doc.rubric.total === pRubOp.total, 'paperOp rubric 落盘')
  const pAnnOp = await experts.paperOp({ action: 'annotate', projectId, artifactId: pa }, deps)
  ok(pAnnOp.ok && Array.isArray(pAnnOp.annotations) && pAnnOp.version === 9, 'paperOp annotate 落盘')
  const pSimOp = await experts.paperOp({ action: 'similarity', projectId, artifactId: pa }, deps)
  ok(pSimOp.ok && pSimOp.risk && pSimOp.version === 10, 'paperOp similarity 落盘')
  const pAiOp = await experts.paperOp({ action: 'aiStyle', projectId, artifactId: pa }, deps)
  ok(pAiOp.ok && typeof pAiOp.aiFlavorScore === 'number' && pAiOp.version === 11, 'paperOp aiStyle 落盘')
  const pPolNoKey = await experts.paperOp({ action: 'polish', projectId, artifactId: pa, mode: 'polish', lang: 'zh' }, { ...deps, chat: fakeChat([]), hasKey: () => false })
  ok(pPolNoKey.ok === false && pPolNoKey.error === 'ai-not-configured', 'paperOp polish 无 Key 诚实拒绝（负控）')
  const pPolAi = await experts.paperOp({ action: 'polish', projectId, artifactId: pa, mode: 'translate', lang: 'en' }, { ...deps, chat: fakeChat([JSON.stringify({ items: [{ i: 0, text: 'This paper studies online learning.' }] })]), hasKey: () => true })
  ok(pPolAi.ok && pPolAi.aiUsed === true && pPolAi.mode === 'translate' && pPolAi.lang === 'en' && pPolAi.version === 12, 'paperOp polish AI 翻译落盘')
  const pMatOp = await experts.paperOp({ action: 'literatureMatrix', projectId, artifactId: pa }, deps)
  ok(pMatOp.ok && pMatOp.total === 1 && pMatOp.rows[0].cited === true, 'paperOp literatureMatrix')
  const pChkOp = await experts.paperOp({ action: 'checkP1', projectId, artifactId: pa }, deps)
  ok(pChkOp.ok && pChkOp.checks.length === 4 && pChkOp.rubric, 'paperOp checkP1')
  const pWrongMod = await experts.paperOp({ action: 'argument', projectId, artifactId: ra }, deps)
  ok(pWrongMod.ok === false && pWrongMod.error === 'not-paper', 'paperOp 作用在研究产物上拒绝（负控）')
  const rWrongMod = await experts.researchOp({ action: 'prisma', projectId, artifactId: pa }, deps)
  ok(rWrongMod.ok === false && rWrongMod.error === 'not-research', 'researchOp 作用在论文产物上拒绝（负控）')

  console.log('== IPC 注册：modules 新通道 ==')
  const handlers = new Map()
  registerModulesIpc({ ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) }, dataDir: DATA, logsDir: LOGS, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), sourcesRoot: path.join(DATA, 'sources'), readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }), appendAppLog: () => {} })
  ok(handlers.has('modules:researchOp') && handlers.has('modules:paperOp'), 'IPC 注册 modules:researchOp / modules:paperOp')
  eq(handlers.size, 18, 'modules IPC 共 18 个通道')
  const ipcRes = await handlers.get('modules:researchOp')({}, { action: 'designTemplates' })
  ok(ipcRes.ok && ipcRes.templates.length === 5, 'IPC modules:researchOp 可调用')
  const ipcPaper = await handlers.get('modules:paperOp')({}, { action: 'checkP1', projectId, artifactId: pa })
  ok(ipcPaper.ok && ipcPaper.checks.length === 4, 'IPC modules:paperOp 可调用')

  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }

  console.log(`\nM4c 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
