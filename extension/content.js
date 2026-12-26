'use strict'

// 学伴答疑扩展 · 页面内容脚本
// 职责：顶层帧注入悬浮答疑面板（圆球 + 420px 深色面板）；所有帧采集正文、执行时间戳跳转、字体解密状态上报。
// 能力：网页答疑（富文本/复制/滚动跟随/图片粘贴拖拽/自动识别/静默预检/截图提问/整页长图）、
//       上下文失效识别与刷新引导、超时与看门狗、视频资源嗅探（按用户 2026-12-22 口径豁免，保留但不作为主流程）。
//
// 设计约束（对照原版 web-ask.js 保留）：
//   · 所有网页（含学习通）统一由本面板回答「当前网页内容」：先看网页正文能否直接回答；不能时由应用按问题关键词检索本机已转码课程日志（第二级）；
//     两者都未命中时再由应用端联网检索（第三级，闲聊/观点类不值得搜的问题不联网）；
//   · 「自动识别」默认关闭，只有 autoRecog===true 且面板打开时才允许静默预检/自动截图；
//   · 关闭时绝不自动截图；用户主动提问且正文 blocked 时才走静默 html2canvas → 滚动拼接 → 可见区兜底；
//   · 静默预检每个 URL 只跑一次；失败原因透传；
//   · 面板仅顶层帧挂载；跨 world 幂等：清理旧 data-sb-webask 与 sb-ext-* 残留后再挂载；
//   · 扩展重载/更新后旧 content script 上下文失效：不重试、不双弹英文原始错误，只给一条本地化 F5 提示 + 刷新按钮。

