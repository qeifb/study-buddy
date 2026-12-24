'use strict'

// 书籍 P1：EPUB/PDF/FB2/CBZ/MOBI 结构解析（目录/封面/脚注/分页）、净化渲染、阅读器状态（进度/书签/高亮/批注/生词/设置）
const fs = require('node:fs')
const path = require('node:path')
const store = require('./store')
const { openZip } = require('./zip')
const { htmlToText, cleanText, decodeBuffer } = require('./extract')

const STRUCT_VERSION = 1
const IMG_RE = /\.(jpe?g|png|gif|webp|bmp|svg)$/i

function xmlAttr(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*"([^"]*)"|${name}\\s*=\\s*'([^']*)'`, 'i')
  const m = re.exec(String(tag || ''))
  return m ? (m[1] !== undefined ? m[1] : m[2]) : ''
}
function decodeEnt(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
}

// ---------- 结构解析 ----------

function parseEpubStructure(buf, opts) {
  let zip
  try { zip = openZip(buf, { maxEntryBytes: Number(opts && opts.maxEntryBytes) || 30 * 1024 * 1024 }) } catch { return { ok: false, error: 'invalid-epub', message: '不是有效的 EPUB 文件' } }
  if (zip.has('META-INF/encryption.xml')) {
    const enc = zip.read('META-INF/encryption.xml')
    if (enc && /<EncryptedData|<EncryptionMethod/i.test(enc.toString('utf8'))) return { ok: false, error: 'drm-protected', message: '此 EPUB 受 DRM/加密保护，无法解析' }
  }
  const container = zip.read('META-INF/container.xml')
  if (!container) return { ok: false, error: 'invalid-epub', message: 'EPUB 缺少 container.xml' }
  const rootTag = (/<rootfile\b[^>]*>/i.exec(container.toString('utf8')) || [])[0] || ''
  let opfPath = xmlAttr(rootTag, 'full-path').replace(/^\/+/, '')
  const opfBuf = opfPath ? zip.read(opfPath) : null
  if (!opfBuf) return { ok: false, error: 'invalid-epub', message: 'EPUB 缺少 OPF 文件' }
  const opf = opfBuf.toString('utf8')
  const baseDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const resolveHref = (href) => {
    let h = String(href || '').split('#')[0]
    try { h = decodeURIComponent(h) } catch {}
    return h.startsWith('/') ? h.slice(1) : baseDir + h
  }
  const manifest = new Map()
  let coverHref = ''
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const tag = m[0]
    const id = xmlAttr(tag, 'id')
    const href = xmlAttr(tag, 'href')
    if (!id || !href) continue
    manifest.set(id, { href, media: xmlAttr(tag, 'media-type'), props: xmlAttr(tag, 'properties') })
    if (/cover-image/i.test(xmlAttr(tag, 'properties'))) coverHref = resolveHref(href)
  }
  const coverMeta = /<meta\b[^>]*name\s*=\s*["']cover["'][^>]*>/i.exec(opf)
  if (!coverHref && coverMeta) {
    const cid = xmlAttr(coverMeta[0], 'content')
    if (manifest.has(cid)) coverHref = resolveHref(manifest.get(cid).href)
  }
  const spine = []
  for (const m of opf.matchAll(/<itemref\b[^>]*>/gi)) {
    const idref = xmlAttr(m[0], 'idref')
    if (idref) spine.push(idref)
  }
  const metaTitle = decodeEnt((/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opf) || [])[1] || '').trim()
  const metaAuthor = decodeEnt((/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opf) || [])[1] || '').trim()
  const metaLang = ((/<dc:language[^>]*>([\s\S]*?)<\/dc:language>/i.exec(opf) || [])[1] || '').trim()
  // 目录：EPUB3 nav 或 NCX
  const toc = []
  let navHref = ''
  for (const [, item] of manifest) if (/nav/i.test(item.props || '')) navHref = resolveHref(item.href)
  if (navHref) {
    const navBuf = zip.read(navHref)
    if (navBuf) {
      const navHtml = navBuf.toString('utf8')
      for (const m of navHtml.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const label = htmlToText(m[2]).replace(/\s+/g, ' ').trim()
        if (label) toc.push({ label: label.slice(0, 160), href: m[1].split('#')[0], fragment: (m[1].split('#')[1] || '') })
      }
    }
  }
  if (!toc.length) {
    let ncxHref = ''
    for (const [, item] of manifest) if (/ncx/i.test(item.media || '')) ncxHref = resolveHref(item.href)
    if (ncxHref) {
      const ncxBuf = zip.read(ncxHref)
      if (ncxBuf) {
        for (const m of ncxBuf.toString('utf8').matchAll(/<navPoint\b[^>]*>[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*["']([^"']+)["'][\s\S]*?<\/navPoint>/gi)) {
          const label = decodeEnt(m[1]).replace(/\s+/g, ' ').trim()
          if (label) toc.push({ label: label.slice(0, 160), href: m[2].split('#')[0], fragment: (m[2].split('#')[1] || '') })
        }
      }
    }
  }
  const chapters = []
  const footnotes = []
  let totalChars = 0
  const max = Math.max(1000, Number(opts && opts.maxChars) || 3000000)
  const tocByHref = new Map()
  for (const t of toc) if (!tocByHref.has(t.href)) tocByHref.set(t.href, t.label)
  spine.forEach((idref, i) => {
    const item = manifest.get(idref)
    if (!item) return
    const file = zip.read(resolveHref(item.href))
    if (!file) return
    const rawHtml = file.toString('utf8')
    const text = htmlToText(rawHtml, { maxChars: max })
    if (!text) return
    // 脚注提取（epub:type noteref/footnote/endnote 或 aside.footnote）
    const notes = []
    for (const m of rawHtml.matchAll(/<(aside|div|p|li)\b[^>]*(?:epub:type\s*=\s*["'][^"']*(?:footnote|endnote|note)[^"']*["']|class\s*=\s*["'][^"']*(?:footnote|endnote)[^"']*["'])[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const t = htmlToText(m[2]).replace(/\s+/g, ' ').trim()
      if (t) { const fn = { id: `fn_${i}_${notes.length}`, chapterIndex: chapters.length, text: t.slice(0, 800) }; notes.push(fn); footnotes.push(fn) }
    }
    const firstHeading = (/^#{1,3}\s+(.+)$/m.exec(text) || [])[1] || ''
    const title = String(tocByHref.get(item.href) || firstHeading || `第 ${chapters.length + 1} 章`).slice(0, 160)
    chapters.push({ index: chapters.length, id: String(idref), href: item.href, title, text: text.slice(0, max), chars: text.length, footnotes: notes })
    totalChars += text.length
  })
  let cover = ''
  if (coverHref) {
    try {
      const cb = zip.read(coverHref)
      if (cb && cb.length <= 400 * 1024) {
        const ext = (path.extname(coverHref) || '.jpg').toLowerCase().replace('.', '')
        const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : (ext === 'gif' ? 'image/gif' : 'image/jpeg'))
        cover = `data:${mime};base64,${cb.toString('base64')}`
      }
    } catch {}
  }
  if (!chapters.length) return { ok: false, error: 'empty-epub', message: 'EPUB 中没有可提取的章节' }
  return { ok: true, format: 'epub', title: metaTitle, author: metaAuthor, language: metaLang, toc: toc.length ? toc : chapters.map((c) => ({ label: c.title, href: c.href, fragment: '' })), chapters, footnotes, cover, totalChars }
}

function parseFb2Structure(buf) {
  const raw = decodeBuffer(buf)
  if (!/<FictionBook/i.test(raw)) return { ok: false, error: 'invalid-fb2', message: '不是有效的 FB2 文件' }
  const title = decodeEnt((/<book-title>([\s\S]*?)<\/book-title>/i.exec(raw) || [])[1] || '').trim()
  const author = [decodeEnt((/<first-name>([\s\S]*?)<\/first-name>/i.exec(raw) || [])[1] || ''), decodeEnt((/<last-name>([\s\S]*?)<\/last-name>/i.exec(raw) || [])[1] || '')].filter(Boolean).join(' ').trim()
  const chapters = []
  for (const sec of raw.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/gi)) {
    const body = sec[1]
    const t = decodeEnt((/<title>[\s\S]*?<p>([\s\S]*?)<\/p>/i.exec(body) || [])[1] || '').trim()
    const text = htmlToText(body.replace(/<image\b[^>]*\/?>/gi, ''))
    if (!text) continue
    chapters.push({ index: chapters.length, id: `sec_${chapters.length}`, href: '', title: (t || `第 ${chapters.length + 1} 章`).slice(0, 160), text, chars: text.length, footnotes: [] })
  }
  if (!chapters.length) {
    const body = (/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(raw) || [])[1] || raw
    const text = htmlToText(body)
    if (text) chapters.push({ index: 0, id: 'sec_0', href: '', title: title || '正文', text, chars: text.length, footnotes: [] })
  }
  if (!chapters.length) return { ok: false, error: 'empty-fb2', message: 'FB2 中没有正文' }
  return { ok: true, format: 'fb2', title, author, language: '', toc: chapters.map((c) => ({ label: c.title, href: '', fragment: '' })), chapters, footnotes: [], cover: '', totalChars: chapters.reduce((n, c) => n + c.chars, 0) }
}

function parseCbzStructure(buf) {
  let zip
  try { zip = openZip(buf, { maxEntryBytes: 4 * 1024 * 1024 }) } catch { return { ok: false, error: 'invalid-cbz', message: '不是有效的 CBZ（ZIP）漫画包' } }
  const names = (zip.names ? zip.names() : []).filter((n) => IMG_RE.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  if (!names.length) return { ok: false, error: 'empty-cbz', message: 'CBZ 中没有图片页' }
  const pages = []
  for (const n of names.slice(0, 40)) {
    const b = zip.read(n)
    if (!b || b.length > 1500 * 1024) continue
    const ext = (path.extname(n) || '.jpg').toLowerCase().replace('.', '')
    const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : (ext === 'gif' ? 'image/gif' : 'image/jpeg'))
    pages.push({ name: n, dataUrl: `data:${mime};base64,${b.toString('base64')}` })
  }
  if (!pages.length) return { ok: false, error: 'empty-cbz', message: 'CBZ 图片过大或无法读取' }
  return { ok: true, format: 'cbz', title: path.basename(String(names[0])).slice(0, 60), author: '', language: '', toc: pages.map((p, i) => ({ label: `第 ${i + 1} 页`, href: p.name, fragment: '' })), chapters: [], pages, totalChars: 0 }
}

function palmDocDecompress(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const c = buf[i++]
    if (c >= 0x01 && c <= 0x08) { for (let k = 0; k < c && i < buf.length; k++) out.push(buf[i++]) }
    else if (c < 0x80) out.push(c)
    else if (c >= 0xc0) { out.push(0x20, c ^ 0x80) }
    else {
      if (i >= buf.length) break
      const c2 = buf[i++]
      const dist = ((c << 8) | c2) >> 3
      const len = (c2 & 7) + 3
      if (dist <= 0 || dist > out.length) break
      for (let k = 0; k < len; k++) out.push(out[out.length - dist])
    }
  }
  return Buffer.from(out)
}

// PalmDOC / MOBI（best-effort）：解析记录、解压文本、去 HTML 按标题分章
function parseMobiStructure(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  if (b.length < 100) return { ok: false, error: 'invalid-mobi', message: '不是有效的 MOBI/AZW3 文件' }
  const type = b.toString('latin1', 60, 68)
  if (!/BOOK|TEXt|TPZ/i.test(type)) return { ok: false, error: 'invalid-mobi', message: '不是有效的 MOBI/AZW3 文件（缺少 BOOK 类型标记）' }
  const numRecords = b.readUInt16BE(76)
  if (numRecords < 1 || numRecords > 100000) return { ok: false, error: 'invalid-mobi', message: 'MOBI 记录表异常' }
  const offsets = []
  for (let i = 0; i < numRecords && 78 + i * 8 + 8 <= b.length; i++) offsets.push(b.readUInt32BE(78 + i * 8))
  if (offsets.length < 1) return { ok: false, error: 'invalid-mobi', message: 'MOBI 记录表为空' }
  const rec = (i) => {
    const start = offsets[i]
    const end = i + 1 < offsets.length ? offsets[i + 1] : b.length
    if (start >= b.length || end <= start) return Buffer.alloc(0)
    return b.slice(start, end)
  }
  const r0 = rec(0)
  if (r0.length < 16) return { ok: false, error: 'invalid-mobi', message: 'MOBI 文件头过短' }
  const compression = r0.readUInt16BE(0)
  const textLen = r0.readUInt32BE(4)
  const textRecords = r0.readUInt16BE(8) || Math.max(1, offsets.length - 1)
  let textEncoding = 65001
  const mobiPos = r0.indexOf(Buffer.from('MOBI', 'latin1'), 12)
  if (mobiPos >= 0 && mobiPos + 16 <= r0.length) textEncoding = r0.readUInt32BE(mobiPos + 12)
  const chunks = []
  let total = 0
  for (let i = 1; i <= textRecords && i < offsets.length; i++) {
    let r = rec(i)
    if (!r.length) continue
    if (compression === 2) r = palmDocDecompress(r)
    else if (compression === 1) r = r
    else if (compression === 17480) { /* HUFF/CDIC 不支持：best-effort 失败 */ return { ok: false, error: 'mobi-unsupported-compression', message: '该 MOBI 使用 HUFF/CDIC 压缩，暂不支持解析' } }
    chunks.push(r)
    total += r.length
    if (textLen && total >= textLen) break
  }
  let raw = Buffer.concat(chunks)
  if (textLen && raw.length > textLen) raw = raw.slice(0, textLen)
  const html = textEncoding === 65001 ? raw.toString('utf8') : raw.toString('latin1')
  const text = htmlToText(html)
  if (!text) return { ok: false, error: 'empty-mobi', message: 'MOBI 中没有可提取正文' }
  const chapters = []
  let curTitle = ''
  let curLines = []
  const flush = () => {
    const t = curLines.join('\n').trim()
    if (!t) return
    chapters.push({ index: chapters.length, id: `ch_${chapters.length}`, href: '', title: (curTitle || `第 ${chapters.length + 1} 章`).slice(0, 160), text: t, chars: t.length, footnotes: [] })
    curTitle = ''; curLines = []
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,3}\s+/.test(line)) { flush(); curTitle = line.replace(/^#{1,3}\s+/, '').trim() }
    else curLines.push(line)
  }
  flush()
  if (!chapters.length) chapters.push({ index: 0, id: 'ch_0', href: '', title: '正文', text, chars: text.length, footnotes: [] })
  const title = (text.split(/\r?\n/).find((l) => l.trim()) || 'MOBI 书籍').slice(0, 80)
  return { ok: true, format: 'mobi', title, author: '', language: '', toc: chapters.map((c) => ({ label: c.title, href: '', fragment: '' })), chapters, footnotes: [], cover: '', totalChars: text.length }
}

function parsePdfStructure(buf) {
  try {
    const { pdfText } = require('../sources/extract')
    const r = pdfText(buf)
    if (!r || !r.ok || !r.text) return { ok: false, error: (r && r.reason) || 'no-text-layer', message: (r && r.note) || 'PDF 文本层为空，扫描件需本地 OCR（可选辅助）', needsOcr: true }
    const pagesRaw = String(r.text).split(/\f/)
    const pages = pagesRaw.map((t, i) => ({ page: i + 1, text: cleanText(t) })).filter((p) => p.text)
    if (!pages.length) return { ok: false, error: 'no-text-layer', message: 'PDF 文本层为空，扫描件需本地 OCR', needsOcr: true }
    const chapters = pages.map((p, i) => ({ index: i, id: `p_${p.page}`, href: '', title: `第 ${p.page} 页`, text: p.text, chars: p.text.length, footnotes: [], page: p.page }))
    return { ok: true, format: 'pdf', title: '', author: '', language: '', toc: pages.map((p) => ({ label: `第 ${p.page} 页`, href: '', fragment: '' })), chapters, pages: pages.map((p) => p.page), footnotes: [], cover: '', totalChars: pages.reduce((n, p) => n + p.text.length, 0), hasTextLayer: true }
  } catch (e) {
    return { ok: false, error: 'pdf-parse-failed', message: String((e && e.message) || e), needsOcr: true }
  }
}

function parseBookStructure(format, buf, opts) {
  const f = String(format || '').toLowerCase()
  if (f === 'epub') return parseEpubStructure(buf, opts)
  if (f === 'pdf') return parsePdfStructure(buf, opts)
  if (f === 'fb2') return parseFb2Structure(buf, opts)
  if (f === 'cbz') return parseCbzStructure(buf, opts)
  if (f === 'mobi' || f === 'azw3') return parseMobiStructure(buf, opts)
  return { ok: false, error: 'format-unsupported', message: `不支持的解析格式：${f || '未知'}` }
}

function structureFile(key, deps) {
  return path.join(store.bookDir(key, deps), 'structure.json')
}

function buildStructureFromContent(key, deps) {
  const b = store.readBook(key, deps)
  if (!b || !b.ok) return { ok: false, error: 'not-found', message: '书籍不存在或未下载' }
  const text = b.text || ''
  const chapters = []
  let cur = { title: '', lines: [] }
  const flush = () => {
    const t = cur.lines.join('\n').trim()
    if (t) chapters.push({ index: chapters.length, id: `c_${chapters.length}`, href: '', title: (cur.title || `第 ${chapters.length + 1} 章`).slice(0, 160), text: t, chars: t.length, footnotes: [] })
    cur = { title: '', lines: [] }
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,3}\s+/.test(line)) { flush(); cur.title = line.replace(/^#{1,3}\s+/, '').trim() }
    cur.lines.push(line)
  }
  flush()
  if (!chapters.length) chapters.push({ index: 0, id: 'c_0', href: '', title: b.meta.title || '正文', text, chars: text.length, footnotes: [] })
  return { ok: true, format: String(b.meta.chosenFormat || 'txt'), title: b.meta.title || key, author: (b.meta.authors || [])[0] || '', language: b.meta.language || '', toc: chapters.map((c) => ({ label: c.title, href: '', fragment: '' })), chapters, footnotes: [], cover: '', totalChars: text.length, fromContent: true }
}

function ensureStructure(key, deps, opts) {
  const force = Boolean(opts && opts.force)
  const k = store.safeKey(key)
  if (!store.exists(k, deps)) return { ok: false, error: 'not-found', message: '这本书还没有下载，无法阅读' }
  const sf = structureFile(k, deps)
  if (!force) {
    try {
      const j = JSON.parse(fs.readFileSync(sf, 'utf8'))
      if (j && j.ok && Array.isArray(j.chapters)) return { ...j, cached: true }
    } catch {}
  }
  const book = store.readBook(k, deps)
  const dir = book.dir
  let original = ''
  try { original = fs.readdirSync(dir).find((f) => f.startsWith('original.')) || '' } catch {}
  let st = null
  if (original) {
    try {
      const fmt = original.slice('original.'.length).toLowerCase()
      const parsed = parseBookStructure(fmt, fs.readFileSync(path.join(dir, original)))
      if (parsed && parsed.ok) st = parsed
      else st = { ...buildStructureFromContent(k, deps), parseWarning: parsed ? (parsed.message || parsed.error) : 'parse-failed' }
    } catch (e) {
      st = { ...buildStructureFromContent(k, deps), parseWarning: String((e && e.message) || e) }
    }
  } else {
    st = buildStructureFromContent(k, deps)
  }
  if (st && st.ok) {
    st.key = k
    st.version = STRUCT_VERSION
    st.parsedAt = Date.now()
    st.title = st.title || book.meta.title || k
    st.author = st.author || (book.meta.authors || [])[0] || ''
    try { store.writeFileAtomic(sf, JSON.stringify(st)) } catch {}
  }
  return st
}

function getToc(key, deps, opts) {
  const st = ensureStructure(key, deps, opts)
  if (!st.ok) return st
  return {
    ok: true, key: st.key, format: st.format, title: st.title, author: st.author, language: st.language,
    toc: (st.chapters || []).map((c) => ({ index: c.index, title: c.title, chars: c.chars, footnotes: (c.footnotes || []).length, page: c.page || null })),
    nav: st.toc || [], footnotes: st.footnotes || [], pages: Array.isArray(st.pages) ? st.pages.length : 0,
    hasCover: Boolean(st.cover), cover: st.cover || '', totalChars: st.totalChars || 0, parseWarning: st.parseWarning || '', cached: Boolean(st.cached),
  }
}

function escHtml(s) {
  return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// 净化阅读器 HTML：仅允许安全标签与安全属性，去脚本/外链/事件
function sanitizeReaderHtml(html) {
  let s = String(html || '')
  s = s.replace(/<!--[\s\S]*?-->/g, '')
  s = s.replace(/<(script|style|iframe|object|embed|link|meta|base|form|input|button|svg|math|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
  s = s.replace(/<(script|style|iframe|object|embed|link|meta|base|form|input|button|svg|math|template)\b[^>]*\/?>/gi, '')
  const allowed = new Set(['p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'em', 'strong', 'b', 'i', 'u', 'sup', 'sub', 'code', 'pre', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'hr', 'span', 'div', 'section', 'article', 'aside', 'figure', 'figcaption', 'img', 'a'])
  s = s.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (m, tagRaw, attrsRaw) => {
    const tag = tagRaw.toLowerCase()
    if (!allowed.has(tag)) return ''
    const closing = m.startsWith('</')
    if (closing) return `</${tag}>`
    const safe = []
    const attrs = String(attrsRaw || '')
    for (const am of attrs.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const name = am[1].toLowerCase()
      const val = am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : (am[5] || ''))
      if (/^on/i.test(name)) continue
      if (name === 'href') { if (/^#[\w-]*$/.test(val)) safe.push(`href="${escHtml(val)}"`) ; continue }
      if (name === 'src') { if (tag === 'img' && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(val)) safe.push(`src="${escHtml(val)}"`); continue }
      if (name === 'alt' || name === 'title' || name === 'id' || name === 'colspan' || name === 'rowspan' || name === 'class') safe.push(`${name}="${escHtml(val).slice(0, 200)}"`)
    }
    if (tag === 'img' && !safe.some((a) => a.startsWith('src='))) return ''
    return `<${tag}${safe.length ? ' ' + safe.join(' ') : ''}>`
  })
  s = s.replace(/javascript\s*:/gi, '').replace(/data:text\/html/gi, '')
  return s
}

function renderChapterHtml(chapter) {
  const text = String((chapter && chapter.text) || '')
  const lines = text.split(/\r?\n/)
  const parts = []
  let para = []
  let list = null
  const flushPara = () => { if (para.length) { parts.push(`<p>${para.map(escHtml).join('<br>')}</p>`); para = [] } }
  const flushList = () => { if (list) { parts.push(`<${list.tag}>${list.items.map((x) => `<li>${escHtml(x)}</li>`).join('')}</${list.tag}>`); list = null } }
  for (const line of lines) {
    const t = line.trim()
    const h = /^(#{1,4})\s+(.+)$/.exec(t)
    if (h) { flushPara(); flushList(); const lv = Math.max(1, Math.min(4, h[1].length)); parts.push(`<h${lv}>${escHtml(h[2])}</h${lv}>`); continue }
    if (/^[-*•]\s+/.test(t)) { flushPara(); if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] } } list.items.push(t.replace(/^[-*•]\s+/, '')); continue }
    if (/^\d+[.、)]\s+/.test(t)) { flushPara(); if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] } } list.items.push(t.replace(/^\d+[.、)]\s+/, '')); continue }
    if (!t) { flushPara(); flushList(); continue }
    para.push(t)
  }
  flushPara(); flushList()
  if (Array.isArray(chapter.footnotes) && chapter.footnotes.length) {
    parts.push(`<aside class="footnotes"><h4>脚注</h4><ol>${chapter.footnotes.map((f) => `<li>${escHtml(f.text)}</li>`).join('')}</ol></aside>`)
  }
  return sanitizeReaderHtml(parts.join('\n'))
}

