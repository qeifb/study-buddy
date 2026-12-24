'use strict'

// 书籍元数据质量与检索体验（M3c / 计划 2.8 P0）：
// Work/edition 两级模型、版权分层、作者规范化、繁简/拼音/别名归一化、自然语言找书、筛选/排序/分页
const crypto = require('node:crypto')

const RIGHTS_TIERS = ['public-domain', 'open', 'borrow-only', 'catalog-only', 'user-imported']
const RIGHTS_LABEL = {
  'public-domain': '公版',
  open: '开放获取',
  'borrow-only': '仅借阅',
  'catalog-only': '仅目录',
  'user-imported': '本地导入',
}
const RIGHTS_DESC = {
  'public-domain': '版权已进入公有领域；本应用不提供下载，仅提供来源网址在线阅读/获取入口',
  open: '开放获取（OA）资源；本应用不提供下载，仅提供来源网址在线阅读/获取入口',
  'borrow-only': '仅可借阅或受限访问，本应用不提供下载，仅展示目录与来源网址',
  'catalog-only': '仅目录/外部链接，本应用不提供下载，仅提供来源网址/在线阅读入口',
  'user-imported': '用户本地导入，版权与使用责任由用户承担',
}

function normText(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function clean(v) { return v === undefined || v === null ? '' : String(v).trim() }

// 繁→简常用字映射（覆盖检索高频字，完整繁简转换可由用户/系统扩展）
const TRAD_TO_SIMP = {
  機: '机', 器: '器', 學: '学', 習: '习', 圖: '图', 書: '书', 論: '论', 國: '国', 語: '语', 數: '数', 電: '电', 腦: '脑', 網: '网', 絡: '络', 體: '体', 歷: '历', 史: '史', 經: '经', 濟: '济', 設: '设', 計: '计', 藝: '艺', 術: '术', 醫: '医', 藥: '药', 農: '农', 業: '业', 環: '环', 境: '境', 資: '资', 訊: '讯', 軟: '软', 體: '体', 開: '开', 發: '发', 項: '项', 目: '目', 管: '管', 理: '理', 心: '心', 理: '理', 社: '社', 會: '会', 科: '科', 普: '普', 讀: '读', 寫: '写', 作: '作', 文: '文', 獻: '献', 詩: '诗', 詞: '词', 戲: '戏', 劇: '剧', 紅: '红', 樓: '楼', 夢: '梦', 傳: '传', 記: '记', 評: '评', 註: '注', 譯: '译', 著: '著', 說: '说', 話: '话', 語: '语', 言: '言', 辭: '辞', 典: '典', 語: '语', 法: '法', 句: '句', 讀: '读', 本: '本', 書: '书', 單: '单', 元: '元', 測: '测', 驗: '验', 評: '评', 估: '估', 資: '资', 料: '料', 結: '结', 構: '构', 與: '与', 算: '算', 法: '法', 程: '程', 式: '式', 設: '设', 計: '计', 模: '模', 型: '型', 機: '机', 率: '率', 統: '统', 計: '计', 線: '线', 性: '性', 代: '代', 數: '数', 幾: '几', 何: '何', 微: '微', 積: '积', 分: '分', 物: '物', 理: '理', 化: '化', 學: '学', 生: '生', 物: '物', 醫: '医', 學: '学', 心: '心', 理: '理', 教: '教', 育: '育', 社: '社', 會: '会', 學: '学', 政: '政', 治: '治', 經: '经', 濟: '济', 管: '管', 理: '理', 法: '法', 律: '律', 哲: '哲', 學: '学', 歷: '历', 史: '史', 文: '文', 學: '学', 藝: '艺', 術: '术', 音: '音', 樂: '乐', 美: '美', 術: '术', 設: '设', 計: '计', 建: '建', 築: '筑', 工: '工', 程: '程', 計: '计', 算: '算', 機: '机', 網: '网', 絡: '络', 安: '安', 全: '全', 人: '人', 工: '工', 智: '智', 能: '能', 機: '机', 器: '器', 學: '学', 習: '习', 深: '深', 度: '度', 學: '学', 習: '习', 神: '神', 經: '经', 網: '网', 絡: '络',
}
const TRAD_KEYS = Object.keys(TRAD_TO_SIMP)
// 常见字拼音（用于拼音首字母归一化；仅覆盖常用检索字，未知字跳过）
const PINYIN = {
  机: 'ji', 器: 'qi', 学: 'xue', 习: 'xi', 深: 'shen', 度: 'du', 教: 'jiao', 育: 'yu', 技: 'ji', 术: 'shu', 红: 'hong', 楼: 'lou', 梦: 'meng', 三: 'san', 国: 'guo', 演: 'yan', 义: 'yi', 水: 'shui', 浒: 'hu', 传: 'zhuan', 西: 'xi', 游: 'you', 记: 'ji', 人: 'ren', 工: 'gong', 智: 'zhi', 能: 'neng', 数: 'shu', 据: 'ju', 结: 'jie', 构: 'gou', 算: 'suan', 法: 'fa', 计: 'ji', 算: 'suan', 机: 'ji', 网: 'wang', 络: 'luo', 安: 'an', 全: 'quan', 物: 'wu', 理: 'li', 化: 'hua', 生: 'sheng', 物: 'wu', 文: 'wen', 献: 'xian', 写: 'xie', 作: 'zuo', 论: 'lun', 语: 'yu', 言: 'yan', 历: 'li', 史: 'shi', 哲: 'zhe', 经: 'jing', 济: 'ji', 管: 'guan', 理: 'li', 心: 'xin', 理: 'li', 社: 'she', 会: 'hui', 政: 'zheng', 治: 'zhi', 法: 'fa', 律: 'lv', 艺: 'yi', 术: 'shu', 音: 'yin', 乐: 'yue', 美: 'mei', 建: 'jian', 筑: 'zhu', 工: 'gong', 程: 'cheng', 科: 'ke', 普: 'pu', 读: 'du', 书: 'shu', 图: 'tu', 书: 'shu', 馆: 'guan', 电: 'dian', 脑: 'nao', 软: 'ruan', 件: 'jian', 开: 'kai', 发: 'fa', 项: 'xiang', 目: 'mu', 经: 'jing', 典: 'dian', 诗: 'shi', 词: 'ci', 戏: 'xi', 剧: 'ju', 中: 'zhong', 文: 'wen', 英: 'ying', 语: 'yu', 简: 'jian', 体: 'ti', 繁: 'fan', 体: 'ti', 古: 'gu', 籍: 'ji', 医: 'yi', 药: 'yao', 农: 'nong', 业: 'ye', 环: 'huan', 境: 'jing', 资: 'zi', 讯: 'xun', 社: 'she', 会: 'hui', 学: 'xue', 术: 'shu', 研: 'yan', 究: 'jiu', 方: 'fang', 法: 'fa', 实: 'shi', 验: 'yan', 报: 'bao', 告: 'gao', 论: 'lun', 文: 'wen', 写: 'xie', 作: 'zuo', 指: 'zhi', 南: 'nan', 入: 'ru', 门: 'men', 基: 'ji', 础: 'chu', 进: 'jin', 阶: 'jie', 高: 'gao', 级: 'ji', 初: 'chu', 中: 'zhong',
}

const ALIASES = {
  石头记: '红楼梦',
  计算机科学导论: '计算机科学概论',
  ai: '人工智能',
  ml: '机器学习',
  dl: '深度学习',
  nlp: '自然语言处理',
  cv: '计算机视觉',
}

function toSimplified(s) {
  let out = ''
  for (const ch of String(s || '')) out += TRAD_TO_SIMP[ch] || ch
  return out
}

function pinyinInitials(s) {
  let out = ''
  for (const ch of String(s || '')) {
    const py = PINYIN[ch]
    if (py) out += py[0]
    else if (/[a-z0-9]/i.test(ch)) out += ch.toLowerCase()
  }
  return out
}

function normalizeQuery(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw).trim()
  const original = s
  // 自然语言找书：去掉常见口语前后缀
  s = s.replace(/^(?:请|帮我|我想|我要|想)?(?:找|查|搜|搜索|寻找|推荐)(?:一下|一找|一本|一些|几本)?/u, '')
  s = s.replace(/^(?:有关|关于|讲|介绍|研究)/u, '')
  s = s.replace(/(?:的书|的书籍|的电子书|电子书|书籍|的书本|方面的书|相关书籍)$/u, '')
  s = s.replace(/^[《「“"'《]+|[》」”"'》]+$/g, '').trim()
  s = s.replace(/\s+/g, ' ').trim()
  const simplified = toSimplified(s)
  const normalized = simplified.toLowerCase().replace(/\s+/g, '')
  const aliasKey = normalized
  const alias = ALIASES[aliasKey] || ALIASES[normalized] || ''
  const pinyin = pinyinInitials(simplified.replace(/\s+/g, ''))
  const initialQuery = original !== s
  return { raw: original, query: simplified || original, normalized: alias ? toSimplified(alias).toLowerCase().replace(/\s+/g, '') : normalized, alias, pinyin, isNaturalLanguage: initialQuery }
}

function isPinyinQuery(q) {
  return /^[a-z]{2,20}$/.test(String(q || '')) && !/^(ai|ml|dl|nlp|cv)$/.test(String(q || ''))
}

function inferRightsTier(hit, opts) {
  const h = hit && typeof hit === 'object' ? hit : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  if (h.rightsTier && RIGHTS_TIERS.includes(h.rightsTier)) return h.rightsTier
  const src = String(h.source || '')
  const lic = String(h.license || '').toLowerCase()
  if (h.userImported || src === 'user-import' || src === 'calibre' || src === 'local') return 'user-imported'
  if (o.borrowOnly || h.borrowable || h.borrowOnly) return 'borrow-only'
  if (src === 'standardebooks' || src === 'gutendex' || /public[- ]?domain|publicdomain|cc0|公有领域|公版/.test(lic)) return 'public-domain'
  if (src === 'doab' || src === 'oapen' || src === 'openalex' || src === 'openstax' || src === 'libretexts' || src === 'open-textbooks' || /^cc|creativecommons|open access|oa/.test(lic)) return 'open'
  if (h.downloadable) return /public|gutenberg|standard/.test(src) ? 'public-domain' : 'open'
  return 'catalog-only'
}

function workIdOf(h) {
  const h2 = h && typeof h === 'object' ? h : {}
  if (h2.workId) return String(h2.workId)
  const t = normText(h2.title || h2.fullTitle || '')
  const a = normText((Array.isArray(h2.authors) ? h2.authors[0] : h2.authors) || '')
  if (!t) return ''
  return 'wk_' + crypto.createHash('sha1').update(`${t}|${a}`).digest('hex').slice(0, 12)
}

function editionIdOf(h) {
  const h2 = h && typeof h === 'object' ? h : {}
  if (h2.editionId) return String(h2.editionId)
  if (h2.isbn13) return `isbn13:${h2.isbn13}`
  if (h2.isbn10) return `isbn10:${h2.isbn10}`
  return `ed:${h2.source || 'unknown'}:${h2.sourceId || h2.key || ''}`
}

function normalizeHit(h, opts) {
  const x = h && typeof h === 'object' ? h : {}
  const out = { ...x }
  out.authors = Array.isArray(x.authors) ? x.authors.map(String) : (x.authors ? [String(x.authors)] : [])
  out.subjects = Array.isArray(x.subjects) ? x.subjects.map(String).slice(0, 12) : (typeof x.subjects === 'string' && x.subjects ? x.subjects.split(/[;,；，]/).map((s) => s.trim()).filter(Boolean).slice(0, 12) : [])
  out.series = String(x.series || '')
  out.rating = Number.isFinite(Number(x.rating)) ? Math.max(0, Math.min(5, Number(x.rating))) : null
  out.popularity = Number.isFinite(Number(x.popularity)) ? Number(x.popularity) : (Number.isFinite(Number(x.citedByCount)) ? Number(x.citedByCount) : 0)
  out.workId = workIdOf(out)
  out.editionId = editionIdOf(out)
  out.rightsTier = inferRightsTier(out, opts)
  out.rightsLabel = RIGHTS_LABEL[out.rightsTier] || out.rightsTier
  out.rightsDesc = RIGHTS_DESC[out.rightsTier] || ''
  out.externalOnly = Boolean(x.externalOnly)
  out.authorIds = x.authorIds && typeof x.authorIds === 'object' ? { ...x.authorIds } : {}
  if (!out.year && out.publishDate) {
    const m = /(\d{4})/.exec(String(out.publishDate))
    if (m) out.year = m[1]
  }
  out.year = String(out.year || '')
  out.language = String(out.language || '')
  out.formats = Array.isArray(out.formats) ? out.formats : []
  return out
}

function normalizeHits(hits, opts) {
  return (Array.isArray(hits) ? hits : []).map((h) => normalizeHit(h, opts))
}

function applyFilters(hits, filters, ctx) {
  const f = filters && typeof filters === 'object' ? filters : {}
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  const downloaded = c.downloadedKeys instanceof Set ? c.downloadedKeys : new Set(Array.isArray(c.downloadedKeys) ? c.downloadedKeys : [])
  const list = Array.isArray(hits) ? hits : []
  const sourceSet = Array.isArray(f.sources) && f.sources.length ? new Set(f.sources.map(String)) : (f.source ? new Set([String(f.source)]) : null)
  const lang = clean(f.language).toLowerCase()
  const format = clean(f.format).toLowerCase()
  const subject = clean(f.subject).toLowerCase()
  const yearMin = Number(f.yearMin) || 0
  const yearMax = Number(f.yearMax) || 0
  const onlyDl = Boolean(f.downloadableOnly || f.onlyDownloadable)
  const onlyNotDl = Boolean(f.onlyNotDownloaded)
  const rights = f.rightsTier ? String(f.rightsTier) : ''
  return list.filter((h) => {
    if (!h) return false
    if (sourceSet && !sourceSet.has(String(h.source || '')) && !(Array.isArray(h.sources) && h.sources.some((s) => sourceSet.has(String(s.source || ''))))) return false
    if (lang && !String(h.language || '').toLowerCase().includes(lang)) return false
    if (format && !(Array.isArray(h.formats) && h.formats.some((x) => String(x && x.type || '').toLowerCase() === format))) return false
    if (subject && !(Array.isArray(h.subjects) && h.subjects.some((s) => String(s).toLowerCase().includes(subject)))) return false
    if (yearMin && Number(h.year || String(h.publishDate || '').slice(0, 4)) < yearMin) return false
    if (yearMax && Number(h.year || String(h.publishDate || '').slice(0, 4)) > yearMax) return false
    if (onlyDl && !h.downloadable) return false
    if (onlyNotDl && downloaded.has(String(h.key || ''))) return false
    if (rights && h.rightsTier !== rights) return false
    return true
  })
}

function relevanceScore(hit, q) {
  const h = hit || {}
  const nq = normText(q)
  if (!nq) return 0
  const title = normText(h.fullTitle || h.title || '')
  const authors = normText((h.authors || []).join(' '))
  let score = 0
  if (title === nq) score += 100
  else if (title.startsWith(nq)) score += 70
  else if (title.includes(nq)) score += 50
  if (authors.includes(nq)) score += 20
  if (Array.isArray(h.subjects) && h.subjects.some((s) => normText(s).includes(nq))) score += 10
  if (h.downloadable) score += 8
  score += Math.min(10, Math.log10(1 + (Number(h.popularity) || 0)) * 3)
  if (h.rightsTier === 'public-domain') score += 3
  return score
}

function sortHits(hits, sort, query) {
  const list = (Array.isArray(hits) ? hits : []).slice()
  const mode = String(sort || 'relevance')
  if (mode === 'year') return list.sort((a, b) => Number(b.year || String(b.publishDate || '').slice(0, 4) || 0) - Number(a.year || String(a.publishDate || '').slice(0, 4) || 0) || String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'))
  if (mode === 'popularity') return list.sort((a, b) => (Number(b.popularity) || 0) - (Number(a.popularity) || 0))
  if (mode === 'rating') return list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || (Number(b.popularity) || 0) - (Number(a.popularity) || 0))
  if (mode === 'title') return list.sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'))
  // relevance
  return list.sort((a, b) => relevanceScore(b, query) - relevanceScore(a, query) || String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'))
}

function paginate(hits, page, pageSize) {
  const list = Array.isArray(hits) ? hits : []
  const ps = Math.max(1, Math.min(100, Number(pageSize) || 12))
  const total = list.length
  const totalPages = Math.max(1, Math.ceil(total / ps))
  const p = Math.max(1, Math.min(totalPages, Number(page) || 1))
  const start = (p - 1) * ps
  return { items: list.slice(start, start + ps), total, page: p, pageSize: ps, totalPages, hasMore: p < totalPages }
}

function buildFacets(hits, ctx) {
  const list = Array.isArray(hits) ? hits : []
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  const downloaded = c.downloadedKeys instanceof Set ? c.downloadedKeys : new Set(Array.isArray(c.downloadedKeys) ? c.downloadedKeys : [])
  const sources = {}
  const languages = {}
  const years = {}
  const formats = {}
  const rights = {}
  const subjects = {}
  let downloadable = 0
  let downloadedCount = 0
  for (const h of list) {
    if (!h) continue
    const s = String(h.source || 'unknown')
    sources[s] = (sources[s] || 0) + 1
    const lang = String(h.language || '未标注').split(/[,\s/]+/)[0] || '未标注'
    languages[lang] = (languages[lang] || 0) + 1
    const y = String(h.year || String(h.publishDate || '').slice(0, 4) || '未知')
    years[y] = (years[y] || 0) + 1
    for (const f of Array.isArray(h.formats) ? h.formats : []) {
      const t = String(f && f.type || '').toLowerCase()
      if (t) formats[t] = (formats[t] || 0) + 1
    }
    const rt = String(h.rightsTier || 'unknown')
    rights[rt] = (rights[rt] || 0) + 1
    for (const sub of Array.isArray(h.subjects) ? h.subjects : []) subjects[sub] = (subjects[sub] || 0) + 1
    if (h.downloadable) downloadable++
    if (downloaded.has(String(h.key || ''))) downloadedCount++
  }
  return { sources, languages, years, formats, rightsTiers: rights, subjects, downloadable, downloaded: downloadedCount }
}

module.exports = {
  RIGHTS_TIERS,
  RIGHTS_LABEL,
  RIGHTS_DESC,
  TRAD_TO_SIMP,
  normText,
  toSimplified,
  pinyinInitials,
  normalizeQuery,
  isPinyinQuery,
  inferRightsTier,
  workIdOf,
  editionIdOf,
  normalizeHit,
  normalizeHits,
  applyFilters,
  relevanceScore,
  sortHits,
  paginate,
  buildFacets,
}
