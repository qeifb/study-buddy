'use strict'

// B15 AI 接入 · 042 · 联网检索客户端（§3.11.1）
// 零第三方依赖：httpGet/httpJson 用 node:http/https；其余检索请求使用 Node 22 内置 fetch。
// 所有联网函数都支持注入 deps.fetch 便于离线自测；绝不编造检索结果。

const http = require('node:http')
const https = require('node:https')

const HTML_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

const TIME_INTENT_RE = /(今天|今日|现在|当前).{0,6}(几号|几月几号|什么日子|日期|星期几|礼拜几|周几|时间|几点)/

function getFetch(deps) {
  if (deps && typeof deps.fetch === 'function') return deps.fetch
  if (typeof fetch === 'function') return fetch
  throw new Error('当前运行环境没有 fetch')
}

function timeoutSignal(ms, deps, external) {
  let base
  if (deps && typeof deps.timeoutSignal === 'function') base = deps.timeoutSignal(ms)
  else if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') base = AbortSignal.timeout(ms)
  if (!external) return base
  try {
    if (base && typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      return AbortSignal.any([external, base])
    }
  } catch {}
  return external || base
}

function shortErr(e) {
  const s = String(e && e.message ? e.message : e || 'fail')
  if (/timeout|abort/i.test(s) || (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))) return 'timeout'
  return s.slice(0, 40) || 'fail'
}

// ---------- httpGet / httpJson（node:http/https，无第三方依赖） ----------

function httpGet(url, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 20000
  const maxBytes = Number(o.maxBytes) > 0 ? Number(o.maxBytes) : 3 * 1024 * 1024
  const maxRedirects = o.maxRedirects !== undefined ? Number(o.maxRedirects) : 3
  return new Promise((resolve) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      resolve({ ok: false, error: 'bad-url' })
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve({ ok: false, error: 'bad-url' })
      return
    }
    const lib = parsed.protocol === 'https:' ? https : http
    let finished = false
    const finish = (r) => {
      if (finished) return
      finished = true
      resolve(r)
    }
    const req = lib.request(
      parsed,
      { method: 'GET', headers: { ...HTML_HEADERS, ...(o.headers || {}) } },
      (res) => {
        const status = Number(res.statusCode) || 0
        const location = res.headers && res.headers.location
        if (status >= 300 && status < 400 && location && maxRedirects > 0) {
          res.resume()
          try {
            const next = new URL(location, parsed).toString()
            httpGet(next, { ...o, maxRedirects: maxRedirects - 1 }).then(finish)
          } catch {
            finish({ ok: false, error: 'bad-url' })
          }
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          if (total >= maxBytes) return
          const take = Math.min(chunk.length, maxBytes - total)
          chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take))
          total += take
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const ok = status >= 200 && status < 400
          finish({ ok, status, text })
        })
        res.on('error', (err) => finish({ ok: false, error: shortErr(err) }))
      }
    )
    if (o.signal && typeof o.signal.addEventListener === 'function') {
      if (o.signal.aborted) {
        try { req.destroy() } catch {}
        finish({ ok: false, error: 'canceled' })
        return
      }
      o.signal.addEventListener('abort', () => {
        try { req.destroy() } catch {}
        finish({ ok: false, error: 'canceled' })
      }, { once: true })
    }
    const timer = setTimeout(() => {
      try { req.destroy() } catch {}
      finish({ ok: false, error: 'timeout' })
    }, timeoutMs)
    req.on('error', (err) => {
      clearTimeout(timer)
      finish({ ok: false, error: shortErr(err) })
    })
    req.on('close', () => clearTimeout(timer))
    req.end()
  })
}