function getChapter(key, index, deps) {
  const st = ensureStructure(key, deps)
  if (!st.ok) return st
  if (Array.isArray(st.pages) && st.pages.length && st.pages[0].dataUrl && !st.chapters.length) {
    const i = Math.max(0, Math.min(st.pages.length - 1, Number(index) || 0))
    const p = st.pages[i]
    return { ok: true, key: st.key, format: st.format, index: i, total: st.pages.length, title: `第 ${i + 1} 页`, html: `<img src="${p.dataUrl}" alt="第 ${i + 1} 页">`, text: '', footnotes: [], page: i + 1, percent: Math.round(((i + 1) / st.pages.length) * 100) / 100 }
  }
  const chapters = st.chapters || []
  if (!chapters.length) return { ok: false, error: 'empty-book', message: '这本书没有可阅读的章节' }
  const i = Math.max(0, Math.min(chapters.length - 1, Number(index) || 0))
  const ch = chapters[i]
  return {
    ok: true, key: st.key, format: st.format, index: i, total: chapters.length, title: ch.title, text: ch.text, html: renderChapterHtml(ch),
    footnotes: ch.footnotes || [], page: ch.page || null, chars: ch.chars || String(ch.text || '').length,
    percent: Math.round(((i + 1) / chapters.length) * 100) / 100,
  }
}

