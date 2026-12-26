'use strict'

// M3b 离线单测（第071轮）：课件 / 演示 / 研究 / 论文 P0 + 引文核验 + 初稿声明 + 盲审 + LaTeX 导出
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const experts = require(path.join(APP, 'core', 'experts', 'index.js'))
const courseware = require(path.join(APP, 'core', 'experts', 'courseware.js'))
const slides = require(path.join(APP, 'core', 'experts', 'slides.js'))
const research = require(path.join(APP, 'core', 'experts', 'research.js'))
const paper = require(path.join(APP, 'core', 'experts', 'paper.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const templates = require(path.join(APP, 'core', 'templates', 'store.js'))
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const renderLatex = require(path.join(APP, 'core', 'artifacts', 'render-latex.js'))
const expertCore = require(path.join(APP, 'core', 'expert.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m3b-'))
const DATA = path.join(ROOT, 'data')
const LOGS = path.join(DATA, 'log')
fs.mkdirSync(LOGS, { recursive: true })
fs.writeFileSync(path.join(LOGS, '教育技术.md'), [
  '# 教育技术基础',
  '',
  '- 类型：课程笔记',
  '- 时长：02:00',
  '- 转写段数：2',
  '',
  '## 转写稿',
  '',
  '- [00:10] 教学设计需要先明确学习目标，再安排教学活动与评价。',
  '- [00:50] 形成性评价用于在学习过程中及时反馈并调整教学。',
  '',
  '<!-- @@TRANSCRIPT-END@@ -->',
  '',
].join('\n'), 'utf8')

const deps = {
  dataDir: DATA,
  logsDir: LOGS,
  projectsRoot: path.join(DATA, 'projects'),
  exportsDir: path.join(DATA, 'exports'),
  sourcesRoot: path.join(DATA, 'sources'),
  readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }),
  log: () => {},
}

function fakeChat(responses) {
  const calls = []
  const fn = async (payload) => {
    calls.push(payload)
    const next = responses.length ? responses.shift() : '{"error":"no-more-responses"}'
    if (typeof next === 'function') return next(payload)
    if (next instanceof Error) throw next
    return { ok: true, reply: next }
  }
  fn.calls = calls
  return fn
}
function jsonRes(obj, status = 200) {
  const s = status || 200
  return { ok: s >= 200 && s < 300, status: s, json: async () => obj, text: async () => JSON.stringify(obj) }
}
function mockFetch(map) {
  const calls = []
  const fn = async (url) => {
    calls.push(String(url))
    for (const [k, v] of Object.entries(map)) {
      if (String(url).includes(k)) {
        if (v instanceof Error) throw v
        return v
      }
    }
    return jsonRes({}, 404)
  }
  fn.calls = calls
  return fn
}

