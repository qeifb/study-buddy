'use strict'

// 学伴答疑扩展 · 专注模式（学习通播放页暂停自动续播）
// 行为对齐原版：仅课程站点生效；每 500ms 检查 + pause 事件 150ms 响应；
// 暂停超过 600ms 自动续播；无手势时静音续播且不再自动取消静音；
// 续播成功显示顶部提示条（#__sb_tip，前 3 次与每 20 次）；自动播放被拦截时提示可点击继续；
// 关闭标记写 localStorage（__studybuddy_focus_off，兼容旧键），跨帧共享；页面锁防止重复注入。

;(function () {
  try {
    if (document.querySelector('[data-sb-focus-lock]')) return
  } catch {}
  try {
    const lockEl = document.createElement('meta')
    lockEl.setAttribute('data-sb-focus-lock', '1')
    ;(document.head || document.documentElement).appendChild(lockEl)
  } catch {}

  try {
    const topUrl = String((window.top || window).location.href || location.href || '')
    if (!/(chaoxing|xuexitong|mooc1|mooc2|ananas|fanya)/i.test(topUrl)) return
  } catch {
    return
  }
  if (window.__studyBuddyFocusMode) return
  window.__studyBuddyFocusMode = true

  const OFF_KEY = '__studybuddy_focus_off'
  const OFF_KEY_OLD = '__sb_focus_guard_off'
  let resumeCount = 0
  let lastResumeAt = 0
  let lastPlayingAt = 0
  let tipEl = null

  function isOff() {
    try { return localStorage.getItem(OFF_KEY) === '1' || localStorage.getItem(OFF_KEY_OLD) === '1' } catch { return false }
  }

  function setOff(v) {
    try { localStorage.setItem(OFF_KEY, v ? '1' : '0') } catch {}
    try { localStorage.setItem(OFF_KEY_OLD, v ? '1' : '0') } catch {}
  }

  function findVideoDeep(doc, depth) {
    if (!doc || depth > 6) return null
    try {
      const v = doc.querySelector('video')
      if (v && v.readyState >= 1) return v
      for (const f of doc.querySelectorAll('iframe')) {
        let sub = null
        try { sub = f.contentDocument } catch { sub = null }
        if (!sub) continue
        const found = findVideoDeep(sub, depth + 1)
        if (found) return found
      }
    } catch {}
    return null
  }

  function findVideo() {
    return findVideoDeep(document, 0)
  }

  function flashTip(text, color) {
    try {
      if (isOff()) return
      let el = document.getElementById('__sb_tip')
      if (!el) {
        el = document.createElement('div')
        el.id = '__sb_tip'
        el.style.cssText = [
          'position:fixed', 'left:50%', 'top:12px', 'transform:translateX(-50%)',
          'z-index:2147483647', 'padding:7px 12px', 'border-radius:9px',
          'font:12.5px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
          'box-shadow:0 5px 18px rgba(0,0,0,.32)', 'pointer-events:none',
          'box-sizing:border-box', 'max-width:min(72vw,560px)', 'opacity:.95', 'overflow-wrap:anywhere',
        ].join(';')
        ;(document.body || document.documentElement).appendChild(el)
      }
      el.textContent = text
      el.style.background = color || 'rgba(63,207,127,.96)'
      el.style.color = color ? '#fff' : '#0b2417'
      el.style.display = 'block'
      el.style.pointerEvents = 'none'
      el.style.cursor = ''
      el.onclick = null
      tipEl = el
    } catch {}
  }

  async function tryResume(v) {
    const now = Date.now()
    if (now - lastResumeAt < 800) return
    lastResumeAt = now
    try {
      await v.play()
      resumeCount++
      if (resumeCount <= 3 || resumeCount % 20 === 0) flashTip(`▶ 已续播（第 ${resumeCount} 次）`)
      return
    } catch {}
    const wasMuted = v.muted
    let hasGesture = false
    try { hasGesture = Boolean(navigator.userActivation && navigator.userActivation.isActive) } catch {}
    try {
      if (!hasGesture) v.muted = true
      await v.play()
      resumeCount++
      if (resumeCount <= 3 || resumeCount % 20 === 0) {
        flashTip(hasGesture ? `▶ 已续播（第 ${resumeCount} 次）` : `▶ 已续播（第 ${resumeCount} 次，静音）`)
      }
      return
    } catch {
      try { v.muted = wasMuted } catch {}
      flashTip('浏览器拦了自动播放，点这里继续', 'rgba(255,200,87,.95)')
      if (tipEl) {
        tipEl.style.pointerEvents = 'auto'
        tipEl.style.cursor = 'pointer'
        tipEl.onclick = () => {
          try { v.play() } catch {}
          try { tipEl.style.display = 'none' } catch {}
        }
      }
    }
  }

  function tick() {
    if (isOff()) return
    let v = null
    try { v = findVideo() } catch { return }
    if (!v || v.ended) return
    if (!v.paused) { lastPlayingAt = Date.now(); return }
    if (Date.now() - lastPlayingAt < 600) return
    tryResume(v)
  }

  setInterval(tick, 500)
  document.addEventListener('pause', (e) => {
    if (isOff()) return
    if (e && e.target && e.target.tagName === 'VIDEO') setTimeout(tick, 150)
  }, true)

  window.__sbFocusDiag = {
    get state() {
      let v = null
      try { v = findVideo() } catch {}
      return {
        userDisabled: isOff(),
        off: isOff(),
        resumeCount,
        hasVideo: Boolean(v),
        paused: v ? Boolean(v.paused) : null,
        readyState: v ? v.readyState : null,
        currentTime: v ? Math.round(Number(v.currentTime) || 0) : null,
        lastPlayedAgo: lastPlayingAt ? Date.now() - lastPlayingAt : null,
      }
    },
    setOff,
  }
})()