// ---------- 阅读器状态 ----------

function readerDir(deps) { return path.join(store.booksRoot(deps), 'reader') }
function readerFile(key, deps) { return path.join(readerDir(deps), `${store.safeKey(key)}.json`) }

function defaultReaderState(key) {
  return {
    schemaVersion: 1, key, progress: { chapterIndex: 0, scrollRatio: 0, percent: 0 },
    bookmarks: [], highlights: [], notes: [], vocab: [],
    settings: { fontSize: 18, theme: 'light', columns: 1, fontFamily: 'system-ui' },
    stats: { readSeconds: 0, chaptersRead: [], lastReadAt: null, updatedAt: null },
  }
}

function normalizeReaderState(raw, key) {
  const d = defaultReaderState(key)
  const x = raw && typeof raw === 'object' ? raw : {}
  const prog = x.progress && typeof x.progress === 'object' ? x.progress : {}
  const st = x.settings && typeof x.settings === 'object' ? x.settings : {}
  const stats = x.stats && typeof x.stats === 'object' ? x.stats : {}
  return {
    schemaVersion: 1, key: String(key),
    progress: { chapterIndex: Math.max(0, Number(prog.chapterIndex) || 0), scrollRatio: Math.max(0, Math.min(1, Number(prog.scrollRatio) || 0)), percent: Math.max(0, Math.min(1, Number(prog.percent) || 0)) },
    bookmarks: (Array.isArray(x.bookmarks) ? x.bookmarks : []).map((b) => ({ id: String((b && b.id) || `bm_${Date.now()}`), chapterIndex: Number(b && b.chapterIndex) || 0, title: String((b && b.title) || '').slice(0, 120), note: String((b && b.note) || '').slice(0, 300), createdAt: Number(b && b.createdAt) || Date.now() })).slice(0, 200),
    highlights: (Array.isArray(x.highlights) ? x.highlights : []).map((h) => ({ id: String((h && h.id) || `hl_${Date.now()}`), chapterIndex: Number(h && h.chapterIndex) || 0, quote: String((h && h.quote) || '').slice(0, 1000), note: String((h && h.note) || '').slice(0, 1000), color: String((h && h.color) || 'yellow').slice(0, 20), createdAt: Number(h && h.createdAt) || Date.now() })).slice(0, 500),
    notes: (Array.isArray(x.notes) ? x.notes : []).map((n) => ({ id: String((n && n.id) || `nt_${Date.now()}`), chapterIndex: Number(n && n.chapterIndex) || 0, text: String((n && n.text) || '').slice(0, 2000), createdAt: Number(n && n.createdAt) || Date.now() })).slice(0, 500),
    vocab: (Array.isArray(x.vocab) ? x.vocab : []).map((v) => ({ id: String((v && v.id) || `vw_${Date.now()}`), word: String((v && v.word) || '').slice(0, 80), meaning: String((v && v.meaning) || '').slice(0, 300), context: String((v && v.context) || '').slice(0, 300), chapterIndex: Number(v && v.chapterIndex) || 0, createdAt: Number(v && v.createdAt) || Date.now() })).filter((v) => v.word).slice(0, 500),
    settings: { fontSize: Math.max(12, Math.min(36, Number(st.fontSize) || 18)), theme: ['light', 'sepia', 'dark'].includes(st.theme) ? st.theme : 'light', columns: [1, 2].includes(Number(st.columns)) ? Number(st.columns) : 1, fontFamily: String(st.fontFamily || 'system-ui').slice(0, 60) },
    stats: { readSeconds: Math.max(0, Number(stats.readSeconds) || 0), chaptersRead: Array.isArray(stats.chaptersRead) ? Array.from(new Set(stats.chaptersRead.map(Number).filter((n) => n >= 0))).slice(0, 500) : [], lastReadAt: Number(stats.lastReadAt) || null, updatedAt: Number(stats.updatedAt) || null },
  }
}

