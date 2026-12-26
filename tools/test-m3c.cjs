'use strict'

// M3c 离线单测（第072轮）：书籍检索 P0（新数据源 / 元数据分层 / 检索体验 / 书架 / 本地与 Calibre / FTS5 / 下载增强）
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP = path.resolve(__dirname, '..', 'app')
const books = require(path.join(APP, 'core', 'books.js'))
const store = require(path.join(APP, 'core', 'books', 'store.js'))
const metadata = require(path.join(APP, 'core', 'books', 'metadata.js'))
const extra = require(path.join(APP, 'core', 'books', 'adapters-extra.js'))
const indexCore = require(path.join(APP, 'core', 'books', 'index.js'))
const shelf = require(path.join(APP, 'core', 'books', 'shelf.js'))
const { registerBooksIpc } = require(path.join(APP, 'ipc', 'books.js'))

let pass = 0
let fail = 0
const failures = []
function ok(cond, name) { if (cond) pass++; else { fail++; failures.push(name); console.log('  FAIL ' + name) } }
function eq(a, b, name) { ok(a === b, `${name}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`) }

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m3c-'))
const BOOKS_ROOT = path.join(ROOT, 'book')
const deps = { booksRoot: BOOKS_ROOT, log: () => {} }

function resText(text, status = 200, url = '') {
  return { ok: status >= 200 && status < 300, status, url, text: async () => text, headers: { get: () => '' } }
}
function resJson(obj, status = 200, url = '') {
  return { ok: status >= 200 && status < 300, status, url, json: async () => obj, text: async () => JSON.stringify(obj), headers: { get: () => 'application/json' } }
}
function mockFetch(handler) {
  const calls = []
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return handler(String(url), opts)
  }
  fn.calls = calls
  return fn
}
function loadJSZip() {
  const vendorDir = path.join(APP, 'vendor', 'pptx')
  const src = fs.readFileSync(path.join(vendorDir, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, vendorDir)
  return mod.exports.default || mod.exports
}
async function makeEpub() {
  const JSZip = loadJSZip()
  const zip = new JSZip()
  zip.file('mimetype', 'application/epub+zip')
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
  zip.file('OEBPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><manifest><item id="c1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>')
  zip.file('OEBPS/chapter1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 机器学习</h1><p>监督学习需要带标签的数据，模型从输入到标签学习映射关系。</p><p>过拟合需要通过正则化或增加数据缓解。</p></body></html>')
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

async function main() {
  console.log('== 元数据质量：繁简/拼音/别名/自然语言 / Work-Edition / 版权分层 / 筛选排序分页 ==')
  eq(metadata.normalizeQuery('機器學習').query, '机器学习', '繁体归一化为简体')
  const nq = metadata.normalizeQuery('我想找一本机器学习的书')
  ok(nq.query === '机器学习' && nq.isNaturalLanguage === true, '自然语言找书提取关键词')
  ok(metadata.normalizeQuery('石头记').alias === '红楼梦' && metadata.normalizeQuery('石头记').normalized === '红楼梦', '别名归一化（石头记→红楼梦）')
  eq(metadata.pinyinInitials('机器学习'), 'jqxx', '拼音首字母')
  ok(metadata.isPinyinQuery('jqxx') && !metadata.isPinyinQuery('ai'), '拼音查询识别（排除常见英文缩写）')
  eq(metadata.inferRightsTier({ source: 'standardebooks', downloadable: true }), 'public-domain', 'Standard Ebooks → 公版')
  eq(metadata.inferRightsTier({ source: 'doab', downloadable: true }), 'open', 'DOAB → 开放获取')
  eq(metadata.inferRightsTier({ source: 'internet-archive', downloadable: false, borrowable: true }), 'borrow-only', '借阅条目 → 仅借阅')
  eq(metadata.inferRightsTier({ source: 'google', downloadable: false }), 'catalog-only', 'Google 仅目录 → 仅目录')
  eq(metadata.inferRightsTier({ source: 'user-import', userImported: true }), 'user-imported', '本地导入 → 用户导入')
  const ed1 = metadata.normalizeHit({ source: 'openlibrary', sourceId: 'w1', title: '深度学习', authors: ['张三'], isbn13: '9780000000001', year: '2020', downloadable: true })
  const ed2 = metadata.normalizeHit({ source: 'openlibrary', sourceId: 'w2', title: '深度学习', authors: ['张三'], isbn13: '9780000000002', year: '2021', downloadable: false })
  ok(ed1.workId === ed2.workId && ed1.editionId !== ed2.editionId, 'Work 相同、Edition 不同（同名不同版可区分）')
  ok(ed1.rightsLabel === '公版' || ed1.rightsLabel === '开放获取', 'rightsLabel 生成')
  const hits = [
    metadata.normalizeHit({ key: 'a', source: 'standardebooks', title: 'Pride and Prejudice', authors: ['Jane Austen'], year: '1813', language: 'en', downloadable: true, formats: [{ type: 'epub' }], rightsTier: 'public-domain', popularity: 10, rating: 4.8, subjects: ['Classics'] }),
    metadata.normalizeHit({ key: 'b', source: 'openalex', title: 'Pride: A Study', authors: ['John Smith'], year: '2020', language: 'en', downloadable: true, formats: [{ type: 'pdf' }], rightsTier: 'open', popularity: 100, rating: null, subjects: ['Literary Studies'] }),
    metadata.normalizeHit({ key: 'c', source: 'google', title: 'Pride and Prejudice Notes', authors: ['Ann Lee'], year: '2015', language: 'zh', downloadable: false, formats: [], rightsTier: 'catalog-only', popularity: 5, rating: 3.2, subjects: ['Study Guides'] }),
    metadata.normalizeHit({ key: 'd', source: 'doab', title: 'Pride Open Textbook', authors: ['Open Press'], year: '2022', language: 'zh', downloadable: true, formats: [{ type: 'pdf' }], rightsTier: 'open', popularity: 20, rating: 4.0, subjects: ['Education'] }),
  ]
  eq(metadata.applyFilters(hits, { downloadableOnly: true }, {}).length, 3, '筛选：仅可下载 3 条')
  eq(metadata.applyFilters(hits, { language: 'zh' }, {}).length, 2, '筛选：语言 zh 2 条')
  eq(metadata.applyFilters(hits, { yearMin: 2015, yearMax: 2021 }, {}).length, 2, '筛选：年份 2015~2021 2 条')
  eq(metadata.applyFilters(hits, { format: 'pdf' }, {}).length, 2, '筛选：格式 pdf 2 条')
  eq(metadata.applyFilters(hits, { subject: 'literary' }, {}).length, 1, '筛选：主题 literary 1 条')
  eq(metadata.applyFilters(hits, { rightsTier: 'public-domain' }, {}).length, 1, '筛选：版权分层 public-domain 1 条')
  eq(metadata.applyFilters(hits, { onlyNotDownloaded: true }, { downloadedKeys: new Set(['a']) }).length, 3, '筛选：排除已下载 1 条')
  eq(metadata.sortHits(hits, 'year')[0].key, 'd', '排序：年份降序')
  eq(metadata.sortHits(hits, 'popularity')[0].key, 'b', '排序：热度降序')
  eq(metadata.sortHits(hits, 'rating')[0].key, 'a', '排序：评分降序')
  eq(metadata.sortHits(hits, 'relevance', 'pride and prejudice')[0].key, 'a', '排序：相关性')
  const pg = metadata.paginate(hits, 2, 2)
  ok(pg.items.length === 2 && pg.page === 2 && pg.total === 4 && pg.hasMore === false && pg.totalPages === 2, '分页：第 2 页 2 条 / 总 4 / 无更多')
  const pg1 = metadata.paginate(hits, 1, 2)
  ok(pg1.hasMore === true && pg1.items.length === 2, '分页：第 1 页 hasMore=true')
  const fc = metadata.buildFacets(hits, {})
  ok(fc.sources.standardebooks === 1 && fc.formats.pdf === 2 && fc.downloadable === 3 && fc.languages.zh === 2, '分面统计（来源/格式/语言/可下载）')

  console.log('== 新增数据源适配器（注入假网络） ==')
  const opdsXml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice</id><title>Pride and Prejudice</title><author><name>Jane Austen</name></author><summary>A classic novel.</summary><language>en</language><link rel="http://opds-spec.org/acquisition" href="https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/pride.epub" type="application/epub+zip"/><link rel="alternate" href="https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice" type="text/html"/></entry><entry><id>urn:uuid:other</id><title>Unrelated Book</title><author><name>Someone</name></author></entry></feed>`
  const mfSe = mockFetch(() => resText(opdsXml, 200, 'https://standardebooks.org/feeds/opds/all'))
  const se = await extra.searchStandardEbooks({ query: 'pride', normalized: { normalized: 'pride' }, limit: 10 }, { ...deps, fetch: mfSe })
  ok(se.ok && se.hits.length === 1 && se.hits[0].title === 'Pride and Prejudice' && se.hits[0].authors[0] === 'Jane Austen', 'Standard Ebooks OPDS 解析与查询过滤')
  ok(se.hits[0].downloadable && se.hits[0].formats[0].type === 'epub' && se.hits[0].rightsTier === 'public-domain' && se.hits[0].sourceUrl.includes('standardebooks.org'), 'Standard Ebooks 命中含 EPUB 链接与公版分层')

  const doabJson = [
    { uuid: 'u1', name: 'Open Textbook on Learning', metadata: { 'dc.contributor.author': [{ value: 'Doe, John' }], 'dc.publisher': [{ value: 'Open Press' }], 'dc.date.issued': [{ value: '2021-05-01' }], 'dc.identifier.isbn': [{ value: '9780000000018' }], 'dc.identifier.uri': [{ value: 'https://directory.doabooks.org/handle/20.500.12854/1' }, { value: 'https://directory.doabooks.org/bitstream/1/book.pdf' }], 'dc.description.abstract': [{ value: 'An open textbook.' }], 'dc.language.iso': [{ value: 'en' }] } },
    { uuid: 'u2', name: 'Catalog Only Book', metadata: { 'dc.contributor.author': [{ value: 'Roe, Jane' }], 'dc.identifier.uri': [{ value: 'https://directory.doabooks.org/handle/20.500.12854/2' }] } },
  ]
  const mfDoab = mockFetch(() => resJson(doabJson))
  const doab = await extra.searchDoab({ query: 'learning', limit: 10 }, { ...deps, fetch: mfDoab })
  ok(doab.ok && doab.hits.length === 2, 'DOAB 适配器返回 2 条')
  ok(doab.hits[0].downloadable && doab.hits[0].formats[0].type === 'pdf' && doab.hits[0].authors[0] === 'John Doe' && doab.hits[0].isbn13 === '9780000000018', 'DOAB 直接 PDF 链接可下载 + 作者姓前名后 + ISBN')
  ok(doab.hits[1].downloadable === false && doab.hits[1].unavailableReason.includes('来源站点'), 'DOAB 无直接文件链接时仅目录（诚实）')
  const mfOapen = mockFetch(() => resJson([{ uuid: 'o1', name: 'OAPEN Book', metadata: { 'dc.contributor.author': [{ value: 'Smith, A.' }] }, bitstreams: [{ name: 'book.epub', retrieveLink: 'https://library.oapen.org/bitstream/o1/book.epub' }] }]))
  const oapen = await extra.searchOapen({ query: 'book', limit: 5 }, { ...deps, fetch: mfOapen })
  ok(oapen.ok && oapen.hits[0].downloadable && oapen.hits[0].formats[0].type === 'epub', 'OAPEN 适配器 bitstreams EPUB 可下载')

  const oaJson = { results: [{ id: 'https://openalex.org/W123', display_name: 'Pride and Prejudice: A Study', authorships: [{ author: { id: 'https://openalex.org/A1', display_name: 'John Smith', orcid: '0000-0001' } }], publication_year: 2020, primary_location: { landing_page_url: 'https://example.org/landing', source: { display_name: 'Open Press' } }, open_access: { oa_url: 'https://doabooks.org/books/pride-study.pdf', license: 'cc-by' }, cited_by_count: 42, topics: [{ display_name: 'Literary Studies' }], doi: 'https://doi.org/10.5555/pride' }] }
  const mfOa = mockFetch(() => resJson(oaJson))
  const oa = await extra.searchOpenAlexBooks({ query: 'pride', limit: 5 }, { ...deps, fetch: mfOa })
  ok(oa.ok && oa.hits.length === 1 && oa.hits[0].popularity === 42 && oa.hits[0].subjects.includes('Literary Studies'), 'OpenAlex Books 映射热度与主题')
  ok(oa.hits[0].doi === '10.5555/pride' && oa.hits[0].downloadable && oa.hits[0].formats[0].type === 'pdf' && oa.hits[0].rightsTier === 'open', 'OpenAlex 映射 DOI/OA PDF/开放获取分层')
  ok(mfOa.calls[0].url.includes('type%3Abook') && mfOa.calls[0].url.includes('title.search%3Apride') && mfOa.calls[0].url.includes('mailto='), 'OpenAlex 请求 filter=type:book + polite mailto')

  const mfOs = mockFetch(() => resJson({ data: [{ title: 'College Physics', slug: 'college-physics', authors: [{ name: 'OpenStax Team' }], high_resolution_pdf_url: 'https://openstax.org/pdf/college-physics.pdf' }, { title: 'Chemistry', slug: 'chemistry', authors: [], high_resolution_pdf_url: '' }] }))
  const osx = await extra.searchOpenStax({ query: 'physics', limit: 5 }, { ...deps, fetch: mfOs })
  ok(osx.ok && osx.hits.length === 1 && osx.hits[0].title === 'College Physics' && osx.hits[0].downloadable && osx.hits[0].formats[0].type === 'pdf', 'OpenStax 适配器过滤与 PDF 映射')

  const mfLt = mockFetch(() => resJson({ results: [{ title: 'LibreTexts Calculus', url: 'https://math.libretexts.org/Bookshelves/Calculus', author: 'LibreTexts', description: 'Open calculus book' }] }))
  const lt = await extra.searchLibreTexts({ query: 'calculus', limit: 5 }, { ...deps, fetch: mfLt })
  ok(lt.ok && lt.hits.length === 1 && lt.hits[0].externalOnly === true && lt.hits[0].downloadable === false && lt.hits[0].rightsTier === 'open', 'LibreTexts 适配器映射为开放外部链接')

  const mfOtl = mockFetch(() => resJson({ results: [{ title: 'Introduction to Psychology', url: 'https://open.umn.edu/opentextbooks/textbooks/intro-psychology', authors: ['Author A'], year: '2023' }] }))
  const otl = await extra.searchOpenTextbookLibrary({ query: 'psychology', limit: 5 }, { ...deps, fetch: mfOtl })
  ok(otl.ok && otl.hits.length === 1 && otl.hits[0].externalOnly === true && otl.hits[0].sourceUrl.includes('open.umn.edu'), 'Open Textbook Library 适配器（JSON）')
  const otlHtml = '<html><body><a href="/opentextbooks/textbooks/123">Open Psychology Textbook</a><a href="/opentextbooks/textbooks/124">Other</a></body></html>'
  const mfOtlHtml = mockFetch(() => resText(otlHtml))
  const otl2 = await extra.searchOpenTextbookLibrary({ query: 'psychology', normalized: { normalized: 'psychology' }, limit: 5 }, { ...deps, fetch: mfOtlHtml })
  ok(otl2.ok && otl2.hits.length === 1 && otl2.hits[0].title === 'Open Psychology Textbook' && otl2.hits[0].sourceUrl === 'https://open.umn.edu/opentextbooks/textbooks/123', 'Open Textbook Library HTML 容错解析')

  const htHtml = '<html><body><a href="/cgi/pt?id=mdp.39015012345678&view=1up">The Classic Book</a><a href="/cgi/pt?id=mdp.39015099999999">Another Classic</a></body></html>'
  const mfHt = mockFetch(() => resText(htHtml))
  const ht = await extra.searchHathiTrust({ query: 'classic', limit: 5 }, { ...deps, fetch: mfHt })
  ok(ht.ok && ht.hits.length === 2 && ht.hits[0].externalOnly === true && ht.hits[0].rightsTier === 'public-domain' && ht.hits[0].downloadable === false, 'HathiTrust 公版适配器（外部链接、不代下全文）')

  const zh = extra.chineseExternalLinks({ query: '红楼梦' }, deps)
  ok(zh.ok && zh.hits.length === 3, '中文外链返回 3 个可配置入口（国家数字图书馆/书格/Ctext）')
  ok(zh.hits.every((h) => h.externalOnly === true && h.rightsTier === 'catalog-only' && h.sourceUrl.includes(encodeURIComponent('红楼梦'))), '中文外链仅外部链接、仅目录分层、查询已编码')
  const savedCfg = extra.writeSourcesConfig({ chinese: { links: { shuge: { url: 'https://shuge.example/search?q=' } } } }, deps)
  ok(savedCfg.chinese.links.shuge.url === 'https://shuge.example/search?q=', '中文外链地址可配置并保存')
  const stList = extra.listSourcesStatus(deps)
  ok(stList.ok && stList.sources.length === 9 && stList.sources.every((s) => s.needsCredential === false), '数据源状态列出 9 个新增源且无需凭据')
  extra.writeSourcesConfig({ chinese: { links: { shuge: { url: 'https://www.shuge.org/?s=' } } } }, deps)
  // 适配器失败要抛出明确错误（由 books.js 汇总为 warning）
  const mfFail = mockFetch(() => resJson({}, 500))
  let failErr = null
  try { await extra.searchDoab({ query: 'x' }, { ...deps, fetch: mfFail }) } catch (e) { failErr = e }
  ok(Boolean(failErr && /http-500/.test(String(failErr.message))), '单源 500 抛出明确错误')

  console.log('== books.searchBooks 集成：多源合并 / 筛选排序分页 / 历史 / 缓存 / 警告 ==')
  const gutendexJson = { results: [{ id: 11, title: 'Pride and Prejudice', authors: [{ name: 'Austen, Jane' }], languages: ['en'], formats: { 'application/epub+zip': 'https://www.gutenberg.org/ebooks/11.epub', 'text/plain; charset=utf-8': 'https://www.gutenberg.org/files/11/11.txt' }, subjects: ['Classics'], download_count: 5000 }] }
  const olJson = { docs: [{ key: '/works/OL1W', title: 'Pride and Prejudice', author_name: ['Jane Austen'], first_publish_year: 1813, language: ['en'], ebook_access: 'public', ia: [], subject: ['Classics'] }] }
  const route = (url) => {
    if (url.includes('gutendex.com')) return resJson(gutendexJson)
    if (url.includes('openlibrary.org/search.json')) return resJson(olJson)
    if (url.includes('archive.org/advancedsearch')) return resJson({ response: { docs: [] } })
    if (url.includes('googleapis.com/books')) return resJson({ items: [] })
    if (url.includes('standardebooks.org')) return resText(opdsXml)
    if (url.includes('directory.doabooks.org')) return resJson({}, 500)
    if (url.includes('library.oapen.org')) return resJson([])
    if (url.includes('api.openalex.org')) return resJson(oaJson)
    if (url.includes('openstax.org')) return resJson({ data: [] })
    if (url.includes('api.libretexts.org')) return resJson({ results: [] })
    if (url.includes('open.umn.edu')) return resJson({ results: [] })
    if (url.includes('babel.hathitrust.org')) return resText('<html></html>')
    return resJson({}, 404)
  }
  const mfSearch = mockFetch(route)
  const sdeps = { ...deps, fetch: mfSearch, noCache: true }
  const sr = await books.searchBooks({ mode: 'name', query: 'Pride', pageSize: 10 }, sdeps)
  ok(sr.ok, 'searchBooks 集成搜索成功')
  ok(Array.isArray(sr.hits) && sr.hits.length >= 2, '多源合并后至少 2 本（Pride 小说 + 研究书）')
  ok(sr.hits.some((h) => /Pride and Prejudice/.test(h.title)), '合并结果包含 Pride and Prejudice')
  ok(sr.hits.some((h) => h.source === 'openalex' && h.rightsTier === 'open' && h.downloadable), '结果包含 OpenAlex 开放获取书并带版权分层')
  ok(sr.hits.every((h) => h.rightsTier && h.rightsLabel && h.workId && h.editionId), '每条结果都有 rightsTier/rightsLabel/workId/editionId')
  ok(sr.warnings.some((w) => w.includes('DOAB') && w.includes('http-500')), '单源失败进入 warnings 且不影响其他源')
  ok(sr.total >= 2 && sr.page === 1 && sr.pageSize === 10 && typeof sr.hasMore === 'boolean', '返回分页字段')
  ok(sr.facets && sr.facets.sources && sr.facets.rightsTiers, '返回分面统计')
  ok(Array.isArray(sr.history) && sr.history.some((h) => h.query === 'Pride'), '搜索历史已记录')
  ok(Array.isArray(sr.hot) && sr.hot.length > 0, '返回热词')
  ok(sr.normalizedQuery && sr.normalizedQuery.normalized === 'pride', '返回归一化查询信息')
  // 筛选 + 排序 + 分页
  const srFilter = await books.searchBooks({ mode: 'name', query: 'Pride', filters: { downloadableOnly: true, format: 'epub' }, sort: 'title', pageSize: 1, page: 1 }, { ...deps, fetch: mfSearch, noCache: true })
  ok(srFilter.ok && srFilter.hits.every((h) => h.downloadable) && srFilter.total >= 1, '集成：仅可下载 + 格式 epub 筛选生效')
  const srPage2 = await books.searchBooks({ mode: 'name', query: 'Pride', pageSize: 1, page: 2 }, { ...deps, fetch: mfSearch, noCache: true })
  ok(srPage2.ok && srPage2.page === 2 && srPage2.hits.length === 1, '集成：分页第 2 页返回 1 条')
  // 缓存命中（不再调用网络）
  const cacheDeps = { ...deps, fetch: mockFetch(route), noCache: false }
  const c1 = await books.searchBooks({ mode: 'name', query: 'Pride', pageSize: 10 }, cacheDeps)
  ok(c1.ok && c1.cached === false, '首次搜索写缓存')
  cacheDeps.fetch = mockFetch(() => { throw new Error('should-not-fetch') })
  const c2 = await books.searchBooks({ mode: 'name', query: 'Pride', pageSize: 10 }, cacheDeps)
  ok(c2.ok && c2.cached === true && c2.hits.length === c1.hits.length, '相同查询命中缓存（不访问网络）')

  console.log('== 下载增强：格式优先 EPUB > TXT > HTML > PDF / 校验 / 并发 / 去重 / 原子落盘 / 建索引 ==')
  const hitMulti = { key: 'multi1', source: 'gutendex', sourceId: '1', title: 'Multi Format', downloadable: true, formats: [
    { type: 'txt', url: 'https://www.gutenberg.org/files/1/1.txt', source: 'gutendex' },
    { type: 'epub', url: 'https://www.gutenberg.org/ebooks/1.epub', source: 'gutendex' },
    { type: 'pdf', url: 'https://www.gutenberg.org/files/1/1.pdf', source: 'gutendex' },
  ] }
  const rd1 = await books.resolveDownloadForHit(hitMulti, deps)
  eq(rd1.ok && rd1.format.type, 'epub', '格式优先：EPUB 优先于 TXT/PDF')
  const rd2 = await books.resolveDownloadForHit({ ...hitMulti, formats: [{ type: 'txt', url: 'https://www.gutenberg.org/files/1/1.txt', source: 'gutendex' }, { type: 'pdf', url: 'https://www.gutenberg.org/files/1/1.pdf', source: 'gutendex' }] }, deps)
  eq(rd2.ok && rd2.format.type, 'txt', '格式优先：无 EPUB 时 TXT 优先于 PDF')
  const rd3 = await books.resolveDownloadForHit({ ...hitMulti, formats: [{ type: 'pdf', url: 'https://www.gutenberg.org/files/1/1.pdf', source: 'gutendex' }] }, deps)
  eq(rd3.ok && rd3.format.type, 'pdf', '格式优先：仅 PDF 时 PDF 后置可用')
  const rd4 = await books.resolveDownloadForHit({ ...hitMulti, formats: [{ type: 'epub', url: 'https://evil.example/a.epub', source: 'gutendex' }] }, deps)
  ok(rd4.ok === false && rd4.error === 'no-format', '负控：非白名单主机的下载链接被拒绝')
  let pdfErr = null
  try { await books.downloadFormatBuffer({ type: 'pdf', url: 'https://www.gutenberg.org/a.pdf', source: 'gutendex' }, null, { fetch: mockFetch(() => ({ ok: true, status: 200, url: 'https://www.gutenberg.org/a.pdf', arrayBuffer: async () => Buffer.from('not a pdf') })) }) } catch (e) { pdfErr = e }
  ok(Boolean(pdfErr && pdfErr.code === 'not-pdf'), '负控：PDF 魔数校验拒绝非 PDF 内容')

  const epubBuf = await makeEpub()
  const dlHit = { key: 'gut-11', source: 'gutendex', sourceId: '11', title: 'Pride and Prejudice', authors: ['Jane Austen'], downloadable: true, formats: [{ type: 'epub', url: 'https://www.gutenberg.org/ebooks/11.epub', source: 'gutendex' }], license: 'public-domain' }
  books.HIT_CACHE.set('gut-11', dlHit)
  const events = []
  let doneResolve = null
  const donePromise = new Promise((res) => { doneResolve = res })
  const mfDl = mockFetch(() => ({ ok: true, status: 200, url: 'https://www.gutenberg.org/ebooks/11.epub', headers: { get: () => 'application/epub+zip' }, arrayBuffer: async () => epubBuf.buffer.slice(epubBuf.byteOffset, epubBuf.byteOffset + epubBuf.byteLength), text: async () => '' }))
  const dres = books.downloadBooks({ keys: ['gut-11', 'gut-11'], concurrency: 2, rateDelayMs: 0 }, { ...deps, fetch: mfDl, onEvent: (ev) => { events.push(ev); if (ev.type === 'done') doneResolve(ev) } })
  ok(dres.ok && dres.keys.length === 1, '下载任务去重（同一 key 只下一次）')
  const doneEv = await Promise.race([donePromise, new Promise((r) => setTimeout(() => r(null), 15000))])
  ok(Boolean(doneEv && doneEv.success === 1), '下载完成 success=1')
  ok(fs.existsSync(path.join(BOOKS_ROOT, 'gut-11', 'meta.json')) && fs.existsSync(path.join(BOOKS_ROOT, 'gut-11', 'content.md')) && fs.existsSync(path.join(BOOKS_ROOT, 'gut-11', 'original.epub')), '原子落盘 meta/content/original 均存在')
  ok(fs.readFileSync(path.join(BOOKS_ROOT, 'gut-11', 'content.md'), 'utf8').includes('监督学习需要带标签的数据'), 'EPUB 正文提取正确')
  const idxSt1 = indexCore.indexStatus(deps)
  ok(idxSt1.ok && idxSt1.exists && idxSt1.indexed === 1 && idxSt1.stale === false && idxSt1.engine === 'fts5-trigram+like', '下载完成自动建全文索引')
  const shAfterDl = books.getShelf({}, deps)
  ok(shAfterDl.ok && shAfterDl.items.some((x) => x.key === 'gut-11' && x.status === 'want'), '下载完成自动登记书架（想读）')

  console.log('== 全文检索：FTS5 trigram + 2 字 LIKE 回退 + 片段/章节定位 + 删除清理 ==')
  const fts3 = indexCore.searchIndex({ query: '机器学习' }, deps)
  ok(fts3.ok && fts3.engine === 'fts5-trigram' && fts3.total >= 1 && fts3.results[0].bookKey === 'gut-11', '≥3 字查询走 FTS5 trigram 命中')
  ok(fts3.results[0].snippet.includes('机器学习') && fts3.results[0].heading.includes('第一章'), '返回命中片段与章节定位')
  const fts2 = indexCore.searchIndex({ query: '机器' }, deps)
  ok(fts2.ok && fts2.engine === 'like' && fts2.total >= 1 && fts2.results[0].snippet.includes('机器'), '2 字中文查询走 LIKE 回退命中')
  const ftsMiss = indexCore.searchIndex({ query: '量子纠缠不存在的词' }, deps)
  ok(ftsMiss.ok && ftsMiss.total === 0, '不存在的词返回 0 条')
  const ftsBook = indexCore.searchIndex({ query: '监督学习', bookKey: 'gut-11' }, deps)
  ok(ftsBook.ok && ftsBook.total === 1, '按 bookKey 限定书内检索')
  const ftsOther = indexCore.searchIndex({ query: '监督学习', bookKey: 'other-book' }, deps)
  ok(ftsOther.ok && ftsOther.total === 0, '限定其他书返回 0 条')
  const emptyQ = indexCore.searchIndex({ query: '  ' }, deps)
  ok(emptyQ.ok === false && emptyQ.error === 'empty-query', '空查询明确拒绝')
  const rebuild = indexCore.rebuildIndex(deps)
  ok(rebuild.ok && rebuild.indexed === 1, '重建索引成功')

  console.log('== 书架管理 / 本地导入 / Calibre 只读 / 查重 / 备份恢复 ==')
  const up1 = books.updateShelf({ key: 'gut-11', patch: { status: 'reading', favorite: true, tags: ['经典', '英语'], rating: 5 } }, deps)
  ok(up1.ok && up1.item.status === 'reading' && up1.item.favorite && up1.item.tags.includes('经典') && up1.item.rating === 5, '书架更新状态/收藏/标签/评分')
  const upBad = books.updateShelf({ key: 'gut-11', patch: { rating: 99, status: 'bogus' } }, deps)
  ok(upBad.ok && upBad.item.rating === 5 && upBad.item.status === 'reading', '非法状态/评分归一化不越界')
  const shelfReading = books.getShelf({ status: 'reading' }, deps)
  ok(shelfReading.ok && shelfReading.items.length === 1 && shelfReading.items[0].key === 'gut-11' && shelfReading.items[0].rightsTier === 'public-domain', '按状态筛选（在读）+ 版权分层')
  ok(books.getShelf({ status: 'favorite' }, deps).items.length === 1, '收藏书架筛选')
  ok(books.getShelf({ tag: '经典' }, deps).items.length === 1, '标签筛选')
  ok(books.getShelf({ query: 'Pride' }, deps).items.length === 1, '书架内搜索')
  ok(books.getShelf({ status: 'finished' }, deps).items.length === 0, '未读状态为空')
  ok(shelfReading.statusCounts.reading === 1 && shelfReading.statusCounts.favorite === 1 && shelfReading.stats.count === 1, '书架状态计数与磁盘统计')

  // 本地导入：txt / md / 重复 / 不支持格式
  const txtFile = path.join(ROOT, '我的笔记.txt')
  const mdFile = path.join(ROOT, '读书笔记.md')
  const badFile = path.join(ROOT, 'bad.exe')
  fs.writeFileSync(txtFile, '这是本地导入的中文书籍内容。\n第二章 线性代数与概率论基础。', 'utf8')
  fs.writeFileSync(mdFile, '# 机器学习笔记\n\n监督学习与无监督学习的区别。', 'utf8')
  fs.writeFileSync(badFile, 'binary', 'utf8')
  const imp = books.importLocalBooks({ paths: [txtFile, mdFile, badFile] }, deps)
  ok(imp.ok && imp.imported === 2 && imp.errors.length === 1 && imp.items.filter((x) => !x.duplicate).length === 2, '本地导入 TXT/MD 成功、不支持格式报错')
  ok(imp.errors[0].error.includes('不支持的格式'), '本地导入非法格式错误明确')
  const localKey = imp.items.find((x) => x.title === '我的笔记').key
  ok(/^local-/.test(localKey), '本地导入 key 为 local-<hash>')
  ok(store.exists(localKey, deps), '本地导入书籍落盘')
  const localShelf = books.getShelf({ query: '我的笔记' }, deps)
  ok(localShelf.ok && localShelf.items.length === 1 && localShelf.items[0].rightsTier === 'user-imported', '本地导入进入书架并标用户导入分层')
  const impDup = books.importLocalBooks({ paths: [txtFile] }, deps)
  ok(impDup.ok && impDup.duplicates === 1 && impDup.imported === 0, '重复导入按 hash 去重跳过')
  const idxAfterLocal = indexCore.indexStatus(deps)
  ok(idxAfterLocal.indexed === 3, '本地导入自动建索引（总 3 本）')
  const ftsLocal = indexCore.searchIndex({ query: '概率论' }, deps)
  ok(ftsLocal.ok && ftsLocal.total === 1 && ftsLocal.results[0].title === '我的笔记', '本地导入书籍可全文检索')

  // Calibre 只读导入（metadata.db + 书文件夹）
  const calDir = path.join(ROOT, 'calibre')
  const calBookDir = path.join(calDir, 'Author', 'Calibre Book (1)')
  fs.mkdirSync(calBookDir, { recursive: true })
  fs.writeFileSync(path.join(calBookDir, 'calibre-book.txt'), 'Calibre 导入的书籍正文：数据结构与算法。', 'utf8')
  const { DatabaseSync } = require('node:sqlite')
  const calDb = new DatabaseSync(path.join(calDir, 'metadata.db'))
  calDb.exec('CREATE TABLE books (id INTEGER PRIMARY KEY, title TEXT, author_sort TEXT, path TEXT)')
  calDb.prepare('INSERT INTO books(id,title,author_sort,path) VALUES (?,?,?,?)').run(1, 'Calibre Book', 'Author, A.', 'Author/Calibre Book (1)')
  calDb.close()
  const dbBefore = fs.readFileSync(path.join(calDir, 'metadata.db'))
  const cal = books.calibreImport({ dir: calDir }, deps)
  ok(cal.ok && cal.readOnly === true && cal.found === 1 && cal.imported === 1, 'Calibre 只读导入成功（metadata.db 读取）')
  const dbAfter = fs.readFileSync(path.join(calDir, 'metadata.db'))
  ok(dbBefore.equals(dbAfter), 'Calibre metadata.db 未被修改（只读）')
  const calShelf = books.getShelf({ query: 'Calibre Book' }, deps)
  ok(calShelf.ok && calShelf.items.length === 1 && calShelf.items[0].source === 'calibre', 'Calibre 导入书籍进入书架并标来源 calibre')
  // 无 metadata.db 的目录扫描回退
  const calDir2 = path.join(ROOT, 'calibre2')
  fs.mkdirSync(calDir2, { recursive: true })
  fs.writeFileSync(path.join(calDir2, 'fallback.md'), '# 回退扫描书籍\n\n没有 metadata.db 时的目录扫描。', 'utf8')
  const cal2 = books.calibreImport({ dir: calDir2 }, deps)
  ok(cal2.ok && cal2.readOnly === true && cal2.imported === 1, 'Calibre 无数据库时回退目录扫描导入')

  // 查重合并
  const txt2 = path.join(ROOT, '重复标题.txt')
  fs.writeFileSync(txt2, '另一个不同内容的文件，但标题与作者相同用于查重。', 'utf8')
  const imp2 = books.importLocalBooks({ paths: [txt2], authors: ['同名作者'] }, deps)
  const k2 = imp2.items[0].key
  // 构造同 work 的另一本书：手动 saveBook 同标题同作者
  const dupBuf = Buffer.from('同一本书的另一版本内容。', 'utf8')
  const dupSaved = store.saveBook({ key: 'local-dupbook001', title: '重复标题', authors: ['同名作者'], source: 'user-import', downloadable: true }, { type: 'txt', source: 'user-import' }, dupBuf, { deps })
  ok(dupSaved.ok, '创建同 Work 第二本书用于查重')
  books.updateShelf({ key: k2, patch: { tags: ['保留标签'], favorite: true } }, deps)
  books.updateShelf({ key: 'local-dupbook001', patch: { tags: ['合并标签'], status: 'reading' } }, deps)
  const dd = books.findDuplicates(deps)
  ok(dd.ok && dd.groups.some((g) => g.items.some((x) => x.key === 'local-dupbook001') && g.items.some((x) => x.key === k2)), '查重发现同 Work 重复组')
  const group = dd.groups.find((g) => g.items.some((x) => x.key === 'local-dupbook001'))
  const keepKey = group.items.find((x) => x.key === k2).key
  const removeKeys = group.items.filter((x) => x.key !== keepKey).map((x) => x.key)
  const mg = books.mergeDuplicates({ keepKey, removeKeys }, deps)
  ok(mg.ok && mg.removed >= 1 && !store.exists('local-dupbook001', deps), '查重合并删除重复项（保留指定项）')
  const keepShelf = books.getShelf({ query: '重复标题' }, deps).items.find((x) => x.key === keepKey)
  ok(keepShelf && keepShelf.tags.includes('合并标签') && keepShelf.tags.includes('保留标签') && keepShelf.favorite && keepShelf.status === 'reading', '查重合并保留项合并标签/收藏/状态')

  // 备份 / 恢复
  const bk = books.backupShelf(deps)
  ok(bk.ok && fs.existsSync(bk.file) && bk.count >= 3, '书架备份生成 JSON 文件')
  const shBeforeRestore = books.getShelf({}, deps).items.length
  // 清空 shelf 文件模拟丢失
  fs.rmSync(shelf.shelfFile(deps), { force: true })
  const rs = books.restoreShelf({ path: bk.file }, deps)
  ok(rs.ok && rs.restored >= 3, '书架备份恢复成功')
  ok(books.getShelf({}, deps).items.length === shBeforeRestore, '恢复后书架条目数量一致')
  const rsBad = books.restoreShelf({ path: path.join(ROOT, 'nope.json') }, deps)
  ok(rsBad.ok === false && rsBad.error === 'invalid-backup', '负控：损坏/不存在备份文件拒绝')

  // 删除书籍同步清理索引与书架
  const delKey = imp.items.find((x) => x.title === '读书笔记').key
  const del = books.removeBook({ key: delKey }, deps)
  ok(del.ok && !store.exists(delKey, deps), '删除书籍移除目录')
  ok(!books.getShelf({}, deps).items.some((x) => x.key === delKey), '删除书籍同步移除书架记录')
  ok(indexCore.searchIndex({ query: '监督学习与无监督学习' }, deps).total === 0, '删除书籍同步清理全文索引')

  // 历史与来源配置
  const histClear = books.searchHistory({ clear: true }, deps)
  ok(histClear.ok && histClear.items.length === 0 && histClear.hot.length > 0, '清空搜索历史（保留热词）')
  const srcCfg = books.booksSources({}, deps)
  ok(srcCfg.ok && srcCfg.sources.length === 9, 'booksSources 返回新增数据源状态')
  const srcUpd = books.booksSources({ config: { doab: { enabled: false } } }, deps)
  ok(srcUpd.ok && srcUpd.updated === true && srcUpd.config.doab.enabled === false, '数据源配置可更新（禁用 DOAB）')
  books.booksSources({ config: { doab: { enabled: true } } }, deps)

  console.log('== IPC 注册 ==')
  const channels = []
  registerBooksIpc({ ipcMain: { handle: (c) => channels.push(c) }, appendAppLog: () => {} })
  ok(channels.length === 32, 'books IPC 注册 32 个通道（原有 6 + M3c 12 + M4d 14）')
  ok(channels.includes('books:shelf') && channels.includes('books:fulltextSearch') && channels.includes('books:calibreImport') && channels.includes('books:sources'), '关键新增通道存在')

  console.log('')
  console.log(`=== test-m3c 结果：${pass} PASS / ${fail} FAIL ===`)
  if (fail) console.log('失败项：' + failures.join('；'))
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('test-m3c 异常：', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(1)
})