function httpJson(url, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const method = String(o.method || 'GET').toUpperCase()
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 20000
  const body = o.body === undefined || o.body === null
    ? null
    : (typeof o.body === 'string' ? o.body : JSON.stringify(o.body))
  return new Promise((resolve) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      resolve({ ok: false, error: 'bad-url' })
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve({ ok: false, error: 'bad-url' })
      return
    }
    const lib = parsed.protocol === 'https:' ? https : http
    let finished = false
    const finish = (r) => {
      if (finished) return
      finished = true
      resolve(r)
    }
    const headers = { ...(o.headers || {}) }
    if (body !== null && !headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json'
    if (body !== null) headers['content-length'] = Buffer.byteLength(body)
    const req = lib.request(parsed, { method, headers }, (res) => {
      const status = Number(res.statusCode) || 0
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        if (status < 200 || status >= 300) {
          finish({ ok: false, status, error: `http-${status}` })
          return
        }
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          finish({ ok: true, status, json: JSON.parse(text) })
        } catch {
          finish({ ok: false, status, error: 'bad-json' })
        }
      })
      res.on('error', (err) => finish({ ok: false, error: shortErr(err) }))
    })
    if (o.signal && typeof o.signal.addEventListener === 'function') {
      if (o.signal.aborted) {
        try { req.destroy() } catch {}
        finish({ ok: false, error: 'canceled' })
        return
      }
      o.signal.addEventListener('abort', () => {
        try { req.destroy() } catch {}
        finish({ ok: false, error: 'canceled' })
      }, { once: true })
    }
    const timer = setTimeout(() => {
      try { req.destroy() } catch {}
      finish({ ok: false, error: 'timeout' })
    }, timeoutMs)
    req.on('error', (err) => {
      clearTimeout(timer)
      finish({ ok: false, error: shortErr(err) })
    })
    req.on('close', () => clearTimeout(timer))
    if (body !== null) req.write(body)
    req.end()
  })
}

// ---------- 文本/URL 解析 ----------

