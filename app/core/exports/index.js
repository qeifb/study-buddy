'use strict'

// 导出中心（M2b / 计划 1.7 P0）：ArtifactDoc → HTML/MD/DOCX/XLSX/PPTX/PDF/PNG/SVG/CSV/Anki/BibTeX/RIS
// 所有导出统一经 core/ai-label.js 写入显式 + 隐式 AI 标识，并落 ExportRecord。

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const paths = require('../paths')
const projects = require('../projects')
const store = require('../artifacts/store')
const { renderArtifactHtml } = require('../artifacts/render-html')
const { renderArtifactMd } = require('../artifacts/render-md')
const aiLabel = require('../ai-label')
const renderSvg = require('./render-svg')
const renderData = require('./render-data')
const officeRender = require('../office-render')
const pptx = require('../pptx')
const { renderArtifactLatex } = require('../artifacts/render-latex')

const FORMATS = ['html', 'md', 'docx', 'xlsx', 'pptx', 'pdf', 'png', 'svg', 'csv', 'anki-csv', 'anki-apkg', 'bibtex', 'ris', 'latex', 'html-interactive', 'opml', 'json', 'ics', 'quizlet-csv', 'plan-pdf', 'handout', 'scorm', 'imscc', 'qti', 'xapi', 'cmi5', 'caliper', 'h5p', 'presenter', 'poster']
const EXT = { html: 'html', md: 'md', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', pdf: 'pdf', png: 'png', svg: 'svg', csv: 'csv', 'anki-csv': 'csv', 'anki-apkg': 'apkg', bibtex: 'bib', ris: 'ris', latex: 'tex', 'html-interactive': 'html', opml: 'opml', json: 'json', ics: 'ics', 'quizlet-csv': 'csv', 'plan-pdf': 'pdf', handout: 'html', scorm: 'zip', imscc: 'zip', qti: 'xml', xapi: 'json', cmi5: 'zip', caliper: 'json', h5p: 'zip', presenter: 'html', poster: 'html' }
const M5_SUFFIX = ['html-interactive', 'handout', 'quizlet-csv', 'plan-pdf', 'scorm', 'imscc', 'qti', 'xapi', 'cmi5', 'caliper', 'h5p', 'presenter', 'poster', 'anki-csv']

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function exportsDir(deps) {
  if (deps && typeof deps.exportsDir === 'string' && deps.exportsDir.trim()) return path.resolve(deps.exportsDir.trim())
  return path.join(dataDir(deps), 'exports')
}
function recordsFile(deps) { return path.join(exportsDir(deps), 'exports-index.json') }
function coreDeps(deps) {
  const dd = dataDir(deps)
  return {
    dataDir: dd,
    projectsRoot: deps && deps.projectsRoot,
    exportsDir: exportsDir(deps),
    logsDir: (deps && deps.logsDir) || path.join(dd, 'log'),
    sourcesRoot: deps && deps.sourcesRoot,
  }
}

function safeName(s, max) {
  return String(s || 'export').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max || 60) || 'export'
}

