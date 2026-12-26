'use strict'

// M4a 离线单测（第073轮）：导图 P1（7 形态/编辑/连线/热力/缺口/diff/OPML/交互 HTML）
// + 总结 P1（个性化/质量/增量/追问/TTS 降级）+ 建议 P1（学习计划/iCal/周报/薄弱点/资源/模考）
// + 新导出格式 + IPC 通道 + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const experts = require(path.join(APP, 'core', 'experts', 'index.js'))
const outlineP1 = require(path.join(APP, 'core', 'experts', 'outline-p1.js'))
const summaryP1 = require(path.join(APP, 'core', 'experts', 'summary-p1.js'))
const studyplan = require(path.join(APP, 'core', 'experts', 'studyplan.js'))
const common = require(path.join(APP, 'core', 'experts', 'common.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const schema = require(path.join(APP, 'core', 'artifacts', 'schema.js'))
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const renderSvg = require(path.join(APP, 'core', 'exports', 'render-svg.js'))
const aiLabel = require(path.join(APP, 'core', 'ai-label.js'))
const profileCore = require(path.join(APP, 'core', 'profile.js'))
const { registerModulesIpc } = require(path.join(APP, 'ipc', 'modules.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) {
  if (cond) pass++
  else { fail++; failures.push(name); console.log('  FAIL ' + name) }
}
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m4a-'))
const DATA = path.join(ROOT, 'data')
const LOGS = path.join(DATA, 'log')
fs.mkdirSync(LOGS, { recursive: true })
const LOG_FILE = path.join(LOGS, '机器学习基础.md')
const LOG_TEXT = [
  '# 机器学习基础',
  '',
  '## 转写稿',
  '',
  '- [00:10] 监督学习需要带标签的数据，模型从输入到标签学习映射关系。',
  '- [01:23] 过拟合是指模型在训练集表现好但在测试集表现差，需要通过正则化或增加数据缓解。',
  '- [02:40] 无监督学习不需要标签，常见方法包括聚类和降维。',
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

function fakeWavRunner(fileOut) {
  const calls = []
  const fn = (cmd, args) => {
    calls.push([cmd, args])
    if (cmd === 'powershell' || cmd === 'piper') {
      const outDir = path.dirname(fileOut)
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(fileOut, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(60)]))
      return { status: 0 }
    }
    return { status: 1 }
  }
  fn.calls = calls
  return fn
}

const sampleOutlineDoc = () => ({
  layout: 'flow',
  nodes: [
    {
      id: 'n_root0001', text: '监督学习', origin: 'source', mastery: 'fuzzy',
      anchors: [{ sourceId: 'log:机器学习基础.md', quote: '监督学习需要带标签的数据', locator: { timestamp: 10 }, verified: true }],
      attrs: { keyPoint: true, frequency: 'high', difficulty: 'medium' },
      children: [
        { id: 'n_child001', text: '过拟合、正则化', origin: 'source', attrs: { difficulty: 'hard', frequency: 'high' }, children: [] },
        { id: 'n_child002', text: '聚类与降维', origin: 'inference', mastery: 'unlearned', children: [{ id: 'n_grand001', text: 'K-Means', origin: 'inference', children: [] }] },
      ],
    },
    { id: 'n_root0002', text: '模型评估', origin: 'inference', mastery: 'mastered', children: [] },
  ],
  links: [],
})

async function main() {
  console.log('== schema：outline 7 形态 / links / summary / advice 扩展字段 ==')
  eq(schema.normalizeDoc('outline', { layout: 'radial' }).layout, 'radial', 'schema 保留合法 layout')
  eq(schema.normalizeDoc('outline', { layout: 'hack' }).layout, 'tree', 'schema 非法 layout 回退 tree')
  const lk = schema.normalizeDoc('outline', { links: [{ from: 'a', to: 'b', label: 'x' }, { from: 'a', to: 'a' }] }).links
  eq(lk.length, 1, 'schema 过滤自连 links')
  const sm = schema.normalizeDoc('summary', { sections: [], lang: 'bilingual', updateState: { needsUpdate: true }, audio: { file: 'x' } })
  ok(sm.lang === 'bilingual' && sm.updateState.needsUpdate === true && sm.audio.file === 'x', 'schema summary 保留 lang/updateState/audio')
  const ad = schema.normalizeDoc('advice', { sections: [], studyPlan: { days: [] }, weakness: { weak: [] }, resources: [1] })
  ok(ad.studyPlan && Array.isArray(ad.studyPlan.days) && ad.weakness && ad.resources.length === 1, 'schema advice 保留 studyPlan/weakness/resources')

  console.log('== outline-p1：7 种结构形态 ==')
  const doc0 = sampleOutlineDoc()
  for (const lay of ['tree', 'radial', 'timeline', 'fishbone', 'concept', 'matrix', 'flow']) {
    const r = outlineP1.applyEdit(JSON.parse(JSON.stringify(doc0)), { action: 'setLayout', layout: lay })
    ok(r.ok && r.doc.layout === lay && (lay === doc0.layout ? r.changed === false : r.changed === true), `切换结构形态 ${lay}`)
  }
  const badLay = outlineP1.applyEdit(JSON.parse(JSON.stringify(doc0)), { action: 'setLayout', layout: 'unknown' })
  ok(badLay.ok === false && badLay.error === 'invalid-layout', '非法结构形态拒绝（负控）')
  ok(outlineP1.LAYOUTS.length === 7, '结构形态共 7 种')

  console.log('== outline-p1：节点增删改 / 锁定 / 拖拽移动 / 合并拆分 / 连线 / 折叠 ==')
  let d = JSON.parse(JSON.stringify(doc0))
  const rootId = d.nodes[0].id
  const child1 = d.nodes[0].children[0]
  const child2 = d.nodes[0].children[1]
  const grand = child2.children[0]
  const addRoot = outlineP1.applyEdit(d, { action: 'addNode', text: '新中心' })
  ok(addRoot.ok && addRoot.nodeId && d.nodes.length === 3, '新增根节点')
  const addChild = outlineP1.applyEdit(d, { action: 'addNode', parentId: rootId, text: '新子节点' })
  ok(addChild.ok && d.nodes[0].children.length === 3, '新增子节点')
  const addMissing = outlineP1.applyEdit(d, { action: 'addNode', parentId: 'n_not_exist', text: 'x' })
  ok(addMissing.ok === false && addMissing.error === 'parent-not-found', '父节点不存在拒绝（负控）')
  const upd = outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { text: '过拟合与正则化', mastery: 'mastered', note: '重点：L1/L2', keyPoint: true, difficulty: 'hard', frequency: 'high', color: '#eef2ff', icon: 'star' } })
  ok(upd.ok && upd.changed && child1.text === '过拟合与正则化' && child1.mastery === 'mastered' && child1.note === '重点：L1/L2' && child1.attrs.keyPoint === true && child1.attrs.frequency === 'high' && child1.attrs.color === '#eef2ff' && child1.attrs.icon === 'star', '更新节点文字/掌握度/笔记/重点/难度考频/颜色图标')
  const badM = outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { mastery: 'super' } })
  ok(badM.ok === false && badM.error === 'invalid-mastery', '非法掌握度拒绝（负控）')
  const badC = outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { color: 'red;background:url(x)' } })
  ok(badC.ok === false && badC.error === 'invalid-attr', '非法颜色拒绝（负控）')
  outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { locked: true } })
  const lockedEdit = outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { text: '不应被改' } })
  ok(lockedEdit.ok === false && lockedEdit.error === 'node-locked' && child1.text === '过拟合与正则化', '锁定节点不可修改（负控）')
  const lockedDel = outlineP1.applyEdit(d, { action: 'removeNode', nodeId: child1.id })
  ok(lockedDel.ok === false && lockedDel.error === 'node-locked', '锁定节点不可删除（负控）')
  const unlock = outlineP1.applyEdit(d, { action: 'updateNode', nodeId: child1.id, patch: { locked: false } })
  ok(unlock.ok && child1.locked === false, '仅解锁操作允许')

  // 移动：拖拽到另一节点下 / 循环防护 / 上下移动
  const mv = outlineP1.applyEdit(d, { action: 'moveNode', nodeId: grand.id, targetId: rootId, position: 'child' })
  ok(mv.ok && mv.changed && d.nodes[0].children.some((c) => c.id === grand.id), '拖拽移动节点到新父节点')
  const cycle = outlineP1.applyEdit(d, { action: 'moveNode', nodeId: rootId, targetId: d.nodes[0].children[0].id, position: 'child' })
  ok(cycle.ok === false && cycle.error === 'move-cycle', '禁止移动到自己的后代（负控）')
  const self = outlineP1.applyEdit(d, { action: 'moveNode', nodeId: rootId, targetId: rootId, position: 'child' })
  ok(self.ok === false && self.error === 'move-cycle', '禁止移动到自身（负控）')
  const beforeOrder = d.nodes.map((n) => n.id).join(',')
  const mvDown = outlineP1.applyEdit(d, { action: 'moveNode', nodeId: d.nodes[0].id, dir: 'down' })
  ok(mvDown.ok && mvDown.changed && d.nodes.map((n) => n.id).join(',') !== beforeOrder, '同级上下移动')
  outlineP1.applyEdit(d, { action: 'moveNode', nodeId: d.nodes[1].id, dir: 'up' })

  // 拆分
  const split = outlineP1.applyEdit(d, { action: 'splitNode', nodeId: child1.id, parts: ['过拟合', '正则化'] })
  ok(split.ok && split.changed && child1.text === '过拟合' && split.created.length === 1 && d.nodes[0].children.some((c) => c.text === '正则化'), '拆分节点为多个同级节点')
  const splitBad = outlineP1.applyEdit(d, { action: 'splitNode', nodeId: child1.id, parts: ['只有一个'] })
  ok(splitBad.ok === false && splitBad.error === 'invalid-parts', '拆分不足 2 部分拒绝（负控）')
  // 合并：把「正则化」合并进「过拟合」
  const regNode = d.nodes[0].children.find((c) => c.text === '正则化')
  const merge = outlineP1.applyEdit(d, { action: 'mergeNodes', sourceId: regNode.id, targetId: child1.id })
  ok(merge.ok && merge.changed && !d.nodes[0].children.some((c) => c.id === regNode.id), '合并节点')
  const mergeSelf = outlineP1.applyEdit(d, { action: 'mergeNodes', sourceId: child1.id, targetId: child1.id })
  ok(mergeSelf.ok === false && mergeSelf.error === 'same-node', '合并到自身拒绝（负控）')
  // 跨分支连线
  const link1 = outlineP1.applyEdit(d, { action: 'addLink', from: child1.id, to: child2.id, label: '相关' })
  ok(link1.ok && link1.changed && d.links.length === 1 && link1.link.id.startsWith('lk_'), '添加跨分支连线')
  const linkDup = outlineP1.applyEdit(d, { action: 'addLink', from: child2.id, to: child1.id })
  ok(linkDup.ok && linkDup.changed === false, '重复连线不重复添加')
  const linkSelf = outlineP1.applyEdit(d, { action: 'addLink', from: child1.id, to: child1.id })
  ok(linkSelf.ok === false && linkSelf.error === 'link-self', '自连拒绝（负控）')
  const linkMissing = outlineP1.applyEdit(d, { action: 'addLink', from: child1.id, to: 'n_missing' })
  ok(linkMissing.ok === false && linkMissing.error === 'node-not-found', '连线端点不存在拒绝（负控）')
  const rmLink = outlineP1.applyEdit(d, { action: 'removeLink', linkId: link1.link.id })
  ok(rmLink.ok && rmLink.changed && d.links.length === 0, '删除连线')
  // 折叠
  const col = outlineP1.applyEdit(d, { action: 'collapse', nodeId: rootId })
  ok(col.ok && col.collapsed === true && d.nodes[0].attrs.collapsed === true, '折叠分支')
  const vis = outlineP1.visibleNodes(d)
  ok(vis.some((x) => x.node.id === grand.id && x.hiddenBy === rootId), '折叠后后代标记 hiddenBy')
  outlineP1.applyEdit(d, { action: 'collapse', nodeId: rootId, collapsed: false })
  ok(d.nodes[0].attrs.collapsed === false, '展开分支')
  const badAction = outlineP1.applyEdit(d, { action: 'teleport' })
  ok(badAction.ok === false && badAction.error === 'unsupported-action', '未知编辑动作拒绝（负控）')

  console.log('== outline-p1：学习属性筛选 / 热力 ==')
  const dFilter = sampleOutlineDoc()
  const dFilter2 = JSON.parse(JSON.stringify(dFilter))
  dFilter2.nodes[0].children[0].attrs.keyPoint = true
  dFilter2.nodes[0].children[0].mastery = 'unlearned'
  const fMastery = outlineP1.filterTree(dFilter2, { mastery: 'unlearned' })
  ok(fMastery.ok && fMastery.matched === 2 && fMastery.nodes.length === 1 && fMastery.nodes[0].children.length === 2, '按掌握度筛选保留祖先路径')
  const fKey = outlineP1.filterTree(dFilter2, { keyPoint: true })
  ok(fKey.matched === 2 && fKey.nodes[0].id === dFilter2.nodes[0].id, '按重点/考点筛选')
  const fQuery = outlineP1.filterTree(dFilter2, { query: 'K-Means' })
  ok(fQuery.matched === 1 && fQuery.nodes[0].children[0].children[0].text === 'K-Means', '按关键词筛选')
  const fOrigin = outlineP1.filterTree(dFilter2, { origin: 'inference' })
  ok(fOrigin.matched === 3, '按内容性质筛选')
  const heat = outlineP1.computeHeat(dFilter2)
  ok(heat.ok && heat.total === 5 && heat.keyPoints === 2 && heat.hot.length >= 1 && heat.levelCounts.high >= 1, '热力统计：重点/考频/测验/掌握度综合')
  ok(heat.nodes.find((x) => x.text === '过拟合、正则化').level === 'high', '高频+难题节点热力为 high')

  console.log('== outline-p1：多源缺口对齐 / 两版 diff / OPML ==')
  const outlineText = ['1. 监督学习', '1.1 过拟合', '1.1.1 正则化', '1.2 模型评估', '1.3 强化学习', '2. 无监督学习', '2.1 聚类'].join('\n')
  const gaps = outlineP1.alignGaps(dFilter, outlineText)
  ok(gaps.ok && gaps.totalEntries === 7 && gaps.missingInMap.some((x) => x.entry === '强化学习'), '缺口：书里有课没讲（强化学习）')
  ok(gaps.notExpanded.some((x) => /过拟合/.test(x.node)), '缺口：讲了没展开（过拟合叶子节点）')
  ok(gaps.possibleOmission.some((x) => x.node === 'K-Means'), '缺口：疑似遗漏（导图有但大纲没有）')
  ok(gaps.categories.length === 3 && gaps.coverage > 0 && gaps.coverage < 1, '缺口分类与覆盖率')
  const gapsEmpty = outlineP1.alignGaps(dFilter, '')
  ok(gapsEmpty.ok === false && gapsEmpty.error === 'outline-empty', '空大纲拒绝（负控）')
  const entries = outlineP1.parseOutlineEntries('# 第一章 基础\n## 1.1 监督学习\n- 1.1.1 线性回归')
  ok(entries.length === 3 && entries[0].level === 1 && entries[2].title.includes('线性回归'), '解析 Markdown/编号目录层级')

  const docA = sampleOutlineDoc()
  const docB = JSON.parse(JSON.stringify(docA))
  docB.layout = 'radial'
  docB.nodes[0].text = '监督学习（改）'
  docB.nodes[0].children[0].mastery = 'mastered'
  docB.nodes.push({ id: 'n_new0001', text: '新节点', children: [] })
  docB.nodes.splice(1, 1)
  docB.links = [{ id: 'lk_aaaa', from: docB.nodes[0].children[0].id, to: docB.nodes[1].id, label: '新连线' }]
  const od = outlineP1.diffOutline(docA, docB)
  ok(od.ok && od.layoutChanged && od.summary.modified >= 2 && od.summary.added === 1 && od.summary.removed === 1 && od.summary.linksAdded === 1, '导图 diff：新增/删除/修改/连线/形态')
  const opml = outlineP1.renderOutlineOpml({ title: '导图', doc: docA, meta: { aiLabel: schema.AI_LABEL } })
  ok(opml.ok && opml.content.includes('<opml version="2.0">') && opml.content.includes('AI-Generated: true') && opml.content.includes('监督学习') && opml.content.includes('_mastery='), 'OPML 导出含层级/AI 标识/掌握度')
  ok(outlineP1.renderOutlineOpml({ doc: { nodes: [] } }).ok === false, '空导图 OPML 拒绝（负控）')

  console.log('== summary-p1：个性化 ==')
  const profile = { role: 'student', level: 'basic', mastery: { 过拟合: 0.2, 聚类: 0.4, 监督学习: 0.9 }, errorBook: [{ id: 'e1', question: 'q', concept: '正则化', resolved: false }] }
  const pBasic = summaryP1.buildPersonalize({ level: 'basic', examDate: '2026-12-23', language: 'bilingual' }, profile, { now: Date.parse('2026-12-22T08:00:00') })
  ok(pBasic.length === 'short' && pBasic.daysLeft === 2 && pBasic.language === 'bilingual' && pBasic.targetChars === 600, '基础薄弱+临近考试 → 精简版')
  ok(pBasic.weakPoints.includes('过拟合') && pBasic.weakPoints.includes('正则化') && pBasic.rules.includes('薄弱点优先') && pBasic.rules.includes('中英双语'), '画像薄弱点注入 + 双语规则')
  const pAdv = summaryP1.buildPersonalize({ level: 'advanced', daysLeft: 30, language: 'en' }, {}, {})
  ok(pAdv.length === 'long' && pAdv.language === 'en' && pAdv.rules.includes('English'), '进阶+充足时间 → 详版 + 英文')
  const pStd = summaryP1.buildPersonalize({}, {}, {})
  ok(pStd.level === 'standard' && pStd.length === 'medium' && pStd.language === 'zh', '默认标准版中文')
  ok(pBasic.hash && pBasic.hash !== pAdv.hash, '个性化参数哈希随画像变化')

  console.log('== summary-p1：质量检查（可读性/重复率/术语一致性/字数时长） ==')
  const qDoc = {
    sections: [
      { title: '要点', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据。监督学习需要带标签的数据。AI 模型使用 AI 框架，ai 工具与ＡＩ不同。' }, { type: 'paragraph', text: '登陆系统后查看帐户，再登录确认账户。' }] },
    ],
    quiz: [{ question: '什么是监督学习？', explanation: '需要带标签的数据' }],
  }
  const q = summaryP1.quality(qDoc)
  ok(q.ok && q.chars > 20 && q.words > 10 && q.sentences >= 3, '质量：字数/词数/句数统计')
  ok(q.duplication.rate > 0 && q.duplication.samples.length >= 1, '质量：重复句检测')
  ok(q.terminology.consistent === false && q.terminology.variants.some((v) => v.kind === 'casing') && q.terminology.variants.some((v) => v.kind === 'chinese-variant'), '质量：英文大小写 + 中文异形词不一致检测')
  ok(q.duration.readingMinutes >= 1 && q.duration.audioMinutes >= 1 && q.issues.length >= 1, '质量：阅读/音频时长与问题清单')
  const qClean = summaryP1.quality({ sections: [{ title: '总结', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据。无监督学习不需要标签。' }] }] })
  ok(qClean.duplication.rate === 0 && qClean.terminology.consistent === true && qClean.readability.level === 'easy', '质量：干净文本重复率 0 / 术语一致 / 通俗')

  console.log('== summary-p1：增量更新状态 / markUpdated ==')
  const pr = projects.createProject({ name: '机器学习入门', type: 'course' }, deps)
  ok(pr.ok, '创建项目')
  const projectId = pr.project.id
  projects.attachSource(projectId, 'log:机器学习基础.md', deps)
  const staleArt = { doc: {}, contextUsage: { sources: [{ sourceId: 'log:机器学习基础.md', hash: 'wrong-hash' }] } }
  const incStale = summaryP1.incrementalCheck(staleArt, deps)
  ok(incStale.ok && incStale.needsUpdate === true && incStale.status === '需更新', '素材 hash 变化 → 总结标「需更新」')
  const incClean = summaryP1.incrementalCheck({ doc: {}, contextUsage: { sources: [] } }, deps)
  ok(incClean.needsUpdate === false && incClean.status === '已是最新', '无变更 → 最新')
  const mu = summaryP1.markUpdated(
    { sections: [{ key: 'a', title: 'A', blocks: [{ type: 'paragraph', text: '旧内容' }] }, { key: 'b', title: 'B', blocks: [{ type: 'paragraph', text: '不变' }] }] },
    { sections: [{ key: 'a', title: 'A', blocks: [{ type: 'paragraph', text: '新内容' }] }, { key: 'b', title: 'B', blocks: [{ type: 'paragraph', text: '不变' }] }, { key: 'c', title: 'C', blocks: [] }] }
  )
  ok(mu.updated.includes('A') && mu.unchanged.includes('B') && mu.added.includes('C') && mu.sections.find((s) => s.key === 'a').status === 'updated', 'markUpdated 标出已更新/未变/新增小节')

  console.log('== summary-p1：追问（引用核对 / 无 Key 降级） ==')
  const sumArt = { title: '总结', doc: { sections: [{ key: 's1', title: '监督学习', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据。过拟合可通过正则化缓解。' }] }] } }
  const askInjected = await summaryP1.ask(sumArt, '过拟合怎么缓解？', { ask: async () => ({ answer: '通过正则化缓解。', quotes: ['过拟合可通过正则化缓解。', '这句话不存在于总结'] }) })
  ok(askInjected.ok && askInjected.verifiedCount === 1 && askInjected.citations.length === 2 && askInjected.citations[0].verified === true && askInjected.citations[1].verified === false && askInjected.origin === 'inference', '追问：逐字引用核对通过/未通过区分')
  const askFakeChat = await summaryP1.ask(sumArt, '什么是监督学习？', { chat: fakeChat([JSON.stringify({ answer: '监督学习需要带标签的数据。', quotes: ['监督学习需要带标签的数据。'] })]), hasKey: () => true })
  ok(askFakeChat.ok && askFakeChat.origin === 'source' && askFakeChat.verifiedCount === 1, '追问：AI 回答引用逐字核对通过')
  const askEmpty = await summaryP1.ask(sumArt, '  ', {})
  ok(askEmpty.ok === false && askEmpty.error === 'question-empty', '空追问拒绝（负控）')
  let askNoKeyErr = null
  try { await summaryP1.ask(sumArt, '问题', { chat: fakeChat([]), hasKey: () => false }) } catch (e) { askNoKeyErr = e }
  ok(Boolean(askNoKeyErr && askNoKeyErr.code === 'ai-not-configured'), '无 Key 追问抛 ai-not-configured（不冒充 AI）')

  console.log('== summary-p1：本地 TTS（可注入 runner 验证 / 未安装明确降级） ==')
  const wavOut = path.join(DATA, 'audio-summary', 'art_test0001-v1.wav')
  const ttsOk = summaryP1.synthesizeAudio('这是音频摘要测试。', { dataDir: DATA, artifactId: 'art_test0001', version: 1, engine: 'sapi', runner: fakeWavRunner(wavOut) })
  ok(ttsOk.ok && ttsOk.engine === 'sapi' && ttsOk.bytes > 44 && summaryP1.isWavFile(ttsOk.file), '本地 TTS（注入 runner）生成有效 WAV')
  const ttsBad = summaryP1.synthesizeAudio('测试', { dataDir: DATA, artifactId: 'art_test0002', version: 1, engine: 'sapi', runner: () => ({ status: 1 }) })
  ok(ttsBad.ok === false && ttsBad.error === 'tts-unavailable' && /Piper|SAPI/.test(ttsBad.message), 'TTS 不可用时明确降级并提示（负控）')
  const ttsEmpty = summaryP1.synthesizeAudio('', { dataDir: DATA, artifactId: 'art_test0003' })
  ok(ttsEmpty.ok === false && ttsEmpty.error === 'tts-empty-text', '空文本 TTS 拒绝（负控）')

  console.log('== studyplan：学习计划（倒排/每日任务/提醒） ==')
  const now0 = new Date(2026, 11, 22, 9, 0, 0).getTime()
  const planRes = studyplan.buildPlan({ title: '期末冲刺', examDate: '2026-12-30', startDate: '2026-12-22', dailyMinutes: 90, topics: ['监督学习', '过拟合'], weakPoints: ['正则化'] }, { now: now0 })
  const plan = planRes.plan
  ok(planRes.ok && plan.days.length === 8 && plan.examDate === '2026-12-30' && plan.days[0].date === '2026-12-22', '按考试日期倒排生成 8 天计划')
  ok(plan.days[0].tasks[0].concept === '正则化', '薄弱点优先排在最前')
  ok(plan.days[plan.days.length - 1].tasks.some((t) => t.type === 'error') && plan.days[plan.days.length - 1].tasks.some((t) => t.type === 'rest'), '最后一天：错题回顾 + 轻量复习')
  ok(plan.days[plan.days.length - 2].tasks.some((t) => t.type === 'mock'), '倒数第二天：限时模考')
  ok(plan.days.every((d) => d.minutes === 90 && d.tasks.length >= 2), '每日任务分钟数合计等于每日预算')
  ok(plan.progress.total > 0 && plan.progress.done === 0 && plan.reminders[0].time === '20:00', '进度初始化为 0 且含默认提醒')
  const planDefault = studyplan.buildPlan({ title: '默认计划' }, { now: now0 }).plan
  ok(planDefault.days.length === 14 && planDefault.note.includes('14 天'), '无考试日期默认 14 天计划')
  const comp = studyplan.completeTask(plan, plan.days[0].tasks[0].id, true, now0)
  ok(comp.ok && comp.task.done === true && comp.progress.done === 1 && comp.progress.total === plan.progress.total, '完成任务并更新进度')
  const compBad = studyplan.completeTask(plan, 't_nope', true, now0)
  ok(compBad.ok === false && compBad.error === 'task-not-found', '不存在的任务拒绝（负控）')
  const rep = studyplan.weeklyReport(plan, { now: now0 })
  ok(rep.ok && rep.tasksTotal > 0 && rep.tasksDone === 1 && rep.streak === 1 && rep.days.length === 7 && rep.suggestions.length >= 1, '周报：完成率/连续学习/建议')
  const ics = studyplan.planToIcs(plan)
  ok(ics.ok && ics.events === 8 && ics.content.includes('BEGIN:VCALENDAR') && ics.content.includes('X-AI-GENERATED:TRUE') && ics.content.includes('本内容由 AI 生成，需人工核对') && ics.content.includes('BEGIN:VALARM'), 'iCal：事件数/提醒/AI 标识')
  ok((ics.content.match(/BEGIN:VEVENT/g) || []).length === 8 && (ics.content.match(/END:VEVENT/g) || []).length === 8, 'iCal：VEVENT 成对')
  const lines = ics.content.split('\r\n')
  ok(lines.every((l) => Buffer.byteLength(l, 'utf8') <= 75), 'iCal：每行 ≤75 字节（RFC 折叠）')
  ok(studyplan.planToIcs({ days: [] }).ok === false, '空计划 iCal 拒绝（负控）')

  console.log('== studyplan：薄弱点诊断 / 混淆对 / 知识图谱 ==')
  const prof = {
    mastery: { 监督学习: 0.9, 过拟合: 0.2, 正则化: 0.3, 聚类: 0.8 },
    errorBook: [
      { id: 'e1', question: '过拟合和正则化有什么关系？', wrong: '正则化会加重过拟合', right: '正则化缓解过拟合', concept: '过拟合', sourceRef: 'log:机器学习基础.md', resolved: false },
      { id: 'e2', question: '聚类属于什么学习？', wrong: '监督学习', right: '无监督学习', concept: '聚类', sourceRef: 'log:机器学习基础.md', resolved: false },
    ],
  }
  const arts = [
    { artifactId: 'art_a', title: '建议', doc: { quiz: [{ id: 'q1', concept: '正则化', question: 'L2 正则化作用？', answer: '缓解过拟合', explanation: '限制权重', sourceRef: 'log:机器学习基础.md', difficulty: 'medium', lastResult: { correct: false, at: 1 } }], sections: [] } },
  ]
  const diag = studyplan.diagnoseWeakness(prof, arts)
  ok(diag.ok && diag.weak.length >= 2 && diag.weak[0].risk >= diag.weak[diag.weak.length - 1].risk, '薄弱点按风险排序')
  ok(diag.weak.some((w) => w.concept === '过拟合' && w.errors === 1) && diag.weak.some((w) => w.concept === '正则化' && w.quizWrong === 1), '诊断合并错题本 + 测验错题')
  ok(diag.confusionPairs.some((p) => (p.a === '过拟合' && p.b === '正则化') || (p.a === '正则化' && p.b === '过拟合')), '识别混淆对（过拟合 ↔ 正则化）')
  ok(diag.graph.nodes.length >= 4 && diag.graph.edges.length >= 1 && diag.summary.mastered >= 1 && diag.summary.avgMastery !== null, '知识图谱节点/边/掌握度统计')

  console.log('== studyplan：资源推荐（日志片段/书章节/开放资源/练习题） ==')
  const resArt = { artifactId: 'art_o', title: '导图', doc: { nodes: [{ id: 'n_1', text: '过拟合', anchors: [{ sourceId: 'log:机器学习基础.md', quote: '过拟合是指模型在训练集表现好但在测试集表现差', locator: { timestamp: 83 }, verified: true }], children: [] }], sections: [], quiz: [] } }
  const rec = await studyplan.recommendResources({ profile: prof, artifacts: [resArt, ...arts], limit: 2, weakness: diag }, {
    bookSearch: async () => ({ results: [{ bookKey: 'gut-11', title: '机器学习导论', heading: '第二章 过拟合', snippet: '正则化可以缓解过拟合…', charOffset: 120 }] }),
    openSearch: async () => [{ title: 'Regularization for Overfitting', url: 'https://example.org/paper', year: 2020, doi: '10.1/x' }],
  })
  ok(rec.ok && rec.concepts.length === 2 && rec.counts.logSnippet >= 1 && rec.counts.bookChapter >= 2 && rec.counts.openResource >= 2 && rec.counts.exercise >= 1, '资源推荐覆盖四类资源')
  ok(rec.items.some((i) => i.kind === 'log-snippet' && i.sourceId === 'log:机器学习基础.md' && i.locator.timestamp === 83), '日志片段带来源与时间戳定位')
  ok(rec.items.some((i) => i.kind === 'book-chapter' && i.heading.includes('过拟合')), '书章节带标题/章节/片段')
  const recNone = await studyplan.recommendResources({ profile: { mastery: {}, errorBook: [] }, artifacts: [] }, {})
  ok(recNone.ok && recNone.items.length === 0 && recNone.note.includes('暂无薄弱点'), '无薄弱点时不伪造资源推荐（负控）')

  console.log('== studyplan：限时模考组卷 ==')
  const quizBank = []
  for (let i = 0; i < 12; i++) quizBank.push({ id: 'q' + i, type: i % 3 === 0 ? 'judge' : 'single', question: '题目' + i, options: ['A', 'B'], answer: 'A', explanation: 'x', difficulty: ['easy', 'medium', 'hard'][i % 3], concept: '概念' + (i % 3) })
  const exam = studyplan.buildMockExam(quizBank, { durationMin: 20, count: 6 })
  ok(exam.ok && exam.paper.questions.length === 6 && exam.paper.durationMin === 20 && exam.paper.durationSec === 1200 && exam.paper.expiresAt > exam.paper.startedAt, '限时模考：题量/时长/到期时间')
  const scoreSum = Math.round(exam.paper.questions.reduce((n, q) => n + q.score, 0) * 100) / 100
  ok(Math.abs(scoreSum - 100) < 0.1, '模考卷总分合计 100')
  const examType = studyplan.buildMockExam(quizBank, { types: ['judge'], count: 10 })
  ok(examType.ok && examType.paper.questions.every((q) => q.type === 'judge'), '按题型筛选组卷')
  ok(studyplan.buildMockExam([], {}).ok === false, '空题库组卷拒绝（负控）')

  console.log('== 产物落盘 + 导出 P1 格式（读真身校验） ==')
  const outlineArt = store.createArtifact(projectId, { module: 'outline', title: '机器学习导图', sourceRefs: ['log:机器学习基础.md'], doc: sampleOutlineDoc() }, deps)
  ok(outlineArt.ok, '创建导图产物')
  const oa = outlineArt.artifactId
  const svgLayouts = new Set()
  for (const lay of ['tree', 'radial', 'timeline', 'fishbone', 'concept', 'matrix', 'flow']) {
    const ed = await experts.outlineEdit({ projectId, artifactId: oa, action: 'setLayout', layout: lay }, deps)
    ok(ed.ok && ed.changed, `outlineEdit 保存结构形态 ${lay}`)
    const svg = renderSvg.renderOutlineSvg(ed.artifact)
    ok(svg.ok && svg.svg.includes(`data-layout="${lay}"`) && svg.svg.includes('data-node-id=') && svg.svg.includes('ai-generated=true'), `SVG 按 ${lay} 布局渲染且含 AI 标识`)
    ok(svg.width > 0 && svg.height > 0 && svg.svg.includes('<path') && svg.svg.includes('<rect'), `SVG ${lay} 含节点与连线`)
    svgLayouts.add(`${svg.width}x${svg.height}`)
  }
  ok(svgLayouts.size >= 3, '7 种结构形态产生明显不同的布局几何')
  const oEdit = await experts.outlineEdit({ projectId, artifactId: oa, action: 'addNode', parentId: outlineP1.walk && store.getArtifact(projectId, oa, 0, deps).artifact.doc.nodes[0].id, text: '新增知识点' }, deps)
  ok(oEdit.ok && oEdit.changed && oEdit.version === 9, 'outlineEdit 落盘新版本（7 形态 + 新增节点 = v9）')
  const oHeat = await experts.outlineEdit({ projectId, artifactId: oa, action: 'heat' }, deps)
  ok(oHeat.ok && oHeat.total === 6, 'outlineEdit heat 返回统计')
  const oFilter = await experts.outlineEdit({ projectId, artifactId: oa, action: 'filter', filter: { query: '过拟合' } }, deps)
  ok(oFilter.ok && oFilter.matched >= 1 && oFilter.nodes.length >= 1, 'outlineEdit filter 返回筛选树')
  const oGaps = await experts.outlineGaps({ projectId, artifactId: oa, outlineText }, deps)
  ok(oGaps.ok && oGaps.categories.length === 3, 'outlineGaps 缺口对齐')
  const oDiff = await experts.outlineEdit({ projectId, artifactId: oa, action: 'diff', fromVersion: 2, toVersion: 9 }, deps)
  ok(oDiff.ok && oDiff.summary.added >= 1 && oDiff.layoutChanged === true, 'outlineEdit diff 两版对比')
  const oBad = await experts.outlineEdit({ projectId, artifactId: oa, action: 'setLayout', layout: 'bad' }, deps)
  ok(oBad.ok === false, 'outlineEdit 非法形态拒绝（负控）')

  const edeps = { ...deps, renderPdf: async () => Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000062 00000 n \ntrailer\n<</Size 3\n/Root 1 0 R>>\nstartxref\n130\n%%EOF\n', 'latin1') }
  const exInt = await exportsCore.runExport({ projectId, artifactId: oa, format: 'html-interactive' }, edeps)
  ok(exInt.ok && exInt.metaVerified === true && exInt.record.interactive === true && exInt.record.offline === true, '导出交互 HTML：AI 标识 + 离线零外链校验通过')
  const intHtml = fs.readFileSync(exInt.file, 'utf8')
  ok(intHtml.includes('<script>') && intHtml.includes('layoutRadial') && intHtml.includes('minimap') && intHtml.includes('localStorage') && !/<script[^>]+src=/i.test(intHtml) && !/\bfetch\s*\(/.test(intHtml) && !/XMLHttpRequest/.test(intHtml), '交互 HTML 含内联脚本/迷你地图/自动保存且零网络')
  const exOpml = await exportsCore.runExport({ projectId, artifactId: oa, format: 'opml' }, edeps)
  ok(exOpml.ok && exOpml.metaVerified === true && fs.readFileSync(exOpml.file, 'utf8').includes('<opml version="2.0">'), '导出 OPML 校验通过')
  const exJson = await exportsCore.runExport({ projectId, artifactId: oa, format: 'json' }, edeps)
  const jsonObj = JSON.parse(fs.readFileSync(exJson.file, 'utf8'))
  ok(exJson.ok && exJson.metaVerified === true && jsonObj.aiGenerated === true && jsonObj.aiTool === 'StudyBuddy' && jsonObj.artifact.doc.nodes.length >= 2, '导出 JSON 可解析且含 AI 标识')
  const exSvg = await exportsCore.runExport({ projectId, artifactId: oa, format: 'svg' }, edeps)
  ok(exSvg.ok && exSvg.metaVerified === true, '导出 SVG 校验通过')

  // summary 产物 + 个性化生成 + 增量更新 + 追问 IPC
  profileCore.setProfile({ role: 'student', mastery: { 过拟合: 0.2, 正则化: 0.3, 监督学习: 0.9 }, errorBook: [{ id: 'e1', question: '过拟合怎么缓解？', wrong: '增加参数', right: '正则化', concept: '过拟合', resolved: false }] }, deps)
  const sumJson1 = { sections: [{ key: 'main', title: '主要内容', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据。', origin: 'source', quote: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。' }] }] }
  const sumChat1 = fakeChat([JSON.stringify(sumJson1)])
  const gen1 = await experts.generate({ projectId, module: 'summary', title: '机器学习总结', templateId: 'summary-onepage', values: { level: 'basic', examDate: '2026-12-24', language: 'bilingual' } }, { ...deps, chat: sumChat1, hasKey: () => true })
  ok(gen1.ok && gen1.artifactId, '生成课程总结（按画像个性化）')
  const sumPrompt = sumChat1.calls[0].messages[1].content
  ok(sumPrompt.includes('个性化要求') && sumPrompt.includes('中英双语') && sumPrompt.includes('薄弱点优先'), '个性化规则注入提示词')
  const sa = gen1.artifactId
  const gotS = store.getArtifact(projectId, sa, 0, deps)
  ok(gotS.ok && gotS.artifact.doc.lang === 'bilingual' && gotS.artifact.doc.personalize.level === 'basic' && gotS.artifact.doc.personalize.length === 'short', '总结 doc 记录 lang/personalize')
  const qIpc = await experts.summaryOp({ action: 'quality', projectId, artifactId: sa }, deps)
  ok(qIpc.ok && qIpc.readability && qIpc.duration && Array.isArray(qIpc.issues), 'summaryOp quality 返回质量检查')
  // 修改素材 → 增量检查标「需更新」
  fs.appendFileSync(LOG_FILE, '- [03:10] 新增：交叉验证用于评估模型泛化能力。\n', 'utf8')
  const incIpc = await experts.summaryOp({ action: 'incremental', projectId, artifactId: sa }, deps)
  ok(incIpc.ok && incIpc.needsUpdate === true && incIpc.status === '需更新' && incIpc.stateChanged === true && Array.isArray(incIpc.changed), 'summaryOp incremental：改源后标「需更新」并落盘')
  ok(store.getArtifact(projectId, sa, 0, deps).artifact.doc.updateState.needsUpdate === true, 'updateState.needsUpdate 写入产物')
  const sumJson2 = { sections: [{ key: 'main', title: '主要内容', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据。交叉验证用于评估泛化能力。', origin: 'source', quote: '交叉验证用于评估模型泛化能力。' }] }] }
  const gen2 = await experts.generate({ projectId, module: 'summary', artifactId: sa, title: '机器学习总结', templateId: 'summary-onepage', force: true, values: { level: 'standard' } }, { ...deps, chat: fakeChat([JSON.stringify(sumJson2)]), hasKey: () => true })
  ok(gen2.ok && gen2.version === 3 && gen2.incremental && gen2.incremental.updated.includes('主要内容'), '重新生成总结：标出已更新小节')
  const gotS2 = store.getArtifact(projectId, sa, 0, deps)
  ok(gotS2.artifact.doc.updateState.needsUpdate === false && gotS2.artifact.doc.updateState.updatedSections.includes('主要内容'), '增量更新后清除需更新并记录已更新小节')
  const askIpc = await experts.summaryOp({ action: 'ask', projectId, artifactId: sa, question: '交叉验证有什么用？' }, { ...deps, chat: fakeChat([JSON.stringify({ answer: '用于评估泛化能力。', quotes: ['交叉验证用于评估泛化能力。'] })]), hasKey: () => true })
  ok(askIpc.ok && askIpc.verifiedCount === 1 && askIpc.origin === 'source', 'summaryOp ask：追问引用核对通过')
  const askNoKey = await experts.summaryOp({ action: 'ask', projectId, artifactId: sa, question: '问题' }, { ...deps, chat: fakeChat([]), hasKey: () => false })
  ok(askNoKey.ok === false && askNoKey.error === 'ai-not-configured', 'summaryOp ask 无 Key 明确降级（负控）')
  const ttsIpc = await experts.summaryOp({ action: 'tts', projectId, artifactId: sa }, { ...deps, engine: 'sapi', runner: () => ({ status: 1 }) })
  ok(ttsIpc.ok === false && ttsIpc.error === 'tts-unavailable', 'summaryOp tts 不可用时诚实返回 tts-unavailable')
  const sumQ = await experts.summaryOp({ action: 'quality', projectId, artifactId: oa }, deps)
  ok(sumQ.ok === false && sumQ.error === 'not-summary', 'summaryOp 作用在导图上拒绝（负控）')

  // advice 产物 + 学习计划 + 薄弱点 + 资源 + 模考
  const advDoc = {
    sections: [{ key: 'diag', title: '诊断', blocks: [{ type: 'paragraph', text: '过拟合薄弱，需要加强正则化。' }] }],
    quiz: [{ id: 'q_a1', type: 'single', question: '正则化的作用是？', options: ['缓解过拟合', '增加过拟合'], answer: 'A', explanation: '正则化限制模型复杂度。', difficulty: 'medium', concept: '正则化', sourceRef: 'log:机器学习基础.md', anchors: [] }],
  }
  const advArt = store.createArtifact(projectId, { module: 'advice', title: '机器学习学习建议', sourceRefs: ['log:机器学习基础.md'], doc: advDoc }, deps)
  ok(advArt.ok, '创建学习建议产物')
  const aa = advArt.artifactId
  profileCore.setProfile({ role: 'student', mastery: { 过拟合: 0.2, 正则化: 0.3, 监督学习: 0.9 }, errorBook: [{ id: 'e1', question: '过拟合怎么缓解？', wrong: '增加参数', right: '正则化', concept: '过拟合', resolved: false }] }, deps)
  const planIpc = await experts.planOp({ action: 'generate', projectId, artifactId: aa, title: '期末冲刺', examDate: '2026-12-30', dailyMinutes: 60 }, deps)
  ok(planIpc.ok && planIpc.plan.days.length >= 1 && planIpc.version === 2 && planIpc.plan.weakPoints.includes('过拟合'), 'planOp generate 写入学习计划并带入薄弱点')
  const taskId = planIpc.plan.days[0].tasks[0].id
  const compIpc = await experts.planOp({ action: 'complete', projectId, artifactId: aa, taskId, done: true }, deps)
  ok(compIpc.ok && compIpc.task.done === true && compIpc.progress.done === 1 && compIpc.version === 3, 'planOp complete 更新任务与进度')
  const repIpc = await experts.planOp({ action: 'report', projectId, artifactId: aa }, deps)
  ok(repIpc.ok && repIpc.tasksDone >= 1 && repIpc.days.length === 7, 'planOp report 周报')
  const icsIpc = await experts.planOp({ action: 'ics', projectId, artifactId: aa }, deps)
  ok(icsIpc.ok && icsIpc.content.includes('BEGIN:VCALENDAR') && icsIpc.events === planIpc.plan.days.length, 'planOp ics 生成日历')
  const wkIpc = await experts.weakness({ projectId, artifactId: aa }, deps)
  ok(wkIpc.ok && wkIpc.weak.length >= 2 && wkIpc.version === 4 && wkIpc.artifact.doc.weakness, 'weakness 诊断并写入产物')
  const resIpc = await experts.resources({ projectId, artifactId: aa, limit: 2 }, { ...deps, bookSearch: async () => ({ results: [] }) })
  ok(resIpc.ok && resIpc.items.length >= 1 && resIpc.version === 5 && Array.isArray(resIpc.artifact.doc.resources), 'resources 推荐并写入产物')
  const examIpc = await experts.quiz({ action: 'exam', projectId, artifactId: aa, count: 1, durationMin: 10 }, deps)
  ok(examIpc.ok && examIpc.paper.questions.length === 1 && examIpc.paper.durationSec === 600, 'quiz exam 组限时模考卷')
  const gradeExam = await experts.quiz({ action: 'grade', projectId, artifactId: aa, quiz: examIpc.paper.questions, answers: { q_a1: 'A' }, timeSpentSec: 42, mark: false }, deps)
  ok(gradeExam.ok && gradeExam.correct === 1 && gradeExam.timeSpentSec === 42, '模考批改记录用时')

  const exIcs = await exportsCore.runExport({ projectId, artifactId: aa, format: 'ics' }, edeps)
  ok(exIcs.ok && exIcs.metaVerified === true && exIcs.record.events >= 1 && fs.readFileSync(exIcs.file, 'utf8').includes('BEGIN:VEVENT'), '导出 iCal 校验通过')
  const exQuiz = await exportsCore.runExport({ projectId, artifactId: aa, format: 'quizlet-csv' }, edeps)
  const quizCsv = fs.readFileSync(exQuiz.file, 'utf8')
  ok(exQuiz.ok && exQuiz.metaVerified === true && quizCsv.includes('Term,Definition') && quizCsv.includes('正则化的作用是？'), '导出 Quizlet CSV 校验通过')
  const exPlanPdf = await exportsCore.runExport({ projectId, artifactId: aa, format: 'plan-pdf' }, edeps)
  ok(exPlanPdf.ok && exPlanPdf.metaVerified === true && exPlanPdf.record.planPdf === true, '导出学习计划 PDF（注入渲染器）AI 标识校验通过')
  const exIntBad = await exportsCore.runExport({ projectId, artifactId: sa, format: 'html-interactive' }, edeps)
  ok(exIntBad.ok === false && exIntBad.error === 'format-module-mismatch', '非导图导出交互 HTML 诚实拒绝（负控）')
  const exIcsBad = await exportsCore.runExport({ projectId, artifactId: sa, format: 'ics' }, edeps)
  ok(exIcsBad.ok === false && exIcsBad.error === 'format-module-mismatch', '非建议导出 iCal 诚实拒绝（负控）')

  console.log('== IPC 注册：modules 新通道成对 ==')
  const handlers = new Map()
  const fakeIpc = { handle: (ch, fn) => handlers.set(ch, fn) }
  registerModulesIpc({ ipcMain: fakeIpc, dataDir: DATA, logsDir: LOGS, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), sourcesRoot: path.join(DATA, 'sources'), readSettings: () => ({ model: 'primary-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }), appendAppLog: () => {} })
  for (const ch of ['modules:outlineEdit', 'modules:outlineGaps', 'modules:summaryOp', 'modules:plan', 'modules:weakness', 'modules:resources']) {
    ok(handlers.has(ch), `IPC 注册 ${ch}`)
  }
  const ipcHeat = await handlers.get('modules:outlineEdit')({}, { projectId, artifactId: oa, action: 'heat' })
  ok(ipcHeat.ok && ipcHeat.total >= 5, 'IPC modules:outlineEdit 可调用')
  const ipcQuality = await handlers.get('modules:summaryOp')({}, { action: 'quality', projectId, artifactId: sa })
  ok(ipcQuality.ok && ipcQuality.chars > 0, 'IPC modules:summaryOp 可调用')
  const ipcWeak = await handlers.get('modules:weakness')({}, { projectId, artifactId: aa, save: false })
  ok(ipcWeak.ok && ipcWeak.graph.nodes.length >= 1, 'IPC modules:weakness 可调用')

  // 负控：导图编辑作用在总结上拒绝
  const wrongMod = await experts.outlineEdit({ projectId, artifactId: sa, action: 'addNode', text: 'x' }, deps)
  ok(wrongMod.ok === false && wrongMod.error === 'not-outline', 'outlineEdit 作用在非导图产物拒绝（负控）')
  // 路径安全：非法 artifactId
  const badId = await experts.outlineEdit({ projectId, artifactId: '../evil', action: 'heat' }, deps)
  ok(badId.ok === false, '非法 artifactId 拒绝（负控）')
  // 真实 settings hash 未被测试改写
  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }

  console.log(`\nM4a 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
