'use strict'

// 电子书正文提取：TXT / HTML / EPUB → 统一纯文本（Markdown 风格标题）。
// 所有输出都当作不可信资料数据；不做任何 HTML 渲染，仅生成纯文本。

const { openZip } = require('./zip')

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = parseInt(h, 16)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = Number(d)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''
    })
}

function cleanText(s) {
  return String(s || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function htmlToText(html, opts = {}) {
  let s = String(html || '')
  // 去脚本、样式、导航噪音
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<(script|style|noscript|svg|canvas|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  s = s.replace(/<(nav|header|footer)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  // 标题保留层级
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, lv, inner) => {
    const text = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    if (!text) return '\n'
    const marks = '#'.repeat(Math.max(1, Math.min(4, Number(lv))))
    return `\n\n${marks} ${text}\n\n`
  })
  // 段落/换行
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|section|article|li|tr|blockquote|pre|table|ul|ol)\s*>/gi, '\n')
  s = s.replace(/<li\b[^>]*>/gi, '\n- ')
  s = s.replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  let out = cleanText(s)
  if (opts.maxChars && out.length > opts.maxChars) out = out.slice(0, opts.maxChars)
  return out
}

function decodeBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '')
  // 简单识别 UTF-16 BOM；其余按 UTF-8 解码（非法字节替换，不让整本失败）
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return b.slice(2).toString('utf16le')
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    const swapped = Buffer.from(b.slice(2))
    for (let i = 0; i + 1 < swapped.length; i += 2) { const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t }
    return swapped.toString('utf16le')
  }
  return b.toString('utf8')
}

function extractTxt(buf, opts = {}) {
  let text = cleanText(decodeBuffer(buf))
  if (!text) return { ok: false, error: 'empty-text', message: '文本内容为空' }
  const max = Math.max(1000, Number(opts.maxChars) || 3000000)
  const truncated = text.length > max
  if (truncated) text = text.slice(0, max)
  return { ok: true, format: 'txt', text, chars: text.length, truncated }
}

function extractHtml(buf, opts = {}) {
  let text = htmlToText(decodeBuffer(buf), { maxChars: Number(opts.maxChars) || 3000000 })
  if (!text) return { ok: false, error: 'empty-text', message: '网页正文为空' }
  return { ok: true, format: 'html', text, chars: text.length, truncated: false }
}

function xmlAttr(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*"([^"]*)"|${name}\\s*=\\s*'([^']*)'`, 'i')
  const m = re.exec(String(tag || ''))
  return m ? (m[1] !== undefined ? m[1] : m[2]) : ''
}

function extractEpub(buf, opts = {}) {
  let zip
  try { zip = openZip(buf, { maxEntryBytes: Number(opts.maxEntryBytes) || 30 * 1024 * 1024 }) } catch (e) {
    return { ok: false, error: 'invalid-epub', message: '不是有效的 EPUB 文件（ZIP 解析失败）' }
  }
  if (zip.has('META-INF/encryption.xml')) {
    const enc = zip.read('META-INF/encryption.xml')
    if (enc && /<EncryptedData|<EncryptionMethod/i.test(enc.toString('utf8'))) {
      return { ok: false, error: 'drm-protected', message: '此格式受保护（DRM/加密），无法提取文本' }
    }
  }
  const container = zip.read('META-INF/container.xml')
  if (!container) return { ok: false, error: 'invalid-epub', message: 'EPUB 缺少 META-INF/container.xml' }
  const cText = container.toString('utf8')
  const rootTag = (/<rootfile\b[^>]*>/i.exec(cText) || [])[0] || ''
  let opfPath = xmlAttr(rootTag, 'full-path')
  if (!opfPath) return { ok: false, error: 'invalid-epub', message: 'EPUB 未声明 OPF 路径' }
  opfPath = opfPath.replace(/^\/+/, '')
  const opfBuf = zip.read(opfPath)
  if (!opfBuf) return { ok: false, error: 'invalid-epub', message: 'EPUB 缺少 OPF 文件' }
  const opf = opfBuf.toString('utf8')
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  // manifest：id -> href/media-type
  const manifest = new Map()
  const itemRe = /<item\b[^>]*>/gi
  let m
  while ((m = itemRe.exec(opf))) {
    const tag = m[0]
    const id = xmlAttr(tag, 'id')
    const href = xmlAttr(tag, 'href')
    const media = xmlAttr(tag, 'media-type')
    if (id && href) manifest.set(id, { href, media })
  }
  const spine = []
  const spineRe = /<itemref\b[^>]*>/gi
  while ((m = spineRe.exec(opf))) {
    const idref = xmlAttr(m[0], 'idref')
    if (idref) spine.push(idref)
  }
  const parts = []
  let total = 0
  const max = Math.max(1000, Number(opts.maxChars) || 3000000)
  for (const idref of spine) {
    const item = manifest.get(idref)
    if (!item) continue
    let href = item.href.split('#')[0]
    try { href = decodeURIComponent(href) } catch {}
    const full = href.startsWith('/') ? href.slice(1) : baseDir + href
    let file = null
    try { file = zip.read(full) } catch { file = null }
    if (!file) continue
    const html = file.toString('utf8')
    const text = htmlToText(html, { maxChars: max })
    if (!text) continue
    parts.push(text)
    total += text.length
    if (total >= max) break
  }
  let text = cleanText(parts.join('\n\n'))
  if (!text) return { ok: false, error: 'empty-epub', message: 'EPUB 中没有可提取的正文' }
  const truncated = text.length > max
  if (truncated) text = text.slice(0, max)
  return { ok: true, format: 'epub', text, chars: text.length, truncated }
}

function extractBookText(format, buf, opts = {}) {
  const f = String(format || '').toLowerCase()
  if (f === 'txt' || f === 'text' || f === 'md' || f === 'markdown') return extractTxt(buf, opts)
  if (f === 'html' || f === 'htm') return extractHtml(buf, opts)
  if (f === 'epub') return extractEpub(buf, opts)
  if (f === 'pdf') {
    try {
      const { pdfText } = require('../sources/extract')
      const r = pdfText(buf)
      if (r && r.ok && r.text) {
        const max = Math.max(1000, Number(opts.maxChars) || 3000000)
        let text = cleanText(r.text)
        const truncated = text.length > max
        if (truncated) text = text.slice(0, max)
        return { ok: true, format: 'pdf', text, chars: text.length, truncated, pages: r.pages || 0 }
      }
      return { ok: false, error: (r && r.reason) || 'no-text-layer', message: (r && r.note) || 'PDF 文本层为空，扫描件需本地 OCR（可选辅助，未安装时置灰）' }
    } catch (e) {
      return { ok: false, error: 'pdf-parse-failed', message: String((e && e.message) || e) }
    }
  }
  return { ok: false, error: 'format-unsupported', message: `不支持的格式：${f || '未知'}` }
}

module.exports = { htmlToText, cleanText, decodeEntities, extractTxt, extractHtml, extractEpub, extractBookText, decodeBuffer }
