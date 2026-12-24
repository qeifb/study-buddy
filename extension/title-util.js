'use strict'

// 学伴答疑扩展 · 嗅探标题判定（自实现）
// 目标：避免把播放器控件文字（清晰度/倍速/全屏…）当成视频标题。
// 优先级：页面 h1/h2/章节标题 → document.title → video 的 data-title → 容器标题 → fallback。

;(function (root) {
  const UI_WORDS = [
    '清晰度', '倍速', '标清', '高清', '超清', '蓝光', '原画', '全屏', '暂停', '播放', '继续播放',
    '音量', '静音', '字幕', '设置', '下载', '选集', '自动', '默认', '流畅', '准高清', '超高清',
    '画质', '线路', '倍速播放', '全屏播放', '退出全屏', '网页全屏', '剧场', '宽屏', '小窗',
    '知识点', '知识点讲解', '讨论', '笔记', '目录', '章节', '详情', '评价', '问答', '课件',
    '资料', '任务点', '作业', '考试', '测验', '阅读', '拓展', '更多', '上一节', '下一节',
    '返回', '刷新', '收藏', '分享', '举报', '学生学习页面', '章节详情', '课程详情', '在线学习', '提示',
  ]
  const UI_RE = new RegExp('^(' + UI_WORDS.join('|') + ')$')
  const GENERIC_RE = /^(视频|视频播放器|播放器|视频资源|页面视频|视频画面|未命名|无标题|学生学习页面|章节详情|在线学习|video|video player|player|media)$/i
  const CONTROL_CLASS_RE = /(^|[\s_-])(vjs-|video-js|plyr|dplayer|xgplayer|prism|quality|清晰度|control|controls|toolbar|btn|button|speed|rate|volume|fullscreen|setting|switch)/i
  const CONTROL_TAGS = new Set(['BUTTON', 'OPTION', 'SELECT', 'LABEL', 'INPUT', 'TEXTAREA'])

  function cleanText(s) {
    return String(s || '').replace(/\u200b/g, '').replace(/\s+/g, ' ').trim()
  }

  function isUiNoiseTitle(text) {
    const t = cleanText(text)
    if (!t) return true
    if (UI_RE.test(t)) return true
    if (GENERIC_RE.test(t)) return true
    if (/仅供参考|内容由AI|AI生成/.test(t)) return true
    if (t.length <= 6 && UI_RE.test(t.replace(/[·•|｜/].*$/, '').trim())) return true
    return false
  }

  function nodeClassName(node) {
    if (!node) return ''
    try {
      const c = node.className
      if (typeof c === 'string') return c
      if (c && typeof c.baseVal === 'string') return c.baseVal
      if (node.getAttribute) return String(node.getAttribute('class') || '')
    } catch {}
    return ''
  }

  function isControlNode(node) {
    let cur = node
    for (let i = 0; i < 3 && cur; i++) {
      try {
        const tag = String(cur.tagName || '').toUpperCase()
        if (CONTROL_TAGS.has(tag)) return true
        const cls = nodeClassName(cur)
        const id = typeof cur.id === 'string' ? cur.id : ''
        if (CONTROL_CLASS_RE.test(cls) || CONTROL_CLASS_RE.test(id)) return true
      } catch {}
      cur = cur.parentElement || null
    }
    return false
  }

  function cleanTitleText(text) {
    const t = cleanText(text).slice(0, 80)
    if (!t || isUiNoiseTitle(t)) return ''
    return t
  }

  function isVisibleNode(node) {
    try {
      if (!node) return false
      if (typeof node.getBoundingClientRect === 'function') {
        const r = node.getBoundingClientRect()
        if (r && (r.width <= 0 || r.height <= 0)) return false
      }
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(node)
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return false
      }
      if (node.hidden === true) return false
      if (typeof node.getClientRects === 'function' && node.getClientRects().length === 0) return false
      return true
    } catch {
      return true
    }
  }

  function scoreCandidate(node, text) {
    const tag = String((node && node.tagName) || '').toUpperCase()
    const cls = nodeClassName(node)
    const t = String(text || '')
    let score = 0
    if (tag === 'H1') score += 60
    else if (tag === 'H2') score += 50
    else if (tag === 'H3') score += 45
    else if (tag === 'H4') score += 40
    if (/(chapter|章节|课时|section-title)/i.test(cls)) score += 35
    if (/(video-title|videoTitle|video-name|videoName|course-title|courseName|lesson-title|lessonName)/i.test(cls)) score += 30
    if (/title/i.test(cls)) score += 10
    if (t.length >= 2 && t.length <= 60) score += 3
    return score
  }

  function pickFromRoot(rootNode, doc) {
    if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return ''
    let nodes = []
    try {
      nodes = Array.from(rootNode.querySelectorAll('h1,h2,h3,h4,[class*="chapter"],[class*="chapterTitle"],[class*="chapterName"],[class*="knowledgeTitle"],[class*="sectionTitle"],[class*="video-title"],[class*="videoTitle"],[class*="video-name"],[class*="videoName"],[class*="lesson"],[class*="course-title"],[class*="courseName"],[class*="title"]'))
    } catch {
      return ''
    }
    let best = ''
    let bestScore = -1
    for (const n of nodes) {
      if (!n) continue
      if (isControlNode(n)) continue
      if (rootNode !== doc && n === rootNode) continue
      if (!isVisibleNode(n)) continue
      let raw = ''
      try { raw = cleanText(n.textContent || '') } catch {}
      if (!raw || raw.length < 2 || raw.length > 70) continue
      const t = cleanTitleText(raw)
      if (!t) continue
      const score = scoreCandidate(n, t)
      if (score > bestScore) { best = t; bestScore = score }
    }
    return best
  }

  function attrTitle(el) {
    if (!el || typeof el.getAttribute !== 'function') return ''
    const attrs = ['data-title', 'data-name', 'data-video-title', 'title', 'aria-label']
    for (const a of attrs) {
      let v = ''
      try { v = el.getAttribute(a) || '' } catch {}
      const t = cleanTitleText(v)
      if (t) return t
    }
    return ''
  }

  function nearbyTitle(el, fallback, doc) {
    const d = doc || (typeof document !== 'undefined' ? document : null)
    try {
      // ① 页面级 h1/h2/章节标题（排除播放器控件）
      if (d) {
        const pagePick = pickFromRoot(d, d)
        if (pagePick) return pagePick
      }
      // ② document.title（过滤“视频/清晰度”等泛化词）
      if (d && d.title) {
        const dt = cleanTitleText(d.title)
        if (dt) return dt
      }
      // ③ video 自身的 data-title / title / aria-label
      if (el) {
        const at = attrTitle(el)
        if (at) return at
      }
      // ④ 向上 5 层容器里的标题（仍跳过控件节点与 UI 词）
      let cur = el ? (el.parentElement || null) : null
      for (let i = 0; i < 5 && cur; i++) {
        if (d && cur === d.body) break
        const t = pickFromRoot(cur, d)
        if (t) return t
        cur = cur.parentElement || null
      }
      // ⑤ 祖先容器自身的 title 属性
      if (el) {
        let up = el.parentElement || null
        for (let i = 0; i < 3 && up; i++) {
          const at = attrTitle(up)
          if (at) return at
          up = up.parentElement || null
        }
      }
    } catch {}
    const fb = cleanText(fallback)
    return fb || '页面视频'
  }

  const api = { nearbyTitle, cleanTitleText, isUiNoiseTitle, isControlNode, UI_WORDS }
  try { root.__sbSniffTitle = api } catch {}
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
