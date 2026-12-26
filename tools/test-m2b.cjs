'use strict'

// M2b 离线单测：模板中心 / AI 标识中间件 / 导出中心（HTML/MD/DOCX/XLSX/PPTX/SVG/CSV/Anki/BibTeX/RIS/PDF/PNG）
// 运行：node tools/test-m2b.cjs（临时目录，不触碰 C:\Study\data）

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const projects = require('../app/core/projects')
const store = require('../app/core/artifacts/store')
const templates = require('../app/core/templates/store')
const builtin = require('../app/core/templates/builtin')
const aiLabel = require('../app/core/ai-label')
const exportsCore = require('../app/core/exports')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m2b-test-'))
const DATA = path.join(ROOT, 'data')
fs.mkdirSync(DATA, { recursive: true })
const deps = { dataDir: DATA }

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`) }
}

function loadJSZip() {
  const vendorDir = path.join(__dirname, '..', 'app', 'vendor', 'pptx')
  const src = fs.readFileSync(path.join(vendorDir, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, vendorDir)
  return mod.exports.default || mod.exports
}

;(async () => {
  // ---------- 模板中心 ----------
  check('templates: 教学模型 8 个', builtin.COURSEWARE_TEMPLATES.length === 8)
  check('templates: 论文体裁 8 个', builtin.PAPER_TEMPLATES.length === 8)
  check('templates: 演示叙事 8 个', builtin.SLIDES_TEMPLATES.length === 8)
  check('templates: 总结模板 10 个', builtin.SUMMARY_TEMPLATES.length === 10)
  check('templates: 研究设计 5 个', builtin.RESEARCH_TEMPLATES.length === 5)
  check('templates: 默认模板 3 个', builtin.DEFAULT_TEMPLATES.length === 3)
  check('templates: 全部内置模板 id 唯一', new Set(builtin.BUILTIN_TEMPLATES.map((t) => t.id)).size === builtin.BUILTIN_TEMPLATES.length)
  check('templates: 每个模板都有 blueprint 与 promptFragment', builtin.BUILTIN_TEMPLATES.every((t) => Array.isArray(t.blueprint) && t.blueprint.length > 0 && t.promptFragment))
  const l1 = templates.listTemplates({}, deps)
  check('templates: 列表包含全部内置', l1.ok && l1.templates.length === builtin.BUILTIN_TEMPLATES.length && l1.builtinCount === builtin.BUILTIN_TEMPLATES.length)
  const l2 = templates.listTemplates({ module: 'summary' }, deps)
  check('templates: 按模块筛选 summary', l2.ok && l2.templates.length === 10 && l2.templates.every((t) => t.module === 'summary'))
  check('templates: 按角色筛选 teacher 保留 both', templates.listTemplates({ module: 'courseware', role: 'teacher' }, deps).templates.length === 8)
  check('templates: getTemplate 读取内置', templates.getTemplate('courseware-boppps', deps).ok && templates.getTemplate('courseware-boppps', deps).template.name === 'BOPPPS 教学模式')
  check('templates: resolveTemplate 未知 id 降级默认', templates.resolveTemplate('no-such-tpl', 'summary', deps).id === 'summary-onepage')
  const saved = templates.saveTemplate({ id: 'courseware-boppps', module: 'courseware', name: '我的 BOPPPS 变体', description: '自定义', blueprint: [{ key: 'a', title: '环节 A', promptHint: '提示', required: true }], promptFragment: '按自定义顺序' }, deps)
  check('templates: 保存自定义模板（内置 id 冲突自动改名）', saved.ok && saved.template.id !== 'courseware-boppps' && saved.template.builtin === false)
  const saved2 = templates.saveTemplate({ ...saved.template, description: 'v2 更新' }, deps)
  check('templates: 同 id 更新版本号 +1', saved2.ok && saved2.template.version === 2)
  check('templates: 删除内置模板被拒绝', templates.removeTemplate('courseware-boppps', deps).ok === false)
  const exp = templates.exportTemplates([saved.template.id], deps)
  check('templates: 导出模板包', exp.ok && exp.package.kind === 'studybuddy-templates' && exp.package.templates.length === 1)
  const imp = templates.importTemplates(JSON.parse(JSON.stringify(exp.package)), deps)
  check('templates: 导入模板包生成新模板', imp.ok && imp.imported.length === 1 && imp.imported[0] !== saved.template.id)
  check('templates: 导入非法包被拒绝', templates.importTemplates({ kind: 'x', schemaVersion: 9 }, deps).ok === false)
  const b1 = templates.saveBrand({ name: '校本品牌', primary: '#123456', secondary: '#abcdef', footer: '某中学' }, deps)
  check('templates: 保存品牌包', b1.ok && b1.brand.id)
  check('templates: 品牌包列表/导出/导入', templates.listBrands(deps).brands.length === 1 && templates.exportBrands(null, deps).package.brands.length === 1 && templates.importBrands(templates.exportBrands(null, deps).package, deps).ok)
  check('templates: 删除品牌包', templates.removeBrand(b1.brand.id, deps).ok)
  // 损坏用户模板文件自动备份
  fs.mkdirSync(path.join(DATA, 'templates'), { recursive: true })
  fs.writeFileSync(templates.userFile(deps), '{bad json', 'utf8')
  const l3 = templates.listTemplates({}, deps)
  const bak = fs.readdirSync(path.join(DATA, 'templates')).filter((n) => /^user-templates\.json\.corrupt-\d+\.bak$/.test(n))
  check('templates: 损坏用户模板自动备份并降级内置', l3.ok && l3.userCount === 0 && bak.length === 1)
  templates.saveTemplate({ module: 'summary', name: '待重置模板' }, deps)
  const rst = templates.resetBuiltin(deps)
  check('templates: resetBuiltin 清空用户模板并保留备份', rst.ok && templates.listTemplates({}, deps).userCount === 0 && fs.readdirSync(path.join(DATA, 'templates')).some((n) => n.startsWith('user-templates.json.bak-')))

  // ---------- AI 标识中间件 ----------
  const meta = aiLabel.labelMeta({ title: '测试标题', module: 'summary', artifactId: 'art_x' })
  check('ai-label: labelMeta 字段', meta.aiGenerated === true && meta.tool === 'StudyBuddy' && meta.label === '本内容由 AI 生成，需人工核对' && meta.version)
  check('ai-label: htmlMetaTags', aiLabel.htmlMetaTags(meta).includes('<meta name="ai-generated" content="true">'))
  check('ai-label: mdFrontmatter', /^ai-generated: true$/m.test(aiLabel.mdFrontmatter(meta)) && /^ai-tool: "StudyBuddy"$/m.test(aiLabel.mdFrontmatter(meta)))

  // 构造一个最小 PDF（传统 xref + trailer）
  const pdfBase = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000062 00000 n \ntrailer\n<</Size 3\n/Root 1 0 R>>\nstartxref\n130\n%%EOF\n', 'latin1')
  const pdfLabeled = aiLabel.appendPdfMetadata(pdfBase, meta)
  const chk = aiLabel.readPdfAiLabel(pdfLabeled)
  check('ai-label: PDF 增量更新写入 Info/XMP/Metadata', chk.hasInfoAi && chk.hasInfoTool && chk.hasKeywords && chk.hasXmp && chk.hasMetadataRef)
  check('ai-label: PDF 保留原 startxref 为 /Prev', pdfLabeled.toString('latin1').includes('/Prev 130'))
  check('ai-label: PDF 非 PDF 输入拒绝', (() => { try { aiLabel.appendPdfMetadata(Buffer.from('not a pdf'), meta); return false } catch { return true } })())

  // ---------- 导出中心 ----------
  const proj = projects.createProject({ name: 'M2b 导出项目', type: 'course' }, deps)
  const pid = proj.project.id
  const summaryArt = store.createArtifact(pid, {
    module: 'summary',
    title: '监督学习总结',
    roleView: 'student',
    templateId: 'summary-onepage',
    doc: {
      sections: [{
        id: 'sec1', title: '核心概念',
        blocks: [
          { id: 'b_1', type: 'paragraph', text: '监督学习使用带标签数据训练模型。', origin: 'source' },
          { id: 'b_2', type: 'table', text: '', origin: 'source', attrs: { rows: [['模型', '类型'], ['线性回归', '回归'], ['逻辑回归', '分类']] } },
          { id: 'b_3', type: 'flashcard', text: '什么是监督学习？', origin: 'source', attrs: { back: '使用带标签数据训练模型' } },
        ],
      }],
      quiz: [{ id: 'q1', type: 'single', question: '监督学习需要什么数据？', options: ['带标签数据', '无标签数据'], answer: 0, explanation: '监督学习依赖标签。' }],
    },
  }, deps)
  const aid = summaryArt.artifactId
  const outlineArt = store.createArtifact(pid, {
    module: 'outline', title: '监督学习导图',
    doc: { nodes: [{ text: '监督学习', children: [{ text: '分类' }, { text: '回归' }] }, { text: '无监督学习', children: [{ text: '聚类' }] }], layout: 'tree' },
  }, deps)
  const oid = outlineArt.artifactId
  const researchArt = store.createArtifact(pid, {
    module: 'research', title: '文献调研报告',
    doc: { sections: [{ id: 's1', title: '背景', blocks: [{ id: 'b_r1', type: 'paragraph', text: '研究背景说明。', origin: 'source' }] }], references: [
      { type: 'article', key: 'smith2024', authors: ['Smith, J.', 'Doe, A.'], title: 'A Study of Learning', year: 2024, journal: 'Journal of Learning', doi: '10.1000/xyz123', url: 'https://example.org/paper' },
    ] },
  }, deps)
  const rid = researchArt.artifactId

  // PNG/PDF 渲染桩（主进程 Electron 在真机 E2E 验证）
  const pngStub = (() => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const iend = exportsCore.embedPngText(Buffer.concat([sig, Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]), 'x', 'y')
    return iend
  })()
  const edeps = {
    dataDir: DATA,
    renderPdf: async () => pdfBase,
    renderPng: async () => pngStub,
  }
  const formats = ['html', 'md', 'docx', 'xlsx', 'pptx', 'pdf', 'csv', 'anki-csv', 'anki-apkg', 'bibtex', 'ris']
  const expResults = {}
  for (const fmt of formats) {
    const r = await exportsCore.runExport({ projectId: pid, artifactId: aid, format: fmt }, edeps)
    expResults[fmt] = r
    check(`exports: summary 导出 ${fmt} 成功且 AI 标识校验通过`, r.ok && r.file && fs.existsSync(r.file) && r.aiLabeled === true && r.metaVerified === true, r.ok ? `${r.bytes}B verified=${r.metaVerified}` : `${r.error} ${r.message || ''}`)
  }
  // P1 回归：csv 与 anki-csv 同扩展名不得互相覆盖；30 个格式两两路径唯一
  {
    const csvR = expResults.csv
    const ankiR = expResults['anki-csv']
    check('exports: csv 与 anki-csv 同版本导出路径不同（不互相覆盖）', csvR.ok && ankiR.ok && csvR.file !== ankiR.file, `${csvR.file || ''} vs ${ankiR.file || ''}`)
    check('exports: 普通 csv 内容头为结构化块表头（序号,类型,内容性质,内容）且不含 Anki 标记', csvR.ok && fs.readFileSync(csvR.file, 'utf8').includes('序号,类型,内容性质,内容') && !fs.readFileSync(csvR.file, 'utf8').includes('#notetype:Basic'))
    check('exports: anki-csv 内容头为 #notetype:Basic 且独立后缀 -anki-csv.csv', ankiR.ok && fs.readFileSync(ankiR.file, 'utf8').includes('#notetype:Basic') && /-anki-csv\.csv$/.test(ankiR.file))
    const dummy = { title: '路径唯一性检查', artifactId: 'art_unique0001' }
    const names = exportsCore.FORMATS.map((fmt) => exportsCore.exportFileName(dummy, 1, fmt))
    check('exports: 30 个格式导出文件名两两唯一（无同路径冲突）', exportsCore.FORMATS.length === 30 && new Set(names).size === 30, `unique=${new Set(names).size}/${names.length}`)
    const csvName = exportsCore.exportFileName(dummy, 1, 'csv')
    const ankiName = exportsCore.exportFileName(dummy, 1, 'anki-csv')
    check('exports: csv 保留 <标题>-<id>-v<版本>.csv，anki-csv 为 ...-anki-csv.csv', csvName.endsWith('-v1.csv') && ankiName.endsWith('-v1-anki-csv.csv'), `${csvName} | ${ankiName}`)
  }
  const pngRes = await exportsCore.runExport({ projectId: pid, artifactId: oid, format: 'png' }, edeps)
  check('exports: outline 导出 PNG 且 tEXt 写入 AI 标识', pngRes.ok && pngRes.metaVerified === true && exportsCore.readPngText(fs.readFileSync(pngRes.file)).hasAi)
  const svgRes = await exportsCore.runExport({ projectId: pid, artifactId: oid, format: 'svg' }, edeps)
  check('exports: outline 导出 SVG 含节点与 AI 标识', svgRes.ok && svgRes.metaVerified === true && fs.readFileSync(svgRes.file, 'utf8').includes('监督学习'))
  const bibRes = await exportsCore.runExport({ projectId: pid, artifactId: rid, format: 'bibtex' }, edeps)
  const risRes = await exportsCore.runExport({ projectId: pid, artifactId: rid, format: 'ris' }, edeps)
  check('exports: 研究导出 BibTeX 含条目', bibRes.ok && fs.readFileSync(bibRes.file, 'utf8').includes('@article{smith2024'))
  check('exports: 研究导出 RIS 含条目', risRes.ok && fs.readFileSync(risRes.file, 'utf8').includes('TY  - JOUR') && fs.readFileSync(risRes.file, 'utf8').includes('DO  - 10.1000/xyz123'))
  const badFmt = await exportsCore.runExport({ projectId: pid, artifactId: aid, format: 'exe' }, edeps)
  check('exports: 不支持格式诚实拒绝', badFmt.ok === false && badFmt.error === 'format-not-supported')
  const badArt = await exportsCore.runExport({ projectId: pid, artifactId: 'art_missing123', format: 'html' }, edeps)
  check('exports: 不存在产物拒绝', badArt.ok === false)
  const pngNonOutline = await exportsCore.runExport({ projectId: pid, artifactId: aid, format: 'png' }, edeps)
  check('exports: 非导图 PNG 无长图渲染器时诚实拒绝（M3 起支持长图）', pngNonOutline.ok === false && pngNonOutline.error === 'renderer-unavailable')
  const pngLong = await exportsCore.runExport({ projectId: pid, artifactId: aid, format: 'png' }, { ...edeps, renderLongPng: async () => pngStub })
  check('exports: 非导图 PNG 提供长图渲染器时导出成功且 AI 标识校验通过', pngLong.ok === true && pngLong.metaVerified === true && pngLong.record && pngLong.record.longImage === true)
  const listExp = exportsCore.listExports(edeps)
  check('exports: 导出记录落盘', listExp.ok && listExp.records.length >= formats.length + 3 && listExp.records.every((r) => r.aiLabeled === true))

  // M2 回归：导出历史版本时文件名/记录必须用实际导出到的版本，不能覆盖最新版导出文件
  {
    const crypto = require('node:crypto')
    const ha = store.createArtifact(pid, { module: 'summary', title: '历史版本导出测试', doc: { sections: [{ id: 'sec_v', title: '版本', blocks: [{ id: 'b_v001', type: 'paragraph', text: '第一版内容 V1', origin: 'inference' }] }] } }, deps)
    const haId = ha.artifactId
    const v1Art = store.getArtifact(pid, haId, 0, deps).artifact
    v1Art.doc.sections[0].blocks[0].text = '第二版内容 V2'
    const sv2 = store.saveVersion(pid, v1Art, { reason: 'edit', editor: 'user', note: 'v2' }, deps)
    const rV2 = await exportsCore.runExport({ projectId: pid, artifactId: haId, format: 'md' }, edeps)
    const v2Bytes = fs.readFileSync(rV2.file)
    const v2Hash = crypto.createHash('sha256').update(v2Bytes).digest('hex')
    const v2Mtime = fs.statSync(rV2.file).mtimeMs
    const rV1 = await exportsCore.runExport({ projectId: pid, artifactId: haId, version: 1, format: 'md' }, edeps)
    check('exports: 历史版本导出文件名带 -v1 且与 v2 不同', rV1.ok && sv2.ok && /-v1\.md$/.test(rV1.file) && rV1.file !== rV2.file, `${rV1.file || ''} | ${rV2.file || ''}`)
    check('exports: 历史版本导出内容为 v1 且记录 version=1', rV1.ok && fs.readFileSync(rV1.file, 'utf8').includes('第一版内容 V1') && rV1.record.version === 1 && rV1.version === 1, `record.version=${rV1.record && rV1.record.version}`)
    const v2After = fs.readFileSync(rV2.file)
    check('exports: 导出 v1 不覆盖 v2 既有文件（字节/哈希/mtime 不变）', fs.existsSync(rV2.file) && v2After.equals(v2Bytes) && crypto.createHash('sha256').update(v2After).digest('hex') === v2Hash && fs.statSync(rV2.file).mtimeMs === v2Mtime && v2After.toString('utf8').includes('第二版内容 V2'))
    const rLatest = await exportsCore.runExport({ projectId: pid, artifactId: haId, format: 'md' }, edeps)
    check('exports: 不传 version 时仍导出最新版 v2', rLatest.ok && /-v2\.md$/.test(rLatest.file) && rLatest.record.version === 2 && fs.readFileSync(rLatest.file, 'utf8').includes('第二版内容 V2'))
  }

  // 逐格式读回隐式元数据（Node 侧）
  const JSZip = loadJSZip()
  {
    const zip = await JSZip.loadAsync(fs.readFileSync(expResults.docx.file))
    const custom = await zip.file('docProps/custom.xml').async('string')
    const core = await zip.file('docProps/core.xml').async('string')
    const footer = await zip.file('word/footer1.xml').async('string')
    check('读回 DOCX：custom.xml + core.xml + 页脚 AI 标注', /AI-Generated/.test(custom) && /StudyBuddy/.test(custom) && /AI-Generated/.test(core) && /AI/.test(footer))
  }
  {
    const zip = await JSZip.loadAsync(fs.readFileSync(expResults.xlsx.file))
    const custom = await zip.file('docProps/custom.xml').async('string')
    const sheetAi = await zip.file('xl/worksheets/sheet_ai.xml').async('string')
    check('读回 XLSX：custom.xml + AI说明 工作表', /AI-Generated/.test(custom) && sheetAi.includes('本内容由 AI 生成，需人工核对'))
  }
  {
    const zip = await JSZip.loadAsync(fs.readFileSync(expResults.pptx.file))
    const custom = await zip.file('docProps/custom.xml').async('string')
    const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    let labeled = slides.length > 0
    for (const n of slides) {
      const xml = await zip.file(n).async('string')
      if (!xml.includes('AI Label Footer')) labeled = false
    }
    check('读回 PPTX：custom.xml + 每页页脚 AI 标注', /AI-Generated/.test(custom) && labeled, `slides=${slides.length}`)
  }
  {
    const buf = fs.readFileSync(expResults.pdf.file)
    const c = aiLabel.readPdfAiLabel(buf)
    check('读回 PDF：Info + XMP 隐式标识', c.hasInfoAi && c.hasXmp)
  }

  console.log(`\n=== M2b 单测：${pass} PASS / ${fail} FAIL ===`)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
})().catch((e) => {
  console.error('TEST ERROR', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(2)
})
