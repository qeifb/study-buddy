'use strict'

// DOCX / XLSX 产物渲染器（零新增运行时依赖）
// 两者本质都是 OOXML zip 包，复用 app/vendor/pptx/jszip.js 拼装。
// 覆盖：DOCX（标题层级 / 段落 / 清单 / 行内粗体 / 表格 / A4 页边距 / 中文字体）
//       XLSX（单表纵向拼全部表格 / 表头样式 / 列宽 / 自动换行 / 数字识别 / 中文字体）

const fs = require('node:fs')
const path = require('node:path')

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

// XML 转义：& 最先；同时剔除 XML 1.0 非法控制字符（保留 \t \n \r）
function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function stripTags(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 从 HTML 中抽取结构化块：
 * [{type:'h1'|'h2'|'h3'|'h4'|'p'|'li'|'table', text?, rows?, ordered?}]
 */
function blocksFromHtml(html) {
  const src = String(html === undefined || html === null ? '' : html)
  const out = []
  const tables = []
  // 卡片徽标/模板字段与正文粘连时（如「本页问题同一套四步流程…」），在 DOCX/XLSX 中清理为自然语句
  const cleanLabels = (t) => {
    let s = String(t || '')
    let prev = null
    while (prev !== s) {
      prev = s
      s = s.replace(/^(?:本页问题|本页判断|本页要点|驱动问题|创新陈述|核心问题)\s*[:：]?\s*/, '')
    }
    return s.trim()
  }
  // B04 M-3（054）：角色定位横幅已承载免责声明，正文不重复「本文只给结构建议…」；「待补」改为自然措辞
  // 055：参考文献格式范例表头去掉「占位」，条目里的「示例作者/题名…」改为「虚构…」，保留「非真实文献」诚实标注
  const cleanDisclaimers = (t) => String(t || '')
    .replace(/本文只给结构建议[，,]?\s*正文需你自己完成[。.]?[；;]?/g, '')
    .replace(/正文需你自己完成[。.]?/g, '')
    .replace(/本文只给结构建议[，,]?/g, '')
    .replace(/待补/g, '需补充')
    .replace(/著录格式[（(][^（）()]*示例占位[^（）()]*[）)]/g, '格式示例（作者/题名均为虚构，非真实文献）')
    .replace(/示例(?=(?:作者|题名|期刊名|城市|大学|论文集名|出版社|机构|网址))/g, '虚构')
    .replace(/^[；;，,\s]+/, '')
    .trim()
  const push = (type, raw, extra) => {
    const t = cleanLabels(cleanDisclaimers(stripTags(raw)))
    if (!t) return
    out.push(Object.assign({ type, text: t }, extra || {}))
  }

  // 先抽 <table>，替换为占位符保持相对顺序
  const masked = src.replace(/<table\b[\s\S]*?<\/table>/gi, (tbl) => {
    const rows = []
    for (const tr of tbl.match(/<tr\b[\s\S]*?<\/tr>/gi) || []) {
      const cells = []
      for (const cell of tr.match(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi) || []) cells.push(cleanDisclaimers(stripTags(cell)))
      if (cells.length) rows.push(cells)
    }
    if (rows.length) tables.push(rows)
    return '\u0000T' + (tables.length - 1) + '\u0000'
  })

  const orderedSet = /<ol\b[\s\S]*?<\/ol>/i.test(src)
  const re = /<(h1|h2|h3|h4|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi
  let lastEnd = 0
  let m
  const flushTables = (segment) => {
    for (const tok of segment.match(/\u0000T(\d+)\u0000/g) || []) {
      const idx = Number(tok.replace(/\D/g, ''))
      if (tables[idx]) out.push({ type: 'table', rows: tables[idx] })
    }
  }
  while ((m = re.exec(masked))) {
    flushTables(masked.slice(lastEnd, m.index))
    lastEnd = re.lastIndex
    const tag = m[1].toLowerCase()
    if (tag === 'li') push('li', m[2], { ordered: orderedSet })
    else if (tag === 'blockquote') push('p', m[2], { quote: true })
    else push(tag, m[2])
  }
  flushTables(masked.slice(lastEnd))
  return out
}

/* ───────────────────────────── DOCX ───────────────────────────── */

const DOCX_FONT = '微软雅黑'

const DOCX_CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
  + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
  + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
  + '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
  + '</Types>'

const DOCX_ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
  + '</Relationships>'

const DOCX_DOC_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
  + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
  + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
  + '</Relationships>'

// 页脚：页码（PAGE/NUMPAGES 域：第 X 页 / 共 Y 页）+ AI 生成声明（深灰 595959，对白约 7:1）
function docxRunProps(extra) {
  // 页眉/页脚 10pt 深灰 #595959（对白 7:1；B15 053 建议 10~10.5pt / #666）
  return '<w:rPr>' + rFonts() + '<w:sz w:val="20"/><w:szCs w:val="20"/><w:color w:val="595959"/>' + (extra || '') + '</w:rPr>'
}
function docxPageField(instr) {
  return '<w:r>' + docxRunProps() + '<w:fldChar w:fldCharType="begin"/></w:r>'
    + '<w:r>' + docxRunProps() + '<w:instrText xml:space="preserve"> ' + instr + ' </w:instrText></w:r>'
    + '<w:r>' + docxRunProps() + '<w:fldChar w:fldCharType="separate"/></w:r>'
    + '<w:r>' + docxRunProps() + '<w:t>1</w:t></w:r>'
    + '<w:r>' + docxRunProps() + '<w:fldChar w:fldCharType="end"/></w:r>'
}
const DOCX_FOOTER_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
  + '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="0"/></w:pPr>'
  + '<w:r>' + docxRunProps() + '<w:t xml:space="preserve">第 </w:t></w:r>'
  + docxPageField('PAGE')
  + '<w:r>' + docxRunProps() + '<w:t xml:space="preserve"> 页 / 共 </w:t></w:r>'
  + docxPageField('NUMPAGES')
  + '<w:r>' + docxRunProps() + '<w:t xml:space="preserve"> 页 · 本内容由 AI 辅助生成，经人工审校；结构与人设由 AI 生成，责任由使用者承担</w:t></w:r>'
  + '</w:p></w:ftr>'

// 页眉：右上角文档标题（深灰 9pt，底边细线分隔）
function docxHeaderXml(title) {
  const t = String(title === undefined || title === null ? '' : title).trim()
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:p><w:pPr><w:jc w:val="right"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="BFBFBF"/></w:pBdr>'
    + '<w:spacing w:before="0" w:after="0"/></w:pPr>'
    + (t ? '<w:r>' + docxRunProps() + '<w:t xml:space="preserve">' + esc(t) + '</w:t></w:r>' : '')
    + '</w:p></w:hdr>'
}

function rFonts() {
  return '<w:rFonts w:ascii="' + DOCX_FONT + '" w:hAnsi="' + DOCX_FONT + '" w:eastAsia="' + DOCX_FONT + '" w:cs="' + DOCX_FONT + '"/>'
}

// 段落：style（Title/Heading1..4/null）；opts.list / ordered / index / after / line
function docxParagraph(text, style, opts) {
  const o = opts || {}
  const pPr = []
  if (style) pPr.push('<w:pStyle w:val="' + style + '"/>')
  if (o.list) pPr.push('<w:ind w:left="420" w:hanging="210"/>')
  if (style) {
    pPr.push('<w:spacing w:after="' + (o.after != null ? o.after : 80) + '" w:line="' + (o.line != null ? o.line : 280) + '" w:lineRule="auto"/>')
  } else if (o.list) {
    pPr.push('<w:spacing w:before="0" w:after="' + (o.after != null ? o.after : 40) + '" w:line="' + (o.line != null ? o.line : 300) + '" w:lineRule="auto"/>')
  } else {
    pPr.push('<w:spacing w:after="' + (o.after != null ? o.after : 100) + '" w:line="' + (o.line != null ? o.line : 330) + '" w:lineRule="auto"/>')
  }
  const pPrXml = pPr.length ? '<w:pPr>' + pPr.join('') + '</w:pPr>' : ''
  const marker = o.list ? (o.ordered ? String(o.index || 1) + '. ' : '• ') : ''
  const runs = []
  // 关键：Title/Heading1..4 的 run 不写死字号，让 styles.xml 的 22/18/15/13pt 真正生效
  const inheritSize = Boolean(style && /^(Title|Heading[1-4])$/.test(style))
  const runRpr = (isBold) => rFonts() + (isBold ? '<w:b/><w:bCs/>' : '')
    + (inheritSize ? '' : '<w:sz w:val="24"/><w:szCs w:val="24"/>')
  // 行内 **粗体** 拆分 run
  for (const part of String(text).split(/(\*\*[^*]+\*\*)/g)) {
    if (!part) continue
    const isBold = /^\*\*[^*]+\*\*$/.test(part)
    const content = isBold ? part.slice(2, -2) : part
    runs.push('<w:r><w:rPr>' + runRpr(isBold) + '</w:rPr>'
      + '<w:t xml:space="preserve">' + esc(content) + '</w:t></w:r>')
  }
  return '<w:p>' + pPrXml
    + (marker ? '<w:r><w:rPr>' + runRpr(false) + '</w:rPr><w:t xml:space="preserve">' + esc(marker) + '</w:t></w:r>' : '')
    + runs.join('') + '</w:p>'
}

function docxTable(rows, opts) {
  if (!Array.isArray(rows) || !rows.length) return ''
  const o = opts || {}
  const avail = Number(o.availTwips) > 0 ? Number(o.availTwips) : 9638
  const cols = Math.max.apply(null, rows.map((r) => r.length))
  // 边框用中灰 808080：对白底对比度约 3.9:1，打印/投影都能看见网格
  const border = 'w:val="single" w:sz="4" w:space="0" w:color="808080"'
  const CELL_PAD = 216 // 左右单元格内边距 108×2 twips
  const SLACK = 120

  // 行宽估算：11pt 字号下，全角字 ≈220 twips、半角字 ≈120 twips、空格 70
  const estW = (s) => {
    let w = 0
    for (const ch of String(s === undefined || s === null ? '' : s)) {
      const cp = ch.codePointAt(0)
      if (cp > 0x2E80) w += 220
      else if (/\s/.test(ch)) w += 70
      else w += 120
    }
    return w
  }
  // 最长不可断词（连续字母数字/符号串，如 300~500、GB/T、≥60%）——这些不能从中间竖着折行
  const longestToken = (s) => {
    let mx = 0
    for (const tok of String(s === undefined || s === null ? '' : s).split(/[\s\u2E80-\u9FFF\uFF00-\uFFEF，。；：、（）【】《》「」！？]+/)) {
      mx = Math.max(mx, estW(tok))
    }
    return mx
  }
  const want = []
  const minW = []
  for (let ci = 0; ci < cols; ci++) {
    let full = 0
    let minNeed = 2 * 220 // 至少容纳两个全角字，避免「现象」被拆成两行
    for (let ri = 0; ri < rows.length; ri++) {
      const cell = rows[ri][ci] === undefined || rows[ri][ci] === null ? '' : String(rows[ri][ci])
      full = Math.max(full, estW(cell))
      const token = longestToken(cell)
      // 表头整行不折行；正文列至少容纳最长不可断词，并保证 6 个全角字以内（如「学位论文」）不被迫折行
      const need = ri === 0 ? estW(cell) : Math.max(token, Math.min(estW(cell), 6 * 220))
      minNeed = Math.max(minNeed, need)
    }
    want.push(full + CELL_PAD + SLACK)
    // 绝对最小列宽 1120 twips（0.78in）：避免 B15 验收中的 0.21~0.73in 窄列把表头/数字逐字竖排
    const MIN_COL_TWIPS = 1120
    minW.push(Math.max(minNeed + CELL_PAD + SLACK, MIN_COL_TWIPS))
  }
  // 先保障每列最小宽度，剩余宽度按「想占宽度 - 最小宽度」的比例分配
  let widths = minW.slice()
  let sumMin = widths.reduce((a, b) => a + b, 0)
  if (sumMin > avail) {
    const scale = avail / sumMin
    widths = widths.map((w) => Math.floor(w * scale))
  } else {
    const spare = avail - sumMin
    const extra = want.map((w, i) => Math.max(0, w - minW[i]))
    const sumExtra = extra.reduce((a, b) => a + b, 0) || 1
    widths = widths.map((w, i) => w + Math.floor((spare * extra[i]) / sumExtra))
  }
  // 修正舍入误差，使总宽严格等于可用宽度
  if (widths.length) widths[widths.length - 1] += avail - widths.reduce((a, b) => a + b, 0)

  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
    .map((e) => '<w:' + e + ' ' + border + '/>').join('')
  let xml = '<w:tbl><w:tblPr>'
    + '<w:tblW w:w="' + avail + '" w:type="dxa"/>'
    + '<w:tblLayout w:type="fixed"/>'
    + '<w:tblBorders>' + borders + '</w:tblBorders>'
    + '<w:tblCellMar>'
    + '<w:top w:w="60" w:type="dxa"/><w:left w:w="108" w:type="dxa"/>'
    + '<w:bottom w:w="60" w:type="dxa"/><w:right w:w="108" w:type="dxa"/>'
    + '</w:tblCellMar>'
    + '</w:tblPr>'
    + '<w:tblGrid>' + widths.map((w) => '<w:gridCol w:w="' + w + '"/>').join('') + '</w:tblGrid>'

  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri]
    const isHead = ri === 0
    xml += '<w:tr><w:trPr><w:cantSplit/>' + (isHead ? '<w:tblHeader/>' : '') + '</w:trPr>'
    for (let ci = 0; ci < cols; ci++) {
      const cell = r[ci] === undefined || r[ci] === null ? '' : String(r[ci])
      const isNum = /^[-+]?\d[\d,.]*%?$/.test(cell.trim())
      const cellRuns = []
      if (isHead) {
        cellRuns.push('<w:r><w:rPr>' + rFonts() + '<w:b/><w:bCs/><w:color w:val="1F2328"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>'
          + '<w:t xml:space="preserve">' + esc(cell) + '</w:t></w:r>')
      } else {
        for (const part of cell.split(/(\*\*[^*]+\*\*)/g)) {
          if (!part) continue
          const bold = /^\*\*[^*]+\*\*$/.test(part)
          const content = bold ? part.slice(2, -2) : part
          cellRuns.push('<w:r><w:rPr>' + rFonts() + (bold ? '<w:b/><w:bCs/>' : '') + '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>'
            + '<w:t xml:space="preserve">' + esc(content) + '</w:t></w:r>')
        }
      }
      const jc = isHead ? 'center' : (isNum ? 'right' : 'left')
      xml += '<w:tc><w:tcPr><w:tcW w:w="' + widths[ci] + '" w:type="dxa"/>'
        + '<w:vAlign w:val="center"/>'
        + (isHead ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : '')
        + '</w:tcPr>'
        + '<w:p><w:pPr>' + (isHead ? '<w:keepNext/>' : '') + '<w:jc w:val="' + jc + '"/><w:spacing w:before="30" w:after="30" w:line="280" w:lineRule="auto"/></w:pPr>'
        + (cellRuns.length ? cellRuns.join('') : '<w:r><w:rPr>' + rFonts() + '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr><w:t xml:space="preserve"></w:t></w:r>')
        + '</w:p></w:tc>'
    }
    xml += '</w:tr>'
  }
  return xml + '</w:tbl>'
}

