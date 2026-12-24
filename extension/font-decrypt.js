'use strict'

// 学伴答疑扩展 · 学习通 font-cxsecret 字体解密（自实现）
// 依赖第三方资源：Typr.js（MIT，typr-lite.js）、blueimp-md5（MIT，md5-mini.js）、
// 社区整理的 font-cxsecret 字形哈希表（font-table.js）、GB2312 候选字表（cand-chars.js）。
// 主路径：字形轮廓 JSON 的 MD5 后 8 位查表（确定性）；查不到时回退 canvas 字形 IoU。

;(function () {
  if (window.__sbFontDecrypt) return

  const FONT_KEY = 'font-cxsecret'
  const DOC_CACHE = new WeakMap()
  const CAND_CACHE = new WeakMap()
  const stats = { decodeCalls: 0, lastAt: 0, lastSource: '', lastHit: 0, lastTotal: 0 }

  function hasDeps() {
    const hasTable = typeof window.sbFontTable === 'function' || (window.SB_FONT_TABLE && typeof window.SB_FONT_TABLE.get === 'function')
    return typeof Typr !== 'undefined' && Typr && typeof Typr.parse === 'function' &&
      typeof window.__sbMd5 === 'function' && hasTable
  }

  function table() {
    try {
      if (typeof window.sbFontTable === 'function') return window.sbFontTable()
      if (window.SB_FONT_TABLE && typeof window.SB_FONT_TABLE.get === 'function') return window.SB_FONT_TABLE
      return null
    } catch { return null }
  }

  function cleanB64(s) {
    return String(s || '').replace(/\s+/g, '')
  }

  function extractFontB64(doc, depth) {
    if (!doc || depth > 5) return null
    try {
      for (const sh of doc.styleSheets || []) {
        let rules = null
        try { rules = sh.cssRules } catch { continue }
        for (const r of rules || []) {
          const t = r && r.cssText ? String(r.cssText) : ''
          if (t.includes(FONT_KEY) && t.includes('base64,')) {
            const m = /base64,([A-Za-z0-9+/=\s]+?)['")}]/.exec(t)
            if (m && m[1]) {
              const b = cleanB64(m[1])
              if (b.length > 400) return b
            }
          }
        }
      }
    } catch {}
    try {
      for (const st of doc.querySelectorAll('style')) {
        const t = st.textContent || ''
        if (t.includes(FONT_KEY) && t.includes('base64,')) {
          const m = /base64,([A-Za-z0-9+/=\s]+?)['")}]/.exec(t)
          if (m && m[1]) {
            const b = cleanB64(m[1])
            if (b.length > 400) return b
          }
        }
      }
    } catch {}
    try {
      for (const f of doc.querySelectorAll('iframe')) {
        let sub = null
        try { sub = f.contentDocument } catch { sub = null }
        if (!sub) continue
        const r = extractFontB64(sub, depth + 1)
        if (r) return r
      }
    } catch {}
    return null
  }

  function b64ToBytes(b64) {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }

  function getFontCtx(doc) {
    if (!doc) return null
    const cached = DOC_CACHE.get(doc)
    if (cached && cached.font) return cached
    if (!hasDeps()) return null
    const b64 = extractFontB64(doc, 0)
    if (!b64) return null
    try {
      const bytes = b64ToBytes(b64)
      const parsed = Typr.parse(bytes)
      const font = parsed && parsed[0]
      if (!font) return null
      const codes = new Set()
      const ranges = [[0x4e00, 0x9fff], [0x20, 0x7e], [0x3000, 0x303f], [0xff00, 0xffef]]
      for (const [lo, hi] of ranges) {
        for (let c = lo; c <= hi; c++) {
          try { if (Typr.U.codeToGlyph(font, c) > 0) codes.add(c) } catch {}
        }
      }
      const set = new Set()
      for (const c of codes) set.add(String.fromCharCode(c))
      const ctx = { font, charset: { set, size: set.size }, fontKB: Math.round(bytes.length / 1024), b64Len: b64.length }
      DOC_CACHE.set(doc, ctx)
      return ctx
    } catch {
      return null
    }
  }

  function hashGlyph(font, ch) {
    try {
      const code = ch.charCodeAt(0)
      const gi = Typr.U.codeToGlyph(font, code)
      if (!gi || gi <= 0) return ''
      const path = Typr.U.glyphToPath(font, gi)
      if (!path) return ''
      return window.__sbMd5(JSON.stringify(path)).slice(24)
    } catch {
      return ''
    }
  }

  function decodeDeterministic(text, ctx, tbl) {
    const src = String(text || '')
    if (!src || !ctx || !ctx.font || !ctx.charset.size || !tbl) {
      return { decoded: src, hit: 0, total: 0, misses: [] }
    }
    const memo = new Map()
    const out = []
    const misses = []
    let hit = 0
    let total = 0
    for (const ch of src) {
      if (!ctx.charset.set.has(ch)) { out.push(ch); continue }
      total++
      if (memo.has(ch)) {
        const v = memo.get(ch)
        if (v) { hit++; out.push(v) } else { out.push(ch); misses.push(ch) }
        continue
      }
      const h = hashGlyph(ctx.font, ch)
      const code = h ? tbl.get(h) : 0
      const real = code ? String.fromCharCode(code) : ''
      memo.set(ch, real)
      if (real) { hit++; out.push(real) } else { out.push(ch); misses.push(ch) }
    }
    return { decoded: out.join(''), hit, total, misses: Array.from(new Set(misses)) }
  }

  function makeCmp(doc) {
    const SZ = 96, W = SZ + 40, H = SZ + 40, OUT = 48
    const cv = doc.createElement('canvas')
    cv.width = W; cv.height = H
    const cx = cv.getContext('2d', { willReadFrequently: true })
    const cv2 = doc.createElement('canvas')
    cv2.width = OUT; cv2.height = OUT
    const cx2 = cv2.getContext('2d', { willReadFrequently: true })
    if (!cx || !cx2) return null
    function norm(ch, font) {
      try {
        cx.clearRect(0, 0, W, H)
        cx.font = SZ + 'px ' + font
        cx.textBaseline = 'alphabetic'
        cx.fillStyle = '#000'
        cx.fillText(ch, 20, SZ)
        const d = cx.getImageData(0, 0, W, H).data
        let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            if (d[(y * W + x) * 4 + 3] > 100) {
              if (x < minX) minX = x
              if (x > maxX) maxX = x
              if (y < minY) minY = y
              if (y > maxY) maxY = y
            }
          }
        }
        if (maxX < 0) return null
        cx2.clearRect(0, 0, OUT, OUT)
        cx2.drawImage(cv, minX, minY, maxX - minX + 1, maxY - minY + 1, 0, 0, OUT, OUT)
        const d2 = cx2.getImageData(0, 0, OUT, OUT).data
        const v = new Uint8Array(OUT * OUT)
        for (let i = 0; i < OUT * OUT; i++) if (d2[i * 4 + 3] > 100) v[i] = 1
        return v
      } catch {
        return null
      }
    }
    return { norm }
  }

  function getCandidates(doc) {
    const cached = CAND_CACHE.get(doc)
    if (cached && cached.cmp) return cached
    const chars = typeof window.SB_CAND_CHARS === 'string' ? window.SB_CAND_CHARS : ''
    if (!chars || !doc || !doc.body) return null
    const cmp = makeCmp(doc)
    if (!cmp) return null
    const list = Array.from(new Set(Array.from(chars)))
    const fams = ['SimHei', 'Microsoft YaHei', 'SimSun']
    const vecs = []
    let rendered = 0
    function renderRange(from, to) {
      for (let i = from; i < to && i < list.length; i++) {
        for (const fam of fams) {
          const v = cmp.norm(list[i], fam)
          if (v) vecs.push({ c: list[i], v })
        }
      }
      rendered = Math.min(to, list.length)
    }
    const head = Math.min(1500, list.length)
    renderRange(0, head)
    if (!vecs.length) return null
    const built = {
      cmp,
      vecs,
      list,
      expandToFull() {
        if (rendered >= list.length) return vecs
        renderRange(rendered, list.length)
        return vecs
      },
    }
    CAND_CACHE.set(doc, built)
    return built
  }

  function decodeByIou(text, ctx, doc) {
    const cand = getCandidates(doc)
    if (!cand) return { decoded: String(text || ''), hit: 0, total: 0, low: [], confidence: 0, source: 'no-candidates' }
    const src = String(text || '')
    const chars = Array.from(src)
    const low = []
    function pass(vecs) {
      let hit = 0
      let total = 0
      const scores = []
      const out = chars.map((ch, idx) => {
        if (!ctx.charset.set.has(ch)) return ch
        total++
        const a = cand.cmp.norm(ch, FONT_KEY)
        if (!a) { scores.push(0); return ch }
        let best = null
        for (const b of vecs) {
          let inter = 0, uni = 0
          for (let i = 0; i < a.length; i++) {
            const xv = a[i], yv = b.v[i]
            if (xv && yv) inter++
            if (xv || yv) uni++
          }
          const iou = uni ? inter / uni : 0
          if (!best || iou > best.iou) best = { c: b.c, iou }
        }
        if (!best) { scores.push(0); return ch }
        scores.push(best.iou)
        // 安全阈值：只有 ≥0.62 才替换；0.45~0.62 与 <0.45 一律保留原字并标记低置信，
        // 避免把「节俭→节但」这类误判混入正文（原版实测正确字多在 0.66~0.85）。
        if (best.iou < 0.62) {
          low.push({ index: idx, from: ch, to: best.c, score: Number(best.iou.toFixed(2)), kept: true })
          return ch
        }
        hit++
        return best.c
      })
      const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0
      return { out: out.join(''), hit, total, scores, avg }
    }
    let r = pass(cand.vecs)
    const replaced = r.scores.length ? r.scores.filter((s) => s >= 0.45).length / r.scores.length : 0
    if (r.total > 0 && (replaced < 0.6 || r.avg < 0.55)) {
      try {
        const full = cand.expandToFull()
        if (full && full.length > cand.vecs.length) {
          low.length = 0
          r = pass(full)
        }
      } catch {}
    }
    return { decoded: r.out, hit: r.hit, total: r.total, low, confidence: Number(r.avg.toFixed(3)), source: 'canvas-iou' }
  }

  function decodeText(text, doc) {
    const d = doc || document
    const src = String(text || '')
    stats.decodeCalls++
    stats.lastAt = Date.now()
    if (!src) return { detected: false, decoded: '', hit: 0, total: 0, source: 'empty', charsetSize: 0, low: [] }
    let ctx = null
    try { ctx = getFontCtx(d) } catch {}
    if (!ctx) {
      stats.lastSource = 'no-font'
      return { detected: false, decoded: src, hit: 0, total: 0, source: 'no-font', charsetSize: 0, low: [] }
    }
    const tbl = table()
    let det = { decoded: src, hit: 0, total: 0, misses: [] }
    try { det = decodeDeterministic(src, ctx, tbl) } catch {}
    if (det.total > 0 && det.hit === det.total) {
      stats.lastSource = 'font-map'; stats.lastHit = det.hit; stats.lastTotal = det.total
      return { detected: true, decoded: det.decoded, hit: det.hit, total: det.total, charsetSize: ctx.charset.size, source: 'font-map', confidence: 1, fontKB: ctx.fontKB, low: [] }
    }
    if (det.hit > 0) {
      stats.lastSource = 'font-map-partial'; stats.lastHit = det.hit; stats.lastTotal = det.total
      return {
        detected: true, decoded: det.decoded, hit: det.hit, total: det.total, charsetSize: ctx.charset.size,
        source: 'font-map-partial', confidence: Number((det.hit / det.total).toFixed(3)), fontKB: ctx.fontKB,
        low: det.misses.map((ch) => ({ from: ch, to: null, kept: true })),
      }
    }
    // 映射表未命中：回退 canvas IoU（阈值 0.62 直接替换 / 0.45~0.62 标记低置信 / <0.45 保留原字）
    try {
      const iou = decodeByIou(src, ctx, d)
      stats.lastSource = iou.source; stats.lastHit = iou.hit; stats.lastTotal = iou.total
      return {
        detected: true, decoded: iou.decoded, hit: iou.hit, total: iou.total, charsetSize: ctx.charset.size,
        source: iou.source, confidence: iou.confidence, fontKB: ctx.fontKB, low: iou.low || [],
      }
    } catch {
      return { detected: true, decoded: src, hit: 0, total: det.total, charsetSize: ctx.charset.size, source: 'font-map-miss', confidence: 0, fontKB: ctx.fontKB, low: [] }
    }
  }

  function diag() {
    const tbl = table()
    const ctx = (() => { try { return getFontCtx(document) } catch { return null } })()
    return {
      available: hasDeps(),
      tableSize: tbl ? tbl.size : 0,
      candCount: typeof window.SB_CAND_CHARS === 'string' ? window.SB_CAND_CHARS.length : 0,
      fontDetected: Boolean(ctx && ctx.font),
      charsetSize: ctx ? ctx.charset.size : 0,
      fontKB: ctx ? ctx.fontKB : 0,
      ...stats,
    }
  }

  window.__sbFontDecrypt = { decodeText, diag, getFontCtx, extractFontB64 }
})()
