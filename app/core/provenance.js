'use strict'

// 溯源与引用系统（M1 / 计划 1.3）：
// - 统一锚点结构；引文归一化匹配核验；来源变更检测；上下文用量透明。
const crypto = require('node:crypto')

const ORIGINS = ['source', 'inference', 'external', 'unstated']
const ORIGIN_LABELS = {
  source: '原文',
  inference: '推断',
  external: '外部知识',
  unstated: '资料未提及',
}
const LOCATOR_KEYS = ['timestamp', 'page', 'chapter', 'paragraph', 'cfi', 'url', 'selector', 'slide', 'line']

function sha256(text) {
  return crypto.createHash('sha256').update(String(text === undefined || text === null ? '' : text), 'utf8').digest('hex')
}

// 引文匹配归一化：NFKC、去空白与零宽字符、小写
function normalizeForMatch(text) {
  return String(text === undefined || text === null ? '' : text)
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function hashQuote(quote) {
  return 'sha256:' + sha256(normalizeForMatch(quote))
}

function normalizeOrigin(origin) {
  const s = String(origin || '').trim().toLowerCase()
  return ORIGINS.includes(s) ? s : 'inference'
}

function normalizeLocator(locator) {
  const out = {}
  if (!locator || typeof locator !== 'object') return out
  for (const k of LOCATOR_KEYS) {
    const v = locator[k]
    if (v === undefined || v === null || v === '') continue
    out[k] = typeof v === 'number' ? v : String(v)
  }
  return out
}

function createAnchor(input) {
  const a = input && typeof input === 'object' ? input : {}
  const quote = String(a.quote === undefined || a.quote === null ? '' : a.quote).trim().slice(0, 500)
  return {
    sourceId: String(a.sourceId || '').trim(),
    locator: normalizeLocator(a.locator),
    quote,
    quoteHash: quote ? hashQuote(quote) : '',
    snapshotId: String(a.snapshotId || '').trim(),
    verified: false,
  }
}

// 归一化子串匹配：引文必须存在于对应快照/原文文本中才算 verified
function verifyAnchor(anchor, snapshotText) {
  const base = anchor && typeof anchor === 'object' ? { ...anchor } : {}
  const quote = String(base.quote || '').trim()
  if (!base.sourceId) return { ...base, verified: false }
  if (!quote) return { ...base, quoteHash: '', verified: false }
  const norm = normalizeForMatch(snapshotText)
  const q = normalizeForMatch(quote)
  const verified = q.length >= 2 && norm.includes(q)
  return { ...base, quoteHash: hashQuote(quote), verified }
}

// getText(sourceId, snapshotId) → string | null；找不到文本的锚点一律 verified:false
function verifyAnchors(anchors, getText) {
  const list = Array.isArray(anchors) ? anchors : []
  const fn = typeof getText === 'function' ? getText : () => ''
  return list.map((a) => {
    const src = a && typeof a === 'object' ? a : {}
    let text = ''
    try { text = fn(String(src.sourceId || ''), String(src.snapshotId || '')) || '' } catch { text = '' }
    return verifyAnchor(src, text)
  })
}

function sourceChanged(ref, currentHash) {
  if (!ref || !currentHash) return false
  const want = String(ref.hash || '').trim()
  if (!want) return false
  return want !== String(currentHash).trim()
}

function buildContextUsage(input) {
  const p = input && typeof input === 'object' ? input : {}
  const sources = (Array.isArray(p.sources) ? p.sources : []).map((s) => {
    const x = s && typeof s === 'object' ? s : {}
    const total = Math.max(0, Number(x.totalChars) || 0)
    const used = Math.max(0, Math.min(total || Number(x.charsUsed) || 0, Number(x.charsUsed) || 0))
    const item = {
      sourceId: String(x.sourceId || ''),
      charsUsed: used,
      totalChars: total,
      ranges: Array.isArray(x.ranges) ? x.ranges : [],
    }
    if (x.hash) item.hash = String(x.hash)
    return item
  })
  const sumUsed = sources.reduce((n, s) => n + s.charsUsed, 0)
  return {
    charsSent: Math.max(0, Number(p.charsSent) || sumUsed),
    truncated: Boolean(p.truncated) || sources.some((s) => s.totalChars > 0 && s.charsUsed < s.totalChars),
    sources,
  }
}

function locatorLabel(anchor) {
  const loc = anchor && anchor.locator && typeof anchor.locator === 'object' ? anchor.locator : {}
  if (loc.timestamp !== undefined && loc.timestamp !== null && loc.timestamp !== '') {
    const n = Number(loc.timestamp)
    if (Number.isFinite(n) && n >= 0) {
      const s = Math.floor(n)
      const mm = String(Math.floor(s / 60)).padStart(2, '0')
      const ss = String(s % 60).padStart(2, '0')
      return `${mm}:${ss}`
    }
    return String(loc.timestamp)
  }
  if (loc.page) return `第 ${loc.page} 页`
  if (loc.chapter) return `章节：${loc.chapter}`
  if (loc.paragraph !== undefined) return `第 ${loc.paragraph} 段`
  if (loc.slide !== undefined) return `第 ${loc.slide} 页`
  if (loc.url) return String(loc.url).slice(0, 120)
  return ''
}

module.exports = {
  ORIGINS,
  ORIGIN_LABELS,
  sha256,
  normalizeForMatch,
  hashQuote,
  normalizeOrigin,
  normalizeLocator,
  createAnchor,
  verifyAnchor,
  verifyAnchors,
  sourceChanged,
  buildContextUsage,
  locatorLabel,
}
