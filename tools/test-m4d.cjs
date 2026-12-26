'use strict'

// M4d 离线单测（第076轮）：书籍 P1（EPUB/PDF/FB2/CBZ/MOBI 解析 · 阅读器净化/状态 · 全文检索定位 · RAG 问答/引用跳转 ·
// 摘要/导图/闪卡/自测/术语表/时间线/人物关系 · 翻译 · 本地 TTS · 笔记导出 · 引用格式 · OCR 状态 · 公开预览）+ IPC + 负控
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const books = require(path.join(APP, 'core', 'books.js'))
const reader = require(path.join(APP, 'core', 'books', 'reader.js'))
const study = require(path.join(APP, 'core', 'books', 'study.js'))
const store = require(path.join(APP, 'core', 'books', 'store.js'))
const indexCore = require(path.join(APP, 'core', 'books', 'index.js'))
const { registerBooksIpc } = require(path.join(APP, 'ipc', 'books.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m4d-'))
const DATA = path.join(ROOT, 'data')
const BROOT = path.join(DATA, 'book')
fs.mkdirSync(BROOT, { recursive: true })
const deps = { dataDir: DATA, booksRoot: BROOT, log: () => {} }

function makeZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 8); lh.writeUInt32LE(0, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26)
    chunks.push(lh, nameBuf, data)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(0, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42)
    central.push(ch, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cd, eocd])
}

function seedBook(key, meta, content, original) {
  const dir = path.join(BROOT, key)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ key, id: `book:${key}`, title: key, authors: ['Test Author'], chars: content.length, downloadedAt: '2026-12-22T00:00:00.000Z', chosenFormat: 'txt', source: 'test', license: 'public-domain', publishDate: '2020', publisher: 'Test Press', ...meta }, null, 2), 'utf8')
  fs.writeFileSync(path.join(dir, 'content.md'), content, 'utf8')
  if (original) fs.writeFileSync(path.join(dir, original.name), original.buf)
  return dir
}

const PNG_1PX = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