/**
 * HTML → DOCX Buffer。
 * @param {string} html
 * @param {{title?:string}} [meta]
 * @returns {Promise<Buffer>}
 */
function docxRoleParagraph(text) {
  const t = String(text === undefined || text === null ? '' : text).trim()
  if (!t) return ''
  return '<w:p><w:pPr><w:spacing w:before="0" w:after="160" w:line="300" w:lineRule="auto"/></w:pPr>'
    + '<w:r><w:rPr>' + rFonts() + '<w:b/><w:bCs/><w:color w:val="7A4B00"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>'
    + '<w:t xml:space="preserve">' + esc(t) + '</w:t></w:r></w:p>'
}

async function htmlToDocx(html, meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const blocks = blocksFromHtml(html)
  const PAGE = { w: 11906, h: 16838, top: 850, bottom: 850, left: 1134, right: 1134, header: 720, footer: 720 }
  const AVAIL = PAGE.w - PAGE.left - PAGE.right

  const normText = (s) => String(s || '').replace(/\*\*/g, '').replace(/\s+/g, '').trim().toLowerCase()
  const body = []
  let startIdx = 0
  const first = blocks.length ? blocks[0] : null
  // 来源 HTML 常把同一标题先写成 <h1> 再作为页面标题；避免 DOCX 里标题出现两次
  if (m.title && first && /^h[1-3]$/.test(first.type) && normText(first.text) === normText(m.title)) {
    body.push(docxParagraph(first.text, 'Title'))
    startIdx = 1
  } else if (m.title) {
    body.push(docxParagraph(m.title, 'Title'))
  }
  // 产物定位标注（如 paper 写作结构骨架/模板），放在标题正下方，避免用户按成稿误用
  if (m.role) {
    const rp = docxRoleParagraph(m.role)
    if (rp) body.push(rp)
  }
  let listIdx = 0
  for (let bi = startIdx; bi < blocks.length; bi++) {
    const b = blocks[bi]
    if (b.type === 'table') {
      body.push(docxTable(b.rows, { availTwips: AVAIL }))
      listIdx = 0
      continue
    }
    if (b.type === 'h1') { body.push(docxParagraph(b.text, 'Heading1')); listIdx = 0; continue }
    if (b.type === 'h2') { body.push(docxParagraph(b.text, 'Heading2')); listIdx = 0; continue }
    if (b.type === 'h3') { body.push(docxParagraph(b.text, 'Heading3')); listIdx = 0; continue }
    if (b.type === 'h4') { body.push(docxParagraph(b.text, 'Heading4')); listIdx = 0; continue }
    if (b.type === 'li') {
      listIdx++
      body.push(docxParagraph(b.text, null, { list: true, ordered: b.ordered, index: listIdx }))
      continue
    }
    listIdx = 0
    body.push(docxParagraph(b.text))
  }
  if (!body.length) body.push(docxParagraph('（本次产物没有可提取的正文）'))

  const sectPr = '<w:sectPr>'
    + '<w:headerReference w:type="default" r:id="rId3"/>'
    + '<w:footerReference w:type="default" r:id="rId2"/>'
    + '<w:pgSz w:w="' + PAGE.w + '" w:h="' + PAGE.h + '"/>'
    + '<w:pgMar w:top="' + PAGE.top + '" w:right="' + PAGE.right + '" w:bottom="' + PAGE.bottom
    + '" w:left="' + PAGE.left + '" w:header="' + PAGE.header + '" w:footer="' + PAGE.footer + '" w:gutter="0"/>'
    + '<w:cols w:space="425"/><w:docGrid w:linePitch="312"/></w:sectPr>'
  const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<w:body>' + body.join('') + sectPr + '</w:body></w:document>'

  // 标题/章节字号层级：Title 22pt → H1 18pt → H2 15pt → H3 13pt → H4 12pt；正文 12pt
  const styleDefs = [
    ['Title', 44, 300, 140, '111827'], ['Heading1', 36, 280, 120, '1F2328'], ['Heading2', 30, 220, 80, '1F2328'],
    ['Heading3', 26, 180, 60, '1F2328'], ['Heading4', 24, 140, 40, '1F2328'],
  ].map(([name, sz, before, after, color]) => '<w:style w:type="paragraph" w:styleId="' + name + '"><w:name w:val="' + name + '"/>'
    + '<w:pPr><w:spacing w:before="' + before + '" w:after="' + after + '" w:line="280" w:lineRule="auto"/><w:keepNext/></w:pPr>'
    + '<w:rPr>' + rFonts() + '<w:b/><w:bCs/><w:color w:val="' + color + '"/><w:sz w:val="' + sz + '"/><w:szCs w:val="' + sz + '"/></w:rPr></w:style>').join('')
  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:docDefaults><w:rPrDefault><w:rPr>' + rFonts() + '<w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="330" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + styleDefs + '</w:styles>'

  const JSZip = getJSZip()
  const zip = new JSZip()
  zip.file('[Content_Types].xml', DOCX_CONTENT_TYPES)
  zip.file('_rels/.rels', DOCX_ROOT_RELS)
  zip.file('word/document.xml', documentXml)
  zip.file('word/styles.xml', stylesXml)
  zip.file('word/footer1.xml', DOCX_FOOTER_XML)
  zip.file('word/header1.xml', docxHeaderXml(m.title || ''))
  zip.file('word/_rels/document.xml.rels', DOCX_DOC_RELS)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

/* ───────────────────────────── XLSX ───────────────────────────── */

const XLSX_CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="xml" ContentType="application/xml"/>'
  + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
  + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
  + '</Types>'

const XLSX_ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
  + '</Relationships>'

function colName(n) {
  let s = ''
  let x = n + 1
  while (x > 0) {
    const r = (x - 1) % 26
    s = String.fromCharCode(65 + r) + s
    x = Math.floor((x - 1) / 26)
  }
  return s
}

/**
 * HTML → XLSX Buffer（抽取 HTML 里的全部表格；无表格时降级为「章节 / 正文」两列）。
 * @param {string} html
 * @param {{title?:string}} [meta]
 * @returns {Promise<Buffer>}
 */
async function htmlToXlsx(html, meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const blocks = blocksFromHtml(html)
  const tables = blocks.filter((b) => b.type === 'table' && Array.isArray(b.rows) && b.rows.length)

  const groups = []
  if (tables.length) {
    for (const t of tables) groups.push(t.rows)
  } else {
    const rows = [['章节', '正文']]
    for (const b of blocks) {
      const tag = b.type === 'li' ? '列表' : (b.type === 'p' ? '正文' : b.type.toUpperCase())
      rows.push([tag, b.text])
    }
    groups.push(rows.length > 1 ? rows : [['提示', '本次产物没有可提取的正文']])
  }

  const rowsAll = []
  groups.forEach((rows, gi) => {
    rows.forEach((r, ri) => rowsAll.push({ cells: r, isHeader: ri === 0 }))
    if (gi < groups.length - 1) rowsAll.push({ cells: [], isHeader: false, sep: true })
  })
  const maxCols = Math.max.apply(null, rowsAll.map((x) => x.cells.length).concat([1]))
  const lastCol = colName(maxCols - 1)

  // 列宽（字符单位）：仅按表格内容估算，最小 10、最大 50，避免把标题/来源长行算成超宽
  const widths = []
  for (let ci = 0; ci < maxCols; ci++) {
    let mx = 8
    for (const it of rowsAll) {
      if (it.sep) continue
      const v = String(it.cells[ci] === undefined || it.cells[ci] === null ? '' : it.cells[ci])
      let w = 0
      for (const ch of v) w += (ch.codePointAt(0) > 0x2E80 ? 2 : 1)
      if (w > mx) mx = w
    }
    widths.push(Math.min(Math.max(mx + 2, 10), 50))
  }
  const colXml = widths.map((w, ci) => '<col min="' + (ci + 1) + '" max="' + (ci + 1) + '" width="' + w + '" customWidth="1"/>').join('')

  const rowHeightFor = (cells) => {
    let lines = 1
    for (let ci = 0; ci < maxCols; ci++) {
      const v = String(cells[ci] === undefined || cells[ci] === null ? '' : cells[ci])
      let units = 0
      for (const ch of v) units += (ch.codePointAt(0) > 0x2E80 ? 2 : 1)
      const per = Math.max(4, widths[ci] - 1)
      lines = Math.max(lines, Math.ceil(units / per) || 1)
    }
    return Math.max(24, Math.min(lines, 6) * 18 + 8)
  }

  const titleText = String(m.title || '').trim() || '数据表格'
  // L-5（054）：来源措辞改为「来源：课件第 N 页表格」（按首个表格所在 data-page 推导），字号 11pt
  let tablePageNo = 1
  try {
    const hs = String(html || '')
    const tablePos = hs.search(/<table\b/i)
    if (tablePos >= 0) {
      const before = hs.slice(0, tablePos)
      const dps = [...before.matchAll(/data-page\s*=\s*["'](\d+)["']/gi)]
      if (dps.length) tablePageNo = Number(dps[dps.length - 1][1]) || 1
      else {
        const secs = before.match(/<section\b[^>]*\bclass\s*=\s*["'][^"']*\bpage\b/gi) || []
        if (secs.length) tablePageNo = secs.length
      }
    }
  } catch {}
  if (!Number.isFinite(tablePageNo) || tablePageNo < 1) tablePageNo = 1
  const sourceText = '来源：课件第 ' + tablePageNo + ' 页表格 · 本内容由 AI 辅助生成，经人工审校'
  const sheetRows = []
  // 第 1 行：大标题（深色底白字 14pt 加粗）
  sheetRows.push('<row r="1" ht="30" customHeight="1"><c r="A1" s="4" t="inlineStr"><is><t xml:space="preserve">' + esc(titleText) + '</t></is></c></row>')
  // 第 2 行：来源/免责声明
  sheetRows.push('<row r="2" ht="24" customHeight="1"><c r="A2" s="5" t="inlineStr"><is><t xml:space="preserve">' + esc(sourceText) + '</t></is></c></row>')

  rowsAll.forEach((it, idx) => {
    const rn = idx + 3
    if (it.sep) {
      sheetRows.push('<row r="' + rn + '" ht="8" customHeight="1"/>')
      return
    }
    const h = it.isHeader ? 26 : rowHeightFor(it.cells)
    const cells = []
    for (let ci = 0; ci < maxCols; ci++) {
      const v = it.cells[ci] === undefined || it.cells[ci] === null ? '' : String(it.cells[ci])
      const isNum = !it.isHeader && /^-?\d+(\.\d+)?$/.test(v)
      const s = it.isHeader ? 3 : (isNum ? 2 : 1)
      cells.push(isNum
        ? '<c r="' + colName(ci) + rn + '" s="' + s + '"><v>' + v + '</v></c>'
        : '<c r="' + colName(ci) + rn + '" s="' + s + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>')
    }
    sheetRows.push('<row r="' + rn + '" ht="' + h + '" customHeight="1">' + cells.join('') + '</row>')
  })

  const mergeXml = maxCols > 1
    ? '<mergeCells count="2"><mergeCell ref="A1:' + lastCol + '1"/><mergeCell ref="A2:' + lastCol + '2"/></mergeCells>'
    : ''
  const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0">'
    + '<pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>'
    + '<selection pane="bottomLeft" activeCell="A4" sqref="A4"/>'
    + '</sheetView></sheetViews>'
    + '<cols>' + colXml + '</cols>'
    + '<sheetData>' + sheetRows.join('') + '</sheetData>'
    + mergeXml
    + '</worksheet>'

  const sheetName = String(m.title || 'Sheet1').replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet1'
  const workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets><sheet name="' + esc(sheetName) + '" sheetId="1" r:id="rId1"/></sheets></workbook>'

  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>'

  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="5">'
    + '<font><sz val="11"/><name val="' + DOCX_FONT + '"/><charset val="134"/></font>'
    + '<font><b/><sz val="11"/><name val="' + DOCX_FONT + '"/><charset val="134"/></font>'
    + '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="' + DOCX_FONT + '"/><charset val="134"/></font>'
    + '<font><b/><sz val="14"/><color rgb="FFFFFFFF"/><name val="' + DOCX_FONT + '"/><charset val="134"/></font>'
    + '<font><i/><sz val="11"/><color rgb="FF404040"/><name val="' + DOCX_FONT + '"/><charset val="134"/></font>'
    + '</fonts>'
    + '<fills count="5">'
    + '<fill><patternFill patternType="none"/></fill>'
    + '<fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FF1F4E79"/><bgColor indexed="64"/></patternFill></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FF17365D"/><bgColor indexed="64"/></patternFill></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFEAF1F8"/><bgColor indexed="64"/></patternFill></fill>'
    + '</fills>'
    + '<borders count="2"><border/>'
    + '<border><left style="thin"><color rgb="FF808080"/></left><right style="thin"><color rgb="FF808080"/></right>'
    + '<top style="thin"><color rgb="FF808080"/></top><bottom style="thin"><color rgb="FF808080"/></bottom></border>'
    + '</borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="6">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1" applyBorder="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyAlignment="1" applyBorder="1"><alignment horizontal="right" vertical="center"/></xf>'
    + '<xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1" applyBorder="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
    + '<xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>'
    + '<xf numFmtId="0" fontId="4" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyAlignment="1" applyBorder="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>'
    + '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'

  const JSZip = getJSZip()
  const zip = new JSZip()
  zip.file('[Content_Types].xml', XLSX_CONTENT_TYPES)
  zip.file('_rels/.rels', XLSX_ROOT_RELS)
  zip.file('xl/workbook.xml', workbookXml)
  zip.file('xl/_rels/workbook.xml.rels', wbRels)
  zip.file('xl/worksheets/sheet1.xml', sheetXml)
  zip.file('xl/styles.xml', stylesXml)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

module.exports = { htmlToDocx, htmlToXlsx, blocksFromHtml, esc }
