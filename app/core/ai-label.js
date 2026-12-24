'use strict'

// AI 生成标识统一中间件（M2b / 计划 1.11）：
// - 显式标识：HTML/PPTX/DOCX/PDF/Markdown 等导出文件显著标注「本内容由 AI 生成，需人工核对」
// - 隐式标识：DOCX/PPTX/XLSX custom.xml + core.xml；PDF Info/XMP；HTML meta；Markdown frontmatter
// - 不提供任何去除/隐藏标识的入口

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const AI_LABEL = '本内容由 AI 生成，需人工核对'
const TOOL = 'StudyBuddy'
const VENDOR_DIR = path.join(__dirname, '..', 'vendor', 'pptx')
let _JSZip = null
function getJSZip() {
  if (_JSZip) return _JSZip
  const src = fs.readFileSync(path.join(VENDOR_DIR, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, VENDOR_DIR)
  const z = mod.exports && mod.exports.default ? mod.exports.default : mod.exports
  if (typeof z !== 'function') throw new Error('vendor-broken: jszip 未导出构造函数')
  _JSZip = z
  return _JSZip
}

function appVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

function labelMeta(extra) {
  const e = extra && typeof extra === 'object' ? extra : {}
  return {
    aiGenerated: true,
    label: AI_LABEL,
    tool: TOOL,
    version: appVersion(),
    generatedAt: new Date().toISOString(),
    title: String(e.title || ''),
    module: String(e.module || ''),
    artifactId: String(e.artifactId || ''),
  }
}

// Bug27：手动创建的产物（meta.aiGenerated === false）不是 AI 生成，导出不得写 AI 声明
function isManualArtifact(artifact) {
  return Boolean(artifact && artifact.meta && artifact.meta.aiGenerated === false)
}

function artifactLabelMeta(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const base = labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  if (!isManualArtifact(a)) return base
  return { ...base, aiGenerated: false, label: '手动创建', tool: TOOL }
}

function escXml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function htmlMetaTags(meta) {
  const m = meta || labelMeta()
  return [
    `<meta name="ai-generated" content="true">`,
    `<meta name="ai-tool" content="${escXml(m.tool)}">`,
    `<meta name="ai-version" content="${escXml(m.version)}">`,
    `<meta name="ai-generated-at" content="${escXml(m.generatedAt)}">`,
    `<meta name="ai-label" content="${escXml(m.label)}">`,
  ].join('\n')
}

function htmlFooter(meta) {
  const m = meta || labelMeta()
  return `<footer class="ai-footer-block"><div class="ai-footer">${escXml(m.label)}</div><div>${escXml(m.tool)} v${escXml(m.version)} · ${escXml(m.generatedAt)}</div></footer>`
}

function mdFrontmatter(meta) {
  const m = meta || labelMeta()
  const lines = [
    '---',
    `title: ${JSON.stringify(m.title || '未命名产物')}`,
    m.module ? `module: ${JSON.stringify(m.module)}` : '',
    m.artifactId ? `artifact-id: ${JSON.stringify(m.artifactId)}` : '',
    'ai-generated: true',
    `ai-tool: ${JSON.stringify(m.tool)}`,
    `ai-version: ${JSON.stringify(m.version)}`,
    `ai-generated-at: ${JSON.stringify(m.generatedAt)}`,
    `ai-label: ${JSON.stringify(m.label)}`,
    '---',
  ]
  return lines.filter((x) => x !== '').join('\n')
}

function mdFooter(meta) {
  const m = meta || labelMeta()
  return `\n\n---\n\n*${m.label}*（${m.tool} v${m.version} · ${m.generatedAt}）\n`
}

// ---------- OOXML 隐式元数据（DOCX / PPTX / XLSX 通用） ----------

function customPropsXml(meta) {
  const m = meta || labelMeta()
  const props = [
    ['AI-Generated', 'true'],
    ['AI-Tool', m.tool],
    ['AI-Version', m.version],
    ['AI-Generated-At', m.generatedAt],
    ['AI-Label', m.label],
  ]
  let pid = 2
  const body = props.map(([name, value]) => `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="${pid++}" name="${escXml(name)}"><vt:lpwstr>${escXml(value)}</vt:lpwstr></property>`).join('')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">${body}</Properties>`
}

function corePropsXml(meta) {
  const m = meta || labelMeta()
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escXml(m.title || 'AI 生成产物')}</dc:title><dc:creator>${escXml(m.tool)}</dc:creator><cp:lastModifiedBy>${escXml(m.tool)}</cp:lastModifiedBy><cp:keywords>AI-Generated;${escXml(m.tool)};ai-generated=true</cp:keywords><dc:description>${escXml(m.label)}</dc:description></cp:coreProperties>`
}

function patchContentTypes(xml, additions) {
  let out = String(xml || '')
  for (const add of additions || []) {
    if (out.includes(`PartName="${add.part}"`)) continue
    out = out.replace('</Types>', `<Override PartName="${add.part}" ContentType="${add.type}"/></Types>`)
  }
  return out
}

function patchRootRels(xml, additions) {
  let out = String(xml || '')
  for (const add of additions || []) {
    if (out.includes(`Target="${add.target}"`)) continue
    out = out.replace('</Relationships>', `<Relationship Id="${add.id}" Type="${add.type}" Target="${add.target}"/></Relationships>`)
  }
  return out
}

async function injectOfficeProps(buf, meta) {
  const m = meta || labelMeta()
  const JSZip = getJSZip()
  const zip = await JSZip.loadAsync(buf)
  zip.file('docProps/custom.xml', customPropsXml(m))
  zip.file('docProps/core.xml', corePropsXml(m))
  const ct = zip.file('[Content_Types].xml')
  if (ct) {
    const xml = await ct.async('string')
    zip.file('[Content_Types].xml', patchContentTypes(xml, [
      { part: '/docProps/custom.xml', type: 'application/vnd.openxmlformats-officedocument.custom-properties+xml' },
      { part: '/docProps/core.xml', type: 'application/vnd.openxmlformats-package.core-properties+xml' },
    ]))
  }
  const rels = zip.file('_rels/.rels')
  if (rels) {
    const xml = await rels.async('string')
    zip.file('_rels/.rels', patchRootRels(xml, [
      { id: 'rIdAiCore', type: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', target: 'docProps/core.xml' },
      { id: 'rIdAiCustom', type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties', target: 'docProps/custom.xml' },
    ]))
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

// DOCX：页脚显式 AI 标注由 office-render 生成；此处补隐式元数据并兜底页脚声明
async function labelDocx(buf, meta) {
  const m = meta || labelMeta()
  const JSZip = getJSZip()
  const zip = await JSZip.loadAsync(buf)
  const footer = zip.file('word/footer1.xml')
  if (footer) {
    const xml = await footer.async('string')
    if (!/AI/.test(xml)) {
      const add = `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/><w:color w:val="595959"/></w:rPr><w:t xml:space="preserve">${escXml(m.label)}</w:t></w:r></w:p>`
      zip.file('word/footer1.xml', xml.replace('</w:ftr>', add + '</w:ftr>'))
    }
  }
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return injectOfficeProps(out, m)
}

// XLSX：隐式元数据 + 追加「AI说明」工作表作为显式标注
async function labelXlsx(buf, meta) {
  const m = meta || labelMeta()
  const JSZip = getJSZip()
  const zip = await JSZip.loadAsync(buf)
  const wb = zip.file('xl/workbook.xml')
  const wbRels = zip.file('xl/_rels/workbook.xml.rels')
  if (wb && wbRels) {
    let wbXml = await wb.async('string')
    let relsXml = await wbRels.async('string')
    if (!/name="AI说明"/.test(wbXml)) {
      wbXml = wbXml.replace('</sheets>', '<sheet name="AI说明" sheetId="2" r:id="rIdAi"/></sheets>')
      relsXml = relsXml.replace('</Relationships>', '<Relationship Id="rIdAi" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet_ai.xml"/></Relationships>')
      const sheet2 = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        + `<row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve">${escXml(m.label)}</t></is></c></row>`
        + `<row r="2"><c r="A2" t="inlineStr"><is><t xml:space="preserve">${escXml(`${m.tool} v${m.version} · ${m.generatedAt} · AI-Generated=true`)}</t></is></c></row>`
        + '</sheetData></worksheet>'
      zip.file('xl/worksheets/sheet_ai.xml', sheet2)
      zip.file('xl/workbook.xml', wbXml)
      zip.file('xl/_rels/workbook.xml.rels', relsXml)
      const ct = zip.file('[Content_Types].xml')
      if (ct) {
        const xml = await ct.async('string')
        zip.file('[Content_Types].xml', patchContentTypes(xml, [{ part: '/xl/worksheets/sheet_ai.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml' }]))
      }
    }
  }
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return injectOfficeProps(out, m)
}