function getReaderState(key, deps) {
  const k = store.safeKey(key)
  if (!store.exists(k, deps)) return { ok: false, error: 'not-found', message: '书籍不存在或未下载' }
  try {
    const raw = JSON.parse(fs.readFileSync(readerFile(k, deps), 'utf8'))
    return { ok: true, state: normalizeReaderState(raw, k) }
  } catch {
    return { ok: true, state: defaultReaderState(k) }
  }
}

function updateReaderState(key, patch, deps) {
  const k = store.safeKey(key)
  const cur = getReaderState(k, deps)
  if (!cur.ok) return cur
  const state = JSON.parse(JSON.stringify(cur.state))
  const p = patch && typeof patch === 'object' ? patch : {}
  const now = Date.now()
  const action = String(p.action || 'progress')
  if (action === 'progress') {
    const c = p.chapterIndex !== undefined ? Math.max(0, Number(p.chapterIndex) || 0) : state.progress.chapterIndex
    state.progress = { chapterIndex: c, scrollRatio: Math.max(0, Math.min(1, Number(p.scrollRatio) || 0)), percent: Math.max(0, Math.min(1, Number(p.percent) || 0)) }
    state.stats.lastReadAt = now
    if (p.chapterIndex !== undefined && !state.stats.chaptersRead.includes(c)) state.stats.chaptersRead.push(c)
    if (p.readSeconds) state.stats.readSeconds += Math.max(0, Number(p.readSeconds) || 0)
  } else if (action === 'bookmark') {
    const b = { id: `bm_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, chapterIndex: Math.max(0, Number(p.chapterIndex) || 0), title: String(p.title || '').slice(0, 120), note: String(p.note || '').slice(0, 300), createdAt: now }
    state.bookmarks.push(b)
  } else if (action === 'removeBookmark') {
    state.bookmarks = state.bookmarks.filter((b) => b.id !== String(p.id || ''))
  } else if (action === 'highlight') {
    const quote = String(p.quote || '').trim().slice(0, 1000)
    if (!quote) return { ok: false, error: 'quote-required', message: '高亮内容不能为空' }
    const h = { id: `hl_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, chapterIndex: Math.max(0, Number(p.chapterIndex) || 0), quote, note: String(p.note || '').slice(0, 1000), color: String(p.color || 'yellow').slice(0, 20), createdAt: now }
    state.highlights.push(h)
  } else if (action === 'removeHighlight') {
    state.highlights = state.highlights.filter((h) => h.id !== String(p.id || ''))
  } else if (action === 'note') {
    const text = String(p.text || '').trim().slice(0, 2000)
    if (!text) return { ok: false, error: 'note-empty', message: '批注内容不能为空' }
    state.notes.push({ id: `nt_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, chapterIndex: Math.max(0, Number(p.chapterIndex) || 0), text, createdAt: now })
  } else if (action === 'removeNote') {
    state.notes = state.notes.filter((n) => n.id !== String(p.id || ''))
  } else if (action === 'vocab') {
    const word = String(p.word || '').trim().slice(0, 80)
    if (!word) return { ok: false, error: 'word-required', message: '生词不能为空' }
    if (!state.vocab.some((v) => v.word.toLowerCase() === word.toLowerCase())) {
      state.vocab.push({ id: `vw_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, word, meaning: String(p.meaning || '').slice(0, 300), context: String(p.context || '').slice(0, 300), chapterIndex: Math.max(0, Number(p.chapterIndex) || 0), createdAt: now })
    }
  } else if (action === 'removeVocab') {
    state.vocab = state.vocab.filter((v) => v.id !== String(p.id || ''))
  } else if (action === 'settings') {
    state.settings = normalizeReaderState({ settings: { ...state.settings, ...(p.settings && typeof p.settings === 'object' ? p.settings : p) } }, k).settings
  } else {
    return { ok: false, error: 'unsupported-action', message: `不支持的阅读器操作：${action}` }
  }
  state.stats.updatedAt = now
  const normalized = normalizeReaderState(state, k)
  fs.mkdirSync(readerDir(deps), { recursive: true })
  store.writeFileAtomic(readerFile(k, deps), JSON.stringify(normalized, null, 2))
  return { ok: true, state: normalized }
}

module.exports = {
  parseBookStructure,
  parseEpubStructure,
  parsePdfStructure,
  parseFb2Structure,
  parseCbzStructure,
  parseMobiStructure,
  palmDocDecompress,
  ensureStructure,
  buildStructureFromContent,
  getToc,
  getChapter,
  sanitizeReaderHtml,
  renderChapterHtml,
  getReaderState,
  updateReaderState,
  defaultReaderState,
  readerFile,
}
