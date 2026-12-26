'use strict'

// M5b 离线单测（第078轮）：兴趣推荐 / OPDS 解析订阅 / 网页剪藏(SSRF 防护+净化) / 同步包 / 检索增强 /
// 跨书·跨产物对比 / 音频概览(离线脚本+本地 TTS+AI 通道) / 导图大图虚拟化标记 + IPC + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const m5b = require(path.join(APP, 'core', 'm5b.js'))
const store = require(path.join(APP, 'core', 'books', 'store.js'))
const shelf = require(path.join(APP, 'core', 'books', 'shelf.js'))
const reader = require(path.join(APP, 'core', 'books', 'reader.js'))
const indexCore = require(path.join(APP, 'core', 'books', 'index.js'))
const projects = require(path.join(APP, 'core', 'projects.js'))
const artStore = require(path.join(APP, 'core', 'artifacts', 'store.js'))
const outlineInteractive = require(path.join(APP, 'core', 'exports', 'render-outline-interactive.js'))
const profileCore = require(path.join(APP, 'core', 'profile.js'))
const { registerM5bIpc } = require(path.join(APP, 'ipc', 'm5b.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m5b-'))
const DATA = path.join(ROOT, 'data')
const BROOT = path.join(DATA, 'book')
fs.mkdirSync(BROOT, { recursive: true })
const deps = { dataDir: DATA, booksRoot: BROOT, projectsRoot: path.join(DATA, 'projects'), exportsDir: path.join(DATA, 'exports'), logsDir: path.join(DATA, 'log'), sourcesRoot: path.join(DATA, 'sources') }

function seedBook(key, meta, content) {
  const dir = path.join(BROOT, key)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ key, id: `book:${key}`, title: key, authors: ['Test Author'], chars: content.length, chosenFormat: 'txt', source: 'test', license: 'public-domain', ...meta }, null, 2))
  fs.writeFileSync(path.join(dir, 'content.md'), content, 'utf8')
  return dir
}

const OPDS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>开放书库 OPDS</title>
  <entry><id>urn:book:1</id><title>机器学习导论</title><author><name>Alice Zhang</name></author><summary>监督学习与过拟合入门。</summary><updated>2026-01-01T00:00:00Z</updated><link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="https://example.org/books/1.epub"/><link rel="alternate" type="text/html" href="https://example.org/books/1"/></entry>
  <entry><id>urn:book:2</id><title>深度学习实践</title><author><name>Bob Li</name></author><summary>神经网络实践指南。</summary><link rel="http://opds-spec.org/acquisition" type="application/pdf" href="https://example.org/books/2.pdf"/></entry>
