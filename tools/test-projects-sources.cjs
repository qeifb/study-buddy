'use strict'

// M1 离线单测：core/projects.js、core/sources.js、core/provenance.js
// 运行：node tools/test-projects-sources.cjs
// 全部在系统临时目录构造隔离数据，不触碰 C:\Study\data。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const projects = require('../app/core/projects')
const sources = require('../app/core/sources')
const provenance = require('../app/core/provenance')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m1-test-'))
const DATA = path.join(ROOT, 'data')
const DATA2 = path.join(ROOT, 'data2')
fs.mkdirSync(path.join(DATA, 'log'), { recursive: true })
fs.mkdirSync(path.join(DATA, 'book', 'gutendex-11'), { recursive: true })
fs.mkdirSync(path.join(DATA, 'exports'), { recursive: true })
fs.mkdirSync(path.join(DATA2, 'log'), { recursive: true })
const deps = { dataDir: DATA, logsDir: path.join(DATA, 'log'), exportsDir: path.join(DATA, 'exports') }
const deps2 = { dataDir: DATA2, logsDir: path.join(DATA2, 'log'), exportsDir: path.join(DATA2, 'exports') }

let pass = 0
let fail = 0
const failures = []
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`) }
  else { fail++; failures.push(name); console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`) }
}

function loadJSZip() {
  const vendorDir = path.join(__dirname, '..', 'app', 'vendor', 'pptx')
  const src = fs.readFileSync(path.join(vendorDir, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, vendorDir)
  return mod.exports.default || mod.exports
}

function makePdf(text) {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
  const deflated = zlib.deflateSync(Buffer.from(stream, 'latin1'))
  const head = Buffer.from('%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Count 1 /Kids [3 0 R] >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>endobj\n4 0 obj<< /Length ' + deflated.length + ' /Filter /FlateDecode >>\nstream\n', 'latin1')
  const tail = Buffer.from('\nendstream\nendobj\ntrailer<< /Root 1 0 R >>\n%%EOF\n', 'latin1')
  return Buffer.concat([head, deflated, tail])
}

;(async () => {
  // ---------- 测试素材准备 ----------
  const logText = `# 演示课程日志\n课程：演示课\n抓取时间：2026-12-22 10:00\n时长：05:30\n转写段数：2\n来源页面：https://example.com/course?chapterId=1001\n---\n00:00 监督学习使用带标签数据训练模型。\n02:10 无监督学习不依赖标签。\n`
  fs.writeFileSync(path.join(DATA, 'log', 'demo-log.md'), logText, 'utf8')
  const mediaText = `# 演示视频\n- 类型：视频转写\n- 时长：01:20\n- 转写段数：3\n- 来源文件：demo.mp4\n---\n00:00 这是视频转写正文。\n`
  fs.writeFileSync(path.join(DATA, 'log', 'demo-media.md'), mediaText, 'utf8')
  fs.writeFileSync(path.join(DATA, 'book', 'gutendex-11', 'meta.json'), JSON.stringify({ key: 'gutendex-11', title: 'Alice', authors: ['Lewis Carroll'], publisher: 'Project Gutenberg', chars: 0 }), 'utf8')
  fs.writeFileSync(path.join(DATA, 'book', 'gutendex-11', 'content.md'), 'Alice was beginning to get very tired of sitting by her sister.', 'utf8')

  // ---------- provenance ----------
  const a1 = provenance.createAnchor({ sourceId: 'log:demo-log.md', locator: { timestamp: 130 }, quote: '无监督学习不依赖标签。' })
  check('provenance: 锚点结构含 quoteHash/snapshotId/verified', Boolean(a1.quoteHash) && a1.verified === false && a1.locator.timestamp === 130)
  const v1 = provenance.verifyAnchor(a1, logText)
  check('provenance: 原文引文 verified=true', v1.verified === true)
  const v2 = provenance.verifyAnchor({ ...a1, quote: '无监督学习必须依赖大量标签。' }, logText)
  check('provenance: 篡改引文（负控）verified=false', v2.verified === false)
  const v3 = provenance.verifyAnchor({ ...a1, quote: ' 无监督学习 不依赖标签。 ' }, logText)
  check('provenance: 空白归一化匹配 verified=true', v3.verified === true)
  const v4 = provenance.verifyAnchors([a1, { ...a1, sourceId: 'log:missing.md' }], (sid) => (sid === 'log:demo-log.md' ? logText : ''))
  check('provenance: 不存在的 sourceId verified=false', v4[0].verified === true && v4[1].verified === false)
  check('provenance: origin 归一化', provenance.normalizeOrigin('SOURCE') === 'source' && provenance.normalizeOrigin('bad') === 'inference')
  const cu = provenance.buildContextUsage({ sources: [{ sourceId: 'log:demo-log.md', charsUsed: 100, totalChars: 400 }], charsSent: 100 })
  check('provenance: contextUsage 截断透明', cu.truncated === true && cu.sources[0].charsUsed === 100 && cu.sources[0].totalChars === 400)
  check('provenance: locatorLabel 时间戳', provenance.locatorLabel(a1) === '02:10')
  check('provenance: sourceChanged', provenance.sourceChanged({ hash: 'sha256:a' }, 'sha256:b') === true && provenance.sourceChanged({ hash: 'sha256:a' }, 'sha256:a') === false)

  // ---------- projects CRUD ----------
  const c = projects.createProject({ name: '机器学习入门', type: 'course', tags: ['期末复习'], roleView: 'student' }, deps)
  check('projects: 创建项目', c.ok && /^prj_/.test(c.project.id) && c.project.name === '机器学习入门' && c.project.roleView === 'student')
  const pid = c.project.id
  const list1 = projects.listProjects({}, deps)
  check('projects: 列表可见', list1.length === 1 && list1[0].id === pid)
  const g = projects.getProject(pid, deps)
  check('projects: 读取项目', g.ok && g.project.schemaVersion === 1)
  check('projects: 非法 ID 拒绝', projects.getProject('../../etc', deps).ok === false)
  const u = projects.updateProject(pid, { description: '复习用', dueDate: '2027-01-10' }, deps)
  check('projects: 更新字段', u.ok && u.project.description === '复习用' && u.project.dueDate === '2027-01-10')
  const a1res = projects.attachSource(pid, 'log:demo-log.md', deps)
  const a2res = projects.attachSource(pid, 'log:demo-log.md', deps)
  check('projects: 挂载素材去重', a1res.ok && a2res.project.sources.length === 1)
  const det = projects.detachSource(pid, 'log:demo-log.md', deps)
  check('projects: 移除素材', det.ok && det.project.sources.length === 0)
  projects.attachSource(pid, 'log:demo-log.md', deps)
  projects.attachSource(pid, 'book:gutendex-11', deps)
  const art = projects.addArtifact(pid, { artifactId: 'art_demo0001', module: 'outline', title: '知识导图', latestVersion: 1 }, deps)
  check('projects: 挂载产物', art.ok && art.project.artifacts.length === 1)
  const note = projects.addNote(pid, '第一条笔记', deps)
  check('projects: 添加笔记', note.ok && note.note.id.startsWith('note_'))
  const note2 = projects.updateNote(pid, note.note.id, '修改后的笔记', deps)
  check('projects: 更新笔记', note2.ok && note2.project.notes[0].text === '修改后的笔记')
  const note3 = projects.removeNote(pid, note.note.id, deps)
  check('projects: 删除笔记', note3.ok && note3.project.notes.length === 0)
  const arch = projects.archiveProject(pid, true, deps)
  check('projects: 归档后默认列表隐藏', arch.ok && projects.listProjects({}, deps).length === 0 && projects.listProjects({ includeArchived: true }, deps).length === 1)
  projects.archiveProject(pid, false, deps)

  // ---------- 快照 ----------
  const snap = projects.writeSnapshot(pid, { sourceId: 'log:demo-log.md', kind: 'log', title: '演示课程日志', hash: 'sha256:x', text: logText }, deps)
  check('projects: 写入素材快照', snap.ok && snap.snapshotId.startsWith('snap_') && snap.truncated === false)
  const snapRead = projects.readSnapshot(pid, snap.snapshotId, deps)
  check('projects: 读取快照', snapRead && snapRead.text === logText && snapRead.sourceId === 'log:demo-log.md')
  const vSnap = provenance.verifyAnchor({ ...a1, snapshotId: snap.snapshotId }, snapRead.text)
  check('projects: 快照文本核验引文', vSnap.verified === true)
  const snapList = projects.listSnapshots(pid, deps)
  check('projects: 快照列表', snapList.length === 1 && snapList[0].snapshotId === snap.snapshotId)

  // ---------- 复制 / 导出 / 导入 ----------
  const dup = projects.duplicateProject(pid, { name: '机器学习入门（副本）' }, deps)
  check('projects: 复制项目', dup.ok && dup.project.id !== pid && dup.project.sources.length === 2 && dup.project.artifacts.length === 1)
  projects.removeProject(dup.project.id, deps)
  check('projects: 删除副本只删项目目录', projects.listProjects({}, deps).length === 1 && fs.existsSync(path.join(DATA, 'log', 'demo-log.md')))

  const exp = await projects.exportProject(pid, deps)
  check('projects: 导出项目包', exp.ok && exp.file && fs.existsSync(exp.file) && exp.bytes > 100)
  const imp = await projects.importProject(exp.file, {}, deps2)
  check('projects: 隔离环境导入项目包', imp.ok && imp.project.id !== pid && imp.project.sources.length === 2 && imp.project.artifacts.length === 1)
  const impSnaps = projects.listSnapshots(imp.project.id, deps2)
  check('projects: 导入后快照保留', impSnaps.length === 1)

  // 损坏 JSON 备份（负控）
  const corruptDir = projects.projectDir(imp.project.id, deps2)
  fs.writeFileSync(path.join(corruptDir, 'project.json'), '{broken json', 'utf8')
  const listCorrupt = projects.listProjects({ includeArchived: true }, deps2)
  const bak = fs.readdirSync(corruptDir).filter((n) => /^project\.json\.corrupt-\d+\.bak$/.test(n))
  check('projects: 损坏 project.json 自动备份 .corrupt 且不崩', listCorrupt.length === 0 && bak.length === 1)

  // 恶意 zip（负控）：zip slip 不写出目标目录
  const JSZip = loadJSZip()
  const evil = new JSZip()
  evil.file('manifest.json', JSON.stringify({ schemaVersion: 1, kind: 'studybuddy-project-package' }))
  evil.file('project.json', JSON.stringify({ schemaVersion: 1, id: 'prj_evil0001', name: 'evil', sources: [], artifacts: [], notes: [] }))
  evil.file('../evil.txt', 'pwned')
  evil.file('snapshots/../../escape.txt', 'pwned')
  const evilBuf = await evil.generateAsync({ type: 'nodebuffer' })
  const evilRes = await projects.importProject(evilBuf, {}, deps2)
  const escaped = fs.existsSync(path.join(DATA2, 'evil.txt')) || fs.existsSync(path.join(ROOT, 'escape.txt')) || fs.existsSync(path.join(DATA2, 'snapshots', '..', 'escape.txt'))
  check('projects: zip slip 被拒绝或安全忽略（负控）', escaped === false && (evilRes.ok === false || evilRes.ok === true))
  const badSchema = await projects.importProject(Buffer.from('not a zip'), {}, deps2)
  check('projects: 非法项目包被拒绝', badSchema.ok === false)

  // ---------- 旧产物迁移索引 ----------
  fs.mkdirSync(path.join(DATA, 'exports'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'exports', 'slides-demo.pptx'), 'fake', 'utf8')
  fs.mkdirSync(path.join(DATA, 'outlines'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'outlines', 'cache1.json'), '{"a":1}', 'utf8')
  const lg1 = projects.legacyIndex({}, deps)
  check('projects: 旧产物索引建立', lg1.ok && lg1.items.some((x) => x.legacyPath === 'exports/slides-demo.pptx') && lg1.items.some((x) => x.legacyPath === 'outlines/cache1.json') && lg1.migrated === false)
  const lg2 = projects.legacyIndex({}, deps)
  const mig = projects.readMigrations(deps)
  check('projects: 旧产物迁移幂等（不改旧文件）', lg2.migrated === true && mig.projectsMigration === 1 && fs.existsSync(path.join(DATA, 'exports', 'slides-demo.pptx')))

  // ---------- sources：列表 ----------
  const ls = sources.listSources({}, deps)
  const ids = ls.sources.map((s) => s.id)
  check('sources: 列表含课程日志/媒体日志/电子书', ls.ok && ids.includes('log:demo-log.md') && ids.includes('media:demo-media.md') && ids.includes('book:gutendex-11'), ids.join(', '))
  const logRead = sources.readSource('log:demo-log.md', {}, deps)
  check('sources: 读取课程日志正文', logRead.ok && logRead.kind === 'log' && /监督学习使用带标签数据/.test(logRead.text) && logRead.totalChars > 0)
  const bookRead = sources.readSource('book:gutendex-11', {}, deps)
  check('sources: 读取电子书', bookRead.ok && bookRead.kind === 'book' && /Alice/.test(bookRead.text))
  const trunc = sources.readSource('log:demo-log.md', { maxChars: 10 }, deps)
  check('sources: 读取截断透明', trunc.ok && trunc.truncated === true && trunc.chars === 10 && trunc.totalChars > 10)
  check('sources: 路径穿越读取被拒绝', sources.readSource('log:../settings.json', {}, deps).ok === false)
  check('sources: 非法 ID 拒绝', sources.readSource('', {}, deps).ok === false && sources.readSource('weird:x', {}, deps).ok === false)

  // ---------- sources：导入 ----------
  const inDir = path.join(ROOT, 'incoming')
  fs.mkdirSync(inDir, { recursive: true })
  fs.writeFileSync(path.join(inDir, 'note.html'), '<html><head><style>.x{}</style><script>bad()</script></head><body><h1>网页剪藏标题</h1><p>正文内容 &amp; 实体</p></body></html>', 'utf8')
  fs.writeFileSync(path.join(inDir, 'paper.pdf'), makePdf('StudyBuddy PDF text layer sample 2026'))
  const z = new JSZip()
  z.file('ppt/slides/slide1.xml', '<p:sld xmlns:a="a"><a:t>第一页标题</a:t><a:t>要点一</a:t></p:sld>')
  z.file('ppt/slides/slide2.xml', '<p:sld xmlns:a="a"><a:t>第二页标题</a:t></p:sld>')
  fs.writeFileSync(path.join(inDir, 'deck.pptx'), await z.generateAsync({ type: 'nodebuffer' }))
  fs.writeFileSync(path.join(inDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
  fs.writeFileSync(path.join(inDir, 'voice.mp3'), Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]))
  const impRes = await sources.importFiles([
    path.join(inDir, 'note.html'),
    path.join(inDir, 'paper.pdf'),
    path.join(inDir, 'deck.pptx'),
    path.join(inDir, 'pic.png'),
    path.join(inDir, 'voice.mp3'),
  ], {}, deps)
  const kindsGot = impRes.items.map((x) => x.kind).sort().join(',')
  check('sources: 批量导入 5 类素材', impRes.ok && impRes.items.length === 5 && kindsGot === 'audio,image,pdf,slide,webclip', kindsGot)
  const htmlItem = impRes.items.find((x) => x.kind === 'webclip')
  const htmlRead = sources.readSource(htmlItem.id, {}, deps)
  check('sources: HTML 去脚本样式并解码实体', htmlRead.ok && /网页剪藏标题/.test(htmlRead.text) && !/bad\(\)/.test(htmlRead.text) && /& 实体/.test(htmlRead.text), htmlRead.text)
  const pdfItem = impRes.items.find((x) => x.kind === 'pdf')
  const pdfRead = sources.readSource(pdfItem.id, {}, deps)
  check('sources: PDF 文本层抽取', pdfRead.ok && /StudyBuddy PDF text layer sample/.test(pdfRead.text), pdfRead.text)
  const slideItem = impRes.items.find((x) => x.kind === 'slide')
  const slideRead = sources.readSource(slideItem.id, {}, deps)
  check('sources: PPTX 抽取分页文本', slideRead.ok && /第 1 页/.test(slideRead.text) && /要点一/.test(slideRead.text) && /第 2 页/.test(slideRead.text), slideRead.text)
  const imgItem = impRes.items.find((x) => x.kind === 'image')
  const imgRead = sources.readSource(imgItem.id, {}, deps)
  check('sources: 图片素材标注需识图/OCR', imgRead.ok && /识图|OCR/.test(imgRead.text) && imgItem.extraction && imgItem.extraction.ok === false && imgItem.extraction.reason === 'needs-vision')
  const audioItem = impRes.items.find((x) => x.kind === 'audio')
  const audioRead = sources.readSource(audioItem.id, {}, deps)
  check('sources: 录音素材标注需转写', audioRead.ok && /转写/.test(audioRead.text) && audioItem.extraction.reason === 'needs-transcribe')
  const impDup = await sources.importFiles([path.join(inDir, 'note.html')], {}, deps)
  check('sources: 重复导入按 hash 去重', impDup.ok && impDup.items.length === 1 && impDup.items[0].duplicate === true)
  const metaFile = path.join(sources.sourceDir('webclip', htmlItem.key, deps), 'meta.json')
  check('sources: 落盘 meta.json / content.md / original', fs.existsSync(metaFile) && fs.existsSync(path.join(sources.sourceDir('webclip', htmlItem.key, deps), 'content.md')) && fs.existsSync(path.join(sources.sourceDir('webclip', htmlItem.key, deps), 'original.html')))

  // 健康检查 / 失效检测
  const h1 = sources.healthCheck(pdfItem.id, deps)
  check('sources: 健康检查正常', h1.ok && h1.exists && h1.readable && h1.stale === false)
  fs.writeFileSync(path.join(sources.sourceDir('pdf', pdfItem.key, deps), 'original.pdf'), makePdf('Tampered content 999999'))
  const h2 = sources.healthCheck(pdfItem.id, deps)
  check('sources: 原始文件被改后检测 stale', h2.ok && h2.stale === true)
  const hMissing = sources.healthCheck('log:no-such-log.md', deps)
  check('sources: 不存在素材健康检查 exists=false', hMissing.exists === false)
  check('sources: 日志/电子书不可在素材库删除', sources.removeSource('log:demo-log.md', deps).ok === false && sources.removeSource('book:gutendex-11', deps).ok === false)
  const rm = sources.removeSource(imgItem.id, deps)
  check('sources: 删除导入素材', rm.ok && !fs.existsSync(sources.sourceDir('image', imgItem.key, deps)))
  const snapSrc = await sources.snapshotSource(pid, 'log:demo-log.md', {}, deps)
  check('sources: 素材快照委托项目快照', snapSrc.ok && /^snap_/.test(snapSrc.snapshotId))
  // P2 回归：非法 projectId 不得抛异常（返回对象）
  for (const badId of ['bad-id', '', 'prj_../..']) {
    let threw = false
    let r = null
    try { r = await sources.snapshotSource(badId, 'log:demo-log.md', {}, deps) } catch { threw = true }
    check(`sources: snapshotSource 非法 projectId ${JSON.stringify(badId)} 返回对象不抛异常`, threw === false && r && r.ok === false && r.error === 'invalid-project-id', threw ? 'threw' : JSON.stringify(r))
    let threwA = false
    let ra = null
    try { ra = projects.attachSource(badId, 'log:demo-log.md', deps) } catch { threwA = true }
    check(`projects: attachSource 非法 id ${JSON.stringify(badId)} 返回对象不抛异常`, threwA === false && ra && ra.ok === false, threwA ? 'threw' : JSON.stringify(ra))
    let threwD = false
    let rd = null
    try { rd = projects.detachSource(badId, 'log:demo-log.md', deps) } catch { threwD = true }
    check(`projects: detachSource 非法 id ${JSON.stringify(badId)} 返回对象不抛异常`, threwD === false && rd && rd.ok === false, threwD ? 'threw' : JSON.stringify(rd))
  }

  console.log(`\n=== M1 单测：${pass} PASS / ${fail} FAIL ===`)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
})().catch((e) => {
  console.error('TEST ERROR', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(2)
})