// PPTX：隐式元数据 + 每页页脚显式 AI 标注（注入文本框，不遮挡正文）
async function labelPptx(buf, meta, opts) {
  const base = labelMeta(meta && typeof meta === 'object' ? meta : {})
  const m = Object.assign({}, base, meta && typeof meta === 'object' ? meta : {})
  if (!m.label) m.label = base.label
  const o = opts && typeof opts === 'object' ? opts : {}
  const JSZip = getJSZip()
  const zip = await JSZip.loadAsync(buf)
  const names = Object.keys(zip.files || {})
  const slideNames = names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n)).sort((a, b) => {
    const na = parseInt((a.match(/slide(\d+)/) || [])[1] || '0', 10)
    const nb = parseInt((b.match(/slide(\d+)/) || [])[1] || '0', 10)
    return na - nb
  })
  // 第103轮（§8）：兼容调用方传英寸（如 13.333 / 7.5）或 EMU；统一换成 EMU，避免 AI Label Footer 落到左上角乱排
  const normDim = (v, d) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n <= 0) return d
    return n < 100 ? Math.round(n * 914400) : Math.round(n)
  }
  const W = normDim(o.slideWidth, 9144000)
  const H = normDim(o.slideHeight, 5143500)
  const x = 822960 // 0.9in，与正文版心左对齐
  const y = Math.max(0, H - 330000)
  const cx = Math.max(1000000, W - x - 2260000) // 右侧为页码（x≈11.03in）留出 ≥0.1in 间距，不与页码/正文重叠
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="9901" name="AI Label Footer"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="260000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/><a:p><a:pPr algn="l"/><a:r><a:rPr lang="zh-CN" sz="900"><a:solidFill><a:srgbClr val="8A8F98"/></a:solidFill></a:rPr><a:t>${escXml(m.label)}</a:t></a:r></a:p></p:txBody></p:sp>`
  for (const name of slideNames) {
    let xml = await zip.file(name).async('string')
    if (xml.includes('AI Label Footer')) continue
    if (xml.includes('</p:spTree>')) {
      xml = xml.replace('</p:spTree>', shape + '</p:spTree>')
      zip.file(name, xml)
    }
  }
  // core.xml 关键词补 AI 标识（若已存在）
  const core = zip.file('docProps/core.xml')
  if (core) {
    let xml = await core.async('string')
    if (!/AI-Generated/.test(xml)) {
      if (/<cp:keywords>/.test(xml)) xml = xml.replace(/<cp:keywords>([\s\S]*?)<\/cp:keywords>/, (_, v) => `<cp:keywords>${escXml(v)};AI-Generated;${escXml(m.tool)}</cp:keywords>`)
      else xml = xml.replace('</cp:coreProperties>', `<cp:keywords>AI-Generated;${escXml(m.tool)}</cp:keywords></cp:coreProperties>`)
      zip.file('docProps/core.xml', xml)
    }
  }
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return injectOfficeProps(out, m)
}

