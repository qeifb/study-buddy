'use strict'
// 第092-094轮 v1.15.1 回归单测：模型配置矩阵、运行时防线、Bug26 storage、Bug27 手动/ AI 导出、Bug34 图标注册
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
let pass = 0
let fail = 0
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name + (detail !== undefined ? '  — ' + JSON.stringify(detail).slice(0, 220) : '')) }
  else { fail++; console.log('FAIL  ' + name + '  — ' + JSON.stringify(detail).slice(0, 400)) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1151-'))
const dataDir = path.join(tmp, 'data')
fs.mkdirSync(path.join(dataDir, 'exports'), { recursive: true })
const coreDeps = { dataDir, projectsRoot: path.join(dataDir, 'projects'), exportsDir: path.join(dataDir, 'exports'), sourcesRoot: path.join(dataDir, 'sources') }

// ---------- 第103轮：单模型配置校验矩阵（纯文本模型可保存；旧高级字段不参与校验） ----------
const req = require(path.join(APP, 'core', 'model-requirements.js'))
const caps = [
  { model: 'multi-ok', canImage: true, canText: true },
  { model: 'text-only', canImage: false, canText: true },
  { model: 'vision-only', canImage: true, canText: false },
  { model: 'unknown-x', canImage: null, canText: null },
]
const val = (s) => req.validateModelConfig(s, { capabilities: caps })
ok('103 空主模型拒绝', val({ model: '' }).ok === false && val({ model: '' }).errors.some((e) => e.field === 'set-model' && e.code === 'model-required'))
ok('103 纯文本主模型可保存', val({ model: 'text-only' }).ok === true)
ok('103 未确认模型可保存', val({ model: 'unknown-x' }).ok === true)
ok('103 主模型+纯文本备用可保存', val({ model: 'multi-ok', model2: 'text-only' }).ok === true)
ok('103 纯视觉不可文字模型拒绝', val({ model: 'vision-only' }).ok === false && val({ model: 'vision-only' }).errors.some((e) => e.code === 'model-text-unsupported'))
ok('103 备用纯视觉不可文字拒绝', val({ model: 'multi-ok', model2: 'vision-only' }).ok === false)
ok('103 旧高级字段不参与校验（忽略 advModels）', val({ model: 'text-only', modelMode: 'advanced', advModels: { ll: { main: 'multi-ok' }, vision: { main: '' } } }).ok === true)

const g1 = req.runtimeGuard({ model: '' }, 'chat', { capabilities: caps })
const g2 = req.runtimeGuard({ model: 'text-only' }, 'vision', { capabilities: caps })
const g3 = req.runtimeGuard({ model: 'vision-only' }, 'chat', { capabilities: caps })
const g4 = req.runtimeGuard({ model: 'multi-ok' }, 'vision', { capabilities: caps })
ok('103 运行时缺主模型拒绝', g1.ok === false && /主模型/.test(g1.message), g1)
ok('103 运行时纯文本模型带图不再要求切高级（由内置识图引擎处理）', g2.ok === true, g2)
ok('103 运行时不可文字模型拒绝', g3.ok === false, g3)
ok('103 运行时合法配置通过', g4.ok === true, g4)

;(async () => {
// ---------- Bug26 mutate 返回最新 storage ----------
const projects = require(path.join(APP, 'core', 'projects.js'))
const pr = projects.createProject({ name: 'v1151项目', type: 'course' }, coreDeps)
const projectId = pr.project.id
const handlers = {}
const { registerArtifactsIpc } = require(path.join(APP, 'ipc', 'artifacts.js'))
registerArtifactsIpc({ ipcMain: { handle: (ch, fn) => { handlers[ch] = fn } }, appendAppLog: () => {}, dataDir, projectsRoot: coreDeps.projectsRoot, exportsDir: coreDeps.exportsDir, sourcesRoot: coreDeps.sourcesRoot })
const created = await handlers['artifacts:create'](null, { projectId, module: 'summary', title: '空白', doc: { sections: [{ title: '主要内容', blocks: [{ type: 'paragraph', text: '', origin: 'source' }] }] }, meta: { aiGenerated: false, aiLabel: '手动创建' } })
ok('Bug27 手动空白产物 meta 非 AI', created && created.ok && created.artifact.meta.aiGenerated === false && created.artifact.meta.aiLabel === '手动创建', created && created.artifact && created.artifact.meta)
ok('Bug27 空白产物初始正文为空（无提示语）', created && created.ok && created.artifact.doc.sections[0].blocks[0].text === '')
const blockId = created.artifact.doc.sections[0].blocks[0].id
const saved = await handlers['artifacts:saveBlock'](null, { projectId, artifactId: created.artifactId, blockId, patch: { text: '复检内容：学习总结第一段。' } })
ok('Bug26 saveBlock 返回最新 storage（v0002）', saved && saved.ok && saved.version === 2 && saved.storage && /v0002\.json$/.test(String(saved.storage.versionFile).replace(/\\/g, '/')) && Number(saved.storage.version) === 2, saved && saved.storage)
ok('Bug26 mutate 返回的 storage 文件真实存在', Boolean(saved && saved.storage && fs.existsSync(saved.storage.versionFile)))
const got2 = await handlers['artifacts:get'](null, { projectId, artifactId: created.artifactId, version: 0 })
ok('Bug26 getArtifact storage 与 saveBlock 一致', got2 && got2.ok && got2.storage && got2.storage.versionFile === saved.storage.versionFile)

// ---------- Bug27 导出标识：手动 vs AI ----------
const exportsCore = require(path.join(APP, 'core', 'exports', 'index.js'))
const exManualMd = await exportsCore.runExport({ projectId, artifactId: created.artifactId, version: 2, format: 'md' }, coreDeps)
const mdText = exManualMd && exManualMd.ok ? fs.readFileSync(exManualMd.file, 'utf8') : ''
ok('Bug27 手动产物导出 MD 无 AI 声明', exManualMd && exManualMd.ok && /^ai-generated: false$/m.test(mdText) && !/^ai-generated: true$/m.test(mdText) && !mdText.includes('本内容由 AI 生成') && !/ai-tool:/.test(mdText), { file: exManualMd && exManualMd.file, metaVerified: exManualMd && exManualMd.metaVerified })
ok('Bug27 手动产物导出正文只含用户输入（无提示语）', mdText.includes('复检内容：学习总结第一段。') && !mdText.includes('在这里编辑内容…'))
const exManualHtml = await exportsCore.runExport({ projectId, artifactId: created.artifactId, version: 2, format: 'html' }, coreDeps)
const htmlText = exManualHtml && exManualHtml.ok ? fs.readFileSync(exManualHtml.file, 'utf8') : ''
ok('Bug27 手动产物导出 HTML 无 AI 徽标', exManualHtml && exManualHtml.ok && /<meta name="ai-generated" content="false">/.test(htmlText) && !htmlText.includes('本内容由 AI 生成') && !/ai-tool/.test(htmlText))

const aiArt = await handlers['artifacts:create'](null, { projectId, module: 'summary', title: 'AI产物', doc: { sections: [{ title: '主要内容', blocks: [{ type: 'paragraph', text: 'AI 生成内容', origin: 'source' }] }] } })
const exAiMd = await exportsCore.runExport({ projectId, artifactId: aiArt.artifactId, version: 1, format: 'md' }, coreDeps)
const aiMd = exAiMd && exAiMd.ok ? fs.readFileSync(exAiMd.file, 'utf8') : ''
ok('Bug27 正控：AI 产物仍保留 AI 标识', aiArt.artifact.meta.aiGenerated !== false && exAiMd && exAiMd.ok && /^ai-generated: true$/m.test(aiMd) && aiMd.includes('本内容由 AI 生成，需人工核对') && aiMd.includes('ai-tool: "StudyBuddy"'))

// ---------- Bug34 图标注册表审计 ----------
const icons = require(path.join(APP, 'renderer', 'icons.js'))
const iconKeys = Object.keys(icons.P || {})
ok('Bug34 chevron-down 已注册', iconKeys.includes('chevron-down') && iconKeys.includes('chevron-right') && iconKeys.includes('chevron-up'), { count: iconKeys.length })
ok('Bug34 未知图标返回可见占位而非空白', String(icons.svgInner('definitely-missing-icon')).length > 10 && String(icons.svgHtml('definitely-missing-icon', 16)).includes('<svg'))
const appJs = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
const indexHtml = fs.readFileSync(path.join(APP, 'renderer', 'index.html'), 'utf8')
const staticNames = new Set()
for (const m of appJs.matchAll(/iconBtn\(\s*'([a-z0-9-]+)'/g)) staticNames.add(m[1])
for (const m of appJs.matchAll(/iconSpan\(\s*'([a-z0-9-]+)'/g)) staticNames.add(m[1])
for (const m of appJs.matchAll(/data-ico="([a-z0-9-]+)"/g)) staticNames.add(m[1])
for (const m of indexHtml.matchAll(/data-ico="([a-z0-9-]+)"/g)) staticNames.add(m[1])
const missingIcons = [...staticNames].filter((n) => !iconKeys.includes(n))
ok('Bug34 静态图标名全部在注册表', missingIcons.length === 0, { checked: staticNames.size, missingIcons })

// 清理
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
console.log(`\n=== v1.15.1 单测：${pass} PASS / ${fail} FAIL ===`)
process.exit(fail ? 1 : 0)
})().catch((e) => { console.error('FATAL', e); process.exit(1) })