;(function () {
  /* 跨注入幂等：同 world 已存活则跳过；若旧脚本的扩展上下文已失效（扩展重载/更新），
   * 允许新脚本接管并清理旧 DOM 后重新挂载，避免旧僵尸面板占位。 */
  if (window.__sbExtInjected) {
    let alive = false
    try { alive = typeof window.__sbExtAliveCheck === 'function' && window.__sbExtAliveCheck() === true } catch { alive = false }
    if (alive) return
    try { window.__sbExtInjected = false } catch {}
  }
  window.__sbExtInjected = true
  try { window.__sbExtAliveCheck = () => runtimeAlive() } catch {}
  try { document.documentElement.dataset.sbExt = '1' } catch {}
  try {
    if (!window.__sbInstanceId) window.__sbInstanceId = 'wa-' + Math.random().toString(36).slice(2, 8)
  } catch {}

  const isTop = (() => { try { return window.top === window } catch { return false } })()
  const isHttpPage = /^https?:$/i.test(location.protocol)
  const isCourseSite = (() => {
    try {
      const host = String(location.hostname || '').toLowerCase()
      if (/(chaoxing|xuexitong|ananas|fanya)/.test(host) || /mooc[12]\./.test(host)) return true
      if (/^(127\.0\.0\.1|localhost)$/i.test(host)) return true
      return false
    } catch { return false }
  })()

  const AUTO_KEY = 'autoRecog'
  const MAX_PAGE_CHARS = 12000
  const MIN_USEFUL_CHARS = 120
  const MAX_BUSY_MS = 45000
  const ASK_TIMEOUT_MS = 175000
  const SCROLL_FOLLOW_PX = 60
  const SCROLL_JUMP_PX = 120
  const POS_KEY = 'sbExtUiPosV1'
  const DRAG_THRESHOLD = 5
  const VIEW_MARGIN = 10

  const CTX_DEAD_TEXT = '扩展刚被重新加载或更新，当前页面里的旧脚本已失效。\n请刷新当前网页（F5）后继续使用。'
  const OFFLINE_HINT = '连不上「学伴答疑」应用（本机没有响应）。\n请先在电脑上启动「学伴答疑」应用，确认它开着之后再点发送。'
  const TIMEOUT_HINT = '这次等太久，已经中止了。\n带截图的问题模型要看图，通常更慢；可以再点一次发送重试。'
  const OFFLINE_BANNER = '连不上「学伴答疑」应用 · 请确认应用已启动'
  const TIMEOUT_BANNER = '这次等太久，已经中止了 · 可以点重试再发一次'
  const WELCOME_TEXT = '你好，我是学伴答疑。可以问我当前网页的内容；截图提问、整页长图在右上角「⋯」里，也可以按 Ctrl+V 粘贴图片提问。'

  const ICONS = {
    brand: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><g transform="translate(12 12) scale(0.0364 0.02778) translate(-512 -508)"><path stroke-width="60" d="M 512 542 C 450 486 358 466 268 480 L 268 818 C 358 804 450 824 512 874 Z"/><path stroke-width="60" d="M 512 542 C 574 486 666 466 756 480 L 756 818 C 666 804 574 824 512 874 Z"/><path stroke-width="64" d="M 456 220 C 456 170 486 142 518 144 C 558 147 578 180 575 216 C 572 262 514 286 514 322"/><circle cx="514" cy="398" r="34" fill="currentColor" stroke="none"/></g></svg>',
    book: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    close: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    image: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>',
    send: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/></svg>',
    camera: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    copy: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>',
    check: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m20 6-11 11-5-5"/></svg>',
    more: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
    alert: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><circle cx="12" cy="17" r=".8" fill="currentColor" stroke="none"/></svg>',
    refresh: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
    trash: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>',
    reset: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
    help: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.7 2.2c-.8.4-1.2 1-1.2 1.8"/><circle cx="12" cy="17" r=".8" fill="currentColor" stroke="none"/></svg>',
    stop: '<svg width="100%" height="100%" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  }
  const BRAND_SVG = ICONS.brand
  const VIDEO_EXT_RE = /\.(mp4|m4v|webm|ogv|ogg|mov|m3u8|mpd|flv|ts)(\?|#|$)/i

  const UI = {
    messages: [{ role: 'assistant', text: WELCOME_TEXT }],
    open: false,
    sending: false,
    busyAt: 0,
    sessionId: 0,
    activeReqId: 0,
    contextLost: false,
    dead: false,
    pendingImage: null,
    hasPriorTurn: false,
    followBottom: true,
    sniff: [],
    chooserOpen: false,
    webAccessAllowed: isCourseSite,
    autoRecog: false,
    conn: 'checking',
    banner: null,
    lastFailedAsk: null,
    retrying: false,
    retryingAt: 0,
  }

  /* ---------- 后台通信：上下文失效识别 + 通用超时 ---------- */

  function isCtxDeadMessage(msg) {
    return /Extension context invalidated|context invalidated|message port closed/i.test(String(msg || ''))
  }

  function runtimeAlive() {
    try { return Boolean(chrome && chrome.runtime && chrome.runtime.id) } catch { return false }
  }

  /**
   * 向 background 发消息。
   * 关键点：
   *   · 上下文失效（扩展 reload/更新后旧 content script 的 chrome.runtime 作废）不是网络错误，
   *     重试永远失败，必须返回 fatal/code=context-invalidated 让上层给 F5 指引；
   *   · 所有调用都有硬超时，避免 background 某分支不回调导致 Promise 永不 resolve、面板永久卡死。
   */
  function sendBg(msg, timeoutMs) {
    const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000
    return new Promise((resolve) => {
      let done = false
      const finish = (r) => {
        if (done) return
        done = true
        try { clearTimeout(timer) } catch {}
        resolve(r)
      }
      const timer = setTimeout(() => {
        finish({ ok: false, code: 'timeout', error: '请求超时（' + Math.round(limit / 1000) + ' 秒）' })
      }, limit)
      try {
        if (!runtimeAlive()) {
          finish({ ok: false, code: 'context-invalidated', fatal: true, error: 'Extension context invalidated.' })
          return
        }
        chrome.runtime.sendMessage(msg, (resp) => {
          let err = null
          try { err = chrome.runtime.lastError } catch (e) {
            if (isCtxDeadMessage(e && e.message)) {
              finish({ ok: false, code: 'context-invalidated', fatal: true, error: 'Extension context invalidated.' })
              return
            }
          }
          if (err) {
            const m = err.message || String(err)
            if (isCtxDeadMessage(m)) finish({ ok: false, code: 'context-invalidated', fatal: true, error: 'Extension context invalidated.' })
            else finish({ ok: false, error: m })
            return
          }
          if (resp === undefined || resp === null) {
            finish({ ok: false, code: 'no-response', error: '后台没有响应' })
            return
          }
          finish(resp)
        })
      } catch (err) {
        const m = String(err && err.message ? err.message : err)
        if (isCtxDeadMessage(m)) finish({ ok: false, code: 'context-invalidated', fatal: true, error: 'Extension context invalidated.' })
        else finish({ ok: false, error: m })
      }
    })
  }

  function isFatalResp(r) {
    return Boolean(r && (r.fatal || r.code === 'context-invalidated' || isCtxDeadMessage(r.error)))
  }

  function classifyAskError(resp) {
    const raw = String((resp && resp.error) || '')
    if (isFatalResp(resp)) return { fatal: true, text: CTX_DEAD_TEXT }
    if ((resp && (resp.code === 'timeout' || resp.code === 'no-response')) || /timeout|timed out|超时|aborted|abort|没有响应/i.test(raw)) {
      return { timeout: true, text: TIMEOUT_HINT }
    }
    if ((resp && resp.code === 'offline') || /应用未启动|本地服务未监听|连不上|not running|ERR_CONNECTION|Failed to fetch|ECONNREFUSED|fetch failed|NetworkError/i.test(raw)) {
      return { offline: true, text: OFFLINE_HINT }
    }
    if (raw) return { text: '应用没能回答这次提问：' + raw }
    return { text: '应用没能回答这次提问：未知原因' }
  }

  function fmtSec(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0))
    const m = Math.floor(n / 60)
    const s = n % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }

  /* ---------- 视频资源（按用户口径豁免，保留嗅探/时间戳/跳转基础能力） ---------- */

  function allVideos() {
    let list = Array.from(document.querySelectorAll('video')).filter((v) => v && v.isConnected)
    if (list.length) return list
    try {
      const stack = [document]
      const found = []
      let guard = 0
      while (stack.length && guard < 2000) {
        guard++
        const root = stack.pop()
        let nodes = []
        try { nodes = Array.from(root.querySelectorAll('*')) } catch {}
        for (const el of nodes) {
          if (!el) continue
          if (el.tagName === 'VIDEO' && el.isConnected) found.push(el)
          if (el.shadowRoot) stack.push(el.shadowRoot)
        }
      }
      list = found
    } catch {}
    return list
  }

  function pickVideo() {
    const list = allVideos()
    if (!list.length) return null
    let best = list[0]
    let bestScore = -1
    for (const v of list) {
      let r = null
      try { r = v.getBoundingClientRect() } catch {}
      const area = r ? Math.max(0, r.width) * Math.max(0, r.height) : 0
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
      const score = area + (dur > 0 ? 1000 : 0) + (v.readyState >= 1 ? 500 : 0)
      if (score > bestScore) { best = v; bestScore = score }
    }
    return best
  }

  function cleanText(t) {
    return String(t || '')
      .replace(/\r/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  /* ---------- 正文读取（对照原版 readPageText：Shadow DOM / 同源 iframe / blocked 判定 / 排除扩展 UI） ---------- */

  /** 递归收集 open Shadow DOM 内的文本（closed 模式返回 null 自动跳过） */
  function collectShadowText(root, out, depth) {
    if (!root || depth > 6) return
    let nodes
    try { nodes = root.querySelectorAll('*') } catch { return }
    for (const n of nodes) {
      if (!n.shadowRoot) continue
      try {
        if (n.shadowRoot.textContent) out.push(String(n.shadowRoot.textContent))
        collectShadowText(n.shadowRoot, out, depth + 1)
      } catch {}
    }
  }

  /* iframe 采集诊断（只进应用日志，不上界面） */
  const ifrDiag = { total: 0, got: 0, cross: 0 }

  function hideForRead() {
    const hidden = []
    const seen = new Set()
    const hide = (el) => {
      if (!el || seen.has(el) || el.id === 'sb-ext-style') return
      seen.add(el)
      hidden.push([el, el.style.display])
      try { el.style.display = 'none' } catch {}
    }
    try {
      const inBody = (el) => { try { return Boolean(document.body && document.body.contains(el)) } catch { return false } }
      const extNodes = document.querySelectorAll('#sb-ext-panel,#sb-ext-badge,#sb-ext-toast,#sb-ext-notice,#sb-ext-tip,#sb-ext-chooser,#sb-ext-sniff,[data-sb-webask],#sb-shot-toast,[id^="sb-ext-"]')
      for (const n of extNodes) {
        // 面板挂在 documentElement 下，不参与 body.innerText；只隐藏误落在 body 里的扩展节点/旧残留
        if (inBody(n)) hide(n)
      }
    } catch {}
    return hidden
  }

  function restoreForRead(hidden) {
    try {
      for (const [n, d] of (hidden || [])) {
        try { n.style.display = d } catch {}
      }
    } catch {}
  }

  /**
   * 抓当前网页的可读文本，返回 { text, blocked, blockReason, usefulChars, maxRepeat, tokens, ifrDiag }。
   * 判定 blocked 的强信号（对照原版）：
   *   · 有效字符 < 120；
   *   · 水印噪声：同一短串高频重复；
   *   · 题干特征明显是题目页但一个选项都没抓到。
   */
  function readPageText() {
    const hidden = hideForRead()
    try {
      const pick = document.querySelector(
        'article, main, [role="main"], .article, .post, .content, #content, .markdown-body'
      )
      let root = pick || document.body
      if (!root) return { text: '', blocked: true, blockReason: 'too-few-chars', usefulChars: 0, maxRepeat: 0, tokens: 0, ifrDiag: { ...ifrDiag } }
      try {
        const tryLen = String(root.innerText || '').replace(/\s/g, '').length
        if (pick && tryLen < 600) root = document.body
      } catch {}

      /* 读活 DOM 的 innerText（原生按真实渲染过滤隐藏元素）；body 回退时临时隐藏 nav/footer 降噪 */
      if (root === document.body) {
        try {
          for (const n of document.querySelectorAll('nav, footer, [role="navigation"], [role="contentinfo"]')) {
            if (!n || n.id === 'sb-ext-style') continue
            try { hidden.push([n, n.style.display]); n.style.display = 'none' } catch {}
          }
        } catch {}
      }

      let text = ''
      try { text = String(root.innerText || '') } catch { text = String(root.textContent || '') }
      text = text.replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

      /* 同源 iframe 递归读正文（学习通作业页/考试页正文常在同源 iframe 内） */
      try {
        const frames = Array.from(document.querySelectorAll('iframe'))
        const ifrTexts = []
        const grab = (doc, depth) => {
          if (!doc || depth > 3) return
          try {
            const t0 = String((doc.body && (doc.body.innerText || '')) || '')
              .replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
            if (t0.length >= 40 && ifrTexts.length < 6) ifrTexts.push(t0)
          } catch {}
          try {
            for (const f2 of Array.from(doc.querySelectorAll('iframe'))) {
              try { grab(f2.contentDocument, depth + 1) } catch {}
            }
          } catch {}
        }
        ifrDiag.total = frames.length
        ifrDiag.got = 0
        ifrDiag.cross = 0
        for (const f of frames) {
          if (ifrTexts.length >= 6) break
          try {
            const d = f.contentDocument
            if (!d) { ifrDiag.cross += 1; continue }
            grab(d, 1)
          } catch { ifrDiag.cross += 1 }
        }
        ifrDiag.got = ifrTexts.length
        if (ifrTexts.length) {
          try { console.debug('[学伴答疑] 补入同源 iframe 正文 ' + ifrTexts.length + ' 个') } catch {}
          text = (ifrTexts.join('\n\n') + '\n\n' + text).trim()
        }
      } catch {}

      /* open Shadow DOM 递归补入，避免组件化站点被误判 blocked */
      const deep = []
      try { collectShadowText(document.body || document.documentElement, deep, 0) } catch {}
      if (deep.length) {
        const extra = deep.join('\n').replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n')
        text = (text + '\n' + extra).trim()
      }

      const useful = text.replace(/\s/g, '').length
      const tokens = (text.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,20}/g) || [])
      const freq = new Map()
      for (const t of tokens) freq.set(t, (freq.get(t) || 0) + 1)
      let maxRepeat = 0
      freq.forEach((v) => { if (v > maxRepeat) maxRepeat = v })
      const noisy = tokens.length >= 40 && maxRepeat >= Math.max(12, tokens.length * 0.18)
      const hasStemLike = /[（(]\s*[)）]|下列|以下|哪一|正确的是|错误的是|不属于|属于|是指|指的是/.test(text)
      const hasOptionLike = /(^|[\s　，,；;])[A-DＡ-Ｄ][\s.、．)）:：]|[（(]\s*[A-DＡ-Ｄ]\s*[)）]/.test(text)
      const isChoiceLike = /[（(]\s*[)）]|第\s*\d+\s*题|单选题|多选题|判断题|A\s*[\.、．]/.test(text)
      const stemNoOptStrict = hasStemLike && !hasOptionLike && isChoiceLike
      const blocked = useful < MIN_USEFUL_CHARS || noisy || stemNoOptStrict
      const blockReason = (useful < MIN_USEFUL_CHARS) ? 'too-few-chars'
        : stemNoOptStrict ? 'stem-without-options'
        : noisy ? 'watermark-noise' : ''

      if (text.length > MAX_PAGE_CHARS) text = text.slice(0, MAX_PAGE_CHARS) + '\n…（页面过长，已截断）'
      return { text, blocked, blockReason, usefulChars: useful, maxRepeat, tokens: tokens.length, ifrDiag: { ...ifrDiag } }
    } catch {
      return { text: '', blocked: true, blockReason: 'too-few-chars', usefulChars: 0, maxRepeat: 0, tokens: 0, ifrDiag: { ...ifrDiag } }
    } finally {
      restoreForRead(hidden)
    }
  }

  function extractText() {
    return readPageText().text
  }

  /* ---------- 视频资源嗅探（豁免能力，保留供 popup/预检使用） ---------- */

  function mediaTypeOf(src) {
    const s = String(src || '')
    if (/^blob:/i.test(s)) return 'blob'
    if (/\.m3u8(\?|#|$)/i.test(s)) return 'hls'
    if (/\.mpd(\?|#|$)/i.test(s)) return 'dash'
    const m = s.match(/\.(mp4|m4v|webm|ogv|ogg|mov|flv|ts)(\?|#|$)/i)
    return m ? m[1].toLowerCase() : ''
  }

  function isDecorativeVideo(v) {
    try {
      const r = v.getBoundingClientRect()
      if (r.width < 80 || r.height < 60) return true
      let el = v
      for (let i = 0; i < 4 && el; i++) {
        const cs = getComputedStyle(el)
        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return true
        el = el.parentElement
      }
      const dur = Number.isFinite(v.duration) ? v.duration : 0
      if (v.muted && v.loop && !v.controls && dur > 0 && dur < 20) return true
    } catch {}
    return false
  }

  function nearbyTitle(el, fallback) {
    try {
      const util = window.__sbSniffTitle
      if (util && typeof util.nearbyTitle === 'function') return util.nearbyTitle(el, fallback, document)
    } catch {}
    try {
      if (document.title) {
        const dt = cleanText(document.title).slice(0, 80)
        if (dt) return dt
      }
    } catch {}
    return cleanText(fallback) || '页面视频'
  }

  function cleanSniffTitle(text) {
    try {
      const util = window.__sbSniffTitle
      if (util && typeof util.cleanTitleText === 'function') return util.cleanTitleText(text)
    } catch {}
    return cleanText(text).slice(0, 80)
  }

  function fileNameOf(src) {
    try {
      const u = new URL(src, location.href)
      const base = decodeURIComponent((u.pathname || '').split('/').filter(Boolean).pop() || '')
      return base || u.host
    } catch {
      return String(src || '').slice(0, 60)
    }
  }

  function sniffLocal() {
    const items = []
    const seen = new Set()
    const pageOgImage = (() => {
      try {
        const pick = (sel) => { const n = document.querySelector(sel); return n ? String(n.getAttribute('content') || '').trim() : '' }
        return pick('meta[property="og:image"]') || pick('meta[name="og:image"]') || pick('meta[name="twitter:image"]') || pick('meta[property="twitter:image"]') || ''
      } catch { return '' }
    })()
    const add = (src, meta) => {
      let raw = String(src || '').trim()
      if (!raw) return
      if (!/^(https?:|blob:)/i.test(raw)) return
      if (/^data:image|\.(png|jpe?g|gif|webp|svg|css|js)(\?|#|$)/i.test(raw)) return
      // blob: 是浏览器内存里的视频流，下载器无法直接访问：改用视频页面地址（如 B 站 BV 页）
      if (/^blob:/i.test(raw)) {
        const fallback = isTop ? location.href : ((document.referrer && /^https?:\/\//i.test(document.referrer)) ? document.referrer : location.href)
        raw = /^https?:\/\//i.test(fallback) ? fallback : ''
        if (!raw) return
      }
      const key = raw
      if (seen.has(key)) return
      seen.add(key)
      const kind = meta && meta.kind === 'video' && !mediaTypeOf(raw) ? 'page' : ((meta && meta.kind) || mediaTypeOf(raw) || 'video')
      items.push({
        src: raw,
        kind,
        isStream: /m3u8|mpd/i.test(raw) || (meta && meta.isStream) || false,
        title: (meta && meta.title) || fileNameOf(raw),
        host: (() => { try { return new URL(raw, location.href).host } catch { return '' } })(),
        poster: String((meta && meta.poster) || pageOgImage || '').slice(0, 1000),
        pageUrl: location.href,
        pageTitle: document.title || '',
        inFrame: !isTop,
      })
    }

    try {
      for (const v of allVideos()) {
        if (isDecorativeVideo(v)) continue
        let src = v.currentSrc || v.src || ''
        if (!src) {
          const s = v.querySelector('source[src]')
          if (s) src = s.src || s.getAttribute('src') || ''
        }
        const title = nearbyTitle(v, '页面视频')
        let poster = ''
        try { poster = String(v.poster || v.getAttribute('poster') || '').trim() } catch {}
        if (!poster) poster = pageOgImage
        if (src) add(src, { kind: 'video', title, isStream: /^blob:/i.test(src), poster })
        else if (v.readyState >= 1 || (Number.isFinite(v.duration) && v.duration > 0)) {
          const key = 'page:' + location.href
          if (!seen.has(key)) {
            seen.add(key)
            items.push({ src: '', kind: 'page', isStream: true, title, host: location.host, poster: String(poster || pageOgImage || '').slice(0, 1000), pageUrl: location.href, pageTitle: document.title || '', inFrame: !isTop })
          }
        }
      }
      for (const s of document.querySelectorAll('video source[src], a[href], link[href]')) {
        const raw = s.src || s.href || s.getAttribute('src') || s.getAttribute('href') || ''
        if (!VIDEO_EXT_RE.test(raw)) continue
        const tag = s.tagName
        if (tag === 'SOURCE') add(raw, { kind: mediaTypeOf(raw) || 'video', title: nearbyTitle(s.closest('video') || s, fileNameOf(raw)), poster: (s.closest('video') && s.closest('video').poster) || pageOgImage })
        else if (tag === 'A') add(raw, { kind: mediaTypeOf(raw) || 'video', title: cleanSniffTitle(s.textContent || '') || nearbyTitle(s, fileNameOf(raw)), poster: pageOgImage })
      }
      try {
        const entries = performance.getEntriesByType ? performance.getEntriesByType('resource') : []
        for (const e of entries) {
          const name = e && e.name ? String(e.name) : ''
          if (!VIDEO_EXT_RE.test(name)) continue
          add(name, { kind: mediaTypeOf(name) || 'video', title: fileNameOf(name), poster: pageOgImage })
        }
      } catch {}
      try {
        const scripts = Array.from(document.querySelectorAll('script:not([src])')).slice(0, 30)
        for (const sc of scripts) {
          const txt = String(sc.textContent || '')
          if (!/m3u8|\.mp4|video/i.test(txt) || txt.length > 200000) continue
          const ms = txt.match(/(?:https?:)?\/\/[^'"\s<>]+\.(?:m3u8|mp4|webm|m4v)(?:\?[^'"\s<>]*)?/gi) || []
          for (const m of ms.slice(0, 10)) add(m.startsWith('//') ? location.protocol + m : m, { kind: mediaTypeOf(m) || 'video', title: fileNameOf(m), poster: pageOgImage })
        }
      } catch {}
    } catch {}

    let pageHeading = ''
    try {
      pageHeading = nearbyTitle(null, '', document)
      if (pageHeading === '页面视频') pageHeading = ''
      if (!pageHeading) {
        const util = window.__sbSniffTitle
        const noise = util && typeof util.isUiNoiseTitle === 'function' ? util.isUiNoiseTitle : () => false
        const hs = Array.from(document.querySelectorAll('h1,h2,h3,h4,[class*="chapter"],[class*="course-title"],[class*="courseName"],[class*="video-title"],[class*="videoTitle"],[class*="lesson"],[class*="title"]'))
        for (const n of hs) {
          const raw = cleanText(n.textContent || '')
          if (!raw || raw.length < 2 || raw.length > 70) continue
          if (!noise(raw)) { pageHeading = raw; break }
        }
      }
    } catch {}
    return {
      ok: true,
      pageUrl: location.href,
      pageTitle: document.title || '',
      pageHeading,
      host: location.host,
      frameUrl: location.href,
      items: items.slice(0, 30),
    }
  }

  /* ---------- 时间戳跳转 ---------- */

  function seekTo(sec) {
    const n = Number(sec)
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'bad-sec' }
    const v = pickVideo()
    if (!v) return { ok: false, error: 'no-video' }
    try {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null
      const target = dur ? Math.min(n, Math.max(0, dur - 0.05)) : n
      v.currentTime = target
      try {
        v.dataset.sbSeekSec = String(target)
        document.documentElement.dataset.sbLastSeek = String(target)
        document.documentElement.dataset.sbSeekFrame = isTop ? 'top' : 'iframe'
      } catch {}
      try { v.focus && v.focus({ preventScroll: true }) } catch {}
      showToast(`学伴答疑：已跳转到 ${fmtSec(target)}`)
      if (!isTop) {
        try { if (window.top) window.top.postMessage({ __sbExt: true, type: 'sb-ext-seeked', sec: Math.floor(n), target }, '*') } catch {}
      }
      return {
        ok: true,
        sec: Math.floor(n),
        target,
        currentTime: v.currentTime,
        duration: dur,
        videoCount: allVideos().length,
        pageUrl: location.href,
        pageTitle: document.title || '',
        inFrame: !isTop,
      }
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) }
    }
  }

  function computeFontInfo(rawText) {
    let text = String(rawText || '')
    let font = null
    try {
      const fd = window.__sbFontDecrypt
      if (fd && typeof fd.decodeText === 'function') {
        const r = fd.decodeText(text, document)
        if (r && r.detected) {
          if (r.decoded) text = r.decoded
          font = {
            detected: true,
            hit: Number(r.hit) || 0,
            total: Number(r.total) || 0,
            charsetSize: Number(r.charsetSize) || 0,
            source: r.source || 'font-map',
            confidence: r.confidence !== undefined ? r.confidence : null,
            lowCount: Array.isArray(r.low) ? r.low.length : 0,
            fontKB: Number(r.fontKB) || 0,
          }
        } else if (r && r.source) {
          font = { detected: false, source: r.source }
        }
      }
    } catch {}
    return { text, font }
  }

  function getPageInfo() {
    const pageRead = readPageText()
    const rawText = pageRead.text
    const decoded = computeFontInfo(rawText)
    const text = decoded.text
    const font = decoded.font
    const v = pickVideo()
    const sniff = sniffLocal()
    return {
      ok: true,
      page: {
        pageTitle: document.title || '',
        pageUrl: location.href,
        host: location.host,
        pageText: text,
        pageTextLen: text.length,
        pageTextRawLen: rawText.length,
        pageBlocked: Boolean(pageRead.blocked),
        blockReason: String(pageRead.blockReason || ''),
        usefulChars: Number(pageRead.usefulChars) || 0,
        maxRepeat: Number(pageRead.maxRepeat) || 0,
        tokens: Number(pageRead.tokens) || 0,
        ifrDiag: pageRead.ifrDiag || null,
        font,
        videos: allVideos().length,
        sniffCount: sniff.items.length,
        video: v ? {
          currentTime: Number(v.currentTime) || 0,
          duration: Number.isFinite(v.duration) ? Number(v.duration) : null,
          paused: Boolean(v.paused),
        } : null,
      },
    }
  }

  /* ---------- 面板样式 ---------- */

  const STYLE_TEXT = `
    #sb-ext-badge{position:fixed;right:20px;bottom:20px;z-index:2147483645;width:44px;height:44px;border-radius:50%;border:1px solid rgba(69,96,232,.16);background:#fff;color:#4560E8;display:flex;align-items:center;justify-content:center;cursor:grab;box-shadow:0 8px 22px rgba(0,0,0,.28),0 0 0 1px rgba(0,0,0,.04);padding:0;font:inherit;touch-action:none;user-select:none;-webkit-user-select:none;transition:transform .15s ease,box-shadow .15s ease}
    #sb-ext-badge:hover{transform:translateY(-2px);box-shadow:0 12px 28px rgba(0,0,0,.42)}
    #sb-ext-badge:active{transform:scale(.96)}
    #sb-ext-badge:focus-visible{outline:2px solid rgba(69,96,232,.75);outline-offset:2px}
    #sb-ext-badge svg{display:block;pointer-events:none;width:32px;height:32px}
    #sb-ext-badge.is-dragging{transition:none!important;transform:none!important;cursor:grabbing;box-shadow:0 12px 28px rgba(0,0,0,.55)}
    #sb-ext-panel{position:fixed;right:20px;bottom:76px;z-index:2147483646;width:min(420px,calc(100vw - 24px));max-height:min(680px,calc(100vh - 32px));box-sizing:border-box;background:#1b1d21;border:1px solid rgba(255,255,255,.12);border-radius:14px;box-shadow:0 16px 44px rgba(0,0,0,.55);color:#e8eaed;font:13px/1.6 -apple-system,"Microsoft YaHei","PingFang SC","Helvetica Neue",Arial,sans-serif;display:flex;flex-direction:column;overflow:hidden}
    #sb-ext-panel[hidden]{display:none!important}
    #sb-ext-panel.is-dragging{transition:none!important;cursor:grabbing}
    html.sb-ext-dragging,html.sb-ext-dragging body{user-select:none!important;-webkit-user-select:none!important}
    html.sb-ext-dragging #sb-ext-badge,html.sb-ext-dragging #sb-ext-panel{transition:none!important}
    #sb-ext-head{display:flex;align-items:center;gap:6px;height:44px;padding:0 8px 0 11px;box-sizing:border-box;background:#23262b;border-bottom:1px solid rgba(255,255,255,.08);flex:none;user-select:none;-webkit-user-select:none;cursor:grab;touch-action:none}
    #sb-ext-head.is-dragging{cursor:grabbing}
    #sb-ext-head-title{display:flex;align-items:center;gap:7px;flex:1;min-width:0;font-size:13.5px;font-weight:600;color:#f1f3f5;overflow:hidden}
    #sb-ext-head-title .sb-ext-book{display:inline-flex;align-items:center;justify-content:center;width:19px;height:19px;flex:none;color:#8ba3ff}
    .sb-ext-head-name{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .sb-ext-head-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;flex:none;border-radius:8px;border:0;background:transparent;color:#9aa0a8;font-size:13px;line-height:1;cursor:pointer;padding:0;transition:background .12s ease,color .12s ease}
    .sb-ext-head-btn:hover{color:#fff;background:rgba(255,255,255,.08)}
    .sb-ext-head-btn:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    .sb-ext-head-btn:disabled{opacity:.45;cursor:default}
    #sb-ext-close svg{width:15px;height:15px;display:block}
    #sb-ext-more svg{width:17px;height:17px;display:block}
    #sb-ext-conn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 5px;border:0;border-radius:12px;background:transparent;color:#9aa0a8;font:11.5px/1 "Microsoft YaHei","PingFang SC",sans-serif;cursor:pointer;flex:none;white-space:nowrap}
    #sb-ext-conn:hover{background:rgba(255,255,255,.07)}
    #sb-ext-conn:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    #sb-ext-conn .sb-ext-dot{width:8px;height:8px;border-radius:50%;background:#8b939e;box-shadow:0 0 0 2px rgba(139,147,158,.16);flex:none}
    #sb-ext-conn.is-ok .sb-ext-dot{background:#3fcf7f;box-shadow:0 0 0 2px rgba(63,207,127,.18)}
    #sb-ext-conn.is-off{color:#fca5a5}
    #sb-ext-conn.is-off .sb-ext-dot{background:#f87171;box-shadow:0 0 0 2px rgba(248,113,113,.2)}
    #sb-ext-conn-text{display:none;font-size:11px;line-height:1}
    #sb-ext-conn.is-off #sb-ext-conn-text{display:inline}
    #sb-ext-autorecog{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 7px;flex:none;border-radius:13px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#c8ccd2;font:11px/1 "Microsoft YaHei","PingFang SC",sans-serif;cursor:pointer;white-space:nowrap}
    #sb-ext-autorecog:hover{background:rgba(255,255,255,.09);color:#fff}
    #sb-ext-autorecog:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    #sb-ext-autorecog:disabled{opacity:.5;cursor:default}
    #sb-ext-autorecog .sb-ext-auto-state{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:rgba(255,255,255,.12);color:#c8ccd2;font-size:10.5px;font-weight:600;box-sizing:border-box}
    #sb-ext-autorecog.is-on{border-color:rgba(69,96,232,.6);background:rgba(69,96,232,.2);color:#a9bbff}
    #sb-ext-autorecog.is-on .sb-ext-auto-state{background:rgba(69,96,232,.95);color:#fff}
    #sb-ext-banner{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,.08);background:rgba(248,113,113,.1);color:#fecaca;font-size:12px;line-height:1.5;flex:none}
    #sb-ext-banner[hidden]{display:none!important}
    #sb-ext-banner.is-fatal{background:rgba(245,158,11,.12);color:#fde68a}
    #sb-ext-banner.is-info{background:rgba(69,96,232,.14);color:#cdd7ff}
    #sb-ext-banner .sb-ext-banner-ic{display:inline-flex;width:14px;height:14px;flex:none;margin-top:2px}
    #sb-ext-banner .sb-ext-banner-ic svg{width:14px;height:14px;display:block}
    #sb-ext-banner .sb-ext-banner-text{flex:1;min-width:0;white-space:pre-line;overflow-wrap:anywhere}
    #sb-ext-banner .sb-ext-banner-actions{display:flex;align-items:center;gap:6px;flex:none}
    .sb-ext-banner-btn{height:24px;padding:0 9px;border-radius:7px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.08);color:#fff;font:11.5px/1 "Microsoft YaHei","PingFang SC",sans-serif;font-weight:600;cursor:pointer;white-space:nowrap}
    .sb-ext-banner-btn:hover{background:rgba(255,255,255,.16)}
    .sb-ext-banner-btn.primary{background:#4560e8;border-color:transparent}
    .sb-ext-banner-btn.primary:hover{background:#5670f0}
    .sb-ext-banner-btn:disabled{opacity:.55;cursor:default}
    .sb-ext-banner-btn:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    #sb-ext-msgs-wrap{position:relative;display:flex;flex-direction:column;flex:1 1 auto;min-height:0;background:#16181c}
    #sb-ext-msgs{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#16181c;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.18) transparent}
    #sb-ext-msgs::-webkit-scrollbar{width:6px}
    #sb-ext-msgs::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18);border-radius:3px}
    .sb-ext-msg{position:relative;max-width:88%;padding:8px 10px;border-radius:14px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;box-sizing:border-box;display:flex;flex-direction:column;gap:6px}
    .sb-ext-msg.assistant{align-self:stretch;max-width:100%;background:rgba(255,255,255,.05);color:#dfe3e8;padding-right:34px}
    .sb-ext-msg.user{align-self:flex-end;background:rgba(69,96,232,.18);color:#dfe4ff}
    .sb-ext-msg.typing{color:#9aa2ad}
    .sb-ext-msg img{display:block;max-width:100%;max-height:180px;border-radius:8px;border:1px solid rgba(255,255,255,.14);object-fit:contain;background:#0d0e11}
    .sb-ext-msg-text{white-space:pre-wrap;word-break:break-word}
    .sb-ext-msg a.sb-ext-link{color:#9db4ff;text-decoration:underline;font-size:12px;word-break:break-all}
    .sb-ext-copy{position:absolute;top:6px;right:6px;width:20px;height:20px;display:none;align-items:center;justify-content:center;border-radius:6px;cursor:pointer;color:#9aa0a8;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);user-select:none;z-index:2}
    .sb-ext-copy svg{display:block;width:12px;height:12px}
    .sb-ext-msg.assistant:hover .sb-ext-copy{display:flex}
    .sb-ext-card{display:flex;align-items:center;gap:8px;max-width:100%;box-sizing:border-box;padding:8px 10px;border-radius:10px;font-size:12.5px;line-height:1.5}
    .sb-ext-card-err{align-self:stretch;background:rgba(248,113,113,.1);border:1px solid rgba(248,113,113,.25);color:#fecaca}
    .sb-ext-card-err.is-fatal{background:rgba(245,158,11,.12);border-color:rgba(245,158,11,.35);color:#fde68a}
    .sb-ext-card-ic{display:inline-flex;width:15px;height:15px;flex:none;color:#f87171}
    .sb-ext-card-err.is-fatal .sb-ext-card-ic{color:#fbbf24}
    .sb-ext-card-ic svg{width:15px;height:15px;display:block}
    .sb-ext-card-text{flex:1;min-width:0;overflow-wrap:anywhere}
    .sb-ext-card-btn{flex:none;height:24px;padding:0 9px;border-radius:7px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font:11.5px/1 "Microsoft YaHei","PingFang SC",sans-serif;font-weight:600;cursor:pointer;white-space:nowrap}
    .sb-ext-card-btn:hover{background:rgba(255,255,255,.16)}
    .sb-ext-card-btn:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    .sb-ext-card-longshot{align-self:stretch;flex-direction:column;align-items:stretch;gap:8px;padding:8px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12);color:#dfe3e8}
    .sb-ext-longshot-top{display:flex;align-items:center;gap:10px;min-width:0}
    .sb-ext-longshot-thumb{flex:none;width:84px;height:60px;padding:0;border:1px solid rgba(255,255,255,.14);border-radius:8px;overflow:hidden;background:#0d0e11;cursor:zoom-in}
    .sb-ext-longshot-thumb:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    .sb-ext-longshot-thumb img{display:block;width:100%;height:100%;object-fit:cover}
    .sb-ext-longshot-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
    .sb-ext-longshot-meta{font-size:12.5px;color:#f1f3f5;font-weight:600;overflow-wrap:anywhere}
    .sb-ext-longshot-dl{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 10px;border-radius:7px;background:rgba(69,96,232,.92);color:#fff;font:12px/1 "Microsoft YaHei","PingFang SC",sans-serif;font-weight:600;text-decoration:none;white-space:nowrap;align-self:flex-start}
    .sb-ext-longshot-dl:hover{background:rgba(82,110,246,.98)}
    .sb-ext-longshot-dl:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    .sb-ext-card-note{font-size:11.5px;color:#9aa2ad;overflow-wrap:anywhere}
    #sb-ext-jump{position:absolute;right:10px;bottom:8px;width:26px;height:26px;border-radius:50%;background:rgba(69,96,232,.92);color:#fff;display:none;align-items:center;justify-content:center;cursor:pointer;font-size:13px;line-height:1;border:0;box-shadow:0 2px 8px rgba(0,0,0,.4);z-index:5;user-select:none;padding:0}
    #sb-ext-jump:hover{background:rgba(82,110,246,.98)}
    #sb-ext-jump:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    #sb-ext-composer{flex:none;border-top:1px solid rgba(255,255,255,.08);background:#1b1d21;display:flex;flex-direction:column}
    #sb-ext-attach{display:flex;align-items:center;gap:8px;padding:8px 10px 0;background:#1b1d21;flex:none}
    #sb-ext-attach[hidden]{display:none!important}
    #sb-ext-attach img{height:40px;max-width:80px;object-fit:contain;border-radius:6px;border:1px solid rgba(255,255,255,.14);background:#0d0e11}
    #sb-ext-attach-text{flex:1 1 auto;min-width:0;font-size:11.5px;color:#9aa2ad;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #sb-ext-attach-remove{flex:none;width:24px;height:24px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.06);color:#c8ccd2;font-size:13px;line-height:1;cursor:pointer;padding:0}
    #sb-ext-attach-remove:hover{color:#fff;background:rgba(255,255,255,.12)}
    #sb-ext-input-row{display:flex;align-items:flex-end;gap:8px;padding:9px 10px;background:#1b1d21;flex:none}
    #sb-ext-input{flex:1 1 auto;min-height:38px;height:38px;max-height:110px;line-height:20px;resize:none;box-sizing:border-box;border-radius:12px;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.06);color:#e8eaed;padding:8px 11px;font:13px/20px "Microsoft YaHei","PingFang SC","Helvetica Neue",Arial,sans-serif;outline:none;overflow-y:hidden;scrollbar-width:none;display:block}
    #sb-ext-input.sb-ext-input-scroll{overflow-y:auto;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.22) transparent}
    #sb-ext-input::-webkit-scrollbar{width:4px;height:4px}
    #sb-ext-input::-webkit-scrollbar-button{display:none;width:0;height:0}
    #sb-ext-input::-webkit-scrollbar-thumb{background:rgba(255,255,255,.22);border-radius:2px}
    #sb-ext-input:focus{border-color:rgba(91,124,240,.75);box-shadow:0 0 0 2px rgba(74,110,232,.18)}
    #sb-ext-input::placeholder{color:rgba(255,255,255,.38)}
    .sb-ext-icon-btn{flex:none;width:34px;height:34px;border-radius:50%;border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.05);color:#9aa0a8;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
    .sb-ext-icon-btn:hover{color:#fff;background:rgba(255,255,255,.1)}
    .sb-ext-icon-btn:disabled{opacity:.45;cursor:default}
    .sb-ext-icon-btn:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    .sb-ext-icon-btn svg{width:16px;height:16px;display:block}
    #sb-ext-send{flex:none;width:36px;height:36px;border-radius:50%;border:0;background:rgba(69,96,232,.95);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
    #sb-ext-send:hover{background:rgba(82,110,246,.98)}
    #sb-ext-send:disabled{opacity:.55;cursor:default}
    #sb-ext-send:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:1px}
    #sb-ext-send svg{width:16px;height:16px;display:block}
    #sb-ext-send.is-sending svg{width:13px;height:13px}
    #sb-ext-notice{position:absolute;top:48px;left:10px;right:10px;padding:6px 10px;border-radius:8px;background:#5a2b2b;color:#ffd7d7;font-size:12px;z-index:9;text-align:center;box-shadow:0 4px 14px rgba(0,0,0,.4);display:none;pointer-events:none}
    #sb-ext-menu{position:fixed;z-index:2147483647;min-width:188px;padding:5px;border-radius:10px;background:#23262b;border:1px solid rgba(255,255,255,.14);box-shadow:0 12px 34px rgba(0,0,0,.55);display:flex;flex-direction:column;gap:1px;box-sizing:border-box}
    #sb-ext-menu[hidden]{display:none!important}
    .sb-ext-menu-item{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 9px;border:0;border-radius:7px;background:transparent;color:#dfe3e8;font:12.5px/1 "Microsoft YaHei","PingFang SC",sans-serif;text-align:left;cursor:pointer;white-space:nowrap}
    .sb-ext-menu-item:hover{background:rgba(255,255,255,.08);color:#fff}
    .sb-ext-menu-item:disabled{opacity:.45;cursor:default}
    .sb-ext-menu-item:focus-visible{outline:2px solid rgba(139,163,255,.85);outline-offset:-1px}
    .sb-ext-menu-ic{display:inline-flex;width:14px;height:14px;flex:none;color:#9aa0a8}
    .sb-ext-menu-ic svg{width:14px;height:14px;display:block}
    .sb-ext-menu-sep{height:1px;margin:4px 6px;background:rgba(255,255,255,.08)}
    #sb-ext-font-note{display:block;padding:4px 9px;font-size:11.5px;color:#8fd3a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    #sb-ext-font-note[hidden]{display:none!important}
    #sb-ext-conn-pop{position:fixed;z-index:2147483647;width:252px;box-sizing:border-box;padding:10px 12px;border-radius:10px;background:#23262b;border:1px solid rgba(255,255,255,.14);box-shadow:0 12px 34px rgba(0,0,0,.55);color:#c8ccd2;font-size:12px;line-height:1.6}
    #sb-ext-conn-pop[hidden]{display:none!important}
    #sb-ext-conn-pop .sb-ext-conn-pop-title{color:#f1f3f5;font-weight:600;margin-bottom:4px}
    #sb-ext-conn-pop .sb-ext-conn-pop-actions{display:flex;gap:6px;justify-content:flex-end;margin-top:8px}
    #sb-ext-tip{position:fixed;z-index:2147483647;width:280px;box-sizing:border-box;padding:10px 12px;border-radius:10px;background:#23262b;color:#c8ccd2;font-size:12px;line-height:1.65;border:1px solid rgba(255,255,255,.14);box-shadow:0 12px 34px rgba(0,0,0,.5)}
    #sb-ext-tip[hidden]{display:none!important}
    #sb-ext-tip .sb-ext-tip-line+.sb-ext-tip-line{margin-top:6px}
    .sb-ext-tip-close{margin-top:8px;height:26px;padding:0 11px;border-radius:7px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font:11.5px/1 "Microsoft YaHei","PingFang SC",sans-serif;font-weight:600;cursor:pointer}
    .sb-ext-tip-close:hover{background:rgba(255,255,255,.16)}
    #sb-ext-preview{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.82);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;cursor:zoom-out}
    #sb-ext-preview img{max-width:100%;max-height:100%;object-fit:contain;border-radius:8px;box-shadow:0 12px 44px rgba(0,0,0,.6);background:#0d0e11}
    #sb-ext-toast{position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;background:rgba(24,26,32,.95);color:#fff;font:13px/1.5 "Microsoft YaHei","PingFang SC",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.14);pointer-events:none;max-width:80vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    @media (prefers-reduced-motion: reduce){
      #sb-ext-badge,#sb-ext-badge:hover,#sb-ext-badge:active{transition:none!important;transform:none!important}
      #sb-ext-badge.is-dragging{transform:none!important}
      .sb-ext-head-btn,#sb-ext-autorecog,.sb-ext-banner-btn{transition:none!important}
    }
    /* 第102轮（prompt-100 §4）：网页内视频资源嗅探卡片 + 带封面缩略图选择框 */
    #sb-ext-sniff{position:fixed;right:76px;bottom:24px;z-index:2147483644;display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:10px;background:#1b1d21;border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 22px rgba(0,0,0,.45);color:#e8eaed;font:12.5px/1.4 "Microsoft YaHei","PingFang SC",sans-serif;cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}
    #sb-ext-sniff.is-dragging{cursor:grabbing;transition:none!important}
    #sb-ext-sniff[hidden]{display:none!important}
    #sb-ext-sniff-btn,#sb-ext-sniff-toggle{height:28px;padding:0 10px;border-radius:7px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.08);color:#fff;font:12px/1 "Microsoft YaHei","PingFang SC",sans-serif;cursor:pointer;white-space:nowrap}
    #sb-ext-sniff-toggle{background:linear-gradient(145deg,#4560e8,#3a4fd0);border-color:transparent}
    #sb-ext-chooser{position:fixed;right:76px;bottom:68px;z-index:2147483645;width:min(390px,calc(100vw - 24px));max-height:min(56vh,460px);overflow:auto;padding:10px;border-radius:12px;background:#1b1d21;border:1px solid rgba(255,255,255,.14);box-shadow:0 16px 40px rgba(0,0,0,.55);color:#e8eaed;font:12.5px/1.5 "Microsoft YaHei","PingFang SC",sans-serif;box-sizing:border-box}
    #sb-ext-chooser[hidden]{display:none!important}
    #sb-ext-chooser-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;font-weight:600}
    #sb-ext-chooser-close{height:24px;padding:0 9px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:transparent;color:#cfd3da;font:11.5px/1 inherit;cursor:pointer}
    .sb-ext-res{display:flex;align-items:center;gap:9px;padding:7px;border-radius:9px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.04);margin-bottom:6px}
    .sb-ext-res:last-child{margin-bottom:0}
    .sb-ext-res-thumb{flex:none;width:78px;height:46px;border-radius:6px;object-fit:cover;background:#101216;border:1px solid rgba(255,255,255,.1)}
    .sb-ext-res-thumb.sb-ext-res-thumb-empty{display:flex;align-items:center;justify-content:center;font-size:11px;color:#9aa0aa}
    .sb-ext-res-info{flex:1 1 auto;min-width:0}
    .sb-ext-res-name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .sb-ext-res-meta{font-size:11px;color:#9aa0aa;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .sb-ext-res-btn{flex:none;height:28px;padding:0 11px;border-radius:7px;border:0;background:linear-gradient(145deg,#4560e8,#3a4fd0);color:#fff;font:12px/1 "Microsoft YaHei","PingFang SC",sans-serif;cursor:pointer}
  `

  function ensureStyle() {
    try {
      const styles = Array.from(document.querySelectorAll('#sb-ext-style'))
      let st = styles[0] || null
      for (let i = 1; i < styles.length; i++) { try { styles[i].remove() } catch {} }
      if (!st) {
        st = document.createElement('style')
        st.id = 'sb-ext-style'
        ;(document.head || document.documentElement).appendChild(st)
      }
      if (st.textContent !== STYLE_TEXT) st.textContent = STYLE_TEXT
    } catch {}
  }

  let toastTimer = null
  function showToast(text) {
    ensureStyle()
    try {
      let el = document.getElementById('sb-ext-toast')
      if (!el) {
        el = document.createElement('div')
        el.id = 'sb-ext-toast'
        ;(document.body || document.documentElement).appendChild(el)
      }
      el.textContent = text
      el.style.display = 'block'
      if (toastTimer) clearTimeout(toastTimer)
      toastTimer = setTimeout(() => { try { el.style.display = 'none' } catch {} }, 2600)
    } catch {}
  }

  let noticeTimer = null
  function flashNotice(text) {
    try {
      const panel = document.getElementById('sb-ext-panel')
      if (!panel) { showToast(text); return }
      let n = document.getElementById('sb-ext-notice')
      if (!n) {
        n = document.createElement('div')
        n.id = 'sb-ext-notice'
        panel.appendChild(n)
      }
      n.textContent = String(text || '')
      n.style.display = 'block'
      if (noticeTimer) clearTimeout(noticeTimer)
      noticeTimer = setTimeout(() => { try { n.style.display = 'none' } catch {} }, 2200)
    } catch {}
  }

  /* ---------- 富文本渲染 / 去尾注 / 去时间戳 / 复制 ---------- */

  const RICH_COLORS = { title: '#8ba3ff', key: '#3fcf7f' }

  function stripMarkdown(s) {
    let t = String(s || '')
    t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '')
    t = t.replace(/\*\*([^*\n]+)\*\*/g, '$1')
    t = t.replace(/__([^_\n]+)__/g, '$1')
    t = t.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)）]|$)/g, '$1$2')
    t = t.replace(/(^|[\s(（])_([^_\n]+)_(?=[\s)）]|$)/g, '$1$2')
    t = t.replace(/`([^`\n]+)`/g, '$1')
    t = t.replace(/^\s*```[a-zA-Z0-9]*\s*$/gm, '')
    t = t.replace(/^\s*([-*_])\1{2,}\s*$/gm, '')
    t = t.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, '$1（$2）')
    t = t.replace(/^\s*\|(.+)\|\s*$/gm, (m0, inner) => inner.split('|').map((x) => x.trim()).filter(Boolean).join('  '))
    t = t.replace(/^\s{0,3}>\s?/gm, '')
    t = t.replace(/\n{3,}/g, '\n\n')
    return t.trim()
  }

  /** AI 回答末尾的「顺带说明」不展示；保留应用自己追加的检索/核对脚注 */
  function stripTrailingAside(text) {
    const raw = String(text == null ? '' : text)
    if (!/顺带说明|顺带说一句|转写说明|本条答案依据应用代为联网检索|以上是应用实时检索到的真实结果|以下由应用代为联网检索|需要你自己核对/.test(raw)) return raw
    const lines = raw.replace(/\r\n?/g, '\n').split('\n')
    const appNote = (t) => /^(?:（本条答案依据应用代为联网检索|（以上是应用实时检索到的真实结果|【以下由应用代为联网检索|⚠️\s*需要你自己核对|——\s*\n?(?:【以下由应用代为联网检索|⚠️\s*需要你自己核对))/.test(t.trim())
    const strongFix = /应为|应是|更像是|识别误差|转写误差|可能有误|可能有识别|供你核对|把.{0,20}听错|都是.{0,16}听错|是.{0,16}听错/
    const scanCode = (arr) => {
      const flags = new Array(arr.length).fill(false)
      let fence = null
      for (let i = 0; i < arr.length; i++) {
        const line = arr[i]
        if (fence) {
          flags[i] = true
          const close = line.match(/^\s*(`{3,}|~{3,})\s*$/)
          if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null
        } else {
          const open = line.match(/^\s*(`{3,}|~{3,})/)
          if (open) { fence = open[1]; flags[i] = true }
        }
      }
      return flags
    }
    const candidate = (arr, flags, idx) => {
      const rawLine = arr[idx]
      if (flags[idx] || /^(?: {4}|\t)/.test(rawLine)) return null
      let t = rawLine.replace(/^[ \t]*(?:>\s*)+/, '')
      t = t.replace(/^[ \t]*(?:#{1,6}[ \t]+|(?:[-*+•·▪◦]|\d{1,3}[.、)])\s+)?/, '')
      t = t.trimStart().replace(/^[*_]{1,3}[ \t]*/, '').trimStart()
      const labels = ['顺带说明', '顺带说一句', '转写说明']
      for (const lb of labels) {
        if (t.startsWith('【' + lb + '】') || t.startsWith('[' + lb + ']')) return { label: lb, rest: t.slice(lb.length + 2) }
      }
      for (const lb of labels) {
        if (!t.startsWith(lb)) continue
        let rest = t.slice(lb.length)
        let closed = false
        const mark = rest.match(/^[*_\]】]+/)
        if (mark) { rest = rest.slice(mark[0].length); closed = true }
        rest = rest.replace(/^[ \t\u3000]+/, '')
        if (rest === '' || /^[（(：:—–-]/.test(rest)) return { label: lb, rest }
        if (closed) return { label: lb, rest }
        if (lb === '顺带说一句' && /^[，,]/.test(rest)) return { label: lb, rest }
        return null
      }
      return null
    }
    const lastBlock = (arr) => {
      let end = arr.length
      while (end > 0 && arr[end - 1].trim() === '') end--
      if (end <= 0) return null
      let start = end - 1
      while (start > 0 && arr[start - 1].trim() !== '') start--
      return [start, end]
    }
    let work = lines.slice()
    let workCode = scanCode(work)
    const suffix = []
    for (let n = 0; n < 12; n++) {
      const range = lastBlock(work)
      if (!range) break
      const textBlock = work.slice(range[0], range[1]).join('\n')
      if (!appNote(textBlock)) break
      suffix.push(work.slice(range[0], range[1]))
      work.splice(range[0], range[1] - range[0])
      workCode = scanCode(work)
    }
    let removed = false
    for (let n = 0; n < 12; n++) {
      const range = lastBlock(work)
      if (!range) break
      const [start, end] = range
      let k = -1
      const headInfo = candidate(work, workCode, start)
      if (headInfo) k = start
      else {
        for (let i = end - 1; i > start; i--) {
          if (candidate(work, workCode, i)) { k = i; break }
        }
      }
      if (k < 0) break
      const info = candidate(work, workCode, k)
      const blockText = work.slice(k, end).join('\n')
      if (info.label !== '顺带说明' && !strongFix.test(blockText)) break
      work.splice(k, end - k)
      removed = true
    }
    if (!removed) return raw
    while (work.length && work[work.length - 1].trim() === '') work.pop()
    let out = work.join('\n').replace(/[ \t]+$/gm, '')
    if (suffix.length) {
      if (out.trim()) out += '\n\n'
      out += suffix.reverse().map((b) => b.join('\n')).join('\n\n')
    }
    out = out.replace(/\n{3,}/g, '\n\n').replace(/^\s*\n+/, '').trimEnd()
    return out.trim() ? out : raw
  }

  /** 去掉回答里的括号时间戳标记（不删裸的 3:10 比分/比例） */
  function stripTsInReply(s) {
    return String(s || '')
      .replace(/[ \t]*（含\s*\d{1,3}:\d{2}(?:\s*\/\s*\d{1,3}:\d{2})*\s*）/g, '')
      .replace(/^[ \t]*[（(\[［【]\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—~～至]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*[)）\]］】][ \t]*/gm, '')
      .replace(/[ \t]*[（(\[［【]\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—~～至]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*[)）\]］】]/g, '')
  }

  /** 把 AI 回复按【】/「」切块渲染进宿主元素（DOM 分块，不解析 HTML，防 XSS） */
  function renderRich(host, text) {
    if (!host) return
    const src = stripTsInReply(stripMarkdown(stripTrailingAside(String(text || ''))))
    const keptBtn = host.__copyBtn || null
    host.textContent = ''
    const re = /【([^】\n]{1,40})】|「([^」\n]{1,80})」/g
    let last = 0
    let m
    const pushPlain = (s) => {
      if (!s) return
      host.appendChild(document.createTextNode(s))
    }
    while ((m = re.exec(src))) {
      pushPlain(src.slice(last, m.index))
      const span = document.createElement('span')
      if (m[1] != null) {
        span.textContent = m[1]
        span.style.cssText = 'color:' + RICH_COLORS.title + ';font-weight:600;display:block;margin:6px 0 2px'
      } else {
        span.textContent = m[2]
        span.style.cssText = 'color:' + RICH_COLORS.key
      }
      host.appendChild(span)
      last = m.index + m[0].length
    }
    pushPlain(src.slice(last))
    if (!host.childNodes.length) host.textContent = src
    if (keptBtn) host.appendChild(keptBtn)
  }

  async function doCopy(text) {
    const s = String(text || '')
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(s)
        return
      }
    } catch {}
    try {
      const ta = document.createElement('textarea')
      ta.value = s
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    } catch {}
  }

  function makeCopyBtn(contentHost, msgNode) {
    const btn = mk('span', 'sb-ext-copy')
    const iconHtml = (ic) => '<span style="display:inline-flex;width:12px;height:12px">' + ic + '</span>'
    btn.innerHTML = iconHtml(ICONS.copy)
    btn.title = '复制这条回复'
    btn.addEventListener('mousedown', (e) => e.stopPropagation())
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      await doCopy(contentHost.innerText || contentHost.textContent || '')
      btn.innerHTML = iconHtml(ICONS.check)
      btn.title = '已复制'
      setTimeout(() => { btn.innerHTML = iconHtml(ICONS.copy); btn.title = '复制这条回复' }, 1200)
    })
    msgNode.appendChild(btn)
    return btn
  }

  /* ---------- 面板 DOM 工具 ---------- */

  function mk(tag, cls, text) {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined && text !== null) n.textContent = String(text)
    return n
  }

  /* ---------- UI 监听清理 / 位置持久化 / 拖动 / 弹层 ---------- */

  let uiCleanupFns = []
  let clickSwallowCleanups = []
  let pasteBound = false
  let previewEl = null
  let menuOpen = false
  let connPopOpen = false
  let tipPinned = false
  let connTimer = null
  let viewportRaf = 0
  let posLoaded = false
  let posLoading = false
  const posState = { ball: null, panel: null, sniff: null }

  function addUiCleanup(fn) {
    if (typeof fn === 'function') uiCleanupFns.push(fn)
  }

  function on(target, type, fn, opts) {
    if (!target || typeof target.addEventListener !== 'function') return
    try { target.addEventListener(type, fn, opts) } catch {}
    addUiCleanup(() => { try { target.removeEventListener(type, fn, opts) } catch {} })
  }

  function runUiCleanup() {
    const fns = uiCleanupFns
    uiCleanupFns = []
    for (let i = fns.length - 1; i >= 0; i--) { try { fns[i]() } catch {} }
    const swallows = clickSwallowCleanups
    clickSwallowCleanups = []
    for (const fn of swallows) { try { fn() } catch {} }
    pasteBound = false
    tipPinned = false
    menuOpen = false
    connPopOpen = false
    try { document.documentElement.classList.remove('sb-ext-dragging') } catch {}
  }

  function swallowNextClick(ms) {
    const life = Math.max(120, Number(ms) || 320)
    let cleaned = false
    const handler = (ev) => {
      try { ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation() } catch {}
      cleanup()
    }
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      try { window.removeEventListener('click', handler, true) } catch {}
      const i = clickSwallowCleanups.indexOf(cleanup)
      if (i >= 0) clickSwallowCleanups.splice(i, 1)
    }
    clickSwallowCleanups.push(cleanup)
    try { window.addEventListener('click', handler, true) } catch {}
    setTimeout(cleanup, life + 60)
  }

  function clampRect(w, h, left, top) {
    const margin = VIEW_MARGIN
    const vw = Math.max(0, Number(window.innerWidth) || 0)
    const vh = Math.max(0, Number(window.innerHeight) || 0)
    const maxL = Math.max(margin, vw - Math.max(0, Number(w) || 0) - margin)
    const maxT = Math.max(margin, vh - Math.max(0, Number(h) || 0) - margin)
    return {
      left: Math.round(Math.min(Math.max(Number(left) || 0, margin), maxL)),
      top: Math.round(Math.min(Math.max(Number(top) || 0, margin), maxT)),
    }
  }

  function elementSize(el, kind) {
    let w = 0
    let h = 0
    try { const r = el.getBoundingClientRect(); w = r.width; h = r.height } catch {}
    if (!w) w = Number(el.offsetWidth) || 0
    if (!h) h = Number(el.offsetHeight) || 0
    if (!w && kind === 'ball') w = 44
    if (!h && kind === 'ball') h = 44
    if (!w && kind === 'panel') w = Math.min(420, Math.max(0, (Number(window.innerWidth) || 0) - 24))
    return { w, h }
  }

  function applyInlinePos(el, left, top) {
    try {
      el.style.left = Math.round(left) + 'px'
      el.style.top = Math.round(top) + 'px'
      el.style.right = 'auto'
      el.style.bottom = 'auto'
    } catch {}
  }

  function clearInlinePos(el) {
    try {
      el.style.left = ''
      el.style.top = ''
      el.style.right = ''
      el.style.bottom = ''
    } catch {}
  }

  function applyPosToEl(el, kind) {
    if (!el) return
    const saved = posState[kind]
    if (!saved) {
      clearInlinePos(el)
      if (kind === 'panel' && !el.hidden) {
        const r = el.getBoundingClientRect()
        if (r.width || r.height) {
          const p = clampRect(r.width, r.height, r.left, r.top)
          if (p.left !== Math.round(r.left) || p.top !== Math.round(r.top)) applyInlinePos(el, p.left, p.top)
        }
      }
      return
    }
    const { w, h } = elementSize(el, kind)
    const p = clampRect(w, h, saved.left, saved.top)
    applyInlinePos(el, p.left, p.top)
  }

  function clampPanelIfNeeded() {
    const panel = document.getElementById('sb-ext-panel')
    if (!panel || panel.hidden) return
    const r = panel.getBoundingClientRect()
    if (!r.width && !r.height) return
    const p = clampRect(r.width, r.height, r.left, r.top)
    if (p.left !== Math.round(r.left) || p.top !== Math.round(r.top)) applyInlinePos(panel, p.left, p.top)
  }

  function applyAllPositions() {
    applyPosToEl(document.getElementById('sb-ext-badge'), 'ball')
    applyPosToEl(document.getElementById('sb-ext-panel'), 'panel')
    applyPosToEl(document.getElementById('sb-ext-sniff'), 'sniff')
    positionSniffChooser()
  }

  // 下载选择框绑定在「视频资源」卡片正下方（卡片被拖动/视口变化时同步跟随；底部放不下时自动翻到卡片上方）
  function positionSniffChooser() {
    try {
      const card = document.getElementById('sb-ext-sniff')
      const chooser = document.getElementById('sb-ext-chooser')
      if (!card || !chooser || card.hidden || chooser.hidden) return
      const cr = card.getBoundingClientRect()
      if (!cr.width && !cr.height) return
      const rect = chooser.getBoundingClientRect()
      const w = rect.width || Math.min(390, Math.max(220, window.innerWidth - 24))
      const h = rect.height || Math.min(window.innerHeight * 0.56, 460)
      const margin = 8
      let left = cr.right - w
      left = Math.max(margin, Math.min(left, Math.max(margin, window.innerWidth - w - margin)))
      let top = cr.bottom + margin
      if (top + h > window.innerHeight - margin && cr.top - margin - h >= margin) top = cr.top - margin - h
      top = Math.max(margin, Math.min(top, Math.max(margin, window.innerHeight - h - margin)))
      chooser.style.left = Math.round(left) + 'px'
      chooser.style.top = Math.round(top) + 'px'
      chooser.style.right = 'auto'
      chooser.style.bottom = 'auto'
    } catch {}
  }

  function scheduleClampAll() {
    if (viewportRaf) return
    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (fn) => setTimeout(fn, 16)
    viewportRaf = raf(() => {
      viewportRaf = 0
      applyAllPositions()
    })
  }

  function loadUiPos() {
    if (posLoaded || posLoading) return
    posLoading = true
    try {
      if (!chrome.storage || !chrome.storage.local) { posLoading = false; posLoaded = true; return }
      chrome.storage.local.get({ [POS_KEY]: null }, (v) => {
        posLoading = false
        posLoaded = true
        try { if (chrome.runtime && chrome.runtime.lastError) { applyAllPositions(); return } } catch {}
        const saved = v && v[POS_KEY]
        if (saved && typeof saved === 'object') {
          const pick = (o) => {
            if (!o || o.left === null || o.left === undefined || o.left === '' || o.top === null || o.top === undefined || o.top === '') return null
            return (Number.isFinite(Number(o.left)) && Number.isFinite(Number(o.top)))
              ? { left: Number(o.left), top: Number(o.top) } : null
          }
          const b = pick(saved.ball)
          const p = pick(saved.panel)
          const s = pick(saved.sniff)
          if (b) posState.ball = b
          if (p) posState.panel = p
          if (s) posState.sniff = s
        }
        applyAllPositions()
      })
    } catch {
      posLoading = false
      posLoaded = true
      applyAllPositions()
    }
  }

  function saveUiPos() {
    try {
      if (!chrome.storage || !chrome.storage.local) return
      const data = {}
      if (posState.ball) data.ball = { left: Math.round(posState.ball.left), top: Math.round(posState.ball.top) }
      if (posState.panel) data.panel = { left: Math.round(posState.panel.left), top: Math.round(posState.panel.top) }
      if (posState.sniff) data.sniff = { left: Math.round(posState.sniff.left), top: Math.round(posState.sniff.top) }
      if (!data.ball && !data.panel && !data.sniff) {
        chrome.storage.local.remove(POS_KEY, () => { try { void chrome.runtime.lastError } catch {} })
      } else {
        chrome.storage.local.set({ [POS_KEY]: data }, () => { try { void chrome.runtime.lastError } catch {} })
      }
    } catch {}
  }

  function resetUiPos(which) {
    const scope = which || 'all'
    if (scope === 'all' || scope === 'ball') posState.ball = null
    if (scope === 'all' || scope === 'panel') posState.panel = null
    if (scope === 'all' || scope === 'sniff') posState.sniff = null
    applyAllPositions()
    saveUiPos()
  }

  function makeDraggable(handle, kind, opts) {
    if (!handle) return
    const o = opts && typeof opts === 'object' ? opts : {}
    const target = o.target || handle
    let active = null
    const threshold = Number(o.threshold) > 0 ? Number(o.threshold) : DRAG_THRESHOLD
    const ignoreSelector = o.ignoreSelector || ''

    const isInteractive = (node) => {
      if (!ignoreSelector || !node || typeof node.closest !== 'function') return false
      try { return Boolean(node.closest(ignoreSelector)) } catch { return false }
    }

    const finish = (e, mode) => {
      if (!active) return
      if (e && e.pointerId !== undefined && e.pointerId !== active.pointerId) return
      const st = active
      active = null
      try { if (handle.hasPointerCapture && handle.hasPointerCapture(st.pointerId)) handle.releasePointerCapture(st.pointerId) } catch {}
      try { handle.classList.remove('is-dragging') } catch {}
      try { target.classList.remove('is-dragging') } catch {}
      try { document.documentElement.classList.remove('sb-ext-dragging') } catch {}
      if (st.dragging) {
        const { w, h } = elementSize(target, kind)
        let r = null
        try { r = target.getBoundingClientRect() } catch {}
        const p = clampRect(w, h, r ? r.left : st.originLeft, r ? r.top : st.originTop)
        applyInlinePos(target, p.left, p.top)
        posState[kind] = { left: p.left, top: p.top }
        saveUiPos()
        if (kind === 'sniff') positionSniffChooser()
        handle.__sbSuppressClickUntil = Date.now() + 420
        swallowNextClick(420)
        return
      }
      if (mode === 'up' && typeof o.onTap === 'function') {
        handle.__sbSuppressClickUntil = Date.now() + 360
        swallowNextClick(320)
        try { o.onTap(e) } catch {}
      }
    }

    on(handle, 'pointerdown', (e) => {
      if (!e) return
      if (target.hidden || handle.hidden) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      if (e.button !== undefined && e.button !== 0 && e.pointerType !== 'touch' && e.pointerType !== 'pen') return
      if (isInteractive(e.target)) return
      if (o.canStart && !o.canStart(e)) return
      const r = target.getBoundingClientRect()
      if (!r.width && !r.height) return
      active = {
        pointerId: e.pointerId,
        startX: Number(e.clientX) || 0,
        startY: Number(e.clientY) || 0,
        originLeft: r.left,
        originTop: r.top,
        dragging: false,
      }
      try { if (handle.setPointerCapture) handle.setPointerCapture(e.pointerId) } catch {}
    })
    on(handle, 'pointermove', (e) => {
      if (!active || !e || e.pointerId !== active.pointerId) return
      const dx = (Number(e.clientX) || 0) - active.startX
      const dy = (Number(e.clientY) || 0) - active.startY
      if (!active.dragging) {
        if (Math.sqrt(dx * dx + dy * dy) < threshold) return
        active.dragging = true
        try { handle.classList.add('is-dragging') } catch {}
        if (target !== handle) { try { target.classList.add('is-dragging') } catch {} }
        try { document.documentElement.classList.add('sb-ext-dragging') } catch {}
      }
      if (e.cancelable) { try { e.preventDefault() } catch {} }
      const { w, h } = elementSize(target, kind)
      const p = clampRect(w, h, active.originLeft + dx, active.originTop + dy)
      applyInlinePos(target, p.left, p.top)
      if (kind === 'sniff') positionSniffChooser()
    })
    on(handle, 'pointerup', (e) => finish(e, 'up'))
    on(handle, 'pointercancel', (e) => finish(e, 'cancel'))
    on(handle, 'lostpointercapture', (e) => finish(e, 'cancel'))
    on(handle, 'dragstart', (e) => { try { e.preventDefault() } catch {} })
    if (target !== handle) on(target, 'dragstart', (e) => { try { e.preventDefault() } catch {} })
  }

  function placeFixedPopover(el, anchor, alignRight) {
    if (!el || !anchor) return
    const r = anchor.getBoundingClientRect()
    el.hidden = false
    const w = el.offsetWidth || 200
    const h = el.offsetHeight || 0
    const vw = Number(window.innerWidth) || 0
    const vh = Number(window.innerHeight) || 0
    let left = alignRight ? r.right - w : r.left
    left = Math.max(8, Math.min(left, Math.max(8, vw - w - 8)))
    let top = r.bottom + 6
    if (h && top + h > vh - 8) top = Math.max(8, r.top - h - 6)
    el.style.left = Math.round(left) + 'px'
    el.style.top = Math.round(top) + 'px'
  }

  function closeMenu() {
    const menu = document.getElementById('sb-ext-menu')
    if (menu) menu.hidden = true
    menuOpen = false
    const more = document.getElementById('sb-ext-more')
    if (more) more.setAttribute('aria-expanded', 'false')
  }

  function openMenu() {
    const menu = document.getElementById('sb-ext-menu')
    const more = document.getElementById('sb-ext-more')
    if (!menu || !more) return
    syncToolButtons()
    placeFixedPopover(menu, more, true)
    menuOpen = true
    more.setAttribute('aria-expanded', 'true')
  }

  function toggleMenu() {
    if (menuOpen) closeMenu()
    else openMenu()
  }

  function closeConnPop() {
    const pop = document.getElementById('sb-ext-conn-pop')
    if (pop) pop.hidden = true
    connPopOpen = false
  }

  function openConnPop() {
    const pop = document.getElementById('sb-ext-conn-pop')
    const btn = document.getElementById('sb-ext-conn')
    if (!pop || !btn) return
    placeFixedPopover(pop, btn, true)
    connPopOpen = true
  }

  function toggleConnPop() {
    if (connPopOpen) closeConnPop()
    else openConnPop()
  }

  function closeTip() {
    const tip = document.getElementById('sb-ext-tip')
    if (tip) tip.hidden = true
    tipPinned = false
  }

  function openTip() {
    const tip = document.getElementById('sb-ext-tip')
    const anchor = document.getElementById('sb-ext-more') || document.getElementById('sb-ext-head')
    if (!tip || !anchor) return
    placeFixedPopover(tip, anchor, true)
    tipPinned = true
  }

  function toggleTip() {
    if (tipPinned) closeTip()
    else openTip()
  }

  function closePreview() {
    if (!previewEl) return
    try { previewEl.remove() } catch {}
    previewEl = null
  }

  function openPreview(src) {
    closePreview()
    if (!src) return
    const host = document.documentElement || document.body
    if (!host) return
    const box = mk('div')
    box.id = 'sb-ext-preview'
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-label', '长图预览')
    const img = document.createElement('img')
    img.src = src
    img.alt = '整页长图预览'
    box.appendChild(img)
    box.addEventListener('pointerdown', (ev) => { try { ev.stopPropagation() } catch {} })
    box.addEventListener('click', (ev) => { try { ev.preventDefault(); ev.stopPropagation() } catch {}; closePreview() })
    host.appendChild(box)
    previewEl = box
  }

  function bindGlobalUiListeners() {
    on(document, 'pointerdown', (e) => {
      const t = e && e.target
      if (menuOpen) {
        const menu = document.getElementById('sb-ext-menu')
        const more = document.getElementById('sb-ext-more')
        if (menu && !menu.contains(t) && !(more && more.contains(t))) closeMenu()
      }
      if (connPopOpen) {
        const pop = document.getElementById('sb-ext-conn-pop')
        const btn = document.getElementById('sb-ext-conn')
        if (pop && !pop.contains(t) && !(btn && btn.contains(t))) closeConnPop()
      }
      if (tipPinned) {
        const tip = document.getElementById('sb-ext-tip')
        const more = document.getElementById('sb-ext-more')
        if (tip && !tip.contains(t) && !(more && more.contains(t))) closeTip()
      }
    }, true)
    on(document, 'keydown', (e) => {
      if (!e || e.key !== 'Escape') return
      if (previewEl) { try { e.preventDefault(); e.stopPropagation() } catch {}; closePreview(); return }
      if (menuOpen) { try { e.preventDefault(); e.stopPropagation() } catch {}; closeMenu(); return }
      if (connPopOpen) { try { e.preventDefault(); e.stopPropagation() } catch {}; closeConnPop(); return }
      if (tipPinned) { try { e.preventDefault(); e.stopPropagation() } catch {}; closeTip(); return }
    }, true)
    on(window, 'resize', scheduleClampAll)
    on(window, 'orientationchange', scheduleClampAll)
    try {
      if (window.visualViewport) {
        on(window.visualViewport, 'resize', scheduleClampAll)
        on(window.visualViewport, 'scroll', scheduleClampAll)
      }
    } catch {}
    on(window, 'scroll', () => {
      if (menuOpen) closeMenu()
      if (connPopOpen) closeConnPop()
      if (tipPinned) closeTip()
    }, { passive: true })
  }

  function cleanupUiNodes() {
    try { runUiCleanup() } catch {}
    try { stopConnPoll() } catch {}
    try { closePreview() } catch {}
    try { if (toastTimer) { clearTimeout(toastTimer); toastTimer = null } } catch {}
    try { if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null } } catch {}
    try { if (prescanTimer) { clearTimeout(prescanTimer); prescanTimer = null } } catch {}
    try { document.documentElement.classList.remove('sb-ext-dragging') } catch {}
    try {
      const nodes = document.querySelectorAll('[data-sb-webask]')
      for (const el of nodes) { try { el.remove() } catch {} }
    } catch {}
    try {
      const nodes = document.querySelectorAll('[id^="sb-ext-"]')
      for (const el of nodes) {
        if (!el || el.id === 'sb-ext-style') continue
        try { el.remove() } catch {}
      }
      const styles = document.querySelectorAll('#sb-ext-style')
      for (let i = 1; i < styles.length; i++) { try { styles[i].remove() } catch {} }
    } catch {}
  }

  /* ---------- 消息渲染与滚动跟随 ---------- */

  function getMsgsBox() { return document.getElementById('sb-ext-msgs') }

  function isNearBottom() {
    const box = getMsgsBox()
    if (!box) return true
    return (box.scrollHeight - box.scrollTop - box.clientHeight) <= SCROLL_FOLLOW_PX
  }

  function updateJumpBtn() {
    const box = getMsgsBox()
    const btn = document.getElementById('sb-ext-jump')
    if (!box || !btn) return
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight
    btn.style.display = gap >= SCROLL_JUMP_PX ? 'flex' : 'none'
  }

  function scrollIfFollow() {
    const box = getMsgsBox()
    if (!box) return
    if (UI.followBottom && isNearBottom()) box.scrollTop = box.scrollHeight
    updateJumpBtn()
  }

  function runCardAction(action) {
    if (!action) return
    if (action.type === 'reload') { try { location.reload() } catch {}; return }
    if (action.type === 'retry-long') { onLongShot(); return }
    if (action.type === 'retry-shot') { onShotAsk(); return }
    if (action.type === 'retry-conn') { retryFromBanner(); return }
  }

  function renderErrorCardNode(m) {
    const card = mk('div', 'sb-ext-card sb-ext-card-err' + (m.fatal ? ' is-fatal' : ''))
    const ic = mk('span', 'sb-ext-card-ic')
    ic.innerHTML = ICONS.alert
    card.appendChild(ic)
    card.appendChild(mk('div', 'sb-ext-card-text', m.text || '操作失败'))
    let action = m.action || null
    if (!action && m.fatal) action = { label: '刷新页面', type: 'reload' }
    if (action && action.label) {
      const btn = mk('button', 'sb-ext-card-btn', action.label)
      btn.type = 'button'
      btn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); runCardAction(action) })
      card.appendChild(btn)
    }
    return card
  }

  function renderLongshotCard(m) {
    const card = mk('div', 'sb-ext-card sb-ext-card-longshot')
    const top = mk('div', 'sb-ext-longshot-top')
    const thumb = mk('button', 'sb-ext-longshot-thumb')
    thumb.type = 'button'
    thumb.title = '点击预览整页长图'
    thumb.setAttribute('aria-label', '预览整页长图')
    const img = document.createElement('img')
    img.src = m.dataUrl
    img.alt = '整页长图缩略图'
    thumb.appendChild(img)
    thumb.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); openPreview(m.dataUrl) })
    top.appendChild(thumb)
    const info = mk('div', 'sb-ext-longshot-info')
    info.appendChild(mk('div', 'sb-ext-longshot-meta', `整页长图 · ${m.width || '?'}×${m.height || '?'} · PNG`))
    const dl = document.createElement('a')
    dl.className = 'sb-ext-longshot-dl'
    dl.href = m.dataUrl
    dl.download = m.name || ('longshot-' + Date.now() + '.png')
    dl.textContent = '下载 PNG'
    dl.addEventListener('click', (ev) => { ev.stopPropagation() })
    info.appendChild(dl)
    top.appendChild(info)
    card.appendChild(top)
    if (m.warning) card.appendChild(mk('div', 'sb-ext-card-note', String(m.warning)))
    return card
  }

  function renderMessages() {
    const box = getMsgsBox()
    if (!box) return
    const prevTop = box.scrollTop
    const follow = UI.followBottom
    box.textContent = ''
    for (const m of UI.messages) {
      if (!m) continue
      if (m.card === 'longshot' && m.dataUrl) {
        box.appendChild(renderLongshotCard(m))
        continue
      }
      if (m.error || m.fatal) {
        box.appendChild(renderErrorCardNode(m))
        continue
      }
      const cls = 'sb-ext-msg ' + (m.role === 'user' ? 'user' : 'assistant') + (m.typing ? ' typing' : '')
      const node = mk('div', cls)
      if (m.image) {
        const img = document.createElement('img')
        img.src = m.image
        img.alt = '图片'
        node.appendChild(img)
      }
      if (m.text) {
        if (m.role !== 'user' && !m.typing) {
          const host = mk('div', 'sb-ext-msg-text')
          renderRich(host, m.text)
          node.appendChild(host)
          makeCopyBtn(host, node)
        } else {
          node.appendChild(mk('span', 'sb-ext-msg-text', m.text))
        }
      }
      if (Array.isArray(m.links)) {
        for (const l of m.links) {
          if (!l || !l.href) continue
          const a = document.createElement('a')
          a.className = 'sb-ext-link'
          a.href = l.href
          a.textContent = l.label || '下载'
          if (l.download) a.download = l.download
          a.target = '_blank'
          a.rel = 'noopener'
          node.appendChild(a)
        }
      }
      box.appendChild(node)
    }
    if (follow) box.scrollTop = box.scrollHeight
    else box.scrollTop = Math.min(prevTop, Math.max(0, box.scrollHeight))
    updateJumpBtn()
    clampPanelIfNeeded()
  }

  function renderBanner() {
    const el = document.getElementById('sb-ext-banner')
    if (!el) return
    const b = UI.banner
    if (!b || !b.text) {
      el.hidden = true
      el.textContent = ''
      el.className = ''
      clampPanelIfNeeded()
      return
    }
    el.hidden = false
    el.className = 'sb-ext-banner' + (b.kind === 'fatal' ? ' is-fatal' : (b.kind === 'info' ? ' is-info' : ''))
    el.textContent = ''
    const ic = mk('span', 'sb-ext-banner-ic')
    ic.innerHTML = b.kind === 'info' ? ICONS.check : ICONS.alert
    el.appendChild(ic)
    el.appendChild(mk('div', 'sb-ext-banner-text', b.text))
    const actions = mk('div', 'sb-ext-banner-actions')
    if (b.kind === 'fatal' || b.action === 'reload') {
      const rb = mk('button', 'sb-ext-banner-btn primary', '刷新页面')
      rb.type = 'button'
      rb.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); try { location.reload() } catch {} })
      actions.appendChild(rb)
    } else if (b.retry) {
      const retry = mk('button', 'sb-ext-banner-btn primary', b.busy ? '重试中…' : '重试')
      retry.type = 'button'
      // 不再因可能残留的 UI.sending 把重试按钮永久禁用；点击后内部会复位过期忙态
      retry.disabled = Boolean(b.busy)
      retry.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); retryFromBanner() })
      actions.appendChild(retry)
      const x = mk('button', 'sb-ext-banner-btn', '×')
      x.type = 'button'
      x.title = '关闭提示'
      x.setAttribute('aria-label', '关闭提示')
      x.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); UI.banner = null; renderBanner() })
      actions.appendChild(x)
    }
    if (actions.childNodes.length) el.appendChild(actions)
    clampPanelIfNeeded()
  }

  function pushErrorCard(text, action) {
    const t = String(text || '').trim() || '操作失败'
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.error && !last.typing && String(last.text || '').trim() === t) return false
    UI.messages.push({ role: 'assistant', text: t, error: true, action: action || null })
    return true
  }

  function markContextLost() {
    const wasLost = UI.contextLost
    UI.contextLost = true
    UI.dead = true
    UI.sending = false
    UI.busyAt = 0
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.typing) UI.messages.pop()
    UI.banner = { kind: 'fatal', text: CTX_DEAD_TEXT, action: 'reload' }
    setConnState('offline')
    stopConnPoll()
    syncToolButtons()
    renderMessages()
    renderBanner()
    if (!wasLost) {
      try { console.debug('[学伴答疑] 扩展上下文已失效，已提示刷新页面') } catch {}
    }
  }

  function updateSendButton() {
    const btn = document.getElementById('sb-ext-send')
    if (!btn) return
    const dead = Boolean(UI.contextLost)
    const sending = Boolean(UI.sending)
    btn.disabled = dead || sending
    btn.classList.toggle('is-sending', sending)
    btn.innerHTML = sending ? ICONS.stop : ICONS.send
    const label = dead ? '扩展已失效，请刷新页面' : (sending ? '发送中…' : '发送（Enter）')
    btn.title = label
    btn.setAttribute('aria-label', sending ? '发送中' : '发送')
    btn.setAttribute('aria-busy', sending ? 'true' : 'false')
  }

  function syncToolButtons() {
    const dead = Boolean(UI.contextLost)
    const busy = Boolean(UI.sending)
    const set = (id, disabled) => { const el = document.getElementById(id); if (el) el.disabled = Boolean(disabled) }
    set('sb-ext-shot-btn', dead || busy)
    set('sb-ext-shot-quick', dead || busy)
    set('sb-ext-long-btn', dead)
    set('sb-ext-recheck-btn', dead)
    set('sb-ext-autorecog', dead)
    updateSendButton()
  }

  function renderAttachment() {
    const box = document.getElementById('sb-ext-attach')
    const img = document.getElementById('sb-ext-attach-img')
    if (!box || !img) return
    if (UI.pendingImage) {
      img.src = UI.pendingImage
      box.hidden = false
    } else {
      img.removeAttribute('src')
      box.hidden = true
    }
    clampPanelIfNeeded()
  }

  function autoResizeInput(ta) {
    if (!ta) return
    try {
      ta.style.height = 'auto'
      const contentH = (Number(ta.scrollHeight) || 0) + 2
      const h = Math.max(38, Math.min(110, contentH))
      ta.style.height = h + 'px'
      const needScroll = contentH > 110
      ta.classList.toggle('sb-ext-input-scroll', needScroll)
    } catch {}
  }

  /* ---------- 自动识别 / 静默预检 ---------- */

  function renderAutoState() {
    const btn = document.getElementById('sb-ext-autorecog')
    if (!btn) return
    const on = Boolean(UI.autoRecog)
    btn.classList.toggle('is-on', on)
    btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    btn.title = on
      ? '自动识别已开启：面板打开时静默预检当前网页（不滚动页面）'
      : '自动识别已关闭：不进行任何自动截图'
    btn.setAttribute('aria-label', '自动识别：' + (on ? '已开启' : '已关闭'))
    const st = btn.querySelector('.sb-ext-auto-state')
    if (st) st.textContent = on ? '开' : '关'
  }

  function notifyAutoState() {
    try {
      sendBg({ type: 'sb-auto-state', autoRecog: Boolean(UI.autoRecog), open: Boolean(UI.open) }, 8000).then((r) => {
        if (isFatalResp(r)) markContextLost()
      }).catch(() => {})
    } catch {}
  }

  function loadAutoState() {
    try {
      if (!chrome.storage || !chrome.storage.local) { renderAutoState(); return }
      chrome.storage.local.get({ [AUTO_KEY]: false }, (v) => {
        UI.autoRecog = Boolean(v && v[AUTO_KEY])
        renderAutoState()
        notifyAutoState()
        kickPrescanIfAllowed()
        if (UI.autoRecog && UI.open) kickAutoRecognize()
      })
    } catch { renderAutoState() }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || !changes[AUTO_KEY]) return
      UI.autoRecog = Boolean(changes[AUTO_KEY].newValue)
      renderAutoState()
      notifyAutoState()
      kickPrescanIfAllowed()
      if (UI.autoRecog && UI.open) kickAutoRecognize()
    })
  } catch {}

  function setAutoRecog(next) {
    if (UI.contextLost) { markContextLost(); return }
    UI.autoRecog = Boolean(next)
    renderAutoState()
    try {
      if (chrome.storage && chrome.storage.local) chrome.storage.local.set({ [AUTO_KEY]: UI.autoRecog })
    } catch {}
    notifyAutoState()
    kickPrescanIfAllowed()
    if (UI.autoRecog && UI.open) kickAutoRecognize()
  }

  function prescanUrl() {
    try { return String(location.href || '') } catch { return '' }
  }

  const PRESCAN = { ran: false, url: '', ok: false, mode: '', warning: '', reason: '', at: 0 }
  let prescanBusy = false
  let prescanTimer = null

  async function capturePage(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const firstTimeout = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 45000
    let first = null
    let lastErr = ''
    if (!o.visibleOnly) {
      first = await sendBg({ type: 'sb-capture-fullpage', noScroll: true }, firstTimeout)
      if (isFatalResp(first)) return { fatal: true, error: first.error }
      if (first && first.ok && first.dataUrl) {
        const mode = String(first.mode || '')
        if (!o.preferScrollWhenNotCanvas || mode === 'html2canvas') {
          return {
            dataUrl: first.dataUrl,
            mode,
            warning: first.warning || '',
            pages: first.pages,
            width: first.width,
            height: first.height,
            segments: first.segments,
            scrollHeight: first.scrollHeight,
            fallbackTried: false,
          }
        }
        lastErr = String(first.warning || '')
      } else {
        lastErr = (first && first.error) || 'capture-failed'
      }
      const wantScroll = o.allowScroll === true || (o.preferScrollWhenNotCanvas && !(first && first.ok && first.mode === 'html2canvas'))
      if (wantScroll) {
        const second = await sendBg({ type: 'sb-capture-fullpage', allowScroll: true }, Math.max(firstTimeout, 90000))
        if (isFatalResp(second)) return { fatal: true, error: second.error }
        if (second && second.ok && second.dataUrl) {
          return {
            dataUrl: second.dataUrl,
            mode: String(second.mode || 'stitched'),
            warning: second.warning || '',
            pages: second.pages,
            width: second.width,
            height: second.height,
            segments: second.segments,
            scrollHeight: second.scrollHeight,
            fallbackTried: true,
          }
        }
        if (!(first && first.ok && first.dataUrl)) lastErr = (second && second.error) || lastErr
      }
      if (first && first.ok && first.dataUrl) {
        return {
          dataUrl: first.dataUrl,
          mode: String(first.mode || ''),
          warning: first.warning || '',
          pages: first.pages,
          width: first.width,
          height: first.height,
          segments: first.segments,
          scrollHeight: first.scrollHeight,
          fallbackTried: true,
        }
      }
    }
    const vis = await sendBg({ type: 'sb-capture-visible' }, 30000)
    if (isFatalResp(vis)) return { fatal: true, error: vis.error }
    if (vis && vis.ok && vis.dataUrl) {
      return {
        dataUrl: vis.dataUrl,
        mode: 'viewport',
        warning: lastErr ? ('整页截图失败，已用可见区：' + lastErr) : '',
        fallbackTried: true,
      }
    }
    lastErr = (vis && vis.error) || lastErr || '截图通道未返回图片'
    return { error: lastErr }
  }

  async function runPrescan() {
    if (!UI.autoRecog || !UI.open) return PRESCAN
    const url = prescanUrl()
    if (PRESCAN.ran && PRESCAN.url === url) return PRESCAN
    if (prescanBusy) return PRESCAN
    if (PRESCAN.url !== url) {
      PRESCAN.ran = false
      PRESCAN.ok = false
      PRESCAN.reason = ''
      PRESCAN.mode = ''
      PRESCAN.warning = ''
    }
    PRESCAN.ran = true
    PRESCAN.url = url
    PRESCAN.ok = false
    PRESCAN.mode = ''
    PRESCAN.warning = ''
    PRESCAN.reason = ''
    prescanBusy = true
    try {
      /* 静默预检只走 html2canvas / 可见区无感路径，绝不滚动页面 */
      const shot = await capturePage({ noScroll: true, timeoutMs: 45000 })
      if (shot && shot.fatal) { markContextLost(); return PRESCAN }
      if (shot && shot.dataUrl) {
        PRESCAN.ok = true
        PRESCAN.mode = String(shot.mode || '')
        PRESCAN.warning = String(shot.warning || '')
        PRESCAN.reason = ''
      } else {
        PRESCAN.ok = false
        PRESCAN.mode = ''
        PRESCAN.reason = String((shot && shot.error) || 'capture-failed')
      }
      PRESCAN.at = Date.now()
      try { console.debug('[学伴答疑·预检] 静默长截图 ' + (PRESCAN.ok ? '可用 mode=' + PRESCAN.mode : '失败：' + PRESCAN.reason)) } catch {}
      try {
        const info = getPageInfo()
        const sniff = sniffLocal()
        const r = await sendBg({
          type: 'sb-precheck',
          page: info.page,
          sniffCount: sniff.items.length,
          noCapture: true,
          prescan: { ok: PRESCAN.ok, mode: PRESCAN.mode, warning: PRESCAN.warning, reason: PRESCAN.reason },
        }, 20000)
        if (isFatalResp(r)) markContextLost()
      } catch {}
    } catch (err) {
      PRESCAN.ok = false
      PRESCAN.reason = String(err && err.message ? err.message : err)
      PRESCAN.at = Date.now()
    } finally {
      prescanBusy = false
    }
    return PRESCAN
  }

  function kickPrescanIfAllowed() {
    try {
      if (!UI.autoRecog) return
      if (!UI.open) return
      if (UI.contextLost) return
      const url = prescanUrl()
      if (PRESCAN.ran && PRESCAN.url === url) return
      const kick = () => { runPrescan().catch(() => {}) }
      if (typeof requestIdleCallback === 'function') requestIdleCallback(kick, { timeout: 8000 })
      else prescanTimer = setTimeout(kick, 3000)
    } catch {}
  }

  /* 自动识别开启时：静默跑一次 html2canvas 长截图 → 交后台 AI 识别（同 URL 只跑一次） */
  const _autoDone = { url: '', at: 0 }
  let _autoBusy = false
  async function kickAutoRecognize(force) {
    if (_autoBusy || !UI.autoRecog || !UI.open || UI.contextLost) return
    const u = prescanUrl()
    if (!force && _autoDone.url === u && u) return
    _autoBusy = true
    _autoDone.url = u
    _autoDone.at = Date.now()
    try {
      const shot = await capturePage({ noScroll: true, timeoutMs: 45000 })
      if (shot && shot.fatal) { markContextLost(); return }
      if (!shot || !shot.dataUrl) {
        try { console.debug('[学伴·自动识别] 截图不可用：' + String((shot && shot.error) || '')) } catch {}
        return
      }
      const r = await sendBg({
        type: 'sb-web-ask',
        question: '请静默识别当前网页截图的内容，只输出你看到的文字要点，不要回答任何问题。',
        pageText: '',
        pageBlocked: true,
        blockReason: 'silent-auto-recognize',
        pageTitle: String(document.title || ''),
        pageUrl: String(location.href || ''),
        host: String(location.host || ''),
        image: shot.dataUrl,
        autoCaptured: true,
        captureAttempted: true,
        silent: true,
        instanceId: (() => { try { return String(window.__sbInstanceId || '') } catch { return '' } })(),
      }, ASK_TIMEOUT_MS + 15000)
      if (isFatalResp(r)) { markContextLost(); return }
      try { console.debug('[学伴·自动识别] 已提交静默识别，返回 ' + String((r && (r.reply || '')).length) + ' 字') } catch {}
    } catch (e) {
      try { console.debug('[学伴·自动识别] 失败：' + String((e && e.message) || e)) } catch {}
    } finally {
      _autoBusy = false
    }
  }

  function setConnState(state) {
    UI.conn = state || 'checking'
    const btn = document.getElementById('sb-ext-conn')
    if (!btn) return
    btn.classList.toggle('is-ok', UI.conn === 'connected')
    btn.classList.toggle('is-off', UI.conn === 'offline')
    const txt = document.getElementById('sb-ext-conn-text')
    if (txt) txt.textContent = UI.conn === 'offline' ? '未连接' : ''
    const title = UI.conn === 'connected'
      ? '已连接「学伴答疑」应用'
      : (UI.conn === 'offline' ? '未连接「学伴答疑」应用（点击查看说明）' : '正在检查连接…')
    btn.title = title
    btn.setAttribute('aria-label', title)
  }

  async function refreshConnStatus(force, opts) {
    if (UI.contextLost) return false
    const manual = Boolean(opts && opts.manual)
    // 手动重试进行中：周期轮询不得覆盖重试流程的 conn/banner
    if (UI.retrying && !manual) return UI.conn === 'connected'
    let r = null
    try { r = await sendBg(force ? { type: 'sb-refresh', resetLock: true } : { type: 'sb-get-state' }, 15000) } catch { r = null }
    if (isFatalResp(r)) { markContextLost(); return false }
    const connected = Boolean(r && r.ok && r.state && r.state.connected)
    if (!manual || !UI.retrying) setConnState(connected ? 'connected' : 'offline')
    if (manual) return connected
    if (connected) {
      if (UI.banner && (UI.banner.kind === 'offline' || UI.banner.kind === 'timeout')) {
        UI.banner = UI.lastFailedAsk
          ? { kind: 'info', text: '已重新连接，可重试上次提问', retry: true }
          : null
        renderBanner()
      }
    } else if (UI.banner && UI.banner.kind === 'info') {
      UI.banner = null
      renderBanner()
    }
    return connected
  }

  function startConnPoll() {
    stopConnPoll()
    connTimer = setInterval(() => {
      if (!UI.open || UI.contextLost) return
      refreshConnStatus(false).catch(() => {})
    }, 15000)
  }

  function stopConnPoll() {
    if (connTimer) { try { clearInterval(connTimer) } catch {}; connTimer = null }
  }

  function setPanelOpen(open) {
    UI.open = Boolean(open)
    const panel = document.getElementById('sb-ext-panel')
    const ball = document.getElementById('sb-ext-badge')
    if (panel) panel.hidden = !UI.open
    if (ball) ball.style.display = UI.open ? 'none' : 'flex'
    notifyAutoState()
    if (UI.open) {
      if (panel) applyPosToEl(panel, 'panel')
      if (UI.contextLost) {
        if (!UI.banner || UI.banner.kind !== 'fatal') UI.banner = { kind: 'fatal', text: CTX_DEAD_TEXT, action: 'reload' }
        setConnState('offline')
      } else {
        setConnState('checking')
        refreshConnStatus(false).catch(() => {})
        startConnPoll()
      }
      renderMessages()
      renderBanner()
      setTimeout(() => {
        try {
          const ta = document.getElementById('sb-ext-input')
          if (ta && !UI.sending && !UI.contextLost) ta.focus()
        } catch {}
      }, 30)
      refreshSniff(false)
      refreshFontBadge()
      kickPrescanIfAllowed()
      if (UI.autoRecog) kickAutoRecognize()
    } else {
      /* 收起面板：清理会话状态，旧请求迟到不得覆盖新会话；busy/按钮复位避免永久锁死 */
      stopConnPoll()
      closeMenu()
      closeConnPop()
      closeTip()
      closePreview()
      UI.sessionId++
      UI.activeReqId++
      UI.sending = false
      UI.busyAt = 0
      UI.pendingImage = null
      UI.hasPriorTurn = false
      UI.followBottom = true
      UI.messages = [{ role: 'assistant', text: WELCOME_TEXT }]
      if (!UI.contextLost) { UI.banner = null; UI.lastFailedAsk = null }
      if (ball) applyPosToEl(ball, 'ball')
      renderAttachment()
      renderMessages()
      renderBanner()
      syncToolButtons()
    }
  }

  function refreshFontBadge() {
    const fontNote = document.getElementById('sb-ext-font-note')
    if (!fontNote) return
    sendBg({ type: 'sb-font-status' }, 12000).then((r) => {
      if (isFatalResp(r)) { markContextLost(); return }
      const f = r && r.ok ? r.font : null
      if (f && f.detected) {
        const hit = Number(f.hit) || 0
        const total = Number(f.total) || 0
        const fromFrame = Boolean((f.frameId !== undefined && f.frameId !== null && f.frameId !== 0) || (f.frameUrl && r.pageUrl && f.frameUrl !== r.pageUrl))
        fontNote.hidden = false
        fontNote.textContent = (hit > 0 ? `字体解密 ${hit}/${total}` : `字体加密 0/${total || f.charsetSize || 0}`) + (fromFrame ? ' · 子帧' : '')
        fontNote.title = `学习通加密字体状态：${f.source || 'font-map'}，命中 ${hit}/${total}，覆盖码位 ${f.charsetSize || 0}` + (fromFrame ? `，来源：${f.frameTitle || f.frameUrl || '子帧'}` : '')
      } else {
        fontNote.hidden = true
      }
    }).catch(() => {})
  }

  /* ---------- 发送流程（对照原版：硬超时 / 看门狗 / sessionId 隔离 / 分级错误） ---------- */

  function updateTypingText(text) {
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.typing) {
      last.text = String(text || '')
      renderMessages()
    }
  }

  function setTypingResult(text, isError) {
    if (isError) { setTypingError(text, null); return }
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.typing) {
      last.text = String(text || '')
      last.typing = false
      last.error = false
    } else {
      UI.messages.push({ role: 'assistant', text: String(text || '') })
    }
    renderMessages()
  }

  function setTypingError(text, action) {
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.typing) UI.messages.pop()
    pushErrorCard(text, action)
    renderMessages()
  }

  function handleAskConnError(cls, failed, q, image) {
    const last = UI.messages[UI.messages.length - 1]
    if (last && last.role === 'assistant' && last.typing) UI.messages.pop()
    // 问题32：原始输入文本 / 实际发送问题 / 图片分开保存，重试清理时用同一字段比对
    UI.lastFailedAsk = {
      question: failed.question,
      effectiveQuestion: failed.question,
      image: failed.image || null,
      rawInputText: failed.text !== undefined ? String(failed.text) : '',
      text: failed.text,
      at: Date.now(),
    }
    if (cls.offline) {
      UI.banner = { kind: 'offline', text: OFFLINE_BANNER, retry: true }
      setConnState('offline')
    } else {
      UI.banner = { kind: 'timeout', text: TIMEOUT_BANNER, retry: true }
    }
    const ta = document.getElementById('sb-ext-input')
    if (ta && !ta.value.trim() && q) { ta.value = q; autoResizeInput(ta) }
    if (image && !UI.pendingImage) { UI.pendingImage = image; renderAttachment() }
    renderBanner()
    renderMessages()
  }

  async function retryFromBanner() {
    const b = UI.banner
    if (!b || b.busy) return
    if (b.kind === 'fatal') { try { location.reload() } catch {}; return }
    // 上次重试若因异常残留 retrying（超过 20s）自动复位，避免重试按钮永久失灵
    if (UI.retrying) {
      if (Date.now() - (Number(UI.retryingAt) || 0) < 20000) return
      UI.retrying = false
      UI.retryingAt = 0
    }
    if (UI.sending) {
      try {
        if (typeof _forceUnbusy === 'function') _forceUnbusy('手动重试')
        else UI.sending = false
      } catch {}
    }
    UI.retrying = true
    UI.retryingAt = Date.now()
    UI.banner = { ...b, busy: true }
    renderBanner()
    try {
      showToast('正在重新连接应用…')
      let ok = false
      if (b.kind === 'info' && UI.conn === 'connected') ok = true
      else ok = await refreshConnStatus(true, { manual: true })
      if (UI.contextLost) return
      if (!ok) {
        setConnState('offline')
        UI.banner = { kind: 'offline', text: OFFLINE_BANNER, retry: true }
        renderBanner()
        showToast('仍未连上应用，请确认应用已启动')
        return
      }
      setConnState('connected')
      const failed = UI.lastFailedAsk
      UI.banner = null
      renderBanner()
      if (failed) {
        // 只清理与上次失败完全对应的输入/图片，各清理一次，不重复发送
        const ta = document.getElementById('sb-ext-input')
        const raw = failed.rawInputText !== undefined && failed.rawInputText !== null ? String(failed.rawInputText) : String(failed.text || '')
        if (ta && raw && raw !== '[图片]' && ta.value.trim() === raw.trim()) { ta.value = ''; autoResizeInput(ta) }
        if (UI.pendingImage && failed.image && UI.pendingImage === failed.image) { UI.pendingImage = null; renderAttachment() }
        await send({ retry: true, question: failed.effectiveQuestion || failed.question, rawText: raw, image: failed.image })
      }
    } finally {
      UI.retrying = false
      UI.retryingAt = 0
      if (UI.banner && UI.banner.busy) {
        UI.banner = { ...UI.banner, busy: false }
        renderBanner()
      }
    }
  }

  function clearConversation() {
    if (UI.contextLost) { markContextLost(); return }
    UI.sessionId++
    UI.activeReqId++
    UI.sending = false
    UI.busyAt = 0
    UI.pendingImage = null
    UI.hasPriorTurn = false
    UI.followBottom = true
    UI.lastFailedAsk = null
    UI.banner = null
    UI.messages = [{ role: 'assistant', text: WELCOME_TEXT }]
    renderAttachment()
    renderMessages()
    renderBanner()
    syncToolButtons()
    showToast('对话已清除')
  }

  async function recheckCurrentPage() {
    if (UI.contextLost) { markContextLost(); return }
    showToast('正在重新识别当前页…')
    PRESCAN.ran = false
    PRESCAN.url = ''
    try {
      const info = getPageInfo()
      const sniff = sniffLocal()
      if (sniff.items.length) UI.sniff = sniff.items
      const r = await sendBg({ type: 'sb-precheck', page: info.page, sniffCount: sniff.items.length, noCapture: true }, 20000)
      if (isFatalResp(r)) { markContextLost(); return }
      refreshFontBadge()
      if (UI.autoRecog) await kickAutoRecognize(true)
      showToast('已重新识别当前页')
    } catch (err) {
      showToast('重新识别失败：' + String(err && err.message ? err.message : err).slice(0, 40))
    }
  }

  function _forceUnbusy(why) {
    try {
      UI.sending = false
      UI.busyAt = 0
      UI.activeReqId++
      const last = UI.messages[UI.messages.length - 1]
      if (last && last.role === 'assistant' && last.typing) {
        last.text = TIMEOUT_HINT
        last.typing = false
        last.error = true
        renderMessages()
      }
      syncToolButtons()
      try { console.debug('[学伴答疑] busy 强制复位：' + why) } catch {}
    } catch {}
  }

  async function send(opts) {
    const retryOpts = opts && opts.retry ? opts : null
    if (UI.contextLost) { markContextLost(); return }
    if (UI.sending) {
      if (UI.busyAt && Date.now() - UI.busyAt > MAX_BUSY_MS) {
        _forceUnbusy('超过 ' + Math.round(MAX_BUSY_MS / 1000) + ' 秒')
      } else {
        UI.messages.push({ role: 'assistant', text: '上一条还在处理中，请等它出结果后再发（或稍等片刻重发）。' })
        renderMessages()
        return
      }
    }
    const ta = document.getElementById('sb-ext-input')
    const q = retryOpts ? String(retryOpts.question || '').trim() : String((ta && ta.value) || '').trim()
    const rawInput = retryOpts && retryOpts.rawText !== undefined ? String(retryOpts.rawText || '').trim() : q
    const pending = retryOpts ? (retryOpts.image || null) : UI.pendingImage

    if (!q && pending && !UI.hasPriorTurn) {
      UI.messages.push({ role: 'user', text: '[图片]', image: pending })
      UI.messages.push({
        role: 'assistant',
        text: '你发了一张截图，但没说要我做什么。\n'
          + '你是想让我：① 在当前网页里找到图上的内容？\n'
          + '② 解释图里的信息？\n'
          + '③ 根据图提问？\n'
          + '告诉我一句就行（可以直接接着说，图还在）。',
      })
      if (ta) { ta.value = ''; autoResizeInput(ta) }
      renderMessages()
      return
    }
    if (!q && !pending) return

    const image = pending
    const effectiveQ = (!q && image && UI.hasPriorTurn)
      ? '（我接着上面的问题，请看这张截图继续回答。）'
      : q
    UI.sending = true
    UI.busyAt = Date.now()
    const mySession = UI.sessionId
    const reqId = ++UI.activeReqId
    if (!retryOpts) {
      if (ta) { ta.value = ''; autoResizeInput(ta) }
      UI.pendingImage = null
      renderAttachment()
    }
    syncToolButtons()
    const userText = rawInput || '[图片]'
    const lastBefore = UI.messages[UI.messages.length - 1]
    const skipUserPush = Boolean(retryOpts && lastBefore && lastBefore.role === 'user' && lastBefore.text === userText && String(lastBefore.image || '') === String(image || ''))
    if (!skipUserPush) UI.messages.push({ role: 'user', text: userText, image: image || undefined })
    if (!retryOpts) {
      UI.banner = UI.banner && UI.banner.kind === 'fatal' ? UI.banner : null
      renderBanner()
    }
    const pageRead = readPageText()
    const pageTextOut = computeFontInfo(pageRead.text).text
    const firstHint = pageRead.blocked ? '这一页抓不到文字，正在截图识别内容…' : '正在读这一页的内容…'
    UI.messages.push({ role: 'assistant', text: firstHint, typing: true })
    UI.followBottom = true
    renderMessages()

    let autoShot = image || null
    let autoCaptured = false
    let shotFailedReason = ''
    /* 45s 看门狗：超过 MAX_BUSY_MS 仍无结果时先恢复输入/按钮，避免面板永久锁死；
     * 请求本身仍受 sendBg 硬超时约束，若用户重发则新请求 activeReqId 递增，迟到响应被丢弃。 */
    const watchdog = setTimeout(() => {
      if (reqId !== UI.activeReqId) return
      if (!UI.sending) return
      UI.sending = false
      UI.busyAt = 0
      syncToolButtons()
      const last = UI.messages[UI.messages.length - 1]
      if (last && last.role === 'assistant' && last.typing) {
        last.text = '已等待超过 ' + Math.round(MAX_BUSY_MS / 1000) + ' 秒，仍在等待应用回答…（可以继续等待，也可以重新发送）'
        renderMessages()
      }
    }, MAX_BUSY_MS)
    try {
      if (pageRead.blocked && !autoShot) {
        const shot = await capturePage({ allowScroll: true, timeoutMs: 45000 })
        if (isFatalResp(shot)) {
          markContextLost()
          return
        }
        if (mySession !== UI.sessionId || reqId !== UI.activeReqId) return
        if (shot && shot.dataUrl) {
          autoShot = shot.dataUrl
          autoCaptured = true
          updateTypingText('这个网页的正文抓取不全，已自动截屏交给 AI 识别…')
        } else {
          shotFailedReason = String((shot && shot.error) || 'unknown')
          updateTypingText('当前网页正文抓取不全，正在尝试整页识别…')
          try { console.debug('[学伴答疑] html 截图不可用：' + shotFailedReason) } catch {}
        }
      }
      if (mySession !== UI.sessionId || reqId !== UI.activeReqId) return

      const payload = {
        type: 'sb-web-ask',
        question: effectiveQ,
        pageText: pageTextOut,
        pageBlocked: Boolean(pageRead.blocked),
        blockReason: String(pageRead.blockReason || ''),
        ifrDiag: pageRead.ifrDiag,
        pageTitle: String(document.title || ''),
        pageUrl: String(location.href || ''),
        host: String(location.host || ''),
        image: autoShot || undefined,
        autoCaptured: Boolean(autoCaptured),
        captureFailed: String(shotFailedReason || ''),
        captureAttempted: true,
        instanceId: (() => { try { return String(window.__sbInstanceId || '') } catch { return '' } })(),
      }
      const resp = await sendBg(payload, ASK_TIMEOUT_MS + 15000)
      if (mySession !== UI.sessionId || reqId !== UI.activeReqId) return
      if (isFatalResp(resp)) {
        markContextLost()
        return
      }
      if (resp && resp.ok === true && typeof resp.reply === 'string') {
        UI.lastFailedAsk = null
        UI.banner = UI.banner && UI.banner.kind === 'fatal' ? UI.banner : null
        renderBanner()
        setConnState('connected')
        setTypingResult(resp.reply || '（应用返回了空回答）', false)
        UI.hasPriorTurn = true
      } else {
        const cls = classifyAskError(resp)
        if (cls.fatal) { markContextLost(); return }
        if (cls.offline || cls.timeout) {
          handleAskConnError(cls, { question: effectiveQ, image: image || null, text: userText }, rawInput || q, image)
        } else {
          setTypingError(cls.text, null)
        }
      }
    } catch (err) {
      if (mySession !== UI.sessionId || reqId !== UI.activeReqId) return
      const cls = classifyAskError({ error: String(err && err.message ? err.message : err) })
      if (cls.fatal) { markContextLost(); return }
      if (cls.offline || cls.timeout) {
        handleAskConnError(cls, { question: effectiveQ, image: image || null, text: userText }, rawInput || q, image)
      } else {
        setTypingError(cls.text, null)
      }
    } finally {
      try { clearTimeout(watchdog) } catch {}
      if (reqId === UI.activeReqId) {
        UI.sending = false
        UI.busyAt = 0
        syncToolButtons()
        if (mySession === UI.sessionId && !UI.contextLost) scrollIfFollow()
      }
    }
  }

  async function onShotAsk() {
    if (UI.contextLost) { markContextLost(); return }
    if (UI.sending) { flashNotice('上一条还在处理中，请稍候'); return }
    const shot = await capturePage({ allowScroll: true, timeoutMs: 45000 })
    if (isFatalResp(shot)) { markContextLost(); return }
    if (!shot || !shot.dataUrl) {
      pushErrorCard('截图没成功' + (shot && shot.error ? '（' + shot.error + '）' : '') + '。可以改用 Ctrl+V 粘贴图片，或直接发送文字用网页正文提问。', { label: '重试', type: 'retry-shot' })
      renderMessages()
      showToast('截图没成功')
      return
    }
    UI.pendingImage = shot.dataUrl
    renderAttachment()
    if (shot.warning) showToast(String(shot.warning).slice(0, 60))
    await send()
  }

  async function onLongShot() {
    if (UI.contextLost) { markContextLost(); return }
    const btn = document.getElementById('sb-ext-long-btn')
    if (btn) btn.disabled = true
    showToast('正在生成整页长图…')
    try {
      const r = await capturePage({ preferScrollWhenNotCanvas: true, timeoutMs: 45000 })
      if (isFatalResp(r)) { markContextLost(); return }
      if (!r || !r.dataUrl) {
        pushErrorCard('整页长图失败：' + ((r && r.error) || '未知原因'), { label: '重试', type: 'retry-long' })
        renderMessages()
        showToast('整页长图失败')
        return
      }
      const name = `longshot-${Date.now()}.png`
      UI.messages.push({
        role: 'assistant',
        card: 'longshot',
        dataUrl: r.dataUrl,
        width: r.width,
        height: r.height,
        name,
        warning: r.warning || '',
        pages: r.pages,
        mode: r.mode,
      })
      renderMessages()
      showToast('整页长图已生成')
      window.__sbLastLongShot = {
        at: Date.now(),
        mode: r.mode,
        pages: r.pages,
        width: r.width,
        height: r.height,
        scrollHeight: r.scrollHeight,
        warning: r.warning || '',
        fallbackTried: Boolean(r.fallbackTried),
        name,
      }
    } finally {
      if (btn) btn.disabled = Boolean(UI.contextLost)
    }
  }

  /* ---------- 图片附件：Ctrl+V 粘贴 / 拖拽 / 预览 / 移除 ---------- */

  function applyFiles(files) {
    let rejected = false
    for (const f of (files || [])) {
      if (!f) continue
      if (!/^image\/(png|jpe?g|gif|webp|bmp)$/i.test(String(f.type || ''))) { rejected = true; continue }
      const fr = new FileReader()
      const capSession = UI.sessionId
      fr.onload = () => {
        if (capSession !== UI.sessionId) return
        UI.pendingImage = String(fr.result || '')
        renderAttachment()
      }
      fr.readAsDataURL(f)
      break
    }
    if (rejected) flashNotice('只支持图片格式附件')
  }

  function bindPasteAndDrop(panel) {
    on(panel, 'dragover', (e) => { try { e.preventDefault() } catch {}; try { panel.style.borderColor = '#8ba3ff' } catch {} })
    on(panel, 'dragleave', () => { try { panel.style.borderColor = '' } catch {} })
    on(panel, 'drop', (e) => {
      try { e.preventDefault() } catch {}
      try { panel.style.borderColor = '' } catch {}
      applyFiles(((e.dataTransfer || {}).files) || [])
    })
    if (pasteBound) return
    pasteBound = true
    on(document, 'paste', (e) => {
      if (!UI.open || UI.contextLost) return
      const items = (e.clipboardData && e.clipboardData.items) || []
      let badFile = false
      const isBmp = (t) => /^image\/(png|jpe?g|gif|webp|bmp)$/i.test(String(t || ''))
      for (const it of items) {
        if (it.kind === 'file' && !isBmp(it.type)) { badFile = true; continue }
        if (isBmp(it.type)) {
          const f = it.getAsFile()
          if (!f) continue
          const fr = new FileReader()
          const capSession = UI.sessionId
          fr.onload = () => {
            if (capSession !== UI.sessionId) return
            UI.pendingImage = String(fr.result || '')
            renderAttachment()
          }
          fr.readAsDataURL(f)
          try { e.preventDefault() } catch {}
          break
        }
      }
      if (badFile) flashNotice('只支持图片格式附件')
    })
  }

  /* ---------- 视频资源嗅探（豁免能力，保留 UI 但不影响主流程） ---------- */

  function shortFailReason(obj) {
    if (!obj) return ''
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()
    const reason = clean(obj.reason)
    if (reason) return reason.length > 120 ? reason.slice(0, 120) + '…' : reason
    const detail = clean(obj.detail)
    if (detail) return detail.length > 120 ? detail.slice(0, 120) + '…' : detail
    const message = clean(obj.message)
    if (message) return message.length > 120 ? message.slice(0, 120) + '…' : message
    const err = clean(obj.error)
    return err.length > 120 ? err.slice(0, 120) + '…' : err
  }

  function renderSniff() {
    const n = UI.sniff.length
    const card = document.getElementById('sb-ext-sniff')
    const txt = document.getElementById('sb-ext-sniff-text')
    const btn = document.getElementById('sb-ext-sniff-btn')
    const toggle = document.getElementById('sb-ext-sniff-toggle')
    const chooser = document.getElementById('sb-ext-chooser')
    if (btn) btn.textContent = n ? `视频资源 ${n}` : '视频资源'
    if (txt) txt.textContent = n ? `识别到 ${n} 个视频资源` : ''
    if (card) {
      card.hidden = n === 0
      if (card && !card.hidden) { try { applyPosToEl(card, 'sniff') } catch {} }
    }
    if (!chooser) return
    if (toggle) toggle.textContent = UI.chooserOpen ? '收起' : '下载'
    chooser.hidden = !(UI.chooserOpen && n > 0)
    chooser.textContent = ''
    if (!UI.chooserOpen || !n) { positionSniffChooser(); return }
    const head = mk('div')
    head.id = 'sb-ext-chooser-head'
    head.appendChild(mk('span', '', `选择要下载的视频（共 ${n} 个）`))
    const close = mk('button', '', '收起')
    close.id = 'sb-ext-chooser-close'
    close.type = 'button'
    close.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); UI.chooserOpen = false; renderSniff() })
    head.appendChild(close)
    chooser.appendChild(head)
    UI.sniff.forEach((it, idx) => {
      const row = mk('div', 'sb-ext-res')
      row.dataset.index = String(idx)
      // 封面缩略图（优先视频 poster / og:image；失败或缺失显示占位）
      let thumb = null
      if (it && it.poster) {
        thumb = document.createElement('img')
        thumb.className = 'sb-ext-res-thumb'
        thumb.alt = ''
        thumb.src = it.poster
        thumb.addEventListener('error', () => {
          try {
            const ph = mk('span', 'sb-ext-res-thumb sb-ext-res-thumb-empty', '无封面')
            if (thumb && thumb.parentNode) thumb.parentNode.replaceChild(ph, thumb)
          } catch {}
        })
      } else {
        thumb = mk('span', 'sb-ext-res-thumb sb-ext-res-thumb-empty', '无封面')
      }
      row.appendChild(thumb)
      const info = mk('div', 'sb-ext-res-info')
      info.appendChild(mk('div', 'sb-ext-res-name', it.title || `视频 ${idx + 1}`))
      const meta = [it.host || '', it.kind || '', it.isStream ? '流媒体' : ''].filter(Boolean).join(' · ')
      info.appendChild(mk('div', 'sb-ext-res-meta', meta))
      row.appendChild(info)
      const dl = mk('button', 'sb-ext-res-btn', '下载')
      dl.type = 'button'
      dl.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        downloadItem(it, dl)
      })
      row.appendChild(dl)
      chooser.appendChild(row)
    })
    positionSniffChooser()
    try { requestAnimationFrame(positionSniffChooser) } catch {}
  }

  async function refreshSniff(force) {
    if (UI.contextLost) return
    const r = await sendBg({ type: 'sb-sniff', force: Boolean(force) }, 20000)
    if (isFatalResp(r)) { markContextLost(); return }
    if (r && r.ok && Array.isArray(r.items)) {
      UI.sniff = r.items
      renderSniff()
    }
  }

  async function downloadItem(item, btn) {
    if (!item || UI.contextLost) return
    if (btn) { btn.disabled = true; btn.textContent = '提交中…' }
    showToast('正在提交下载转码任务…')
    const srcs = item.src && /^https?:\/\//i.test(item.src) ? [item.src] : []
    const r = await sendBg({
      type: 'sb-capture-lesson',
      srcs,
      title: item.title || '',
      pageUrl: location.href,
      pageTitle: document.title || '',
      titleSource: item.titleSource || '',
    }, 20000)
    if (btn) { btn.disabled = Boolean(UI.contextLost); btn.textContent = '下载' }
    if (isFatalResp(r)) { markContextLost(); return }
    if (r && r.ok) {
      const label = item.title || r.title || '视频'
      const st = String(r.status || '').toLowerCase()
      const seg = r.segments !== undefined && r.segments !== null ? Number(r.segments) : null
      if (r.duplicate) {
        if (st === 'done') {
          const extra = []
          if (seg !== null && Number.isFinite(seg)) extra.push(seg + ' 段')
          if (r.file) extra.push('文件：' + String(r.file).split(/[\\/]/).pop())
          UI.messages.push({ role: 'assistant', text: `下载转码完成：${label}` + (extra.length ? '（' + extra.join('，') + '）' : '') })
          showToast(`下载转码完成：${label}` + (seg !== null && Number.isFinite(seg) ? `（${seg} 段）` : ''))
        } else if (st === 'failed') {
          const why = shortFailReason(r)
          UI.messages.push({ role: 'assistant', text: `下载转码失败：${label}${why ? '（' + why + '）' : ''}`, error: true })
          showToast(`下载转码失败：${label}` + (why ? '（' + why.slice(0, 40) + (why.length > 40 ? '…' : '') + '）' : ''))
        } else {
          UI.messages.push({ role: 'assistant', text: `该视频已在下载队列中（${st || '处理中'}）：${label}。完成后会自动提示。` })
          showToast(`已在队列中：${label}`)
        }
      } else if (r.queued || st === 'queued' || st === 'running') {
        UI.messages.push({ role: 'assistant', text: `已入队下载转码：${label}。完成后会自动提示。` })
        showToast(`已入队：${label}`)
      } else if (r.file) {
        const extra = []
        if (seg !== null && Number.isFinite(seg)) extra.push(seg + ' 段')
        extra.push('文件：' + String(r.file).split(/[\\/]/).pop())
        UI.messages.push({ role: 'assistant', text: `下载转码完成：${label}（${extra.join('，')}）` })
        showToast(`下载转码完成：${label}` + (seg !== null && Number.isFinite(seg) ? `（${seg} 段）` : ''))
      } else {
        UI.messages.push({ role: 'assistant', text: `已入队下载转码：${label}（应用端开始下载并转写为课程日志）` })
        showToast(`已入队：${label}`)
      }
    } else {
      const msg = shortFailReason(r) || '未知原因'
      UI.messages.push({ role: 'assistant', text: `下载转码提交失败：${msg}`, error: true })
      showToast('提交失败：' + msg.slice(0, 40) + (msg.length > 40 ? '…' : ''))
    }
    renderMessages()
  }

  /* ---------- 面板挂载 ---------- */

  function mountUi() {
    if (!isTop) return
    const host = document.documentElement || document.body
    if (!host) return
    ensureStyle()
    cleanupUiNodes()
    loadUiPos()

    const ball = mk('button')
    ball.id = 'sb-ext-badge'
    ball.type = 'button'
    ball.title = '学伴答疑（当前网页）'
    ball.setAttribute('aria-label', '学伴答疑')
    ball.setAttribute('data-sb-webask', 'ball')
    ball.innerHTML = BRAND_SVG

    const panel = mk('div')
    panel.id = 'sb-ext-panel'
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', '学伴答疑')
    panel.setAttribute('data-sb-webask', 'panel')
    panel.hidden = true

    const head = mk('div')
    head.id = 'sb-ext-head'
    const headTitle = mk('div')
    headTitle.id = 'sb-ext-head-title'
    const book = mk('span', 'sb-ext-book')
    book.innerHTML = BRAND_SVG
    headTitle.appendChild(book)
    headTitle.appendChild(mk('span', 'sb-ext-head-name', '学伴答疑'))

    const connBtn = mk('button')
    connBtn.id = 'sb-ext-conn'
    connBtn.type = 'button'
    const connDot = mk('span', 'sb-ext-dot')
    const connText = mk('span', '', '')
    connText.id = 'sb-ext-conn-text'
    connBtn.appendChild(connDot)
    connBtn.appendChild(connText)

    const autoBtn = mk('button')
    autoBtn.id = 'sb-ext-autorecog'
    autoBtn.type = 'button'
    autoBtn.setAttribute('aria-pressed', 'false')
    autoBtn.appendChild(mk('span', 'sb-ext-auto-label', '自动识别'))
    autoBtn.appendChild(mk('span', 'sb-ext-auto-state', '关'))

    const moreBtn = mk('button', 'sb-ext-head-btn')
    moreBtn.id = 'sb-ext-more'
    moreBtn.type = 'button'
    moreBtn.title = '更多'
    moreBtn.setAttribute('aria-label', '更多')
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.setAttribute('aria-expanded', 'false')
    moreBtn.innerHTML = ICONS.more

    const closeBtn = mk('button', 'sb-ext-head-btn')
    closeBtn.id = 'sb-ext-close'
    closeBtn.type = 'button'
    closeBtn.title = '收起'
    closeBtn.setAttribute('aria-label', '收起')
    closeBtn.innerHTML = ICONS.close

    head.appendChild(headTitle)
    head.appendChild(connBtn)
    head.appendChild(autoBtn)
    head.appendChild(moreBtn)
    head.appendChild(closeBtn)

    const banner = mk('div')
    banner.id = 'sb-ext-banner'
    banner.hidden = true
    banner.setAttribute('role', 'status')

    const msgsWrap = mk('div')
    msgsWrap.id = 'sb-ext-msgs-wrap'
    const msgs = mk('div')
    msgs.id = 'sb-ext-msgs'
    const jumpBtn = mk('button', '', 'V')
    jumpBtn.id = 'sb-ext-jump'
    jumpBtn.type = 'button'
    jumpBtn.setAttribute('aria-label', '回到最新')
    msgsWrap.appendChild(msgs)
    msgsWrap.appendChild(jumpBtn)

    const composer = mk('div')
    composer.id = 'sb-ext-composer'

    const attach = mk('div')
    attach.id = 'sb-ext-attach'
    attach.hidden = true
    const attachImg = document.createElement('img')
    attachImg.id = 'sb-ext-attach-img'
    attachImg.alt = '待发送图片'
    const attachText = mk('span', '', '图片已附加')
    attachText.id = 'sb-ext-attach-text'
    const attachRemove = mk('button', '', '×')
    attachRemove.id = 'sb-ext-attach-remove'
    attachRemove.type = 'button'
    attachRemove.title = '移除图片'
    attachRemove.setAttribute('aria-label', '移除图片')
    attach.appendChild(attachImg)
    attach.appendChild(attachText)
    attach.appendChild(attachRemove)

    const row = mk('div')
    row.id = 'sb-ext-input-row'
    const shotQuick = mk('button', 'sb-ext-icon-btn')
    shotQuick.id = 'sb-ext-shot-quick'
    shotQuick.type = 'button'
    shotQuick.title = '截图提问'
    shotQuick.setAttribute('aria-label', '截图提问')
    shotQuick.innerHTML = ICONS.camera
    const ta = mk('textarea')
    ta.id = 'sb-ext-input'
    ta.rows = 1
    ta.placeholder = '智能识别网页内容进行回答'
    ta.setAttribute('aria-label', '智能识别网页内容进行回答')
    const sendBtn = mk('button')
    sendBtn.id = 'sb-ext-send'
    sendBtn.type = 'button'
    sendBtn.innerHTML = ICONS.send
    sendBtn.title = '发送（Enter）'
    sendBtn.setAttribute('aria-label', '发送')
    row.appendChild(shotQuick)
    row.appendChild(ta)
    row.appendChild(sendBtn)
    composer.appendChild(attach)
    composer.appendChild(row)

    const notice = mk('div', '', '')
    notice.id = 'sb-ext-notice'

    panel.appendChild(head)
    panel.appendChild(banner)
    panel.appendChild(msgsWrap)
    panel.appendChild(composer)
    panel.appendChild(notice)

    host.appendChild(ball)
    host.appendChild(panel)

    // 第102轮（prompt-100 §4）：网页内嗅探卡片与带封面选择框（此前 renderSniff 引用了节点但 mountUi 从未创建）
    const sniffCard = mk('div')
    sniffCard.id = 'sb-ext-sniff'
    sniffCard.hidden = true
    const sniffBtn = mk('button', '', '视频资源')
    sniffBtn.id = 'sb-ext-sniff-btn'
    sniffBtn.type = 'button'
    const sniffText = mk('span', '', '')
    sniffText.id = 'sb-ext-sniff-text'
    const sniffToggle = mk('button', '', '下载')
    sniffToggle.id = 'sb-ext-sniff-toggle'
    sniffToggle.type = 'button'
    sniffCard.appendChild(sniffBtn)
    sniffCard.appendChild(sniffText)
    sniffCard.appendChild(sniffToggle)
    const sniffChooser = mk('div')
    sniffChooser.id = 'sb-ext-chooser'
    sniffChooser.hidden = true
    sniffBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); refreshSniff(false) })
    sniffToggle.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      UI.chooserOpen = !UI.chooserOpen
      renderSniff()
    })
    host.appendChild(sniffCard)
    host.appendChild(sniffChooser)
    // 视频资源迷你卡片可拖动（整条卡片除按钮外均可拖），位置持久化
    makeDraggable(sniffCard, 'sniff', {
      target: sniffCard,
      threshold: DRAG_THRESHOLD,
      ignoreSelector: 'button,a,input,textarea,select,option,label,[role="button"],[contenteditable="true"],.sb-ext-no-drag',
    })
    // 自动嗅探：页面加载后及视频动态挂载时更新网页内「视频资源」卡片与选择框
    setTimeout(() => { try { refreshSniff(true) } catch {} }, 600)
    try {
      document.addEventListener('loadedmetadata', () => { try { refreshSniff(false) } catch {} }, true)
    } catch {}
    if (!window.__sbSniffTimer) {
      window.__sbSniffTimer = setInterval(() => {
        try { if (!document.hidden && !UI.contextLost) refreshSniff(false) } catch {}
      }, 6000)
    }

    /* 更多菜单：fixed 挂在 documentElement，避免被面板 overflow 裁切 */
    const menu = mk('div')
    menu.id = 'sb-ext-menu'
    menu.hidden = true
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', '更多操作')
    const makeMenuItem = (id, label, iconHtml, onClick) => {
      const btn = mk('button', 'sb-ext-menu-item')
      btn.id = id
      btn.type = 'button'
      btn.setAttribute('role', 'menuitem')
      const ic = mk('span', 'sb-ext-menu-ic')
      ic.innerHTML = iconHtml
      btn.appendChild(ic)
      btn.appendChild(mk('span', '', label))
      btn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        closeMenu()
        try { onClick() } catch {}
      })
      return btn
    }
    menu.appendChild(makeMenuItem('sb-ext-shot-btn', '截图提问', ICONS.camera, () => onShotAsk()))
    menu.appendChild(makeMenuItem('sb-ext-long-btn', '整页长图', ICONS.image, () => onLongShot()))
    menu.appendChild(makeMenuItem('sb-ext-recheck-btn', '重新预检/识别当前页', ICONS.refresh, () => recheckCurrentPage()))
    menu.appendChild(mk('div', 'sb-ext-menu-sep'))
    menu.appendChild(makeMenuItem('sb-ext-clear-btn', '清除对话', ICONS.trash, () => clearConversation()))
    menu.appendChild(makeMenuItem('sb-ext-reset-pos-btn', '重置面板位置', ICONS.reset, () => { resetUiPos('all'); showToast('已重置面板位置') }))
    menu.appendChild(makeMenuItem('sb-ext-reload-btn', '刷新当前页面', ICONS.refresh, () => { try { location.reload() } catch {} }))
    menu.appendChild(mk('div', 'sb-ext-menu-sep'))
    menu.appendChild(makeMenuItem('sb-ext-help-btn', '使用说明', ICONS.help, () => openTip()))
    const fontNote = mk('span', '', '')
    fontNote.id = 'sb-ext-font-note'
    fontNote.hidden = true
    menu.appendChild(fontNote)
    host.appendChild(menu)

    /* 连接状态说明弹层 */
    const connPop = mk('div')
    connPop.id = 'sb-ext-conn-pop'
    connPop.hidden = true
    connPop.setAttribute('role', 'dialog')
    connPop.setAttribute('aria-label', '连接状态说明')
    connPop.appendChild(mk('div', 'sb-ext-conn-pop-title', '未连接「学伴答疑」应用'))
    connPop.appendChild(mk('div', 'sb-ext-conn-pop-text', '连不上「学伴答疑」应用。请先在电脑上启动应用，确认它开着之后再重试。'))
    const connActions = mk('div', 'sb-ext-conn-pop-actions')
    const connRetry = mk('button', 'sb-ext-banner-btn primary', '重试')
    connRetry.id = 'sb-ext-conn-retry'
    connRetry.type = 'button'
    const connClose = mk('button', 'sb-ext-banner-btn', '关闭')
    connClose.id = 'sb-ext-conn-close'
    connClose.type = 'button'
    connActions.appendChild(connRetry)
    connActions.appendChild(connClose)
    connPop.appendChild(connActions)
    host.appendChild(connPop)

    /* 使用说明弹层 */
    const tipPop = mk('div')
    tipPop.id = 'sb-ext-tip'
    tipPop.setAttribute('data-sb-webask', 'tip')
    tipPop.hidden = true
    tipPop.setAttribute('role', 'dialog')
    tipPop.setAttribute('aria-label', '使用说明')
    tipPop.appendChild(mk('div', 'sb-ext-tip-line', '智能识别网页内容进行回答。'))
    tipPop.appendChild(mk('div', 'sb-ext-tip-line', '截图提问、整页长图在右上角「⋯」菜单里；也可以按 Ctrl+V 粘贴图片，或把图片拖进面板提问。'))
    tipPop.appendChild(mk('div', 'sb-ext-tip-line', '按住悬浮球或面板顶部空白可拖动位置；双击面板顶部可重置面板位置。'))
    const tipClose = mk('button', 'sb-ext-tip-close', '知道了')
    tipClose.id = 'sb-ext-tip-close'
    tipClose.type = 'button'
    tipPop.appendChild(tipClose)
    host.appendChild(tipPop)

    /* 拖动：悬浮球任意位置；面板仅头部空白/标题区域，排除按钮等交互元素 */
    makeDraggable(ball, 'ball', {
      threshold: DRAG_THRESHOLD,
      onTap: () => { setPanelOpen(true) },
    })
    ball.addEventListener('click', (ev) => {
      if (Date.now() < (ball.__sbSuppressClickUntil || 0)) { ev.preventDefault(); ev.stopPropagation(); return }
      ev.preventDefault()
      ev.stopPropagation()
      setPanelOpen(true)
    })
    makeDraggable(panel, 'panel', {
      target: panel,
      threshold: DRAG_THRESHOLD,
      ignoreSelector: 'button,a,input,textarea,select,option,label,[role="button"],[contenteditable="true"],.sb-ext-no-drag',
    })
    head.addEventListener('dblclick', (ev) => {
      if (Date.now() < (head.__sbSuppressClickUntil || 0)) return
      const t = ev && ev.target
      if (t && typeof t.closest === 'function' && t.closest('button,a,input,textarea,select,option,label,[role="button"],[contenteditable="true"],.sb-ext-no-drag')) return
      resetUiPos('panel')
      showToast('已重置面板位置')
    })

    moreBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); toggleMenu() })
    connBtn.addEventListener('click', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      if (UI.conn === 'connected') { showToast('已连接「学伴答疑」应用'); return }
      if (UI.conn === 'checking') { refreshConnStatus(false).catch(() => {}); return }
      toggleConnPop()
    })
    connRetry.addEventListener('click', async (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      connRetry.disabled = true
      const ok = await refreshConnStatus(true)
      connRetry.disabled = false
      if (UI.contextLost) return
      if (ok) { closeConnPop(); showToast('已连接「学伴答疑」应用') }
      else { setConnState('offline'); showToast('仍未连上，请确认应用已启动') }
    })
    connClose.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); closeConnPop() })
    tipClose.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); closeTip() })
    closeBtn.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); setPanelOpen(false) })
    sendBtn.addEventListener('click', (ev) => { ev.preventDefault(); send() })
    shotQuick.addEventListener('click', (ev) => { ev.preventDefault(); onShotAsk() })
    autoBtn.addEventListener('click', (ev) => { ev.preventDefault(); setAutoRecog(!UI.autoRecog) })
    attachRemove.addEventListener('click', (ev) => { ev.preventDefault(); UI.pendingImage = null; renderAttachment() })
    ta.addEventListener('input', () => autoResizeInput(ta))
    ta.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.shiftKey) return
      if (ev.isComposing || ev.keyCode === 229) return
      ev.preventDefault()
      send()
    })

    on(msgs, 'wheel', () => { UI.followBottom = false; setTimeout(updateJumpBtn, 0) }, { passive: true })
    on(msgs, 'touchmove', () => { UI.followBottom = false; setTimeout(updateJumpBtn, 0) }, { passive: true })
    on(msgs, 'scroll', () => {
      const gap = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight
      if (gap <= SCROLL_FOLLOW_PX) UI.followBottom = true
      else if (gap >= SCROLL_JUMP_PX) UI.followBottom = false
      updateJumpBtn()
    }, { passive: true })
    jumpBtn.addEventListener('click', () => {
      UI.followBottom = true
      msgs.scrollTop = msgs.scrollHeight
      updateJumpBtn()
    })

    bindPasteAndDrop(panel)
    bindGlobalUiListeners()

    renderMessages()
    renderBanner()
    renderAutoState()
    renderAttachment()
    setConnState(UI.contextLost ? 'offline' : 'checking')
    autoResizeInput(ta)
    syncToolButtons()
    setPanelOpen(UI.open)
  }

  function ensureMounted() {
    if (!isTop || !document.body || !isHttpPage) return
    if (!isCourseSite && UI.webAccessAllowed === false) return
    ensureStyle()
    const panels = document.querySelectorAll('#sb-ext-panel')
    const inputs = document.querySelectorAll('#sb-ext-input')
    const balls = document.querySelectorAll('#sb-ext-badge')
    if (panels.length > 1 || inputs.length > 1 || balls.length > 1) {
      cleanupUiNodes()
      mountUi()
      return
    }
    if (!panels.length || !balls.length) mountUi()
  }

  function startUiObserver() {
    if (!isTop || typeof MutationObserver !== 'function') return
    try {
      const obs = new MutationObserver(() => {
        if (!document.body) return
        if (!isCourseSite && UI.webAccessAllowed === false) return
        if (!document.getElementById('sb-ext-panel') || !document.getElementById('sb-ext-badge')) {
          ensureMounted()
        } else if (document.querySelectorAll('#sb-ext-input').length > 1) {
          ensureMounted()
        }
      })
      obs.observe(document.documentElement, { childList: true })
      if (document.body) obs.observe(document.body, { childList: true })
    } catch {}
  }

  /* ---------- 消息路由（保持 background/popup 所需接口） ---------- */

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      const type = msg && msg.type
      if (type === 'sb-ping') { sendResponse({ ok: true, injected: true, url: location.href }); return false }
      if (type === 'sb-count-videos') { sendResponse({ ok: true, count: allVideos().length }); return false }
      if (type === 'sb-state') {
        // 后台每次 tick 广播连接状态：已重连时立即更新面板，不再等 15s 轮询或用户点重试
        try {
          const st = msg && msg.state && typeof msg.state === 'object' ? msg.state : {}
          if (isTop && UI.open && !UI.contextLost && !UI.retrying && !UI.sending) {
            if (st.connected) {
              if (UI.conn !== 'connected') setConnState('connected')
              if (UI.banner && UI.banner.kind === 'offline') {
                UI.banner = UI.lastFailedAsk ? { kind: 'info', text: '已重新连接，可重试上次提问', retry: true } : null
                renderBanner()
              }
            }
          }
        } catch {}
        sendResponse({ ok: true })
        return false
      }
      if (type === 'sb-capture-status') {
        if (isTop) {
          const title = String(msg.title || '视频')
          const st = String(msg.status || '')
          const seg = msg.segments !== null && msg.segments !== undefined ? Number(msg.segments) : null
          if (st === 'done') {
            const extra = []
            if (seg !== null && Number.isFinite(seg)) extra.push(seg + ' 段')
            if (msg.file) extra.push('文件：' + String(msg.file).split(/[\\/]/).pop())
            UI.messages.push({ role: 'assistant', text: `下载转码完成：${title}` + (extra.length ? '（' + extra.join('，') + '）' : '') })
            showToast(`下载转码完成：${title}` + (seg !== null && Number.isFinite(seg) ? `（${seg} 段）` : ''))
          } else if (st === 'failed') {
            const reason = String(msg.reason || '').replace(/\s+/g, ' ').trim()
            const detail = String(msg.detail || '').replace(/\s+/g, ' ').trim()
            const rawErr = String(msg.error || '').replace(/\s+/g, ' ').trim()
            const shortReason = reason || (detail ? (detail.length > 120 ? detail.slice(0, 120) + '…' : detail) : rawErr)
            UI.messages.push({ role: 'assistant', text: `下载转码失败：${title}${shortReason ? '（' + shortReason + '）' : ''}`, error: true })
            const toastReason = reason || (detail || rawErr)
            showToast(`下载转码失败：${title}` + (toastReason ? '（' + toastReason.slice(0, 40) + (toastReason.length > 40 ? '…' : '') + '）' : ''))
          } else if (st === 'canceled') {
            UI.messages.push({ role: 'assistant', text: `下载转码已取消：${title}`, error: true })
            showToast(`下载转码已取消：${title}`)
          }
          renderMessages()
        }
        sendResponse({ ok: true })
        return false
      }
      if (type === 'sb-web-access-changed') {
        if (isTop) {
          const enabled = Boolean(msg.enabled)
          if (isCourseSite) {
            UI.webAccessAllowed = true
          } else {
            UI.webAccessAllowed = enabled
            if (enabled) { ensureMounted() } else { UI.open = false; cleanupUiNodes() }
          }
        }
        sendResponse({ ok: true, enabled: Boolean(msg.enabled) })
        return false
      }
      if (type === 'studybuddy:removeWebAsk' || type === 'sb-remove-web-ask') {
        if (isTop) {
          UI.open = false
          cleanupUiNodes()
          try { window.__sbExtInjected = false } catch {}
        }
        sendResponse({ ok: true })
        return false
      }
      if (type === 'sb-get-page') { sendResponse(getPageInfo()); return false }
      if (type === 'sb-sniff-local') { sendResponse(sniffLocal()); return false }
      if (type === 'sb-font-local') {
        try {
          const info = computeFontInfo(extractText())
          sendResponse({
            ok: true,
            frameUrl: location.href,
            frameTitle: document.title || '',
            font: info.font,
            diag: window.__sbFontDecrypt ? window.__sbFontDecrypt.diag() : null,
          })
        } catch (err) {
          sendResponse({ ok: false, error: String(err && err.message ? err.message : err) })
        }
        return false
      }
      if (type === 'sb-font-diag') {
        try { sendResponse({ ok: true, diag: window.__sbFontDecrypt ? window.__sbFontDecrypt.diag() : { available: false } }) } catch { sendResponse({ ok: false }) }
        return false
      }
      if (type === 'sb-font-decode') {
        try {
          const fd = window.__sbFontDecrypt
          const r = fd && typeof fd.decodeText === 'function' ? fd.decodeText(String(msg.text || ''), document) : { detected: false, decoded: String(msg.text || ''), source: 'no-module' }
          sendResponse({ ok: true, ...r })
        } catch (err) { sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }) }
        return false
      }
      if (type === 'sb-precheck-local') {
        const info = getPageInfo()
        sendResponse({ ok: true, page: info.page, sniff: sniffLocal() })
        return false
      }
      if (type === 'sb-seek') {
        const r = seekTo(msg.sec)
        sendResponse({ ...r, jobId: msg.jobId || '' })
        return false
      }
      return false
    })
  } catch {}

  // 保持 MV3 service worker 活跃：仅顶层帧用短连接 ping，避免长连接 port 随页面进入 bfcache 时被浏览器强制关闭并报 Unchecked runtime.lastError
  if (isTop) {
    try {
      const keepAliveTimer = setInterval(() => {
        try {
          const p = chrome.runtime.sendMessage({ type: 'sb-keepalive-ping', at: Date.now() })
          if (p && typeof p.catch === 'function') p.catch(() => {})
        } catch {}
      }, 12000)
      window.addEventListener('pagehide', () => { try { clearInterval(keepAliveTimer) } catch {} }, { once: true })
    } catch {}
  }

  // 含 video 的子帧跳转成功后，通知顶层帧同步显示 toast 与可观测标记
  if (isTop) {
    try {
      window.addEventListener('message', (ev) => {
        const d = ev && ev.data
        if (!d || d.__sbExt !== true || d.type !== 'sb-ext-seeked') return
        const target = Number(d.target)
        if (!Number.isFinite(target) || target < 0) return
        try {
          document.documentElement.dataset.sbLastSeek = String(target)
          document.documentElement.dataset.sbSeekFrame = 'iframe-notify'
        } catch {}
        showToast(`学伴答疑：已跳转到 ${fmtSec(target)}`)
      })
    } catch {}

    const boot = () => {
      if (!isHttpPage) return
      const mountByPref = () => { if (UI.webAccessAllowed !== false) ensureMounted() }
      if (isCourseSite) {
        mountByPref()
      } else {
        sendBg({ type: 'sb-web-access-state' }, 10000).then((r) => {
          if (isFatalResp(r)) { markContextLost(); return }
          UI.webAccessAllowed = !(r && r.ok && r.enabled === false)
          if (UI.webAccessAllowed) ensureMounted()
          else cleanupUiNodes()
        }).catch(() => { UI.webAccessAllowed = true; ensureMounted() })
      }
      startUiObserver()
      loadUiPos()
      loadAutoState()
      // 只做元数据预检 + 字体徽标 + 资源嗅探；不做任何自动截图（截图仅由「自动识别」开关+面板打开触发）
      setTimeout(() => {
        try {
          if (UI.contextLost) return
          const info = getPageInfo()
          const sniff = sniffLocal()
          refreshFontBadge()
          sendBg({ type: 'sb-precheck', page: info.page, sniffCount: sniff.items.length, noCapture: true }, 20000).then((r) => {
            if (isFatalResp(r)) markContextLost()
          }).catch(() => {})
          if (UI.sniff.length === 0 && sniff.items.length) { UI.sniff = sniff.items; renderSniff() }
        } catch {}
      }, 1400)
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true })
    } else {
      boot()
    }
    try { window.addEventListener('pageshow', () => { if (UI.webAccessAllowed !== false) ensureMounted() }) } catch {}
    try { window.addEventListener('popstate', () => { if (UI.webAccessAllowed !== false) ensureMounted(); setTimeout(() => refreshSniff(true), 800) }) } catch {}
  }
})()