// ---------- PDF 隐式元数据（增量更新：新 Info + XMP + 更新 Catalog） ----------
// Electron printToPDF（Skia）输出传统 xref + trailer，可安全追加增量更新段。

function pdfLiteral(str) {
  // UTF-16BE（带 BOM）十六进制字符串，兼容中文
  const s = String(str === undefined || str === null ? '' : str)
  let hex = 'FEFF'
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp <= 0xffff) hex += cp.toString(16).padStart(4, '0')
    else {
      const v = cp - 0x10000
      hex += (0xd800 + (v >> 10)).toString(16).padStart(4, '0')
      hex += (0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0')
    }
  }
  return `<${hex.toUpperCase()}>`
}

function pdfDate(d) {
  const dt = d instanceof Date ? d : new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `D:${dt.getUTCFullYear()}${p(dt.getUTCMonth() + 1)}${p(dt.getUTCDate())}${p(dt.getUTCHours())}${p(dt.getUTCMinutes())}${p(dt.getUTCSeconds())}Z`
}

function xmpPacket(meta) {
  const m = meta || labelMeta()
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escXml(m.title || 'AI 生成产物')}</rdf:li></rdf:Alt></dc:title>
   <dc:creator><rdf:Seq><rdf:li>${escXml(m.tool)}</rdf:li></rdf:Seq></dc:creator>
   <dc:description><rdf:Alt><rdf:li xml:lang="x-default">${escXml(m.label)}</rdf:li></rdf:Alt></dc:description>
   <dc:subject><rdf:Bag><rdf:li>AI-Generated</rdf:li><rdf:li>${escXml(m.tool)}</rdf:li></rdf:Bag></dc:subject>
   <xmp:CreatorTool>${escXml(m.tool)} ${escXml(m.version)}</xmp:CreatorTool>
   <xmp:CreateDate>${escXml(m.generatedAt)}</xmp:CreateDate>
   <xmp:ModifyDate>${escXml(m.generatedAt)}</xmp:ModifyDate>
   <pdf:Producer>${escXml(m.tool)} ${escXml(m.version)} (Electron)</pdf:Producer>
   <pdf:Keywords>AI-Generated;${escXml(m.tool)};ai-generated=true;${escXml(m.label)}</pdf:Keywords>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`
}

function appendPdfMetadata(buf, meta) {
  const m = meta || labelMeta()
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  const latin = src.toString('latin1')
  if (!latin.startsWith('%PDF-')) throw new Error('not-a-pdf')
  const trailerIdx = latin.lastIndexOf('trailer')
  if (trailerIdx < 0) throw new Error('pdf-trailer-not-found')
  const trailer = latin.slice(trailerIdx)
  const sizeM = trailer.match(/\/Size\s+(\d+)/)
  const rootM = trailer.match(/\/Root\s+(\d+)\s+(\d+)\s+R/)
  const prevM = latin.match(/startxref\s+(\d+)\s+%%EOF\s*$/)
  if (!sizeM || !rootM || !prevM) throw new Error('pdf-trailer-unsupported')
  const size = parseInt(sizeM[1], 10)
  const rootObj = parseInt(rootM[1], 10)
  const prevXref = parseInt(prevM[1], 10)

  // 读取旧 Catalog 对象内容（通常未压缩），复制并追加 /Metadata
  let catalogBody = null
  const catRe = new RegExp(`(?:^|\\n)${rootObj}\\s+0\\s+obj\\s*([\\s\\S]*?)\\s*endobj`)
  const catM = latin.match(catRe)
  if (catM) {
    const body = catM[1].trim()
    if (/^<<[\s\S]*>>$/.test(body)) catalogBody = body
  }
  const idInfo = size
  const idXmp = size + 1
  const idCatalog = catalogBody ? size + 2 : 0
  const genAt = new Date(m.generatedAt || Date.now())
  const infoDict = `<< /Title ${pdfLiteral(m.title || 'AI 生成产物')} /Author ${pdfLiteral(m.tool)} /Subject ${pdfLiteral(m.label)} /Keywords ${pdfLiteral(`AI-Generated;${m.tool};ai-generated=true;${m.label}`)} /Creator ${pdfLiteral(`${m.tool} ${m.version}`)} /Producer ${pdfLiteral(`${m.tool} ${m.version} (Electron)`)} /CreationDate (${pdfDate(genAt)}) /ModDate (${pdfDate(genAt)}) /AI-Generated (true) /AI-Tool (${m.tool}) /AI-Version (${m.version}) /AI-Label ${pdfLiteral(m.label)} >>`
  const xmp = Buffer.from(xmpPacket(m), 'utf8')
  const chunks = [src]
  const offsets = {}
  let pos = src.length
  const push = (s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s, 'latin1'); chunks.push(b); pos += b.length }
  push('\n')
  offsets[idInfo] = pos
  push(`${idInfo} 0 obj\n${infoDict}\nendobj\n`)
  offsets[idXmp] = pos
  push(`${idXmp} 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${xmp.length} >>\nstream\n`)
  push(xmp)
  push('\nendstream\nendobj\n')
  let newRoot = rootObj
  if (catalogBody) {
    let newCat = catalogBody
    if (!/\/Metadata\s+\d+\s+\d+\s+R/.test(newCat)) {
      newCat = newCat.replace(/>>\s*$/, `/Metadata ${idXmp} 0 R >>`)
    }
    offsets[idCatalog] = pos
    push(`${idCatalog} 0 obj\n${newCat}\nendobj\n`)
    newRoot = idCatalog
  }
  const xrefPos = pos
  const ids = Object.keys(offsets).map((n) => parseInt(n, 10)).sort((a, b) => a - b)
  let xref = `xref\n0 1\n0000000000 65535 f \n`
  // 分组连续区间
  let i = 0
  while (i < ids.length) {
    let j = i
    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++
    xref += `${ids[i]} ${j - i + 1}\n`
    for (let k = i; k <= j; k++) xref += `${String(offsets[ids[k]]).padStart(10, '0')} 00000 n \n`
    i = j + 1
  }
  const newSize = Math.max(size, idCatalog ? idCatalog + 1 : idXmp + 1)
  xref += `trailer\n<< /Size ${newSize} /Root ${newRoot} 0 R /Info ${idInfo} 0 R /Prev ${prevXref} >>\nstartxref\n${xrefPos}\n%%EOF\n`
  push(xref)
  return Buffer.concat(chunks)
}

// 读回 PDF 隐式标识（测试/导出校验用）：检查 Info 与 XMP 关键字段
function readPdfAiLabel(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf || '')
  return {
    hasInfoAi: /\/AI-Generated\s+\(true\)/.test(s),
    hasInfoTool: /\/AI-Tool\s+\(StudyBuddy\)/.test(s),
    hasKeywords: /AI-Generated;StudyBuddy/.test(s),
    hasXmp: /<x:xmpmeta/.test(s) && /AI-Generated<\/rdf:li>/.test(s),
    hasMetadataRef: /\/Metadata\s+\d+\s+\d+\s+R/.test(s),
  }
}

module.exports = {
  AI_LABEL,
  TOOL,
  appVersion,
  labelMeta,
  isManualArtifact,
  artifactLabelMeta,
  escXml,
  htmlMetaTags,
  htmlFooter,
  mdFrontmatter,
  mdFooter,
  customPropsXml,
  corePropsXml,
  injectOfficeProps,
  labelDocx,
  labelXlsx,
  labelPptx,
  appendPdfMetadata,
  readPdfAiLabel,
  pdfLiteral,
  xmpPacket,
}