// 导出文件名唯一化：同扩展名的格式（如 csv / anki-csv、html / 交互 HTML）必须带 -format 后缀，避免互相覆盖
function exportFileName(artifact, version, format) {
  const a = artifact || {}
  const fmt = String(format || 'html').toLowerCase()
  const ext = EXT[fmt]
  const suffix = M5_SUFFIX.includes(fmt) ? `-${fmt}` : ''
  return `${safeName(a.title)}-${a.artifactId}-v${Number(version) || 0}${suffix}.${ext}`
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`
  fs.writeFileSync(tmp, data)
  try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
}

function readRecords(deps) {
  const raw = projects.readJsonSafe(recordsFile(deps), false)
  if (Array.isArray(raw)) return raw
  if (raw && Array.isArray(raw.records)) return raw.records
  return []
}
function appendRecord(rec, deps) {
  const list = readRecords(deps)
  list.push(rec)
  projects.writeJson(recordsFile(deps), { version: 1, records: list.slice(-500), updatedAt: Date.now() })
}

// ---------- PNG tEXt 元数据（隐式 AI 标识） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c >>> 0
  }
  return t
})()
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const t = Buffer.from(type, 'latin1')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0)
  return Buffer.concat([len, t, data, crcBuf])
}
function embedPngText(png, key, value) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (!Buffer.isBuffer(png) || png.length < 8 || !png.slice(0, 8).equals(sig)) return png
  const iend = png.lastIndexOf(Buffer.from('IEND', 'latin1'))
  if (iend < 4) return png
  const start = iend - 4
  const chunk = pngChunk('tEXt', Buffer.concat([Buffer.from(String(key), 'latin1'), Buffer.from([0]), Buffer.from(String(value), 'latin1')]))
  return Buffer.concat([png.slice(0, start), chunk, png.slice(start)])
}
function readPngText(png) {
  const s = Buffer.isBuffer(png) ? png.toString('latin1') : String(png || '')
  return {
    hasSignature: s.startsWith('\x89PNG\r\n\x1a\n'),
    hasAi: s.includes('AI-Generated\x00true'),
    hasTool: s.includes('AI-Tool\x00StudyBuddy'),
  }
}

// ---------- ArtifactDoc → PPTX deck spec ----------
function blocksToItems(blocks) {
  const items = []
  for (const b of Array.isArray(blocks) ? blocks : []) {
    const t = String(b && b.text || '').trim()
    if (!t) continue
    for (const line of t.split(/\r?\n/)) {
      const s = line.replace(/^\s*[-*•]\s*/, '').trim()
      if (s) items.push(s.slice(0, 60))
    }
  }
  return items.slice(0, 6)
}

function buildDeckSpec(artifact) {
  const a = artifact || {}
  const doc = a.doc || {}
  const title = String(a.title || '未命名演示').slice(0, 60)
  const slides = []
  const pushSection = (secTitle, blocks) => {
    const items = blocksToItems(blocks)
    if (!items.length) return
    slides.push({ type: 'bullets', title: String(secTitle || '').slice(0, 40), items })
  }
  if (a.module === 'slides' || a.module === 'courseware') {
    const list = a.module === 'slides' ? (Array.isArray(doc.slides) ? doc.slides : []) : (Array.isArray(doc.pages) ? doc.pages : [])
    list.forEach((s, i) => {
      const t = String(s.title || '').trim()
      if (i === 0 || /cover|title/i.test(String(s.layout || ''))) {
        slides.push({ type: 'cover', title: t || title, subtitle: String(a.title || '').slice(0, 80) })
      } else {
        const items = blocksToItems(s.blocks)
        if (items.length) slides.push({ type: 'bullets', title: t.slice(0, 40), items })
      }
    })
  } else if (a.module === 'outline') {
    slides.push({ type: 'cover', title, subtitle: '知识导图' })
    for (const n of Array.isArray(doc.nodes) ? doc.nodes : []) {
      const items = (Array.isArray(n.children) ? n.children : []).map((c) => String(c.text || '').slice(0, 60)).filter(Boolean).slice(0, 6)
      if (items.length) slides.push({ type: 'bullets', title: String(n.text || '').slice(0, 40), items })
    }
  } else if (Array.isArray(doc.sections) && doc.sections.length) {
    slides.push({ type: 'cover', title, subtitle: String(a.templateId || a.module || '') })
    for (const sec of doc.sections) pushSection(sec.title, sec.blocks)
  } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
    slides.push({ type: 'cover', title, subtitle: String(a.module || '') })
    pushSection('要点', doc.blocks)
  }
  if (!slides.length) slides.push({ type: 'cover', title, subtitle: aiLabel.isManualArtifact(a) ? '' : '本内容由 AI 生成，需人工核对' })
  if (slides.length === 1 && slides[0].type === 'cover') {
    slides.push({ type: 'bullets', title: '要点', items: ['（本产物内容较少，可直接编辑补充）'] })
  }
  return { title, subtitle: '', author: aiLabel.TOOL, palette: 'dark', slides }
}

async function verifyDocx(buf) {
  try {
    const JSZip = require('../office-render')
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'vendor', 'pptx', 'jszip.js'), 'utf8')
    const mod = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, path.join(__dirname, '..', '..', 'vendor', 'pptx'))
    const Z = mod.exports.default || mod.exports
    const zip = await Z.loadAsync(buf)
    const custom = zip.file('docProps/custom.xml') ? await zip.file('docProps/custom.xml').async('string') : ''
    const footer = zip.file('word/footer1.xml') ? await zip.file('word/footer1.xml').async('string') : ''
    return /AI-Generated/.test(custom) && /AI-Tool/.test(custom) && /AI/.test(footer)
  } catch { return false }
}
async function verifyXlsx(buf) {
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'vendor', 'pptx', 'jszip.js'), 'utf8')
    const mod = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, path.join(__dirname, '..', '..', 'vendor', 'pptx'))
    const Z = mod.exports.default || mod.exports
    const zip = await Z.loadAsync(buf)
    const custom = zip.file('docProps/custom.xml') ? await zip.file('docProps/custom.xml').async('string') : ''
    const aiSheet = zip.file('xl/worksheets/sheet_ai.xml') ? await zip.file('xl/worksheets/sheet_ai.xml').async('string') : ''
    return /AI-Generated/.test(custom) && aiSheet.includes('本内容由 AI 生成，需人工核对')
  } catch { return false }
}
async function verifyPptx(buf) {
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'vendor', 'pptx', 'jszip.js'), 'utf8')
    const mod = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, path.join(__dirname, '..', '..', 'vendor', 'pptx'))
    const Z = mod.exports.default || mod.exports
    const zip = await Z.loadAsync(buf)
    const custom = zip.file('docProps/custom.xml') ? await zip.file('docProps/custom.xml').async('string') : ''
    const slides = Object.keys(zip.files || {}).filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
    let allLabeled = slides.length > 0
    for (const n of slides) {
      const xml = await zip.file(n).async('string')
      if (!xml.includes('AI Label Footer') || !xml.includes('本内容由 AI 生成，需人工核对')) allLabeled = false
    }
    return /AI-Generated/.test(custom) && allLabeled
  } catch { return false }
}

async function verifyApkg(buf) {
  try {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'vendor', 'pptx', 'jszip.js'), 'utf8')
    const mod = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, path.join(__dirname, '..', '..', 'vendor', 'pptx'))
    const Z = mod.exports.default || mod.exports
    const zip = await Z.loadAsync(buf)
    const f = zip.file('collection.anki2')
    if (!f) return false
    const s = (await f.async('nodebuffer')).toString('utf8')
    return s.includes('本内容由 AI 生成，需人工核对') && s.includes('AI-Generated StudyBuddy')
  } catch { return false }
}

async function runExport(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const projectId = String(p.projectId || '')
  const artifactId = String(p.artifactId || '')
  const format = String(p.format || 'html').toLowerCase()
  if (!FORMATS.includes(format)) return { ok: false, error: 'format-not-supported', message: `不支持的导出格式：${format}` }
  const cd = coreDeps(deps)
  const got = store.getArtifact(projectId, artifactId, p.version, cd)
  if (!got.ok) return got
  const artifact = got.artifact
  const version = store.resolveVersion(got, p.version)
  const manual = aiLabel.isManualArtifact(artifact)
  const meta = manual ? { ...aiLabel.labelMeta({ title: artifact.title, module: artifact.module, artifactId: artifact.artifactId }), aiGenerated: false, label: '手动创建' } : aiLabel.labelMeta({ title: artifact.title, module: artifact.module, artifactId: artifact.artifactId })
  const stripAi = (s) => String(s || '')
    .replace(/<meta name="ai-generated"[^>]*>/gi, '<meta name="ai-generated" content="false">')
    .replace(/<meta name="ai-tool"[^>]*>/gi, '')
    .replace(/<meta name="ai-version"[^>]*>/gi, '')
    .replace(/<meta name="ai-generated-at"[^>]*>/gi, '')
    .replace(/<meta name="ai-label"[^>]*>/gi, '')
    .replace(/本内容由 AI 生成，需人工核对/g, '')
    .replace(/<div class="ai-banner">[^<]*<\/div>/g, '')
    .replace(/<div class="ai-footer">[^<]*<\/div>/g, '')
  const ext = EXT[format]
  const outDir = exportsDir(deps)
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, exportFileName(artifact, version, format))
  let bytes = 0
  let metaVerified = false
  let extra = {}

  if (format === 'html') {
    const content = renderArtifactHtml(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? /<meta name="ai-generated" content="false">/.test(content) && !content.includes('本内容由 AI 生成') && !/ai-tool/.test(content)
      : /<meta name="ai-generated" content="true">/.test(content) && /<meta name="ai-tool" content="StudyBuddy">/.test(content) && !/<script/i.test(content)
  } else if (format === 'md') {
    const content = renderArtifactMd(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? /^ai-generated: false$/m.test(content) && !/ai-tool/.test(content) && !content.includes('本内容由 AI 生成')
      : /^ai-generated: true$/m.test(content) && /^ai-tool: "StudyBuddy"$/m.test(content)
  } else if (format === 'svg') {
    if (artifact.module !== 'outline') return { ok: false, error: 'format-module-mismatch', message: 'SVG 仅支持知识导图产物' }
    const r = renderSvg.renderOutlineSvg(artifact)
    if (!r.ok) return r
    atomicWrite(file, r.svg)
    bytes = Buffer.byteLength(r.svg)
    metaVerified = manual
      ? /<metadata>ai-generated=false/.test(r.svg) && !r.svg.includes('本内容由 AI 生成')
      : /<metadata>ai-generated=true/.test(r.svg) && r.svg.includes('本内容由 AI 生成，需人工核对')
    extra = { width: r.width, height: r.height }
  } else if (format === 'png') {
    let png = null
    let pngSize = {}
    if (artifact.module === 'outline') {
      const r = renderSvg.renderOutlineSvg(artifact)
      if (!r.ok) return r
      if (typeof deps.renderPng !== 'function') return { ok: false, error: 'renderer-unavailable', message: '位图渲染器不可用（需在主进程导出）' }
      const raw = await deps.renderPng({ svg: r.svg, width: r.width, height: r.height })
      if (!raw || !Buffer.isBuffer(raw)) return { ok: false, error: 'png-render-failed', message: 'PNG 渲染失败' }
      png = raw
      pngSize = { width: r.width, height: r.height }
    } else {
      if (typeof deps.renderLongPng !== 'function') return { ok: false, error: 'renderer-unavailable', message: '长图渲染器不可用（需在主进程导出）' }
      const html = renderArtifactHtml(artifact)
      const raw = await deps.renderLongPng({ html, title: artifact.title })
      if (!raw || !Buffer.isBuffer(raw)) return { ok: false, error: 'png-render-failed', message: '长图渲染失败' }
      png = raw
      pngSize = { longImage: true }
    }
    if (!manual) {
      png = embedPngText(png, 'AI-Generated', 'true')
      png = embedPngText(png, 'AI-Tool', 'StudyBuddy')
      png = embedPngText(png, 'AI-Version', meta.version)
      png = embedPngText(png, 'AI-Label', 'AI-generated')
    }
    atomicWrite(file, png)
    bytes = png.length
    const chk = readPngText(png)
    metaVerified = manual ? !chk.hasAi : (chk.hasSignature && chk.hasAi && chk.hasTool)
    extra = pngSize
  } else if (format === 'docx') {
    const html = renderArtifactHtml(artifact)
    const raw = await officeRender.htmlToDocx(html, { title: artifact.title })
    const buf = manual ? raw : await aiLabel.labelDocx(raw, meta)
    atomicWrite(file, buf)
    bytes = buf.length
    metaVerified = manual ? true : await verifyDocx(buf)
  } else if (format === 'xlsx') {
    const html = renderArtifactHtml(artifact)
    const raw = await officeRender.htmlToXlsx(html, { title: artifact.title })
    const buf = manual ? raw : await aiLabel.labelXlsx(raw, meta)
    atomicWrite(file, buf)
    bytes = buf.length
    metaVerified = manual ? true : await verifyXlsx(buf)
  } else if (format === 'pptx') {
    const spec = buildDeckSpec(artifact)
    const deck = await pptx.buildDeck(spec)
    const buf = manual ? deck.buf : await aiLabel.labelPptx(deck.buf, meta, { slideWidth: pptx.STAGE.w, slideHeight: pptx.STAGE.h })
    atomicWrite(file, buf)
    bytes = buf.length
    metaVerified = manual ? true : await verifyPptx(buf)
    extra = { slides: spec.slides.length }
  } else if (format === 'pdf') {
    if (typeof deps.renderPdf !== 'function') return { ok: false, error: 'renderer-unavailable', message: 'PDF 渲染器不可用（需在主进程导出）' }
    const html = renderArtifactHtml(artifact)
    const raw = await deps.renderPdf({ html, title: artifact.title })
    if (!raw || !Buffer.isBuffer(raw)) return { ok: false, error: 'pdf-render-failed', message: 'PDF 渲染失败' }
    const buf = manual ? raw : aiLabel.appendPdfMetadata(raw, meta)
    atomicWrite(file, buf)
    bytes = buf.length
    const chk = aiLabel.readPdfAiLabel(buf)
    metaVerified = manual ? !chk.hasInfoAi : (chk.hasInfoAi && chk.hasInfoTool && chk.hasXmp)
    extra = { pdfLabel: chk }
  } else if (format === 'latex') {
    const content = renderArtifactLatex(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? !content.includes('% AI-Generated: true') && !content.includes('本内容由 AI 生成')
      : (content.includes('% AI-Generated: true') && content.includes('% AI-Tool: StudyBuddy') && content.includes('本内容由 AI 生成，需人工核对'))
  } else if (format === 'csv') {
    const content = renderData.renderCsv(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = true
  } else if (format === 'anki-csv') {
    const content = renderData.renderAnkiCsv(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual ? !content.includes('AI-Generated') : content.includes('AI-Generated StudyBuddy')
  } else if (format === 'anki-apkg') {
    const r = await renderData.renderAnkiApkg(artifact)
    if (!r.ok) return r
    atomicWrite(file, r.buf)
    bytes = r.buf.length
    metaVerified = manual ? true : await verifyApkg(r.buf)
    extra = { cards: r.cards }
  } else if (format === 'bibtex') {
    const content = renderData.renderBibtex(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual ? !content.includes('本内容由 AI 生成') : (content.includes('本内容由 AI 生成，需人工核对') && content.includes('StudyBuddy'))
  } else if (format === 'ris') {
    const content = renderData.renderRis(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual ? !content.includes('本内容由 AI 生成') : (content.includes('本内容由 AI 生成，需人工核对') && content.includes('StudyBuddy'))
  } else if (format === 'html-interactive') {
    if (artifact.module === 'outline') {
      const { renderOutlineInteractiveHtml } = require('./render-outline-interactive')
      const r = renderOutlineInteractiveHtml(artifact)
      if (!r.ok) return r
      atomicWrite(file, r.html)
      bytes = Buffer.byteLength(r.html)
      const noExternal = !/<script[^>]+\bsrc\s*=/i.test(r.html) && !/<link\b/i.test(r.html) && !/<img\b/i.test(r.html) && !/\bfetch\s*\(/.test(r.html) && !/XMLHttpRequest/.test(r.html) && !/@import/i.test(r.html)
      metaVerified = manual
        ? /<meta name="ai-generated" content="false">/.test(r.html) && !r.html.includes('本内容由 AI 生成') && /<script>/.test(r.html) && noExternal
        : (/<meta name="ai-generated" content="true">/.test(r.html) && /<meta name="ai-tool" content="StudyBuddy">/.test(r.html) && /<script>/.test(r.html) && noExternal)
      extra = { layout: r.layout, nodes: r.nodes, interactive: true, offline: noExternal }
    } else if (artifact.module === 'courseware') {
      const { renderCoursewareInteractiveHtml } = require('./render-courseware-interactive')
      const r = renderCoursewareInteractiveHtml(artifact)
      if (!r.ok) return r
      atomicWrite(file, r.html)
      bytes = Buffer.byteLength(r.html)
      const noExternal = !/<script[^>]+\bsrc\s*=/i.test(r.html) && !/<link\b/i.test(r.html) && !/\bfetch\s*\(/.test(r.html) && !/XMLHttpRequest/.test(r.html) && !/@import/i.test(r.html)
      metaVerified = manual
        ? /<meta name="ai-generated" content="false">/.test(r.html) && !r.html.includes('本内容由 AI 生成') && /<script>/.test(r.html) && noExternal
        : (/<meta name="ai-generated" content="true">/.test(r.html) && /<meta name="ai-tool" content="StudyBuddy">/.test(r.html) && /<script>/.test(r.html) && noExternal)
      extra = { interactive: true, offline: noExternal, pages: r.pages, interactions: r.interactions }
    } else {
      return { ok: false, error: 'format-module-mismatch', message: '交互 HTML 仅支持知识导图 / 教学课件产物' }
    }
  } else if (format === 'handout') {
    if (artifact.module !== 'courseware' && artifact.module !== 'slides') return { ok: false, error: 'format-module-mismatch', message: '可打印讲义仅支持教学课件 / 演示文稿产物' }
    const { renderHandoutHtml } = require('./render-courseware-interactive')
    const r = renderHandoutHtml(artifact)
    if (!r.ok) return r
    atomicWrite(file, r.html)
    bytes = Buffer.byteLength(r.html)
    metaVerified = manual
      ? /<meta name="ai-generated" content="false">/.test(r.html) && !r.html.includes('本内容由 AI 生成') && !/<script/i.test(r.html)
      : (/<meta name="ai-generated" content="true">/.test(r.html) && /<meta name="ai-tool" content="StudyBuddy">/.test(r.html) && r.html.includes('本内容由 AI 生成，需人工核对') && !/<script/i.test(r.html))
    extra = { handout: true, pages: r.pages, printable: true }
  } else if (['scorm', 'imscc', 'qti', 'xapi', 'cmi5', 'caliper', 'h5p', 'presenter', 'poster'].includes(format)) {
    const collab = require('../collab')
    const m5 = require('../m5a')
    if (format === 'presenter') {
      if (artifact.module !== 'slides') return { ok: false, error: 'format-module-mismatch', message: '演示者视图仅支持演示文稿产物' }
      const r = m5.buildPresenterHtml(artifact)
      if (!r.ok) return r
      const html = manual ? stripAi(r.html) : r.html
      atomicWrite(file, html)
      bytes = Buffer.byteLength(html)
      const noExternal = !/<script[^>]+\bsrc\s*=/i.test(html) && !/<link\b/i.test(html) && !/\bfetch\s*\(/.test(html) && !/XMLHttpRequest/.test(html)
      metaVerified = manual
        ? /<meta name="ai-generated" content="false">/.test(html) && !html.includes('本内容由 AI 生成') && html.includes('<script>') && noExternal
        : (/<meta name="ai-generated" content="true">/.test(html) && /<meta name="ai-tool" content="StudyBuddy">/.test(html) && html.includes('本内容由 AI 生成，需人工核对') && html.includes('<script>') && noExternal)
      extra = { slides: r.slides, totalMinutes: r.totalMinutes, presenter: true, offline: noExternal }
    } else if (format === 'poster') {
      if (artifact.module !== 'research') return { ok: false, error: 'format-module-mismatch', message: '研究海报仅支持学术研究产物' }
      const r = m5.buildResearchPoster(artifact)
      if (!r.ok) return r
      const html = manual ? stripAi(r.html) : r.html
      atomicWrite(file, html)
      bytes = Buffer.byteLength(html)
      metaVerified = manual
        ? /<meta name="ai-generated" content="false">/.test(html) && !html.includes('本内容由 AI 生成') && !/<script/i.test(html)
        : (/<meta name="ai-generated" content="true">/.test(html) && /<meta name="ai-tool" content="StudyBuddy">/.test(html) && html.includes('本内容由 AI 生成，需人工核对') && !/<script/i.test(html))
      extra = { poster: true, sections: r.sections }
    } else if (format === 'scorm' || format === 'imscc' || format === 'cmi5' || format === 'h5p') {
      const r = format === 'scorm' ? await collab.buildScormPackage(artifact) : format === 'imscc' ? await collab.buildImsccPackage(artifact) : format === 'cmi5' ? await collab.buildCmi5(artifact) : await collab.buildH5p(artifact)
      if (!r.ok) return r
      atomicWrite(file, r.buf)
      bytes = r.buf.length
      const v = format === 'scorm' ? await collab.validateScorm(r.buf) : format === 'imscc' ? await collab.validateImscc(r.buf) : format === 'cmi5' ? await collab.validateCmi5(r.buf) : await collab.validateH5p(r.buf)
      metaVerified = Boolean(v && v.ok)
      extra = { lms: format, validation: v, files: r.files }
    } else if (format === 'qti') {
      const r = collab.buildQti(artifact)
      if (!r.ok) return r
      atomicWrite(file, r.xml)
      bytes = Buffer.byteLength(r.xml)
      const v = collab.validateQti(r.xml)
      metaVerified = Boolean(v.ok)
      extra = { lms: 'qti', validation: v, items: r.items }
    } else if (format === 'xapi') {
      const r = collab.buildXapi(artifact)
      if (!r.ok) return r
      const content = JSON.stringify({ statements: r.statements, aiLabel: r.aiLabel }, null, 2)
      atomicWrite(file, content)
      bytes = Buffer.byteLength(content)
      const v = collab.validateXapi(r.statements)
      metaVerified = Boolean(v.ok)
      extra = { lms: 'xapi', validation: v, statements: r.statements.length }
    } else if (format === 'caliper') {
      const r = collab.buildCaliper(artifact)
      if (!r.ok) return r
      const content = JSON.stringify({ events: r.events, aiLabel: r.aiLabel }, null, 2)
      atomicWrite(file, content)
      bytes = Buffer.byteLength(content)
      const v = collab.validateCaliper(r.events)
      metaVerified = Boolean(v.ok)
      extra = { lms: 'caliper', validation: v, events: r.events.length }
    }
  } else if (format === 'opml') {
    if (artifact.module !== 'outline') return { ok: false, error: 'format-module-mismatch', message: 'OPML 仅支持知识导图产物' }
    const opml = require('../experts/outline-p1').renderOutlineOpml(artifact)
    if (!opml.ok) return opml
    atomicWrite(file, opml.content)
    bytes = Buffer.byteLength(opml.content)
    metaVerified = manual
      ? !opml.content.includes('AI-Generated: true') && !opml.content.includes('本内容由 AI 生成') && opml.content.includes('<opml version="2.0">')
      : (opml.content.includes('AI-Generated: true') && opml.content.includes('AI-Tool: StudyBuddy') && opml.content.includes('本内容由 AI 生成，需人工核对') && opml.content.includes('<opml version="2.0">'))
  } else if (format === 'json') {
    const content = renderData.renderArtifactJson(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? /"aiGenerated": false/.test(content) && !content.includes('本内容由 AI 生成') && !/"aiTool"/.test(content)
      : (/"aiGenerated": true/.test(content) && content.includes('"aiTool": "StudyBuddy"') && content.includes('本内容由 AI 生成，需人工核对'))
  } else if (format === 'ics') {
    if (artifact.module !== 'advice') return { ok: false, error: 'format-module-mismatch', message: 'iCal 仅支持学习建议（学习计划）产物' }
    const plan = artifact.doc && artifact.doc.studyPlan
    const r = require('../experts/studyplan').planToIcs(plan || {}, { label: manual ? '' : meta.label })
    if (!r.ok) return r
    const content = manual ? String(r.content || '').replace(/X-AI-GENERATED:TRUE/gi, 'X-AI-GENERATED:FALSE').replace(/本内容由 AI 生成，需人工核对/g, '') : r.content
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? (content.includes('BEGIN:VCALENDAR') && !content.includes('X-AI-GENERATED:TRUE') && !content.includes('本内容由 AI 生成'))
      : (content.includes('BEGIN:VCALENDAR') && content.includes('X-AI-GENERATED:TRUE') && content.includes('本内容由 AI 生成，需人工核对'))
    extra = { events: r.events }
  } else if (format === 'quizlet-csv') {
    const content = renderData.renderQuizletCsv(artifact)
    atomicWrite(file, content)
    bytes = Buffer.byteLength(content)
    metaVerified = manual
      ? !content.includes('AI-Generated: true') && !content.includes('本内容由 AI 生成') && content.includes('Term,Definition')
      : (content.includes('AI-Generated: true') && content.includes('AI-Tool: StudyBuddy') && content.includes('本内容由 AI 生成，需人工核对') && content.includes('Term,Definition'))
  } else if (format === 'plan-pdf') {
    if (artifact.module !== 'advice') return { ok: false, error: 'format-module-mismatch', message: '学习计划 PDF 仅支持学习建议产物' }
    if (typeof deps.renderPdf !== 'function') return { ok: false, error: 'renderer-unavailable', message: 'PDF 渲染器不可用（需在主进程导出）' }
    const hp = renderData.renderPlanPdfHtml(artifact)
    if (!hp.ok) return hp
    const raw = await deps.renderPdf({ html: hp.html, title: artifact.title })
    if (!raw || !Buffer.isBuffer(raw)) return { ok: false, error: 'pdf-render-failed', message: 'PDF 渲染失败' }
    const buf = manual ? raw : aiLabel.appendPdfMetadata(raw, meta)
    atomicWrite(file, buf)
    bytes = buf.length
    const chk = aiLabel.readPdfAiLabel(buf)
    metaVerified = manual ? !chk.hasInfoAi : (chk.hasInfoAi && chk.hasInfoTool && chk.hasXmp)
    extra = { pdfLabel: chk, planPdf: true }
  }

  const rec = {
    id: 'exp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    artifactId,
    projectId,
    version,
    format,
    path: file,
    bytes,
    createdAt: Date.now(),
    aiLabeled: !manual,
    metaVerified,
    ...extra,
  }
  appendRecord(rec, deps)
  return { ok: true, record: rec, file, bytes, format, aiLabeled: !manual, metaVerified, version, aiLabel: manual ? '手动创建' : meta.label }
}

function listExports(deps) {
  const records = readRecords(deps).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return { ok: true, records }
}

module.exports = {
  FORMATS,
  EXT,
  M5_SUFFIX,
  exportFileName,
  exportsDir,
  recordsFile,
  embedPngText,
  readPngText,
  buildDeckSpec,
  runExport,
  listExports,
}
