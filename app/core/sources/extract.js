'use strict'

// 素材文本抽取适配器（M1 / 计划 1.2）：纯函数、零外部依赖。
// 覆盖：HTML / Markdown / TXT / DOCX / PPTX / PDF（文本层朴素抽取，扫描件需 OCR）。

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const VENDOR_DIR = path.join(__dirname, '..', '..', 'vendor', 'pptx')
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

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' } })
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)) } catch { return '' } })
    .replace(/&amp;/g, '&')
}

function collapse(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function htmlToText(html) {
  let s = String(html || '')
  s = s.replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  s = s.replace(/<(br|hr)\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
  s = s.replace(/<li\b[^>]*>/gi, '- ')
  s = s.replace(/<[^>]+>/g, '')
  return collapse(decodeEntities(s))
}

function xmlDecode(s) {
  return decodeEntities(String(s || ''))
}

async function docxText(buf) {
  const zip = await getJSZip().loadAsync(buf)
  const file = zip.file('word/document.xml')
  if (!file) return { ok: false, reason: 'no-document-xml', text: '' }
  const xml = await file.async('string')
  const paras = xml.split(/<\/w:p>/i)
  const lines = []
  for (const p of paras) {
    const parts = []
    const re = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gi
    let m
    while ((m = re.exec(p))) parts.push(xmlDecode(m[1]))
    if (/<w:tab\b/i.test(p)) parts.push('\t')
    const line = parts.join('').trim()
    if (line) lines.push(line)
  }
  return { ok: true, text: collapse(lines.join('\n')), pages: 0 }
}

async function pptxText(buf) {
  const zip = await getJSZip().loadAsync(buf)
  const names = Object.keys(zip.files || {})
  const slides = names
    .map((n) => {
      const m = n.match(/^ppt\/slides\/slide(\d+)\.xml$/i)
      return m ? { name: n, no: parseInt(m[1], 10) || 0 } : null
    })
    .filter(Boolean)
    .sort((a, b) => a.no - b.no)
  if (!slides.length) return { ok: false, reason: 'no-slides', text: '' }
  const out = []
  for (const s of slides) {
    const xml = await zip.file(s.name).async('string')
    const parts = []
    const re = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/gi
    let m
    while ((m = re.exec(xml))) parts.push(xmlDecode(m[1]))
    const line = collapse(parts.join('\n'))
    if (line) out.push(`## 第 ${s.no} 页\n${line}`)
  }
  return { ok: out.length > 0, reason: out.length ? '' : 'empty', text: out.join('\n\n'), pages: slides.length }
}

// ---------- PDF 文本层朴素抽取 ----------
// 仅处理常见未加密 PDF：解压 FlateDecode 流后解析 BT/ET 内的 Tj/TJ 字面量与十六进制串；
// 复杂 CID 字体 / 扫描件无法可靠抽取时返回 ok:false（由上层标注需 OCR），不伪造内容。

function pdfDecodeString(raw) {
  let s = String(raw || '')
  s = s.replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c] || c))
  s = s.replace(/\\([0-7]{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
  return s
}

function pdfHexToString(hex) {
  const clean = String(hex || '').replace(/[^0-9a-f]/gi, '')
  if (!clean) return ''
  if (clean.length >= 4 && /^feff/i.test(clean)) {
    const bytes = []
    for (let i = 4; i + 3 < clean.length; i += 4) bytes.push(parseInt(clean.slice(i, i + 4), 16))
    return String.fromCharCode(...bytes)
  }
  const bytes = []
  for (let i = 0; i + 1 < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16))
  return Buffer.from(bytes).toString('latin1')
}

function extractTextOps(content) {
  const out = []
  // 字面量字符串 ( ... ) Tj 或 TJ 数组
  let i = 0
  const n = content.length
  const chunks = []
  while (i < n) {
    const c = content[i]
    if (c === '(') {
      let depth = 1
      let j = i + 1
      let raw = ''
      while (j < n && depth > 0) {
        const ch = content[j]
        if (ch === '\\') { raw += ch + (content[j + 1] || ''); j += 2; continue }
        if (ch === '(') depth++
        else if (ch === ')') { depth--; if (depth === 0) { j++; break } }
        raw += ch
        j++
      }
      const after = content.slice(j, j + 40)
      if (/\b(Tj|TJ|'|")\b/.test(after)) chunks.push(pdfDecodeString(raw))
      i = j
      continue
    }
    if (c === '<' && content[i + 1] !== '<') {
      const j = content.indexOf('>', i + 1)
      if (j > i) {
        const hex = content.slice(i + 1, j)
        const after = content.slice(j + 1, j + 40)
        if (/^[0-9a-fA-F\s]+$/.test(hex) && /\b(Tj|TJ|'|")\b/.test(after)) chunks.push(pdfHexToString(hex))
        i = j + 1
        continue
      }
    }
    if (c === 'T' && content.slice(i, i + 2) === 'T*') { chunks.push('\n'); i += 2; continue }
    if (c === 'E' && content.slice(i, i + 2) === 'ET') { chunks.push('\n'); i += 2; continue }
    i++
  }
  out.push(chunks.join(''))
  return out.join('\n')
}

function pdfText(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '')
  if (src.slice(0, 5).toString('latin1') !== '%PDF-') return { ok: false, reason: 'not-pdf', text: '', pages: 0 }
  const latin = src.toString('latin1')
  let pages = 0
  try { pages = (latin.match(/\/Type\s*\/Page\b/g) || []).length } catch {}
  const streams = []
  const re = /stream\r?\n/g
  let m
  while ((m = re.exec(latin))) {
    const start = m.index + m[0].length
    const end = latin.indexOf('endstream', start)
    if (end < 0) break
    const raw = src.slice(start, end)
    let text = null
    try { text = zlib.inflateSync(raw).toString('latin1') } catch {}
    if (text === null) {
      try { text = zlib.inflateRawSync(raw).toString('latin1') } catch {}
    }
    if (text === null) {
      const s = raw.toString('latin1')
      if (/\bTj\b|\bTJ\b/.test(s)) text = s
    }
    if (text && /\bBT\b/.test(text) && (/\bTj\b|\bTJ\b/.test(text))) streams.push(text)
    re.lastIndex = end + 9
  }
  let text = ''
  for (const st of streams) text += extractTextOps(st) + '\n'
  text = collapse(text)
  const printable = text.replace(/\s/g, '')
  if (printable.length < 20) {
    return { ok: false, reason: 'no-text-layer', text: '', pages, note: 'PDF 文本层为空或为扫描件，需要 OCR（本地 OCR 未安装）' }
  }
  return { ok: true, text, pages }
}

module.exports = {
  htmlToText,
  docxText,
  pptxText,
  pdfText,
  collapse,
  decodeEntities,
}