function buildEpub() {
  return makeZip([
    ['mimetype', 'application/epub+zip'],
    ['META-INF/container.xml', '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['OEBPS/content.opf', '<?xml version="1.0"?><package><metadata><dc:title>测试电子书</dc:title><dc:creator>Jane Austen</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'],
    ['OEBPS/nav.xhtml', '<html><body><nav><ol><li><a href="ch1.xhtml">第一章 机器学习</a></li><li><a href="ch2.xhtml">第二章 过拟合</a></li></ol></nav></body></html>'],
    ['OEBPS/ch1.xhtml', '<html><body><h1>第一章 机器学习</h1><p>监督学习需要带标签的数据，模型从输入到标签学习映射关系。</p><p>过拟合是指模型在训练集表现好但在测试集表现差。</p><aside epub:type="footnote">脚注：监督学习属于机器学习分支。</aside></body></html>'],
    ['OEBPS/ch2.xhtml', '<html><body><h1>第二章 过拟合</h1><p>正则化可以通过限制模型复杂度缓解过拟合。</p><p>交叉验证用于评估模型的泛化能力。</p></body></html>'],
    ['OEBPS/cover.png', PNG_1PX],
  ])
}

function buildPdf() {
  const content = 'BT /F1 12 Tf (Hello PDF Reader Page One Content Here) Tj ET'
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const o of objs) { offsets.push(pdf.length); pdf += o }
  const xref = pdf.length
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function buildMobi() {
  const html = '<html><body><h1>Chapter One</h1><p>Hello MOBI content line for reader.</p></body></html>'
  const textBuf = Buffer.from(html, 'utf8')
  const rec0 = Buffer.alloc(16 + 16 + 4)
  rec0.writeUInt16BE(1, 0) // no compression
  rec0.writeUInt32BE(textBuf.length, 4)
  rec0.writeUInt16BE(1, 8)
  rec0.writeUInt16BE(4096, 10)
  rec0.write('MOBI', 16, 'latin1')
  rec0.writeUInt32BE(232, 20)
  rec0.writeUInt32BE(2, 24)
  rec0.writeUInt32BE(65001, 28)
  const numRecords = 2
  const headerSize = 78 + 8 * numRecords
  const rec1Offset = headerSize + rec0.length
  const hdr = Buffer.alloc(headerSize)
  hdr.write('Test MOBI', 0, 'latin1')
  hdr.write('BOOK', 60, 'latin1')
  hdr.write('MOBI', 64, 'latin1')
  hdr.writeUInt16BE(numRecords, 76)
  hdr.writeUInt32BE(headerSize, 78)
  hdr.writeUInt32BE(rec1Offset, 86)
  return Buffer.concat([hdr, rec0, textBuf])
}

async function main() {
  console.log('== reader：EPUB / PDF / FB2 / CBZ / MOBI 结构解析 ==')
  const epub = reader.parseEpubStructure(buildEpub())
  ok(epub.ok && epub.format === 'epub' && epub.title === '测试电子书' && epub.author === 'Jane Austen' && epub.language === 'zh-CN', 'EPUB 元数据解析')
  ok(epub.chapters.length === 2 && epub.toc.length === 2 && epub.toc[0].label === '第一章 机器学习' && epub.chapters[1].title === '第二章 过拟合', 'EPUB 目录与章节（nav）')
  ok(epub.chapters[0].footnotes.length === 1 && epub.footnotes.length === 1 && epub.chapters[0].footnotes[0].text.includes('脚注'), 'EPUB 脚注保留')
  ok(epub.cover.startsWith('data:image/png;base64,'), 'EPUB 封面保留（data URL）')
  const badEpub = reader.parseEpubStructure(Buffer.from('not a zip'))
  ok(badEpub.ok === false && badEpub.error === 'invalid-epub', '损坏 EPUB 拒绝（负控）')
  const pdf = reader.parsePdfStructure(buildPdf())
  ok(pdf.ok && pdf.format === 'pdf' && pdf.pages.length === 1 && pdf.pages[0] === 1 && pdf.chapters[0].text.includes('Hello PDF Reader'), 'PDF 文本层解析（页/文本）')
  const pdfNoText = reader.parsePdfStructure(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n', 'latin1'))
  ok(pdfNoText.ok === false && pdfNoText.needsOcr === true && pdfNoText.error === 'no-text-layer', '无文本层 PDF 标 needsOcr（不伪造文本）')
  const fb2 = reader.parseFb2Structure(Buffer.from('<?xml version="1.0"?><FictionBook><description><title-info><book-title>FB2 Book</book-title><author><first-name>Jane</first-name><last-name>Doe</last-name></author></title-info></description><body><section><title><p>Chapter One</p></title><p>Hello FB2 content here.</p></section></body></FictionBook>', 'utf8'))
  ok(fb2.ok && fb2.title === 'FB2 Book' && fb2.author === 'Jane Doe' && fb2.chapters.length === 1 && fb2.chapters[0].text.includes('Hello FB2 content'), 'FB2 解析（标题/作者/章节）')
  const cbz = reader.parseCbzStructure(makeZip([['001.png', PNG_1PX], ['002.png', PNG_1PX]]))
  ok(cbz.ok && cbz.pages.length === 2 && cbz.pages[0].dataUrl.startsWith('data:image/png;base64,') && cbz.toc[1].label === '第 2 页', 'CBZ 解析（图片页）')
  const mobi = reader.parseMobiStructure(buildMobi())
  ok(mobi.ok && mobi.format === 'mobi' && mobi.chapters.length === 1 && mobi.chapters[0].text.includes('Hello MOBI content') && mobi.chapters[0].title === 'Chapter One', 'MOBI 解析（PalmDOC 未压缩 + HTML 转文本 + 标题分章）')
  ok(reader.parseMobiStructure(Buffer.from('garbage')).ok === false, '损坏 MOBI 拒绝（负控）')
  // PalmDOC 解压回环（字面量 + 回引用）
  const comp = Buffer.from([0x03, 0x61, 0x62, 0x63, 0x80, 0x20 | 0x01]) // 'abc' + 回引 3? (0x80<<8|0x21)>>3=4? 只验证不崩
  const dec = reader.palmDocDecompress(comp)
  ok(Buffer.isBuffer(dec) && dec.length >= 3, 'PalmDOC 解压函数可运行')

  console.log('== reader：净化渲染 / 目录章节 / 阅读器状态 ==')
  const dirty = '<h1 onclick="evil()">标题</h1><script>alert(1)</script><p>正文 <a href="javascript:alert(1)">坏链接</a> <a href="https://evil.example">外链</a> <a href="#fn1">锚点</a></p><img src="x" onerror="alert(1)"><img src="data:image/png;base64,AAAA" alt="ok"><iframe src="https://evil"></iframe>'
  const safe = reader.sanitizeReaderHtml(dirty)
  ok(!/<script/i.test(safe) && !/onerror|onclick|javascript:/i.test(safe) && !/https?:\/\//i.test(safe) && !/<iframe/i.test(safe), '净化：去脚本/事件/外链/javascript/iframe')
  ok(safe.includes('<h1>标题</h1>') && safe.includes('href="#fn1"') && safe.includes('src="data:image/png;base64,AAAA"') && !safe.includes('src="x"'), '净化：保留安全标签/锚点/data 图片，移除非法 img')
  // 落盘 EPUB 书籍并走 getToc / getChapter
  const epubDir = seedBook('epub-book', { title: '测试电子书', authors: ['Jane Austen'], chosenFormat: 'epub' }, '第一章 机器学习\n\n监督学习需要带标签的数据，模型从输入到标签学习映射关系。\n\n过拟合是指模型在训练集表现好但在测试集表现差。', { name: 'original.epub', buf: buildEpub() })
  const toc = reader.getToc('epub-book', deps)
  ok(toc.ok && toc.format === 'epub' && toc.toc.length === 2 && toc.toc[0].title === '第一章 机器学习' && toc.hasCover && toc.footnotes.length === 1, 'getToc 解析 original.epub 并缓存结构')
  ok(fs.existsSync(path.join(epubDir, 'structure.json')), '结构缓存写入 structure.json')
  const ch1 = reader.getChapter('epub-book', 0, deps)
  ok(ch1.ok && ch1.index === 0 && ch1.total === 2 && ch1.title === '第一章 机器学习' && ch1.html.includes('<h1>第一章 机器学习</h1>') && ch1.html.includes('脚注') && ch1.html.includes('class="footnotes"'), 'getChapter 渲染安全 HTML 并附脚注')
  const ch2 = reader.getChapter('epub-book', 5, deps)
  ok(ch2.ok && ch2.index === 1 && ch2.title === '第二章 过拟合', '章节下标越界钳制到最后一章')
  ok(reader.getToc('no-such-book', deps).ok === false, '未下载书籍拒绝（负控）')
  const st0 = reader.getReaderState('epub-book', deps)
  ok(st0.ok && st0.state.progress.chapterIndex === 0 && st0.state.settings.fontSize === 18 && st0.state.highlights.length === 0, '阅读器默认状态')
  reader.updateReaderState('epub-book', { action: 'progress', chapterIndex: 1, percent: 0.8, readSeconds: 30 }, deps)
  const s1 = reader.updateReaderState('epub-book', { action: 'bookmark', chapterIndex: 1, title: '第二章' }, deps)
  ok(s1.ok && s1.state.bookmarks.length === 1 && s1.state.progress.chapterIndex === 1 && s1.state.stats.readSeconds === 30 && s1.state.stats.chaptersRead.includes(1), '进度/书签/阅读时长保存')
  const s2 = reader.updateReaderState('epub-book', { action: 'highlight', chapterIndex: 0, quote: '监督学习需要带标签的数据', note: '核心定义' }, deps)
  ok(s2.ok && s2.state.highlights.length === 1 && s2.state.highlights[0].quote.includes('监督学习'), '高亮保存')
  ok(reader.updateReaderState('epub-book', { action: 'highlight', quote: '  ' }, deps).ok === false, '空高亮拒绝（负控）')
  const s3 = reader.updateReaderState('epub-book', { action: 'vocab', word: 'overfitting', meaning: '过拟合', context: 'model overfitting', chapterIndex: 0 }, deps)
  ok(s3.ok && s3.state.vocab.length === 1 && s3.state.vocab[0].word === 'overfitting', '生词本保存')
  const s4 = reader.updateReaderState('epub-book', { action: 'note', chapterIndex: 1, text: '正则化与交叉验证的关系' }, deps)
  const s5 = reader.updateReaderState('epub-book', { action: 'settings', settings: { fontSize: 22, theme: 'sepia' } }, deps)
  ok(s4.ok && s5.ok && s5.state.settings.fontSize === 22 && s5.state.settings.theme === 'sepia' && s5.state.notes.length === 1, '批注与阅读设置保存')
  ok(reader.getReaderState('epub-book', deps).state.highlights.length === 1, '阅读器状态持久化回读')
  ok(reader.updateReaderState('epub-book', { action: 'unknown' }, deps).ok === false, '未知阅读器动作拒绝（负控）')

  console.log('== study：全文检索定位 / RAG 检索（FTS5 + 可选 embedding RRF） ==')
  const b1 = seedBook('ml-book', { title: '机器学习导论', authors: ['Alice Zhang'], chosenFormat: 'txt' }, '# 第一章 监督学习\n\n监督学习需要带标签的数据，模型从输入到标签学习映射关系。\n\n过拟合是指模型在训练集表现好但在测试集表现差。\n\n## 第二章 正则化\n\n正则化可以通过限制模型复杂度缓解过拟合。\n\n交叉验证用于评估模型的泛化能力。')
  seedBook('ml-book2', { title: '深度学习入门', authors: ['Bob Li'], chosenFormat: 'txt' }, '# 第一章 神经网络\n\n神经网络由多层感知机组成，通过反向传播训练。\n\n过拟合也可以通过 Dropout 与数据增强缓解。')
  const rb = indexCore.rebuildIndex(deps)
  ok(rb.ok && rb.indexed >= 2, '重建全文索引（2 本）')
  const ft = await study.fulltextSearchEnhanced({ query: '过拟合' }, deps)
  ok(ft.ok && ft.results.length >= 2 && ft.results.every((r) => r.locator && r.locator.chapter && r.locator.paragraph >= 1 && r.locator.page >= 1), '全文检索增强：返回章节/段落/页码定位')
  const ftBook = await study.fulltextSearchEnhanced({ query: '正则化', bookKey: 'ml-book' }, deps)
  ok(ftBook.ok && ftBook.scope === 'book' && ftBook.results.every((r) => r.bookKey === 'ml-book'), '书内限定检索')
  ok((await study.fulltextSearchEnhanced({ query: '  ' }, deps)).ok === false, '空检索拒绝（负控）')
  const rag = await study.ragSearch({ query: '过拟合怎么缓解', limit: 4 }, deps)
  ok(rag.ok && rag.results.length >= 1 && rag.mode === 'fts5-lexical' && rag.results[0].citation.includes('第') && rag.results[0].locator.chapter, 'RAG 检索（词法模式）返回带定位引用')
  const ragEmb = await study.ragSearch({ query: '过拟合怎么缓解', limit: 4 }, { ...deps, embed: async (t) => String(t).includes('正则化') || String(t).includes('缓解') ? [1, 0, 0] : [0, 1, 0] })
  ok(ragEmb.ok && ragEmb.mode === 'fts5+embedding-rrf' && ragEmb.results.length >= 1 && ragEmb.results[0].score > 0, 'RAG 检索：embedding RRF 融合')
  ok(study.rrfFuse([[{ id: 'a' }], [{ id: 'a' }, { id: 'b' }]], 60)[0].id === 'a', 'RRF 融合排序')
  ok(study.cosine([1, 0], [1, 0]) === 1 && study.cosine([1, 0], [0, 1]) === 0, '余弦相似度')

  console.log('== study：RAG 问答（离线摘录 / AI 引用核对 / 停止 / 无结果） ==')
  const askOff = await study.ask({ question: '过拟合怎么缓解？', requestId: 'r1' }, deps)
  ok(askOff.ok && askOff.mode === 'offline-extractive' && askOff.aiUsed === false && askOff.citations.length >= 1 && askOff.citations.every((c) => c.verified && c.bookKey && c.locator && c.chapter), 'RAG 问答无 Key：离线摘录 + 可跳转引用（不冒充 AI）')
  ok(/离线摘录/.test(askOff.answer) && askOff.note.includes('不冒充'), '离线问答明确标注未使用 AI')
  const askInjected = await study.ask({ question: '过拟合怎么缓解？' }, { ...deps, askBook: async ({ chunks }) => ({ answer: '可用正则化缓解。', citations: [{ id: chunks[0].id, quote: chunks[0].snippet.slice(0, 12) }, { quote: '不存在的引文内容', verified: false }] }) })
  ok(askInjected.ok && askInjected.mode === 'ai' && askInjected.citations[0].verified === true && askInjected.citations[0].locator && askInjected.citations[1].verified === false, 'RAG 问答 AI：引用逐字核对与定位，未命中标红')
  const askChat = await study.ask({ question: '什么是交叉验证？' }, { ...deps, hasKey: () => true, chat: async () => ({ reply: JSON.stringify({ answer: '交叉验证用于评估泛化能力。', citations: [{ ref: 1, quote: '交叉验证用于评估模型的泛化能力。' }] }) }) })
  ok(askChat.ok && askChat.mode === 'ai' && askChat.aiUsed === true && askChat.citations.length >= 1 && askChat.citations[0].verified === true, 'RAG 问答 AI（chat 通道）引用核对通过')
  const stop = study.stopAsk({ requestId: 'req-x' })
  ok(stop.ok && stop.stopped === false, '停止不存在的请求返回未停止')
  ok(study.stopAsk({}).ok === false, '停止缺少请求编号拒绝（负控）')
  const askNone = await study.ask({ question: 'zzzzqqqq不存在词', requestId: 'r2' }, deps)
  ok(askNone.ok && (askNone.mode === 'no-result' || askNone.citations.length === 0), '无检索结果时不编造回答')
  ok((await study.ask({ question: '  ' }, deps)).ok === false, '空问题拒绝（负控）')
  // L1 回归：检索期间取消，即使无检索结果也返回 ask-stopped（不是 no-result）
  {
    const pEarly = study.ask({ question: 'zzzzqqqq不存在词', requestId: 'stop-early-082' }, deps)
    const stopEarly = study.stopAsk({ requestId: 'stop-early-082' })
    const rEarly = await pEarly
    ok(stopEarly.ok && stopEarly.stopped === true && rEarly.ok === false && rEarly.error === 'ask-stopped', '检索期间取消且无结果时返回 ask-stopped（L1）', JSON.stringify({ stopped: stopEarly.stopped, r: rEarly.error || rEarly.mode }))
  }
  // P4 回归：取消语义 / 默认 requestId / keepActive 清理 / AbortSignal 真正中止
  const keepAsk = await study.ask({ question: '过拟合怎么缓解？', requestId: 'keep-1', keepActive: true }, deps)
  ok(keepAsk.ok && study.stopAsk({ requestId: 'keep-1' }).stopped === false, 'keepActive:true 完成后条目无条件清理（不可再停止）')
  const defAsk1 = await study.ask({ question: '过拟合怎么缓解？' }, deps)
  const defAsk2 = await study.ask({ question: '过拟合怎么缓解？' }, deps)
  ok(defAsk1.requestId && defAsk2.requestId && defAsk1.requestId !== defAsk2.requestId && /^ask_[a-z0-9]+_[a-z0-9]{4,}$/.test(defAsk1.requestId), '默认 requestId 带随机后缀且不碰撞')
  let seenSignal = null
  const pCancel = study.ask({ question: '过拟合怎么缓解？', requestId: 'cancel-1' }, { ...deps, hasKey: () => true, chat: (payload) => new Promise((resolve) => {
    seenSignal = payload.signal || null
    if (payload.signal) payload.signal.addEventListener('abort', () => resolve({ ok: true, aborted: true, reply: '部分回答' }))
  }) })
  for (let i = 0; i < 40 && !seenSignal; i++) await new Promise((r) => setTimeout(r, 25))
  const stopCancel = study.stopAsk({ requestId: 'cancel-1' })
  const rCancel = await pCancel
  ok(stopCancel.ok && stopCancel.stopped === true && seenSignal && seenSignal.aborted === true, '停止进行中问答触发 AbortSignal（真正中止在途请求）')
  ok(rCancel.ok === false && rCancel.error === 'ask-stopped', '取消进行中问答返回 ask-stopped')
  let resolveAskBook = null
  const pBookCancel = study.ask({ question: '过拟合怎么缓解？', requestId: 'cancel-book' }, { ...deps, askBook: () => new Promise((resolve) => { resolveAskBook = resolve }) })
  for (let i = 0; i < 40 && !resolveAskBook; i++) await new Promise((r) => setTimeout(r, 25))
  study.stopAsk({ requestId: 'cancel-book' })
  if (resolveAskBook) resolveAskBook({ answer: '迟到回答', citations: [] })
  const rBookCancel = await pBookCancel
  ok(rBookCancel.ok === false && rBookCancel.error === 'ask-stopped', 'askBook 注入分支取消后不返回迟到回答')
  // P5 回归：aborted 终态 / 空回复 / 上游失败按失败处理，降级 note 区分原因
  const rAborted = await study.ask({ question: '过拟合怎么缓解？' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, aborted: true, reply: '部分回答' }) })
  ok(rAborted.ok && rAborted.mode === 'offline-extractive' && rAborted.aiUsed === false && /AI 调用失败（aborted）/.test(rAborted.note) && !/未配置在线 AI/.test(rAborted.note), 'ask：aborted 终态不标 aiUsed，降级说明为调用失败（aborted）')
  const rEmpty = await study.ask({ question: '过拟合怎么缓解？' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: '' }) })
  ok(rEmpty.ok && rEmpty.mode === 'offline-extractive' && rEmpty.aiUsed === false && /AI 调用失败（ai-empty）/.test(rEmpty.note), 'ask：AI 空回复按失败处理')
  const rFail = await study.ask({ question: '过拟合怎么缓解？' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: false, error: 'boom' }) })
  ok(rFail.ok && rFail.mode === 'offline-extractive' && rFail.aiUsed === false && /AI 调用失败（ai-call-failed）/.test(rFail.note) && /boom/.test(rFail.note) && !/未配置在线 AI/.test(rFail.note), 'ask：上游失败降级 note 区分调用失败与未配置，且保留上游错误片段', rFail.note)
  const sgAborted = await study.studyGenerate({ action: 'summary', bookKey: 'ml-book' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, aborted: true, reply: '部分' }) })
  ok(sgAborted.ok && sgAborted.mode === 'offline-extractive' && sgAborted.aiUsed === false && /AI 调用失败（aborted）/.test(sgAborted.note) && !/未配置在线 AI/.test(sgAborted.note), 'study：aborted 终态降级并说明调用失败（aborted）')
  const sgEmpty = await study.studyGenerate({ action: 'summary', bookKey: 'ml-book' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: '' }) })
  ok(sgEmpty.ok && sgEmpty.aiUsed === false && /AI 调用失败（ai-empty）/.test(sgEmpty.note), 'study：空回复按失败处理')
  const sgFail = await study.studyGenerate({ action: 'summary', bookKey: 'ml-book' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: false, error: 'boom' }) })
  ok(sgFail.ok && sgFail.aiUsed === false && /AI 调用失败（ai-call-failed）/.test(sgFail.note) && /boom/.test(sgFail.note) && !/未配置在线 AI/.test(sgFail.note), 'study：上游失败降级 note 区分调用失败且保留错误片段', sgFail.note)
  const trAborted = await study.translateText({ text: '监督学习', targetLang: 'en' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, aborted: true, reply: 'part' }) })
  ok(trAborted.ok === false && trAborted.error === 'aborted', 'translate：aborted 终态按失败返回')
  const trEmpty = await study.translateText({ text: '监督学习', targetLang: 'en' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: true, reply: '' }) })
  ok(trEmpty.ok === false && trEmpty.error === 'ai-empty', 'translate：空回复按失败返回')
  const trFail = await study.translateText({ text: '监督学习', targetLang: 'en' }, { ...deps, hasKey: () => true, chat: async () => ({ ok: false, error: 'boom' }) })
  ok(trFail.ok === false && trFail.error === 'ai-call-failed' && /boom/.test(trFail.message || ''), 'translate：上游失败返回 ai-call-failed 且保留错误片段', trFail.message)

  console.log('== study：AI 学习闭环（离线规则抽取 7 类 + AI 通道） ==')
  for (const action of ['summary', 'mindmap', 'flashcards', 'quiz', 'glossary', 'timeline', 'characters']) {
    const r = await study.studyGenerate({ action, bookKey: 'ml-book' }, deps)
    ok(r.ok && r.mode === 'offline-extractive' && r.aiUsed === false && /未使用 AI/.test(r.note || ''), `学习生成 ${action}：无 Key 离线抽取并明确标注`)
  }
  const sumOff = await study.studyGenerate({ action: 'summary', bookKey: 'ml-book' }, deps)
  ok(sumOff.summary.sections.length >= 2 && sumOff.summary.keyPoints.length >= 1, '离线摘要含章节摘要与要点')
  const mm = await study.studyGenerate({ action: 'mindmap', bookKey: 'ml-book' }, deps)
  ok(mm.mindmap.nodes.length >= 2 && mm.mindmap.nodes[0].children.length >= 1, '离线思维导图层级节点')
  const fc = await study.studyGenerate({ action: 'flashcards', bookKey: 'ml-book' }, deps)
  ok(fc.flashcards.length >= 1 && fc.flashcards[0].front && fc.flashcards[0].back, '离线闪卡')
  const qz = await study.studyGenerate({ action: 'quiz', bookKey: 'ml-book' }, deps)
  ok(qz.quiz.length >= 1 && qz.quiz[0].question && qz.quiz[0].answer, '离线自测题')
  const gl = await study.studyGenerate({ action: 'glossary', bookKey: 'ml-book' }, deps)
  ok(gl.glossary.length >= 1 && gl.glossary[0].term && gl.glossary[0].definition, '离线术语表')
  const tlBook = seedBook('hist-book', { title: '历史年表', chosenFormat: 'txt' }, '# 近代史\n\n1840 年发生了重要事件。\n\n1911 年建立了新的制度。\n\n1949 年开启了新阶段。')
  indexCore.rebuildIndex(deps)
  const tl = await study.studyGenerate({ action: 'timeline', bookKey: 'hist-book' }, deps)
  ok(tl.timeline.length === 3 && tl.timeline[0].year === '1840' && tl.timeline[2].year === '1949', '离线时间线按年份排序')
  const chs = seedBook('char-book', { title: '人物故事', chosenFormat: 'txt' }, '# 故事\n\nAlice walked into the room. Alice smiled at Bob. Bob nodded to Alice and Bob left.')
  indexCore.rebuildIndex(deps)
  const chars = await study.studyGenerate({ action: 'characters', bookKey: 'char-book' }, deps)
  ok(chars.characters.length >= 2 && chars.characters.some((c) => c.name === 'Alice'), '离线人物关系（高频人名）')
  const studyAi = await study.studyGenerate({ action: 'summary', bookKey: 'ml-book' }, { ...deps, chat: async () => ({ reply: JSON.stringify({ summary: { title: 'AI 摘要', sections: [{ heading: '监督学习', summary: 'AI 生成摘要' }], keyPoints: ['要点'] } }) }), hasKey: () => true })
  ok(studyAi.ok && studyAi.mode === 'ai' && studyAi.aiUsed === true && studyAi.summary.title === 'AI 摘要', '学习生成 AI 通道')
  ok((await study.studyGenerate({ action: 'bad', bookKey: 'ml-book' }, deps)).ok === false, '不支持的学习类型拒绝（负控）')
  ok((await study.studyGenerate({ action: 'summary', bookKey: 'no-book' }, deps)).ok === false, '不存在书籍拒绝（负控）')

  console.log('== study：翻译 / 本地 TTS / 笔记导出 / 引用格式 / OCR / 公版预览 ==')
  ok((await study.translateText({ text: 'hello' }, deps)).ok === false && (await study.translateText({ text: 'hello' }, deps)).error === 'ai-not-configured', '翻译无 Key 诚实拒绝（负控）')
  const tr = await study.translateText({ text: '监督学习', targetLang: 'en' }, { ...deps, chat: async () => ({ reply: 'Supervised learning' }), hasKey: () => true })
  ok(tr.ok && tr.aiUsed && tr.text === 'Supervised learning', '翻译 AI 通道')
  const ttsSt = study.ttsStatus()
  ok(ttsSt.ok && Array.isArray(ttsSt.engines), 'TTS 引擎状态')
  const wavPath = path.join(DATA, 'audio-summary', 'book-ml-book-v1.wav')
  const ttsOk = await study.ttsChapter({ bookKey: 'ml-book', chapterIndex: 0 }, { ...deps, dataDir: DATA, runner: () => { fs.mkdirSync(path.dirname(wavPath), { recursive: true }); fs.writeFileSync(wavPath, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(60)])); return { status: 0 } } })
  ok(ttsOk.ok && ttsOk.engine === 'sapi' && ttsOk.bytes > 44 && fs.existsSync(wavPath), '本地 TTS 朗读章节（注入 runner 生成 WAV）')
  const ttsBad = await study.ttsChapter({ bookKey: 'ml-book', chapterIndex: 0 }, { ...deps, dataDir: DATA, engine: 'sapi', runner: () => ({ status: 1 }) })
  ok(ttsBad.ok === false && ttsBad.error === 'tts-unavailable', 'TTS 不可用明确降级（负控）')
  for (const fmt of ['md', 'obsidian', 'notion', 'anki']) {
    const ex = study.exportNotes({ bookKey: 'epub-book', format: fmt }, deps)
    ok(ex.ok && ex.format === fmt && ex.content.length > 20 && ex.counts.highlights === 1 && ex.counts.vocab === 1, `笔记导出 ${fmt} 含高亮/生词计数`)
  }
  const exObs = study.exportNotes({ bookKey: 'epub-book', format: 'obsidian' }, deps)
  ok(exObs.content.includes('tags: [book, reading-notes]') && exObs.content.includes('[!quote]') && exObs.content.includes('overfitting'), 'Obsidian 导出含 frontmatter/引用块/生词')
  const exAnki = study.exportNotes({ bookKey: 'epub-book', format: 'anki' }, deps)
  ok(exAnki.content.includes('#columns:Front,Back,Tags') && exAnki.content.includes('AI-Generated StudyBuddy'), 'Anki CSV 导出含注释与 AI 标识')
  const citeGB = study.citeBook({ bookKey: 'ml-book', style: 'GB/T 7714-2015' }, deps)
  ok(citeGB.ok && citeGB.text.includes('[1]') && citeGB.text.includes('机器学习导论') && citeGB.text.includes('[M]'), '书籍引用 GB/T 7714')
  const citeApa = study.citeBook({ bookKey: 'ml-book', style: 'APA' }, deps)
  ok(citeApa.ok && citeApa.text.includes('Zhang, A.') && citeApa.text.includes('(2020)'), '书籍引用 APA')
  const citeBib = study.citeBook({ bookKey: 'ml-book', style: 'BibTeX' }, deps)
  ok(citeBib.ok && citeBib.text.startsWith('@book{') && citeBib.text.includes('AI 生成'), '书籍引用 BibTeX（含 AI 标识）')
  const citeRis = study.citeBook({ bookKey: 'ml-book', style: 'RIS' }, deps)
  ok(citeRis.ok && citeRis.text.includes('TY  - BOOK') && citeRis.text.includes('ER  - '), '书籍引用 RIS')
  const ocrSt = study.ocrStatus()
  ok(ocrSt.ok && ocrSt.engines.length === 3 && ocrSt.engines.every((e) => typeof e.available === 'boolean' && e.hint), 'OCR 引擎状态（Tesseract/Docling/MinerU，未安装置灰说明）')
  const ocrRun = study.runOcr({ path: 'x.pdf' }, deps)
  if (!ocrSt.available) ok(ocrRun.ok === false && ocrRun.error === 'ocr-unavailable', 'OCR 未安装时运行明确拒绝（负控）')
  const prev = await study.previewOpenBook({ gutenbergId: '11' }, { ...deps, fetch: async (u) => ({ ok: true, status: 200, text: async () => 'Header\n*** START OF THE PROJECT GUTENBERG EBOOK ***\n\nChapter One. It is a truth universally acknowledged.\n' }) })
  ok(prev.ok && prev.license === 'public-domain' && prev.snippet.includes('Chapter One') && prev.url.includes('gutenberg.org'), '未下载公版书片段预览（白名单公版源）')
  ok((await study.previewOpenBook({}, deps)).ok === false, '预览缺公版编号拒绝（负控）')
  ok((await study.previewOpenBook({ gutenbergId: '11' }, { ...deps, fetch: null })).ok === false, '无网络预览拒绝（负控）')

  console.log('== books 封装 + IPC 注册 ==')
  ok(books.bookToc({ key: 'epub-book' }, deps).ok && books.bookChapter({ key: 'epub-book', index: 0 }, deps).ok, 'books.bookToc / bookChapter 封装')
  ok(books.bookOcr({ action: 'status' }, deps).ok && books.bookTts({ action: 'status' }, deps).ok, 'books.bookOcr / bookTts status 封装')
  const handlers = new Map()
  registerBooksIpc({ ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) }, booksRoot: BROOT, dataDir: DATA, appendAppLog: () => {} })
  eq(handlers.size, 32, 'books IPC 共 32 个通道')
  ok(handlers.has('books:toc') && handlers.has('books:chapter') && handlers.has('books:readerState') && handlers.has('books:rag') && handlers.has('books:ask') && handlers.has('books:askStop') && handlers.has('books:study') && handlers.has('books:translate') && handlers.has('books:tts') && handlers.has('books:notesExport') && handlers.has('books:cite') && handlers.has('books:ocr') && handlers.has('books:preview') && handlers.has('books:fulltextEnhanced'), 'books P1 通道全部注册')
  const ipcToc = await handlers.get('books:toc')({}, { key: 'epub-book' })
  ok(ipcToc.ok && ipcToc.toc.length === 2, 'IPC books:toc 可调用')
  const ipcAsk = await handlers.get('books:ask')({}, { bookKey: 'ml-book', question: '过拟合怎么缓解？' })
  ok(ipcAsk.ok && ipcAsk.citations.length >= 1, 'IPC books:ask 可调用（离线摘录）')
  const ipcStudy = await handlers.get('books:study')({}, { action: 'flashcards', bookKey: 'ml-book' })
  ok(ipcStudy.ok && ipcStudy.flashcards.length >= 1, 'IPC books:study 可调用')
  const ipcReader = await handlers.get('books:readerState')({}, { key: 'epub-book' })
  ok(ipcReader.ok && ipcReader.state.highlights.length === 1, 'IPC books:readerState 可调用')

  const realSettings = 'C:\\Study\\data\\settings.json'
  if (fs.existsSync(realSettings)) {
    const h = require('node:crypto').createHash('sha256').update(fs.readFileSync(realSettings)).digest('hex').toUpperCase()
    ok(h === '0AB8EB28C235B286AFBBEDA8F84FD4CC006AD46776C407875346FEF50B9E7199', '真实 data/settings.json hash 未被改写')
  }
  console.log(`\nM4d 单测结果：PASS ${pass} / FAIL ${fail}`)
  if (fail) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exitCode = 1 }
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
