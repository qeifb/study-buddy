'use strict'

// M3a 离线单测（第070轮）：导图 / 总结 / 建议 P0 + 结构化生成链路 + 溯源 + 局部 AI + 分析 + 诊断/错题 + 导出
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const common = require(path.join(APP, 'core', 'experts', 'common.js'))
const outline = require(path.join(APP, 'core', 'experts', 'outline.js'))
const summary = require(path.join(APP, 'core', 'experts', 'summary.js'))
const advice = require(path.join(APP, 'core', 'experts', 'advice.js'))
const experts = require(path.join(APP, 'core', 'experts', 'index.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const sources = require(path.join(APP, 'core', 'sources.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const ops = require(path.join(APP, 'core', 'artifacts', 'ops.js'))
const profileCore = require(path.join(APP, 'core', 'profile.js'))
const templates = require(path.join(APP, 'core', 'templates', 'store.js'))
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const renderData = require(path.join(APP, 'core', 'exports', 'render-data.js'))
const { registerModulesIpc } = require(path.join(APP, 'ipc', 'modules.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) {
  if (cond) { pass++ } else { fail++; failures.push(name); console.log('  FAIL ' + name) }
}
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m3a-'))
const DATA = path.join(ROOT, 'data')
const LOGS = path.join(DATA, 'log')
fs.mkdirSync(LOGS, { recursive: true })
const LOG_FILE = path.join(LOGS, '机器学习基础.md')
const LOG_TEXT = [
  '# 机器学习基础',
  '',
  '- 类型：课程笔记',
  '- 时长：03:20',
  '- 转写段数：3',
  '',
  '## 转写稿',
  '',
  '- [00:10] 监督学习需要带标签的数据，模型从输入到标签学习映射关系。',
  '- [01:23] 过拟合是指模型在训练集表现好但在测试集表现差，需要通过正则化或增加数据缓解。',
  '- [02:40] 无监督学习不需要标签，常见方法包括聚类和降维。',
  '',
  '<!-- @@TRANSCRIPT-END@@ -->',
  '',
].join('\n')
fs.writeFileSync(LOG_FILE, LOG_TEXT, 'utf8')

const logs = []
const deps = {
  dataDir: DATA,
  logsDir: LOGS,
  projectsRoot: path.join(DATA, 'projects'),
  exportsDir: path.join(DATA, 'exports'),
  sourcesRoot: path.join(DATA, 'sources'),
  readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }),
  log: (t) => logs.push(String(t)),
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

const TINY_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

async function main() {
  console.log('== common：JSON 解析 / 思考段剥离 / 重试 / 无 Key 降级 ==')
  const p1 = common.extractJson('<think>先想想 {bad}</think>\n```json\n{"a":1,"b":{"c":2}}\n```')
  ok(p1.ok && p1.data.a === 1 && p1.data.b.c === 2, 'extractJson 剥离思考段与代码围栏')
  const p2 = common.extractJson('前言 {"a":"含 } 字符"} 后记')
  ok(p2.ok && p2.data.a === '含 } 字符', 'extractJson 从后往前找完整对象且正确处理字符串内花括号')
  ok(!common.extractJson('{"a":1').ok, 'extractJson 截断 JSON 明确失败（不静默成功）')
  const retryChat = fakeChat(['这不是 JSON', '{"ok":true}'])
  const gj = await common.generateJson({ deps: { chat: retryChat }, system: 's', user: 'u', retries: 1 })
  ok(gj.ok && gj.data.ok === true && gj.attempts === 2 && retryChat.calls.length === 2, 'generateJson 非 JSON 自动重试 1 次后成功')
  let badErr = null
  try { await common.generateJson({ deps: { chat: fakeChat(['no', 'still no']) }, system: 's', user: 'u', retries: 1 }) } catch (e) { badErr = e }
  ok(Boolean(badErr && badErr.code === 'ai-bad-json'), 'generateJson 连续失败抛 ai-bad-json 明确报错')
  const noKey = await experts.generate({ module: 'outline', projectId: 'prj_nonexistent' }, { dataDir: DATA, hasKey: () => false, chat: fakeChat([]) })
  ok(noKey.ok === false, '无 Key / 无效项目明确失败')

  console.log('== 项目 + 素材 + 生成导图（溯源 / 时间戳 / 原话推断） ==')
  const pr = projects.createProject({ name: '机器学习入门', type: 'course' }, deps)
  ok(pr.ok, '创建项目')
  const projectId = pr.project.id
  const att = projects.attachSource(projectId, 'log:机器学习基础.md', deps)
  ok(att.ok && att.project.sources.includes('log:机器学习基础.md'), '关联日志素材')
  const ls = sources.listSources({}, deps)
  ok(ls.ok && ls.sources.some((s) => s.id === 'log:机器学习基础.md'), '素材列表含日志源')

  const outlineJson = {
    nodes: [
      {
        text: '监督学习',
        origin: 'source',
        quote: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。',
        children: [
          { text: '过拟合', origin: 'source', quote: '过拟合是指模型在训练集表现好但在测试集表现差', children: [] },
          { text: '聚类', origin: 'inference', children: [] },
          { text: '虚构节点', origin: 'source', quote: '这句话在素材里根本不存在', children: [] },
        ],
      },
    ],
  }
  const chat1 = fakeChat([JSON.stringify(outlineJson)])
  deps.chat = chat1
  deps.hasKey = () => true
  const g1 = await experts.generate({ projectId, module: 'outline', title: '监督学习导图', templateId: 'outline-default' }, deps)
  ok(g1.ok, '导图结构化生成成功')
  eq(g1.templateId, 'outline-default', '导图模板 id')
  eq(g1.model, 'strong-model', '模型分级路由使用 strong 模型')
  eq(g1.promptVer, outline.PROMPT_VER, 'promptVer 写入')
  const rootNode = g1.artifact.doc.nodes[0]
  eq(rootNode.text, '监督学习', '根节点文字')
  eq(rootNode.origin, 'source', '有原文依据节点 origin=source')
  ok(Array.isArray(rootNode.anchors) && rootNode.anchors.length === 1 && rootNode.anchors[0].verified === true, '根节点锚点已核验 verified=true')
  eq(rootNode.anchors[0].locator.timestamp, 10, '根节点定位到时间戳 00:10=10s')
  const fitNode = rootNode.children.find((n) => n.text === '过拟合')
  ok(fitNode && fitNode.anchors[0] && fitNode.anchors[0].locator.timestamp === 83 && fitNode.anchors[0].verified, '子节点定位到时间戳 01:23=83s')
  const clusterNode = rootNode.children.find((n) => n.text === '聚类')
  ok(clusterNode && clusterNode.origin === 'inference' && clusterNode.anchors.length === 0, '无引文节点标为推断')
  const fakeNode = rootNode.children.find((n) => n.text === '虚构节点')
  ok(fakeNode && fakeNode.origin === 'inference' && fakeNode.anchors.length === 0, '负控：模型伪造引文不被当作原文依据（无锚点且降为推断）')
  const pv = outline.provenanceSummary(g1.artifact.doc)
  ok(pv.total === 4 && pv.withAnchors === 2 && pv.verified === 2, '导图溯源汇总：4 节点 / 2 带锚点 / 2 通过')

  // 负控：直接伪造锚点保存 → verified:false
  const forged = store.createArtifact(projectId, {
    module: 'summary',
    title: '伪造引用负控',
    sourceRefs: ['log:机器学习基础.md'],
    doc: { sections: [{ title: 'x', blocks: [{ type: 'paragraph', text: '伪造结论', origin: 'source', anchors: [{ sourceId: 'log:机器学习基础.md', quote: '完全不存在的伪造引文', locator: { timestamp: 5 } }] }] }] },
  }, deps)
  ok(forged.ok, '创建伪造引用负控产物')
  const forgedBlock = forged.artifact.doc.sections[0].blocks[0]
  ok(forgedBlock.anchors[0].verified === false, '负控：伪造引用保存后被核验为 verified=false')

  console.log('== 缓存：同输入命中 / 画像变化失效 ==')
  const beforeCalls = chat1.calls.length
  deps.chat = fakeChat([JSON.stringify({ nodes: [{ text: '不应被调用', children: [] }] })])
  const g2 = await experts.generate({ projectId, artifactId: g1.artifactId, module: 'outline', title: '监督学习导图', templateId: 'outline-default' }, deps)
  ok(g2.ok && g2.cached === true, '相同素材+模板+画像+模型命中缓存')
  eq(deps.chat.calls.length, 0, '缓存命中不重复调用模型')
  ok(logs.some((l) => l.includes('缓存命中')), '缓存命中写日志')
  eq(g2.artifact.doc.nodes[0].text, '监督学习', '缓存结果内容一致')
  ok(g2.version === g1.version + 1, '缓存命中仍生成新版本（不覆盖旧版本）')

  profileCore.setProfile({ role: 'teacher', stage: '高中', major: '信息技术', level: '教师备课' }, deps)
  const chatTeacher = fakeChat([JSON.stringify({ nodes: [{ text: '教师视角：监督学习教学结构', origin: 'inference', children: [{ text: '课堂提问链', origin: 'inference' }] }] })])
  deps.chat = chatTeacher
  const g3 = await experts.generate({ projectId, module: 'outline', title: '教师版导图', templateId: 'outline-default' }, deps)
  ok(g3.ok && g3.cached === false, '画像变化后缓存失效重新生成')
  ok(chatTeacher.calls.length === 1, '缓存失效后调用模型一次')
  ok(g3.profileHash !== g1.profileHash, 'profileHash 随画像变化')
  ok(g3.artifact.doc.nodes[0].text.includes('教师视角'), '教师画像输出不同内容')
  ok(chatTeacher.calls[0].messages.some((m) => /教师备课/.test(m.content || '')), '画像摘要已注入提示词')

  console.log('== 导图局部 AI 操作（只改目标节点 / 锁定拒绝 / 出题 / 闪卡） ==')
  const targetNode = g1.artifact.doc.nodes[0].children.find((n) => n.text === '过拟合')
  const otherNode = g1.artifact.doc.nodes[0].children.find((n) => n.text === '聚类')
  const otherTextBefore = otherNode.text
  const localDeps = { ...deps, rewrite: async ({ text, op }) => (op === 'expand' ? text + '（扩写：可用正则化、增加数据或早停缓解）' : text) }
  const op1 = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: targetNode.id, op: 'expand' }, localDeps)
  ok(op1.ok && op1.changed === true, '节点扩写成功')
  eq(op1.version, g2.version + 1, '局部操作保存新版本')
  const afterArt = store.getArtifact(projectId, g1.artifactId, 0, deps)
  const nodeAfter = outline.findNode(afterArt.artifact.doc, targetNode.id).block
  const otherAfter = outline.findNode(afterArt.artifact.doc, otherNode.id).block
  ok(nodeAfter.text.includes('扩写：可用正则化'), '目标节点文字已更新')
  eq(otherAfter.text, otherTextBefore, '局部操作不影响其他分支节点')
  const opBad = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: targetNode.id, op: 'unknown' }, localDeps)
  ok(opBad.ok === false && opBad.error === 'unsupported-op', '不支持的局部操作明确拒绝')
  const opMiss = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: 'n_missing', op: 'expand' }, localDeps)
  ok(opMiss.ok === false && opMiss.error === 'node-not-found', '不存在的节点明确拒绝')

  // 锁定节点拒绝局部操作
  const latest = store.getArtifact(projectId, g1.artifactId, 0, deps).artifact
  ops.lockBlock(latest.doc, targetNode.id, true)
  store.saveVersion(projectId, latest, { reason: 'edit', editor: 'user', note: '锁定负控' }, deps)
  const opLocked = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: targetNode.id, op: 'condense' }, localDeps)
  ok(opLocked.ok === false && opLocked.error === 'block-locked', '负控：锁定节点被局部操作拒绝')
  const lockedDoc = store.getArtifact(projectId, g1.artifactId, 0, deps).artifact.doc
  ok(outline.findNode(lockedDoc, targetNode.id).block.text.includes('扩写：可用正则化'), '锁定节点内容保持不变')

  // 出题 + 闪卡（节点局部 AI）
  const quizChat = fakeChat([JSON.stringify({ quiz: [{ type: 'single', question: '缓解过拟合的方法不包括？', options: ['正则化', '增加数据', '删除测试集'], answer: 'C', explanation: '删除测试集不能缓解过拟合', difficulty: 'easy', concept: '过拟合' }] })])
  const opQuiz = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: otherNode.id, op: 'quiz' }, { ...deps, chat: quizChat, hasKey: () => true })
  ok(opQuiz.ok && opQuiz.generated && opQuiz.generated.quiz.length === 1, '节点出题成功')
  const fcChat = fakeChat([JSON.stringify({ flashcards: [{ front: '什么是聚类？', back: '无监督学习中把相似样本分组的降维/分组方法。' }] })])
  const opFc = await experts.localOp({ projectId, artifactId: g1.artifactId, nodeId: otherNode.id, op: 'flashcard' }, { ...deps, chat: fcChat, hasKey: () => true })
  ok(opFc.ok && opFc.generated && opFc.generated.flashcards.length === 1, '节点生成闪卡成功')
  const artWithGen = store.getArtifact(projectId, g1.artifactId, 0, deps).artifact
  ok(Array.isArray(outline.findNode(artWithGen.doc, otherNode.id).block.attrs.quiz), '节点 attrs.quiz 已持久化')
  ok(renderData.collectFlashcards(artWithGen).length >= 2, '节点出题/闪卡进入 Anki 卡片收集')

  console.log('== 总结：10 模板 / 覆盖度 / 矛盾 / 重复 / 溯源 / 过期检测 / 转闪卡自测 ==')
  const sumTpls = templates.listTemplates({ module: 'summary' }, deps).templates.filter((t) => t.builtin)
  eq(sumTpls.length, 10, '内置总结模板 10 个')
  const summaryJson = {
    sections: [
      { key: 'cues', title: '线索问题', blocks: [{ type: 'bullets', text: '什么是监督学习？\n过拟合如何缓解？', origin: 'inference' }] },
      {
        key: 'notes',
        title: '课堂笔记',
        blocks: [
          { type: 'paragraph', text: '监督学习需要带标签的数据。', origin: 'source', quote: '监督学习需要带标签的数据' },
          { type: 'paragraph', text: '过拟合是指模型在训练集表现好但在测试集表现差。', origin: 'source', quote: '过拟合是指模型在训练集表现好但在测试集表现差' },
          { type: 'paragraph', text: '监督学习不需要带标签的数据。', origin: 'inference' },
          { type: 'paragraph', text: '监督学习需要带标签的数据。', origin: 'source', quote: '监督学习需要带标签的数据' },
          { type: 'paragraph', text: '这是编造引文的句子。', origin: 'source', quote: '编造引文不存在的句子' },
        ],
      },
      { key: 'summary', title: '课后总结', blocks: [{ type: 'paragraph', text: '资料未提及：具体正则化参数', origin: 'unstated' }] },
    ],
  }
  deps.chat = fakeChat([JSON.stringify(summaryJson)])
  const s1 = await experts.generate({ projectId, module: 'summary', title: '康奈尔笔记', templateId: 'summary-cornell' }, deps)
  ok(s1.ok, '总结结构化生成成功')
  eq(s1.artifact.doc.sections.map((s) => s.title).join('|'), '线索问题|课堂笔记|课后总结', '康奈尔模板小节结构一致')
  const notesSec = s1.artifact.doc.sections[1]
  ok(notesSec.blocks[0].anchors.length === 1 && notesSec.blocks[0].anchors[0].verified, '总结结论引用核验通过')
  ok(notesSec.blocks[4].anchors.length === 0 && notesSec.blocks[4].origin === 'inference', '负控：总结编造引文降为推断')
  const an1 = experts.analyze({ projectId, artifactId: s1.artifactId }, deps)
  ok(an1.ok && an1.module === 'summary', '总结质量分析返回 ok')
  eq(an1.coverage.total, 3, '覆盖度小节总数 3')
  eq(an1.coverage.covered, 2, '覆盖度：2 个小节有实质内容')
  ok(an1.coverage.missingSections.includes('课后总结'), '覆盖度识别未提及小节')
  ok(an1.contradictions.length >= 1 && an1.contradictions.some((c) => c.basis === '否定极性相反'), '矛盾检测命中否定极性冲突')
  ok(an1.duplicates.length >= 1, '重复检测命中重复内容')
  ok(an1.anchorStats.totalAnchors === 3 && an1.anchorStats.verifiedAnchors === 3, '引文核验统计 3/3 通过')
  ok(an1.stale.stale === false, '源未变时 stale=false')
  ok(an1.issues.some((i) => i.dimension === 'coverage') && an1.issues.some((i) => i.dimension === 'consistency'), '问题清单含覆盖度与一致性')
  // 模板切换：换一页纸模板结构不同
  deps.chat = fakeChat([JSON.stringify({ sections: [{ key: 'main', title: '核心主旨', blocks: [{ type: 'paragraph', text: '监督学习用带标签数据学习映射。', origin: 'source', quote: '监督学习需要带标签的数据' }] }, { key: 'framework', title: '知识框架', blocks: [{ type: 'bullets', text: '监督学习\n无监督学习', origin: 'inference' }] }] })])
  const s2 = await experts.generate({ projectId, module: 'summary', title: '一页纸', templateId: 'summary-onepage' }, deps)
  ok(s2.ok && s2.artifact.doc.sections.length >= 2 && s2.artifact.doc.sections[0].title === '核心主旨', '模板切换后总结结构变化（一页纸模板）')
  ok(s2.artifact.doc.sections.length !== s1.artifact.doc.sections.length, '不同模板小节数不同')

  // 源修改 → 需更新（在正文结束标记前插入，确保进入转写稿）
  fs.writeFileSync(LOG_FILE, LOG_TEXT.replace('<!-- @@TRANSCRIPT-END@@ -->', '- [03:10] 新增内容：模型评估需要划分验证集。\n\n<!-- @@TRANSCRIPT-END@@ -->'), 'utf8')
  const anStale = experts.analyze({ projectId, artifactId: s1.artifactId }, deps)
  ok(anStale.ok && anStale.stale.stale === true && anStale.stale.changed.some((c) => c.sourceId === 'log:机器学习基础.md'), '修改源后总结标 stale=true（需更新）')
  ok(anStale.issues.some((i) => i.dimension === 'stale'), '过期问题进入问题清单')
  // 还原源文件，避免影响后续断言
  fs.writeFileSync(LOG_FILE, LOG_TEXT, 'utf8')

  // 一键转闪卡 / 自测
  const convFc = await experts.convert({ projectId, artifactId: s1.artifactId, to: 'flashcards' }, deps)
  ok(convFc.ok && convFc.cards >= 1, '总结一键转闪卡成功')
  const artFc = store.getArtifact(projectId, s1.artifactId, 0, deps).artifact
  ok(artFc.doc.sections.some((s) => s.title === '闪卡' && s.blocks.some((b) => b.type === 'flashcard')), '闪卡小节已写入新版本')
  ok(renderData.collectFlashcards(artFc).length >= 1, '总结闪卡可被 Anki 导出收集')
  const convQ = await experts.convert({ projectId, artifactId: s1.artifactId, to: 'quiz' }, deps)
  ok(convQ.ok && convQ.quiz >= 1, '总结一键转自测成功')
  const artQ = store.getArtifact(projectId, s1.artifactId, 0, deps).artifact
  ok(artQ.doc.sections.some((s) => s.title === '自测题' && s.blocks.some((b) => b.type === 'quiz')), '自测题小节已写入新版本')
  const convBad = await experts.convert({ projectId, artifactId: g1.artifactId, to: 'flashcards' }, deps)
  ok(convBad.ok === false && convBad.error === 'unsupported-module', '非总结产物转闪卡明确拒绝')

  console.log('== 总结导出：MD / HTML / DOCX / Anki / 长图 PNG（AI 标识读回） ==')
  const mdR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'md' }, deps)
  ok(mdR.ok && mdR.metaVerified && /^ai-generated: true$/m.test(fs.readFileSync(mdR.file, 'utf8')), 'MD 导出含 AI frontmatter')
  const htmlR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'html' }, deps)
  ok(htmlR.ok && htmlR.metaVerified && !/<script/i.test(fs.readFileSync(htmlR.file, 'utf8')), 'HTML 导出零 script 且含 AI meta')
  const docxR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'docx' }, deps)
  ok(docxR.ok && docxR.metaVerified, 'DOCX 导出解包读回 AI 标识通过')
  const ankiR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'anki-csv' }, deps)
  ok(ankiR.ok && ankiR.metaVerified && fs.readFileSync(ankiR.file, 'utf8').includes('AI-Generated StudyBuddy'), 'Anki CSV 导出含 AI 标识与卡片')
  const pngR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'png' }, { ...deps, renderLongPng: async ({ html }) => { ok(/本内容由 AI 生成/.test(html), '长图渲染收到含 AI 标注的 HTML'); return TINY_PNG } })
  ok(pngR.ok && pngR.metaVerified && exportsCore.readPngText(fs.readFileSync(pngR.file)).hasAi, '总结长图 PNG 导出含 AI tEXt 标识')
  const MIN_PDF = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000068 00000 n \ntrailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n122\n%%EOF\n'
  const pdfR = await exportsCore.runExport({ projectId, artifactId: s1.artifactId, format: 'pdf' }, { ...deps, renderPdf: async ({ html }) => Buffer.from(MIN_PDF) })
  ok(pdfR.ok && pdfR.metaVerified, 'PDF 导出管线与 Info/XMP AI 标识增量写入可用（单测注入假渲染器）')

  console.log('== 学习建议：诊断自适应 / 多题型 / 批改 / 画像与错题本 / 再测 ==')
  const rec0 = advice.recommendDifficulty(profileCore.normalizeProfile({}))
  eq(rec0.difficulty, 'easy', '无掌握度记录时诊断从 easy 起步')
  profileCore.setProfile({ role: 'student', mastery: { 监督学习: 0.2 } }, deps)
  eq(advice.recommendDifficulty(profileCore.getProfile(deps)).difficulty, 'easy', '低掌握度推荐 easy')
  profileCore.setProfile({ mastery: { 监督学习: 0.9 } }, deps)
  eq(advice.recommendDifficulty(profileCore.getProfile(deps)).difficulty, 'hard', '高掌握度推荐 hard')
  profileCore.setProfile({ mastery: { 监督学习: 0.55 } }, deps)
  eq(advice.recommendDifficulty(profileCore.getProfile(deps)).difficulty, 'medium', '中等掌握度推荐 medium')

  const adviceJson = {
    sections: [
      { key: 'diagnosis', title: '难度诊断', blocks: [{ type: 'paragraph', text: '当前掌握度中等，建议先巩固带标签数据与过拟合概念。', origin: 'inference' }] },
      { key: 'mistakes', title: '易错点', blocks: [{ type: 'paragraph', text: '容易混淆监督学习与无监督学习。', origin: 'source', quote: '无监督学习不需要标签' }] },
      { key: 'route', title: '复习路线', blocks: [{ type: 'bullets', text: '先复习监督学习\n再做过拟合练习', origin: 'inference' }] },
    ],
    quiz: [
      { type: 'single', question: '监督学习需要什么数据？', options: ['无标签数据', '带标签数据', '只有测试集'], answer: 'B', explanation: '监督学习需要带标签的数据。', difficulty: 'easy', concept: '监督学习', origin: 'source', quote: '监督学习需要带标签的数据' },
      { type: 'multiple', question: '缓解过拟合的方法包括？', options: ['正则化', '增加数据', '删除训练集'], answer: ['A', 'B'], explanation: '正则化与增加数据都可缓解过拟合。', difficulty: 'medium', concept: '过拟合', origin: 'source', quote: '需要通过正则化或增加数据缓解' },
      { type: 'judge', question: '无监督学习不需要标签。', options: [], answer: true, explanation: '素材明确说明无监督学习不需要标签。', difficulty: 'easy', concept: '无监督学习', origin: 'source', quote: '无监督学习不需要标签' },
      { type: 'short', question: '监督学习如何学习映射？', options: [], answer: '需要带标签的数据；从输入到标签学习映射关系', explanation: '依据原文。', difficulty: 'medium', concept: '监督学习', origin: 'source', quote: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。' },
    ],
  }
  deps.chat = fakeChat([JSON.stringify(adviceJson)])
  const a1 = await experts.generate({ projectId, module: 'advice', title: '学习建议', templateId: 'advice-default' }, deps)
  ok(a1.ok && a1.artifact.doc.quiz.length === 4, '学习建议结构化生成（含 4 题多题型）')
  eq(a1.recommendedDifficulty, 'medium', '生成结果带自适应难度建议')
  ok(a1.artifact.doc.quiz[0].anchors.length === 1 && a1.artifact.doc.quiz[0].anchors[0].verified, '题目解析带来源锚点并核验')
  const grade = await experts.quiz({
    action: 'grade',
    projectId,
    artifactId: a1.artifactId,
    answers: {
      [a1.artifact.doc.quiz[0].id]: 'B',
      [a1.artifact.doc.quiz[1].id]: 'A,C', // 应为 A,B → 错
      [a1.artifact.doc.quiz[2].id]: 'true',
      [a1.artifact.doc.quiz[3].id]: '需要带标签的数据，从输入到标签学习映射关系',
    },
  }, deps)
  ok(grade.ok && grade.total === 4 && grade.correct === 3 && grade.score === 0.75, '批改：4 题对 3 题，得分 0.75')
  ok(grade.wrong.length === 1 && grade.wrong[0].type === 'multiple', '多选答案错误进入错题清单')
  eq(grade.errorBookAdded, 1, '错题加入错题本 1 题')
  ok(grade.masteryUpdated.length >= 4, '批改更新掌握度')
  const profAfter = profileCore.getProfile(deps)
  ok(profAfter.errorBook.length === 1 && profAfter.errorBook[0].question.includes('缓解过拟合'), '画像错题本记录错误题目')
  ok(typeof profAfter.mastery['过拟合'] === 'number' && profAfter.mastery['过拟合'] < 1, '错题对应知识点掌握度下降')
  ok(profAfter.mastery['监督学习'] > 0.5, '答对题目提升对应知识点掌握度')
  const artAfterGrade = store.getArtifact(projectId, a1.artifactId, 0, deps).artifact
  ok(artAfterGrade.doc.quiz.some((q) => q.lastResult && q.lastResult.correct === false), '批改结果写回题目 lastResult')
  ok(artAfterGrade.versionMeta && artAfterGrade.versionMeta.reason === 'edit', '批改保存新版本')

  // 错题再测：离线重放降级
  const retestOff = await experts.quiz({ action: 'retest', projectId, artifactId: a1.artifactId, count: 5 }, { ...deps, chat: undefined, hasKey: undefined })
  ok(retestOff.ok && retestOff.mode === 'replay' && retestOff.quiz.length === 1, '错题再测离线重放（1 题，明确降级模式）')
  ok(retestOff.quiz[0].explanation.includes('错题再测'), '重放题解析含上次错误')
  // 错题再测：AI 变式
  const retestChat = fakeChat([JSON.stringify({ quiz: [{ type: 'single', question: '变式：下列哪种方法能缓解过拟合？', options: ['正则化', '增大学习率', '删掉验证集'], answer: 'A', explanation: '正则化可缓解过拟合。', difficulty: 'easy', concept: '过拟合' }] })])
  const retestAi = await experts.quiz({ action: 'retest', projectId, artifactId: a1.artifactId, count: 5 }, { ...deps, chat: retestChat, hasKey: () => true })
  ok(retestAi.ok && retestAi.mode === 'ai-variant' && retestAi.quiz[0].question.includes('变式'), '错题再测 AI 变式生成')
  const artAfterRetest = store.getArtifact(projectId, a1.artifactId, 0, deps).artifact
  eq(artAfterRetest.doc.quiz.length, 6, '再测题追加进产物（4+1+1=6）')

  // 诊断测验（独立生成 + 追加）
  const diagChat = fakeChat([JSON.stringify({ quiz: [{ type: 'judge', question: '过拟合在训练集表现好。', options: [], answer: true, explanation: '原文说明过拟合在训练集表现好。', difficulty: 'easy', concept: '过拟合', origin: 'source', quote: '过拟合是指模型在训练集表现好但在测试集表现差' }] })])
  const diag = await experts.quiz({ action: 'generate', projectId, artifactId: a1.artifactId, topic: '机器学习基础', sourceIds: ['log:机器学习基础.md'], count: 4 }, { ...deps, chat: diagChat, hasKey: () => true })
  ok(diag.ok && diag.quiz.length === 1 && diag.recommendedDifficulty, '诊断测验生成成功并给难度建议')
  ok(diag.artifact && diag.artifact.doc.quiz.length === 7, '诊断题追加进产物（6+1=7）')
  ok(diagChat.calls[0].messages.some((m) => /诊断测验/.test(m.content || '') && /中等|medium/.test(m.content || '')), '诊断提示词包含难度依据')

  // 分析：建议模块
  const anAdvice = experts.analyze({ projectId, artifactId: a1.artifactId }, deps)
  ok(anAdvice.ok && anAdvice.quizStats.total === 7 && anAdvice.quizStats.withExplanation === 7, '建议模块分析统计题目与解析')
  ok(anAdvice.quizStats.byType.single === 2 && anAdvice.quizStats.byType.multiple === 1 && anAdvice.quizStats.byType.judge === 2 && anAdvice.quizStats.byType.short === 2, '建议模块分析按题型统计正确')

  console.log('== 素材定位器（PDF 页码 / 书籍章节） ==')
  const pdfText = '[[page 1]] 引言\n[[page 2]] 方法是关键。'
  const pdfLoc = common.locateQuote(pdfText, '方法是关键', 'pdf')
  eq(pdfLoc.page, 2, 'PDF 引文定位到第 2 页')
  const bookText = '# 第一章 基础\n内容甲。\n# 第二章 进阶\n内容乙。'
  const bookLoc = common.locateQuote(bookText, '内容乙', 'book')
  eq(bookLoc.chapter, '第二章 进阶', '书籍引文定位到章节')

  console.log('== IPC 注册 ==')
  const channels = []
  registerModulesIpc({ ipcMain: { handle: (c) => channels.push(c) }, appendAppLog: () => {} })
  eq(channels.length, 18, 'modules IPC 注册 18 个通道（M3 8 个 + M4a 6 个 + M4b 2 个 + M4c 2 个）')
  ok(channels.includes('modules:generate') && channels.includes('modules:convert') && channels.includes('modules:blindAnonymize'), '关键通道存在')

  console.log('')
  console.log(`=== test-m3a 结果：${pass} PASS / ${fail} FAIL ===`)
  if (fail) console.log('失败项：' + failures.join('；'))
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('test-m3a 异常：', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(1)
})
