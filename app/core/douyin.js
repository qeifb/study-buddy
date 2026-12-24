'use strict'

// 第102轮（prompt-099 §2.4）：抖音分享链接解析器（纯 Node 原生 fetch，不新增依赖、不启动任何 GUI）
// 流程：短链/分享文案 → 提取 http(s) URL → 识别 aweme_id → 移动 UA 请求分享页 → 解析 window._ROUTER_DATA
//      → item_list[0].video.play_addr.uri → 构造 play 无水印直链（aweme.snssdk.com/aweme/v1/play/...）
const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1'

const DOUYIN_HOST_RE = /(^|\.)(douyin\.com|iesdouyin\.com|amemv\.com)$/i

function extractUrlFromText(text) {
  const m = String(text === undefined || text === null ? '' : text).match(/https?:\/\/[^\s<>"'）】\)]+/i)
  if (!m) return ''
  return m[0].replace(/[.,;:!?，。；：！？)）\]】"'”’》]+$/, '')
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase() } catch { return '' }
}

function isDouyinUrl(text) {
  const u = extractUrlFromText(text)
  const h = hostOf(u)
  return Boolean(h && DOUYIN_HOST_RE.test(h))
}

function extractAwemeIdFromUrl(url) {
  const s = String(url || '')
  let m = /(?:video|note|share\/video|share\/note)\/(\d{8,25})/i.exec(s)
  if (m) return m[1]
  m = /[?&](?:aweme_id|item_id|modal_id|vid)=(\d{8,25})/i.exec(s)
  if (m) return m[1]
  m = /\/(\d{15,25})(?:[/?#]|$)/.exec(s)
  if (m) return m[1]
  return ''
}

// 从 HTML 中截取 window._ROUTER_DATA = {...} 的完整 JSON 对象（花括号配平，跳过字符串内的括号）
function extractRouterData(html) {
  const s = String(html || '')
  const idx = s.search(/window\._ROUTER_DATA\s*=\s*/)
  if (idx < 0) return null
  let i = s.indexOf('{', idx)
  if (i < 0) return null
  const start = i
  let depth = 0
  let inStr = false
  let quote = ''
  let esc = false
  for (; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === quote) inStr = false
      continue
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        const raw = s.slice(start, i + 1)
        try { return JSON.parse(raw) } catch { return null }
      }
    }
  }
  return null
}

// 递归找到第一个可用的 item_list（跳过 filter_list 等非作品列表）
function findItemList(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return null
  if (Array.isArray(obj.item_list)) return obj.item_list
  for (const k of Object.keys(obj)) {
    const v = obj[k]
    if (Array.isArray(v)) {
      for (const it of v) {
        const found = findItemList(it, depth + 1)
        if (found) return found
      }
    } else if (v && typeof v === 'object') {
      const found = findItemList(v, depth + 1)
      if (found) return found
    }
  }
  return null
}

function pickPlayableItem(itemList) {
  if (!Array.isArray(itemList)) return null
  for (const it of itemList) {
    if (!it || typeof it !== 'object') continue
    if (it.filter_reason || it.is_filtered) continue
    const play = it.video && it.video.play_addr
    const uri = play && (play.uri || (Array.isArray(play.url_list) && play.url_list[0])) ? String(play.uri || '') : ''
    if (uri) return it
  }
  return null
}

function parseSharePage(html) {
  const data = extractRouterData(html)
  if (!data) return { ok: false, error: 'douyin-parse-failed', detail: '分享页中未找到 _ROUTER_DATA（页面结构可能已变更或需要验证）' }
  const itemList = findItemList(data)
  if (!itemList || !itemList.length) return { ok: false, error: 'douyin-parse-failed', detail: '该作品可能需要验证/登录，暂无法解析（未返回 item_list）' }
  const it = pickPlayableItem(itemList)
  if (!it) return { ok: false, error: 'douyin-parse-failed', detail: '该作品未返回可播放的视频流（item_list 无可用的 video.play_addr.uri）' }
  const awemeId = String(it.aweme_id || it.awemeId || '')
  const uri = String((it.video && it.video.play_addr && it.video.play_addr.uri) || '')
  const desc = String(it.desc || it.preview_title || it.video && it.video.title || '').trim()
  const durationMs = Number(it.duration || (it.video && it.video.duration) || 0)
  const playUrl = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=1080p&line=0`
  return {
    ok: true,
    awemeId,
    uri,
    title: desc.slice(0, 180),
    durationMs,
    durationSec: durationMs > 0 ? Math.round(durationMs / 100) / 10 : 0,
    playUrl,
  }
}

async function defaultFetch(url, opts) {
  return await fetch(url, opts)
}

// 解析一个抖音链接（短链 / 网页链接 / 分享文案均可），返回 {ok, awemeId, playUrl, title, durationSec, pageUrl, detail}
async function resolveDouyin(input, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const fetchImpl = typeof o.fetchImpl === 'function' ? o.fetchImpl : defaultFetch
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 20000
  const url = extractUrlFromText(input) || String(input || '').trim()
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: 'bad-url', detail: '没识别到有效的抖音网址' }
  if (!isDouyinUrl(url)) return { ok: false, error: 'douyin-parse-failed', detail: '这不是抖音链接' }
  const headers = { 'user-agent': MOBILE_UA, accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'accept-language': 'zh-CN,zh;q=0.9' }
  const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('请求超时')), timeoutMs))])
  let awemeId = extractAwemeIdFromUrl(url)
  let pageUrl = url
  let html = ''
  try {
    // 短链或非标准路径：跟随跳转拿最终地址
    if (!awemeId || /v\.douyin\.com/i.test(url) || /douyin\.com\/[A-Za-z0-9_-]{6,}\/?$/i.test(url)) {
      const res1 = await withTimeout(fetchImpl(url, { method: 'GET', redirect: 'follow', headers }))
      pageUrl = (res1 && res1.url) || url
      if (!awemeId) awemeId = extractAwemeIdFromUrl(pageUrl) || extractAwemeIdFromUrl(url)
      html = await withTimeout(res1.text())
    }
    if (!awemeId) {
      if (html) {
        const inline = /(?:aweme_id|item_id|video_id)["'=:\s]+(\d{8,25})/i.exec(html)
        if (inline) awemeId = inline[1]
      }
      if (!awemeId) return { ok: false, error: 'douyin-parse-failed', detail: '未能从链接/分享页识别 aweme_id（链接可能已失效）' }
    }
    if (!html) {
      const share = `https://www.iesdouyin.com/share/video/${awemeId}/`
      const res2 = await withTimeout(fetchImpl(share, { method: 'GET', redirect: 'follow', headers }))
      pageUrl = (res2 && res2.url) || share
      html = await withTimeout(res2.text())
    }
    const parsed = parseSharePage(html)
    if (!parsed.ok) return { ...parsed, awemeId, pageUrl }
    return { ...parsed, awemeId: parsed.awemeId || awemeId, pageUrl, sourceUrl: url }
  } catch (e) {
    return { ok: false, error: 'douyin-parse-failed', detail: '请求抖音分享页失败：' + String((e && e.message) || e) }
  }
}

module.exports = { MOBILE_UA, extractUrlFromText, isDouyinUrl, extractAwemeIdFromUrl, extractRouterData, findItemList, pickPlayableItem, parseSharePage, resolveDouyin }
