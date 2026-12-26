'use strict'

// M4b 离线单测（第074轮）：课件 P1（教学设计完整度/多版本/互动组件离线 HTML/无障碍）
// + 演示 P1（设计系统/讲稿/QA/答辩预测/听众/双语/排练反馈/上游联动）+ 导出讲义 + IPC + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const experts = require(path.join(APP, 'core', 'experts', 'index.js'))
const courseware = require(path.join(APP, 'core', 'experts', 'courseware.js'))
const slides = require(path.join(APP, 'core', 'experts', 'slides.js'))
const cwP1 = require(path.join(APP, 'core', 'experts', 'courseware-p1.js'))
const slP1 = require(path.join(APP, 'core', 'experts', 'slides-p1.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const templates = require(path.join(APP, 'core', 'templates', 'store.js'))
const { registerModulesIpc } = require(path.join(APP, 'ipc', 'modules.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) {
  if (cond) pass++
  else { fail++; failures.push(name); console.log('  FAIL ' + name) }
}
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m4b-'))
const DATA = path.join(ROOT, 'data')
const LOGS = path.join(DATA, 'log')
fs.mkdirSync(LOGS, { recursive: true })
const LOG_TEXT = '# 机器学习基础\n\n监督学习需要带标签的数据，模型从输入到标签学习映射关系。过拟合可通过正则化缓解。\n'
fs.writeFileSync(path.join(LOGS, '机器学习基础.md'), LOG_TEXT, 'utf8')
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

const richDesign = () => ({
  bloomObjectives: [
    { level: 'understand', verb: '解释', text: '能用自己的话解释监督学习' },
    { level: 'apply', verb: '应用', text: '能应用正则化缓解过拟合' },
  ],
  keyPoints: ['监督学习需要带标签数据', '正则化缓解过拟合'],
  difficultPoints: ['过拟合与欠拟合的区分'],
  learnerAnalysis: '学生已具备概率基础，但对过拟合概念容易混淆。',
  process: [
    { stage: '导入', minutes: 5, teacher: '提问导入', student: '回答', assessment: '口头反馈' },
    { stage: '新授', minutes: 20, teacher: '讲解监督学习', student: '记录与提问', assessment: '随堂提问' },
    { stage: '练习', minutes: 15, teacher: '组织练习', student: '完成分层任务', assessment: '答案核对' },
    { stage: '小结', minutes: 5, teacher: '总结板书', student: '复述', assessment: '出口条' },
  ],
  boardDesign: '监督学习：带标签数据 → 映射；过拟合 → 正则化',
  script: '同学们好，今天我们从带标签的数据出发理解监督学习……',
  questionChain: [
    { question: '没有标签的数据还能学习吗？', purpose: '引出监督与无监督区别', expected: '可以，无监督学习' },
    { question: '训练集表现好但测试集差说明什么？', purpose: '引出过拟合', expected: '过拟合' },
  ],
  expectedErrors: [{ error: '认为过拟合是训练集表现差', reason: '混淆定义', response: '用对比表格澄清训练集/测试集' }],
  tieredTasks: { basic: ['完成例题 1'], standard: ['完成练习 1~3'], advanced: ['设计一个新例子'] },
  rubrics: [
    { criterion: '概念理解', excellent: '能准确解释', good: '基本准确', needsWork: '混淆概念', weight: 2 },
    { criterion: '应用迁移', excellent: '能举新例', good: '能完成变式', needsWork: '仅能模仿', weight: 1 },
  ],
})

const richCoursewareDoc = () => ({
  templateId: 'cw-boppps',
  objectives: ['能解释监督学习的基本含义', '能应用正则化缓解过拟合', '能分析过拟合与欠拟合的区别'],
  pages: [
    { key: 'cover', title: '监督学习与过拟合', layout: 'cover', blocks: [{ type: 'paragraph', text: '本节课学习监督学习与过拟合。', origin: 'source' }], notes: '欢迎同学们，今天学习监督学习。', minutes: 2 },
    { key: 'content', title: '什么是监督学习', layout: 'content', blocks: [{ type: 'bullets', text: '需要带标签数据\n学习输入到标签映射', origin: 'source' }, { type: 'image', text: '示意图', attrs: { alt: '监督学习流程示意图' } }], notes: '先讲监督学习定义，再举例子。', minutes: 8 },
    { key: 'activity', title: '课堂活动：判断有无标签', layout: 'activity', blocks: [{ type: 'paragraph', text: '给出三个场景，判断是否监督学习。', origin: 'inference' }], notes: '组织小组讨论。', minutes: 10 },
    { key: 'quiz', title: '随堂测验', layout: 'quiz', blocks: [{ type: 'quiz', text: '监督学习需要什么样的数据？', attrs: { options: ['带标签数据', '无标签数据'], answer: 'A', explanation: '监督学习需要带标签数据。' }, origin: 'source' }], notes: '请同学作答。', minutes: 5 },
    { key: 'feedback', title: '答案解析', layout: 'feedback', blocks: [{ type: 'paragraph', text: '正确答案是 A，监督学习需要带标签数据。', origin: 'source' }], notes: '讲解易错点。', minutes: 3 },
    { key: 'summary', title: '小结', layout: 'summary', blocks: [{ type: 'bullets', text: '监督学习需要标签\n正则化缓解过拟合', origin: 'source' }], notes: '总结本课。', minutes: 2 },
  ],
  interactions: [
    { id: 'i1', type: 'quiz', pageKey: 'quiz', prompt: '过拟合怎么缓解？', options: ['正则化', '增加噪声'], answer: 'A', explanation: '正则化限制模型复杂度。' },
    { id: 'i2', type: 'vote', pageKey: 'activity', prompt: '你认为哪个是监督学习？', options: ['垃圾邮件分类', '聚类', '降维'] },
    { id: 'i3', type: 'drag', pageKey: 'activity', prompt: '把任务拖到对应分类', options: ['垃圾邮件分类', '房价预测', '监督学习', '无监督学习'] },
    { id: 'i4', type: 'hotspot', pageKey: 'content', prompt: '点击图中标注', options: ['输入数据', '标签', '模型'] },
    { id: 'i5', type: 'flip', pageKey: 'content', prompt: '翻卡复习概念', options: ['监督学习', '过拟合'] },
    { id: 'i6', type: 'timeline', pageKey: 'content', prompt: '训练流程时间线', options: ['收集数据', '训练模型', '评估模型'] },
    { id: 'i7', type: 'compare', pageKey: 'summary', prompt: '对比监督与无监督', options: ['需要标签', '不需要标签', '分类回归', '聚类降维'] },
    { id: 'i8', type: 'calculator', pageKey: 'quiz', prompt: '计算准确率：正确数 / 总数', options: [] },
    { id: 'i9', type: 'media', pageKey: 'content', prompt: '观看视频片段', options: [] },
    { id: 'i10', type: 'progress', pageKey: 'summary', prompt: '本课学习进度', options: ['理解监督学习', '掌握过拟合'] },
  ],
  design: richDesign(),
  accessibility: { fontScale: 1, highContrast: false, dyslexiaFont: false, keyboard: true, baseFontSize: 16 },
})

const sampleSlidesDoc = () => ({
  theme: { palette: 'light', titleSize: 32, bodySize: 20, colors: { bg: '#ffffff', fg: '#1f2328', accent: '#2f5bd3' } },
  slides: [
    { key: 'cover', layout: 'cover', title: '机器学习研究汇报', blocks: [{ type: 'paragraph', text: '2026 年度进展', origin: 'inference' }], notes: '各位老师好，今天汇报机器学习研究进展。', minutes: 0 },
    { key: 's1', layout: 'bullets', title: '研究背景', blocks: [{ type: 'bullets', text: '监督学习需要带标签数据\n过拟合影响泛化能力', origin: 'source' }, { type: 'chart', text: '准确率对比', attrs: { seriesName: '准确率', unit: '%', source: '课程实验', labels: ['A', 'B'], values: [88, 92], alt: '准确率对比图' } }], notes: '先介绍背景，强调带标签数据的重要性。', minutes: 3 },
    { key: 's2', layout: 'bullets', title: '方法', blocks: [{ type: 'bullets', text: '正则化缓解过拟合\n交叉验证评估泛化', origin: 'source' }, { type: 'image', text: '模型结构图', attrs: { alt: '模型结构图', source: '自绘' } }], notes: '介绍我们的方法和评估方式。', minutes: 4 },
    { key: 's3', layout: 'table', title: '实验结果', blocks: [{ type: 'table', text: '', attrs: { rows: [['方法', '准确率'], ['基线', '88%'], ['本文', '92%']] } }], notes: '实验结果如表所示，本文方法提升 4 个百分点。', minutes: 4 },
    { key: 'end', layout: 'ending', title: '谢谢', blocks: [{ type: 'paragraph', text: '欢迎提问', origin: 'inference' }], notes: '谢谢各位老师，欢迎提问。', minutes: 1 },
  ],
})

async function main() {
  console.log('== courseware-p1：教学设计完整度 / 无障碍 / 多版本 ==')
  const cwArt = { module: 'courseware', title: '监督学习课件', doc: richCoursewareDoc() }
  const design = cwP1.checkDesign(cwArt)
  ok(design.checks.length === 10 && design.completeness === 1 && design.missing.length === 0, '完整教学设计 10 项全部通过')
  const emptyDesign = cwP1.checkDesign({ doc: { pages: [], objectives: [] } })
  ok(emptyDesign.completeness === 0 && emptyDesign.missing.length === 10, '空教学设计 10 项全缺失（负控）')
  ok(emptyDesign.checks.find((c) => c.id === 'bloom').passed === false, '无 Bloom 动词目标不通过')
  const a11y = cwP1.checkAccessibility(cwArt)
  ok(a11y.ok && a11y.score === 1 && a11y.checks.length === 6, '无障碍检查 6 项通过')
  const badA11y = cwP1.checkAccessibility({ doc: { pages: [{ title: 'p', blocks: [{ type: 'image', attrs: {} }] }], accessibility: { keyboard: false, baseFontSize: 12, colors: { fg: '#cccccc', bg: '#ffffff', accent: '#eeeeee' } } } })
  ok(badA11y.score < 1 && badA11y.checks.find((c) => c.id === 'contrast').passed === false && badA11y.checks.find((c) => c.id === 'font-size').passed === false && badA11y.checks.find((c) => c.id === 'alt-text').passed === false, '低对比度/小字号/缺 alt/键盘关闭均不通过（负控）')
  const hc = cwP1.normalizeAccessibility({ highContrast: true, fontScale: 9, baseFontSize: 99 })
  ok(hc.highContrast === true && hc.fontScale === 2 && hc.baseFontSize === 32 && hc.colors.fg === '#000000', '无障碍参数归一化与钳制')
  const vBasic = cwP1.buildVariantDoc(richCoursewareDoc(), { level: 'basic', stage: 'primary' })
  ok(vBasic.ok && vBasic.changed && vBasic.doc.variant.level === 'basic' && vBasic.doc.variant.stage === 'primary' && vBasic.doc.variant.label.includes('基础版') && vBasic.doc.variant.label.includes('小学'), '基础版多版本（小学）')
  ok(vBasic.doc.pages.some((p) => p.blocks.some((b) => String(b.text || '').includes('【基础版学习支架】'))), '基础版注入学习支架')
  ok(vBasic.doc.pages[0].blocks.some((b) => String(b.text || '').includes('小学学段')), '封面按学段注入提示')
  ok(vBasic.doc.design.tieredTasks.basic.includes('基础巩固：完成课本例题并复述关键步骤'), '基础版补充分层任务')
  const vAdv = cwP1.buildVariantDoc(richCoursewareDoc(), { level: 'advanced', stage: 'university' })
  ok(vAdv.doc.variant.label.includes('提高版') && vAdv.doc.variant.label.includes('大学') && vAdv.doc.pages.some((p) => p.blocks.some((b) => String(b.text || '').includes('【提高版挑战】'))), '提高版多版本（大学）注入挑战任务')
  ok(vAdv.doc.design.tieredTasks.advanced.length >= 2, '提高版补充拓展任务')
  const vBiNoKey = await cwP1.variantWithAi(cwArt, { level: 'standard', stage: 'middle', bilingual: true }, {})
  ok(vBiNoKey.ok && vBiNoKey.aiUsed === false && vBiNoKey.doc.variant.bilingual === true && /不伪造英文/.test(vBiNoKey.note || ''), '双语无 AI 时诚实标注不伪造英文')
  const biChat = fakeChat([JSON.stringify({ titles: ['Supervised Learning and Overfitting'], summaries: ['This lesson introduces supervised learning.'] })])
  const vBiAi = await cwP1.variantWithAi(cwArt, { level: 'standard', stage: 'middle', bilingual: true }, { chat: biChat, hasKey: () => true })
  ok(vBiAi.ok && vBiAi.aiUsed === true && vBiAi.doc.pages.some((p) => p.blocks.some((b) => String(b.text || '').includes('EN: Supervised Learning'))), '双语 AI 对照注入')
  const vSame = cwP1.buildVariantDoc(vBasic.doc, { level: 'basic', stage: 'primary' })
  ok(vSame.ok && vSame.changed === false, '同版本重复生成不重复注入（幂等）')

  console.log('== courseware：生成提示词含教学设计 / analyze 合并 P1 检查 ==')
  const cwChat = fakeChat([JSON.stringify({ objectives: richCoursewareDoc().objectives, pages: richCoursewareDoc().pages, interactions: richCoursewareDoc().interactions, design: richDesign() })])
  const cwGen = await courseware.generate({ values: { topic: '监督学习' }, template: { id: 'cw-boppps', name: 'BOPPPS', blueprint: [] }, materials: [], profileSummary: '', model: 'm' }, { ...deps, chat: cwChat, hasKey: () => true })
  ok(cwGen.ok && cwGen.promptVer === courseware.PROMPT_VER && cwChat.calls[0].messages[1].content.includes('bloomObjectives') && cwChat.calls[0].messages[1].content.includes('rubrics'), '课件生成提示词包含教学设计完整度字段')
  ok(cwGen.doc.design.bloomObjectives.length === 2 && cwGen.doc.design.rubrics.length === 2 && cwGen.doc.accessibility.baseFontSize === 16, '课件生成 doc 含 design/accessibility')
  const cwAnalyze = courseware.analyze(cwArt, deps)
  ok(cwAnalyze.checks.length === 6 && cwAnalyze.p1Checks.length === 16 && cwAnalyze.design.completeness === 1 && cwAnalyze.accessibility.score === 1 && cwAnalyze.p1Checks.filter((c) => c.id.startsWith('design-')).length === 10, 'analyze 保留 6 项 P0，并附带 16 项 P1 检查（10 教学设计 + 6 无障碍）')
  const cwBadAnalyze = courseware.analyze({ module: 'courseware', doc: { pages: [{ key: 'p', title: 'x', blocks: [{ type: 'image', attrs: {} }], layout: 'content', minutes: 0 }], objectives: [], accessibility: { keyboard: false, baseFontSize: 12, colors: { fg: '#cccccc', bg: '#ffffff', accent: '#eeeeee' } } } }, deps)
  ok(cwBadAnalyze.score < 1 && cwBadAnalyze.issues.some((i) => i.dimension === 'design') && cwBadAnalyze.issues.some((i) => i.dimension === 'a11y'), '课件问题清单包含 design 与 a11y 维度（负控）')

  console.log('== slides-p1：设计系统 / 排练反馈 ==')
  const ds1 = slP1.applyDesignSystem(sampleSlidesDoc(), { masterId: 'dark-tech', targetMinutes: 15 }, deps)
  ok(ds1.ok && ds1.doc.theme.palette === 'dark' && ds1.doc.theme.colors.bg === '#0f1218' && ds1.doc.designSystem.masterId === 'dark-tech', '应用母版 dark-tech 主题')
  ok(ds1.doc.designSystem.grid.cols === 12 && ds1.doc.designSystem.footer === 'StudyBuddy' && ds1.doc.designSystem.timing.total > 0 && ds1.doc.designSystem.timing.perSlide && Object.keys(ds1.doc.designSystem.timing.perSlide).length === 5, '设计系统含栅格/页脚/逐页时间估计')
  ok(ds1.doc.slides.every((s) => Number(s.minutes) > 0), '每页补全建议时长')
  ok(ds1.doc.designSystem.elements.charts === 1 && ds1.doc.designSystem.elements.tables === 1 && ds1.doc.designSystem.elements.images === 1, '设计系统统计图表/表格/图片元素')
  const ds2 = slP1.applyDesignSystem(sampleSlidesDoc(), { palette: 'vivid', fonts: { title: 'SimHei', body: 'SimSun' }, targetMinutes: 10, handout: { includeNotes: true, slidesPerPage: 4 } }, deps)
  ok(ds2.doc.theme.palette === 'vivid' && ds2.doc.designSystem.fonts.title === 'SimHei' && ds2.doc.designSystem.timing.targetMinutes === 10 && ds2.doc.designSystem.handout.slidesPerPage === 4, '按配色/字体/目标时长/讲义设置应用设计系统')
  const brand = templates.saveBrand({ name: '测试品牌', primary: '#0a7f5a', secondary: '#f4c430', footer: '测试大学 · 教务处', fontFamily: 'KaiTi' }, deps)
  ok(brand && brand.ok, '保存品牌包')
  const ds3 = slP1.applyDesignSystem(sampleSlidesDoc(), { brandId: brand.brand.id, targetMinutes: 15 }, deps)
  ok(ds3.doc.theme.colors.accent === '#0a7f5a' && ds3.doc.designSystem.footer === '测试大学 · 教务处' && ds3.doc.designSystem.fonts.title === 'KaiTi' && ds3.doc.designSystem.masterName.includes('测试品牌'), '品牌包应用主色/字体/页脚')
  const rehGood = slP1.rehearsal({ doc: ds1.doc }, { targetMinutes: 15 })
  ok(rehGood.ok && rehGood.totalMinutes === ds1.doc.designSystem.timing.total && rehGood.perSlide.length === 5 && rehGood.score > 0.8, '排练反馈：正常讲稿得分高')
  const rehBadDoc = { slides: [{ key: 'a', layout: 'bullets', title: 'A', blocks: [{ type: 'bullets', text: '很长的内容'.repeat(120) }], notes: '' }] }
  const rehBad = slP1.rehearsal({ doc: rehBadDoc }, { targetMinutes: 15 })
  ok(rehBad.notesMissing === 1 && rehBad.overBody === 1 && rehBad.timingOk === false && rehBad.score < 0.7 && rehBad.suggestions.length >= 2, '排练反馈：缺讲稿/文字过多/时长不足 → 低分与建议（负控）')

  console.log('== slides-p1：AI 辅助（讲稿 / 答辩预测 / 听众 / 双语 / 简化扩写） ==')
  const slArt = { module: 'slides', title: '研究汇报', projectId: '', doc: ds1.doc }
  const scriptOff = await slP1.generateScript(slArt, { targetMinutes: 15 }, {})
  ok(scriptOff.ok && scriptOff.aiUsed === false && scriptOff.mode === 'offline-draft' && /未使用 AI|不冒充 AI/.test(scriptOff.note), '讲稿：无 Key 离线草稿明确标注未使用 AI')
  const scriptChat = fakeChat([JSON.stringify({ scripts: [{ key: 's1', notes: '在线 AI 生成的逐字讲稿……' }] })])
  const scriptAi = await slP1.generateScript(slArt, { targetMinutes: 15 }, { chat: scriptChat, hasKey: () => true })
  ok(scriptAi.ok && scriptAi.aiUsed === true && scriptAi.updated >= 1 && scriptAi.doc.slides.find((s) => s.key === 's1').notes.includes('在线 AI 生成'), '讲稿：在线 AI 生成并写回对应页')
  const qaOff = await slP1.qaPredict(slArt, { count: 4 }, {})
  ok(qaOff.ok && qaOff.aiUsed === false && qaOff.mode === 'heuristic-offline' && qaOff.questions.length >= 2 && qaOff.questions.every((q) => q.basis === 'inference' && q.verified === false), '答辩预测：无 Key 启发式且全部标推断')
  const qaChat = fakeChat([JSON.stringify({ questions: [{ question: '正则化为什么能缓解过拟合？', answerHint: '限制模型复杂度。', basis: 'source', quote: '正则化缓解过拟合' }, { question: '未来方向？', answerHint: '推测', basis: 'source', quote: '不存在的引文' }] })])
  const qaAi = await slP1.qaPredict(slArt, { count: 4 }, { chat: qaChat, hasKey: () => true })
  ok(qaAi.ok && qaAi.aiUsed === true && qaAi.questions.length === 2 && qaAi.questions[0].verified === true && qaAi.questions[0].basis === 'source' && qaAi.questions[1].verified === false && qaAi.questions[1].basis === 'inference', '答辩预测：AI 引用逐字核对，未命中降为推断（负控）')
  const audOff = await slP1.audienceAdapt(slArt, { audience: 'industry' }, {})
  ok(audOff.ok && audOff.aiUsed === false && audOff.doc.audience.key === 'industry' && audOff.doc.slides.every((s) => s.notes.includes('行业/企业')), '听众调整：无 Key 仅标注听众，不冒充改写')
  const audChat = fakeChat([JSON.stringify({ slides: [{ key: 's1', notes: '面向企业听众的讲稿：先讲业务价值。' }] })])
  const audAi = await slP1.audienceAdapt(slArt, { audience: 'industry' }, { chat: audChat, hasKey: () => true })
  ok(audAi.ok && audAi.aiUsed === true && audAi.doc.slides.find((s) => s.key === 's1').notes.includes('业务价值'), '听众调整：AI 改写讲稿')
  const biOff = await slP1.bilingual(slArt, {})
  ok(biOff.ok && biOff.aiUsed === false && /不伪造英文/.test(biOff.note), '演示双语：无 Key 不伪造英文')
  const biChat2 = fakeChat([JSON.stringify({ slides: [{ key: 's1', titleEn: 'Research Background', notesEn: 'Introduce background.' }] })])
  const biAi = await slP1.bilingual(slArt, { chat: biChat2, hasKey: () => true })
  ok(biAi.ok && biAi.aiUsed === true && biAi.doc.slides.find((s) => s.key === 's1').notes.includes('EN Notes: Introduce background.'), '演示双语：AI 生成英文对照')
  const rwNoKey = await slP1.rewriteSlide(slArt, { slideIndex: 1, op: 'simplify' }, {})
  ok(rwNoKey.ok === false && rwNoKey.error === 'ai-not-configured', '简化/扩写无 Key 诚实拒绝（负控）')
  const rwChat = fakeChat([JSON.stringify({ title: '研究背景（精简）', bullets: ['带标签数据', '过拟合'] })])
  const rwAi = await slP1.rewriteSlide(slArt, { slideIndex: 1, op: 'simplify' }, { chat: rwChat, hasKey: () => true })
  ok(rwAi.ok && rwAi.aiUsed === true && rwAi.doc.slides[1].title === '研究背景（精简）' && rwAi.doc.slides[1].blocks[0].text === '带标签数据\n过拟合', '简化/扩写：AI 改写指定页')
  const rwBad = await slP1.rewriteSlide(slArt, { slideIndex: 99, op: 'simplify' }, { chat: rwChat, hasKey: () => true })
  ok(rwBad.ok === false && rwBad.error === 'slide-not-found', '不存在的页码拒绝（负控）')

  console.log('== slides-p1：P1 检查（图片许可/设计系统/时间/讲稿/上游） ==')
  const slDocFull = ds1.doc
  const p1Check = slP1.checkSlidesP1({ module: 'slides', projectId: 'prj_none', doc: slDocFull }, deps)
  ok(p1Check.checks.length === 5 && p1Check.checks.find((c) => c.id === 'image-license').passed === true && p1Check.checks.find((c) => c.id === 'design-system').passed === true && p1Check.checks.find((c) => c.id === 'timing').passed === true, 'P1 检查 5 项：图片许可/设计系统/时间/讲稿/上游')
  const badImgDoc = JSON.parse(JSON.stringify(slDocFull))
  badImgDoc.slides[2].blocks[1].attrs = { alt: '图' }
  const p1Bad = slP1.checkSlidesP1({ module: 'slides', projectId: 'prj_none', doc: badImgDoc }, deps)
  ok(p1Bad.checks.find((c) => c.id === 'image-license').passed === false, '图片缺许可/来源不通过（负控）')
  const slAnalyze = slides.analyze({ module: 'slides', projectId: 'prj_none', doc: slDocFull }, deps)
  ok(slAnalyze.checks.length === 5 && slAnalyze.p1Checks.length === 5 && slAnalyze.issues.length === 0, '演示 analyze 保留 5 项 P0，并附带 5 项 P1 检查')
  const slBadAnalyze = slides.analyze({ module: 'slides', projectId: 'prj_none', doc: { slides: [{ key: 'x', layout: 'bullets', title: 'x', blocks: [{ type: 'image', attrs: {} }], notes: '' }], theme: { palette: 'dark' } } }, deps)
  ok(slBadAnalyze.issues.some((i) => i.dimension === 'p1-image-license') && slBadAnalyze.issues.some((i) => i.dimension === 'p1-design-system'), '演示问题清单包含 P1 维度（负控）')

  console.log('== 落盘 + 联动（上游导图 → 演示）+ 导出（互动课件 HTML / 讲义） ==')
  const pr = projects.createProject({ name: '机器学习课程', type: 'course' }, deps)
  ok(pr.ok, '创建项目')
  const projectId = pr.project.id
  projects.attachSource(projectId, 'log:机器学习基础.md', deps)
  const cwSaved = store.createArtifact(projectId, { module: 'courseware', title: '监督学习互动课件', sourceRefs: ['log:机器学习基础.md'], doc: richCoursewareDoc() }, deps)
  ok(cwSaved.ok, '创建课件产物')
  const ca = cwSaved.artifactId
  const cwOpDesign = await experts.coursewareOp({ action: 'designCheck', projectId, artifactId: ca }, deps)
  ok(cwOpDesign.ok && cwOpDesign.design.completeness === 1 && cwOpDesign.accessibility.score === 1, 'coursewareOp designCheck')
  const cwOpA11y = await experts.coursewareOp({ action: 'setAccessibility', projectId, artifactId: ca, patch: { highContrast: true, dyslexiaFont: true, fontScale: 1.2 } }, deps)
  ok(cwOpA11y.ok && cwOpA11y.accessibility.accessibility.highContrast === true && cwOpA11y.accessibility.accessibility.dyslexiaFont === true && cwOpA11y.version === 2, 'coursewareOp setAccessibility 落盘')
  const cwOpVar = await experts.coursewareOp({ action: 'variant', projectId, artifactId: ca, level: 'basic', stage: 'middle' }, deps)
  ok(cwOpVar.ok && cwOpVar.variant.level === 'basic' && cwOpVar.version === 3 && cwOpVar.artifact.doc.variant.label.includes('基础版'), 'coursewareOp variant 落盘新版本')
  const cwOpWrong = await experts.coursewareOp({ action: 'a11y', projectId, artifactId: 'art_missing01' }, deps)
  ok(cwOpWrong.ok === false, 'coursewareOp 不存在的产物拒绝（负控）')

  const edeps = { ...deps, renderPdf: async () => Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000062 00000 n \ntrailer\n<</Size 3\n/Root 1 0 R>>\nstartxref\n130\n%%EOF\n', 'latin1') }
  const exCwInt = await exportsCore.runExport({ projectId, artifactId: ca, format: 'html-interactive' }, edeps)
  ok(exCwInt.ok && exCwInt.metaVerified === true && exCwInt.record.interactive === true && exCwInt.record.offline === true && exCwInt.record.pages === 6 && exCwInt.record.interactions === 10, '导出互动课件 HTML：AI 标识 + 离线零外链校验通过')
  const cwHtml = fs.readFileSync(exCwInt.file, 'utf8')
  ok(cwHtml.includes('class="interactive quiz"') && cwHtml.includes('data-type="vote"') && cwHtml.includes('data-type="drag"') && cwHtml.includes('data-type="hotspot"') && cwHtml.includes('class="interactive flip"') && cwHtml.includes('data-type="timeline"') && cwHtml.includes('data-type="compare"') && cwHtml.includes('data-type="calculator"') && cwHtml.includes('data-type="media"') && cwHtml.includes('data-type="progress"'), '互动课件包含 10 类互动组件')
  ok(cwHtml.includes('<script>') && cwHtml.includes('q-check') && cwHtml.includes('@media print') && cwHtml.includes('打印讲义') && cwHtml.includes('btn-hc') && cwHtml.includes('btn-dyslexia'), '互动课件含内联答题脚本/打印样式/无障碍开关')
  ok(!/<script[^>]+src=/i.test(cwHtml) && !/<link\b/i.test(cwHtml) && !/\bfetch\s*\(/.test(cwHtml) && !/XMLHttpRequest/.test(cwHtml) && !/<img\b/i.test(cwHtml), '互动课件零外链零网络')
  ok(cwHtml.includes('body.hc') && cwHtml.includes('body.dyslexia') && cwHtml.includes('class="hc"') === false, '互动课件支持高对比度/读写障碍字体样式')
  const exCwHand = await exportsCore.runExport({ projectId, artifactId: ca, format: 'handout' }, edeps)
  const handHtml = fs.readFileSync(exCwHand.file, 'utf8')
  ok(exCwHand.ok && exCwHand.metaVerified === true && exCwHand.record.handout === true && !/<script/i.test(handHtml) && handHtml.includes('互动题答案与解析') && handHtml.includes('教学话术 / 讲稿') && handHtml.includes('学习目标'), '导出课件讲义：静态零脚本 + 答案/讲稿/目标 + AI 标识')
  const exCwPdf = await exportsCore.runExport({ projectId, artifactId: ca, format: 'pdf' }, edeps)
  ok(exCwPdf.ok && exCwPdf.metaVerified === true, '课件 PDF 导出 AI 标识校验通过')

  // 上游导图 → 生成演示
  const outlineDoc = { layout: 'tree', nodes: [{ id: 'n_r1', text: '监督学习', origin: 'source', children: [{ id: 'n_c1', text: '带标签数据', origin: 'source', children: [] }, { id: 'n_c2', text: '过拟合与正则化', origin: 'source', children: [] }] }], links: [] }
  const outlineArt = store.createArtifact(projectId, { module: 'outline', title: '监督学习导图', sourceRefs: ['log:机器学习基础.md'], doc: outlineDoc }, deps)
  const slidesJson = { theme: { palette: 'light', titleSize: 32, bodySize: 20 }, slides: [
    { key: 'cover', layout: 'cover', title: '监督学习', blocks: [{ type: 'paragraph', text: '从导图生成的演示', origin: 'source' }], notes: '开场白', minutes: 1 },
    { key: 's1', layout: 'bullets', title: '核心概念', blocks: [{ type: 'bullets', text: '带标签数据\n过拟合与正则化', origin: 'source' }], notes: '介绍核心概念与依据。', minutes: 3 },
    { key: 'end', layout: 'ending', title: '谢谢', blocks: [], notes: '结束语', minutes: 1 },
  ] }
  const upChat = fakeChat([JSON.stringify(slidesJson)])
  const fromUp = await experts.slidesOp({ action: 'fromUpstream', projectId, upstreamArtifactId: outlineArt.artifactId, title: '监督学习演示', templateId: 'slides-classroom', targetMinutes: 10 }, { ...deps, chat: upChat, hasKey: () => true })
  ok(fromUp.ok && fromUp.artifactId && fromUp.upstream && fromUp.upstream.artifactId === outlineArt.artifactId && fromUp.upstream.module === 'outline' && fromUp.upstream.version === 1, '从上游导图联动生成演示文稿（记录上游 artifactId+version+hash）')
  const upPrompt = upChat.calls[0].messages[1].content
  ok(upPrompt.includes('监督学习') && upPrompt.includes('带标签数据') && upPrompt.includes('artifact:' + outlineArt.artifactId), '联动生成把上游结构化内容作为素材并保留来源 id')
  const sa = fromUp.artifactId
  const gotS = store.getArtifact(projectId, sa, 0, deps)
  ok(gotS.ok && gotS.artifact.doc.designSystem && gotS.artifact.doc.designSystem.timing.total > 0 && gotS.artifact.doc.theme.colors.bg === '#ffffff', '联动生成的演示含设计系统与时间估计')
  const upOk = await experts.slidesOp({ action: 'upstreamStatus', projectId, artifactId: sa }, deps)
  ok(upOk.ok && upOk.hasUpstream === true && upOk.stale === false, '上游未变化：stale=false')
  // 修改上游导图 → 上游同步检查标 stale
  const oaEdit = await experts.outlineEdit({ projectId, artifactId: outlineArt.artifactId, action: 'addNode', text: '新增考点' }, deps)
  ok(oaEdit.ok && oaEdit.changed, '修改上游导图')
  const upStale = await experts.slidesOp({ action: 'upstreamStatus', projectId, artifactId: sa }, deps)
  ok(upStale.ok && upStale.hasUpstream === true && upStale.stale === true && upStale.currentVersion === 2 && upStale.linkedVersion === 1, '上游更新后演示标「需更新」（stale=true）')
  const slAnalyzeUp = slides.analyze(store.getArtifact(projectId, sa, 0, deps).artifact, deps)
  ok(slAnalyzeUp.issues.some((i) => i.dimension === 'p1-upstream'), '演示 analyze 检测到上游过期问题')
  // 上游空/不存在拒绝
  const fromBad = await experts.slidesOp({ action: 'fromUpstream', projectId, upstreamArtifactId: 'art_missing01' }, deps)
  ok(fromBad.ok === false && fromBad.error === 'upstream-not-found', '上游产物不存在拒绝（负控）')
  const fromNoKey = await experts.slidesOp({ action: 'fromUpstream', projectId, upstreamArtifactId: outlineArt.artifactId }, { ...deps, chat: fakeChat([]), hasKey: () => false })
  ok(fromNoKey.ok === false && fromNoKey.error === 'ai-not-configured', '联动生成无 Key 诚实降级（负控）')

  // slidesOp 各动作落盘
  const opDesign = await experts.slidesOp({ action: 'design', projectId, artifactId: sa, masterId: 'dark-tech', targetMinutes: 12 }, deps)
  ok(opDesign.ok && opDesign.designSystem.masterId === 'dark-tech' && opDesign.designSystem.timing.targetMinutes === 12 && opDesign.version === 2, 'slidesOp design 应用设计系统并落盘')
  const opReh = await experts.slidesOp({ action: 'rehearsal', projectId, artifactId: sa, targetMinutes: 12 }, deps)
  ok(opReh.ok && opReh.slideCount >= 3 && opReh.perSlide.length === opReh.slideCount, 'slidesOp rehearsal 排练反馈')
  const opQa = await experts.slidesOp({ action: 'qa', projectId, artifactId: sa, count: 4 }, deps)
  ok(opQa.ok && opQa.questions.length >= 1 && opQa.version === 3 && store.getArtifact(projectId, sa, 0, deps).artifact.doc.qa.length >= 1, 'slidesOp qa 答辩预测并写入产物')
  const opScript = await experts.slidesOp({ action: 'script', projectId, artifactId: sa, targetMinutes: 12 }, deps)
  ok(opScript.ok && opScript.aiUsed === false && opScript.version === 4, 'slidesOp script 无 Key 离线草稿落盘（明确标注）')
  const opAud = await experts.slidesOp({ action: 'audience', projectId, artifactId: sa, audience: 'teacher' }, deps)
  ok(opAud.ok && opAud.doc === undefined && opAud.version === 5 && store.getArtifact(projectId, sa, 0, deps).artifact.doc.audience.key === 'teacher', 'slidesOp audience 落盘')
  const opBi = await experts.slidesOp({ action: 'bilingual', projectId, artifactId: sa }, deps)
  ok(opBi.ok && opBi.aiUsed === false && opBi.version === 6, 'slidesOp bilingual 无 Key 不伪造英文')
  const opWrong = await experts.slidesOp({ action: 'rehearsal', projectId, artifactId: ca }, deps)
  ok(opWrong.ok === false && opWrong.error === 'not-slides', 'slidesOp 作用在课件上拒绝（负控）')
  const cwOnSlides = await experts.coursewareOp({ action: 'a11y', projectId, artifactId: sa }, deps)
  ok(cwOnSlides.ok === false && cwOnSlides.error === 'not-courseware', 'coursewareOp 作用在演示上拒绝（负控）')
  const exSlHand = await exportsCore.runExport({ projectId, artifactId: sa, format: 'handout' }, edeps)
  ok(exSlHand.ok && exSlHand.metaVerified === true && exSlHand.record.handout === true, '导出演示讲义 HTML 校验通过')
  const exSlInt = await exportsCore.runExport({ projectId, artifactId: sa, format: 'html-interactive' }, edeps)
  ok(exSlInt.ok === false && exSlInt.error === 'format-module-mismatch', '演示导出互动课件 HTML 诚实拒绝（负控）')
  const exSumHand = await exportsCore.runExport({ projectId, artifactId: outlineArt.artifactId, format: 'handout' }, edeps)
  ok(exSumHand.ok === false && exSumHand.error === 'format-module-mismatch', '导图导出讲义诚实拒绝（负控）')

  console.log('== IPC 注册：modules 新通道 ==')
  const handlers = new Map()
  registerModulesIpc({ ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) }, dataDir: DATA, logsDir: LOGS, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), sourcesRoot: path.join(DATA, 'sources'), readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }), appendAppLog: () => {} })
  ok(handlers.has('modules:coursewareOp') && handlers.has('modules:slidesOp'), 'IPC 注册 modules:coursewareOp / modules:slidesOp')
  eq(handlers.size, 18, 'modules IPC 共 18 个通道（M3 8 + M4a 6 + M4b 2 + M4c 2）')
  const ipcCw = await handlers.get('modules:coursewareOp')({}, { action: 'designCheck', projectId, artifactId: ca })
  ok(ipcCw.ok && ipcCw.design.completeness === 1, 'IPC modules:coursewareOp 可调用')
  const ipcSl = await handlers.get('modules:slidesOp')({}, { action: 'rehearsal', projectId, artifactId: sa })
  ok(ipcSl.ok && ipcSl.slideCount >= 3, 'IPC modules:slidesOp 可调用')

  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }

  console.log(`\nM4b 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
