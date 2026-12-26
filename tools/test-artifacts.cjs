'use strict'

// M2a 离线单测：结构化产物 schema/store/ops/diff/render-html/render-md + ipc/artifacts.js
// 运行：node tools/test-artifacts.cjs（全部在系统临时目录，不触碰 C:\Study\data）

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const projects = require('../app/core/projects')
const store = require('../app/core/artifacts/store')
const ops = require('../app/core/artifacts/ops')
const diff = require('../app/core/artifacts/diff')
const schema = require('../app/core/artifacts/schema')
const { renderArtifactHtml } = require('../app/core/artifacts/render-html')
const { renderArtifactMd } = require('../app/core/artifacts/render-md')
const { registerArtifactsIpc } = require('../app/ipc/artifacts')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m2a-test-'))
const DATA = path.join(ROOT, 'data')
fs.mkdirSync(path.join(DATA, 'log'), { recursive: true })
fs.writeFileSync(path.join(DATA, 'log', 'demo-log.md'), `# 演示课程日志\n课程：演示课\n抓取时间：2026-12-22 10:00\n时长：05:30\n转写段数：2\n来源页面：https://example.com/course?chapterId=1001\n---\n00:00 监督学习使用带标签数据训练模型。\n02:10 无监督学习不依赖标签。\n`, 'utf8')
const deps = { dataDir: DATA, logsDir: path.join(DATA, 'log'), exportsDir: path.join(DATA, 'exports') }

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`) }
}

;(async () => {
  const proj = projects.createProject({ name: 'M2a 测试项目', type: 'course' }, deps)
  const pid = proj.project.id
  projects.attachSource(pid, 'log:demo-log.md', deps)
  const snap = projects.writeSnapshot(pid, { sourceId: 'log:demo-log.md', kind: 'log', title: '演示课程日志', hash: 'sha256:x', text: fs.readFileSync(path.join(DATA, 'log', 'demo-log.md'), 'utf8') }, deps)

  const created = store.createArtifact(pid, {
    module: 'summary',
    title: '监督学习总结',
    roleView: 'student',
    templateId: 'summary-onepage',
    model: 'test-model',
    sourceRefs: ['log:demo-log.md'],
    contextUsage: { sources: [{ sourceId: 'log:demo-log.md', charsUsed: 20, totalChars: 60 }], charsSent: 20 },
    doc: {
      sections: [{
        id: 'sec_1', title: '核心概念',
        blocks: [
          { id: 'b_intro', type: 'paragraph', text: '监督学习使用带标签数据训练模型。', origin: 'source', anchors: [{ sourceId: 'log:demo-log.md', locator: { timestamp: 0 }, quote: '监督学习使用带标签数据训练模型。', snapshotId: snap.snapshotId }] },
          { id: 'b_claim', type: 'paragraph', text: '无监督学习不需要任何数据。', origin: 'inference', anchors: [{ sourceId: 'log:demo-log.md', quote: '这句话原文里不存在', snapshotId: snap.snapshotId }] },
          { id: 'b_bullets', type: 'bullets', text: '分类\n回归', origin: 'source' },
        ],
      }],
    },
  }, deps)
  check('artifacts: 创建产物 v1', created.ok && created.version === 1 && /^art_/.test(created.artifactId))
  const aid = created.artifactId
  const got1 = store.getArtifact(pid, aid, 0, deps)
  check('artifacts: 读取产物与版本元数据', got1.ok && got1.artifact.versionMeta.version === 1 && got1.artifact.versionMeta.reason === 'generate' && got1.versions.length === 1)
  const intro = schema.findBlockEntry(got1.artifact.doc, 'b_intro')
  const claim = schema.findBlockEntry(got1.artifact.doc, 'b_claim')
  check('artifacts: 锚点核验（真实引文 verified=true）', intro && intro.block.anchors[0].verified === true)
  check('artifacts: 锚点核验（伪造引文负控 verified=false）', claim && claim.block.anchors[0].verified === false)
  check('artifacts: 锚点 quoteHash 写入', Boolean(intro.block.anchors[0].quoteHash && intro.block.anchors[0].quoteHash.startsWith('sha256:')))
  check('artifacts: 项目产物索引同步', projects.getProject(pid, deps).project.artifacts.some((a) => a.artifactId === aid && a.latestVersion === 1))

  // 块编辑：只影响目标块
  const e1 = store.getArtifact(pid, aid, 0, deps).artifact
  const saveRes = ops.saveBlock(e1.doc, 'b_intro', { text: '监督学习使用带标签数据训练模型（已编辑）。' })
  check('ops: saveBlock 成功', saveRes.ok && /已编辑/.test(saveRes.block.text))
  const e1b = schema.findBlockEntry(e1.doc, 'b_claim')
  check('ops: 编辑一块不影响其他块', e1b.block.text === '无监督学习不需要任何数据。')
  const sv2 = store.saveVersion(pid, e1, { reason: 'edit', editor: 'user', note: '编辑 b_intro' }, deps)
  check('store: 保存为 v2', sv2.ok && sv2.version === 2 && sv2.meta.latestVersion === 2)

  // 锁定负控
  const e2 = store.getArtifact(pid, aid, 0, deps).artifact
  const lock = ops.lockBlock(e2.doc, 'b_intro', true)
  check('ops: 锁定块', lock.ok && lock.locked === true)
  const tryEditLocked = ops.saveBlock(e2.doc, 'b_intro', { text: '不应被写入' })
  check('ops: 锁定块禁止编辑（负控）', tryEditLocked.ok === false && tryEditLocked.error === 'block-locked')
  let rewriteCalled = false
  const tryRewriteLocked = await ops.rewriteBlock(e2.doc, 'b_intro', { instruction: '扩写' }, async () => { rewriteCalled = true; return '改写' })
  check('ops: 锁定块禁止局部重写（负控，不调用模型）', tryRewriteLocked.ok === false && tryRewriteLocked.error === 'block-locked' && rewriteCalled === false)
  const tryRemoveLocked = ops.removeBlock(e2.doc, 'b_intro')
  check('ops: 锁定块禁止删除（负控）', tryRemoveLocked.ok === false && tryRemoveLocked.error === 'block-locked')
  store.saveVersion(pid, e2, { reason: 'edit', editor: 'user' }, deps)

  // 解锁 + 局部重写
  const e3 = store.getArtifact(pid, aid, 0, deps).artifact
  ops.lockBlock(e3.doc, 'b_intro', false)
  const rw = await ops.rewriteBlock(e3.doc, 'b_intro', { instruction: '扩写一句话' }, async ({ text, instruction }) => `${text}（${instruction}）`)
  check('ops: 解锁后局部重写成功并记录 before/after', rw.ok && rw.changed === true && rw.before !== rw.after && e3.doc.sections[0].blocks[0].attrs.lastRewrite)
  const rwEmpty = await ops.rewriteBlock(e3.doc, 'b_intro', {}, async () => '   ')
  check('ops: 改写为空保留原文并报错', rwEmpty.ok === false && rwEmpty.error === 'rewrite-empty')
  const rwSame = await ops.rewriteBlock(e3.doc, 'b_intro', {}, async ({ text }) => text)
  check('ops: 改写无变化 changed=false', rwSame.ok === true && rwSame.changed === false)
  const sv4 = store.saveVersion(pid, e3, { reason: 'rewrite', editor: 'ai-rewrite' }, deps)
  check('store: 重写保存新版本', sv4.ok && sv4.version === 4)

  // 增删移动 / 评论
  const e4 = store.getArtifact(pid, aid, 0, deps).artifact
  const addRes = ops.addBlock(e4.doc, { block: { type: 'callout', text: '新增提示块' }, afterId: 'b_intro' })
  check('ops: addBlock 插入到指定块之后', addRes.ok && e4.doc.sections[0].blocks[1].text === '新增提示块')
  const newId = addRes.block.id
  const moveRes = ops.moveBlock(e4.doc, newId, 'down')
  check('ops: moveBlock 下移', moveRes.ok && e4.doc.sections[0].blocks[2].id === newId)
  const rmRes = ops.removeBlock(e4.doc, newId)
  check('ops: removeBlock 删除', rmRes.ok && !schema.findBlockEntry(e4.doc, newId))
  const cmt = ops.addComment(e4.doc, 'b_claim', '这条是推断，需要核对', 'teacher')
  check('ops: 评论写入 attrs.comments', cmt.ok && e4.doc.sections[0].blocks.find((b) => b.id === 'b_claim').attrs.comments.length === 1)
  const sv5 = store.saveVersion(pid, e4, { reason: 'edit', editor: 'user' }, deps)
  check('store: 编辑保存 v5', sv5.ok && sv5.version === 5)

  // diff + 回滚 + 另存
  const d15 = store.diffVersions(pid, aid, 1, 5, deps)
  check('diff: v1→v5 识别修改块', d15.ok && d15.modified.some((m) => m.id === 'b_intro') && d15.summary.totalBefore === 3 && d15.summary.totalAfter === 3)
  const d14 = diff.diffDocs({ blocks: [{ id: 'b_1', text: 'A' }, { id: 'b_2', text: 'B' }] }, { blocks: [{ id: 'b_2', text: 'B2' }, { id: 'b_3', text: 'C' }] })
  check('diff: 新增/删除/修改/移动四类', d14.summary.added === 1 && d14.summary.removed === 1 && d14.summary.modified === 1 && d14.summary.moved === 1)
  const rb = store.rollback(pid, aid, 1, deps)
  check('store: 回滚生成新版本且内容等于 v1', rb.ok && rb.version === 6 && rb.artifact.versionMeta.reason === 'rollback' && rb.artifact.doc.sections[0].blocks[0].text === '监督学习使用带标签数据训练模型。')
  const san = store.saveAsNew(pid, aid, 1, '另存的新产物', deps)
  check('store: 另存为新产物', san.ok && san.artifactId !== aid && san.artifact.title === '另存的新产物')
  const missing = store.getArtifact(pid, 'art_notexist123', 0, deps)
  check('store: 不存在的产物返回错误', missing.ok === false)
  check('store: 非法 artifactId 拒绝', store.getArtifact(pid, '../evil', 0, deps).ok === false)

  // 渲染 HTML / MD
  const art = store.getArtifact(pid, aid, 1, deps).artifact
  const html = renderArtifactHtml(art)
  check('render-html: 显式 AI 标识与隐式 meta', html.includes('本内容由 AI 生成，需人工核对') && html.includes('<meta name="ai-generated" content="true">') && html.includes('<meta name="ai-tool" content="StudyBuddy">'))
  check('render-html: 静态零脚本', !/<script/i.test(html))
  check('render-html: 内容与锚点/性质标注', html.includes('监督学习使用带标签数据训练模型。') && html.includes('data-anchor=') && html.includes('origin-inference') && html.includes('推断'))
  check('render-html: 上下文截断透明提示', html.includes('素材已按相关段落截取'))
  const md = renderArtifactMd(art)
  check('render-md: frontmatter 隐式标识 + 文首显式标注', /^---\ntitle: "监督学习总结"\nmodule: "summary"/.test(md) && /\nai-generated: true\n/.test(md) && md.includes('> 本内容由 AI 生成，需人工核对'))
  check('render-md: 块内容渲染', md.includes('## 核心概念') && md.includes('监督学习使用带标签数据训练模型。') && md.includes('- 分类'))

  // IPC 层（mock ipcMain）
  const handlers = {}
  const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn } }
  registerArtifactsIpc({ ipcMain, appendAppLog: () => {}, rewrite: async ({ text }) => `${text}（AI 改写）`, dataDir: DATA, logsDir: deps.logsDir, exportsDir: deps.exportsDir })
  check('ipc: 注册全部 artifacts 通道', ['artifacts:create', 'artifacts:get', 'artifacts:list', 'artifacts:saveBlock', 'artifacts:rewriteBlock', 'artifacts:diff', 'artifacts:rollback', 'artifacts:saveAsNew', 'artifacts:renderPreview', 'artifacts:export'].every((c) => typeof handlers[c] === 'function'))
  const ipcCreate = await handlers['artifacts:create']({}, { projectId: pid, module: 'summary', title: 'IPC 产物', doc: { sections: [{ id: 's1', title: '节', blocks: [{ id: 'b_ipc', type: 'paragraph', text: 'IPC 原始文本', origin: 'source' }] }] } })
  check('ipc: artifacts:create', ipcCreate.ok && ipcCreate.version === 1)
  const ipcAid = ipcCreate.artifactId
  const ipcLock = await handlers['artifacts:lockBlock']({}, { projectId: pid, artifactId: ipcAid, blockId: 'b_ipc', locked: true })
  const ipcRwLocked = await handlers['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: ipcAid, blockId: 'b_ipc', instruction: '扩写' })
  check('ipc: 锁定块 rewriteBlock 被拒绝（负控）', ipcLock.ok && ipcRwLocked.ok === false && ipcRwLocked.error === 'block-locked')
  await handlers['artifacts:lockBlock']({}, { projectId: pid, artifactId: ipcAid, blockId: 'b_ipc', locked: false })
  const ipcRw = await handlers['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: ipcAid, blockId: 'b_ipc', instruction: '扩写' })
  check('ipc: 解锁后 rewriteBlock 走注入改写并保存版本', ipcRw.ok && ipcRw.changed === true && ipcRw.version >= 3 && ipcRw.artifact.doc.sections[0].blocks[0].text.includes('AI 改写'))
  const prev = await handlers['artifacts:renderPreview']({}, { projectId: pid, artifactId: ipcAid, format: 'html' })
  check('ipc: renderPreview 返回 HTML', prev.ok && prev.format === 'html' && prev.content.includes('IPC 原始文本') === false || prev.content.includes('AI 改写'))
  const expHtml = await handlers['artifacts:export']({}, { projectId: pid, artifactId: ipcAid, format: 'html' })
  check('ipc: 导出 HTML 落盘且 AI 标识读回校验通过', expHtml.ok && fs.existsSync(expHtml.file) && expHtml.aiLabeled === true && expHtml.metaVerified === true)
  const expMd = await handlers['artifacts:export']({}, { projectId: pid, artifactId: ipcAid, format: 'md' })
  check('ipc: 导出 Markdown 落盘且 frontmatter 校验通过', expMd.ok && fs.existsSync(expMd.file) && expMd.metaVerified === true)
  const expBad = await handlers['artifacts:export']({}, { projectId: pid, artifactId: ipcAid, format: 'exe' })
  check('ipc: 不支持的格式诚实拒绝', expBad.ok === false && expBad.error === 'format-not-supported')
  const ipcRollback = await handlers['artifacts:rollback']({}, { projectId: pid, artifactId: ipcAid, toVersion: 1 })
  check('ipc: rollback 生成新版本', ipcRollback.ok && ipcRollback.version >= 4 && ipcRollback.artifact.versionMeta.reason === 'rollback')

  // 第083轮 中-2：artifacts:export / renderPreview 历史版本必须用实际版本号（最新 v5 时导 v2）
  {
    const cVer = await handlers['artifacts:create']({}, { projectId: pid, module: 'summary', title: '旧标题', doc: { sections: [{ id: 'sec_v', title: '节', blocks: [{ id: 'b_ver001', type: 'paragraph', text: 'V1内容', origin: 'source' }] }] } })
    const verAid = cVer.artifactId
    for (const txt of ['V2内容', 'V3内容', 'V4内容', 'V5内容']) {
      await handlers['artifacts:saveBlock']({}, { projectId: pid, artifactId: verAid, blockId: 'b_ver001', patch: { text: txt } })
    }
    const exp5 = await handlers['artifacts:export']({}, { projectId: pid, artifactId: verAid, format: 'md' })
    const v5Bytes = fs.readFileSync(exp5.file)
    const exp2 = await handlers['artifacts:export']({}, { projectId: pid, artifactId: verAid, version: 2, format: 'md' })
    check('中-2 artifacts:export 历史 v2 文件名带 -v2. 且返回 version=2', exp2.ok && /-v2\.md$/.test(exp2.file) && exp2.version === 2 && exp2.file !== exp5.file, `${exp2.file} v=${exp2.version}`)
    check('中-2 artifacts:export v2 内容为 v2 且不改动 v5 既有文件', exp2.ok && fs.readFileSync(exp2.file, 'utf8').includes('V2内容') && !fs.readFileSync(exp2.file, 'utf8').includes('V5内容') && fs.existsSync(exp5.file) && fs.readFileSync(exp5.file).equals(v5Bytes))
    const prev2 = await handlers['artifacts:renderPreview']({}, { projectId: pid, artifactId: verAid, version: 2, format: 'md' })
    check('中-2 artifacts:renderPreview 历史 v2 返回实际 version=2 且内容为 v2', prev2.ok && prev2.version === 2 && prev2.content.includes('V2内容'), `v=${prev2.version}`)
    const prev5 = await handlers['artifacts:renderPreview']({}, { projectId: pid, artifactId: verAid, format: 'md' })
    check('中-2 artifacts:renderPreview 不传 version 仍取最新 v5', prev5.ok && prev5.version === 5 && prev5.content.includes('V5内容'), `v=${prev5.version}`)
  }

  // P3/P5 回归：rewriteBlock 手写 chat 必须传 skipPersona/enableSearch:false，并识别 aborted/空回复
  {
    const h2 = {}
    const captured = {}
    let chatResp = { ok: true, reply: 'AI 改写文本' }
    registerArtifactsIpc({ ipcMain: { handle: (ch, fn) => { h2[ch] = fn } }, appendAppLog: () => {}, chat: async (payload) => { captured.payload = payload; return chatResp }, dataDir: DATA, logsDir: deps.logsDir, exportsDir: deps.exportsDir })
    const c2 = await h2['artifacts:create']({}, { projectId: pid, module: 'summary', title: '改写回归', doc: { sections: [{ id: 's1', title: '节', blocks: [{ id: 'b_rw080', type: 'paragraph', text: '待改写原文', origin: 'source' }] }] } })
    const rwOk = await h2['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: c2.artifactId, blockId: 'b_rw080', instruction: '润色' })
    check('ipc: rewriteBlock 手写 chat 传 skipPersona:true 与 enableSearch:false', captured.payload && captured.payload.skipPersona === true && captured.payload.enableSearch === false, JSON.stringify({ skipPersona: captured.payload && captured.payload.skipPersona, enableSearch: captured.payload && captured.payload.enableSearch }))
    check('ipc: rewriteBlock chat 通道改写成功', rwOk.ok && rwOk.changed === true && rwOk.artifact.doc.sections[0].blocks[0].text === 'AI 改写文本')
    chatResp = { ok: true, aborted: true, reply: '部分改写' }
    const rwAborted = await h2['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: c2.artifactId, blockId: 'b_rw080', instruction: '润色' })
    check('ipc: rewriteBlock aborted 终态不当作成功', rwAborted.ok === false)
    chatResp = { ok: true, reply: '   ' }
    const rwEmpty = await h2['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: c2.artifactId, blockId: 'b_rw080', instruction: '润色' })
    check('ipc: rewriteBlock 空回复按失败处理', rwEmpty.ok === false)
    chatResp = { ok: false, error: 'upstream-500' }
    const rwFail = await h2['artifacts:rewriteBlock']({}, { projectId: pid, artifactId: c2.artifactId, blockId: 'b_rw080', instruction: '润色' })
    check('ipc: rewriteBlock 上游失败不当作成功', rwFail.ok === false)
  }

  console.log(`\n=== M2a 单测：${pass} PASS / ${fail} FAIL ===`)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
})().catch((e) => {
  console.error('TEST ERROR', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(2)
})