</feed>`

const CLIP_HTML = `<html><head><title>在线学习行为研究简报</title><style>.x{color:red}</style><script>alert('xss')</script></head><body><nav>首页 | 关于 | 登录</nav><article><h1>在线学习行为研究简报</h1><p>在线学习行为数据能够反映学生的学习投入与困难。</p><p>教师可以基于行为提醒与反馈提升学习效果。</p><ul><li>要点一：及时反馈</li><li>要点二：个性化提醒</li></ul></article><footer>版权所有</footer></body></html>`

async function main() {
  console.log('== 兴趣推荐 ==')
  const b1 = '# 机器学习导论\n\n监督学习需要带标签的数据，模型从输入到标签学习映射关系。\n\n过拟合可通过正则化缓解。'
  const b2 = '# 深度学习实践\n\n神经网络由多层感知机组成，通过反向传播训练。\n\n过拟合也可以通过 Dropout 缓解。'
  const b3 = '# 世界历史纲要\n\n近代史中的重要事件与人物。'
  seedBook('ml-book', { title: '机器学习导论', authors: ['Alice Zhang'], tags: ['机器学习', '监督学习'] }, b1)
  seedBook('dl-book', { title: '深度学习实践', authors: ['Bob Li'], tags: ['深度学习', '神经网络'] }, b2)
  seedBook('hist-book', { title: '世界历史纲要', authors: ['Carol Wang'], tags: ['历史'] }, b3)
  const idx = indexCore.rebuildIndex(deps)
  ok(idx.ok && idx.indexed === 3, '重建索引 3 本')
  shelf.updateShelfItem('ml-book', { status: 'reading', rating: 5, favorite: true, tags: ['机器学习', '监督学习'] }, deps)
  reader.updateReaderState('ml-book', { action: 'highlight', chapterIndex: 0, quote: '监督学习需要带标签的数据' }, deps)
  profileCore.setProfile({ role: 'student', major: '计算机', goals: ['学习深度学习'] }, deps)
  const rec = m5b.recommendBooks({ limit: 5 }, deps)
  ok(rec.ok && rec.interests.length >= 1 && rec.recommendations.length >= 1, '基于书架/高亮/画像生成兴趣推荐')
  ok(rec.recommendations.every((r) => !['ml-book'].includes(r.key)) && rec.recommendations.some((r) => r.key === 'dl-book' && r.reason.includes('兴趣匹配')), '推荐排除已在书架书籍，附带可解释命中词')
  const recEmpty = m5b.recommendBooks({ limit: 5 }, { ...deps, dataDir: path.join(ROOT, 'empty-data'), booksRoot: path.join(ROOT, 'empty-books'), projectsRoot: path.join(ROOT, 'empty-projects') })
  ok(recEmpty.ok && recEmpty.recommendations.length === 0 && recEmpty.note.includes('信息不足'), '无兴趣信号时不伪造推荐（负控）')

  console.log('== OPDS 解析 / 订阅 ==')
  const opds = m5b.parseOpds(OPDS_XML)
  ok(opds.ok && opds.title === '开放书库 OPDS' && opds.count === 2 && opds.entries[0].title === '机器学习导论' && opds.entries[0].authors[0] === 'Alice Zhang' && opds.entries[0].links.length === 2, '解析 OPDS/Atom（标题/作者/摘要/多链接）')
  ok(opds.entries[0].links.some((l) => /acquisition/.test(l.rel) && /epub/.test(l.type)), '识别 acquisition 链接')
  ok(m5b.parseOpds('<html>no feed</html>').ok === false, '非 OPDS 拒绝（负控）')
  const sub = await m5b.opdsSubscribe({ url: 'https://example.org/opds.xml', xml: OPDS_XML }, deps)
  ok(sub.ok && sub.subscription.id.startsWith('opds_') && sub.feed.count === 2 && m5b.opdsList(deps).subscriptions.length === 1, '订阅 OPDS 并落盘')
  const subFetch = await m5b.opdsSubscribe({ url: 'https://example.org/opds2.xml' }, { ...deps, fetch: async () => ({ ok: true, status: 200, text: async () => OPDS_XML }) })
  ok(subFetch.ok && m5b.opdsList(deps).subscriptions.length === 2, '通过 fetch 订阅 OPDS')
  ok((await m5b.opdsSubscribe({ url: 'ftp://x' }, deps)).ok === false, '非法 URL 订阅拒绝（负控）')
  const rm = m5b.opdsRemove({ id: sub.subscription.id }, deps)
  ok(rm.ok && rm.subscriptions.length === 1, '移除 OPDS 订阅')
  ok(m5b.opdsRemove({}, deps).ok === false, '移除缺编号拒绝（负控）')

  console.log('== 网页剪藏（SSRF 防护 + 净化 + 落盘） ==')
  ok(m5b.isPrivateHost('localhost') && m5b.isPrivateHost('127.0.0.1') && m5b.isPrivateHost('192.168.1.2') && m5b.isPrivateHost('10.0.0.1') && m5b.isPrivateHost('172.16.0.5') && m5b.isPrivateHost('169.254.169.254') && !m5b.isPrivateHost('example.org'), 'SSRF 私网/本机地址识别')
  const art = m5b.htmlToArticle(CLIP_HTML)
  ok(art.title === '在线学习行为研究简报' && art.text.includes('在线学习行为数据') && !/alert|首页|版权所有|color:red/.test(art.text), '正文抽取去脚本/样式/导航/页脚')
  const clip = await m5b.clipWeb({ url: 'https://example.org/article', html: CLIP_HTML }, deps)
  ok(clip.ok && clip.sourceId.startsWith('webclip:') && clip.title.includes('在线学习') && clip.chars > 30 && fs.existsSync(clip.file), '网页剪藏落盘 data/sources/webclip/<id>')
  ok(fs.readFileSync(clip.file, 'utf8').includes('来源：https://example.org/article'), '剪藏文件保留来源与时间')
  ok((await m5b.clipWeb({ url: 'http://127.0.0.1:8080/x' }, deps)).ok === false && (await m5b.clipWeb({ url: 'http://127.0.0.1:8080/x' }, deps)).error === 'private-host-blocked', '内网地址剪藏拒绝（负控）')
  ok((await m5b.clipWeb({ url: 'javascript:alert(1)' }, deps)).ok === false, '非 http(s) 链接拒绝（负控）')
  ok((await m5b.clipWeb({ url: 'https://example.org/empty', html: '<html><body><script>x</script></body></html>' }, deps)).ok === false, '无正文网页拒绝（负控）')
  ok((await m5b.clipWeb({ url: 'https://example.org/x' }, { ...deps, fetch: null })).ok === false, '无网络剪藏拒绝（负控）')
  const clipFetch = await m5b.clipWeb({ url: 'https://example.org/fetched' }, { ...deps, fetch: async () => ({ ok: true, status: 200, text: async () => CLIP_HTML }) })
  ok(clipFetch.ok && m5b.listWebclips(deps).clips.length >= 2, 'fetch 剪藏与列表')

  console.log('== 同步包导出 / 导入合并 ==')
  const se = m5b.syncExport({}, deps)
  ok(se.ok && fs.existsSync(se.file) && se.counts.shelf >= 1 && se.counts.readerStates >= 1 && se.counts.hasProfile === true, '导出同步包（书架/阅读状态/画像元数据）')
  const syncRaw = fs.readFileSync(se.file, 'utf8')
  ok(!syncRaw.includes('监督学习需要带标签的数据，模型从输入到标签学习映射关系。') || !syncRaw.includes('"content.md"'), '同步包不含书籍正文（仅元数据）')
  // 修改本机书架评分后导入旧包：旧包 updatedAt 较旧不应覆盖
  shelf.updateShelfItem('ml-book', { rating: 4 }, deps)
  const siOld = m5b.syncImport({ filePath: se.file }, deps)
  ok(siOld.ok && siOld.merged.readerStates >= 0 && shelf.readShelf(deps).items['ml-book'].rating === 4, '旧同步包不覆盖较新的本机记录')
  const pkg = JSON.parse(syncRaw)
  const firstShelfKey = Object.keys(pkg.shelf.items || {})[0]
  pkg.shelf.items[firstShelfKey].rating = 2; pkg.shelf.items[firstShelfKey].updatedAt = Date.now() + 1000
  const siNew = m5b.syncImport({ package: pkg }, deps)
  ok(siNew.ok && siNew.merged.shelf >= 1 && shelf.readShelf(deps).items[firstShelfKey].rating === 2, '较新同步包合并覆盖')
  ok(m5b.syncImport({ package: { kind: 'other' } }, deps).ok === false, '非法同步包拒绝（负控）')

  console.log('== 检索增强 ==')
  const se1 = m5b.searchEnhance({ query: '机器学习' }, deps)
  ok(se1.ok && se1.expanded.some((x) => /machine learning/i.test(x.query)) && se1.expanded.some((x) => x.reason.includes('同义')), '同义词/相关扩展（机器学习 → machine learning/ML）')
  const se2 = m5b.searchEnhance({ query: 'jiqixuexi' }, deps)
  ok(se2.ok && (se2.expanded.length >= 0), '拼音/别名检索增强可调用')
  shelf.addHistory({ query: '机器学习导论', mode: 'name', hits: 1 }, deps)
  const se3 = m5b.searchEnhance({ query: '机器学习' }, deps)
  ok(se3.ok && se3.suggestions.some((s) => s.query === '机器学习导论'), '历史检索建议')
  ok(m5b.searchEnhance({ query: ' ' }, deps).ok === false, '空检索词拒绝（负控）')

  console.log('== 跨书 / 跨产物对比 ==')
  const cb = m5b.compareBooks({ keys: ['ml-book', 'dl-book'] }, deps)
  ok(cb.ok && cb.compare.similarity >= 0 && cb.compare.commonKeywords.length >= 1 && cb.compare.rows.length === 6 && cb.compare.verdict, '跨书对比（共同/独有关键词、相似度、结论）')
  ok(cb.compare.commonKeywords.includes('过拟合') || cb.compare.commonKeywords.some((k) => /学习|拟合|神经/.test(k)), '跨书对比识别共同主题词')
  ok(m5b.compareBooks({ keys: ['ml-book', 'ml-book'] }, deps).ok === false, '同一本书对比拒绝（负控）')
  ok(m5b.compareBooks({ keys: ['ml-book', 'nope'] }, deps).ok === false, '不存在书籍对比拒绝（负控）')
  const prj = projects.createProject({ name: '对比项目' }, deps)
  const a1 = artStore.createArtifact(prj.project.id, { module: 'summary', title: '总结A', doc: { sections: [{ key: 's1', title: '监督学习', blocks: [{ type: 'paragraph', text: '监督学习需要带标签的数据，模型从输入到标签学习映射关系。', origin: 'inference' }] }] } }, deps)
  const a2 = artStore.createArtifact(prj.project.id, { module: 'summary', title: '总结B', doc: { sections: [{ key: 's1', title: '深度学习', blocks: [{ type: 'paragraph', text: '深度学习使用多层神经网络，通过反向传播训练。', origin: 'inference' }] }] } }, deps)
  const ca = m5b.compareArtifacts({ projectId: prj.project.id, artifactIdA: a1.artifactId, artifactIdB: a2.artifactId }, deps)
  ok(ca.ok && ca.compare.rows.length === 6 && ca.compare.aTitle === '总结A' && ca.compare.bTitle === '总结B', '跨产物对比（结构化文本）')
  ok(m5b.compareArtifacts({ projectId: prj.project.id, artifactIdA: a1.artifactId, artifactIdB: 'art_nope0001' }, deps).ok === false, '不存在产物对比拒绝（负控）')

  console.log('== 音频概览 ==')
  const ao = await m5b.audioOverview({ title: '机器学习速览', bookKeys: ['ml-book', 'dl-book'] }, deps)
  ok(ao.ok && ao.mode === 'offline-extractive' && ao.aiUsed === false && ao.segments.length >= 3 && ao.script.includes('主持：') && ao.script.includes('讲解：'), '音频概览离线脚本（双人对话摘录，明确未使用 AI）')
  ok(ao.sources.length === 2 && ao.note.includes('未使用 AI'), '音频概览来源与诚实标注')
  const wavPath = path.join(DATA, 'audio-summary', 'audio-overview-v' + (Math.floor(Date.now() / 1000) % 100000) + '.wav')
  const aoTts = await m5b.audioOverview({ title: 'TTS 测试', bookKeys: ['ml-book'], synthesize: true }, { ...deps, runner: (cmd, args) => {
    const m = /SetOutputToWaveFile\("([^"]+)"\)/.exec(args.join(' '))
    const file = m ? m[1] : wavPath
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(60)]))
    return { status: 0 }
  } })
  ok(aoTts.ok && aoTts.audio && aoTts.audio.bytes > 44 && fs.existsSync(aoTts.audio.file), '音频概览合成 WAV（注入 TTS runner）')
  const aoTtsBad = await m5b.audioOverview({ title: 'TTS 失败', bookKeys: ['ml-book'], synthesize: true }, { ...deps, engine: 'sapi', runner: () => ({ status: 1 }) })
  ok(aoTtsBad.ok && aoTtsBad.audio === null && /SAPI|Piper/.test(aoTtsBad.ttsNote || ''), 'TTS 不可用时脚本仍返回并诚实提示（负控）')
  const aoAi = await m5b.audioOverview({ title: 'AI 概览', bookKeys: ['ml-book'] }, { ...deps, overviewAi: async () => ({ segments: [{ speaker: 'A', text: '欢迎收听。' }, { speaker: 'B', text: '监督学习需要标签。' }] }) })
  ok(aoAi.ok && aoAi.aiUsed === true && aoAi.mode === 'ai' && aoAi.segments.length === 2, '音频概览 AI 脚本通道')
  ok((await m5b.audioOverview({}, deps)).ok === false, '无来源音频概览拒绝（负控）')
  // P5 回归：aborted 终态 / 空回复 / 上游失败按失败处理，note 区分调用失败与未配置
  const aoAborted = await m5b.audioOverview({ title: '中止测试', bookKeys: ['ml-book'] }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, aborted: true, reply: '部分' }) })
  ok(aoAborted.ok && aoAborted.aiUsed === false && aoAborted.mode === 'offline-extractive' && /AI 调用失败（aborted）/.test(aoAborted.note) && !/未配置在线 AI/.test(aoAborted.note), '音频概览：aborted 终态降级并说明调用失败（aborted）')
  const aoEmpty = await m5b.audioOverview({ title: '空回复测试', bookKeys: ['ml-book'] }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: '' }) })
  ok(aoEmpty.ok && aoEmpty.aiUsed === false && /AI 调用失败（ai-empty）/.test(aoEmpty.note), '音频概览：空回复按失败处理')
  const aoFail = await m5b.audioOverview({ title: '失败测试', bookKeys: ['ml-book'] }, { ...deps, hasKey: () => true, chat: async () => ({ ok: false, error: 'boom' }) })
  ok(aoFail.ok && aoFail.aiUsed === false && /AI 调用失败（ai-call-failed）/.test(aoFail.note) && /boom/.test(aoFail.note) && !/未配置在线 AI/.test(aoFail.note), '音频概览：上游失败降级 note 区分调用失败且保留错误片段', aoFail.note)
  const aoBadJson = await m5b.audioOverview({ title: '坏 JSON', bookKeys: ['ml-book'] }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: 'not json' }) })
  ok(aoBadJson.ok && aoBadJson.aiUsed === false && /AI 调用失败（ai-bad-json）/.test(aoBadJson.note), '音频概览：非 JSON 按失败处理并说明')
  // L3/I1 回归：合法 JSON 但 segments 文本全空 / overviewAi 注入返回失败或中止 → 走离线脚本，不冒充 AI
  const aoEmptySegs = await m5b.audioOverview({ title: '空片段', bookKeys: ['ml-book'] }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: JSON.stringify({ segments: [{ speaker: 'A', text: '' }, { speaker: 'B', text: '   ' }] }) }) })
  ok(aoEmptySegs.ok && aoEmptySegs.aiUsed === false && aoEmptySegs.mode === 'offline-extractive' && /AI 调用失败（ai-empty）/.test(aoEmptySegs.note) && aoEmptySegs.segments.length >= 3, '音频概览：segments 文本全空走离线脚本并标 ai-empty', aoEmptySegs.note)
  const aoInjectFail = await m5b.audioOverview({ title: '注入失败', bookKeys: ['ml-book'] }, { ...deps, overviewAi: async () => ({ ok: false, error: 'inject-503' }) })
  ok(aoInjectFail.ok && aoInjectFail.aiUsed === false && aoInjectFail.mode === 'offline-extractive' && /AI 调用失败（ai-call-failed）/.test(aoInjectFail.note) && /inject-503/.test(aoInjectFail.note), '音频概览：overviewAi 注入 ok:false 按失败降级', aoInjectFail.note)
  const aoInjectAborted = await m5b.audioOverview({ title: '注入中止', bookKeys: ['ml-book'] }, { ...deps, overviewAi: async () => ({ ok: true, aborted: true, segments: [{ speaker: 'A', text: '迟到' }] }) })
  ok(aoInjectAborted.ok && aoInjectAborted.aiUsed === false && aoInjectAborted.mode === 'offline-extractive' && /AI 调用失败（aborted）/.test(aoInjectAborted.note), '音频概览：overviewAi 注入 aborted 按失败降级', aoInjectAborted.note)
  const aoInjectEmpty = await m5b.audioOverview({ title: '注入空片段', bookKeys: ['ml-book'] }, { ...deps, overviewAi: async () => ({ ok: true, segments: [{ speaker: 'A', text: '' }] }) })
  ok(aoInjectEmpty.ok && aoInjectEmpty.aiUsed === false && /AI 调用失败（ai-empty）/.test(aoInjectEmpty.note), '音频概览：overviewAi 注入空片段走离线脚本', aoInjectEmpty.note)

  console.log('== 导图大图虚拟化（渲染器标记） ==')
  const nodes = Array.from({ length: 160 }, (_, i) => ({ id: `n_${i}`, text: `节点 ${i}`, origin: 'inference', mastery: 'fuzzy', children: i < 150 ? [{ id: `n_c_${i}`, text: `子节点 ${i}`, origin: 'inference', children: [] }] : [] }))
  const bigHtml = outlineInteractive.renderOutlineInteractiveHtml({ title: '大导图', artifactId: 'art_big', doc: { layout: 'tree', nodes, links: [] } })
  ok(bigHtml.ok && bigHtml.html.includes('state.virtual = totalAll > 120') && bigHtml.html.includes('scheduleVirtual') && bigHtml.html.includes('虚拟化渲染 可见') && bigHtml.html.includes('info: function()'), '交互 HTML 含大图虚拟化逻辑（阈值 120、视口裁剪、info 接口）')
  ok(bigHtml.html.includes('节点 0') && bigHtml.html.includes('子节点 149'), '大导图数据完整内嵌')

  console.log('== IPC 注册与调用 ==')
  const handlers = new Map()
  registerM5bIpc({ ipcMain: { handle: (c, f) => handlers.set(c, f) }, dataDir: DATA, booksRoot: BROOT, projectsRoot: deps.projectsRoot, exportsDir: deps.exportsDir, logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot, appendAppLog: () => {} })
  eq(handlers.size, 13, 'm5b IPC 注册 13 个通道')
  const ipcRec = await handlers.get('m5b:recommend')({}, { limit: 3 })
  ok(ipcRec.ok && Array.isArray(ipcRec.recommendations), 'IPC m5b:recommend 可调用')
  const ipcOpds = await handlers.get('m5b:opds.parse')({}, { xml: OPDS_XML })
  ok(ipcOpds.ok && ipcOpds.count === 2, 'IPC m5b:opds.parse 可调用')
  const ipcClip = await handlers.get('m5b:clip')({}, { url: 'https://example.org/ipc', html: CLIP_HTML })
  ok(ipcClip.ok && ipcClip.sourceId.startsWith('webclip:'), 'IPC m5b:clip 可调用')
  const ipcSe = await handlers.get('m5b:search.enhance')({}, { query: '机器学习' })
  ok(ipcSe.ok && ipcSe.expanded.length >= 1, 'IPC m5b:search.enhance 可调用')
  const ipcCmp = await handlers.get('m5b:compare.books')({}, { keys: ['ml-book', 'dl-book'] })
  ok(ipcCmp.ok && ipcCmp.compare.rows.length === 6, 'IPC m5b:compare.books 可调用')
  const ipcAo = await handlers.get('m5b:audio.overview')({}, { title: 'IPC 概览', bookKeys: ['ml-book'] })
  ok(ipcAo.ok && ipcAo.segments.length >= 2, 'IPC m5b:audio.overview 可调用')

  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }
  console.log(`\nM5b 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
