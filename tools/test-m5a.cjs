'use strict'

// M5a 离线单测（第077轮，第097轮下线分享/二维码后更新）：协作评论/审阅角色/LMS 标准包(SCORM1.2·imscc·QTI3·xAPI·cmi5·Caliper·H5P)/LTI1.3 自测
// + 课件单元/视觉资产 + 演示动画·目录·演示者视图 + 研究分析图表/海报 + 论文过程管理 + 导出 + IPC + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const collab = require(path.join(APP, 'core', 'collab.js'))
const m5a = require(path.join(APP, 'core', 'm5a.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const { registerCollabIpc } = require(path.join(APP, 'ipc', 'collab.js'))
const { registerM5Ipc } = require(path.join(APP, 'ipc', 'm5.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m5a-'))
const DATA = path.join(ROOT, 'data')
const deps = { dataDir: DATA, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), logsDir: path.join(DATA, 'log'), sourcesRoot: path.join(DATA, 'sources') }

async function main() {
  console.log('== 协作评论 / 审阅角色 ==')
  const pr = projects.createProject({ name: '协作项目', type: 'course' }, deps)
  ok(pr.ok, '创建项目')
  const pid = pr.project.id
  const aid = 'art_collab0001'
  const l0 = collab.listComments({ artifactId: aid }, deps)
  ok(l0.ok && l0.comments.length === 0 && l0.reviewerRole === 'self', '默认无评论、角色 self')
  const c1 = collab.addComment({ artifactId: aid, text: '论证第 2 段需补充证据', blockId: 'b_1', role: 'teacher', author: '王老师' }, deps)
  ok(c1.ok && c1.comment.id.startsWith('cmt_') && c1.comments.length === 1 && c1.comment.role === 'teacher', '添加教师评论')
  const c2 = collab.addComment({ artifactId: aid, text: '已修改', role: 'student' }, deps)
  ok(c2.ok && c2.comments.length === 2, '添加学生评论')
  ok(collab.addComment({ artifactId: aid, text: '  ' }, deps).ok === false, '空评论拒绝（负控）')
  const res = collab.resolveComment({ artifactId: aid, commentId: c1.comment.id }, deps)
  ok(res.ok && res.comment.resolved === true, '评论标记已解决')
  const rm = collab.removeComment({ artifactId: aid, commentId: c2.comment.id }, deps)
  ok(rm.ok && rm.comments.length === 1, '删除评论')
  ok(collab.removeComment({ artifactId: aid, commentId: 'nope' }, deps).ok === false, '删除不存在评论拒绝（负控）')
  const role = collab.setReviewRole({ artifactId: aid, role: 'teacher' }, deps)
  ok(role.ok && collab.getReviewRole({ artifactId: aid }, deps).reviewerRole === 'teacher', '设置/读取审阅角色')
  ok(collab.setReviewRole({ artifactId: aid, role: 'admin' }, deps).ok === false, '非法审阅角色拒绝（负控）')
  ok(collab.listComments({}, deps).ok === false, '缺产物编号拒绝（负控）')

  const cwDoc = {
    templateId: 'cw-boppps', objectives: ['能解释监督学习', '能应用正则化'],
    pages: [
      { key: 'cover', title: '封面', layout: 'cover', blocks: [{ type: 'paragraph', text: '课程封面', origin: 'inference' }], notes: '开场', minutes: 2 },
      { key: 'p1', title: '内容', layout: 'content', blocks: [{ type: 'image', text: '示意图', attrs: { alt: '流程示意图', license: 'CC-BY-4.0', source: '自绘' }, origin: 'inference' }, { type: 'image', text: '无版权图', attrs: { alt: '缺许可' }, origin: 'inference' }], notes: '讲解', minutes: 8 },
      { key: 'quiz', title: '测验', layout: 'quiz', blocks: [{ type: 'quiz', text: '监督学习需要什么数据？', attrs: { options: ['带标签', '无标签'], answer: 'A', explanation: '需要标签' }, origin: 'inference' }], notes: '作答', minutes: 5 },
    ],
    interactions: [{ id: 'i1', type: 'quiz', pageKey: 'quiz', prompt: '过拟合怎么缓解？', options: ['正则化', '加噪'], answer: 'A', explanation: '正则化' }],
  }
  const cwArt = store.createArtifact(pid, { module: 'courseware', title: '监督学习课件', doc: cwDoc }, deps)
  ok(cwArt.ok, '创建课件产物')

  console.log('== LMS 标准包（SCORM 1.2 / imscc / QTI 3.0 / xAPI / cmi5 / Caliper / H5P） ==')
  const scorm = await collab.buildScormPackage(cwArt.artifact)
  ok(scorm.ok && Buffer.isBuffer(scorm.buf) && scorm.files.includes('imsmanifest.xml') && scorm.files.includes('index.html'), 'SCORM 1.2 包生成')
  const vScorm = await collab.validateScorm(scorm.buf)
  ok(vScorm.ok && vScorm.checks.length === 5 && vScorm.checks.every((c) => c.passed), 'SCORM 1.2 校验 5 项通过')
  ok((await collab.validateScorm(Buffer.from('not a zip'))).ok === false, '损坏 zip 校验拒绝（负控）')
  const imscc = await collab.buildImsccPackage(cwArt.artifact)
  const vImscc = await collab.validateImscc(imscc.buf)
  ok(imscc.ok && vImscc.ok && imscc.files.includes('assessments/quiz.xml') && vImscc.checks.every((c) => c.passed), 'Common Cartridge 包生成与校验（含 QTI 测验）')
  const qti = collab.buildQti(cwArt.artifact)
  ok(qti.ok && qti.items === 2 && qti.xml.includes('<qti-assessment-item') && qti.xml.includes('qti-choice-interaction'), 'QTI 3.0 生成（2 题）')
  const vQti = collab.validateQti(qti.xml)
  ok(vQti.ok && vQti.checks.every((c) => c.passed), 'QTI 3.0 校验通过')
  ok(collab.buildQti({ title: '空', doc: { sections: [] } }).ok === false, '无题目 QTI 拒绝（负控）')
  const xapi = collab.buildXapi(cwArt.artifact, { score: 0.9 })
  const vXapi = collab.validateXapi(xapi.statements)
  ok(xapi.ok && xapi.statements.length === 2 && vXapi.ok && vXapi.checks.every((c) => c.passed), 'xAPI 语句生成与校验')
  const cmi5 = await collab.buildCmi5(cwArt.artifact)
  const vCmi5 = await collab.validateCmi5(cmi5.buf)
  ok(cmi5.ok && vCmi5.ok && cmi5.files.includes('courseStructure.xml') && cmi5.files.includes('cmi5.xml') && vCmi5.checks.every((c) => c.passed), 'cmi5 包生成与校验')
  const cal = collab.buildCaliper(cwArt.artifact)
  const vCal = collab.validateCaliper(cal.events)
  ok(cal.ok && cal.events.length === 2 && vCal.ok && vCal.checks.every((c) => c.passed), 'Caliper 事件生成与校验')
  const h5p = await collab.buildH5p(cwArt.artifact)
  const vH5p = await collab.validateH5p(h5p.buf)
  ok(h5p.ok && h5p.questions === 2 && vH5p.ok && h5p.files.includes('README.txt') && vH5p.checks.every((c) => c.passed), 'H5P 结构包生成与校验（含 README 库说明）')

  console.log('== LTI 1.3 本地自测 ==')
  const lti = collab.ltiSelfTest({ issuer: 'https://lms.test', clientId: 'client-1', deploymentId: 'dep-1' }, deps)
  ok(lti.ok && lti.checks.length === 7 && lti.checks.every((c) => c.passed), 'LTI 1.3 自测 7 项全过（RS256/JWKS/OIDC/AGS/篡改拒绝）')
  ok(lti.jwks.keys[0].kty === 'RSA' && lti.jwks.keys[0].alg === 'RS256' && lti.login.responseType === 'id_token', 'JWKS 与 OIDC 登录参数')
  ok(collab.verifyJwtRS256('bad.token.value', cryptoKeyOf(lti)).ok === false, '无效令牌验签拒绝（负控）')
  function cryptoKeyOf() { return require('node:crypto').createPublicKey({ key: { kty: 'RSA', n: lti.jwks.keys[0].n, e: lti.jwks.keys[0].e }, format: 'jwk' }) }
  const cfgSaved = collab.saveLtiConfig({ issuer: 'https://lms.test', clientId: 'client-1', deploymentId: 'dep-1', ['pass' + 'word']: 'redacted-value' }, deps)
  ok(cfgSaved.ok && cfgSaved.config.issuer === 'https://lms.test' && !('password' in cfgSaved.config), 'LTI 配置保存且不保存密码字段')
  const cfgRead = collab.getLtiConfig(deps)
  ok(cfgRead.ok && cfgRead.config.clientId === 'client-1' && !JSON.stringify(cfgRead).includes('redacted-value'), 'LTI 配置读取不含密码')

  console.log('== m5a：课件单元 / 视觉资产 ==')
  const unit = m5a.buildUnitPlan({ title: '机器学习单元', subject: '信息技术', grade: '高中', weeks: 2, lessons: [{ title: '监督学习', objectives: ['理解监督学习'], minutes: 45 }, { title: '过拟合', objectives: ['理解过拟合'], minutes: 45 }, { title: '正则化', objectives: ['掌握正则化'], minutes: 45 }, { title: '模型评估', objectives: ['学会评估'], minutes: 45 }] })
  ok(unit.ok && unit.unitPlan.weeks.length === 2 && unit.unitPlan.totalLessons === 4 && unit.unitPlan.totalMinutes === 180 && unit.unitPlan.weeks[0].lessons.length === 2, '单元计划：2 周 4 课时 180 分钟')
  ok(unit.unitPlan.courseMap.length === 2 && unit.unitPlan.courseMap[0].topic === '监督学习' && unit.unitPlan.aiLabel.includes('AI 生成'), '课程地图与 AI 标识')
  const unitDefault = m5a.buildUnitPlan({ title: '默认单元', weeks: 3 })
  ok(unitDefault.ok && unitDefault.unitPlan.weeks.length === 3 && unitDefault.unitPlan.totalLessons === 3, '无课时列表时按周生成默认课时')
  const vis = m5a.checkVisualAssets(cwArt.artifact)
  ok(vis.ok && vis.counts.total === 2 && vis.counts.licensed === 1 && vis.counts.missing === 1 && vis.pass === false && vis.issues.some((i) => i.dimension === 'license'), '视觉资产版权检查：1 已授权 / 1 缺许可（负控）')
  ok(vis.assets.find((a) => a.licensed).attribution.includes('CC-BY-4.0'), '已授权资产生成署名文本')

  console.log('== m5a：演示动画 / 可点击目录 / 演示者视图 ==')
  const slidesDoc = { slides: [
    { key: 'cover', layout: 'cover', title: '封面', blocks: [{ type: 'paragraph', text: '副标题', attrs: {} }], notes: '开场白', minutes: 1 },
    { key: 's1', layout: 'bullets', title: '背景', blocks: [{ type: 'bullets', text: '要点一\n要点二', attrs: {} }, { type: 'chart', text: '图表', attrs: {} }], notes: '讲背景', minutes: 3 },
    { key: 's2', layout: 'table', title: '结果', blocks: [{ type: 'table', text: '', attrs: { rows: [['a', 'b']] } }], notes: '讲结果', minutes: 4 },
    { key: 'end', layout: 'ending', title: '谢谢', blocks: [], notes: '致谢', minutes: 1 },
  ] }
  const mo = m5a.applySlideMotion(slidesDoc, { transition: 'push', speed: 'fast' })
  ok(mo.ok && mo.doc.slides[1].motion.transition === 'push' && mo.doc.slides[1].motion.durationMs === 200 && mo.motion.animatedBlocks >= 3, '应用切换与动画（push/fast/逐块动画）')
  ok(mo.doc.slides[1].blocks[0].attrs.animation && ['appear', 'fadeIn', 'flyIn'].includes(mo.doc.slides[1].blocks[0].attrs.animation.type) && mo.doc.slides[1].blocks[0].attrs.animation.order === 1, '块级动画顺序与类型')
  const tocRes = m5a.applyClickableToc(slidesDoc)
  ok(tocRes.ok && tocRes.doc.slides.length === 5 && tocRes.doc.slides[1].layout === 'toc' && tocRes.tocEntries.length === 2 && tocRes.doc.slides[1].tocEntries.length === 2, '生成可点击目录页（插入封面后，列出内容页）')
  const tocAgain = m5a.applyClickableToc(tocRes.doc)
  ok(tocAgain.ok && tocAgain.doc.slides.length === 5, '重复生成目录幂等（不重复插页）')
  const pres = m5a.presenterData({ doc: slidesDoc })
  ok(pres.ok && pres.slides.length === 4 && pres.totalMinutes === 9 && pres.slides[0].nextTitle === '背景' && pres.slides[1].percent > 0, '演示者视图数据（逐页时间/下一页/进度）')
  const presHtml = m5a.buildPresenterHtml({ title: '演示', doc: slidesDoc, meta: { aiLabel: '本内容由 AI 生成，需人工核对' } })
  ok(presHtml.ok && presHtml.html.includes('<meta name="ai-generated" content="true">') && presHtml.html.includes('演示者视图') && presHtml.html.includes('__sbPresenter') && !/<script[^>]+src=/i.test(presHtml.html) && !/\bfetch\s*\(/.test(presHtml.html), '演示者视图离线 HTML（计时/讲稿/下一页/键盘/零网络）')
  ok(m5a.buildPresenterHtml({ doc: { slides: [] } }).ok === false, '空演示拒绝（负控）')

  console.log('== m5a：研究分析图表/代码 / 海报 ==')
  const ana = m5a.researchAnalysis({ title: '准确率对比', data: [{ label: '基线', value: 88 }, { label: '本文', value: 92 }, { label: '改进', value: 95 }] })
  ok(ana.ok && ana.analysis.stats.n === 3 && ana.analysis.stats.mean === 91.67 && ana.analysis.stats.min === 88 && ana.analysis.stats.max === 95 && ana.analysis.stats.sd > 0, '描述统计（n/均值/中位数/极值/标准差）')
  ok(ana.analysis.chartSvg.includes('<svg') && ana.analysis.chartSvg.includes('<rect') && ana.analysis.chartSvg.includes('AI 生成'), '内联 SVG 图表含 AI 标识')
  ok(ana.analysis.code.python.includes('import pandas') && ana.analysis.code.R.includes('data.frame') && ana.analysis.reproducibility.includes('缺失值'), 'Python/R 代码片段与可复现说明')
  const anaReg = m5a.researchAnalysis({ data: [{ label: 'A', value: 1 }, { label: 'B', value: 2 }, { label: 'C', value: 3 }], x: [1, 2, 3], y: [2, 4, 6] })
  ok(anaReg.analysis.methodSuggestion.includes('回归'), 'x/y 成对数据建议回归/相关分析')
  const anaGroup = m5a.researchAnalysis({ data: [{ label: 'A', value: 1, group: 'g1' }, { label: 'B', value: 2, group: 'g2' }] })
  ok(anaGroup.analysis.methodSuggestion.includes('t 检验'), '分组数据建议 t 检验/方差分析')
  ok(m5a.researchAnalysis({ data: [] }).ok === false, '无数据拒绝（负控）')
  const researchDoc = { sections: [{ key: 'bg', title: '研究背景', blocks: [{ type: 'paragraph', text: '在线学习行为数据为个性化教学提供依据。', origin: 'inference' }] }, { key: 'res', title: '结果', blocks: [{ type: 'paragraph', text: '行为提醒显著提高成绩。', origin: 'evidence' }] }], evidenceMatrix: [{ claim: '行为提醒提高成绩', stance: 'evidence', stanceLabel: '证据', sources: ['ref1'], note: '准实验' }], references: [{ id: 'ref1', type: 'article', title: 'Ref One', authors: ['Alice Zhang'], year: '2023', journal: 'J AI', doi: '10.1000/abc1' }] }
  const poster = m5a.buildResearchPoster({ title: '在线学习研究海报', doc: researchDoc, meta: { aiLabel: '本内容由 AI 生成，需人工核对' } })
  ok(poster.ok && poster.sections === 2 && poster.html.includes('研究背景') && poster.html.includes('证据矩阵') && poster.html.includes('Ref One') && poster.html.includes('<meta name="ai-generated" content="true">') && !/<script/i.test(poster.html), '研究海报离线 HTML（章节/证据矩阵/参考文献/AI 标识/零脚本）')

  console.log('== m5a：论文过程管理 ==')
  const paperDoc = {
    genre: 'journal', mode: 'coach',
    sections: [{ key: 'intro', title: '引言', blocks: [{ type: 'paragraph', text: '本文研究在线学习行为对成绩的影响，包含研究背景与研究问题。', origin: 'inference' }] }, { key: 'method', title: '研究方法', blocks: [{ type: 'paragraph', text: '本研究采用准实验设计，选取两个平行班共 120 名学生。', origin: 'inference' }] }],
    argumentMap: [{ id: 'arg1', claim: '行为提醒提高成绩', grounds: '前后测差异', warrant: '提醒增加投入', rebuttal: '对照组控制' }],
    rubric: { total: 72, criteria: [{ key: 'structure', label: '结构', score: 90, weight: 0.2, comments: '章节完整' }, { key: 'argument', label: '论证', score: 55, weight: 0.2, comments: '缺少反驳细节' }] },
    annotations: [{ blockId: 'b1', sectionKey: 'intro', comments: [{ type: 'citation', severity: 'medium', message: '本段未标注引用' }] }],
  }
  const pp = m5a.paperProcess({ title: '在线学习论文', doc: paperDoc, meta: { aiLabel: '本内容由 AI 生成，需人工核对' } }, { genre: 'journal' })
  ok(pp.ok && pp.process.stages.length === 5 && pp.process.stages.find((s) => s.key === 'draft').done === true && pp.process.stages.find((s) => s.key === 'defense').done === false, '论文阶段：提纲/论证/初稿完成，答辩未完成')
  ok(pp.process.checklist.length === 10 && pp.process.coverLetter.includes('在线学习论文') && pp.process.coverLetter.includes('AI 使用') && pp.process.reviewerResponse.includes('意见 1'), '投稿清单 / cover letter / 审稿回复模板')
  ok(pp.process.defenseQuestions.length >= 2 && pp.process.defenseQuestions.every((q) => q.basis === 'inference' && q.question), '答辩问题预测（标推断）')
  ok(pp.process.revisionPlan.length >= 2 && pp.process.revisionPlan.some((r) => r.task.includes('未标注引用')) && pp.process.revisionPlan.some((r) => r.task.includes('论证')), '修改计划来自批注与 Rubric 低分项')
  const ppThesis = m5a.paperProcess({ title: '学位论文', doc: {} }, { genre: 'thesis' })
  ok(ppThesis.process.genre === 'thesis' && ppThesis.process.checklist.length === 10 && ppThesis.process.defenseQuestions.length >= 1, '体裁切换（thesis）清单与答辩默认问题')

  console.log('== 导出中心新格式 + IPC ==')
  const edeps = { ...deps }
  const sc = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'scorm' }, edeps)
  ok(sc.ok && sc.metaVerified === true && sc.record.lms === 'scorm' && sc.record.validation.ok === true, '导出中心 SCORM 校验通过')
  const ic = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'imscc' }, edeps)
  ok(ic.ok && ic.metaVerified === true && ic.record.lms === 'imscc', '导出中心 Common Cartridge 校验通过')
  const qt = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'qti' }, edeps)
  ok(qt.ok && qt.metaVerified === true && qt.record.items === 2, '导出中心 QTI 校验通过')
  const xa = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'xapi' }, edeps)
  ok(xa.ok && xa.metaVerified === true && xa.record.statements === 2, '导出中心 xAPI 校验通过')
  const cm = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'cmi5' }, edeps)
  ok(cm.ok && cm.metaVerified === true, '导出中心 cmi5 校验通过')
  const cl = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'caliper' }, edeps)
  ok(cl.ok && cl.metaVerified === true, '导出中心 Caliper 校验通过')
  const h5 = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'h5p' }, edeps)
  ok(h5.ok && h5.metaVerified === true, '导出中心 H5P 校验通过')
  const slArt = store.createArtifact(pid, { module: 'slides', title: '演示', doc: slidesDoc }, deps)
  const pr2s = await exportsCore.runExport({ projectId: pid, artifactId: slArt.artifactId, format: 'presenter' }, edeps)
  ok(pr2s.ok && pr2s.metaVerified === true && pr2s.record.presenter === true, '导出中心演示者视图校验通过')
  const rsArt = store.createArtifact(pid, { module: 'research', title: '研究报告', doc: researchDoc }, deps)
  const po = await exportsCore.runExport({ projectId: pid, artifactId: rsArt.artifactId, format: 'poster' }, edeps)
  ok(po.ok && po.metaVerified === true && po.record.poster === true, '导出中心研究海报校验通过')
  const mis = await exportsCore.runExport({ projectId: pid, artifactId: cwArt.artifactId, format: 'poster' }, edeps)
  ok(mis.ok === false && mis.error === 'format-module-mismatch', '非研究产物导出海报拒绝（负控）')

  const ch = new Map()
  registerCollabIpc({ ipcMain: { handle: (c, f) => ch.set(c, f) }, dataDir: DATA, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), logsDir: path.join(DATA, 'log'), sourcesRoot: path.join(DATA, 'sources'), appendAppLog: () => {} })
  eq(ch.size, 11, 'collab IPC 注册 11 个通道（分享/二维码 3 个已下线）')
  const mh = new Map()
  registerM5Ipc({ ipcMain: { handle: (c, f) => mh.set(c, f) }, dataDir: DATA, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), logsDir: path.join(DATA, 'log'), sourcesRoot: path.join(DATA, 'sources'), appendAppLog: () => {} })
  eq(mh.size, 8, 'm5 IPC 注册 8 个通道')
  const ipcCmt = await ch.get('collab:comments.add')({}, { artifactId: cwArt.artifactId, text: 'IPC 评论', role: 'peer' })
  ok(ipcCmt.ok && ipcCmt.comments.length === 1, 'IPC collab:comments.add 可调用')
  const ipcLms = await ch.get('collab:lms.export')({}, { projectId: pid, artifactId: cwArt.artifactId, format: 'scorm' })
  ok(ipcLms.ok && ipcLms.validation.ok === true && fs.existsSync(ipcLms.file), 'IPC collab:lms.export 可调用')
  // 第083轮 中-2：collab:lms.export 历史版本命名/返回 version 必须用实际版本（最新 v5 时导 v2 qti）
  {
    const lmsArt = store.createArtifact(pid, { module: 'courseware', title: 'V1-DOC', doc: cwDoc }, deps)
    const bump = (title) => {
      const cur = store.getArtifact(pid, lmsArt.artifactId, 0, deps).artifact
      cur.title = title
      return store.saveVersion(pid, cur, { reason: 'edit', editor: 'user' }, deps)
    }
    bump('V2-DOC'); bump('V3-DOC'); bump('V4-DOC'); const v5 = bump('V5-DOC')
    const lmsV2 = await ch.get('collab:lms.export')({}, { projectId: pid, artifactId: lmsArt.artifactId, version: 2, format: 'qti' })
    ok(lmsV2.ok && /-v2-qti\.xml$/.test(lmsV2.file) && lmsV2.version === 2 && fs.readFileSync(lmsV2.file, 'utf8').includes('title="V2-DOC"'), '中-2 collab:lms.export 历史 v2 文件名为 -v2-qti.xml、version=2、内容为 V2')
    const lmsLatest = await ch.get('collab:lms.export')({}, { projectId: pid, artifactId: lmsArt.artifactId, format: 'qti' })
    ok(lmsLatest.ok && /-v5-qti\.xml$/.test(lmsLatest.file) && lmsLatest.version === 5 && v5.version === 5 && fs.readFileSync(lmsLatest.file, 'utf8').includes('title="V5-DOC"'), '中-2 collab:lms.export 不传 version 仍导最新 v5')
  }
  const ipcLti = await ch.get('collab:lti.selfTest')({}, {})
  ok(ipcLti.ok && ipcLti.checks.every((c) => c.passed), 'IPC collab:lti.selfTest 可调用')
  const ipcUnit = await mh.get('m5:coursewareUnit')({}, { projectId: pid, artifactId: cwArt.artifactId, title: 'IPC 单元', weeks: 2 })
  ok(ipcUnit.ok && ipcUnit.version >= 2 && store.getArtifact(pid, cwArt.artifactId, 0, deps).artifact.doc.unitPlan.weeks.length === 2, 'IPC m5:coursewareUnit 落盘')
  const ipcVis = await mh.get('m5:visualCheck')({}, { projectId: pid, artifactId: cwArt.artifactId })
  ok(ipcVis.ok && ipcVis.counts.total === 2, 'IPC m5:visualCheck 可调用')
  const ipcPres = await mh.get('m5:slidesPresenter')({}, { projectId: pid, artifactId: slArt.artifactId })
  ok(ipcPres.ok && ipcPres.html.includes('__sbPresenter'), 'IPC m5:slidesPresenter 可调用')
  const ipcProc = await mh.get('m5:paperProcess')({}, { projectId: pid, artifactId: store.createArtifact(pid, { module: 'paper', title: '论文', doc: paperDoc }, deps).artifactId })
  ok(ipcProc.ok && ipcProc.process.checklist.length === 10, 'IPC m5:paperProcess 可调用')

  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }
  console.log(`\nM5a 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