async function main() {
  console.log('== 模板基数 ==')
  eq(templates.listTemplates({ module: 'courseware' }, deps).templates.filter((t) => t.builtin).length, 8, '内置教学模型模板 8 个')
  eq(templates.listTemplates({ module: 'slides' }, deps).templates.filter((t) => t.builtin).length, 8, '内置演示叙事模板 8 个')
  eq(templates.listTemplates({ module: 'paper' }, deps).templates.filter((t) => t.builtin).length, 8, '内置论文体裁模板 8 个')

  const pr = projects.createProject({ name: '教育技术课程', type: 'course' }, deps)
  const projectId = pr.project.id
  projects.attachSource(projectId, 'log:教育技术.md', deps)

  console.log('== 教学课件 P0：8 教学模式 / 质量检查 ==')
  const cwJson = {
    objectives: ['能解释教学设计的基本流程', '能分析形成性评价的作用'],
    pages: [
      { key: 'summary', title: '总结与迁移', layout: 'summary', blocks: [{ type: 'bullets', text: '教学设计先定目标再排活动\n形成性评价用于及时反馈', origin: 'source', quote: '教学设计需要先明确学习目标，再安排教学活动与评价。' }], notes: '回顾目标与评价对齐', minutes: 5 },
      { key: 'bridge', title: '导入：一节课为什么需要设计', layout: 'cover', blocks: [{ type: 'paragraph', text: '从真实课堂问题出发，引出教学设计。', origin: 'inference' }], notes: '用提问引发兴趣', minutes: 5 },
      { key: 'objective', title: '学习目标', layout: 'content', blocks: [{ type: 'bullets', text: '能解释教学设计流程\n能分析形成性评价作用', origin: 'inference' }], notes: '说明 Bloom 动词目标', minutes: 5 },
      { key: 'pre', title: '前测', layout: 'quiz', blocks: [{ type: 'quiz', text: '教学设计的第一步是什么？', attrs: { options: ['排活动', '定目标', '写板书'], answer: 'B', explanation: '先明确学习目标。' }, origin: 'inference' }], notes: '诊断已有基础', minutes: 5 },
      { key: 'participatory', title: '参与式学习', layout: 'activity', blocks: [{ type: 'paragraph', text: '小组为一个主题设计目标—活动—评价。', origin: 'inference' }], notes: '巡视指导', minutes: 15 },
      { key: 'post', title: '后测', layout: 'feedback', blocks: [{ type: 'paragraph', text: '参考答案：定目标→排活动→评价；形成性评价在学习过程中反馈。', origin: 'source', quote: '形成性评价用于在学习过程中及时反馈并调整教学。' }], notes: '讲解易错点', minutes: 5 },
    ],
    interactions: [{ type: 'quiz', pageKey: 'post', prompt: '形成性评价的作用是什么？', options: ['期末打分', '学习过程中及时反馈', '排座位'], answer: 'B', explanation: '形成性评价用于及时反馈并调整教学。' }],
  }
  const chat1 = fakeChat([JSON.stringify(cwJson)])
  deps.chat = chat1
  deps.hasKey = () => true
  const gCw = await experts.generate({ projectId, module: 'courseware', title: '教学设计 BOPPPS', templateId: 'courseware-boppps' }, deps)
  ok(gCw.ok, '课件结构化生成成功')
  eq(gCw.artifact.doc.pages.map((p) => p.key).join('|'), 'bridge|objective|pre|participatory|post|summary', 'BOPPPS 页面按模板 blueprint 顺序排列')
  eq(gCw.artifact.doc.pages.length, 6, 'BOPPPS 六段页面完整')
  eq(gCw.artifact.doc.objectives.length, 2, '学习目标已保留')
  ok(gCw.artifact.doc.pages[5].blocks[0].anchors.length === 1 && gCw.artifact.doc.pages[5].blocks[0].anchors[0].verified, '课件原文引用锚点核验通过')
  ok(chat1.calls[0].messages.some((m) => /BOPPPS|导入|参与式学习/.test(m.content || '')), 'BOPPPS 模板提示词已注入')
  const cwCheck = experts.analyze({ projectId, artifactId: gCw.artifactId }, deps)
  ok(cwCheck.ok && cwCheck.module === 'courseware' && cwCheck.checks.length === 6, '课件质量检查 6 项')
  ok(cwCheck.checks.every((c) => c.passed), '合规课件 6 项检查全部通过：' + cwCheck.checks.filter((c) => !c.passed).map((c) => c.id + ':' + c.detail).join(' / '))
  eq(cwCheck.estimatedMinutes, 40, '课件时长估计 40 分钟')
  // 负控：溢出 / 缺答案 / 难度
  const badCw = JSON.parse(JSON.stringify(gCw.artifact))
  badCw.doc.pages[1].blocks.push({ type: 'paragraph', text: '超长'.repeat(600), attrs: {}, origin: 'inference', anchors: [] })
  badCw.doc.pages[2].blocks.push({ type: 'quiz', text: '没有答案的题', attrs: { options: ['A', 'B'] }, origin: 'inference', anchors: [] })
  const cwBad = courseware.checkCourseware(badCw)
  ok(cwBad.checks.find((c) => c.id === 'overflow').passed === false, '负控：课件页面超预算被溢出检查抓到')
  ok(cwBad.checks.find((c) => c.id === 'answer-completeness').passed === false, '负控：缺答案/解析题目被答案完整性检查抓到')
  ok(cwBad.score < 1 && cwBad.issues.length >= 2, '负控：问题清单与得分下降')
  // 5E 模板切换
  const chat5e = fakeChat([JSON.stringify({ objectives: ['能通过探究归纳概念'], pages: [{ key: 'engage', title: '吸引：真实情境', layout: 'cover', blocks: [{ type: 'paragraph', text: '情境引入。', origin: 'inference' }], minutes: 5 }, { key: 'explore', title: '探究活动', layout: 'activity', blocks: [{ type: 'paragraph', text: '学生动手探究。', origin: 'inference' }], minutes: 10 }, { key: 'explain', title: '解释概念', layout: 'content', blocks: [{ type: 'paragraph', text: '概念澄清。', origin: 'inference' }], minutes: 10 }, { key: 'elaborate', title: '迁移应用', layout: 'activity', blocks: [{ type: 'paragraph', text: '新情境应用。', origin: 'inference' }], minutes: 10 }, { key: 'evaluate', title: '评价', layout: 'quiz', blocks: [{ type: 'quiz', text: '概念检查', attrs: { options: ['A', 'B'], answer: 'A', explanation: '解析' }, origin: 'inference' }], minutes: 5 }] })])
  deps.chat = chat5e
  const g5e = await experts.generate({ projectId, module: 'courseware', title: '5E 探究课', templateId: 'courseware-5e' }, deps)
  ok(g5e.ok && g5e.artifact.doc.pages.map((p) => p.key).join('|') === 'engage|explore|explain|elaborate|evaluate', '5E 模板生成结构不同（吸引→探究→解释→迁移→评价）')
  ok(g5e.artifact.doc.pages[0].title !== gCw.artifact.doc.pages[0].title, '不同教学模式结构明显不同')

  console.log('== 演示文稿 P0：8 叙事模板 / 溢出 / 对比度 / 字号 / 一致性 / alt ==')
  const slJson = {
    theme: { palette: 'dark', titleSize: 32, bodySize: 20 },
    slides: [
      { key: 'cover', layout: 'cover', title: '毕业答辩：在线学习行为分析', blocks: [{ type: 'paragraph', text: '汇报人：作者', origin: 'inference' }], notes: '自我介绍', minutes: 1 },
      { key: 'background', layout: 'bullets', title: '研究背景与问题', blocks: [{ type: 'bullets', text: '在线学习规模持续增长\n学习行为数据未被充分利用\n研究问题：哪些行为预测成绩？', origin: 'inference' }, { type: 'image', text: '图 1 研究框架', attrs: { alt: '研究框架示意图', caption: '图 1 研究框架' }, origin: 'inference' }], notes: '讲清研究问题', minutes: 2 },
      { key: 'method', layout: 'bullets', title: '方法与设计', blocks: [{ type: 'bullets', text: '样本：某高校 320 名学生\n方法：行为日志 + 回归分析\n伦理：匿名化处理', origin: 'inference' }], notes: '说明方法', minutes: 2 },
      { key: 'results', layout: 'table', title: '主要结果', blocks: [{ type: 'table', text: '行为指标与成绩关系', attrs: { rows: [['指标', '相关系数'], ['视频完成率', '0.62'], ['讨论参与', '0.48']] }, origin: 'inference' }], notes: '强调完成率相关最高', minutes: 3 },
      { key: 'innovation', layout: 'bullets', title: '创新点', blocks: [{ type: 'bullets', text: '细粒度行为指标\n可解释模型\n教学干预建议', origin: 'inference' }], notes: '讲创新', minutes: 2 },
      { key: 'limitation', layout: 'bullets', title: '不足与展望', blocks: [{ type: 'bullets', text: '样本仅一所高校\n未纳入课程难度\n未来做跨校验证', origin: 'inference' }], notes: '诚实说明局限', minutes: 2 },
      { key: 'thanks', layout: 'ending', title: '致谢与问答', blocks: [{ type: 'paragraph', text: '谢谢各位老师，请批评指正。', origin: 'inference' }], notes: '等待提问', minutes: 1 },
    ],
  }
  const chatSl = fakeChat([JSON.stringify(slJson)])
  deps.chat = chatSl
  const gSl = await experts.generate({ projectId, module: 'slides', title: '答辩汇报', templateId: 'slides-defense' }, deps)
  ok(gSl.ok, '演示文稿结构化生成成功')
  eq(gSl.artifact.doc.slides.map((s) => s.key).join('|'), 'cover|background|method|results|innovation|limitation|thanks', '答辩叙事模板顺序一致')
  ok(gSl.artifact.doc.theme.palette === 'dark' && gSl.artifact.doc.theme.titleSize === 32, '主题配色与字号已保留')
  const slCheck = experts.analyze({ projectId, artifactId: gSl.artifactId }, deps)
  ok(slCheck.ok && slCheck.checks.length === 5, '演示质量检查 5 项')
  ok(slCheck.checks.find((c) => c.id === 'overflow').passed && slCheck.checks.find((c) => c.id === 'contrast').passed && slCheck.checks.find((c) => c.id === 'font-size').passed && slCheck.checks.find((c) => c.id === 'consistency').passed && slCheck.checks.find((c) => c.id === 'alt-text').passed, '合规演示 5 项检查全部通过：' + slCheck.checks.filter((c) => !c.passed).map((c) => c.id + ':' + c.detail).join(' / '))
  // 负控：缺 alt / 低对比度 / 小字号 / 溢出
  const badSl = JSON.parse(JSON.stringify(gSl.artifact))
  badSl.doc.slides[1].blocks.push({ type: 'image', text: '无 alt 图', attrs: {}, origin: 'inference', anchors: [] })
  badSl.doc.theme = { palette: 'dark', titleSize: 20, bodySize: 12, colors: { bg: '#111111', fg: '#222222', accent: '#333333' } }
  badSl.doc.slides[2].blocks.push({ type: 'bullets', text: '一条\n二条\n三条\n四条\n五条\n六条\n七条\n' + '超长'.repeat(260), attrs: {}, origin: 'inference', anchors: [] })
  const slBad = slides.checkSlides(badSl)
  ok(slBad.checks.find((c) => c.id === 'alt-text').passed === false, '负控：缺 alt 图片被检查抓到')
  ok(slBad.checks.find((c) => c.id === 'contrast').passed === false, '负控：低对比度被 WCAG 检查抓到')
  ok(slBad.checks.find((c) => c.id === 'font-size').passed === false, '负控：字号过小被检查抓到')
  ok(slBad.checks.find((c) => c.id === 'overflow').passed === false, '负控：要点过多/过长被溢出检查抓到')
  // 对比度数值
  ok(slides.contrastRatio('#ffffff', '#000000') === 21, 'WCAG 黑白对比度 21:1')
  // 叙事模板切换：课堂讲授
  const chatLec = fakeChat([JSON.stringify({ theme: { palette: 'light', titleSize: 30, bodySize: 20 }, slides: [{ key: 'cover', layout: 'cover', title: '课堂讲授：在线学习', blocks: [], notes: '导入', minutes: 1 }, { key: 'hook', layout: 'bullets', title: '导入问题', blocks: [{ type: 'bullets', text: '你每天在线学习多久？', origin: 'inference' }], notes: '互动', minutes: 1 }, { key: 'concepts', layout: 'bullets', title: '核心概念', blocks: [{ type: 'bullets', text: '学习行为\n形成性评价', origin: 'inference' }], notes: '讲解', minutes: 3 }, { key: 'examples', layout: 'bullets', title: '例证', blocks: [{ type: 'bullets', text: '案例：视频完成率', origin: 'inference' }], notes: '举例', minutes: 3 }, { key: 'practice', layout: 'bullets', title: '课堂练习', blocks: [{ type: 'bullets', text: '讨论：如何提高完成率', origin: 'inference' }], notes: '练习', minutes: 3 }, { key: 'summary', layout: 'summary', title: '小结', blocks: [{ type: 'bullets', text: '回顾要点', origin: 'inference' }], notes: '总结', minutes: 2 }] })])
  deps.chat = chatLec
  const gLec = await experts.generate({ projectId, module: 'slides', title: '课堂讲授版', templateId: 'slides-lecture' }, deps)
  ok(gLec.ok && gLec.artifact.doc.slides.map((s) => s.key).join('|') === 'cover|hook|concepts|examples|practice|summary', '课堂讲授叙事模板结构与答辩版不同')
  ok(chatLec.calls[0].messages.some((m) => /课堂讲授|导入|核心概念/.test(m.content || '')), '演示模板提示词已注入')

  console.log('== 学术研究 P0：证据/推断/争议 / 真实 DOI/URL / 引文核验 / 不编造文献 ==')
  const rsJson = {
    sections: [
      { key: 'population', title: 'P 人群', blocks: [{ type: 'paragraph', text: '研究对象为本科在线学习者。', origin: 'source', quote: '教学设计需要先明确学习目标' }] },
      { key: 'intervention', title: 'I 干预', blocks: [{ type: 'paragraph', text: '形成性评价干预。', origin: 'source', quote: '形成性评价用于在学习过程中及时反馈并调整教学。' }] },
      { key: 'comparison', title: 'C 对照', blocks: [{ type: 'paragraph', text: '常规期末评价。', origin: 'inference' }] },
      { key: 'outcome', title: 'O 结局', blocks: [{ type: 'paragraph', text: '学习投入与成绩。', origin: 'inference' }] },
      { title: '争议与分歧', blocks: [{ type: 'paragraph', text: '部分研究认为效果有限，证据尚存争议。', origin: 'inference' }] },
    ],
    evidenceMatrix: [
      { claim: '形成性评价提升学习投入', stance: 'evidence', sources: ['ref1'], note: '实验研究支持' },
      { claim: '对成绩的长期影响', stance: 'controversy', sources: ['ref2'], note: '研究结论不一致' },
      { claim: '跨学科适用性需进一步验证', stance: 'inference', sources: ['ref3'], note: '推断' },
      { claim: '引用不存在文献的行', stance: 'evidence', sources: ['ref999'], note: '负控' },
    ],
    references: [
      { id: 'ref1', type: 'article', title: '深度学习在教育中的应用研究', authors: ['张三', '李四'], year: '2024', journal: '教育技术研究', doi: 'https://doi.org/10.1000/xyz123' },
      { id: 'ref2', type: 'article', title: 'Formative Assessment and Learning Outcomes', authors: ['Smith J.'], year: '2022', journal: 'Journal of Educational Research', url: 'https://example.org/paper/formative' },
      { id: 'ref3', type: 'book', title: '没有可核验标识的文献', authors: ['王五'], year: '2020', publisher: '某出版社' },
    ],
  }
  const chatRs = fakeChat([JSON.stringify(rsJson)])
  deps.chat = chatRs
  const gRs = await experts.generate({ projectId, module: 'research', title: '形成性评价研究', templateId: 'research-pico' }, deps)
  ok(gRs.ok, '研究报告结构化生成成功')
  eq(gRs.artifact.doc.sections.map((s) => s.key).slice(0, 4).join('|'), 'population|intervention|comparison|outcome', '研究设计模板章节顺序一致')
  eq(gRs.artifact.doc.references[0].doi, '10.1000/xyz123', 'DOI 前缀已规范化')
  const unverRef = gRs.artifact.doc.references[2]
  ok(unverRef.verification && unverRef.verification.status === 'unverifiable' && unverRef.note.includes('待核实'), '负控：无 DOI/URL 的文献自动标「待核实」而非已核实')
  const stances = gRs.artifact.doc.evidenceMatrix.map((r) => r.stance).join(',')
  ok(stances.includes('evidence') && stances.includes('controversy') && stances.includes('inference'), '证据矩阵区分证据/争议/推断')
  ok(gRs.artifact.doc.evidenceMatrix[0].stanceLabel === '证据' && gRs.artifact.doc.evidenceMatrix[1].stanceLabel === '争议', '立场中文标签正确')
  ok(gRs.artifact.doc.evidenceMatrix[3].unknownSources.includes('ref999') && gRs.artifact.doc.evidenceMatrix[3].sources.length === 0, '负控：引用不存在的文献编号被识别')
  const anRs0 = experts.analyze({ projectId, artifactId: gRs.artifactId }, deps)
  ok(anRs0.ok && anRs0.issues.some((i) => i.dimension === 'reference-verifiability'), '分析：待核实文献进入问题清单')
  ok(anRs0.issues.some((i) => i.dimension === 'evidence-sources'), '分析：不存在的文献编号进入问题清单')
  // 引文核验（注入假网络）
  const fetchMap = {
    '10.1000%2Fxyz123': jsonRes({ message: { title: ['深度学习在教育中的应用研究'], author: [{ given: '三', family: '张' }], issued: { 'date-parts': [[2024]] }, 'container-title': ['教育技术研究'] } }),
    'example.org/paper/formative': jsonRes({ ok: true }),
  }
  const mf = mockFetch(fetchMap)
  const vc1 = await experts.verifyCitations({ projectId, artifactId: gRs.artifactId }, { ...deps, fetch: mf })
  ok(vc1.ok && vc1.results.length === 3, '引文核验返回 3 条结果')
  eq(vc1.results[0].status, 'verified', 'DOI 与 Crossref 题名匹配 → verified')
  ok(vc1.results[0].similarity >= 0.5 && vc1.results[0].meta.title.includes('深度学习'), 'Crossref 元数据读回')
  eq(vc1.results[1].status, 'reachable', 'URL 可访问 → reachable（未做内容比对）')
  eq(vc1.results[2].status, 'unverifiable', '无 DOI/URL → unverifiable')
  eq(vc1.summary.verified, 1, '核验汇总 verified=1')
  eq(vc1.summary.reachable, 1, '核验汇总 reachable=1')
  eq(vc1.summary.unverifiable, 1, '核验汇总 unverifiable=1')
  ok(vc1.version >= 2 && vc1.artifact.doc.references[0].verification.status === 'verified', '核验结果写回产物并保存新版本')
  ok(mf.calls.some((u) => u.includes('api.crossref.org/works/10.1000%2Fxyz123')), '真实调用 Crossref API URL')
  // 负控：题名不符 / 404 / 网络异常 / URL 404
  const mfBad = mockFetch({
    '10.1000%2Fxyz123': jsonRes({ message: { title: ['完全不相关的另一篇文章'], author: [], issued: { 'date-parts': [[2024]] } } }),
    'example.org/paper/formative': jsonRes({}, 404),
  })
  const vcBad = await experts.verifyCitations({ references: rsJson.references.slice(0, 2) }, { ...deps, fetch: mfBad })
  eq(vcBad.results[0].status, 'mismatch', '负控：DOI 存在但题名不符 → mismatch')
  eq(vcBad.results[1].status, 'broken', '负控：URL 404 → broken')
  const mf404 = mockFetch({ '10.1000%2Fxyz123': jsonRes({}, 404) })
  const vc404 = await research.verifyReference({ id: 'r', title: 'x', doi: '10.1000/xyz123', url: '' }, { fetch: mf404 })
  eq(vc404.status, 'not-found', 'DOI Crossref 404 → not-found')
  const mfThrow = mockFetch({ '10.1000%2Fxyz123': new Error('network down') })
  const vcThrow = await research.verifyReference({ id: 'r', title: 'x', doi: '10.1000/xyz123', url: '' }, { fetch: mfThrow })
  eq(vcThrow.status, 'unreachable', '网络异常 → unreachable（不伪造 verified）')
  const vcNoFetch = await research.verifyReference({ id: 'r', title: 'x', doi: '10.1000/xyz123', url: '' }, { fetch: null })
  ok(vcNoFetch.status === 'unreachable' && /网络/.test(vcNoFetch.label), '无网络能力时诚实标注无法核验')
  // BibTeX / RIS 导出
  const bib = await exportsCore.runExport({ projectId, artifactId: gRs.artifactId, format: 'bibtex' }, deps)
  ok(bib.ok && bib.metaVerified && fs.readFileSync(bib.file, 'utf8').includes('doi = {10.1000/xyz123}') && fs.readFileSync(bib.file, 'utf8').includes('@article{'), 'BibTeX 导出含 DOI 条目与 AI 标识')
  const ris = await exportsCore.runExport({ projectId, artifactId: gRs.artifactId, format: 'ris' }, deps)
  ok(ris.ok && ris.metaVerified && fs.readFileSync(ris.file, 'utf8').includes('DO  - 10.1000/xyz123') && fs.readFileSync(ris.file, 'utf8').includes('TY  - JOUR'), 'RIS 导出含 DOI 条目与 AI 标识')

  console.log('== 论文写作 P0：8 体裁 / 初稿确认 / 声明模板 / 格式检查 / 盲审 / LaTeX ==')
  const prepCoach = paper.prepareDraft({ mode: 'coach' }, deps)
  ok(prepCoach.ok && prepCoach.mode === 'coach' && prepCoach.confirmed === false, '教练模式无需确认')
  const prepDraftNo = paper.prepareDraft({ mode: 'draft', confirmDraft: false }, deps)
  ok(prepDraftNo.ok === false && prepDraftNo.error === 'draft-confirm-required', '负控：初稿模式未确认被拒绝')
  ok(/AI 生成初稿/.test(prepDraftNo.confirmText) && /去标识/.test(prepDraftNo.confirmText) && prepDraftNo.requiredToken === paper.DRAFT_CONFIRM_TOKEN, '确认弹窗文案包含 AI 初稿/声明/不去标识与确认令牌')
  const prepDraftBadToken = paper.prepareDraft({ mode: 'draft', confirmDraft: true, confirmToken: 'wrong' }, deps)
  ok(prepDraftBadToken.ok === false && prepDraftBadToken.error === 'draft-confirm-required', '负控：初稿确认令牌错误被拒绝')
  const prepDraftOk = paper.prepareDraft({ mode: 'draft', confirmDraft: true, confirmToken: paper.DRAFT_CONFIRM_TOKEN, purpose: '在线学习行为分析' }, deps)
  ok(prepDraftOk.ok && prepDraftOk.confirmed && prepDraftOk.aiStatement && prepDraftOk.aiStatement.toolName === 'StudyBuddy 学伴答疑' && prepDraftOk.aiStatement.purpose.includes('在线学习'), '初稿确认后生成 AI 使用声明')
  ok(prepDraftOk.aiStatement.separatePage === true && prepDraftOk.aiStatement.editable === true, '声明模板支持单独成页与编辑')
  const stRes = await experts.aiStatement({ purpose: '测试目的' }, deps)
  ok(stRes.ok && /《人工智能工具使用声明》/.test(stRes.text) && /工具名称：/.test(stRes.text) && /使用目的：/.test(stRes.text) && /责任声明：/.test(stRes.text), 'AI 使用声明模板文本完整（工具/目的/范围/提示词/责任）')

  const paperJson = {
    sections: [
      { key: 'title', title: '题目与摘要', blocks: [{ type: 'paragraph', text: '摘要：本文分析在线学习行为对成绩的影响。关键词：在线学习；学习行为；成绩预测', origin: 'inference' }, { type: 'paragraph', text: '教学设计需要先明确学习目标。', origin: 'source', quote: '教学设计需要先明确学习目标' }] },
      { key: 'intro', title: '引言', blocks: [{ type: 'paragraph', text: '在线学习规模增长，研究问题逐渐重要。', origin: 'inference' }] },
      { key: 'lit', title: '文献综述', blocks: [{ type: 'paragraph', text: '已有研究关注学习行为与成绩关系。', origin: 'inference' }] },
      { key: 'method', title: '研究设计', blocks: [{ type: 'paragraph', text: '采用日志数据与回归分析。', origin: 'inference' }] },
      { key: 'analysis', title: '分析与讨论', blocks: [{ type: 'paragraph', text: '视频完成率与成绩正相关。', origin: 'inference' }] },
      { key: 'conclusion', title: '结论与参考文献', blocks: [{ type: 'paragraph', text: '结论：学习行为可预测成绩；局限：样本单一。', origin: 'inference' }] },
    ],
    argumentMap: [{ claim: '学习行为预测成绩', grounds: '日志数据', warrant: '行为反映投入', backing: '已有研究', rebuttal: '样本局限', evidence: '相关系数 0.62' }],
    evidenceTable: [{ claim: '视频完成率与成绩正相关', evidence: '相关系数 0.62', source: '课程日志', strength: '中' }],
    references: [
      { id: 'ref1', type: 'article', title: '深度学习在教育中的应用研究', authors: ['张三'], year: '2024', journal: '教育技术研究', doi: '10.1000/xyz123' },
      { id: 'ref2', type: 'webpage', title: '在线学习行为报告', authors: ['李四'], year: '2023', url: 'https://example.org/report' },
      { id: 'ref3', type: 'book', title: '未提供标识的参考书', authors: ['王五'], year: '2020', publisher: '某出版社' },
    ],
  }
  // 教练模式生成
  deps.chat = fakeChat([JSON.stringify(paperJson)])
  const gPaperCoach = await experts.generate({ projectId, module: 'paper', title: '在线学习论文（教练）', templateId: 'paper-course', mode: 'coach' }, deps)
  ok(gPaperCoach.ok && gPaperCoach.artifact.doc.mode === 'coach', '论文教练模式生成成功')
  ok(!gPaperCoach.artifact.doc.sections[0].blocks.some((b) => String(b.text).includes('AI 生成初稿')), '教练模式不插入初稿横幅')
  ok(gPaperCoach.artifact.doc.argumentMap.length === 1 && gPaperCoach.artifact.doc.evidenceTable.length === 1, '论证地图与证据表已保留')
  ok(gPaperCoach.artifact.doc.aiStatement && gPaperCoach.artifact.doc.aiStatement.toolName, '论文产物附 AI 使用声明模板')
  const pc = experts.analyze({ projectId, artifactId: gPaperCoach.artifactId }, deps)
  ok(pc.ok && pc.checks.length === 7, '论文格式检查 7 项')
  ok(pc.checks.find((c) => c.id === 'genre-structure').passed, '体裁结构完整度通过')
  ok(pc.checks.find((c) => c.id === 'citation-format').passed, '参考文献格式通过')
  ok(pc.checks.find((c) => c.id === 'page-format').passed, '版式设置通过')
  ok(pc.checks.find((c) => c.id === 'citation-verified').passed === false, '负控：含无 DOI/URL 文献时引用核验不通过')
  ok(pc.checks.find((c) => c.id === 'abstract-keywords').passed, '摘要与关键词 3 个通过')
  ok(pc.checks.find((c) => c.id === 'ai-statement').passed, 'AI 使用声明检查通过')
  ok(pc.checks.find((c) => c.id === 'blind-anonymize').passed, '未启用盲审时盲审检查通过')

  // 初稿模式：未确认 → 拒绝；确认 → 生成并显著标注
  deps.chat = fakeChat([JSON.stringify(paperJson)])
  const gDraftNo = await experts.generate({ projectId, module: 'paper', title: '在线学习论文（初稿）', templateId: 'paper-course', mode: 'draft' }, deps)
  ok(gDraftNo.ok === false && gDraftNo.error === 'draft-confirm-required' && gDraftNo.confirmText, '负控：未确认的初稿模式生成被拒绝')
  ok(deps.chat.calls.length === 0, '负控：未确认时不调用模型')
  deps.chat = fakeChat([JSON.stringify(paperJson)])
  const gDraft = await experts.generate({ projectId, module: 'paper', title: '在线学习论文（初稿）', templateId: 'paper-course', mode: 'draft', confirmDraft: true, confirmToken: paper.DRAFT_CONFIRM_TOKEN }, deps)
  ok(gDraft.ok && gDraft.artifact.doc.mode === 'draft', '确认后初稿模式生成成功')
  const firstBlocks = gDraft.artifact.doc.sections[0].blocks
  ok(firstBlocks[0].type === 'callout' && firstBlocks[0].text.includes('AI 生成初稿，需人工核对与修改'), '初稿产物开头有显著 AI 初稿标注')
  ok(gDraft.artifact.doc.aiStatement && gDraft.artifact.doc.aiStatement.confirmed === true, '初稿产物附已确认 AI 使用声明')
  const pd = experts.analyze({ projectId, artifactId: gDraft.artifactId }, deps)
  ok(pd.checks.find((c) => c.id === 'ai-statement').passed, '初稿模式 AI 声明与标注检查通过')
  ok(chatCallsInclude(deps.chat, /初稿模式/), '初稿模式提示词包含初稿规则')

  // 盲审匿名化
  const blindArt = store.createArtifact(projectId, {
    module: 'paper',
    title: '盲审论文',
    templateId: 'paper-course',
    sourceRefs: ['log:教育技术.md'],
    doc: {
      mode: 'draft',
      author: '张三',
      affiliation: '某大学教育学院',
      meta: { author: '张三', affiliation: '某大学教育学院' },
      sections: [
        { key: 'title', title: '题目与摘要', blocks: [{ type: 'paragraph', text: '作者：张三，某大学教育学院。摘要：本文研究在线学习。关键词：在线学习；行为；成绩', attrs: { author: '张三' }, origin: 'inference' }] },
        { key: 'conclusion', title: '结论与参考文献', blocks: [{ type: 'paragraph', text: '结论：学习行为可预测成绩。', origin: 'inference' }] },
        { title: '致谢', blocks: [{ type: 'paragraph', text: '感谢张三同学与导师帮助。', origin: 'inference' }] },
      ],
      aiStatement: paper.buildAiStatement({ purpose: '盲审测试' }, deps).statement,
      references: paperJson.references.slice(0, 2),
      format: { citationStyle: 'GB/T 7714-2015', pageMargin: '2.54cm', bodyFont: '宋体 小四', lineSpacing: 1.5, hasToc: true, hasPageNumbers: true },
    },
  }, deps)
  ok(blindArt.ok, '创建盲审测试论文')
  const blindRes = await experts.blindAnonymize({ projectId, artifactId: blindArt.artifactId }, deps)
  ok(blindRes.ok && blindRes.removed.length >= 4, '盲审匿名化执行成功并记录移除项')
  const bDoc = blindRes.artifact.doc
  ok(!bDoc.author && !bDoc.meta.author && !bDoc.affiliation && !bDoc.meta.affiliation, '盲审：作者与单位字段已移除')
  ok(!bDoc.sections.some((s) => /致谢/.test(s.title)), '盲审：致谢章节已移除')
  ok(!bDoc.sections[0].blocks[0].text.includes('张三') && bDoc.sections[0].blocks[0].text.includes('作者'), '盲审：正文作者姓名已替换为「作者」')
  ok(!bDoc.sections[0].blocks[0].attrs.author, '盲审：块级作者字段已清除')
  ok(bDoc.aiStatement && bDoc.aiStatement.toolName === 'StudyBuddy 学伴答疑', '盲审保留 AI 使用声明')
  ok(blindRes.artifact.meta.aiLabel && blindRes.artifact.meta.aiGenerated === true, '盲审保留 AI 标识（不提供去标识）')
  ok(blindRes.retained.aiStatement === true && blindRes.retained.aiLabel === true, '盲审返回 retained 标记')
  ok(bDoc.blind && bDoc.blind.applied === true, '盲审状态写入产物')
  const pb = paper.checkPaperFormat(blindRes.artifact, {}, deps)
  ok(pb.checks.find((c) => c.id === 'blind-anonymize').passed, '匿名化后盲审检查通过')
  // LaTeX 导出
  const texR = await exportsCore.runExport({ projectId, artifactId: blindRes.artifactId, format: 'latex' }, deps)
  const tex = texR.ok ? fs.readFileSync(texR.file, 'utf8') : ''
  ok(texR.ok && texR.metaVerified, 'LaTeX 导出成功且 AI 标识校验通过')
  ok(tex.includes('% AI-Generated: true') && tex.includes('\\documentclass[12pt]{article}') && tex.includes('\\usepackage[UTF8]{ctex}'), 'LaTeX 文件头含隐式 AI 标识与 ctex 中文支持')
  ok(tex.includes('人工智能工具使用声明') && tex.includes('\\newpage'), 'LaTeX 含单独成页的 AI 使用声明')
  ok(tex.includes('本内容由 AI 生成，需人工核对') && !/\\input\{/.test(tex), 'LaTeX 含显式 AI 标注且无外部 input')
  eq(renderLatex.texEsc('a&b_c%#'), 'a\\&b\\_c\\%\\#', 'LaTeX 特殊字符转义')
  // 论文导出 DOCX / PDF / MD / DOCX 读回
  const pMd = await exportsCore.runExport({ projectId, artifactId: blindRes.artifactId, format: 'md' }, deps)
  ok(pMd.ok && pMd.metaVerified, '论文 MD 导出含 AI 标识')
  const pDocx = await exportsCore.runExport({ projectId, artifactId: blindRes.artifactId, format: 'docx' }, deps)
  ok(pDocx.ok && pDocx.metaVerified, '论文 DOCX 导出含 AI 标识')

  console.log('== 文案口径：论文双模式（不残留一律不代写） ==')
  const paperExp = expertCore.listExperts().find((e) => e.id === 'paper')
  ok(paperExp && /初稿模式/.test(paperExp.tagline) && !/不代写正文/.test(paperExp.tagline), 'expert.js paper tagline 已更新为双模式')
  const personas = require(path.join(APP, 'core', 'expert-personas.js'))
  ok(/初稿模式/.test(personas.PAPER_PERSONA) && !/不代写整篇正文/.test(personas.PAPER_PERSONA), 'PAPER_PERSONA 已更新为双模式')
  const rendererSrc = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
  ok(!rendererSrc.includes('给出论文结构方案、论证地图与证据栏，不代写正文'), 'renderer 不再残留旧论文 tagline')

  console.log('')
  console.log(`=== test-m3b 结果：${pass} PASS / ${fail} FAIL ===`)
  if (fail) console.log('失败项：' + failures.join('；'))
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
}

function chatCallsInclude(chat, re) {
  return Boolean(chat && chat.calls && chat.calls.some((p) => (p.messages || []).some((m) => re.test(m.content || ''))))
}

main().catch((e) => {
  console.error('test-m3b 异常：', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(1)
})