function htmlToText(html) {
  return String(html === undefined || html === null ? '' : html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

function extractUrl(text) {
  const m = String(text === undefined || text === null ? '' : text).match(/https?:\/\/[^\s\u4e00-\u9fa5<>"'）)+，。；！？]+/i)
  if (!m) return ''
  return m[0].replace(/[.,;:!?]+$/, '')
}

function hostOf(url) {
  try { return new URL(url).host } catch { return '' }
}

async function fetchText(url, timeoutMs, headers, deps, externalSignal) {
  const fetchImpl = getFetch(deps)
  const res = await fetchImpl(url, {
    headers: headers || HTML_HEADERS,
    signal: timeoutSignal(timeoutMs || 20000, deps, externalSignal),
    redirect: 'follow',
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, url: res.url || url, text }
}

async function fetchJson(url, options, timeoutMs, deps) {
  const fetchImpl = getFetch(deps)
  const ext = options && options.signal ? options.signal : undefined
  const opts = { ...(options || {}) }
  delete opts.signal
  const res = await fetchImpl(url, {
    ...opts,
    signal: timeoutSignal(timeoutMs || 20000, deps, ext),
  })
  if (!res.ok) return { ok: false, status: res.status, error: `http-${res.status}` }
  try {
    return { ok: true, status: res.status, json: await res.json() }
  } catch {
    return { ok: false, status: res.status, error: 'bad-json' }
  }
}

async function fetchNowTime(deps, signal) {
  try {
    const r = await fetchText('https://time.is/zh/China', 15000, null, deps, signal || null)
    if (!r.ok) return { ok: false, error: `http-${r.status}` }
    const dm = r.text.match(/([0-9]{4})\s*年\s*([0-9]{1,2})\s*月\s*([0-9]{1,2})\s*日/)
    if (!dm) return { ok: false, error: 'no-date-in-page' }
    const tm = r.text.match(/([0-9]{1,2}):([0-9]{2}):([0-9]{2})/)
    const wm = r.text.match(/星期([一二三四五六日天])/)
    const date = `${dm[1]}年${dm[2]}月${dm[3]}日`
    const week = wm ? `星期${wm[1]}` : ''
    const time = tm ? `${tm[1]}:${tm[2]}:${tm[3]}` : ''
    const text = `当前中国时间（来源 time.is，抓取于请求时刻）：${date}${week ? ` ${week}` : ''}${time ? ` ${time}` : ''}`
    return { ok: true, text, url: 'https://time.is/zh/China', date, week, time }
  } catch (e) {
    return { ok: false, error: shortErr(e) }
  }
}

async function fetchUrl(url, opts, deps) {
  if (opts && typeof opts === 'object' && (opts.fetch || opts.timeoutSignal)) {
    deps = opts
    opts = null
  }
  const maxChars = opts && Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 6000
  const signal = opts && opts.signal ? opts.signal : null
  try {
    const r = await fetchText(url, 20000, null, deps, signal)
    if (!r.ok) return { ok: false, url, error: `http-${r.status}` }
    const titleMatch = r.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const title = titleMatch ? htmlToText(titleMatch[1]).slice(0, 120) : ''
    const text = htmlToText(r.text)
    const chars = text.length
    if (chars < 60) return { ok: false, url: r.url || url, title, error: 'no-content', chars }
    const cut = text.length > maxChars ? `${text.slice(0, maxChars)}\n……（后文省略）` : text
    return { ok: true, url: r.url || url, title, text: cut, chars }
  } catch (e) {
    return { ok: false, url, error: shortErr(e) }
  }
}

async function searchFirecrawl(query, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const max = Number(o.max) > 0 ? Number(o.max) : 8
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 20000
  try {
    const r = await fetchJson(
      'https://api.firecrawl.dev/v2/search',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: String(query === undefined || query === null ? '' : query).slice(0, 200),
          limit: max,
          sources: ['web'],
          timeout: Math.min(timeoutMs, 30000),
        }),
        signal: o.signal || undefined,
      },
      timeoutMs,
      deps
    )
    if (!r.ok) return { ok: false, error: r.error }
    const web = (r.json && r.json.data && Array.isArray(r.json.data.web)) ? r.json.data.web : []
    const items = web
      .map((x) => ({
        title: String((x && x.title) || '').trim(),
        url: String((x && x.url) || '').trim(),
        snippet: String((x && x.description) || '').trim(),
        source: hostOf(x && x.url),
      }))
      .filter((x) => x.title || x.url)
    if (!items.length) return { ok: false, error: 'no-items' }
    return { ok: true, engine: 'firecrawl', items }
  } catch (e) {
    return { ok: false, error: shortErr(e) }
  }
}

async function searchKeenable(query, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const max = Number(o.max) > 0 ? Number(o.max) : 8
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 20000
  try {
    const q = encodeURIComponent(String(query === undefined || query === null ? '' : query).slice(0, 200))
    const url = `https://api.keenable.ai/v1/search/public?query=${q}&max_results=${Math.min(max, 50)}`
    const r = await fetchJson(url, { headers: { 'x-keenable-title': 'StudyBuddy' }, signal: o.signal || undefined }, timeoutMs, deps)
    if (!r.ok) return { ok: false, error: r.error }
    const arr = r.json && Array.isArray(r.json.results) ? r.json.results : []
    const items = arr
      .map((x) => ({
        title: String((x && x.title) || '').trim(),
        url: String((x && x.url) || '').trim(),
        snippet: String((x && (x.snippet || x.description)) || '').trim(),
        source: hostOf(x && x.url),
      }))
      .filter((x) => x.title || x.url)
    if (!items.length) return { ok: false, error: 'no-items' }
    return { ok: true, engine: 'keenable', items }
  } catch (e) {
    return { ok: false, error: shortErr(e) }
  }
}

async function webSearchKeyless(query, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  if (o.fetch || o.timeoutSignal) {
    deps = o
    opts = {}
  }
  const q = String(query === undefined || query === null ? '' : query).trim()
  if (!q) return { ok: false, error: 'empty-query', tried: [] }
  if (opts && opts.signal && opts.signal.aborted) return { ok: false, error: 'canceled', tried: [] }
  const tried = []
  const engines = [['firecrawl', searchFirecrawl], ['keenable', searchKeenable]]
  for (const [name, fn] of engines) {
    if (opts && opts.signal && opts.signal.aborted) return { ok: false, error: 'canceled', tried }
    const r = await fn(q, opts, deps)
    if (opts && opts.signal && opts.signal.aborted) return { ok: false, error: 'canceled', tried }
    if (r && r.ok) {
      tried.push(`${name}-ok`)
      return { ok: true, engine: name, items: r.items, tried }
    }
    tried.push(`${name}-${(r && r.error) || 'fail'}`)
  }
  return { ok: false, error: 'all-engines-failed', tried }
}

async function newsRss(query, optsOrDeps, maybeDeps) {
  try {
    let max = 12
    let deps = maybeDeps
    let signal = null
    if (optsOrDeps && typeof optsOrDeps === 'object') {
      if ('fetch' in optsOrDeps || 'timeoutSignal' in optsOrDeps) deps = optsOrDeps
      else {
        if (Number(optsOrDeps.max) > 0) max = Number(optsOrDeps.max)
        if (optsOrDeps.signal) signal = optsOrDeps.signal
        if (maybeDeps && ('fetch' in maybeDeps || 'timeoutSignal' in maybeDeps)) deps = maybeDeps
      }
    }
    const q = encodeURIComponent(String(query === undefined || query === null ? '' : query).slice(0, 80))
    const url = `https://news.google.com/rss/search?q=${q}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`
    const r = await fetchText(url, 15000, null, deps, signal)
    if (!r.ok) return { ok: false, error: `http-${r.status}` }
    const items = []
    const re = /<item>([\s\S]*?)<\/item>/g
    let m
    while ((m = re.exec(r.text)) && items.length < max) {
      const block = m[1]
      const tm = block.match(/<title>([\s\S]*?)<\/title>/i)
      const sm = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)
      const title = tm ? htmlToText(tm[1].replace(/<!\[CDATA\[|\]\]>/g, '')) : ''
      const source = sm ? htmlToText(sm[1].replace(/<!\[CDATA\[|\]\]>/g, '')) : ''
      if (title.length > 6) items.push({ title, source })
    }
    if (!items.length) return { ok: false, error: 'no-items' }
    return { ok: true, kind: 'news', items, source: 'GoogleNews-RSS' }
  } catch (e) {
    return { ok: false, error: shortErr(e) }
  }
}

// §3.11.1 四路顺序：时间意图 → URL 直取 → keyless 多引擎 → Google News RSS
async function retrieve(query, opts, deps) {
  if (opts && typeof opts === 'object' && (opts.fetch || opts.timeoutSignal)) {
    deps = opts
    opts = {}
  }
  const q = String(query === undefined || query === null ? '' : query).trim()
  const notes = []
  const url = extractUrl(q)
  const signal = opts && opts.signal ? opts.signal : null
  if (signal && signal.aborted) return { ok: false, error: 'canceled', tried: notes }

  // 1) 时间意图
  if (!url && TIME_INTENT_RE.test(q)) {
    const t = await fetchNowTime(deps, signal)
    if (t.ok) {
      notes.push('time-ok')
      return {
        ok: true,
        via: 'time',
        itemCount: 1,
        context: `【权威时间（系统实时抓取）】\n${t.text}\n（这个日期/时间是抓取那一刻的真实值，请直接采用，不要用你的训练知识猜。）`,
        sources: [{ kind: 'web', url: t.url, title: 'time.is 中国时间', host: 'time.is', via: 'time' }],
        tried: notes,
      }
    }
    notes.push(`time-${t.error || 'fail'}`)
  }

  // 2) URL 直取
  if (url) {
    const r = await fetchUrl(url, { signal }, deps)
    if (r.ok) {
      notes.push('url-ok')
      return {
        ok: true,
        via: 'url',
        itemCount: 1,
        url: r.url,
        title: r.title,
        context: `【网页正文｜${r.title || r.url}｜${r.chars} 字】\n${r.text}`,
        sources: [{ kind: 'web', url: r.url, title: r.title || r.url, host: hostOf(r.url), via: 'url' }],
        tried: notes,
      }
    }
    notes.push(`url-${r.error || 'fail'}`)
  }

  // 3) 多引擎 keyless 搜索
  const w = await webSearchKeyless(q, { max: 8, signal }, deps)
  if (Array.isArray(w.tried)) notes.push(...w.tried)
  if (w.ok) {
    const lines = w.items.map((it, i) => {
      const source = it.source || hostOf(it.url) || '网页'
      const snippet = it.snippet ? `\n   ${String(it.snippet).replace(/\s+/g, ' ').slice(0, 200)}` : ''
      return `${i + 1}. ${it.title}（${source}）${snippet}`
    })
    return {
      ok: true,
      via: 'web',
      engine: w.engine,
      itemCount: w.items.length,
      context: `【网页检索结果｜${w.items.length} 条｜来源：${w.engine}】\n${lines.join('\n')}\n\n（以上是应用实时检索到的真实结果。请优先依据它作答，不要用训练知识猜；若仍不足以回答，就明确说「联网也没搜到」，不要编。）`,
      sources: w.items.slice(0, 5).map((it) => ({
        kind: 'web',
        url: it.url,
        title: it.title,
        host: it.source || hostOf(it.url) || '',
        via: 'search',
      })),
      tried: notes,
    }
  }

  // 4) Google News RSS
  const n = await newsRss(q, { signal }, deps)
  if (n.ok) {
    notes.push('news-ok')
    const lines = n.items.map((it, i) => `${i + 1}. ${it.title}（${it.source}）`)
    return {
      ok: true,
      via: 'news',
      kind: 'news',
      itemCount: n.items.length,
      context: `【新闻检索结果｜${n.items.length} 条｜来源：Google News】\n${lines.join('\n')}`,
      sources: n.items.slice(0, 5).map((it) => ({ kind: 'news', title: it.title, host: it.source || 'news', via: 'news' })),
      tried: notes,
    }
  }
  notes.push(`news-${n.error || 'fail'}`)
  return { ok: false, error: 'all-failed', tried: notes }
}

// 问题25：应用内置联网引擎独立自测（不经过模型，直接走生产入口 retrieve）
// 返回主引擎/降级链/结果条数/来源/耗时，供设置页单独展示，避免与「模型原生搜索」混为一谈。
async function testBuiltinEngine(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const now = new Date()
  const query = String(p.query || '').trim() || `${now.getFullYear()}年 最新 科技 新闻`
  const t0 = Date.now()
  let r
  try {
    const retrieveFn = typeof d.retrieve === 'function' ? d.retrieve : retrieve
    r = await retrieveFn(query, {}, d)
  } catch (e) {
    return { ok: false, query, error: shortErr(e), tried: [], ms: Date.now() - t0 }
  }
  const ms = Date.now() - t0
  const tried = Array.isArray(r && r.tried) ? r.tried : []
  if (r && r.ok) {
    const sources = Array.isArray(r.sources) ? r.sources : []
    const engine = r.engine || (r.via === 'news' ? 'Google News RSS' : r.via === 'time' ? 'time.is' : r.via === 'url' ? 'fetchUrl' : '')
    const count = Number(r.itemCount) > 0 ? Number(r.itemCount) : sources.length
    const failed = tried.filter((x) => !/-ok$/.test(String(x)))
    return {
      ok: true,
      query,
      via: r.via || '',
      engine,
      count,
      sources: sources.slice(0, 5),
      tried,
      failed,
      degraded: failed.length > 0,
      ms,
    }
  }
  return { ok: false, query, error: (r && r.error) || 'all-failed', tried, ms }
}

module.exports = {
  HTML_HEADERS,
  TIME_INTENT_RE,
  httpGet,
  httpJson,
  htmlToText,
  extractUrl,
  fetchUrl,
  newsRss,
  fetchNowTime,
  retrieve,
  testBuiltinEngine,
  webSearchKeyless,
  searchFirecrawl,
  searchKeenable,
}
