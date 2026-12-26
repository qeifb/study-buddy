'use strict'

;(function () {
  const api = window.studyBuddy

  const state = {
    chats: [],
    activeId: null,
    settings: null,
    messages: [],
    busy: false,
    captureStage: null,
    selectedBrowser: null,
    browsers: [],
    image: null,
    intent: null,
    logIndex: {},
    drafts: new Map(),
    _compressing: false,
    _capProbed: false,
    _pendingExternal: false,
  }
  window.__sbState = state
  window.state = state

  const HIST_MARK = '（以下是你之前的回答，仅供承接上文；它不是用户提供的素材，不要当作事实依据重复引用）\n'
  let _openSeq = 0
  let _streamLock = null
  let _sendInFlight = null
  let _newChatInFlight = null
  let _busyDepth = 0
  let _reqSeq = 0

  /* ---------- 应用级单通道 AI 生成锁（专家 / 导图 / 总结 / 建议 / 换题 / 重排互斥） ---------- */

  const genLock = { busy: false, owner: '', kind: '', token: 0, seq: 0 }

  function genLockRejectText() {
    return genLock.owner
      ? `「${genLock.owner}」正在生成中，同一时间只能跑一条 AI 任务。等它完成或点「取消」后再试。`
      : '已有生成任务正在进行中，同一时间只能跑一条 AI 任务。等它完成后再试。'
  }

  function genLockTargets() {
    const list = []
    const go = document.getElementById('btn-expert-go')
    if (go) list.push(go)
    const build = document.getElementById('btn-outline-build')
    if (build) list.push(build)
    for (const b of document.querySelectorAll('[data-gen-btn="quiz"], [data-gen-btn="retheme"]')) list.push(b)
    return list
  }

  function applyGenLockUI() {
    for (const b of genLockTargets()) {
      if (!b) continue
      if (genLock.busy) {
        if (b.dataset.genLocked !== '1') {
          b.dataset.genLocked = '1'
          if (!b.querySelector('.ico')) b.dataset.genIdleText = b.textContent || ''
          b.dataset.genIdleTitle = b.title || ''
          b.dataset.genIdleDisabled = b.disabled ? '1' : '0'
        }
        b.disabled = true
        if (b.querySelector('.ico')) setBtnBusyIcon(b, true, '生成中…')
        else b.textContent = '生成中…'
        b.title = genLock.owner
          ? `「${genLock.owner}」正在生成，同一时间只能跑一条。等它完成或点「取消」后即可继续。`
          : '已有生成任务在进行中，请等它完成或点「取消」。'
      } else if (b.dataset.genLocked === '1') {
        delete b.dataset.genLocked
        const idle = b.dataset.genIdleText
        if (b.id === 'btn-outline-build') b.textContent = OUTLINE_BUILD_LABELS[_outlineView] || '生成导图'
        else if (b.querySelector('.ico')) setBtnBusyIcon(b, false)
        else if (idle) b.textContent = idle
        b.title = b.dataset.genIdleTitle || ''
        b.disabled = b.dataset.genIdleDisabled === '1'
        delete b.dataset.genIdleText
        delete b.dataset.genIdleTitle
        delete b.dataset.genIdleDisabled
      }
    }
    const stop = document.getElementById('btn-expert-stop')
    if (stop) stop.hidden = !expertState.busy
    const reset = document.getElementById('btn-expert-reset')
    if (reset) reset.hidden = !(genLock.busy && (genLock.kind === 'expert' || expertState.busy))
  }

  function acquireGenLock(owner, kind) {
    if (genLock.busy) return null
    genLock.seq += 1
    genLock.token = genLock.seq
    genLock.busy = true
    genLock.owner = String(owner || 'AI 生成')
    genLock.kind = String(kind || '')
    applyGenLockUI()
    return genLock.token
  }

  function releaseGenLock(token) {
    if (!genLock.busy || token !== genLock.token) return false
    genLock.busy = false
    genLock.owner = ''
    genLock.kind = ''
    genLock.token = 0
    applyGenLockUI()
    return true
  }

  window.__sbGenLock = {
    state: () => ({ busy: genLock.busy, owner: genLock.owner, kind: genLock.kind, token: genLock.token }),
    acquire: acquireGenLock,
    release: releaseGenLock,
    apply: applyGenLockUI,
  }

  const $ = (selector) => document.querySelector(selector)
  const el = (tag, cls, text) => {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }

  // 不变式 8：主题键名必须是 sb.theme（点号），不是连字符形式
  const THEME_KEY = 'sb.theme'
  const SIDE_KEY = 'sb.side-collapsed'
  const SEEN_VER_KEY = '__sb_seen_ver'

  /* ---------- 图标挂载（§1.3.11） ---------- */

  function mountIcons() {
    const icons = window.__sbIcons
    if (!icons) return
    for (const slot of document.querySelectorAll('i[data-ico]')) {
      const size = Number(slot.dataset.size) || 16
      const svg = icons.iconEl(slot.dataset.ico, size)
      if (svg) slot.replaceWith(svg)
      else slot.remove()
    }
  }

  function iconSpan(name, size) {
    const span = el('span', 'ico')
    const icons = window.__sbIcons
    const svg = icons ? icons.iconEl(name, size) : null
    if (svg) span.appendChild(svg)
    return span
  }

  /* ---------- 统一图标按钮 + 轻提示（Bug18/Bug19） ---------- */

  function iconBtn(iconName, label, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const b = document.createElement('button')
    b.type = 'button'
    const size = Number(o.size) || 16
    b.className = (o.cls || 'icon-btn') + (o.tone === 'danger' ? ' danger' : '') + (o.tone === 'primary' ? ' primary' : '') + (o.sm ? ' sm' : '') + (o.lg ? ' lg' : '')
    if (o.id) b.id = o.id
    b.appendChild(iconSpan(iconName, size))
    if (o.text) {
      b.classList.add('btn-with-text')
      b.appendChild(el('span', 'btn-label', o.text))
    }
    const tip = o.tip || label || ''
    attachTip(b, tip, { ariaLabel: label || tip })
    if (o.disabled) { b.disabled = true; b.setAttribute('aria-disabled', 'true') }
    if (typeof o.onClick === 'function') b.addEventListener('click', o.onClick)
    if (o.attrs && typeof o.attrs === 'object') {
      for (const [k, v] of Object.entries(o.attrs)) { try { b.setAttribute(k, String(v)) } catch {} }
    }
    return b
  }

  function attachTip(target, text, opts) {
    if (!target || !text) return target
    const t = String(text)
    const o = opts && typeof opts === 'object' ? opts : {}
    target.setAttribute('data-tip', t)
    target.setAttribute('aria-describedby', 'sb-tooltip')
    if (o.ariaLabel) target.setAttribute('aria-label', o.ariaLabel)
    else if (!target.getAttribute('aria-label')) target.setAttribute('aria-label', t)
    return target
  }

  // 图标按钮忙碌态：仅切换为 loader 图标并更新 aria-label/提示，不写入可见文字
  function setBtnBusyIcon(btn, busy, busyLabel) {
    if (!btn) return
    const icons = window.__sbIcons
    if (busy) {
      if (!btn.dataset.idleHtml) btn.dataset.idleHtml = btn.innerHTML
      btn.dataset.idleLabel = btn.getAttribute('aria-label') || ''
      btn.dataset.idleTip = btn.getAttribute('data-tip') || ''
      if (icons) btn.innerHTML = `<span class="ico">${icons.svgHtml('loader', 16)}</span>`
      if (busyLabel) {
        btn.setAttribute('aria-label', busyLabel)
        btn.setAttribute('data-tip', busyLabel)
        btn.setAttribute('title', busyLabel)
      }
    } else {
      if (btn.dataset.idleHtml) { btn.innerHTML = btn.dataset.idleHtml; delete btn.dataset.idleHtml }
      if (btn.dataset.idleLabel) { btn.setAttribute('aria-label', btn.dataset.idleLabel); delete btn.dataset.idleLabel }
      if (btn.dataset.idleTip) { btn.setAttribute('data-tip', btn.dataset.idleTip); delete btn.dataset.idleTip }
      const idleTip = btn.getAttribute('data-tip') || ''
      if (idleTip) btn.setAttribute('title', idleTip)
    }
  }

  function swapIconBtn(btn, icon, label, size) {
    if (!btn) return
    const icons = window.__sbIcons
    if (icons) btn.innerHTML = `<span class="ico">${icons.svgHtml(icon, Number(size) || 14)}</span>`
    if (label) {
      btn.setAttribute('aria-label', label)
      btn.setAttribute('data-tip', label)
      btn.setAttribute('title', label)
    }
  }

  let _tipTimer = 0
  let _tipTarget = null

  function ensureTipLayer() {
    let layer = document.getElementById('sb-tooltip')
    if (!layer) {
      layer = document.createElement('div')
      layer.id = 'sb-tooltip'
      layer.className = 'sb-tooltip'
      layer.setAttribute('role', 'tooltip')
      layer.hidden = true
      document.body.appendChild(layer)
    }
    return layer
  }

  function hideGlobalTip() {
    if (_tipTimer) { clearTimeout(_tipTimer); _tipTimer = 0 }
    _tipTarget = null
    const layer = document.getElementById('sb-tooltip')
    if (layer) { layer.hidden = true; layer.classList.remove('show'); layer.textContent = '' }
  }

  function placeGlobalTip(target, text) {
    const layer = ensureTipLayer()
    layer.textContent = text
    layer.hidden = false
    layer.classList.remove('show')
    const rect = target.getBoundingClientRect()
    const lw = layer.offsetWidth
    const lh = layer.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = rect.left + rect.width / 2 - lw / 2
    left = Math.max(8, Math.min(left, vw - lw - 8))
    let top = rect.top - lh - 8
    let placement = 'top'
    if (top < 8) { top = rect.bottom + 8; placement = 'bottom' }
    if (top + lh > vh - 8) top = Math.max(8, vh - lh - 8)
    layer.style.left = `${Math.round(left)}px`
    layer.style.top = `${Math.round(top)}px`
    layer.dataset.placement = placement
    requestAnimationFrame(() => { try { layer.classList.add('show') } catch {} })
  }

  function showGlobalTip(target) {
    if (!target) return
    const text = target.getAttribute('data-tip') || ''
    if (!text) return
    if (_tipTarget === target && !document.getElementById('sb-tooltip').hidden) return
    _tipTarget = target
    placeGlobalTip(target, text)
  }

  function initGlobalTooltips() {
    ensureTipLayer()
    document.addEventListener('mouseover', (event) => {
      const target = event.target && event.target.closest ? event.target.closest('[data-tip]') : null
      if (!target) return
      if (event.relatedTarget && target.contains(event.relatedTarget)) return
      if (_tipTimer) clearTimeout(_tipTimer)
      _tipTimer = setTimeout(() => { _tipTimer = 0; showGlobalTip(target) }, 280)
    })
    document.addEventListener('mouseout', (event) => {
      const target = event.target && event.target.closest ? event.target.closest('[data-tip]') : null
      if (!target) return
      if (event.relatedTarget && target.contains(event.relatedTarget)) return
      hideGlobalTip()
    })
    document.addEventListener('focusin', (event) => {
      const target = event.target && event.target.closest ? event.target.closest('[data-tip]') : null
      if (target) { if (_tipTimer) { clearTimeout(_tipTimer); _tipTimer = 0 } showGlobalTip(target) }
    })
    document.addEventListener('focusout', (event) => {
      const target = event.target && event.target.closest ? event.target.closest('[data-tip]') : null
      if (target) hideGlobalTip()
    })
    document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideGlobalTip() }, true)
    document.addEventListener('click', () => hideGlobalTip(), true)
    window.addEventListener('scroll', () => hideGlobalTip(), true)
    window.addEventListener('resize', () => hideGlobalTip())
    window.addEventListener('blur', () => hideGlobalTip())
  }

  /* ---------- 主题（不变式 8：localStorage['sb.theme']） ---------- */

  function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark'
    // 默认深色：<html> 不带 data-theme；浅色才写 data-theme="light"
    if (next === 'light') document.documentElement.setAttribute('data-theme', 'light')
    else document.documentElement.removeAttribute('data-theme')
    try { localStorage.setItem(THEME_KEY, next) } catch {}
    const ico = $('#theme-ico')
    const label = $('#theme-label')
    const btn = $('#btn-theme')
    const icons = window.__sbIcons
    if (ico) ico.innerHTML = icons ? icons.svgHtml(next === 'light' ? 'sun' : 'moon', 16) : ''
    if (label) label.textContent = next === 'light' ? '浅色' : '深色'
    if (btn) {
      const tip = next === 'light' ? '切换到深色主题' : '切换到浅色主题'
      btn.title = tip
      btn.setAttribute('aria-label', tip)
      btn.setAttribute('data-tip', tip)
    }
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
    applyTheme(current === 'light' ? 'dark' : 'light')
  }

  // Bug47：统一封装打开目录/文件并检查返回值，失败给出可见提示与可复制路径
  async function openFolderSafely(dir, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const label = o.label || '文件夹'
    const target = String(dir || '')
    if (!target || !api || !api.shell || typeof api.shell.openPath !== 'function') {
      toast(`无法打开${label}，请手动前往：${target || '（未知路径）'}`, { kind: 'warn' })
      return { ok: false, error: 'open-unavailable' }
    }
    try {
      const res = await api.shell.openPath(target)
      if (!res || res.ok === false) {
        const reason = res && res.error ? String(res.error) : '系统拒绝打开'
        toast(`无法打开${label}，请手动前往：${target}（${reason}）`, { kind: 'warn' })
        return res || { ok: false, error: reason }
      }
      return res
    } catch (err) {
      const reason = err && err.message ? err.message : String(err)
      toast(`无法打开${label}，请手动前往：${target}（${reason}）`, { kind: 'warn' })
      return { ok: false, error: reason }
    }
  }

  function initTheme() {
    let saved = 'dark'
    try { saved = localStorage.getItem(THEME_KEY) || 'dark' } catch {}
    applyTheme(saved === 'light' ? 'light' : 'dark')
    const btn = $('#btn-theme')
    if (!btn) return
    btn.addEventListener('click', toggleTheme)
  }

  /* ---------- 侧栏收起 / 展开（§1.4.4 / §1.7.1） ---------- */

  function setSidebarCollapsed(collapsed, persist) {
    // 设置抽屉打开期间一律拒绝收起（含 Ctrl+B）
    if (collapsed && document.body.classList.contains('settings-drawer')) return false
    document.body.classList.toggle('side-collapsed', collapsed)
    const showBtn = $('#btn-side-show')
    const hideBtn = $('#btn-side-hide')
    if (showBtn) {
      showBtn.hidden = !collapsed
      showBtn.setAttribute('aria-expanded', String(!collapsed))
    }
    if (hideBtn) hideBtn.setAttribute('aria-expanded', String(!collapsed))
    if (persist !== false) {
      // sb.side-collapsed 只写不读（006 不变式 8）
      try { localStorage.setItem(SIDE_KEY, collapsed ? '1' : '0') } catch {}
    }
    return true
  }

  function initSidebar() {
    // 启动固定为展开态，不读取 sb.side-collapsed
    setSidebarCollapsed(false, false)
    const hideBtn = $('#btn-side-hide')
    const showBtn = $('#btn-side-show')
    if (hideBtn) {
      hideBtn.addEventListener('click', () => {
        if (document.body.classList.contains('settings-drawer')) {
          // 设置打开时 #btn-side-hide 是「退出设置」按钮
          tryLeaveSettings(() => closeDrawerModal('modal-settings'))
          return
        }
        setSidebarCollapsed(true)
      })
    }
    if (showBtn) showBtn.addEventListener('click', () => setSidebarCollapsed(false))
    document.addEventListener('keydown', (event) => {
      if (imeBusy(event)) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (String(event.key).toLowerCase() !== 'b') return
      event.preventDefault()
      setSidebarCollapsed(!document.body.classList.contains('side-collapsed'))
      markManualSideToggle()
    })
  }

  /* ---------- 010 §1.17.3 面积 <50% 自动收起侧栏 ---------- */

  const AUTO_COLLAPSE_RATIO = 0.50
  let __autoCollapseArmed = true
  let __lastAutoState = null

  function setSideCollapsed(collapsed, persist) {
    return setSidebarCollapsed(collapsed, persist)
  }

  function autoCollapseDipMetrics(st) {
    const b = st.bounds || {}
    const sw = Number(st.screenWork && st.screenWork.w) || 0
    const sh = Number(st.screenWork && st.screenWork.h) || 0
    const scale = Number(st.screenWork && st.screenWork.scale) > 0 ? Number(st.screenWork.scale) : 1
    // 第101轮（N54）：与渲染一致的 DIP 尺寸比较。
    // 渲染层 window.innerWidth/innerHeight 与 screen.availWidth/Height 都是 CSS 像素（DIP），
    // 主进程 bounds/screenWork 在部分系统缩放（125%/150%/175%）下可能差一个设备像素比，
    // 曾把 1100×790 误判为 small。优先取渲染层 DIP 值；取不到时才退回主进程尺寸并按 scale 归一。
    const iw = Number(window.innerWidth) || 0
    const ih = Number(window.innerHeight) || 0
    const scr = window.screen || {}
    const aw = Number(scr.availWidth) || 0
    const ah = Number(scr.availHeight) || 0
    if (iw > 0 && ih > 0 && aw > 0 && ah > 0) {
      return { ww: iw, wh: ih, cw: aw, ch: ah, src: 'dip', bounds: b, screenWork: { w: sw, h: sh, scale } }
    }
    const bw = Number(b.width) || 0
    const bh = Number(b.height) || 0
    if (!bw || !bh || !sw || !sh) return null
    // 兜底：若主进程 screenWork 明显是物理像素（scale>1 且远大于视口），先归一到 DIP
    const norm = scale > 1 && iw > 0 && sw > iw * 1.4 ? scale : 1
    return { ww: bw, wh: bh, cw: sw / norm, ch: sh / norm, src: 'bounds', bounds: b, screenWork: { w: sw, h: sh, scale } }
  }

  async function autoCollapseBySize() {
    let st = null
    try {
      if (!api || typeof api.windowState !== 'function') return
      st = await api.windowState()
    } catch {
      return
    }
    if (!st || !st.exists || !st.bounds || !st.screenWork) return
    const m = autoCollapseDipMetrics(st)
    if (!m || !m.ww || !m.wh || !m.cw || !m.ch) return
    const ratio = (m.ww * m.wh) / (m.cw * m.ch)
    const small = ratio < AUTO_COLLAPSE_RATIO
    const stateName = small ? 'small' : 'large'
    if (stateName === __lastAutoState) return
    __lastAutoState = stateName
    try {
      uiLog(`[ui] autoCollapse state=${stateName} ratio=${ratio.toFixed(3)} dip=${m.ww}x${m.wh} screenDip=${m.cw}x${m.ch} src=${m.src} bounds=${m.bounds.width}x${m.bounds.height} screen=${m.screenWork.w}x${m.screenWork.h} scale=${m.screenWork.scale} armed=${__autoCollapseArmed}`)
    } catch {}
    if (small && __autoCollapseArmed) {
      setSideCollapsed(true, false)
    } else if (!small) {
      __autoCollapseArmed = true
      setSideCollapsed(false, false)
    }
  }

  function markManualSideToggle() {
    const collapsed = document.body.classList.contains('side-collapsed')
    if (!collapsed) {
      __autoCollapseArmed = false
    } else if (__lastAutoState === 'small') {
      __autoCollapseArmed = true
    }
  }

  window.__sbAutoCollapseBySize = autoCollapseBySize
  window.__sbMarkManualSideToggle = markManualSideToggle

  /* ---------- 版本号 ---------- */

  function uiLog(text) {
    try {
      if (api && typeof api.log === 'function') api.log(text)
    } catch {}
  }

  async function initVersion() {
    if (!api || typeof api.info !== 'function') return
    try {
      const info = await api.info()
      const version = String((info && info.version) || '').replace(/^v/i, '')
      if (info && info.productName) document.title = info.productName
      const verEl = $('#side-ver')
      if (!verEl || !version) return
      verEl.textContent = `v${version}`

      let seen = ''
      try { seen = localStorage.getItem(SEEN_VER_KEY) || '' } catch {}
      if (seen && seen !== version) {
        verEl.classList.add('updating')
        verEl.title = `已更新到 v${version}（上次 v${seen}）`
        setTimeout(() => verEl.classList.remove('updating'), 2600)
        uiLog(`[ui] 版本号 v${version}（已从 v${seen} 更新）`)
      } else {
        verEl.title = `应用版本 v${version}`
        uiLog(`[ui] 版本号 v${version}`)
      }
      try { localStorage.setItem(SEEN_VER_KEY, version) } catch {}
    } catch (err) {
      console.error('[init] 获取应用信息失败', err)
    }
  }


  /* ---------- v1.17.0 应用自动更新 UI（对应 ipc/updater.js；不硬编码版本号，全部读运行时状态） ---------- */

  let _updaterState = null
  let _updaterManualBusy = false
  let _updaterReleaseBtn = null

  function updaterReleaseButton() {
    const box = document.getElementById('update-hint')
    if (!box) return null
    if (!_updaterReleaseBtn) {
      const b = el('button', 'btn', '打开发布页手动下载')
      b.type = 'button'
      b.id = 'btn-open-release'
      b.style.marginLeft = '8px'
      b.addEventListener('click', async () => {
        try {
          if (api && api.updater && typeof api.updater.openReleasePage === 'function') await api.updater.openReleasePage()
        } catch (err) { toast('打开失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' }) }
      })
      _updaterReleaseBtn = b
    }
    return _updaterReleaseBtn
  }

  function setUpdaterHint(text, showRelease) {
    const box = document.getElementById('update-hint')
    if (!box) return
    box.textContent = text || ''
    if (showRelease) {
      const b = updaterReleaseButton()
      if (b) box.appendChild(b)
    }
  }

  function renderUpdaterState(st) {
    _updaterState = st || _updaterState || null
    const statusEl = document.getElementById('update-status')
    const actions = document.getElementById('update-actions')
    const btnCheck = document.getElementById('btn-check-update')
    if (!statusEl) return
    const s = _updaterState || {}
    const cur = String(s.currentVersion || '')
    const next = String(s.availableVersion || '')
    const status = String(s.status || 'idle')
    const percent = s.progress && Number.isFinite(Number(s.progress.percent)) ? Math.max(0, Math.min(100, Math.round(Number(s.progress.percent)))) : 0
    let text = ''
    let hint = ''
    let showActions = false
    let showRelease = false
    let checkBusy = false
    if (status === 'checking') {
      text = '正在检查更新…'
      checkBusy = true
    } else if (status === 'available' || status === 'downloading') {
      text = '发现新版本' + (next ? ' v' + next : '') + '，正在下载 ' + percent + '%'
      hint = '下载完成后会弹窗询问是否立即重启安装'
      checkBusy = true
    } else if (status === 'downloaded') {
      text = '新版本' + (next ? ' v' + next : '') + ' 已下载完成'
      if (s.snoozedVersion) hint = '已选择稍后：下次退出应用时会自动安装'
      showActions = true
    } else if (status === 'installing') {
      text = '正在重启并安装更新…'
      checkBusy = true
    } else if (status === 'error') {
      text = String(s.error || '检查更新失败')
      hint = '可稍后重试，或打开发布页手动下载安装包'
      showRelease = true
    } else if (status === 'not-available') {
      text = '已是最新版本' + (cur ? ' v' + cur : '')
    } else if (status === 'disabled' || !s.enabled) {
      text = '当前版本' + (cur ? ' v' + cur : '') + ' · 开发环境不启用自动更新'
    } else {
      text = '当前版本' + (cur ? ' v' + cur : '')
    }
    statusEl.textContent = text
    if (actions) actions.hidden = !showActions
    if (btnCheck) btnCheck.disabled = checkBusy || _updaterManualBusy
    setUpdaterHint(hint, showRelease)
  }

  function initUpdaterUi() {
    if (!api || !api.updater) return
    const btnCheck = document.getElementById('btn-check-update')
    const btnInstall = document.getElementById('btn-install-update')
    const btnSnooze = document.getElementById('btn-snooze-update')
    if (btnCheck) {
      btnCheck.addEventListener('click', async () => {
        if (_updaterManualBusy) return
        _updaterManualBusy = true
        renderUpdaterState(_updaterState)
        try {
          const res = await api.updater.check()
          if (res && res.ok === false && res.status !== 'checking' && res.status !== 'downloading' && res.status !== 'downloaded') {
            toast(String(res.error || '检查更新失败'), { kind: 'warn' })
          } else if (res && res.status === 'not-available') {
            toast('已是最新版本')
          }
        } catch (err) {
          toast('检查更新失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' })
        } finally {
          _updaterManualBusy = false
          try { const st = await api.updater.state(); if (st) renderUpdaterState(st) } catch {}
        }
      })
    }
    if (btnInstall) {
      btnInstall.addEventListener('click', async () => {
        try {
          const res = await api.updater.install()
          if (res && res.ok === false) toast(String(res.error || '启动安装失败'), { kind: 'warn' })
        } catch (err) {
          toast('启动安装失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' })
        }
      })
    }
    if (btnSnooze) {
      btnSnooze.addEventListener('click', async () => {
        try {
          const res = await api.updater.snooze()
          if (res && res.ok === false) toast(String(res.error || '操作失败'), { kind: 'warn' })
          else toast('将在下次退出应用时自动安装更新')
        } catch (err) {
          toast('操作失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' })
        }
      })
    }
    try {
      if (typeof api.updater.onStatus === 'function') api.updater.onStatus((st) => renderUpdaterState(st))
    } catch {}
    api.updater.state().then((st) => {
      if (st && st.enabled !== undefined) renderUpdaterState(st)
      else {
        // 兜底：未启用/无状态时显示当前版本
        api.info().then((info) => renderUpdaterState({ enabled: false, status: 'disabled', currentVersion: String((info && info.version) || '') })).catch(() => {})
      }
    }).catch(() => {})
  }

  /* ---------- IME 守卫（Esc 等键盘处理共用） ---------- */

  const IME_GUARD_MS = 500
  let composing = false
  let lastCompositionEnd = 0
  let lastCompositionTarget = null

  document.addEventListener('compositionstart', (event) => {
    composing = true
    lastCompositionTarget = event.target
  }, true)
  document.addEventListener('compositionend', (event) => {
    composing = false
    lastCompositionEnd = Date.now()
    lastCompositionTarget = event.target
  }, true)

  function imeBusy(event) {
    return composing || event.isComposing || event.keyCode === 229 || (Date.now() - lastCompositionEnd < IME_GUARD_MS)
  }

  function imeJustEnded(target) {
    return Date.now() - lastCompositionEnd < IME_GUARD_MS && target === lastCompositionTarget
  }

  /* ---------- 不变式 4：真实进度（只增不减、越界钳制、绝不 setInterval 自增） ---------- */

  // 进度条只由真实进度驱动：只前进不后退、越界钳制到 [0,1]；绝不自己 setInterval 递增。
  function applyRealProgress(fillEl, ratio) {
    if (!fillEl) return 0
    const next = Number(ratio)
    if (!Number.isFinite(next)) return Number(fillEl.dataset.progress || 0)
    const clamped = Math.max(0, Math.min(1, next))
    const prev = Number(fillEl.dataset.progress || 0)
    if (clamped <= prev) return prev
    fillEl.dataset.progress = String(clamped)
    fillEl.style.width = `${(clamped * 100).toFixed(1)}%`
    return clamped
  }
  window.__sbApplyRealProgress = applyRealProgress

  /* ---------- 弹层系统（008 §1.6 / §1.7） ---------- */

  const MODAL_IDS = [
    'modal-settings',
    'modal-record',
    'modal-media',
    'modal-expert',
    'modal-del-chat',
    'modal-unsaved',
    'modal-setup',
    'mask-perf',
    'modal-projects',
    'modal-artifact',
    'modal-templates',
    'modal-profile',
  ]

  let _settingsOpen = false
  let _settingsSideX = 0
  let _settingsSideAnim = null
  let _settingsPanelAnim = null
  let _settingsSnap = null
  let _settingsExtSnap = null
  let _pendingLeave = null
  let _expertCloseAnim = null
  let _expertCloseTimer = 0

  /* ---------- B03 设置中心（018/019）：模型模式 / 扩展样式 / 模型清单 / 模型测试 ---------- */

  const EXT_COLOR_VALID = ['accent', 'violet', 'red', 'green']
  const EXT_FONT_VALID = ['same', 'sans', 'serif', 'kai']
  const EXT_SIZE_VALID = ['same', 'bigger', 'smaller']
  const EXT_FONT_STACKS = {
    same: '',
    sans: '"Microsoft YaHei", "PingFang SC", "Helvetica Neue", Arial, sans-serif',
    serif: 'SimSun, "Songti SC", "Noto Serif CJK SC", Georgia, serif',
    kai: 'KaiTi, "Kaiti SC", STKaiti, "AR PL UKai CN", serif',
  }
  const EXT_SIZE_SCALE = { same: 1, bigger: 1.25, smaller: 0.85 }
  const SPEED_LABELS = { performance: '性能优先', balanced: '平衡模式', quiet: '静音模式' }
  const EXT_COLOR_VARS = {
    accent: 'var(--accent-text)',
    violet: 'var(--ext-violet)',
    red: 'var(--ext-red)',
    green: 'var(--ext-green)',
  }
  const probeState = { provider: null, models: [], caps: [], keySig: '', busy: false, timer: 0 }
  let _modelCaps = []
  let __builtinModel = ''
  let __builtinSystemPrompt = null

  const SPECIAL_MODEL_RE = /image|tts|asr|speech|audio|voice|cosy|sovits|vits|embedding|rerank|ocr|livetranslate|realtime|omni|video|wan2|z-image|gui-plus|mt-|mt$|deep-research|deep-search|character|coder|math|translate|ling-3\.1/i
  const VISION_RE = /(?:-|^)vl(?:-|$)|vision|multimodal|omni|(?:^|-)4o(?:-|$)|gemini|claude-3|claude-4|gpt-4o/i
  const VISION_KEEP_RE = /vl|vision|4v|4o|omni|video|ocr|cogvlm|llava|minicpm-v|internvl/i
  const MODEL_DATE_RE = /-\d{6,}|-\d{4}-\d{2}/
  const MODEL_SMALL_RE = /(?:^|[-_.])(?:0\.5|1\.5|1\.8|2|3|4|7|8|9|14)b(?:[-_.]|$)/i
  const GEN_MODEL_IDS = ['set-model', 'set-model-2', 'set-model-3']

  function extColorKey(value) {
    const v = String(value === undefined || value === null ? '' : value)
    return EXT_COLOR_VALID.includes(v) ? v : 'accent'
  }

  function extFontKey(value) {
    const v = String(value === undefined || value === null ? '' : value)
    return EXT_FONT_VALID.includes(v) ? v : 'same'
  }

  function extSizeKey(value) {
    const v = String(value === undefined || value === null ? '' : value)
    return EXT_SIZE_VALID.includes(v) ? v : 'same'
  }

  function extFontStyle(key) {
    return EXT_FONT_STACKS[key] || ''
  }

  function keySig(key) {
    const s = String(key || '')
    return `${s.length}:${s.slice(0, 6)}:${s.slice(-4)}`
  }

  function modelVal(id) {
    const node = document.getElementById(id)
    return node && typeof node.value === 'string' ? node.value.trim() : ''
  }

  function modelUsefulness(id) {
    const t = String(id === undefined || id === null ? '' : id).trim()
    if (!t) return 'unknown'
    if (SPECIAL_MODEL_RE.test(t)) return 'special'
    if (/qwen|glm|kimi|deepseek|gpt|claude|moonshot|doubao|minimax|step|ling/i.test(t)) return 'chat'
    return 'unknown'
  }

  function prefRank(id) {
    const list = probeState.provider && Array.isArray(probeState.provider.models) ? probeState.provider.models : []
    const i = list.indexOf(id)
    return i < 0 ? 999 : i
  }

  function matchRank(id, typed) {
    if (!typed) return 0
    const t = String(id).toLowerCase()
    if (t.startsWith(typed)) return 0
    const at = t.indexOf(typed)
    if (at > 0 && /^[ \t_./-]/.test(t.charAt(at - 1))) return 1
    return 2
  }

  function modelTier(id, isVision, visionUnknownSet) {
    if (isVision) {
      if (visionUnknownSet && visionUnknownSet.has(id) && !/realtime/i.test(id)) return 6
      if (/realtime/i.test(id)) return 8
      if (VISION_RE.test(id)) return 0
      if (modelUsefulness(id) === 'special') return 9
      return 5
    }
    if (modelUsefulness(id) === 'special') return 9
    if (prefRank(id) < 999) return 0
    if (MODEL_DATE_RE.test(id)) return 3
    if (MODEL_SMALL_RE.test(id)) return 4
    return 1
  }

  // 第103轮：单模型形态（主模型 + 备用 1/2），旧 modelMode/advModels 不再参与任何选择
  function effectiveChatModels(sIn) {
    const s = sIn && typeof sIn === 'object' ? sIn : {}
    const primary = String(s.model || '').trim() || String(__builtinModel || '').trim()
    const model2 = String(s.model2 || '').trim()
    const model3 = String(s.model3 || '').trim()
    return { primary, model2, model3 }
  }

  function applyExtStyleVars() {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : null
    const colorKey = extColorKey(s && s.extColor !== undefined ? s.extColor : (fieldValue('set-ext-color') || 'accent'))
    const fontKey = extFontKey(s && s.extFont !== undefined ? s.extFont : fieldValue('set-ext-font'))
    const sizeKey = extSizeKey(s && s.extFontSize !== undefined ? s.extFontSize : fieldValue('set-ext-fontsize'))
    const root = document.documentElement.style
    root.setProperty('--ext-color', EXT_COLOR_VARS[colorKey] || 'var(--warn)')
    if (fontKey === 'same') root.removeProperty('--ext-font-family')
    else root.setProperty('--ext-font-family', extFontStyle(fontKey))
    root.setProperty('--ext-font-scale', String(EXT_SIZE_SCALE[sizeKey] || 1))
  }

  function isModalOpen(id) {
    const mask = document.getElementById(id)
    return !!(mask && !mask.hidden)
  }

  // 不变式 3：遮罩与抽屉互斥靠 body 类，开关面板时必须同步
  function syncPanelBodyClasses() {
    const hasDrawer = MODAL_IDS.some((id) => {
      const mask = document.getElementById(id)
      return !!(mask && !mask.hidden && mask.hasAttribute('data-drawer'))
    })
    document.body.classList.toggle('sidepanel', hasDrawer)
    document.body.classList.toggle('settings-drawer', isModalOpen('modal-settings'))
    const review = document.getElementById('expert-review')
    const inReview = isModalOpen('modal-expert') && !!review && !review.hidden
    document.body.classList.toggle('review-in-expert', inReview)
  }

  /* ---------- 功能页面 UI 进退场动效（v1.15.3 补强） ---------- */
  const _uiMotion = { pageToken: 0, paneToken: 0, modalToken: new WeakMap() }
  function uiReduceMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }
  function uiCancelAnims(el) {
    if (!el) return
    const list = el.__sbUiAnims || []
    for (const a of list) { try { a.cancel() } catch {} }
    el.__sbUiAnims = []
  }
  function uiClearMotion(el) {
    if (!el) return
    uiCancelAnims(el)
    try { el.style.opacity = ''; el.style.transform = '' } catch {}
  }
  // 取消元素上的 WAAPI 动画（非 CSS 动画）；closeDrawerModal/_settingsPanelAnim/_expertCloseAnim 等 fill:'forwards' 动画若漏 cancel，
  // 会把面板永久固定在 translateX(±100%) 视口外，导致第二次打开「看不到页面」——第104轮（§13）统一清理。
  function uiCancelWaapi(el) {
    if (!el || typeof el.getAnimations !== 'function') return
    try {
      for (const a of el.getAnimations()) {
        if (a && !a.animationName) { try { a.cancel() } catch {} }
      }
    } catch {}
  }
  function uiRunAnim(el, keyframes, opts, autoCancel) {
    if (!el || typeof el.animate !== 'function') return null
    try {
      const a = el.animate(keyframes, opts)
      if (!el.__sbUiAnims) el.__sbUiAnims = []
      el.__sbUiAnims.push(a)
      const done = () => {
        if (autoCancel === false) return // 第103轮（§3/§4）：fill:'forwards' 动画即使已 finished 也保留在册，交由 uiClearMotion 统一 cancel，
        // 否则旧退场动画（opacity→0 forwards）会残留并在下次打开时把遮罩/面板压成透明（第二次不弹出确认框 / 卡死根因）。
        el.__sbUiAnims = (el.__sbUiAnims || []).filter((x) => x !== a)
        try { a.cancel() } catch {}
      }
      a.finished.then(done).catch(done)
      return a
    } catch { return null }
  }
  function uiCancelCssAnims(el) {
    if (!el || typeof el.getAnimations !== 'function') return
    try {
      for (const a of el.getAnimations()) {
        if (a && a.constructor && /Animation$/.test(a.constructor.name) && a.animationName) { try { a.cancel() } catch {} }
      }
    } catch {}
  }
  const UI_BLOCK_CONTAINERS = new Set(['modal-body', 'expert-run', 'expert-review', 'expert-book', 'expert-form', 'outline-pick', 'outline-tools', 'book-head', 'book-search-panel', 'book-shelf-panel', 'art-blocks', 'tab-pane', 'proj-detail', 'project-page', 'project-page-chats', 'record-list', 'modal'])
  function uiCollectBlocks(root, skip) {
    const out = []
    if (!root) return out
    const skipSet = skip instanceof Set ? skip : new Set(Array.isArray(skip) ? skip : [])
    const walk = (el) => {
      for (const child of Array.from(el.children || [])) {
        if (!child || child.hidden || child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.classList.contains('expert-swap-ghost')) continue
        if (skipSet.has(child) || skipSet.has(child.id)) continue
        const cs = getComputedStyle(child)
        if (cs.display === 'none' || cs.visibility === 'hidden') continue
        const r = child.getBoundingClientRect()
        if (r.width < 2 || r.height < 2) continue
        const isContainer = Array.from(child.classList || []).some((c) => UI_BLOCK_CONTAINERS.has(c)) ||
          child.id === 'art-root' || child.id === 'proj-root' || /-root$/.test(child.id || '') || child.id === 'expert-pick' || child.id === 'expert-source-bar'
        if (isContainer) { walk(child); continue }
        out.push(child)
        if (out.length >= 40) return
      }
    }
    walk(root)
    return out.slice(0, 40)
  }
  function uiStaggerIn(root, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    if (!root || uiReduceMotion() || o.animate === false) return 0
    const blocks = uiCollectBlocks(root, o.skip)
    let i = 0
    for (const el of blocks) {
      uiClearMotion(el)
      const delay = Math.min(i * 18, 160)
      uiRunAnim(el, [
        { opacity: 0, transform: 'translateY(10px) scale(.985)' },
        { opacity: 1, transform: 'none' },
      ], { duration: 240, delay, easing: 'cubic-bezier(0.22,1,0.36,1)', fill: 'backwards' })
      i++
    }
    return blocks.length
  }
  async function uiStaggerOut(root, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    if (!root || uiReduceMotion() || o.animate === false) return
    const blocks = uiCollectBlocks(root, o.skip)
    if (!blocks.length) return
    const dur = Math.max(60, Number(o.duration) || 110)
    const maxDelay = Math.max(0, Number(o.maxDelay) || 50)
    const step = blocks.length > 1 ? Math.min(10, maxDelay / (blocks.length - 1)) : 0
    const anims = []
    blocks.forEach((el, i) => {
      uiCancelAnims(el)
      try { el.style.opacity = ''; el.style.transform = '' } catch {}
      const a = uiRunAnim(el, [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateY(-6px) scale(.99)' },
      ], { duration: dur, delay: i * step, easing: 'cubic-bezier(0.4,0,1,1)', fill: 'forwards' }, false)
      if (a) anims.push(a)
    })
    if (!anims.length) return
    await Promise.race([
      Promise.all(anims.map((a) => a.finished.catch(() => {}))),
      new Promise((resolve) => setTimeout(resolve, dur + maxDelay + 70)),
    ])
    for (const a of anims) { try { a.cancel() } catch {} }
    for (const el of blocks) { try { el.style.opacity = ''; el.style.transform = '' } catch {} }
  }
  function uiMaskPanel(mask) {
    return mask ? (mask.querySelector('.modal') || mask) : null
  }
  function uiEnterMask(mask) {
    if (!mask) return
    const panel = uiMaskPanel(mask)
    if (!panel) return
    const token = (Number(_uiMotion.modalToken.get(mask)) || 0) + 1
    _uiMotion.modalToken.set(mask, token)
    try { delete mask.dataset.closing } catch {}
    uiClearMotion(mask)
    if (panel !== mask) uiClearMotion(panel)
    if (uiReduceMotion()) return
    // v1.17.2（黑框 bug）：抽屉类弹层（设置 / 学习工具 data-drawer）不再先给整屏遮罩做 opacity 渐入或子块错落，
    // 遮罩背景本身为透明（CSS：body.sidepanel .modal-mask[data-drawer]），只让面板自己的滑入动画播放，
    // 避免「先出现一整块黑色遮罩、后侧边栏/面板才滑出来」。普通居中弹窗保持原有渐入。
    if (mask.hasAttribute('data-drawer')) {
      try { mask.style.background = '' } catch {}
      return
    }
    uiRunAnim(mask, [{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' })
    uiStaggerIn(panel)
  }
  function uiLeaveMask(mask, onDone) {
    if (!mask) { if (typeof onDone === 'function') onDone(); return }
    const token = (Number(_uiMotion.modalToken.get(mask)) || 0) + 1
    _uiMotion.modalToken.set(mask, token)
    // 第103轮（§3 卡死）：退场期间立即不拦截点击，避免透明全屏遮罩吞掉所有操作
    try { mask.dataset.closing = '1' } catch {}
    let finished = false
    let maskAnim = null
    let panelAnim = null
    const finish = () => {
      if (finished) return
      finished = true
      // 无论 token 是否被新的打开流程覆盖，都必须清掉本流程留下的内联样式/动画；
      // 若 token 已变化说明弹窗被重新打开，不得再隐藏它，但要把本流程的退场动画取消。
      if (Number(_uiMotion.modalToken.get(mask)) !== token) {
        try { if (maskAnim) maskAnim.cancel() } catch {}
        try { if (panelAnim) panelAnim.cancel() } catch {}
        return
      }
      try { delete mask.dataset.closing } catch {}
      try { if (maskAnim) maskAnim.cancel() } catch {}
      try { if (panelAnim) panelAnim.cancel() } catch {}
      uiClearMotion(mask)
      const p = uiMaskPanel(mask)
      if (p && p !== mask) uiClearMotion(p)
      try { mask.style.pointerEvents = '' } catch {}
      if (typeof onDone === 'function') onDone()
    }
    if (mask.hidden || uiReduceMotion()) { finish(); return }
    const panel = uiMaskPanel(mask)
    if (panel && panel !== mask) uiCancelCssAnims(panel)
    const blocksOut = panel ? uiStaggerOut(panel, { duration: 110, maxDelay: 45 }) : Promise.resolve()
    if (panel && panel !== mask) panelAnim = uiRunAnim(panel, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.985)' }], { duration: 140, easing: 'ease-in', fill: 'forwards' }, false)
    maskAnim = uiRunAnim(mask, [{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'ease-in', fill: 'forwards' }, false)
    Promise.race([blocksOut, new Promise((r) => setTimeout(r, 180))]).then(() => {
      setTimeout(finish, 20)
    })
    // 兜底：任何异常分支最迟 420ms 收尾，绝不留下透明遮罩
    setTimeout(finish, 420)
  }
  async function uiSwapPanels(oldEl, newEl, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    if (!newEl) return
    const token = ++_uiMotion.paneToken
    if (oldEl === newEl) { uiStaggerIn(newEl, o); return }
    if (!uiReduceMotion()) {
      if (oldEl && !oldEl.hidden) {
        oldEl.classList.add('ui-pane-leaving')
        await Promise.race([uiStaggerOut(oldEl, { duration: 100, maxDelay: 30 }), new Promise((r) => setTimeout(r, 130))])
        oldEl.classList.remove('ui-pane-leaving')
        if (token !== _uiMotion.paneToken) return
        oldEl.hidden = true
      }
      newEl.hidden = false
      uiStaggerIn(newEl, o)
    } else {
      if (oldEl) oldEl.hidden = true
      newEl.hidden = false
    }
  }
  function uiAnimateDetailsOpen(details) {
    if (!details || !details.open || uiReduceMotion()) return
    const now = Date.now()
    if (details.__uiOpenAt && now - details.__uiOpenAt < 80) return
    details.__uiOpenAt = now
    const kids = Array.from(details.children).filter((c) => c.tagName !== 'SUMMARY')
    kids.forEach((k, i) => {
      if (!k || k.hidden) return
      const cs = getComputedStyle(k)
      if (cs.display === 'none') return
      uiClearMotion(k)
      uiRunAnim(k, [{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, delay: Math.min(i * 18, 90), easing: 'cubic-bezier(0.22,1,0.36,1)', fill: 'backwards' })
    })
  }
  let _uiMotionGlobalBound = false
  function initUiMotionGlobal() {
    if (_uiMotionGlobalBound) return
    _uiMotionGlobalBound = true
    document.addEventListener('click', (ev) => {
      const summary = ev.target && ev.target.closest ? ev.target.closest('summary') : null
      if (!summary) return
      const details = summary.parentElement
      if (!details || details.tagName !== 'DETAILS') return
      if (!details.open) {
        setTimeout(() => { if (details.open) uiAnimateDetailsOpen(details) }, 0)
        return
      }
      if (details.dataset.uiClosing === '1') { ev.preventDefault(); return }
      if (uiReduceMotion()) return
      ev.preventDefault()
      details.dataset.uiClosing = '1'
      const kids = Array.from(details.children).filter((c) => c.tagName !== 'SUMMARY')
      const anims = []
      kids.forEach((k, i) => {
        if (!k || k.hidden) return
        uiCancelAnims(k)
        const a = uiRunAnim(k, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-4px)' }], { duration: 110, delay: i * 10, easing: 'ease-in', fill: 'forwards' }, false)
        if (a) anims.push(a)
      })
      const finish = () => {
        for (const a of anims) { try { a.cancel() } catch {} }
        kids.forEach((k) => { try { k.style.opacity = ''; k.style.transform = '' } catch {} })
        delete details.dataset.uiClosing
        details.open = false
      }
      Promise.race([Promise.all(anims.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, 170))]).then(finish)
    }, true)
    document.addEventListener('toggle', (ev) => {
      const details = ev.target
      if (!details || details.tagName !== 'DETAILS' || !details.open) return
      uiAnimateDetailsOpen(details)
    }, true)
  }

  let _expertAnimToken = 0
  let _expertSwitchToken = 0
  let _expertSwitchTimers = []
  let _expertSwitchAnim = null
  let _expertSwitchGhost = null
  const EXPERT_SECTION_ORDER = ['map', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper', 'book']

  function expertPrefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  function expertSectionIndex(kind) {
    const i = EXPERT_SECTION_ORDER.indexOf(String(kind || ''))
    return i < 0 ? 0 : i
  }

  function cancelExpertSwitchTimers() {
    for (const t of _expertSwitchTimers) { try { clearTimeout(t) } catch {} }
    _expertSwitchTimers = []
  }

  function clearExpertInlineStyle(node) {
    if (!node || !node.style) return
    try { node.style.opacity = ''; node.style.transform = ''; node.style.pointerEvents = '' } catch {}
  }

  function cancelExpertSwitchAnim() {
    if (_expertSwitchAnim) { try { _expertSwitchAnim.cancel() } catch {}; _expertSwitchAnim = null }
    if (_expertSwitchGhost) { try { _expertSwitchGhost.remove() } catch {}; _expertSwitchGhost = null }
  }

  function expertMakeGhost(oldEl) {
    if (!oldEl || typeof oldEl.cloneNode !== 'function') return null
    let ghost = null
    try { ghost = oldEl.cloneNode(true) } catch { return null }
    try {
      ghost.removeAttribute('id')
      for (const n of ghost.querySelectorAll('[id]')) n.removeAttribute('id')
      for (const n of ghost.querySelectorAll('input,textarea,select,button,a')) {
        n.setAttribute('tabindex', '-1')
        n.setAttribute('disabled', 'disabled')
      }
      ghost.setAttribute('aria-hidden', 'true')
      ghost.setAttribute('inert', '')
      ghost.classList.add('expert-swap-ghost')
      ghost.style.pointerEvents = 'none'
      ghost.style.userSelect = 'none'
      ghost.hidden = false
      if (oldEl.parentNode) oldEl.parentNode.insertBefore(ghost, oldEl.nextSibling)
      oldEl.hidden = true
      _expertSwitchGhost = ghost
      return ghost
    } catch { try { ghost.remove() } catch {}; return null }
  }

  function expertRunAnim(node, keyframes, opts, token) {
    return new Promise((resolve) => {
      if (!node || typeof node.animate !== 'function') { resolve(false); return }
      let anim = null
      try { anim = node.animate(keyframes, opts) } catch { resolve(false); return }
      _expertSwitchAnim = anim
      let done = false
      const finish = (ok) => {
        if (done) return
        done = true
        if (token !== _expertSwitchToken) { try { anim.cancel() } catch {}; if (_expertSwitchAnim === anim) _expertSwitchAnim = null; resolve(false); return }
        resolve(ok)
      }
      anim.finished.then(() => finish(true)).catch(() => finish(false))
      const t = setTimeout(() => { if (!done) { try { anim.finish() } catch {}; finish(false) } }, (Number(opts && opts.duration) || 300) + 160)
      _expertSwitchTimers.push(t)
    })
  }

  function findExpertDef(id) {
    const key = String(id || '')
    const pool = Array.isArray(expertState.experts) && expertState.experts.length ? expertState.experts : EXPERT_DEFS
    return pool.find((x) => x && x.id === key) || EXPERT_DEFS.find((x) => x && x.id === key) || null
  }

  function applyReviewView(view, opts) {
    const v = view === 'summary' || view === 'advice' ? view : 'map'
    const o = opts && typeof opts === 'object' ? opts : {}
    const prevView = _lastReviewView
    const direction = (o.direction === 1 || o.direction === -1) ? o.direction : (prevView ? (REVIEW_VIEW_ORDER.indexOf(v) >= REVIEW_VIEW_ORDER.indexOf(prevView) ? 1 : -1) : 1)
    _lastReviewView = v
    _outlineView = v
    expertState.activeSection = v
    syncExpertTabActive()
    _outlineViewGen++
    const tabs = document.querySelectorAll('#review-tabs .rtab')
    for (const tab of tabs) tab.classList.toggle('active', tab.dataset.view === v)
    const isMap = v === 'map'
    const tools = document.getElementById('outline-tools')
    if (tools) tools.hidden = !isMap
    const gesture = document.getElementById('outline-gesture')
    if (gesture) gesture.hidden = !isMap
    const banner = document.getElementById('outline-src-banner')
    if (banner) {
      if (!isMap) banner.hidden = true
      else banner.hidden = !banner.textContent.trim()
    }
    const tree = document.getElementById('outline-tree')
    const sum = document.getElementById('summary-pane')
    const adv = document.getElementById('advice-pane')
    const newPane = isMap ? tree : (v === 'summary' ? sum : adv)
    for (const elx of [tree, sum, adv]) {
      if (!elx) continue
      elx.hidden = elx !== newPane
      clearExpertInlineStyle(elx)
    }
    // 第104轮补充：总结/建议未生成时显示空态占位，页签切换时内容进退场可见
    if (newPane === sum && sum && !sum.children.length && !String(sum.textContent || '').trim()) {
      sum.appendChild(el('div', 'review-empty', '还没有生成课程总结。选好课程后点右上角「生成总结」。'))
    }
    if (newPane === adv && adv && !adv.children.length && !String(adv.textContent || '').trim()) {
      adv.appendChild(el('div', 'review-empty', '还没有生成学习建议。选好课程后点右上角「生成建议」。'))
    }
    // 第103轮（§5）：每次进入学习建议，自测题答案恢复默认折叠（切换页签/重新进入不保留上次展开态）
    if (newPane === adv && adv) {
      for (const item of adv.querySelectorAll('.adv-quiz-item')) {
        const a = item.querySelector('.adv-quiz-a')
        const b = item.querySelector('.adv-quiz-toggle')
        if (a) a.hidden = true
        if (b) { b.textContent = '看参考答案'; b.setAttribute('aria-expanded', 'false') }
      }
    }
    const build = document.getElementById('btn-outline-build')
    if (build) build.textContent = genLock.busy ? '生成中…' : OUTLINE_BUILD_LABELS[v]
    const hint = document.getElementById('outline-hint')
    if (hint) {
      if (isMap) {
        const count = tree ? tree.querySelectorAll('.ol-branch').length : 0
        hint.textContent = count > 0 ? `已生成 ${count} 个主题` : OUTLINE_HINTS.map
      } else {
        hint.textContent = OUTLINE_HINTS[v]
      }
    }
    if (v === 'map') void tryAutoLoadCachedMap()
    else void restoreReviewViewFromCache(v)
    syncExpertTabActive()
  }

  async function switchExpertSection(kind, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const target = String(kind || '')
    const isReview = target === 'map' || target === 'summary' || target === 'advice'
    const isBook = target === 'book'
    const isExpert = Boolean(findExpertDef(target)) && !isReview && !isBook
    if (!isReview && !isBook && !isExpert) return false
    const prev = String(expertState.activeSection || '')
    const modalOpen = isModalOpen('modal-expert')
    const sameVisible = prev === target && modalOpen && (
      (isReview && document.getElementById('expert-review') && !document.getElementById('expert-review').hidden) ||
      (isBook && document.getElementById('expert-book') && !document.getElementById('expert-book').hidden) ||
      (isExpert && document.getElementById('expert-run') && !document.getElementById('expert-run').hidden)
    )
    if (sameVisible && !o.force && !o.replay) {
      syncExpertTabActive()
      return true
    }
    const prevIdx = prev ? expertSectionIndex(prev) : -1
    const nextIdx = expertSectionIndex(target)
    const direction = (o.direction === 1 || o.direction === -1) ? o.direction : (prevIdx >= 0 && nextIdx < prevIdx ? -1 : 1)
    const token = ++_expertSwitchToken
    cancelExpertSwitchTimers()
    cancelExpertSwitchAnim()
    expertState.activeSection = target
    syncExpertTabActive()
    const reduce = expertPrefersReducedMotion() || o.animate === false
    const runEl = document.getElementById('expert-run')
    const reviewEl = document.getElementById('expert-review')
    const bookEl = document.getElementById('expert-book')
    const archive = document.querySelector('#modal-expert .expert-archive')
    const prevIsReview = prev === 'map' || prev === 'summary' || prev === 'advice'
    const prevIsBook = prev === 'book'
    const prevIsExpert = Boolean(prev) && !prevIsReview && !prevIsBook
    let oldEl = null
    if (reviewEl && !reviewEl.hidden) oldEl = reviewEl
    else if (bookEl && !bookEl.hidden) oldEl = bookEl
    else if (runEl && !runEl.hidden) oldEl = runEl
    const reviewToReview = isReview && prevIsReview && reviewEl && !reviewEl.hidden
    const expertToExpert = isExpert && prevIsExpert && runEl && !runEl.hidden
    let oldPane = null
    if (reviewToReview) {
      const paneIds = { map: 'outline-tree', summary: 'summary-pane', advice: 'advice-pane' }
      const newPaneId = paneIds[target] || ''
      oldPane = document.getElementById(paneIds[prev] || '')
      if (!oldPane || oldPane.hidden) {
        // 容错：按当前真正可见的旧 pane 做退场，保证 3 个复盘页（导图/总结/建议）互切都有进退场动画
        oldPane = null
        for (const id of Object.values(paneIds)) {
          const p = document.getElementById(id)
          if (p && !p.hidden && id !== newPaneId) { oldPane = p; break }
        }
      }
    }

    const activate = () => {
      if (token !== _expertSwitchToken) return
      if (reviewEl) reviewEl.hidden = !isReview
      if (bookEl) bookEl.hidden = !isBook
      if (runEl) runEl.hidden = isReview || isBook
      document.body.classList.toggle('review-in-expert', isReview)
      if (!isReview) { try { document.documentElement.style.removeProperty('--outline-top') } catch {} }
      if (archive) archive.hidden = isReview || isBook
      if (isReview) {
        applyReviewView(target, { direction })
      } else if (isBook) {
        bookBindOnce()
        bookUpdateModeUi()
        if (!bookState.loaded && !bookState.hits.length) bookRenderInitial()
        if (!bookState.externalLinks.length) bookRenderExternal(BOOK_EXTERNAL_FALLBACK)
        bookRenderProgress()
        bookUpdateToolbar()
        syncExpertTabActive()
        void bookRestoreCurrent()
      } else {
        const def = findExpertDef(target)
        if (def) {
          expertState.current = def
          renderExpertForm(def)
          if (expertState.busy) setExpertGlobalBusy(true, expertState.busyExpertName || expertState.busyName)
          const result = document.getElementById('expert-result')
          if (result) result.hidden = expertState.resultFor !== target
          const stage = document.getElementById('expert-stage')
          if (stage) stage.textContent = ''
        }
      }
      syncPanelBodyClasses()
      applyGenLockUI()
      syncExpertTabActive()
      if (!uiReduceMotion()) {
        // 第102轮（§5）：review 区（导图/总结/建议）统一只由下方 pane 级 expertRunAnim 驱动进出场，
        // 不再对同一 pane 叠加 uiStaggerIn / uiStaggerOut（父子双层 opacity/transform 会导致发灰闪烁/抽搐）。
        if (isReview && reviewEl) {
          // 由 expertRunAnim(inNode) 统一驱动
        } else if (isBook && bookEl) {
          uiStaggerIn(bookEl)
        } else if (runEl) {
          uiStaggerIn(runEl)
        }
      }
    }

    let outNode = null
    if (reviewToReview && oldPane) outNode = oldPane
    else if (oldEl && oldEl !== (isReview ? reviewEl : isBook ? bookEl : runEl)) outNode = oldEl
    let ghost = null
    if (expertToExpert && runEl) ghost = expertMakeGhost(runEl)
    else if (outNode && (outNode === reviewEl || outNode === bookEl)) ghost = null

    // 第102轮（§5）：reviewToReview 的共享控件不再额外做 stagger 退场（避免与 pane 级退场/入场抢同一帧导致抽搐）；
    // 退场只由 expertRunAnim(oldPane) 驱动，入场只由 expertRunAnim(newPane) 驱动，同一元素同一时刻仅一套动画。
    if (outNode || ghost) {
      const animNode = ghost || outNode
      if (!reduce && animNode && typeof animNode.animate === 'function') {
        const outDx = direction >= 0 ? -24 : 24
        await expertRunAnim(animNode, [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: `translateX(${outDx}px) scale(.98)` },
        ], { duration: 220, easing: 'cubic-bezier(0.22,1,0.36,1)', fill: 'forwards' }, token)
        if (token !== _expertSwitchToken) return false
        if (_expertSwitchAnim) { try { _expertSwitchAnim.cancel() } catch {}; _expertSwitchAnim = null }
      }
      if (token !== _expertSwitchToken) return false
      if (ghost) { try { ghost.remove() } catch {}; if (_expertSwitchGhost === ghost) _expertSwitchGhost = null }
      else if (outNode) { outNode.hidden = true; clearExpertInlineStyle(outNode) }
    }
    if (token !== _expertSwitchToken) return false

    activate()
    if (token !== _expertSwitchToken) return false

    let inNode = null
    if (isReview) inNode = reviewToReview ? document.getElementById(target === 'map' ? 'outline-tree' : (target === 'summary' ? 'summary-pane' : 'advice-pane')) : reviewEl
    else if (isBook) inNode = bookEl
    else inNode = runEl
    if (inNode) {
      inNode.hidden = false
      clearExpertInlineStyle(inNode)
      if (!reduce && typeof inNode.animate === 'function') {
        const inDx = direction >= 0 ? 36 : -36
        await expertRunAnim(inNode, [
          { opacity: 0, transform: `translateX(${inDx}px) scale(.985)` },
          { opacity: 1, transform: 'none' },
        ], { duration: 400, easing: 'cubic-bezier(0.22,1,0.36,1)', fill: 'both' }, token)
        if (token !== _expertSwitchToken) return false
        if (_expertSwitchAnim) { try { _expertSwitchAnim.cancel() } catch {}; _expertSwitchAnim = null }
        clearExpertInlineStyle(inNode)
      }
    }
    if (token !== _expertSwitchToken) return false
    if (_expertSwitchGhost) { try { _expertSwitchGhost.remove() } catch {}; _expertSwitchGhost = null }
    syncExpertTabActive()
    return true
  }

  function closeReviewInExpert() {
    _expertSwitchToken++
    cancelExpertSwitchTimers()
    cancelExpertSwitchAnim()
    const review = document.getElementById('expert-review')
    if (review) {
      review.hidden = true
      clearExpertInlineStyle(review)
    }
    for (const id of ['outline-tree', 'summary-pane', 'advice-pane']) {
      const p = document.getElementById(id)
      if (p) { p.hidden = true; clearExpertInlineStyle(p) }
    }
    document.body.classList.remove('review-in-expert')
    document.documentElement.style.removeProperty('--outline-top')
    const archive = document.querySelector('#modal-expert .expert-archive')
    if (archive) archive.hidden = false
    expertState.activeSection = ''
    if (typeof syncExpertTabActive === 'function') syncExpertTabActive()
    syncPanelBodyClasses()
  }

  // 008 §1.6.3 弹窗互斥与清场
  function hideAllModals(exceptId) {
    if (document.body.classList.contains('review-in-expert')) {
      closeReviewInExpert()
    }
    const masks = document.querySelectorAll('.modal-mask')
    for (const mask of masks) {
      // 第104轮（v1.15.6 §13）：逐个 try/catch，单个 mask 的清理异常不得中断其余清理与 body 类复位
      try {
        if (mask.id === 'modal-unsaved') continue
        if (exceptId && mask.id === exceptId) continue
        if (mask.hidden) continue
        if (mask.id === 'modal-settings') {
          // 第103轮（§3）：与 closeDrawerModal 同一套收尾（重置侧栏/面板动画、transform、body 类）
          finalizeSettingsClose(mask)
        }
        if (mask.id === 'modal-expert') {
          try { cancelExpertCloseAnimation() } catch {}
          try { cancelExpertSwitchTimers() } catch {}
          try { cancelExpertSwitchAnim() } catch {}
          if (typeof resetArchiveSelection === 'function') { try { resetArchiveSelection() } catch {} }
          expertState.activeSection = ''
        }
        if (mask.id === 'modal-del-chat' && typeof _delChatCleanup === 'function') {
          try { _delChatCleanup() } catch {}
          _delChatCleanup = null
        }
        uiClearMotion(mask)
        const pnl = uiMaskPanel(mask)
        if (pnl && pnl !== mask) { uiCancelWaapi(pnl); uiClearMotion(pnl) }
        if (mask.id === 'modal-record' && typeof detachRecordListeners === 'function') { try { detachRecordListeners() } catch {} }
        if (mask.id === 'modal-media' && typeof resetMediaPickState === 'function') { try { resetMediaPickState() } catch {} }
        delete mask.dataset.closing
        try { mask.style.pointerEvents = '' } catch {}
        mask.hidden = true
      } catch (err) {
        // 兜底：即便清理回调抛错，也必须把遮罩隐藏并解除点击拦截
        try { mask.hidden = true; delete mask.dataset.closing; mask.style.pointerEvents = 'none' } catch {}
        try { if (api && typeof api.log === 'function') api.log('[modal] hideAllModals 清理异常 ' + mask.id + '：' + String((err && err.message) || err).slice(0, 160)) } catch {}
      }
    }
    try {
      const exceptEl = exceptId ? document.getElementById(exceptId) : null
      const keepSidepanel =
        !!(exceptEl && !exceptEl.hidden && exceptEl.hasAttribute('data-drawer')) ||
        !!document.querySelector('.modal-mask[data-drawer]:not([hidden])')
      document.body.classList.toggle('sidepanel', keepSidepanel)
      if (!isModalOpen('modal-settings')) document.body.classList.remove('settings-drawer')
    } catch {}
    try { syncPanelBodyClasses() } catch {}
  }

  function readTranslateX(el) {
    const t = getComputedStyle(el).transform
    if (!t || t === 'none') return 0
    const m = t.match(/matrix\(([^)]+)\)/)
    if (!m) return _settingsSideX
    const parts = m[1].split(',').map((v) => parseFloat(v))
    return Number.isFinite(parts[4]) ? parts[4] : 0
  }

  function settingsSideTargetX() {
    return Math.max(0, window.innerWidth - 260)
  }

  function animateSettingsSide(toX, duration, easing) {
    const sidebar = document.querySelector('.sidebar')
    if (!sidebar) return null
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce || typeof sidebar.animate !== 'function') {
      sidebar.style.transform = toX === 0 ? '' : `translateX(${toX}px)`
      _settingsSideX = toX
      return null
    }
    const fromX = readTranslateX(sidebar)
    if (_settingsSideAnim) { try { _settingsSideAnim.cancel() } catch {} _settingsSideAnim = null }
    const anim = sidebar.animate(
      [{ transform: `translateX(${fromX}px)` }, { transform: `translateX(${toX}px)` }],
      { duration: duration || 340, easing: easing || 'cubic-bezier(.35,.55,.35,1)', fill: 'forwards' }
    )
    _settingsSideAnim = anim
    _settingsSideX = toX
    anim.finished.then(() => {
      if (_settingsSideAnim !== anim) return
      sidebar.style.transform = toX === 0 ? '' : `translateX(${toX}px)`
      try { anim.cancel() } catch {}
      _settingsSideAnim = null
    }).catch(() => {})
    return anim
  }

  function clearSettingsSide() {
    const sidebar = document.querySelector('.sidebar')
    if (_settingsSideAnim) { try { _settingsSideAnim.cancel() } catch {} _settingsSideAnim = null }
    if (sidebar) sidebar.style.transform = ''
    _settingsSideX = 0
  }

  function repositionSettingsSide() {
    if (!document.body.classList.contains('settings-drawer')) return
    const sidebar = document.querySelector('.sidebar')
    if (!sidebar) return
    if (_settingsSideAnim) { try { _settingsSideAnim.cancel() } catch {} _settingsSideAnim = null }
    const x = settingsSideTargetX()
    sidebar.style.transform = `translateX(${x}px)`
    _settingsSideX = x
  }

  function openSettings() {
    const existingMask = document.getElementById('modal-settings')
    if (_settingsOpen) return
    // 第104轮（§13）：上次关闭动画未收尾（残留在场但带 data-closing）不得让第二次打开直接 return；先收尾再重新打开
    if (existingMask && !existingMask.hidden) {
      if (existingMask.dataset.closing !== '1') return
      try { if (_settingsPanelAnim) { _settingsPanelAnim.cancel(); _settingsPanelAnim = null } } catch { _settingsPanelAnim = null }
      finalizeSettingsClose(existingMask)
    }
    hideAllModals('modal-settings')
    const mask = existingMask
    if (!mask) return
    if (mask.dataset.closing) delete mask.dataset.closing
    if (_settingsPanelAnim) { try { _settingsPanelAnim.cancel() } catch {} _settingsPanelAnim = null }
    if (_settingsSideAnim) { try { _settingsSideAnim.cancel() } catch {} _settingsSideAnim = null }
    _settingsOpen = true

    const wasCollapsed = document.body.classList.contains('side-collapsed')
    document.body.classList.remove('side-collapsed')
    const showBtn = document.getElementById('btn-side-show')
    if (showBtn) showBtn.hidden = true
    // 打开前取消面板上任何残留 WAAPI 动画（例如上次关闭的 translateX(-100%) forwards），避免面板停在视口外
    const panelForOpen = mask.querySelector('.modal')
    if (panelForOpen) { uiCancelWaapi(panelForOpen); try { panelForOpen.style.transform = ''; panelForOpen.style.opacity = '' } catch {} }
    mask.hidden = false
    try { mask.style.pointerEvents = '' } catch {}
    syncPanelBodyClasses()
    uiEnterMask(mask)
    const testResult = document.getElementById('test-result')
    if (testResult) {
      testResult.className = 'test-result'
      testResult.textContent = ''
    }

    const sidebar = document.querySelector('.sidebar')
    const target = settingsSideTargetX()
    if (sidebar) {
      if (wasCollapsed) {
        // 收起态打开：先瞬移到屏幕右缘外，再随面板一起滑到右缘
        sidebar.style.transform = `translateX(${window.innerWidth}px)`
        _settingsSideX = window.innerWidth
      }
      requestAnimationFrame(() => animateSettingsSide(target, 340, 'cubic-bezier(.35,.55,.35,1)'))
    }

    Promise.resolve().then(() => loadSettingsIntoForm()).catch((err) => {
      try { if (api && typeof api.log === 'function') api.log('[settings] 载入表单异常：' + String((err && err.message) || err).slice(0, 200)) } catch {}
    }).finally(() => {
      if (!_settingsOpen) return
      markSettingsClean()
      try { void refreshAccelLive() } catch {}
      try { void refreshPerfStatus() } catch {}
      try { void refreshTotalNotesUI() } catch {}
      try { if (typeof window.__sbRefreshCacheStat === 'function') window.__sbRefreshCacheStat(); else if (typeof refreshFeatureSwitches === 'function') void refreshFeatureSwitches() } catch {}
      try { void refreshEnvPanel({ silent: true }) } catch {}
      try { void checkTranscribe() } catch {}
      setTimeout(() => { try { void checkGpuStatus(true) } catch {} }, 300)
    })
  }

  function cancelExpertCloseAnimation() {
    if (_expertCloseTimer) { clearTimeout(_expertCloseTimer); _expertCloseTimer = 0 }
    if (_expertCloseAnim) {
      try { _expertCloseAnim.cancel() } catch {}
      _expertCloseAnim = null
    }
    const mask = document.getElementById('modal-expert')
    if (mask) {
      delete mask.dataset.closing
      const panel = mask.querySelector('.modal')
      if (panel) { uiCancelWaapi(panel); panel.style.transform = '' }
    }
  }

  function finalizeExpertClose(mask) {
    if (_expertCloseTimer) { clearTimeout(_expertCloseTimer); _expertCloseTimer = 0 }
    if (_expertCloseAnim) { try { _expertCloseAnim.cancel() } catch {} _expertCloseAnim = null }
    if (!mask) mask = document.getElementById('modal-expert')
    if (!mask) return
    delete mask.dataset.closing
    if (document.body.classList.contains('review-in-expert')) closeReviewInExpert()
    cancelExpertSwitchTimers()
    cancelExpertSwitchAnim()
    if (typeof resetArchiveSelection === 'function') resetArchiveSelection()
    expertState.activeSection = ''
    uiClearMotion(mask)
    const pnl = mask.querySelector('.modal')
    if (pnl) { uiCancelWaapi(pnl); uiClearMotion(pnl); try { pnl.style.transform = '' } catch {} }
    mask.hidden = true
    syncPanelBodyClasses()
  }

  function closeExpertDrawerAnimated() {
    const mask = document.getElementById('modal-expert')
    if (!mask || mask.hidden) return
    if (mask.dataset.closing === '1') return
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const panel = mask.querySelector('.modal')
    if (reduce || !panel || typeof panel.animate !== 'function') {
      finalizeExpertClose(mask)
      return
    }
    mask.dataset.closing = '1'
    void uiStaggerOut(panel, { duration: 110, maxDelay: 45 })
    const anim = panel.animate(
      [{ transform: 'none' }, { transform: 'translateX(100%)' }],
      { duration: 340, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' }
    )
    _expertCloseAnim = anim
    const finish = () => {
      if (_expertCloseAnim !== anim) return
      try { anim.cancel() } catch {}
      _expertCloseAnim = null
      finalizeExpertClose(mask)
    }
    anim.finished.then(finish).catch(finish)
    _expertCloseTimer = setTimeout(finish, 460)
  }

  // 设置抽屉唯一收尾：关闭动画、hideAllModals、Esc/×、保存关闭都走这里，避免残留 WAAPI forwards / body 类
  function finalizeSettingsClose(maskIn) {
    const mask = maskIn || document.getElementById('modal-settings')
    _settingsOpen = false
    if (_settingsPanelAnim) { try { _settingsPanelAnim.cancel() } catch {} _settingsPanelAnim = null }
    if (mask) {
      delete mask.dataset.closing
      uiClearMotion(mask)
      try { mask.style.pointerEvents = '' } catch {}
      const pnl = mask.querySelector('.modal')
      if (pnl) { uiCancelWaapi(pnl); uiClearMotion(pnl); try { pnl.style.transform = ''; pnl.style.opacity = '' } catch {} }
      const pnl2 = mask.querySelector('.settings-panel')
      if (pnl2) { uiClearMotion(pnl2); pnl2.style.transform = '' }
      mask.hidden = true
    }
    clearSettingsSide()
    document.body.classList.remove('settings-drawer')
    if (!isModalOpen('modal-expert')) document.body.classList.remove('review-in-expert')
    syncPanelBodyClasses()
  }

  function closeDrawerModal(id) {
    if (id !== 'modal-settings') {
      if (id === 'modal-expert' || id === 'modal-outline') {
        closeExpertDrawerAnimated()
        return
      }
      const mask = document.getElementById(id)
      if (mask) {
        uiLeaveMask(mask, () => { mask.hidden = true; syncPanelBodyClasses() })
      }
      return
    }
    const mask = document.getElementById('modal-settings')
    if (!mask || mask.hidden) { finalizeSettingsClose(mask); return }
    _settingsOpen = false

    const finalize = () => {
      if (_settingsOpen) return
      finalizeSettingsClose(mask)
    }
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce) {
      finalize()
      return
    }
    mask.dataset.closing = '1'
    const panel = mask.querySelector('.modal')
    if (panel) void uiStaggerOut(panel, { duration: 110, maxDelay: 45 })
    let settled = false
    let anim = null
    const onceFinalize = () => {
      if (settled) return
      settled = true
      try { if (anim) anim.cancel() } catch {}
      if (_settingsPanelAnim === anim) _settingsPanelAnim = null
      finalize()
    }
    if (panel && typeof panel.animate === 'function') {
      try {
        anim = panel.animate(
          [{ transform: 'none' }, { transform: 'translateX(-100%)' }],
          { duration: 260, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' }
        )
        _settingsPanelAnim = anim
        anim.finished.then(onceFinalize).catch(onceFinalize)
      } catch {
        anim = null
        setTimeout(onceFinalize, 120)
      }
    } else {
      setTimeout(onceFinalize, 120)
    }
    // 兜底：动画被取消/异常时也必须收尾，绝不把 mask 留在可见但 pointer-events:none 的关闭态
    setTimeout(onceFinalize, 420)
    animateSettingsSide(0, 260, 'cubic-bezier(.4,0,.2,1)')
  }

  function openDrawerModal(id) {
    if (id === 'modal-settings') {
      openSettings()
      return
    }
    if (id === 'modal-expert') {
      cancelExpertCloseAnimation()
      if (typeof cancelExpertSwitchTimers === 'function') { try { cancelExpertSwitchTimers() } catch {} }
    }
    hideAllModals(id)
    const mask = document.getElementById(id)
    if (!mask) return
    // 第104轮（§13）：打开前归一化残留状态（旧退场动画/内联 opacity/transform/closing，WAAPI forwards 一并取消）
    try { delete mask.dataset.closing; mask.style.pointerEvents = '' } catch {}
    uiClearMotion(mask)
    const oldPanel = mask.querySelector('.modal')
    if (oldPanel) { uiCancelWaapi(oldPanel); uiClearMotion(oldPanel); try { oldPanel.style.transform = ''; oldPanel.style.opacity = '' } catch {} }
    mask.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(mask)
  }

  function openRecordModal() {
    hideAllModals('modal-record')
    const mask = document.getElementById('modal-record')
    if (!mask) return
    mask.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(mask)
    if (typeof initRecordShellOnce === 'function') initRecordShellOnce()
    _recordPick = null
    syncRecordStartButton()
    attachRecordListeners(mask)
    refreshRecordSources()
    void restoreRecordState()
  }

  function openMediaModal() {
    hideAllModals('modal-media')
    const mask = document.getElementById('modal-media')
    if (!mask) return
    mask.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(mask)
    if (typeof initMediaShellOnce === 'function') initMediaShellOnce()
    _mediaPick = null
    _mediaPicks = []
    renderMediaPickList()
    const picked = document.getElementById('media-picked')
    if (picked) picked.hidden = true
    const status = document.getElementById('media-status')
    if (status) status.textContent = ''
    const url = document.getElementById('url-input')
    if (url) {
      url.value = ''
      url.classList.remove('invalid')
    }
    const hint = document.getElementById('url-hint')
    if (hint) hint.classList.remove('err')
    const urlStatus = document.getElementById('url-status')
    if (urlStatus) {
      urlStatus.textContent = ''
      urlStatus.classList.remove('err')
    }
    syncMediaStartButton()
    void restoreMediaCurrent()
  }

  function openOutlineModal() {
    openReviewInExpert('map')
  }

  function openModal(id) {
    if (id === 'modal-settings') { openDrawerModal(id); return true }
    if (id === 'modal-expert') { openDrawerModal(id); return true }
    if (id === 'modal-record') { openRecordModal(); return true }
    if (id === 'modal-media') { openMediaModal(); return true }
    if (id === 'modal-outline') { openReviewInExpert('map'); return true }
    hideAllModals(id)
    const mask = document.getElementById(id)
    if (!mask) return false
    mask.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(mask)
    return true
  }

  function closeModal(id) {
    if (id === 'modal-settings') { closeDrawerModal(id); return true }
    if (id === 'modal-expert' || id === 'modal-outline') { closeDrawerModal('modal-expert'); return true }
    if (id === 'modal-record') { closeRecordModal(); return true }
    if (id === 'modal-media') { closeMediaModal(); return true }
    if (id === 'modal-setup') { closeSetupModal(); return true }
    if (id === 'mask-perf') { closePerfModal(); return true }
    const mask = document.getElementById(id)
    if (!mask) return false
    uiLeaveMask(mask, () => { mask.hidden = true; syncPanelBodyClasses() })
    return true
  }

  /* ---------- 设置表单：快照 / 未保存守卫 / 读写 / 预览 ---------- */

  const SETTINGS_SNAPSHOT_IDS = [
    'set-base',
    'set-model',
    'set-key',
    'set-model-2',
    'set-model-3',
    'set-system-prompt',
    'set-ext-color',
    'set-ext-font',
    'set-ext-fontsize',
  ]

  function fieldValue(id) {
    const node = document.getElementById(id)
    return node && node.value !== undefined ? String(node.value) : ''
  }

  function setFieldValue(id, value) {
    const node = document.getElementById(id)
    if (node && value !== undefined && value !== null) node.value = String(value)
  }

  function checkedValue(name) {
    const node = document.querySelector(`input[name="${name}"]:checked`)
    return node ? node.value : ''
  }

  function setRadio(name, value) {
    if (value === undefined || value === null) return
    const nodes = document.querySelectorAll(`input[name="${name}"]`)
    let matched = false
    for (const node of nodes) {
      if (node.value === String(value)) {
        node.checked = true
        matched = true
      }
    }
    if (!matched && nodes.length) {
      const fallback = Array.from(nodes).find((n) => n.value === 'standard') || nodes[0]
      fallback.checked = true
    }
  }

  function setSelectIfOption(id, value) {
    const node = document.getElementById(id)
    if (!node) return
    const v = String(value)
    if (Array.from(node.options).some((opt) => opt.value === v)) node.value = v
  }

  function paintExtPreview() {
    const sample = document.getElementById('ext-pv-sample')
    if (!sample) return
    const colorKey = fieldValue('set-ext-color') || 'accent'
    const fontKey = EXT_FONT_VALID.includes(fieldValue('set-ext-font')) ? fieldValue('set-ext-font') : 'same'
    const sizeKey = EXT_SIZE_VALID.includes(fieldValue('set-ext-fontsize')) ? fieldValue('set-ext-fontsize') : 'same'
    sample.style.color = EXT_COLOR_VARS[colorKey] || 'var(--accent-text)'
    sample.style.fontFamily = extFontStyle(fontKey)
    sample.style.fontSize = `${EXT_SIZE_SCALE[sizeKey] || 1}em`
  }

  function syncAiDivider(aimode) {
    const div = document.getElementById('ai-divider-ext')
    if (div) div.hidden = aimode !== 'creative'
  }

  function syncAiUI(forceEcho) {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : null
    if (s) {
      const aimode = s.aiMode === 'offline' || s.aiMode === 'creative' ? s.aiMode : 'standard'
      setRadio('aimode', aimode)
      setSelectIfOption('set-ext-color', extColorKey(s.extColor))
      setSelectIfOption('set-ext-font', extFontKey(s.extFont))
      setSelectIfOption('set-ext-fontsize', extSizeKey(s.extFontSize))
    }
    const aimode = checkedValue('aimode') || 'standard'
    const hint = document.getElementById('ai-mode-hint')
    if (hint) {
      hint.textContent =
        aimode === 'creative'
          ? '当前：创造模式（知识导图补充扩展知识，扩展要点用星芒图标区分）'
          : aimode === 'offline'
            ? '当前：离线模式（不调用 AI 模型，仅整理本地课程记录）'
            : '当前：标准模式（按所选模型生成总结、建议与专家内容）'
    }
    const extGroup = document.getElementById('ext-style-group')
    if (extGroup) extGroup.hidden = aimode !== 'creative'
    syncAiDivider(aimode)
    const badge = document.getElementById('sysprompt-custom-badge')
    const promptEl = document.getElementById('set-system-prompt')
    if (badge) badge.hidden = !(promptEl && String(promptEl.value || '').trim())
    for (const id of ['set-ext-color', 'set-ext-font', 'set-ext-fontsize']) {
      const node = document.getElementById(id)
      if (node && (forceEcho || node.dataset.echoed === undefined)) node.dataset.echoed = node.value
    }
    paintExtPreview()
    applyExtStyleVars()
  }

  function mountAiSettings() {
    if (mountAiSettings.done) return
    const root = document.getElementById('pane-ai')
    if (!root) return
    root.addEventListener('change', (event) => {
      const target = event.target
      if (!target) return
      if (target.name === 'aimode') {
        const hint = document.getElementById('ai-mode-hint')
        if (hint) {
          const v = target.value
          hint.textContent =
            v === 'offline'
              ? '当前：离线模式（不调用 AI 模型，仅整理本地课程记录）'
              : v === 'creative'
                ? '当前：创造模式（知识导图补充扩展知识，扩展要点用星芒图标区分）'
                : '当前：标准模式（按所选模型生成总结、建议与专家内容）'
        }
        const extGroup = document.getElementById('ext-style-group')
        if (extGroup) extGroup.hidden = target.value !== 'creative'
        syncAiDivider(target.value)
      } else if (target.id === 'set-system-prompt') {
        const badge = document.getElementById('sysprompt-custom-badge')
        if (badge) badge.hidden = !String(target.value || '').trim()
      } else if (['set-ext-color', 'set-ext-font', 'set-ext-fontsize'].includes(target.id)) {
        if (!state.settings) state.settings = {}
        if (target.id === 'set-ext-color') state.settings.extColor = target.value || 'accent'
        if (target.id === 'set-ext-font') state.settings.extFont = target.value || 'same'
        if (target.id === 'set-ext-fontsize') state.settings.extFontSize = target.value || 'same'
        paintExtPreview()
        applyExtStyleVars()
        try { if (typeof window.__sbRefreshOutlineExtStyle === 'function') window.__sbRefreshOutlineExtStyle() } catch {}
      }
    })
    mountAiSettings.done = true
  }

  function syncSwitchHints() {
    const auto = document.getElementById('set-autostart')
    const autoHint = document.getElementById('set-autostart-hint')
    if (auto && autoHint) autoHint.textContent = auto.checked ? '开启' : '已关闭'
    const pairs = [
      ['set-cache-autoclear', 'set-cache-autoclear-hint'],
      ['set-ai-cache-exit', 'set-ai-cache-exit-hint'],
    ]
    for (const [id, hintId] of pairs) {
      const cb = document.getElementById(id)
      const hint = document.getElementById(hintId)
      if (cb && hint) hint.textContent = cb.checked ? '开启' : '已关闭'
    }
  }

  function markDup(inputId, dupId, groupIds) {
    const input = document.getElementById(inputId)
    const dup = document.getElementById(dupId) || document.getElementById('dup-' + String(inputId).replace(/^set-/, ''))
    if (!input || !dup) return
    const val = input.value.trim()
    let isDup = false
    if (val && Array.isArray(groupIds)) {
      for (const otherId of groupIds) {
        if (otherId === inputId) continue
        const other = document.getElementById(otherId)
        if (other && other.value.trim() === val) { isDup = true; break }
      }
    }
    dup.classList.toggle('show', isDup)
    if (isDup) {
      let span = dup.querySelector('span')
      if (!span) {
        span = document.createElement('span')
        dup.appendChild(span)
      }
      if (!span.textContent) span.textContent = '不能填相同的模型'
    } else {
      setTimeout(() => {
        if (!dup.classList.contains('show')) {
          const span = dup.querySelector('span')
          if (span) span.textContent = ''
        }
      }, 220)
    }
    const combo = input.closest ? input.closest('.model-combo') : input.parentElement
    if (combo) combo.classList.toggle('dup-bad', isDup)
  }

  function refreshAllDupMarks() {
    // 主模型 + 备用 1/2 属于主备降级链，不允许重复
    markDup('set-model', 'dup-model', GEN_MODEL_IDS)
    markDup('set-model-2', 'dup-model-2', GEN_MODEL_IDS)
    markDup('set-model-3', 'dup-model-3', GEN_MODEL_IDS)
  }

  // 找出某一栏内重复的非空模型：返回第一个重复输入框 id 与重复值
  function findDupInGroup(groupIds) {
    const ids = Array.isArray(groupIds) ? groupIds : []
    const seen = new Map()
    for (const id of ids) {
      const v = modelVal(id)
      if (!v) continue
      if (seen.has(v)) return { firstId: seen.get(v), dupId: id, value: v }
      seen.set(v, id)
    }
    return null
  }

  function findAnyModelDup() {
    const g = findDupInGroup(GEN_MODEL_IDS)
    if (g) return { ...g, group: 'general' }
    return null
  }

  function focusDupInput(dup) {
    if (!dup) return
    refreshAllDupMarks()
    const node = document.getElementById(dup.dupId) || document.getElementById(dup.firstId)
    if (node) {
      try { node.scrollIntoView({ block: 'center', behavior: 'smooth' }) } catch {}
      try { node.focus() } catch {}
    }
  }

  async function loadBuiltinDefaults() {
    if (__builtinSystemPrompt !== null) return
    __builtinSystemPrompt = ''
    if (!api || !api.settings || typeof api.settings.defaults !== 'function') return
    try {
      const d = await api.settings.defaults()
      if (d && typeof d === 'object') {
        __builtinModel = String(d.model || '')
        __builtinSystemPrompt = String(d.systemPrompt || '')
      }
    } catch {}
  }

  async function defaultSystemPrompt() {
    await loadBuiltinDefaults()
    return String(__builtinSystemPrompt || '')
  }

  function normPromptText(value) {
    return String(value === undefined || value === null ? '' : value).replace(/\r\n/g, '\n').trim()
  }

  function syncSpeedUI(sIn) {
    const s = sIn && typeof sIn === 'object' ? sIn : state.settings || {}
    let v = s.transSpeed
    if (typeof v === 'number') v = v === 2 ? 'performance' : v === 0 ? 'quiet' : 'balanced'
    const key = ['performance', 'balanced', 'quiet'].includes(String(v)) ? String(v) : 'balanced'
    setRadio('transspeed', key)
    const hint = document.getElementById('set-speed-hint')
    if (hint) {
      const desc = { performance: '转码最快，CPU 占用较高', balanced: '速度与流畅兼顾', quiet: '转码较慢，电脑几乎不卡' }
      hint.textContent = `当前：${SPEED_LABELS[key] || '平衡模式'}（${desc[key]}）—— 会按此档位调整语音转写线程数`
    }
  }

  function syncAccelModesVisible() {
    const chk = document.getElementById('chk-accel')
    const modes = document.getElementById('set-accel-modes')
    if (modes) modes.hidden = !(chk && chk.checked)
  }

  function syncAccelUI(sIn) {
    const s = sIn && typeof sIn === 'object' ? sIn : state.settings || {}
    const mode = ['auto', 'gpu', 'cpu'].includes(String(s.accelMode)) ? String(s.accelMode) : 'auto'
    setRadio('accelmode', mode)
    const chk = document.getElementById('chk-accel')
    if (chk) chk.checked = mode !== 'cpu'
    syncAccelModesVisible()
    const hint = document.getElementById('set-gpu-hint')
    if (hint && hint.textContent) {
      const label = mode === 'gpu' ? '仅 GPU（强制 DirectML）' : mode === 'cpu' ? '仅 CPU（不使用 GPU）' : '自动分配'
      hint.textContent = hint.textContent.replace(/\s*·\s*当前档位：.*$/, '') + ` · 当前档位：${label}`
    }
  }

  async function loadSettingsIntoForm() {
    await loadBuiltinDefaults()
    if (!api || !api.settings) {
      syncSwitchHints()
      syncSpeedUI(state.settings || {})
      syncAccelUI(state.settings || {})
      syncAiUI()
      return
    }
    try {
      const loader = typeof api.settings.load === 'function' ? api.settings.load : api.settings.get
      const s = loader ? await loader() : null
      if (!s || typeof s !== 'object') return
      state.settings = s
      setFieldValue('set-base', s.baseUrl || '')
      setFieldValue('set-model', s.model || '')
      setFieldValue('set-model-2', s.model2 || '')
      setFieldValue('set-model-3', s.model3 || '')
      refreshAllDupMarks()

      const keyEl = document.getElementById('set-key')
      setFieldValue('set-key', s.apiKey || '')
      if (keyEl) keyEl.dataset.echoed = keyEl.value

      // 兼容旧键值 online：界面三档为 offline / standard / creative
      const aimode = s.aiMode === 'offline' || s.aiMode === 'creative' ? s.aiMode : 'standard'
      setRadio('aimode', aimode)
      syncSpeedUI(s)
      syncAccelUI(s)
      syncAiUI(true)
      // 第104轮补充：下载引擎固定为内置 yt-dlp / Range（必需项，无策略设置）

      const promptEl = document.getElementById('set-system-prompt')
      const savedPrompt = String(s.systemPrompt || '')
      const builtin = await defaultSystemPrompt()
      const shownPrompt = savedPrompt.trim() && normPromptText(savedPrompt) !== normPromptText(builtin) ? savedPrompt : ''
      setFieldValue('set-system-prompt', shownPrompt)
      if (promptEl) promptEl.dataset.echoed = promptEl.value

      setSelectIfOption('set-total-check', s.totalCheckEvery === undefined ? '1' : String(s.totalCheckEvery))
      const auto = document.getElementById('set-autostart')
      if (auto) auto.checked = !!s.autoStartEnabled
      const cacheClear = document.getElementById('set-cache-autoclear')
      if (cacheClear) cacheClear.checked = !!s.mediaCacheAutoClear
      const aiExit = document.getElementById('set-ai-cache-exit')
      if (aiExit) aiExit.checked = !!s.aiCacheClearOnExit
      refreshAllDupMarks()
    } catch (err) {
      console.error('[settings] 读取设置失败', err)
    }
    syncSwitchHints()
    try { void refreshFeatureSwitches() } catch {}
  }

  function collectSettingsFromForm() {
    const chkAccel = document.getElementById('chk-accel')
    // 第106轮：DirectML 未安装时 GPU 区块隐藏且开关禁用，此时保存设置不能把已有 accelMode 覆盖成 cpu
    const gpuField = document.getElementById('set-gpu-field')
    const gpuHidden = !chkAccel || chkAccel.disabled || (gpuField && gpuField.hidden) || chkAccel.dataset.dllOk === '0'
    const savedMode = state.settings && ['auto', 'gpu', 'cpu'].includes(String(state.settings.accelMode)) ? String(state.settings.accelMode) : 'auto'
    const patch = {
      baseUrl: fieldValue('set-base').trim(),
      model: fieldValue('set-model').trim(),
      model2: fieldValue('set-model-2').trim(),
      model3: fieldValue('set-model-3').trim(),
      transSpeed: checkedValue('transspeed') || 'balanced',
      accelMode: gpuHidden ? savedMode : (chkAccel && chkAccel.checked === false ? 'cpu' : (checkedValue('accelmode') || 'auto')),
      aiMode: checkedValue('aimode') || 'standard',
    }
    const keyEl = document.getElementById('set-key')
    if (keyEl && keyEl.dataset.echoed !== undefined && keyEl.value !== keyEl.dataset.echoed) {
      patch.apiKey = keyEl.value.trim()
    }
    const promptEl = document.getElementById('set-system-prompt')
    if (promptEl && promptEl.dataset.echoed !== undefined && promptEl.value !== promptEl.dataset.echoed) {
      patch.systemPrompt = promptEl.value.trim()
    }
    // 扩展内容样式：始终提交当前选择，避免 echoed 未初始化时漏存
    const extColor = document.getElementById('set-ext-color')
    if (extColor) patch.extColor = extColor.value || 'accent'
    const extFont = document.getElementById('set-ext-font')
    if (extFont) patch.extFont = extFont.value || 'same'
    const extSize = document.getElementById('set-ext-fontsize')
    if (extSize) patch.extFontSize = extSize.value || 'same'
    return patch
  }

  function settingsSnapshot() {
    const out = {}
    for (const id of SETTINGS_SNAPSHOT_IDS) out[id] = fieldValue(id)
    out.__speed = checkedValue('transspeed')
    const chk = document.getElementById('chk-accel')
    out.__accel = chk && chk.checked ? '1' : '0'
    out.__accelmode = checkedValue('accelmode')
    out.__aimode = checkedValue('aimode')
    return JSON.stringify(out)
  }

  function markSettingsClean() {
    _settingsSnap = settingsSnapshot()
    const s = state.settings && typeof state.settings === 'object' ? state.settings : null
    _settingsExtSnap = s
      ? { extColor: extColorKey(s.extColor), extFont: extFontKey(s.extFont), extFontSize: extSizeKey(s.extFontSize) }
      : {
          extColor: extColorKey(fieldValue('set-ext-color')),
          extFont: extFontKey(fieldValue('set-ext-font')),
          extFontSize: extSizeKey(fieldValue('set-ext-fontsize')),
        }
  }

  function settingsDirty() {
    return _settingsSnap !== null && _settingsSnap !== settingsSnapshot()
  }

  function tryLeaveSettings(onLeave) {
    if (!settingsDirty()) {
      if (typeof onLeave === 'function') onLeave()
      return
    }
    _pendingLeave = typeof onLeave === 'function' ? onLeave : null
    const modal = document.getElementById('modal-unsaved')
    if (modal) modal.hidden = false
  }

  function hideUnsaved() {
    const modal = document.getElementById('modal-unsaved')
    if (modal) modal.hidden = true
    _pendingLeave = null
  }

  // 第104轮补充（用户反馈）：未保存确认框的「不保存，离开」不能只是藏起弹窗（否则留在 dirty 的设置页，再点关闭又弹窗形成死循环）。
  // 这里丢弃未保存修改（从已保存设置重新回填并重置脏标记）并继续执行原本的离开动作。
  async function discardUnsavedAndLeave() {
    const modal = document.getElementById('modal-unsaved')
    if (modal) modal.hidden = true
    const leave = _pendingLeave
    _pendingLeave = null
    try { await loadSettingsIntoForm() } catch {}
    try { markSettingsClean() } catch {}
    try { if (typeof leave === 'function') leave() } catch {}
  }

  function clearModelErrors() {
    const box = document.getElementById('settings-model-errors')
    if (box) { box.hidden = true; box.textContent = '' }
    for (const elx of document.querySelectorAll('#modal-settings [aria-invalid="true"]')) {
      elx.removeAttribute('aria-invalid')
      elx.classList.remove('invalid')
    }
  }

  function renderModelErrors(errors) {
    const box = document.getElementById('settings-model-errors')
    if (!box) return
    box.textContent = ''
    const list = Array.isArray(errors) ? errors : []
    if (!list.length) { box.hidden = true; return }
    box.hidden = false
    for (const e of list) {
      box.appendChild(el('div', 'model-error-line', String(e && e.message || '模型配置不完整')))
      const fieldId = e && e.field
      if (fieldId) {
        const inp = document.getElementById(fieldId)
        if (inp) {
          inp.setAttribute('aria-invalid', 'true')
          inp.setAttribute('aria-describedby', 'settings-model-errors')
          inp.classList.add('invalid')
        }
      }
    }
    const firstId = list[0] && list[0].field
    const first = firstId ? document.getElementById(firstId) : null
    if (first) {
      try { first.scrollIntoView({ block: 'center', behavior: 'smooth' }) } catch {}
      try { first.focus() } catch {}
    }
  }

  async function saveSettings() {
    if (saveSettings._busy) return false
    saveSettings._busy = true
    try {
      const patch = collectSettingsFromForm()
      // 保存前校验：主模型 / 备用 1 / 备用 2 之间不允许重复的非空模型
      const dup = findAnyModelDup()
      if (dup) {
        refreshAllDupMarks()
        focusDupInput(dup)
        toast(`不能填相同的模型：「${dup.value}」在同一栏里重复了，请改成不同模型后再保存`, { kind: 'warn' })
        return false
      }
      const beforeMain = effectiveChatModels(state.settings || {}).primary
      const beforeMode = String((state.settings && state.settings.aiMode) || 'standard')
      const prevContextLimit = state.settings && state.settings.contextLimit !== undefined ? state.settings.contextLimit : undefined
      let saved = null
      if (api && api.settings && typeof api.settings.save === 'function') {
        saved = await api.settings.save(patch)
      } else if (api && api.settings && typeof api.settings.set === 'function') {
        saved = await api.settings.set(patch)
      } else if (typeof window.__sbSaveSettings === 'function') {
        const result = await window.__sbSaveSettings()
        if (result === false) return false
        saved = result
      }
      if (saved && saved.ok === false) {
        renderModelErrors(saved.errors || [])
        toast(String(saved.message || '模型配置不完整，未保存'), { kind: 'warn' })
        return false
      }
      clearModelErrors()
      if (saved && typeof saved === 'object') state.settings = saved
      else if (state.settings) state.settings = { ...state.settings, ...patch }
      if (prevContextLimit !== undefined && state.settings && state.settings.contextLimit === undefined) {
        state.settings.contextLimit = prevContextLimit
      }
      // 若后端返回值与提交值不一致（被规范化改写），必须回填表单并明确提示，不能假装保存成功
      const changed = []
      if (saved && typeof saved === 'object') {
        for (const k of ['model', 'model2', 'model3', 'aiMode', 'transSpeed', 'accelMode', 'extColor', 'extFont', 'extFontSize']) {
          if (patch[k] === undefined) continue
          const want = String(patch[k])
          if (k === 'model' && want === '') continue
          const got = String(saved[k] === undefined ? '' : saved[k])
          if (got !== want) changed.push(k)
        }
      }
      const afterMain = effectiveChatModels(state.settings || {}).primary
      const afterMode = String((state.settings && state.settings.aiMode) || 'standard')
      if ((beforeMain !== afterMain || beforeMode !== afterMode) && typeof window.__sbInvalidateReviewViews === 'function') {
        try { window.__sbInvalidateReviewViews() } catch {}
      }
      if (typeof window.probeCtxCapacity === 'function') {
        try { Promise.resolve(window.probeCtxCapacity()).then(() => { try { refreshContextUsage(null) } catch {} }) } catch {}
      }
      applyExtStyleVars()
      paintExtPreview()
      try { if (typeof window.__sbRefreshOutlineExtStyle === 'function') window.__sbRefreshOutlineExtStyle() } catch {}
      if (changed.length) {
        try { await loadSettingsIntoForm() } catch {}
        markSettingsClean()
        toast(`设置已保存，但以下字段被系统规范化：${changed.join('、')}（已回填为实际保存值）`, { kind: 'warn' })
        return true
      }
      markSettingsClean()
      toast('设置已保存')
      closeDrawerModal('modal-settings')
      return true
    } catch (err) {
      console.error('[settings] 保存失败', err)
      toast(`设置保存失败：${err && err.message ? err.message : String(err)}`, { kind: 'warn' })
      return false
    } finally {
      saveSettings._busy = false
    }
  }

  function initSettingsUi() {
    const tabs = document.querySelectorAll('#settings-tabs .tab')
    for (const tab of tabs) {
      tab.addEventListener('click', () => {
        const key = tab.dataset.tab
        for (const item of tabs) item.classList.toggle('active', item === tab)
        const prevPane = document.querySelector('#modal-settings .tab-pane.active')
        const nextPane = document.getElementById(`pane-${key}`)
        if (prevPane && nextPane && prevPane !== nextPane && !uiReduceMotion()) {
          const token = ++_uiMotion.paneToken
          prevPane.classList.add('ui-pane-leaving')
          void uiStaggerOut(prevPane, { duration: 100, maxDelay: 30 }).then(() => {
            if (token !== _uiMotion.paneToken) return
            prevPane.classList.remove('ui-pane-leaving')
            prevPane.classList.remove('active')
            nextPane.classList.add('active')
            uiStaggerIn(nextPane)
          })
        } else {
          for (const pane of document.querySelectorAll('#modal-settings .tab-pane')) {
            pane.classList.toggle('active', pane.id === `pane-${key}`)
          }
          if (nextPane) uiStaggerIn(nextPane)
        }
        // 第101轮（N54）：切页签后把滚动容器回到顶部，避免高缩放（DSF1.75）下新页签停在中间、顶部开关行不可见
        try {
          const body = document.querySelector('#modal-settings .modal-body')
          if (body) body.scrollTop = 0
          const panel = document.querySelector('#modal-settings .modal')
          if (panel) panel.scrollTop = 0
        } catch {}
        if (key === 'other' && typeof window._refreshDiskUsageNow === 'function') {
          try { window._refreshDiskUsageNow() } catch {}
        }
        if (key === 'other') { try { void refreshEnvPanel({ silent: true }) } catch {} }
        if (key === 'ai' && typeof window.syncAiUI === 'function') {
          try { window.syncAiUI() } catch {}
        }
      })
    }

    for (const id of ['set-autostart', 'set-cache-autoclear', 'set-ai-cache-exit']) {
      const node = document.getElementById(id)
      if (node) node.addEventListener('change', syncSwitchHints)
    }

    const cancelBtn = document.getElementById('btn-cancel-settings')
    if (cancelBtn) cancelBtn.addEventListener('click', () => tryLeaveSettings(() => closeDrawerModal('modal-settings')))
    const saveBtn = document.getElementById('btn-save-settings')
    if (saveBtn) saveBtn.addEventListener('click', saveSettings)

    const listBtn = document.getElementById('btn-list-models')
    if (listBtn) listBtn.addEventListener('click', loadModelCaps)
    const testApiBtn = document.getElementById('btn-test-api')
    if (testApiBtn) testApiBtn.addEventListener('click', testApi)
    // 第104轮补充：本地模型预设（Ollama / LM Studio / llama.cpp / vLLM，OpenAI 兼容端点；本地地址可留空 API Key）
    for (const b of document.querySelectorAll('[data-local-base]')) {
      if (!b || b.dataset.localBound === '1') continue
      b.dataset.localBound = '1'
      b.addEventListener('click', () => {
        const base = String(b.getAttribute('data-local-base') || '').trim()
        if (!base) return
        const input = document.getElementById('set-base')
        if (input) {
          input.value = base
          try { input.dispatchEvent(new Event('input', { bubbles: true })) } catch {}
        }
        try { toast('已填入本地模型地址：' + base, { kind: 'info' }) } catch {}
      })
    }
    for (const id of ['set-model', 'set-model-2', 'set-model-3']) {
      const node = document.getElementById(id)
      if (node) node.addEventListener('input', refreshAllDupMarks)
    }

    const unsavedCancel = document.getElementById('btn-unsaved-cancel')
    if (unsavedCancel) unsavedCancel.addEventListener('click', () => { void discardUnsavedAndLeave() })
    const unsavedOk = document.getElementById('btn-unsaved-ok')
    if (unsavedOk) {
      // 问题30：未保存确认框「保存 / 不保存，离开」——保存走与底部保存按钮相同的校验与持久化流程；
      // 保存成功由 saveSettings 关闭设置抽屉；失败（重复模型/后端报错/被规范化回填）则留在设置页，不丢修改
      unsavedOk.addEventListener('click', async () => {
        const modal = document.getElementById('modal-unsaved')
        if (modal) modal.hidden = true
        _pendingLeave = null
        await saveSettings()
      })
    }
    const unsavedMask = document.getElementById('modal-unsaved')
    if (unsavedMask) {
      unsavedMask.addEventListener('mousedown', (event) => {
        if (event.target === unsavedMask) hideUnsaved()
      })
    }

    let __resizeTimer = 0
    window.addEventListener('resize', () => {
      repositionSettingsSide()
      clearTimeout(__resizeTimer)
      __resizeTimer = setTimeout(() => { autoCollapseBySize() }, 220)
    })
  }

  /* ---------- B03 模型选择器 / 模型清单 / 测试 / 未保存守卫挂载（018/019） ---------- */

  const MODEL_PICKERS = {
    chat: { which: 'chat', mode: 'chat', input: 'set-model', toggle: 'btn-model-toggle', pop: 'model-pop', head: 'model-pop-head', list: 'model-pop-list', hint: 'model-hint' },
    chat2: { which: 'chat2', mode: 'chat', input: 'set-model-2', toggle: 'btn-model-toggle-2', pop: 'model-pop-2', head: 'model-pop-head-2', list: 'model-pop-list-2', hint: null },
    chat3: { which: 'chat3', mode: 'chat', input: 'set-model-3', toggle: 'btn-model-toggle-3', pop: 'model-pop-3', head: 'model-pop-head-3', list: 'model-pop-list-3', hint: null },
  }
  const PICKER_KEYS = Object.keys(MODEL_PICKERS)

  function pickerOf(which) {
    return MODEL_PICKERS[which] || MODEL_PICKERS.chat
  }

  function isVisionCol() {
    return false
  }

  function closeModelPop(which) {
    const keys = which ? [which] : PICKER_KEYS
    for (const key of keys) {
      const p = MODEL_PICKERS[key]
      if (!p) continue
      const pop = document.getElementById(p.pop)
      const toggle = document.getElementById(p.toggle)
      if (pop) pop.hidden = true
      if (toggle) toggle.setAttribute('aria-expanded', 'false')
    }
  }

  function clearTransientPopups() {
    closeModelPop()
    closeAllTips()
    if (typeof hideChatContextMenu === 'function') {
      try { hideChatContextMenu() } catch {}
    }
  }

  function updateModelFitHint(which) {
    const p = pickerOf(which)
    const hint = p && p.hint ? document.getElementById(p.hint) : null
    if (!hint) return
    hint.textContent = ''
    hint.className = 'model-hint'
    if (!p || p.which !== 'chat') return
    const input = document.getElementById(p.input)
    const val = input ? input.value.trim() : ''
    if (!val) return
    const kind = modelUsefulness(val)
    if (kind === 'special') {
      hint.className = 'model-hint err'
      hint.textContent = '注意：这是专用模型（OCR / 翻译 / 绘图 / 语音），不能用于课程答疑，请换通用对话模型'
    } else if (kind === 'unknown') {
      hint.className = 'model-hint warn'
      hint.textContent = '未识别的模型名，请确认它支持普通对话；拿不准就点下方「测试对话模型」'
    }
  }

  function renderModelList(which) {
    const p = pickerOf(which)
    if (!p) return
    const list = document.getElementById(p.list)
    const head = document.getElementById(p.head)
    if (!list) return
    list.textContent = ''
    const input = document.getElementById(p.input)
    const typed = input ? input.value.trim().toLowerCase() : ''
    const isVision = isVisionCol(which)
    const allRaw = Array.isArray(probeState.models) ? probeState.models : []
    const capsArr = Array.isArray(probeState.caps) ? probeState.caps : []
    const capsCount = capsArr.length
    let all = allRaw.slice()
    let visionUnknownSet = null
    let visionEmptyReason = ''

    if (capsArr.length) {
      try {
        if (!isVision) {
          const okSet = new Set()
          for (const m of capsArr) if (m && m.canText) okSet.add(m.model)
          if (okSet.size) all = all.filter((id) => okSet.has(id))
          else all = []
        } else {
          const okSet = new Set()
          const unknownSet = new Set()
          for (const m of capsArr) {
            if (!m) continue
            if (m.canImage) okSet.add(m.model)
            else if (m.capabilityUnknown) unknownSet.add(m.model)
          }
          for (const id of okSet) unknownSet.delete(id)
          if (okSet.size || unknownSet.size) {
            all = all.filter((id) => okSet.has(id) || unknownSet.has(id))
            visionUnknownSet = unknownSet
          } else {
            all = []
            visionEmptyReason = 'unsupported'
          }
        }
      } catch {
        visionEmptyReason = 'error'
      }
    }

    try {
      all = all.filter((id) => {
        if (modelUsefulness(id) !== 'special') return true
        return isVision && VISION_KEEP_RE.test(id)
      })
      if (isVision && all.length === 0 && !visionEmptyReason) visionEmptyReason = 'special'
    } catch {
      visionEmptyReason = 'error'
    }

    const shown = typed ? all.filter((id) => String(id).toLowerCase().includes(typed)) : all
    const sorted = shown.slice().sort((a, b) => {
      const ma = matchRank(a, typed)
      const mb = matchRank(b, typed)
      if (ma !== mb) return ma - mb
      const ta = modelTier(a, isVision, visionUnknownSet)
      const tb = modelTier(b, isVision, visionUnknownSet)
      if (ta !== tb) return ta - tb
      if (ta === 0) {
        const pr = prefRank(a) - prefRank(b)
        if (pr) return pr
      }
      return String(a).localeCompare(String(b))
    })

    let headText = ''
    if (all.length === 0) {
      if (!isVision || !capsCount) headText = '还没拿到模型列表'
      else if (visionEmptyReason === 'special') headText = `已拿到 ${capsCount} 个模型，可识图或识图未判定的都属专用模型（绘图/视频等）`
      else if (visionEmptyReason === 'error') headText = `已拿到 ${capsCount} 个模型，但能力清单解析异常，已按原始顺序列出`
      else headText = `已拿到 ${capsCount} 个模型，没有一个被明确判定为支持识图的`
    } else if (typed) {
      headText = `匹配「${typed}」· ${sorted.length} / ${all.length} 个`
    } else {
      headText = `共 ${all.length} 个模型`
    }
    if (visionEmptyReason === 'error' && all.length > 0) headText += '（能力清单解析异常，未按识图能力过滤）'
    if (head) head.textContent = headText

    if (!sorted.length) {
      let msg
      if (all.length > 0) msg = '无匹配项，可直接在上方输入框手填'
      else if (!isVision || !capsCount) msg = '尚未拉取模型列表。请点右上角「查可用模型」拉取，也可直接手填模型名'
      else if (visionEmptyReason === 'special') msg = `这 ${capsCount} 个模型里，可识图或识图未判定的属于绘图/视频类专用模型，不适合课程答疑。仍可手填模型名实测`
      else if (visionEmptyReason === 'error') msg = '能力清单解析异常，暂时无法判定谁支持识图。可直接手填模型名，填完点「测试识图模型」实测'
      else msg = `这 ${capsCount} 个模型都被明确判定为不支持识图。可直接手填模型名，填完点「测试识图模型」实测`
      list.appendChild(el('div', 'model-pop-empty', msg))
      return
    }

    for (const id of sorted.slice(0, 120)) {
      const item = el('button', 'model-opt')
      item.type = 'button'
      item.dataset.model = String(id)
      const special = modelUsefulness(id) === 'special'
      if (special) item.classList.add('is-special')
      item.appendChild(el('span', 'mo-name', String(id)))
      if (visionUnknownSet && visionUnknownSet.has(id)) {
        const tag = el('span', 'mo-tag unknown', '识图未判定')
        tag.title = '服务商模型清单里没有该模型的能力元数据，无法判定是否支持识图；填进框后点「测试识图模型」可实测确认'
        item.appendChild(tag)
      }
      if (special) {
        const tag = el('span', 'mo-tag no', '专用')
        tag.title = '专用模型（翻译 / OCR / 绘图 / 语音），不适合课程答疑'
        item.appendChild(tag)
      }
      item.addEventListener('click', (event) => {
        event.stopPropagation()
        if (input) {
          input.value = String(id)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        }
        closeModelPop(which)
        updateModelFitHint(which)
      })
      list.appendChild(item)
    }
  }

  function openModelPop(which) {
    const p = pickerOf(which)
    if (!p) return
    const pop = document.getElementById(p.pop)
    if (!pop) return
    for (const key of PICKER_KEYS) {
      if (key === p.which) continue
      const other = MODEL_PICKERS[key]
      const otherPop = document.getElementById(other.pop)
      const otherToggle = document.getElementById(other.toggle)
      if (otherPop) otherPop.hidden = true
      if (otherToggle) otherToggle.setAttribute('aria-expanded', 'false')
    }
    renderModelList(p.which)
    pop.hidden = false
    const toggle = document.getElementById(p.toggle)
    if (toggle) toggle.setAttribute('aria-expanded', 'true')
  }

  function mountModelPicker() {
    if (mountModelPicker.done) return
    const root = document.getElementById('modal-settings')
    if (!root) return
    for (const key of PICKER_KEYS) {
      const p = MODEL_PICKERS[key]
      const toggle = document.getElementById(p.toggle)
      const pop = document.getElementById(p.pop)
      const input = document.getElementById(p.input)
      if (!toggle || !pop) continue
      toggle.setAttribute('aria-expanded', 'false')
      toggle.addEventListener('click', (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (pop.hidden) openModelPop(p.which)
        else closeModelPop(p.which)
      })
      pop.addEventListener('click', (event) => event.stopPropagation())
      if (input) {
        input.addEventListener('input', () => {
          if (pop.hidden) openModelPop(p.which)
          else renderModelList(p.which)
          updateModelFitHint(p.which)
          refreshAllDupMarks()
        })
        input.addEventListener('focus', () => {
          if (pop.hidden && (probeState.models || []).length) openModelPop(p.which)
        })
        input.addEventListener('keydown', (event) => {
          if (event.key !== 'Escape') return
          let wasOpen = false
          try {
            wasOpen = !!(pop && !pop.hidden && pop.getClientRects().length > 0)
          } catch (err) {
            try { api.log(`[model-esc] 判定下拉开态失败 which=${p.which}：${err && err.message ? err.message : err}`) } catch {}
          }
          if (event.isComposing || event.keyCode === 229) return
          if (imeJustEnded(input)) return
          closeModelPop(p.which)
          clearTransientPopups()
          if (wasOpen) event.stopPropagation()
        })
      }
    }
    document.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('.model-combo')) return
      closeModelPop()
    })
    mountModelPicker.done = true
  }

  function setTestResult(node, cls, text) {
    if (!node) return
    node.className = `test-result${cls ? ' ' + cls : ''}`
    node.textContent = text
    node.title = text || ''
  }

  async function loadModelCaps() {
    const btn = document.getElementById('btn-list-models')
    const head = document.getElementById('model-caps-head')
    if (!btn || !head) return
    if (probeState.busy) return
    probeState.busy = true
    btn.disabled = true
    setBtnBusyIcon(btn, true, '查询中…')
    setTestResult(head, 'testing', '正在读取服务商模型清单…')
    try {
      const s = api && api.settings
      const fn = s && typeof s.listModelCaps === 'function' ? s.listModelCaps : (s && typeof s.modelCaps === 'function' ? s.modelCaps : null)
      if (!fn) throw new Error('model-caps-unavailable')
      const baseUrl = fieldValue('set-base').trim()
      const apiKey = fieldValue('set-key').trim()
      const r = await fn({ baseUrl, apiKey })
      if (r && r.ok) {
        _modelCaps = Array.isArray(r.models) ? r.models : []
        probeState.models = _modelCaps.map((m) => (typeof m === 'string' ? m : (m && m.model) || '')).filter(Boolean)
        probeState.caps = _modelCaps.slice()
        probeState.keySig = `${keySig(apiKey)}|${baseUrl}`
        setTestResult(head, 'ok', `已找到 ${r.total || 0} 个模型，可在下方输入或点箭头选择`)
      } else {
        setTestResult(head, 'bad', '暂无发现可用模型，请尝试手动输入')
      }
    } catch {
      setTestResult(head, 'bad', '暂无发现可用模型，请尝试手动输入')
    } finally {
      probeState.busy = false
      btn.disabled = false
      setBtnBusyIcon(btn, false)
    }
  }

  function fmtTestMs(ms) {
    const n = Number(ms) || 0
    if (n <= 0) return '0ms'
    if (n >= 1000) return (n / 1000).toFixed(1) + 's'
    return Math.round(n) + 'ms'
  }

  function fmtTestClock(ts) {
    const n = Number(ts) || 0
    if (!n) return ''
    try { return new Date(n).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) } catch { return '' }
  }

  // 测试进行中锁住所有测试按钮，避免重复点击造成交叉结果
  function lockModelTestButtons(activeBtn) {
    const ids = ['btn-test-api']
    const saved = []
    for (const id of ids) {
      const b = document.getElementById(id)
      if (!b) continue
      saved.push({ b, disabled: b.disabled })
      if (b !== activeBtn) b.disabled = true
    }
    return () => {
      for (const s of saved) {
        s.b.disabled = s.disabled
      }
    }
  }

  const TEST_NS_LABEL = {
    'confirmed-supported': '已确认支持',
    'confirmed-unsupported': '不支持',
    unknown: '未确认',
  }

  // 问题25：把 settings.test 的三态结果整理为一条模型结果行（可对话 / 可识图 / 原生搜索 / 原因）
  function buildModelTestRow(one, slot, model) {
    const r = one && typeof one === 'object' ? one : {}
    const row = { slot: slot || '', model: model || '', ok: false, badges: [], notes: [] }
    const chat = r.chat && typeof r.chat === 'object' ? r.chat : null
    const configBlocked = !chat && ['no-key', 'bad-key-format', 'no-model', 'bad-base-url'].includes(String(r.reason || ''))
    const chatOk = chat ? Boolean(chat.ok) : Boolean(r.ok && !r.reason && !configBlocked)
    if (chatOk) {
      row.ok = true
      row.badges.push({ text: '可对话 · ' + fmtTestMs(chat ? chat.ms : r.ms), kind: 'ok' })
    } else {
      row.badges.push({ text: '不可对话', kind: 'bad' })
      const why = (chat && chat.error) || r.error || '未知原因'
      row.notes.push({ text: '对话失败：' + String(why).slice(0, 180), kind: 'bad' })
    }
    if (configBlocked) {
      row.notes.push({ text: '请先补全接口地址 / API Key / 模型名后再测试', kind: 'muted' })
      return row
    }
    const vs = String(r.visionState || (r.vision ? 'capable' : '')).toLowerCase()
    const visionAt = fmtTestClock(r.visionAt)
    if (vs === 'capable') {
      if (r.visionUnstable) {
        row.badges.push({ text: '可识图（本次未确认）', kind: 'warn', title: '本次识图未确认，保留上次已确认结果' + (visionAt ? '（' + visionAt + '）' : '') })
        const why = r.visionProbeReason || r.visionReason || ''
        row.notes.push({ text: '本次识图未确认' + (why ? '：' + why : '') + '，沿用上次已确认结果' + (visionAt ? '（' + visionAt + '）' : ''), kind: 'warn' })
      } else {
        row.ok = true
        row.badges.push({ text: '可识图' + (r.visionMs ? ' · ' + fmtTestMs(r.visionMs) : ''), kind: 'ok', title: visionAt ? '测试时间：' + visionAt : '' })
      }
    } else if (vs === 'unsupported') {
      row.badges.push({ text: '不支持识图', kind: 'warn' })
    } else if (vs === 'error') {
      row.badges.push({ text: '识图失败', kind: 'warn' })
      const why = r.visionError || r.visionReason || ''
      if (why) row.notes.push({ text: '识图失败：' + String(why).slice(0, 180), kind: 'warn' })
    } else if (vs === 'unknown') {
      const skipped = String(r.visionReason || '') === 'skipped-chat-failed'
      row.badges.push({ text: skipped ? '识图未测' : '识图未确认', kind: 'warn' })
      if (!skipped) {
        const why = r.visionError || r.visionReason || ''
        if (why) row.notes.push({ text: '识图未确认：' + String(why).slice(0, 180), kind: 'warn' })
      }
    } else if (chatOk) {
      row.badges.push({ text: '识图未测', kind: 'muted' })
    }
    const ns = r.nativeSearch && typeof r.nativeSearch === 'object' ? r.nativeSearch : null
    const nsState = ns ? String(ns.state || 'unknown') : 'unknown'
    const nsAt = fmtTestClock(ns && (ns.at || ns.testedAt))
    const nsTitle = ns
      ? `测试时间：${nsAt || '—'} · 耗时 ${fmtTestMs(ns.ms)}${ns.cached ? ' · 沿用缓存结论' : ''}${ns.evidence ? ' · 证据：' + String(ns.evidence).slice(0, 120) : ''}`
      : ''
    if (nsState === 'confirmed-supported') {
      const text = ns && ns.unstable ? '原生搜索：已确认（本次波动）' : '原生搜索：已确认支持'
      row.badges.push({ text, kind: 'ok', title: nsTitle })
      if (ns && ns.unstable) {
        const why = ns.probeReason || ''
        row.notes.push({ text: `本次原生搜索未确认${why ? '（' + why + '）' : ''}（耗时 ${fmtTestMs(ns.ms)}），沿用 ${nsAt || '上次'} 的已确认结果`, kind: 'warn' })
      } else if (ns && ns.evidence) {
        row.notes.push({ text: `原生搜索证据（${fmtTestMs(ns.ms)}）：` + String(ns.evidence).slice(0, 160), kind: 'muted' })
      }
    } else if (nsState === 'confirmed-unsupported') {
      row.badges.push({ text: '原生搜索：不支持（不影响应用联网）', kind: 'muted', title: nsTitle })
    } else {
      row.badges.push({ text: '原生搜索：未确认（不影响应用联网）', kind: 'muted', title: nsTitle })
      const why = ns && ns.reason ? String(ns.reason) : ''
      if (why && why !== 'skipped-chat-failed') row.notes.push({ text: `原生搜索未确认原因：${why}（耗时 ${fmtTestMs(ns && ns.ms)}）`, kind: 'muted' })
    }
    return row
  }

  function renderTestRows(out, rows, opts) {
    if (!out) return
    const o = opts && typeof opts === 'object' ? opts : {}
    out.innerHTML = ''
    if (o.progress) {
      const p = el('div', 'test-progress', String(o.progress))
      p.dataset.role = 'test-progress'
      out.appendChild(p)
    }
    const box = el('div', 'test-lines')
    for (const row of rows || []) {
      const line = el('div', 'test-line ' + (row.ok ? 'ok' : 'bad'))
      const main = el('div', 'test-line-main')
      main.appendChild(el('span', 'test-slot', row.slot || ''))
      const modelSpan = el('span', 'test-model', row.model || '')
      modelSpan.title = row.model || ''
      main.appendChild(modelSpan)
      for (const b of row.badges || []) {
        const badge = el('span', 'test-badge ' + (b.kind || 'muted'), b.text)
        badge.title = b.title || b.text
        main.appendChild(badge)
      }
      line.appendChild(main)
      for (const n of row.notes || []) {
        const note = el('div', 'test-line-note ' + (n.kind || 'muted'), n.text)
        note.title = n.text
        line.appendChild(note)
      }
      box.appendChild(line)
    }
    out.appendChild(box)
  }

  async function testApi() {
    const btn = document.getElementById('btn-test-api')
    const out = document.getElementById('test-result')
    if (!btn || !out) return
    const baseUrl = fieldValue('set-base').trim()
    const apiKey = fieldValue('set-key').trim()
    const slots = ['主力', '备用 2', '备用 3']
    const targets = ['set-model', 'set-model-2', 'set-model-3']
      .map((id, i) => ({ slot: slots[i] || `模型${i + 1}`, name: fieldValue(id).trim() }))
      .filter((x) => x.name)
    if (!targets.length) {
      out.className = 'test-result bad'
      out.textContent = '还没有填模型名，请先填写要测试的模型'
      return
    }
    const restoreBtns = lockModelTestButtons(btn)
    btn.disabled = true
    setBtnBusyIcon(btn, true, '测试中…')
    out.className = 'test-result testing'
    out.textContent = '准备测试…'
    const rows = []
    try {
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i]
        out.className = 'test-result testing'
        out.textContent = `正在测试 ${t.slot}「${t.name}」…（${i + 1}/${targets.length}）`
        let one
        try {
          const fn = api && api.settings && typeof api.settings.test === 'function' ? api.settings.test : null
          if (!fn) throw new Error('模型测试服务未连接（缺少 settings.test）')
          one = await fn({ baseUrl, apiKey, model: t.name })
        } catch (e) {
          one = { ok: false, error: String((e && e.message) || e), ms: 0, reason: 'call-failed' }
        }
        if (!one || typeof one !== 'object') one = { ok: false, error: '测试接口无返回', ms: 0 }
        rows.push(buildModelTestRow(one, t.slot, t.name))
      }
      const anyOk = rows.some((r) => r.ok)
      out.className = 'test-result ' + (anyOk ? 'ok' : 'bad')
      renderTestRows(out, rows, { progress: `测试完成：共 ${rows.length} 个模型` })
    } finally {
      restoreBtns()
      setBtnBusyIcon(btn, false)
    }
  }

  function mountUnsavedGuard() {
    const ok = !!(document.getElementById('modal-unsaved') && document.getElementById('btn-unsaved-cancel') && document.getElementById('btn-unsaved-ok'))
    if (ok) mountUnsavedGuard.done = true
    return ok
  }

  /* ---------- 019 其他设置：即时保存开关 / 语音转文字速度 / 配置系统环境·GPU·日志索引 ---------- */

  function bindAccelHandlers() {
    if (bindAccelHandlers.done) return
    const chk = document.getElementById('chk-accel')
    const radios = Array.from(document.querySelectorAll('input[name="accelmode"]'))
    const refreshAccelHint = () => {
      const hint = document.getElementById('set-gpu-hint')
      if (!hint || !hint.textContent) return
      const mode = checkedValue('accelmode') || 'auto'
      const label = mode === 'gpu' ? '仅 GPU（强制 DirectML）' : mode === 'cpu' ? '仅 CPU（不使用 GPU）' : '自动分配'
      hint.textContent = hint.textContent.replace(/\s*·\s*当前档位：.*$/, '') + ` · 当前档位：${label}`
    }
    if (chk) {
      chk.addEventListener('change', () => {
        syncAccelModesVisible()
        if (!chk.checked) {
          for (const r of radios) r.checked = r.value === 'cpu'
        } else {
          const cur = checkedValue('accelmode')
          if (!cur || cur === 'cpu') {
            for (const r of radios) r.checked = r.value === 'auto'
          }
        }
        if (!state.settings) state.settings = {}
        state.settings.accelMode = checkedValue('accelmode') || 'auto'
        refreshAccelHint()
      })
    }
    for (const r of radios) {
      r.addEventListener('change', () => {
        if (!state.settings) state.settings = {}
        state.settings.accelMode = checkedValue('accelmode') || 'auto'
        refreshAccelHint()
      })
    }
    for (const node of document.querySelectorAll('input[name="transspeed"]')) {
      node.addEventListener('change', () => {
        const key = checkedValue('transspeed') || 'balanced'
        if (!state.settings) state.settings = {}
        state.settings.transSpeed = key
        syncSpeedUI(state.settings)
      })
    }
    bindAccelHandlers.done = true
  }

  async function refreshAccelLive() {
    const live = document.getElementById('set-accel-live')
    if (!live) return
    let busy = false
    try {
      if (api && api.transcribe && typeof api.transcribe.busy === 'function') {
        const r = await api.transcribe.busy()
        busy = r && typeof r === 'object' ? Boolean(r.busy) : Boolean(r)
      }
    } catch {}
    live.hidden = !busy
  }

  async function refreshPerfStatus() {
    const brief = document.getElementById('perf-result-brief')
    if (!brief) return
    if (api && api.perf && typeof api.perf.needTest === 'function') {
      try { await api.perf.needTest() } catch {}
    }
    if (!brief.textContent) brief.hidden = true
  }

  function fmtBytesShort(n) {
    const v = Number(n) || 0
    if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`
    if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
    if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`
    return `${v} B`
  }

  function paintCacheStat(r) {
    const tip = document.getElementById('set-cache-hint')
    if (!tip) return
    if (!r || r.ok === false) {
      tip.style.color = 'var(--err)'
      tip.textContent = '缓存统计失败：' + ((r && r.error) || '未知')
      return
    }
    const n = Number(r.files) || 0
    const size = fmtBytesShort(r.bytes)
    let text = n > 0
      ? `缓存目录现有 ${n} 个文件，共 ${size}。关闭时文件会一直留着（转写复用更快）。`
      : '缓存目录当前为空。转写完成后视频会暂存在这里，可复用避免重复下载。'
    const fn = Number(r.framesFiles) || 0
    if (fn > 0) text += `另有 ${fn} 个画面抽帧副本共 ${fmtBytesShort(r.framesBytes)}（不受此开关管理，删了重跑校对要重新下载）。`
    tip.textContent = text
    tip.style.color = ''
  }

  async function refreshTotalNotesUI() {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : {}
    const allowed = [0, 1, 3, 5, 10]
    const every = allowed.includes(Number(s.totalCheckEvery)) ? Number(s.totalCheckEvery) : 1
    setSelectIfOption('set-total-check', String(every))
    const out = document.getElementById('set-total-result')
    if (out) out.textContent = ''
    const hint = document.getElementById('set-total-hint')
    if (!api || !api.totalNotes || typeof api.totalNotes.status !== 'function') {
      if (hint) hint.textContent = '状态读取失败：日志索引服务未连接'
      return
    }
    try {
      const st = await api.totalNotes.status()
      if (st && st.ok) {
        const pending = (Array.isArray(st.missing) ? st.missing.length : 0) + (Array.isArray(st.orphans) ? st.orphans.length : 0) + (Array.isArray(st.thin) ? st.thin.length : 0)
        if (hint) hint.textContent = `索引 ${st.total || 0} 篇 · 本地日志 ${st.files || 0} 篇` + (st.clean ? ' · 完整' : ` · 待处理 ${pending} 项`)
      } else if (hint) {
        hint.textContent = `状态读取失败：${(st && st.error) || '未知'}`
      }
    } catch (err) {
      if (hint) hint.textContent = `状态读取失败：${err && err.message ? err.message : err}`
    }
  }

  async function refreshFeatureSwitches() {
    const auto = document.getElementById('set-autostart')
    const autoHint = document.getElementById('set-autostart-hint')
    if (api && api.autoStart && typeof api.autoStart.get === 'function') {
      try {
        const r = await api.autoStart.get()
        if (r && r.ok) {
          if (auto) auto.checked = !!r.enabled
          if (state.settings) state.settings.autoStartEnabled = !!r.enabled
        } else if (autoHint) autoHint.textContent = '状态未知'
      } catch {
        if (autoHint) autoHint.textContent = '状态未知'
      }
    }
    syncSwitchHints()
    const cache = document.getElementById('set-cache-autoclear')
    const cacheHint = document.getElementById('set-cache-hint')
    if (api && api.mediaCache && typeof api.mediaCache.get === 'function') {
      try {
        const r = await api.mediaCache.get()
        if (r && r.ok !== false) {
          if (cache) cache.checked = !!r.enabled
          if (state.settings) state.settings.mediaCacheAutoClear = !!r.enabled
          paintCacheStat(r)
        } else {
          paintCacheStat({ ok: false, error: (r && r.error) || '未知' })
        }
      } catch (err) {
        paintCacheStat({ ok: false, error: err && err.message ? err.message : String(err) })
      }
    } else if (cacheHint) {
      cacheHint.style.color = 'var(--warn)'
      cacheHint.textContent = '视频缓存统计服务未连接：请确认应用主进程已启动'
    }
    const aiExit = document.getElementById('set-ai-cache-exit')
    if (api && api.aiCache && typeof api.aiCache.get === 'function') {
      try {
        const r = await api.aiCache.get()
        if (r && r.ok !== false) {
          if (aiExit) aiExit.checked = !!r.enabled
          if (state.settings) state.settings.aiCacheClearOnExit = !!r.enabled
        }
      } catch {}
    }
    syncSwitchHints()
  }

  let _envStatusCache = null
  let _transcribeCheckPromise = null

  async function checkTranscribe() {
    if (_transcribeCheckPromise) return _transcribeCheckPromise
    _transcribeCheckPromise = checkTranscribeInner().catch((err) => null).finally(() => { _transcribeCheckPromise = null })
    return _transcribeCheckPromise
  }

  async function checkTranscribeInner() {
    const status = document.getElementById('transcribe-status')
    const setupBtn = document.getElementById('btn-setup-transcribe')
    const dlBtn = document.getElementById('btn-dl-model')
    if (!status) return null
    const setStatus = (cls, text) => {
      status.className = cls
      status.textContent = text
      status.title = text || ''
    }
    if (!api || !api.transcribe || typeof api.transcribe.status !== 'function') {
      setStatus('test-result bad', '转写服务未连接：请确认应用主进程已启动')
      if (setupBtn) setupBtn.disabled = false
      if (dlBtn) dlBtn.hidden = true
      return null
    }
    setStatus('test-result testing', '正在检查本机环境…')
    try {
      const s = await api.transcribe.status()
      const tech = document.getElementById('transcribe-tech-detail')
      if (tech) {
        tech.textContent = s && s.ok === true
          ? `引擎：SenseVoice${s.version ? ' · onnxruntime ' + s.version : ''}${s.modelName ? ' · 模型 ' + s.modelName : ''}${s.gpuAvailable ? ' · 显卡可用' : ' · 仅 CPU'}`
          : '尚未就绪；展开本详情可查看技术信息。'
      }
      if (s && s.ok === true) {
        const readyText = `已就绪 · SenseVoice${s.version ? ' · onnxruntime ' + s.version : ''}${s.modelName ? ' · 模型 ' + s.modelName : ''}${s.gpuAvailable ? ' · 显卡可用' : ''}`
        setStatus('test-result ok', readyText)
        if (dlBtn) { dlBtn.hidden = true; dlBtn.disabled = false; setBtnBusyIcon(dlBtn, false) }
        try { void refreshEnvPanel({ silent: true }) } catch {}
        return s
      }
      const miss = []
      if (!(s && s.py)) miss.push('虚拟环境')
      else if (!(s && s.version)) miss.push('onnxruntime')
      else if (s && Array.isArray(s.missing) && s.missing.length) {
        const map = { onnxruntime: 'onnxruntime', numpy: 'numpy', kaldi_native_fbank: 'kaldi_native_fbank' }
        for (const m of s.missing) if (map[m]) miss.push(map[m])
      }
      if (!(s && s.knf) && s && Array.isArray(s.missing) && s.missing.includes('knf')) miss.push('kaldi_native_fbank')
      if (!(s && s.model)) miss.push('识别模型')
      if (!(s && s.script)) miss.push('transcribe.py')
      const onlyModelMissing = !!(s && s.py && s.version && s.script && !s.model)
      if (dlBtn) {
        dlBtn.hidden = !(onlyModelMissing && s && s.canDownloadModel)
        dlBtn.disabled = false
      }
      let envAgg = ''
      try {
        if (api && api.env && typeof api.env.status === 'function') {
          const es = await api.env.status()
          if (es && es.ok && es.summary) {
            _envStatusCache = es
            envAgg = `（必需引擎 ${es.summary.requiredInstalled}/${es.summary.requiredTotal}）`
          }
        }
      } catch {}
      setStatus('test-result bad', onlyModelMissing
        ? `还差 SenseVoice 语音模型${envAgg}，请点击「安装 / 修复转写环境」打开配置`
        : `转写环境尚未就绪${envAgg}，请点击「安装 / 修复转写环境」打开配置`)
      if (tech) tech.textContent = `缺少组件：${miss.join('、') || '未知'}`
      return s
    } catch (err) {
      setStatus('test-result bad', `检查失败：${err && err.message ? err.message : err}`)
      return null
    }
  }

  async function checkGpuStatus(silent) {
    const hint = document.getElementById('set-gpu-hint')
    const gpuField = document.getElementById('set-gpu-field')
    if (api && api.gpu && typeof api.gpu.status === 'function') {
      try {
        const r = await api.gpu.status()
        const hasDml = Boolean(r && r.dmlOk)
        // 第106轮：DirectML 运行时没装（dmlOk=false）→ 整个「启用硬件加速转写（GPU）」区域隐藏不展示
        if (gpuField) gpuField.hidden = !hasDml
        if (hint && r) {
          const mode = checkedValue('accelmode') || 'auto'
          const label = mode === 'gpu' ? '仅 GPU（强制 DirectML）' : mode === 'cpu' ? '仅 CPU（不使用 GPU）' : '自动分配'
          const raw = String(r.text || r.message || r.summary || '')
          hint.textContent = hasDml
            ? (raw && /显卡|GPU|NVIDIA|AMD/i.test(raw) ? `已启用显卡加速：${raw.replace(/^.*?(NVIDIA|AMD|Intel)[^·,，;；]*/i, '$1').slice(0, 80)}` : '已启用显卡加速')
            : '当前使用 CPU 转成文字'
          hint.style.color = hasDml ? 'var(--ok-text)' : ''
          const tech = document.getElementById('transcribe-tech-detail')
          if (tech && hasDml) tech.textContent = `${raw} · 当前档位：${label}`.trim()
        }
        const wrap = document.getElementById('accel-wrap-auto')
        if (wrap) wrap.classList.toggle('no-nvidia', !hasDml)
        const chk = document.getElementById('chk-accel')
        if (chk) {
          chk.dataset.dllOk = hasDml ? '1' : '0'
          chk.disabled = !hasDml
          if (!hasDml) chk.checked = false
        }
        if (!silent && api && typeof api.log === 'function') api.log('[gpu] ' + (r && r.text ? r.text : ''))
        return r
      } catch (err) {
        if (gpuField) gpuField.hidden = true
        if (hint) {
          hint.style.color = 'var(--err)'
          hint.textContent = `检测失败：${err && err.message ? err.message : err}`
        }
        return null
      }
    }
    if (gpuField) gpuField.hidden = true
    if (hint) {
      hint.style.color = 'var(--warn)'
      hint.textContent = '显卡检测服务未连接：请确认应用主进程已启动'
    }
    const chkFallback = document.getElementById('chk-accel')
    if (chkFallback) { chkFallback.disabled = true; chkFallback.dataset.dllOk = '0' }
    return null
  }

  function mountOtherSettings() {
    if (mountOtherSettings.done) return
    const root = document.getElementById('pane-other')
    if (!root) return
    try { bindTranscribeEvents() } catch {}

    const auto = document.getElementById('set-autostart')
    const autoHint = document.getElementById('set-autostart-hint')
    if (auto) {
      auto.addEventListener('change', async () => {
        const on = auto.checked
        const seq = Number(auto.dataset.opSeq || 0) + 1
        auto.dataset.opSeq = String(seq)
        if (autoHint) autoHint.textContent = '设置中…'
        try {
          let r = null
          if (api && api.autoStart && typeof api.autoStart.set === 'function') {
            r = await api.autoStart.set(on)
          } else if (api && api.settings && typeof api.settings.set === 'function') {
            await api.settings.set({ autoStartEnabled: on })
            r = { ok: true, enabled: on }
          } else {
            throw new Error('设置接口不可用')
          }
          if (Number(auto.dataset.opSeq || 0) !== seq) return
          if (!r || !r.ok) {
            auto.checked = !on
            if (autoHint) autoHint.textContent = '设置失败'
            return
          }
          if (state.settings) state.settings.autoStartEnabled = on
          syncSwitchHints()
        } catch (err) {
          if (Number(auto.dataset.opSeq || 0) !== seq) return
          auto.checked = !on
          if (autoHint) autoHint.textContent = `设置失败：${err && err.message ? err.message : err}`
          toast(`开机自启设置失败：${err && err.message ? err.message : err}`, { kind: 'warn' })
        }
      })
    }

    const cache = document.getElementById('set-cache-autoclear')
    const cacheHintEl = document.getElementById('set-cache-autoclear-hint')
    if (cache) {
      cache.addEventListener('change', async () => {
        const on = cache.checked
        const seq = Number(cache.dataset.opSeq || 0) + 1
        cache.dataset.opSeq = String(seq)
        if (cacheHintEl) cacheHintEl.textContent = '设置中…'
        try {
          let r = null
          if (api && api.mediaCache && typeof api.mediaCache.set === 'function') {
            r = await api.mediaCache.set(on)
          } else if (api && api.settings && typeof api.settings.set === 'function') {
            await api.settings.set({ mediaCacheAutoClear: on })
            r = { ok: true, enabled: on }
          } else {
            throw new Error('设置接口不可用')
          }
          if (Number(cache.dataset.opSeq || 0) !== seq) return
          if (!r || !r.ok) {
            cache.checked = !on
            if (cacheHintEl) cacheHintEl.textContent = '设置失败'
            paintCacheStat({ ok: false, error: (r && r.error) || 'verify-failed' })
            return
          }
          if (state.settings) state.settings.mediaCacheAutoClear = on
          syncSwitchHints()
          if (api && api.mediaCache && typeof api.mediaCache.set === 'function') paintCacheStat(r)
        } catch (err) {
          if (Number(cache.dataset.opSeq || 0) !== seq) return
          cache.checked = !on
          if (cacheHintEl) cacheHintEl.textContent = `设置失败：${err && err.message ? err.message : err}`
          toast(`保存失败：${err && err.message ? err.message : err}`, { kind: 'warn' })
        }
      })
    }

    const aiExit = document.getElementById('set-ai-cache-exit')
    const aiHint = document.getElementById('set-ai-cache-exit-hint')
    if (aiExit) {
      aiExit.addEventListener('change', async () => {
        const on = aiExit.checked
        const seq = Number(aiExit.dataset.opSeq || 0) + 1
        aiExit.dataset.opSeq = String(seq)
        if (aiHint) aiHint.textContent = '设置中…'
        try {
          let r = null
          if (api && api.aiCache && typeof api.aiCache.set === 'function') {
            r = await api.aiCache.set(on)
          } else {
            throw new Error('缓存接口不可用')
          }
          if (Number(aiExit.dataset.opSeq || 0) !== seq) return
          if (!r || r.ok === false) {
            aiExit.checked = !on
            if (aiHint) aiHint.textContent = '设置失败'
            return
          }
          if (state.settings) state.settings.aiCacheClearOnExit = on
          syncSwitchHints()
        } catch (err) {
          if (Number(aiExit.dataset.opSeq || 0) !== seq) return
          aiExit.checked = !on
          if (aiHint) aiHint.textContent = `设置失败：${err && err.message ? err.message : err}`
          toast(`保存失败：${err && err.message ? err.message : err}`, { kind: 'warn' })
        }
      })
    }

    const totalSel = document.getElementById('set-total-check')
    if (totalSel) {
      totalSel.addEventListener('change', async () => {
        const val = Number(totalSel.value) || 0
        const prev = state.settings ? state.settings.totalCheckEvery : undefined
        const seq = Number(totalSel.dataset.opSeq || 0) + 1
        totalSel.dataset.opSeq = String(seq)
        if (state.settings) state.settings.totalCheckEvery = val
        try {
          if (!api || !api.settings || typeof api.settings.set !== 'function') throw new Error('设置接口不可用')
          await api.settings.set({ totalCheckEvery: val })
        } catch (err) {
          if (Number(totalSel.dataset.opSeq || 0) !== seq) return
          if (state.settings) state.settings.totalCheckEvery = prev
          setSelectIfOption('set-total-check', String(prev === undefined ? 1 : prev))
          toast(`保存失败：${err && err.message ? err.message : err}`, { kind: 'warn' })
        }
      })
    }

    const checkBtn = document.getElementById('btn-check-total')
    if (checkBtn) {
      checkBtn.addEventListener('click', async () => {
        const out = document.getElementById('set-total-result')
        const hint = document.getElementById('set-total-hint')
        checkBtn.disabled = true
        setBtnBusyIcon(checkBtn, true, '正在检查日志完整性，请稍后...')
        if (out) out.textContent = ''
        try {
          if (!api || !api.totalNotes || typeof api.totalNotes.check !== 'function') throw new Error('日志索引服务未连接')
          const r = await api.totalNotes.check()
          if (!r || !r.ok) {
            if (out) out.textContent = `检查失败：${(r && r.error) || '未知'}`
          } else {
            const i = r.integrity || {}
            const lines = [`索引 ${i.total || 0} 篇 / 本地日志 ${i.files || 0} 篇${i.clean ? ' · 完整' : ''}`]
            if (Array.isArray(i.orphans) && i.orphans.length) lines.push(`· 索引里多出 ${i.orphans.length} 条（本地已无该日志）`)
            if (Array.isArray(i.missing) && i.missing.length) lines.push(`· 本地有 ${i.missing.length} 篇尚未进索引`)
            if (Array.isArray(i.thin) && i.thin.length) lines.push(`· ${i.thin.length} 篇还没有摘要`)
            if (r.repaired && r.repaired.added) lines.push(`· 本次已补齐 ${r.repaired.added} 篇`)
            if (out) out.textContent = lines.join('\n')
            if (hint) hint.textContent = `索引 ${i.total || 0} 篇 · 检查于 ${r.at || '刚刚'}`
          }
        } catch (err) {
          if (out) out.textContent = `检查失败：${err && err.message ? err.message : err}`
        } finally {
          checkBtn.disabled = false
          setBtnBusyIcon(checkBtn, false)
        }
      })
    }

    const openCache = document.getElementById('btn-open-cache-dir')
    if (openCache) {
      openCache.addEventListener('click', async () => {
        const hint = document.getElementById('set-cache-hint')
        if (hint) { hint.style.color = ''; hint.textContent = '正在打开缓存目录…' }
        try {
          if (api && api.mediaCache && typeof api.mediaCache.openDir === 'function') {
            const r = await api.mediaCache.openDir()
            if (r && r.missing) {
              if (hint) hint.textContent = '还没有缓存目录：下载并转写一个视频后才会生成。'
              return
            }
            if (!r || !r.ok) {
              if (hint) { hint.style.color = 'var(--err)'; hint.textContent = `打开缓存目录失败：${(r && r.error) || '未知'}` }
              return
            }
            if (hint) hint.textContent = `已在资源管理器打开：${r.dir || '缓存目录'}`
            return
          }
          if (hint) { hint.style.color = 'var(--err)'; hint.textContent = '打开缓存目录失败：本地服务未连接' }
        } catch (err) {
          if (hint) { hint.style.color = 'var(--err)'; hint.textContent = `打开缓存目录失败：${err && err.message ? err.message : err}` }
        }
      })
    }
    mountOtherSettings.done = true
  }

  function mountDiskUsage() {
    if (mountDiskUsage.done) return
    const prog = document.getElementById('disk-prog')
    const treeBox = document.getElementById('disk-tree')
    const logBox = document.getElementById('disk-clean-log')
    const renderTree = (d) => {
      if (!treeBox) return
      treeBox.textContent = ''
      if (!d || !Array.isArray(d.parts)) return
      const table = document.createElement('table')
      table.className = 'disk-tree-table'
      const thead = document.createElement('thead')
      const hr = document.createElement('tr')
      for (const [txt, cls] of [['目录 / 文件', 't-name'], ['大小', 't-size'], ['文件数', 't-files'], ['占比', 't-bar']]) {
        const th = document.createElement('th')
        if (cls) th.className = cls
        th.textContent = txt
        hr.appendChild(th)
      }
      thead.appendChild(hr)
      table.appendChild(thead)
      const tbody = document.createElement('tbody')
      const addRow = (name, size, files, pct, level, bold) => {
        const tr = document.createElement('tr')
        const tdName = document.createElement('td')
        tdName.className = 't-name'
        tdName.textContent = (level === 2 ? '　└ ' : level === 1 ? '├ ' : '') + name
        if (bold) tdName.style.fontWeight = '500'
        tr.appendChild(tdName)
        const tdSize = document.createElement('td')
        tdSize.className = 't-size'
        tdSize.textContent = size || '0 B'
        tr.appendChild(tdSize)
        const tdFiles = document.createElement('td')
        tdFiles.className = 't-files'
        tdFiles.textContent = files === '' || files === undefined ? '' : String(files)
        tr.appendChild(tdFiles)
        const tdBar = document.createElement('td')
        tdBar.className = 't-bar'
        tdBar.textContent = pct === undefined || pct === null ? '' : `${pct}%`
        tr.appendChild(tdBar)
        tbody.appendChild(tr)
      }
      const rt = d.rootTotal || { bytes: 0, text: '0 B', files: 0 }
      addRow('程序目录', rt.text || '0 B', rt.files || '', 100, 0, true)
      const parts = d.parts || []
      for (const p of parts) {
        addRow(p.name, p.text, p.files || '', p.pct, 1, false)
        for (const ch of (p.children || [])) addRow(ch.name, ch.text, ch.files || '', ch.pct, 2, false)
      }
      table.appendChild(tbody)
      treeBox.appendChild(table)
    }
    const refresh = async (force) => {
      if (!api || !api.disk || typeof api.disk.usage !== 'function') {
        if (prog) { prog.hidden = false; prog.textContent = '磁盘统计服务未连接：请确认应用主进程已启动' }
        return
      }
      if (prog) { prog.hidden = false; prog.textContent = '正在统计…' }
      try {
        const d = await api.disk.usage(force ? { force: true } : {})
        if (prog) { prog.hidden = true; prog.textContent = '' }
        renderTree(d)
      } catch (e) {
        if (prog) { prog.hidden = false; prog.textContent = '统计失败：' + (e && e.message ? e.message : String(e)) }
      }
    }
    window._refreshDiskUsageNow = () => { void refresh(false) }
    const refreshBtn = document.getElementById('btn-disk-refresh')
    if (refreshBtn) refreshBtn.addEventListener('click', () => { void refresh(true) })
    const cleanBtn = document.getElementById('btn-disk-clean')
    if (cleanBtn) {
      cleanBtn.addEventListener('click', async () => {
        if (!api || !api.disk || typeof api.disk.cleanRenewable !== 'function') {
          toast('清理缓存服务未连接：请确认应用主进程已启动', { kind: 'warn' })
          return
        }
        if (!confirm('清理缓存？\n\n将删除可自动重建的临时文件（导图、总结、建议缓存、视频下载缓存、抽帧副本），不会删除课程记录、对话、设置、录音或导出文件。\n\n被应用占用的部分会在关闭应用后自动删除。')) return
        cleanBtn.disabled = true
        setBtnBusyIcon(cleanBtn, true, '清理中…')
        try {
          const r = await api.disk.cleanRenewable()
          try { if (typeof window.__sbInvalidateReviewViews === 'function') window.__sbInvalidateReviewViews('cache-clean') } catch {}
          if (logBox) {
            logBox.style.display = 'block'
            if (r && r.ok) {
              const lines = [`完成，释放 ${r.freed || '0 B'}，删除 ${r.files || 0} 个文件`]
              for (const d of (r.done || []).slice(0, 30)) lines.push('  · ' + d.label + '  ' + (d.text || ''))
              if (r.pendingCount > 0) lines.push(`剩余 ${r.pendingText || ''} 缓存将在应用退出后自动删除`)
              logBox.textContent = lines.join('\n')
            } else {
              logBox.textContent = '失败：' + ((r && r.error) || '未知')
            }
          }
          await refresh(true)
        } catch (e) {
          if (logBox) { logBox.style.display = 'block'; logBox.textContent = '失败：' + (e && e.message ? e.message : String(e)) }
        } finally {
          cleanBtn.disabled = false
          setBtnBusyIcon(cleanBtn, false)
        }
      })
    }
    mountDiskUsage.done = true
  }

  window.syncAiUI = syncAiUI
  window.clearTransientPopups = clearTransientPopups

  /* ---------- 图片全屏预览（运行时创建，z 120，009 §1.15.1） ---------- */

  function openImagePreview(src) {
    if (typeof openImagePreviewFull === 'function') return openImagePreviewFull(src)
  }
  window.openImagePreview = openImagePreview

  /* ---------- 弹层初始化 ---------- */

  function initModals() {
    for (const id of MODAL_IDS) {
      const mask = document.getElementById(id)
      if (!mask) continue
      mask.addEventListener('mousedown', (event) => {
        if (event.target !== mask) return
        if (mask.dataset.closing === '1') return
        if (id === 'modal-settings') return
        // 第103轮（§4）：单删确认框统一由 openDeleteChatModal 自己的唯一一套关闭逻辑处理（点遮罩/取消/Esc），
        // 这里不再重复 closeModal，避免同一次点击触发两次 uiLeaveMask 造成 token 竞态、二次打开卡在 opacity 0。
        if (id === 'modal-del-chat') return
        if (id === 'modal-expert' || id === 'modal-outline') return
        if (id === 'modal-setup') return
        if (id === 'modal-unsaved') { hideUnsaved(); return }
        if (id === 'modal-record') return
        if (id === 'mask-perf' && _perfForceMode && !_perfFailed) return
        closeModal(id)
      })
      for (const btn of mask.querySelectorAll('[data-close]')) {
        btn.addEventListener('click', () => closeModal(id))
      }
    }

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return
      if (event.isComposing || event.keyCode === 229 || imeJustEnded(event.target)) return
      // 011 §3.6：先收提示气泡，不 return，继续往下判
      closeAllTips()

      // 3. 未保存确认（z80）必须排在 model-pop 之前
      const unsaved = document.getElementById('modal-unsaved')
      if (unsaved && !unsaved.hidden) {
        event.preventDefault()
        hideUnsaved()
        return
      }

      // 4. 可见的 .model-pop
      if (closeVisibleModelPop()) {
        event.preventDefault()
        return
      }

      // 5. 图片预览自己处理 Esc（§1.15.1），全局分发器不连关两层
      const preview = document.getElementById('img-preview')
      if (preview && !preview.hidden) return

      // 6. 单删确认框自带 Esc 取消监听
      const delChat = document.getElementById('modal-del-chat')
      if (delChat && !delChat.hidden) return

      // 7. 快捷键捕获框自己消费 Esc
      if (event.target && event.target.closest && event.target.closest('.capturing')) return

      // 8. 设置抽屉：走未保存保护，不直接关
      const settingsMask = document.getElementById('modal-settings')
      if (settingsMask && !settingsMask.hidden) {
        event.preventDefault()
        tryLeaveSettings(() => closeDrawerModal('modal-settings'))
        return
      }

      // 9. 专家抽屉（含 7 页签复盘视图，统一单壳：Esc 关闭整个抽屉）
      const expert = document.getElementById('modal-expert')
      if (expert && !expert.hidden) {
        event.preventDefault()
        closeDrawerModal('modal-expert')
        return
      }

      // 11. 转码弹窗
      const media = document.getElementById('modal-media')
      if (media && !media.hidden && typeof closeMediaModal === 'function') {
        event.preventDefault()
        closeMediaModal()
        return
      }

      // 12. 安装弹窗
      const setup = document.getElementById('modal-setup')
      if (setup && !setup.hidden && typeof closeSetupModal === 'function') {
        event.preventDefault()
        closeSetupModal()
        return
      }

      // 13. 性能测试：强制模式未失败时不可 Esc 跳过
      const perf = document.getElementById('mask-perf')
      if (perf && !perf.hidden && typeof closePerfModal === 'function') {
        if (typeof _perfForceMode !== 'undefined' && _perfForceMode && !_perfFailed) return
        event.preventDefault()
        closePerfModal()
        return
      }
    })

    const btnSettings = document.getElementById('btn-settings')
    if (btnSettings) btnSettings.addEventListener('click', () => openSettings())
    const btnOpenLogs = document.getElementById('btn-open-logs')
    if (btnOpenLogs) {
      btnOpenLogs.addEventListener('click', async () => {
        try {
          const info = api && typeof api.info === 'function' ? await api.info() : null
          const dir = info && (info.logsDir || info.notesDir || info.dataDir)
          if (dir) {
            await openFolderSafely(dir, { label: '日志文件夹' })
            return
          }
          toast('应用信息缺少日志目录字段', { kind: 'warn' })
        } catch (err) {
          toast('打开日志文件夹失败：' + (err && err.message ? err.message : err), { kind: 'warn' })
        }
      })
    }
    const btnRecord = document.getElementById('btn-realtime-record')
    if (btnRecord) btnRecord.addEventListener('click', () => {
      if (window.__sbRecordState && window.__sbRecordState.active) { void stopRecordFlow(); return }
      openRecordModal()
    })
    const btnMedia = document.getElementById('btn-local-transcode')
    if (btnMedia) btnMedia.addEventListener('click', openMediaModal)

    initExpertShellOnce()
    initOutlineShellOnce()
    initRecordShellOnce()
    initMediaShellOnce()
    initSetupPerfShellOnce()
    initImagePreviewShellOnce()
    initSettingsUi()

    // 骨架阶段验证用入口；后续业务片按需替换
    window.__sbModal = {
      open: openModal,
      close: closeModal,
      hideAll: hideAllModals,
      openSettings,
      closeSettings: () => closeDrawerModal('modal-settings'),
      openExpertModal,
      openReviewInExpert,
      openOutlineModal,
      openRecordModal,
      closeRecordModal,
      openMediaModal,
      closeMediaModal,
      openSetupModal,
      closeSetupModal,
      openPerfModal,
      closePerfModal,
      openImagePreview,
      ids: MODAL_IDS.slice(),
    }
  }

  /* ---------- 输入区：拖图 / 附件 / 自动增高 / 发送键（008 §1.5.4） ---------- */

  function logErr(where, err) {
    try {
      console.error(`[${where}]`, err)
      if (api && typeof api.log === 'function') api.log(`[${where}] ${err && err.message ? err.message : err}`)
    } catch {}
  }

  const MAX_COMPOSER_INPUT_H = 198

  function autoGrow() {
    try {
      const input = document.getElementById('input')
      if (!input) return
      input.style.height = 'auto'
      input.style.height = `${Math.min(input.scrollHeight, MAX_COMPOSER_INPUT_H)}px`
      updateSendBtn()
    } catch (e) { logErr('autoGrow', e) }
  }

  function updateSendBtn() {
    const btn = document.getElementById('btn-send')
    const input = document.getElementById('input')
    if (!btn) return
    if (state.busy) {
      const owners = []
      for (const t of activeTasks.values()) if (t && (t.owner || t.kind)) owners.push(t.owner || t.kind)
      const label = owners.length ? `停止当前任务（${owners.slice(0, 2).join('、')}${owners.length > 2 ? '…' : ''}）` : '停止生成'
      btn.disabled = false
      btn.classList.add('is-busy')
      btn.title = label
      btn.setAttribute('aria-label', label)
    } else {
      const empty = !(input && input.value.trim()) && !state.image && !state.intent
      btn.disabled = empty
      btn.classList.remove('is-busy')
      btn.title = '发送'
      btn.setAttribute('aria-label', '发送')
    }
  }
  window.updateSendBtn = updateSendBtn

  function saveDraft(chatId, draft) {
    if (!chatId) return
    if (!(state.drafts instanceof Map)) state.drafts = new Map()
    const intent = draft && draft.intent && draft.intent.id ? draft.intent : null
    state.drafts.set(chatId, {
      text: draft && typeof draft.text === 'string' ? draft.text : '',
      image: draft && draft.image ? draft.image : null,
      ...(intent ? { intent } : {}),
    })
  }

  function restoreDraft(chatId) {
    const input = document.getElementById('input')
    const d = chatId && state.drafts instanceof Map ? state.drafts.get(chatId) : null
    if (input) input.value = d && typeof d.text === 'string' ? d.text : ''
    state.image = d && d.image ? d.image : null
    state.intent = d && d.intent && d.intent.id ? d.intent : null
    try { if (typeof renderComposerIntents === 'function') renderComposerIntents() } catch {}
    renderAttach()
    autoGrow()
    updateSendBtn()
  }

  function renderAttach() {
    const attach = document.getElementById('attach')
    const thumb = document.getElementById('attach-thumb')
    const nameEl = document.getElementById('attach-name')
    const img = state.image
    if (!img) {
      if (attach) attach.hidden = true
      if (thumb) thumb.removeAttribute('src')
      updateSendBtn()
      return
    }
    if (attach) attach.hidden = false
    if (thumb) thumb.src = img.dataUrl || ''
    if (nameEl) {
      const kb = Math.round(((img.dataUrl || '').length * 0.75) / 1024)
      nameEl.textContent = `${img.name || '图片'} · ${kb} KB`
    }
    updateSendBtn()
  }

  const MAX_EDGE = 1600
  const MAX_BYTES = 4 * 1024 * 1024
  const MAX_RAW_IMAGE_BYTES = 40 * 1024 * 1024
  // Bug42：附件白名单唯一真源（文件选择器 accept / 拖入 / 粘贴 / useImageFile 共用）
  const ATTACH_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  const ATTACH_IMAGE_ACCEPT = ATTACH_IMAGE_TYPES.join(',')
  const ATTACH_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

  function validateChatAttachment(file) {
    if (!file) return { ok: false, code: 'empty', message: '没有选择文件' }
    const name = String(file.name || '剪贴板图片')
    const type = String(file.type || '').toLowerCase()
    const size = Number(file.size) || 0
    const extOk = ATTACH_IMAGE_EXT_RE.test(name)
    const mimeOk = !type || ATTACH_IMAGE_TYPES.includes(type)
    if (!extOk || !mimeOk) return { ok: false, code: 'type', message: `仅支持 PNG / JPG / WebP / GIF 图片（${name} 不支持）` }
    if (size > MAX_RAW_IMAGE_BYTES) return { ok: false, code: 'size', message: `图片过大（超过 40 MB）：${name}` }
    if (size <= 0) return { ok: false, code: 'empty', message: `文件为空：${name}` }
    return { ok: true, name, type, size }
  }
  window.validateChatAttachment = validateChatAttachment
  let _imgSeq = 0

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      try {
        const fr = new FileReader()
        fr.onload = () => resolve(String(fr.result || ''))
        fr.onerror = () => reject(new Error('读取图片失败'))
        fr.readAsDataURL(file)
      } catch {
        reject(new Error('读取图片失败'))
      }
    })
  }

  function loadImg(src) {
    return new Promise((resolve, reject) => {
      try {
        const im = new Image()
        im.onload = () => resolve(im)
        im.onerror = () => reject(new Error('图片解码失败'))
        im.src = src
      } catch {
        reject(new Error('图片解码失败'))
      }
    })
  }

  async function shrinkImage(dataUrl) {
    const im = await loadImg(dataUrl)
    const long = Math.max(im.width, im.height)
    if (long <= MAX_EDGE && dataUrl.length <= MAX_BYTES) return dataUrl
    const scale = Math.min(1, MAX_EDGE / long)
    const w = Math.max(1, Math.round(im.width * scale))
    const h = Math.max(1, Math.round(im.height * scale))
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const g = c.getContext('2d')
    if (!g) return dataUrl
    g.fillStyle = '#fff'
    g.fillRect(0, 0, w, h)
    g.drawImage(im, 0, 0, w, h)
    return c.toDataURL('image/jpeg', 0.86)
  }

  async function useImageFile(file) {
    if (!file) return false
    const v = validateChatAttachment(file)
    if (!v.ok) throw new Error(v.message)
    const my = ++_imgSeq
    const raw = await readFileAsDataUrl(file)
    if (my !== _imgSeq) return false
    let shrunk = ''
    try {
      shrunk = await shrinkImage(raw)
    } catch {
      throw new Error('无法读取这张图片，请换一张 PNG / JPG / WebP / GIF')
    }
    if (my !== _imgSeq) return false
    if (!shrunk || !/^data:image\//i.test(shrunk)) throw new Error('无法读取这张图片，请换一张 PNG / JPG / WebP / GIF')
    state.image = { dataUrl: shrunk, name: file.name || '剪贴板图片' }
    renderAttach()
    const input = document.getElementById('input')
    saveDraft(state.activeId, { text: input ? input.value : '', image: state.image, intent: state.intent })
    return true
  }
  window.useImageFile = useImageFile

  function clearImage() {
    ++_imgSeq
    state.image = null
    renderAttach()
    const input = document.getElementById('input')
    saveDraft(state.activeId, { text: input ? input.value : '', image: null, intent: state.intent })
  }

  const activeTasks = new Map()
  let _taskSeq = 0
  function syncBusyFromTasks() {
    state.busy = activeTasks.size > 0 || _busyDepth > 0
    try { updateSendBtn() } catch {}
  }
  function beginTask(kind, owner, cancel) {
    const id = `task-${++_taskSeq}`
    activeTasks.set(id, { kind: String(kind || 'task'), owner: String(owner || ''), cancel: typeof cancel === 'function' ? cancel : null })
    syncBusyFromTasks()
    return id
  }
  function endTask(id) {
    if (!id) return false
    if (!activeTasks.delete(id)) return false
    syncBusyFromTasks()
    return true
  }
  window.__sbTasks = {
    list: () => Array.from(activeTasks.entries()).map(([id, t]) => ({ id, kind: t.kind, owner: t.owner })),
    begin: beginTask,
    end: endTask,
    activeCount: () => activeTasks.size,
  }

  function setBusy(on) {
    _busyDepth = Math.max(0, _busyDepth + (on ? 1 : -1))
    syncBusyFromTasks()
  }
  window.__sbSetBusy = setBusy

  async function abortGenerating() {
    if (typeof window.__sbAbortGenerating === 'function') {
      try { window.__sbAbortGenerating() } catch {}
    }
    const chatId = (_streamLock && _streamLock.ownerId) || state.activeId || ''
    const jobs = []
    // ① AI 对话 / 导图 / 总结 / 建议
    jobs.push((async () => {
      try {
        if (api && api.ai && typeof api.ai.abort === 'function') await api.ai.abort({ chatId })
        else if (api && typeof api.aiAbort === 'function') await api.aiAbort({ chatId })
      } catch (err) { console.error('[ai:abort] 失败', err) }
      try { if (api && api.review && typeof api.review.abort === 'function') await api.review.abort() } catch {}
    })())
    // ② 专家生成
    if (expertActiveRun.runId || expertState.runId) {
      jobs.push((async () => { try { await cancelExpertTask() } catch {} })())
    }
    // ③ 媒体 / URL 转写
    const mediaTaskIds = []
    for (const [id, t] of activeTasks.entries()) if (t && (t.kind === 'media' || t.kind === 'url')) mediaTaskIds.push(id)
    let mediaCancelOk = false
    jobs.push((async () => {
      try {
        if (api && api.media && typeof api.media.cancel === 'function') {
          const r = await api.media.cancel()
          if (r && r.ok) mediaCancelOk = true
        }
      } catch {}
      try { if (api && api.url && typeof api.url.cancel === 'function') await api.url.cancel() } catch {}
    })())
    // ④ 录制课程：满最短 30 秒点击=正常停止并转写；不足 30 秒点击=强制中途停止并丢弃（不保存不转写）
    if (window.__sbRecordState && window.__sbRecordState.active) {
      jobs.push((async () => { try { await stopRecordFlow() } catch {} })())
    }
    // ⑤ 扩展抓取
    jobs.push((async () => {
      try {
        if (api && api.capture && typeof api.capture.cancel === 'function') await api.capture.cancel()
        else if (api && api.capture && typeof api.capture.abort === 'function') await api.capture.abort({ reason: 'user-stop' })
      } catch {}
    })())
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise((r) => setTimeout(r, 4500)),
    ])
    // AI 对话深度计数无条件复位；若媒体/抓取已确认取消但终态事件迟到，兜底释放
    _busyDepth = 0
    if (mediaCancelOk) {
      setTimeout(() => {
        for (const id of mediaTaskIds) if (activeTasks.has(id)) {
          endTask(id)
          try { if (api && typeof api.log === 'function') api.log('[ui] 取消后兜底释放媒体任务 ' + id) } catch {}
        }
      }, 1200)
    }
    syncBusyFromTasks()
    try { if (api && typeof api.log === 'function') api.log('[ui] 用户点停止（AI/专家/媒体/录音/抓取全覆盖） tasks=' + activeTasks.size) } catch {}
    if (activeTasks.size > 0) {
      const names = Array.from(activeTasks.values()).map((t) => t.owner || t.kind).join('、')
      toast(`部分任务仍在收尾：${names}`, { kind: 'warn' })
    }
  }

  function makeThumb(dataUrl) {
    return new Promise((resolve) => {
      try {
        const img = new Image()
        img.onload = () => {
          try {
            const max = 240
            const scale = Math.min(1, max / Math.max(img.width || 1, img.height || 1))
            const canvas = document.createElement('canvas')
            canvas.width = Math.max(1, Math.round((img.width || 1) * scale))
            canvas.height = Math.max(1, Math.round((img.height || 1) * scale))
            const ctx = canvas.getContext('2d')
            if (!ctx) return resolve('')
            ctx.fillStyle = '#ffffff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
            resolve(canvas.toDataURL('image/jpeg', 0.7))
          } catch { resolve('') }
        }
        img.onerror = () => resolve('')
        img.src = dataUrl
      } catch { resolve('') }
    })
  }

  function sourceMeta(r, observed) {
    const result = r && typeof r === 'object' ? r : {}
    const srcs = Array.isArray(result.sources) && result.sources.length
      ? result.sources
      : (Array.isArray(result.context) && result.context.length
        ? result.context
        : (observed && Array.isArray(observed.sources) ? observed.sources : []))
    const meta = {}
    if (srcs.length) meta.context = srcs
    if (result.webSearch || (observed && observed.webSearch)) meta.webSearch = true
    if (result.noSource) meta.noSource = true
    if (!srcs.length && !meta.webSearch && (result.noSource || result.noWebReason || (observed && observed.barShown))) meta.noSource = true
    if (result.noWebReason) meta.noWebReason = result.noWebReason
    return meta
  }

  async function askAI(image, forceCourse, ownerId) {
    if (!api || !api.ai || typeof api.ai.chat !== 'function') {
      const errText = 'AI 接入不可用（缺少 api.ai.chat）'
      const m = { role: 'assistant', content: errText, error: true, at: Date.now() }
      if (state.activeId === ownerId) {
        state.messages.push(m)
        renderThread()
      }
      try { await api.chats.append({ id: ownerId, message: m }) } catch {}
      await refreshChats()
      return { ok: false, error: errText }
    }

    setBusy(true)
    const reqId = ++_reqSeq
    _streamLock = { ownerId, reqId, holder: null }
    // 发送前再检查一次上下文占用：达到阈值先自动压缩较早对话，避免超限请求
    try {
      const cs = readCtxSettings()
      const limitChars = Math.max(1, cs.limitTokens * CTX_CHARS_PER_TOKEN)
      let usedChars = 0
      for (const m of state.messages) usedChars += String((m && m.content) || '').length
      const pct = Math.round((usedChars / limitChars) * 100)
      if (pct >= cs.compressAt) await compressContextIfNeeded(pct, cs.compressAt)
    } catch (e) { logErr('compressContext.pre', e) }
    const payload = []
    for (const m of state.messages) {
      if (!m || typeof m !== 'object') continue
      if (m.kind === 'compressed' || m.kind) continue
      const role = m.role === 'assistant' ? 'assistant' : 'user'
      let content = m.content
      if (role === 'assistant') {
        if (typeof content !== 'string' || !content.trim()) continue
        content = HIST_MARK + stripTrailingAside(content)
      }
      payload.push({ role, content: content == null ? '' : String(content) })
    }

    const thread = document.getElementById('thread')
    const hero = document.getElementById('hero')
    if (hero) hero.hidden = true
    const holder = el('div', 'msg assistant')
    const who = el('div', 'who')
    who.appendChild(speakerTag('assistant'))
    who.appendChild(el('span', null, new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })))
    if (image) who.appendChild(el('span', 'who-tag', '识图'))
    holder.appendChild(who)
    const thinkBar = el('div', 'think-bar')
    const thinkDot = el('span', 'think-dot pulse')
    const thinkText = el('span', 'think-text', '正在分析请求…')
    thinkBar.appendChild(thinkDot)
    thinkBar.appendChild(thinkText)
    holder.appendChild(thinkBar)
    const bubble = el('div', 'bubble')
    const bubbleText = el('div', 'bubble-text', image ? '识别图片文字并核对课程内容（约 30～60 秒）…' : '')
    if (image) bubbleText.prepend(iconSpan('image', 14))
    bubble.appendChild(bubbleText)
    holder.appendChild(bubble)
    if (thread) {
      thread.appendChild(holder)
      scrollToBottom()
    }
    _streamLock.holder = holder

    let acc = ''
    let reasoningAcc = ''
    let pending = 0
    let firstTokenMs = 0
    let thinkStreaming = false
    let thinkTimer = 0
    const tStart = performance.now()
    const modelSwitches = []
    const observed = { sources: [], webSearch: false, barShown: false }
    const paintThinkElapsed = () => {
      if (!thinkBar.isConnected) return
      if (!thinkStreaming && !reasoningAcc) return
      thinkText.textContent = '深度求索中，用时 ' + fmtCost(performance.now() - tStart)
    }
    // 深度思考计时：每 200ms 刷新一次（此前只在首个 token 事件时算一次，导致永远停在 1 秒）
    thinkTimer = setInterval(paintThinkElapsed, 200)
    const markDone = () => {
      if (thinkTimer) { clearInterval(thinkTimer); thinkTimer = 0 }
      thinkDot.classList.remove('pulse')
      thinkBar.classList.add('done')
      thinkBar.classList.remove('streaming')
      setTimeout(() => { try { thinkBar.remove() } catch {} }, 260)
    }
    const paint = () => {
      pending = 0
      bubbleText.innerHTML = renderRich(acc)
      bubbleText.classList.add('sb-caret')
      if (!_userPaused && _scrollFollow) scrollToBottom()
    }
    const handler = (e) => {
      if (!e || typeof e !== 'object') return
      if (e.chatId && e.chatId !== ownerId) return
      try {
        if (e.type === 'delta') {
          if (e.kind === 'reasoning') {
            reasoningAcc += String(e.text || '')
            let fold = holder.querySelector('.think-fold')
            if (!fold) {
              fold = el('div', 'think-fold running')
              const head = el('button', 'think-fold-head')
              head.type = 'button'
              head.setAttribute('aria-expanded', 'false')
              const chev = el('span', 'think-fold-chevron', '▸')
              const label = el('span', 'think-fold-label', '正在分析请求…')
              head.appendChild(chev)
              head.appendChild(label)
              const body = el('div', 'think-fold-body')
              body.hidden = true
              head.addEventListener('click', () => {
                body.hidden = !body.hidden
                head.setAttribute('aria-expanded', String(!body.hidden))
                chev.textContent = body.hidden ? '▸' : '▾'
              })
              fold.appendChild(head)
              fold.appendChild(body)
              holder.insertBefore(fold, bubble)
            }
            const body = fold.querySelector('.think-fold-body')
            if (body) body.textContent = reasoningAcc
          } else {
            acc += String(e.text || '')
            if (!pending) pending = requestAnimationFrame(paint)
          }
        } else if (e.type === 'stage') {
          if (e.stage === 'thinking') {
            thinkText.textContent = '正在分析请求…'
            thinkDot.classList.add('pulse')
          } else if (e.stage === 'streaming') {
            if (!firstTokenMs) firstTokenMs = Number(e.firstTokenMs) || Math.round(performance.now() - tStart)
            thinkBar.classList.add('streaming')
            thinkStreaming = true
            thinkText.textContent = '深度求索中，用时 ' + fmtCost(performance.now() - tStart)
          } else if (e.stage === 'model-switch' && e.text) {
            modelSwitches.push(String(e.text))
          }
        } else if (e.type === 'sources') {
          observed.sources = Array.isArray(e.sources) ? e.sources : []
          observed.webSearch = Boolean(e.webSearch)
          if ((Array.isArray(e.sources) || e.webSearch) && !bubble.querySelector('.src-idbar')) {
            bubble.insertBefore(buildSrcIdBar(e.sources || [], { webSearch: e.webSearch, via: e.via, itemCount: e.itemCount, engine: e.engine }), bubble.firstChild)
            observed.barShown = true
          }
        }
      } catch (err) {
        console.error('[ai:event] 处理失败', err)
      }
    }

    let off = null
    if (api.ai && typeof api.ai.onEvent === 'function') {
      try { off = api.ai.onEvent(handler) } catch {}
    }
    let r
    try {
      const ownerChat = (Array.isArray(state.chats) ? state.chats : []).find((c) => c.id === ownerId)
      const projectId = ownerChat && ownerChat.projectId ? String(ownerChat.projectId) : undefined
      try { window.__sbLastAiRequest = { chatId: ownerId, projectId: projectId || null, messageCount: payload.length } } catch {}
      r = await api.ai.chat({
        chatId: ownerId,
        messages: payload,
        image: image || undefined,
        forceCourse: forceCourse || undefined,
        projectId,
      })
    } catch (err) {
      r = { ok: false, error: err && err.message ? err.message : String(err) }
    }
    if (typeof off === 'function') { try { off() } catch {} }
    if (pending) { cancelAnimationFrame(pending); pending = 0 }
    markDone()
    bubbleText.classList.remove('sb-caret')
    if (!r || typeof r !== 'object') r = { ok: false, error: '回答失败（未知原因）' }

    let finalMsg = null
    if (r.aborted === true) {
      const raw = r.reply && String(r.reply).trim() ? String(r.reply) : acc
      const txt = stripTrailingAside(raw && raw.trim() ? raw : '（已停止生成，没有收到内容）')
      if (!bubbleText.textContent.trim() && !acc.trim()) {
        bubbleText.textContent = '（已停止生成，没有收到内容）'
        bubbleText.style.color = 'var(--text-faint)'
      } else {
        bubbleText.innerHTML = renderRich(txt)
      }
      holder.appendChild(el('div', 'msg-stopped-note', '已停止生成'))
      finalMsg = { role: 'assistant', content: txt, aborted: true, at: Date.now(), ...sourceMeta(r, observed) }
      if (modelSwitches.length) finalMsg.modelSwitches = modelSwitches.slice()
      if (reasoningAcc.trim() || r.reasoning) finalMsg.reasoning = String(reasoningAcc || r.reasoning).slice(0, 20000)
      if (Number(r.elapsedMs)) {
        finalMsg.elapsedMs = Number(r.elapsedMs)
        finalMsg.firstTokenMs = Number(r.firstTokenMs) || firstTokenMs
      }
      if (r.usage) finalMsg.usage = r.usage
    } else if (!r.ok) {
      thinkBar.classList.add('failed')
      const errText = String(r.error || '回答失败（未知原因）')
      bubbleText.textContent = errText
      bubbleText.style.color = 'var(--err)'
      finalMsg = { role: 'assistant', content: errText, error: true, at: Date.now(), ...sourceMeta(r, observed) }
      if (modelSwitches.length) finalMsg.modelSwitches = modelSwitches.slice()
    } else {
      const reply = r.reply != null ? String(r.reply) : acc
      const txt = stripTrailingAside(reply)
      bubbleText.innerHTML = renderRich(txt)
      if (!firstTokenMs && Number(r.firstTokenMs)) firstTokenMs = Number(r.firstTokenMs)
      const srcs = Array.isArray(r.sources) ? r.sources : (Array.isArray(r.context) ? r.context : [])
      const oldBar = bubble.querySelector('.src-idbar')
      if (oldBar) oldBar.remove()
      if (srcs.length) bubble.insertBefore(buildSrcIdBar(srcs), bubble.firstChild)
      else if (r.noWebReason) bubble.insertBefore(buildSrcIdBar([], { webSearch: false, reason: r.noWebReason }), bubble.firstChild)
      else if (r.webSearch) bubble.insertBefore(buildSrcIdBar([], { webSearch: true, via: r.fallbackVia, itemCount: r.fallbackItemCount, engine: r.fallbackEngine }), bubble.firstChild)
      else if (r.noSource) bubble.insertBefore(buildSrcIdBar([]), bubble.firstChild)
      finalMsg = { role: 'assistant', content: txt, at: Date.now(), ...sourceMeta(r, observed) }
      if (modelSwitches.length) finalMsg.modelSwitches = modelSwitches.slice()
      if (reasoningAcc.trim()) finalMsg.reasoning = reasoningAcc.slice(0, 20000)
      if (Number(r.elapsedMs)) {
        finalMsg.elapsedMs = Number(r.elapsedMs)
        finalMsg.firstTokenMs = Number(r.firstTokenMs) || 0
      }
      if (r.usage) finalMsg.usage = r.usage
      if (r.webSearch) finalMsg.webSearch = true
      if (r.noSource) finalMsg.noSource = true
      if (Number(r.contextChars)) finalMsg.contextChars = Number(r.contextChars)
      if (r.noWebReason) finalMsg.noWebReason = r.noWebReason
      if (r.degraded) {
        finalMsg.degraded = true
        if (r.degradeReason) finalMsg.degradeReason = String(r.degradeReason)
      }
      if (Array.isArray(finalMsg.context) && finalMsg.context.length) appendCtxRow(holder, finalMsg.context)
    }

    let replacedInPlace = false
    try {
      if (state.activeId === ownerId) {
        state.messages.push(finalMsg)
        if ((_userPaused || !_scrollFollow) && holder && holder.isConnected) {
          // 用户正在上翻历史：只替换当前回答 DOM，不整表重建，避免位置跳动/选区丢失
          const fresh = renderMessage(finalMsg)
          holder.replaceWith(fresh)
          updateTopTitle()
          updateJumpLatest()
          replacedInPlace = true
        } else {
          renderThread()
        }
      }
      const saved = await api.chats.append({ id: ownerId, message: finalMsg })
      if (!saved || saved.id !== ownerId) {
        console.error('[chat] 保存助手回复失败')
        toast('会话已不存在，回答未保存', { kind: 'warn' })
        try { await refreshChats() } catch {}
      }
    } catch (err) {
      console.error('[chat] 保存助手回复异常', err)
    }
    try { await refreshChats() } catch {}
    if (state.activeId === ownerId && !(replacedInPlace && (_userPaused || !_scrollFollow))) renderThread()
    if (_streamLock && _streamLock.reqId === reqId) _streamLock = null
    setBusy(false)
    if (state._pendingExternal) {
      state._pendingExternal = false
      try {
        const cid = state.activeId
        if (cid && api && api.chats && typeof api.chats.get === 'function') {
          const full = await api.chats.get({ id: cid })
          if (state.activeId === cid && full) {
            state.messages = Array.isArray(full.messages) ? full.messages : []
            renderThread()
          }
        }
      } catch {}
    }
    return r
  }

  async function sendMessage() {
    const input = document.getElementById('input')
    if (!input) return false
    const text = input.value.trim()
    if ((!text && !state.image && !state.intent) || state.busy || _sendInFlight) return false
    try { showComposerGuide() } catch {}
    _sendInFlight = (async () => {
      try {
        if (!state.activeId) {
          const created = await newChat()
          if (!created || created.blocked) return false
        }
        const ownerId = state.activeId
        if (!ownerId) return false
        if (state.intent) return await sendIntentMessage(ownerId, text, state.intent)
        // 未手动选指令时：识别「生成思维导图/课件/演示/论文…」直接调用应用内对应功能，不落到普通 AI 文本问答
        const autoIntent = !state.image ? detectAppIntentFromText(text) : null
        if (autoIntent) {
          state.intent = autoIntent
          try { renderComposerIntents() } catch {}
          return await sendIntentMessage(ownerId, text, autoIntent)
        }
        let image = null
        if (state.image) image = state.image.dataUrl || null
        const msg = { role: 'user', content: text, at: Date.now() }
        if (image) {
          msg.hasImage = true
          try {
            const thumb = await makeThumb(image)
            if (thumb) msg.thumb = thumb
          } catch {}
          try {
            if (api.chats && typeof api.chats.saveImage === 'function') {
              const sv = await api.chats.saveImage({ chatId: ownerId, at: msg.at, dataUrl: image })
              if (sv && sv.ok) msg.imgFile = sv.file
            }
          } catch {}
        }
        if (state.activeId === ownerId) state.messages.push(msg)
        let saved = null
        try {
          saved = await api.chats.append({ id: ownerId, message: msg })
        } catch (err) {
          console.error('[chat] 用户消息落盘失败', err)
        }
        if (!saved || saved.id !== ownerId) {
          if (state.activeId === ownerId) {
            const idx = state.messages.indexOf(msg)
            if (idx >= 0) state.messages.splice(idx, 1)
          }
          toast('发送失败：消息未保存，请重试')
          return false
        }
        if (state.activeId === ownerId) {
          input.value = ''
          clearImage()
          state.drafts.delete(ownerId)
          autoGrow()
          resumeFollow()
          renderThread()
          scrollToBottom(true)
        }
        await refreshChats()
        if (state.activeId === ownerId) updateTopTitle()
        const courseSel = document.getElementById('course-select')
        const forceCourse = (courseSel && courseSel.value) || ''
        return await askAI(image, forceCourse, ownerId)
      } catch (err) {
        console.error('[send] 发送异常', err)
        toast('发送失败：' + (err && err.message ? err.message : err))
        return false
      } finally {
        _sendInFlight = null
      }
    })()
    return _sendInFlight
  }
  window.sendMessage = sendMessage
  window.newChat = newChat
  window.abortGenerating = abortGenerating

  /* ================= F1：输入区“＋/”动作菜单、课程记录上下文与学习成果联动 ================= */

  const COMPOSER_INTENTS = [
    { id: 'outline', label: '知识导图', aliases: ['导图', 'map'], desc: '按主题整理想法与要点', icon: 'git-merge', module: 'outline' },
    { id: 'summary', label: '课程总结', aliases: ['总结', 'summary'], desc: '生成一页复习总结', icon: 'file-text', module: 'summary' },
    { id: 'advice', label: '学习建议', aliases: ['建议', 'advice'], desc: '找出薄弱点并给复习路线', icon: 'check', module: 'advice' },
    { id: 'courseware', label: '教学课件', aliases: ['课件', 'courseware'], desc: '生成教学课件', icon: 'monitor', module: 'courseware' },
    { id: 'slides', label: '演示文稿', aliases: ['演示', 'slides'], desc: '生成演示文稿', icon: 'layout-template', module: 'slides' },
    { id: 'research', label: '学术研究', aliases: ['研究', 'research'], desc: '生成研究报告', icon: 'search', module: 'research' },
    { id: 'paper', label: '论文写作', aliases: ['论文', 'paper'], desc: '生成论文写作稿', icon: 'square-pen', module: 'paper' },
  ]
  const composerMenuState = { open: false, mode: 'plus', query: '', activeIndex: 0, items: [] }
  let _flowResolve = null

  // 聊天里直接说「生成一份思维导图 / 做个课件 / 写篇论文」等：第一时间走应用内学习成果功能，而不是当普通问答文本回答
  const APP_INTENT_NOUN_RE = {
    outline: /(思维导图|知识导图|脑图|导图)/,
    summary: /(课程总结|学习总结|复习总结|一页纸总结|复习卡)/,
    advice: /(学习建议|复习建议)/,
    courseware: /(教学课件|课件)/,
    slides: /(演示文稿|幻灯片|ppt)/i,
    research: /(研究报告|学术研究|调研报告)/,
    paper: /(论文初稿|论文写作|论文稿|论文)/,
  }
  function detectAppIntentFromText(text) {
    const raw = String(text || '').trim()
    if (!raw) return null
    // 「怎么做思维导图 / 什么是思维导图」这类问法当普通问答，不误触发生成
    if (/(怎么|如何|怎样|什么是|是什么|区别|介绍|教程)/.test(raw) && !/(帮我|给我|请帮我|麻烦)/.test(raw)) return null
    for (const it of COMPOSER_INTENTS) {
      const re = APP_INTENT_NOUN_RE[it.id]
      if (!re) continue
      const m = raw.match(re)
      if (!m) continue
      const before = m.index > 0 ? raw.slice(0, m.index) : ''
      const after = raw.slice((m.index || 0) + m[0].length)
      if (/(生成|做|画|制作|整理|梳理|创建|输出|来一份|来个|给我|帮我|我要|想要)/.test(before) || /(给我|帮我|发我|整理成|生成|输出)/.test(after)) return it
    }
    return null
  }
  window.__sbDetectAppIntent = detectAppIntentFromText

  const coursePickerState = {
    loaded: false,
    loading: false,
    error: '',
    items: [],
    value: '',
    label: '',
    open: false,
  }

  function composerActions() {
    return [
      {
        group: '添加资料',
        items: [
          { id: 'add-image', label: '添加图片', desc: 'PNG / JPG / WebP / GIF，≤40 MB', icon: 'image', run: () => { const f = document.getElementById('file-image'); if (f) f.click() } },
          { id: 'pick-course', label: '选择课程记录', desc: '只依据所选记录回答', icon: 'book', keepFocus: true, run: () => openCourseFromMenu() },
        ],
      },
      {
        group: '学习指令',
        items: COMPOSER_INTENTS.map((it) => ({ ...it, id: 'intent:' + it.id, keywords: it.aliases.concat([it.id, it.label]), run: () => setComposerIntent(it) })),
      },
      {
        group: '工具',
        items: [
          { id: 'tool-expert', label: '学习工具', desc: '导图、总结、课件、演示与论文', icon: 'bot', keywords: ['学习工具', '专家', 'expert'], run: () => { const b = document.getElementById('btn-expert-hub'); if (b) b.click() } },
          { id: 'tool-record', label: '录制课程', desc: '录制正在播放的网课声音', icon: 'mic', keywords: ['录制课程', '录音', 'record'], run: () => { const b = document.getElementById('btn-realtime-record'); if (b) b.click() } },
          { id: 'tool-transcode', label: '导入视频', desc: '把视频或音频转成课程记录', icon: 'file', keywords: ['导入视频', '转码', 'transcode'], run: () => { const b = document.getElementById('btn-local-transcode'); if (b) b.click() } },
          { id: 'more', label: '更多应用功能…', desc: '命令面板：项目 · 书籍 · 设置', icon: 'search', keywords: ['更多', 'more'], run: () => { const b = document.getElementById('btn-cmdk'); if (b) b.click() } },
        ],
      },
    ]
  }

  function openCourseFromMenu() {
    const host = document.getElementById('composer-course-host')
    if (host) host.hidden = false
    void openCoursePicker()
  }

  function clearCourseSelection() {
    const pick = document.getElementById('course-pick')
    const input = document.getElementById('course-picker-input')
    const sel = document.getElementById('course-select')
    coursePickerState.value = ''
    coursePickerState.label = ''
    if (pick) pick.classList.remove('picked')
    if (input) {
      input.value = ''
      input.readOnly = true
      input.placeholder = '日志选择'
    }
    if (sel) {
      sel.value = ''
      try { sel.dispatchEvent(new Event('change', { bubbles: true })) } catch {}
    }
    const host = document.getElementById('composer-course-host')
    if (host) host.hidden = false
    renderComposerIntents()
    const text = document.getElementById('input')
    saveDraft(state.activeId, { text: text ? text.value : '', image: state.image, intent: state.intent })
    updateSendBtn()
  }

  function flattenComposerActions(query) {
    const q = String(query || '').trim().toLowerCase()
    const out = []
    for (const g of composerActions()) {
      const items = g.items.filter((it) => {
        if (!q) return true
        const hay = [it.label, it.desc, ...(it.aliases || []), ...(it.keywords || [])].join(' ').toLowerCase()
        return hay.includes(q)
      })
      if (items.length) out.push({ group: g.group, items })
    }
    return out
  }

  function renderComposerIntents() {
    const box = document.getElementById('composer-intents')
    if (!box) return
    box.textContent = ''
    const intent = state.intent
    if (!intent) { box.hidden = true; return }
    box.hidden = false
    if (intent) {
      const chip = el('span', 'intent-chip')
      chip.appendChild(iconSpan(intent.icon || 'file-text', 13))
      chip.appendChild(el('span', 'intent-chip-label', intent.label))
      const x = el('button', 'intent-chip-del', '×')
      x.type = 'button'
      x.setAttribute('aria-label', '移除' + intent.label + '指令')
      x.addEventListener('click', () => { state.intent = null; renderComposerIntents(); saveDraft(state.activeId, { text: (document.getElementById('input') || {}).value || '', image: state.image, intent: null }); updateSendBtn() })
      chip.appendChild(x)
      box.appendChild(chip)
    }
  }

  function setComposerIntent(intent) {
    if (!intent) return
    const had = state.intent
    state.intent = intent
    renderComposerIntents()
    const input = document.getElementById('input')
    saveDraft(state.activeId, { text: input ? input.value : '', image: state.image, intent })
    updateSendBtn()
    if (had && had.id !== intent.id) toast('已改为：' + intent.label)
  }

  function closeComposerMenu() {
    const menu = document.getElementById('composer-action-menu')
    const plus = document.getElementById('btn-composer-plus')
    composerMenuState.open = false
    composerMenuState.query = ''
    composerMenuState.items = []
    composerMenuState.activeIndex = 0
    if (menu) { menu.hidden = true; menu.textContent = '' }
    if (plus) plus.setAttribute('aria-expanded', 'false')
  }

  function renderComposerMenu() {
    const menu = document.getElementById('composer-action-menu')
    if (!menu) return
    const groups = flattenComposerActions(composerMenuState.mode === 'slash' ? composerMenuState.query : '')
    const flat = []
    menu.textContent = ''
    for (const g of groups) {
      menu.appendChild(el('div', 'cam-group', g.group))
      for (const it of g.items) {
        flat.push(it)
        const idx = flat.length - 1
        const row = el('button', 'cam-item' + (idx === composerMenuState.activeIndex ? ' active' : ''))
        row.type = 'button'
        row.setAttribute('role', 'menuitem')
        row.dataset.actionId = it.id
        row.id = 'cam-item-' + idx
        row.appendChild(iconSpan(it.icon || 'file-text', 16))
        row.appendChild(el('span', 'cam-label', it.label))
        row.appendChild(el('span', 'cam-desc', it.desc || ''))
        row.addEventListener('mouseenter', () => { composerMenuState.activeIndex = idx; syncComposerMenuActive() })
        row.addEventListener('mousedown', (event) => event.preventDefault())
        row.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); chooseComposerItem(it) })
        menu.appendChild(row)
      }
    }
    if (!flat.length) menu.appendChild(el('div', 'cam-empty', '没有匹配的功能，按 Esc 关闭'))
    composerMenuState.items = flat
    if (composerMenuState.activeIndex >= flat.length) composerMenuState.activeIndex = Math.max(0, flat.length - 1)
    syncComposerMenuActive()
  }

  function syncComposerMenuActive() {
    const menu = document.getElementById('composer-action-menu')
    if (!menu) return
    const rows = Array.from(menu.querySelectorAll('.cam-item'))
    rows.forEach((r, i) => {
      r.classList.toggle('active', i === composerMenuState.activeIndex)
      if (i === composerMenuState.activeIndex) { try { r.scrollIntoView({ block: 'nearest' }) } catch {} }
    })
    const input = document.getElementById('input')
    if (input && composerMenuState.open) {
      const active = rows[composerMenuState.activeIndex]
      if (active) input.setAttribute('aria-activedescendant', active.id)
      else input.removeAttribute('aria-activedescendant')
    }
  }

  function openComposerMenu(mode, query) {
    const menu = document.getElementById('composer-action-menu')
    const plus = document.getElementById('btn-composer-plus')
    if (!menu) return
    composerMenuState.open = true
    composerMenuState.mode = mode || 'plus'
    composerMenuState.query = String(query || '')
    composerMenuState.activeIndex = 0
    menu.hidden = false
    if (plus) plus.setAttribute('aria-expanded', 'true')
    renderComposerMenu()
  }

  function composerMenuKey(event) {
    if (!composerMenuState.open) return false
    const k = event.key
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      event.preventDefault()
      const n = composerMenuState.items.length
      if (n) composerMenuState.activeIndex = (composerMenuState.activeIndex + (k === 'ArrowDown' ? 1 : -1) + n) % n
      syncComposerMenuActive()
      return true
    }
    if (k === 'Enter') {
      if (imeBusy(event)) return true
      event.preventDefault()
      const it = composerMenuState.items[composerMenuState.activeIndex]
      if (it) chooseComposerItem(it)
      return true
    }
    if (k === 'Escape') {
      event.preventDefault()
      closeComposerMenu()
      const plus = document.getElementById('btn-composer-plus')
      if (plus) { try { plus.focus() } catch {} }
      return true
    }
    if (k === 'Tab') {
      closeComposerMenu()
      return false
    }
    if (k === 'Backspace' && composerMenuState.mode === 'slash' && !composerMenuState.query) {
      event.preventDefault()
      const input = document.getElementById('input')
      const trig = input ? findSlashTrigger(input.value, input.selectionStart) : null
      if (input && trig) {
        input.value = input.value.slice(0, trig.start) + input.value.slice(input.selectionStart)
        try { input.setSelectionRange(trig.start, trig.start) } catch {}
        saveDraft(state.activeId, { text: input.value, image: state.image, intent: state.intent })
        autoGrow()
      }
      closeComposerMenu()
      return true
    }
    return false
  }

  function findSlashTrigger(value, cursor) {
    const v = String(value || '')
    const c = Number.isFinite(Number(cursor)) ? Number(cursor) : v.length
    const before = v.slice(0, c)
    const slash = before.lastIndexOf('/')
    if (slash < 0) return null
    const prev = slash > 0 ? before[slash - 1] : ''
    if (prev && !/\s/.test(prev)) return null
    const q = before.slice(slash + 1)
    if (/\s/.test(q)) return null
    return { start: slash, query: q }
  }

  function removeSlashQuery() {
    const input = document.getElementById('input')
    if (!input) return
    const trig = findSlashTrigger(input.value, input.selectionStart)
    if (!trig) return
    const end = input.selectionStart
    input.value = input.value.slice(0, trig.start) + input.value.slice(end)
    try { input.setSelectionRange(trig.start, trig.start) } catch {}
    autoGrow()
  }

  function chooseComposerItem(it) {
    if (!it) return
    const wasSlash = composerMenuState.mode === 'slash'
    if (wasSlash) removeSlashQuery()
    closeComposerMenu()
    const input = document.getElementById('input')
    if (typeof it.run === 'function') {
      try { it.run() } catch (err) { logErr('composer action', err) }
    }
    saveDraft(state.activeId, { text: input ? input.value : '', image: state.image, intent: state.intent })
    updateSendBtn()
    if (input && !it.keepFocus) { try { input.focus() } catch {} }
  }

  function onComposerInputChanged() {
    const input = document.getElementById('input')
    if (!input) return
    if (input._composing) return
    const trig = findSlashTrigger(input.value, input.selectionStart)
    if (trig) {
      if (!composerMenuState.open || composerMenuState.mode !== 'slash' || composerMenuState.query !== trig.query) {
        openComposerMenu('slash', trig.query)
      } else renderComposerMenu()
    } else if (composerMenuState.open && composerMenuState.mode === 'slash') {
      closeComposerMenu()
    }
  }

  function initComposerActions() {
    const plus = document.getElementById('btn-composer-plus')
    const input = document.getElementById('input')
    if (plus) plus.addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation()
      if (composerMenuState.open && composerMenuState.mode === 'plus') closeComposerMenu()
      else openComposerMenu('plus', '')
      if (input) { try { input.focus() } catch {} }
    })
    if (input) {
      input.addEventListener('compositionstart', () => { input._composing = true })
      input.addEventListener('compositionend', () => { input._composing = false; onComposerInputChanged() })
      input.addEventListener('input', onComposerInputChanged)
      input.addEventListener('blur', () => { /* 焦点移到菜单按钮时保持；点击外部由 document 处理 */ })
    }
    document.addEventListener('click', (event) => {
      if (!composerMenuState.open) return
      const menu = document.getElementById('composer-action-menu')
      if (menu && event.target && menu.contains(event.target)) return
      if (event.target && event.target.closest && event.target.closest('#btn-composer-plus')) return
      closeComposerMenu()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !composerMenuState.open) return
      closeComposerMenu()
      const plus = document.getElementById('btn-composer-plus')
      if (plus) { try { plus.focus() } catch {} }
    }, true)
    window.addEventListener('blur', () => closeComposerMenu())
    if (api && api.modules && typeof api.modules.onEvent === 'function' && !initComposerActions._sub) {
      initComposerActions._sub = true
      try { api.modules.onEvent((evt) => handleIntentProgress(evt)) } catch {}
    }
  }

  function showComposerFlow(text, actions) {
    return new Promise((resolve) => {
      const bar = document.getElementById('composer-flow-bar')
      if (!bar) { resolve(null); return }
      if (_flowResolve) { try { _flowResolve(null) } catch {} _flowResolve = null }
      bar.textContent = ''
      bar.hidden = false
      bar.appendChild(el('span', 'flow-text', String(text || '')))
      const acts = el('span', 'flow-actions')
      for (const a of actions || []) {
        const b = el('button', 'btn ' + (a.primary ? 'primary' : ''), a.label)
        b.type = 'button'
        b.dataset.flowAct = a.id
        b.addEventListener('click', () => {
          bar.hidden = true; bar.textContent = ''
          const r = _flowResolve; _flowResolve = null
          if (r) r(a.id)
        })
        acts.appendChild(b)
      }
      bar.appendChild(acts)
      _flowResolve = resolve
    })
  }

  // 第102轮（prompt-099）：分享文案/任意文本 → 第一个 http(s) 链接（与 core/urldl.extractUrl、ipc/url 同一口径）
  function extractUrlFromText(text) {
    const m = String(text || '').match(/https?:\/\/[^\s<>"'）】\)]+/i)
    if (!m) return ''
    return m[0].replace(/[.,;:!?，。；：！？)）\]】"'”’》]+$/, '')
  }

  async function resolveCourseSourceId(value, label) {
    const v = String(value || '').trim()
    if (!v) return ''
    try {
      const r = api && api.sources && typeof api.sources.list === 'function' ? await api.sources.list({}) : null
      const list = r && r.ok && Array.isArray(r.sources) ? r.sources : []
      const base = (p) => String(p || '').replace(/\\/g, '/').split('/').pop()
      if (v.startsWith('book:')) {
        const key = v.slice(5)
        const hit = list.find((s) => s && (s.id === v || s.id === 'book:' + key || (s.kind === 'book' && String(s.key || '') === key)))
        if (hit) return hit.id
      }
      const vn = v.replace(/\\/g, '/')
      let hit = list.find((s) => s && (String(s.file || '').replace(/\\/g, '/') === vn || String(s.id || '') === v))
      if (!hit) hit = list.find((s) => s && (String(s.file || '').replace(/\\/g, '/').endsWith(vn) || vn.endsWith(String(s.file || '').replace(/\\/g, '/')) || base(s.file) === base(v)))
      if (!hit && label) hit = list.find((s) => s && String(s.title || '') === String(label))
      return hit ? hit.id : ''
    } catch { return '' }
  }

  async function resolveSourceIdFromTranscribeResult(res) {
    try {
      const r = api && api.sources && typeof api.sources.list === 'function' ? await api.sources.list({}) : null
      const list = r && r.ok && Array.isArray(r.sources) ? r.sources : []
      const file = String((res && (res.file || res.path)) || '').replace(/\\/g, '/')
      const title = String((res && res.title) || '').trim()
      const base = file.split('/').pop()
      if (file) {
        let hit = list.find((s) => s && String(s.file || '').replace(/\\/g, '/') === file)
        if (!hit && base) hit = list.find((s) => s && String(s.file || '').replace(/\\/g, '/').endsWith(base))
        if (hit) return hit.id
      }
      if (title) {
        const hit = list.find((s) => s && (String(s.title || '') === title || String(s.id || '').includes(title)))
        if (hit) return hit.id
      }
    } catch {}
    return ''
  }

  async function promptProjectBinding(ownerId, intent, defaultName) {
    try {
      const r = api && api.projects && typeof api.projects.list === 'function' ? await api.projects.list({ includeArchived: false }) : null
      const list = r && r.ok && Array.isArray(r.projects) ? r.projects.filter((p) => p && !p.archived) : []
      const bar = document.getElementById('composer-flow-bar')
      if (!bar) return null
      if (_flowResolve) { try { _flowResolve(null) } catch {} _flowResolve = null }
      bar.textContent = ''
      bar.hidden = false
      bar.appendChild(el('span', 'flow-text', '生成的学习成果会保存到学习项目：'))
      const sel = document.createElement('select')
      sel.className = 'sel'
      sel.id = 'flow-project-select'
      sel.setAttribute('aria-label', '选择学习项目')
      const def = document.createElement('option')
      def.value = ''
      def.textContent = list.length ? '选择已有项目' : '暂无已有项目'
      sel.appendChild(def)
      for (const p of list) { const o = document.createElement('option'); o.value = p.id; o.textContent = p.name || p.id; sel.appendChild(o) }
      bar.appendChild(sel)
      const acts = el('span', 'flow-actions')
      const ok = el('button', 'btn primary', '继续'); ok.type = 'button'; ok.id = 'flow-project-ok'
      const nw = el('button', 'btn', '新建项目并继续'); nw.type = 'button'; nw.id = 'flow-project-new'
      const cancel = el('button', 'btn', '取消'); cancel.type = 'button'; cancel.id = 'flow-project-cancel'
      acts.append(ok, nw, cancel)
      bar.appendChild(acts)
      return await new Promise((resolve) => {
        let done = false
        const finish = (v) => { if (done) return; done = true; bar.hidden = true; bar.textContent = ''; resolve(v) }
        ok.addEventListener('click', async () => {
          if (!sel.value) { toast('请先选择一个学习项目，或新建项目', { kind: 'warn' }); return }
          const pid = sel.value
          try { await api.chats.setProject({ id: ownerId, projectId: pid }) } catch {}
          finish(pid)
        })
        nw.addEventListener('click', async () => {
          const name = window.prompt('新学习项目名称：', defaultName || (intent.label + ' · 学习成果'))
          if (name === null) return
          const nm = String(name || '').trim()
          if (!nm) { toast('请填写项目名称', { kind: 'warn' }); return }
          try {
            const cr = await api.projects.create({ name: nm, type: 'course' })
            if (!cr || !cr.ok || !cr.project) { toast('创建项目失败：' + ((cr && (cr.message || cr.error)) || '未知错误'), { kind: 'warn' }); return }
            const pid = cr.project.id
            try { await api.chats.setProject({ id: ownerId, projectId: pid }) } catch {}
            toast('已创建项目并绑定当前对话')
            finish(pid)
          } catch (e) { toast('创建项目失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
        })
        cancel.addEventListener('click', () => finish(null))
      })
    } catch { return null }
  }

  function waitUrlTranscribe(url) {
    return new Promise(async (resolve) => {
      let settled = false
      let off = null
      const finish = (r) => { if (settled) return; settled = true; try { if (off) off() } catch {}; resolve(r) }
      try {
        if (api && api.media && typeof api.media.onEvent === 'function') {
          off = api.media.onEvent((ev) => {
            if (!ev || typeof ev !== 'object') return
            if (ev.type === 'done') finish({ ok: true, result: ev.result || {} })
            else if (ev.type === 'fail') finish({ ok: false, error: (ev.result && (ev.result.error || ev.result.message)) || ev.error || ev.text || '转写失败', canceled: Boolean(ev.result && ev.result.canceled) })
          })
        }
        if (!(await ensurePerfTested())) { finish({ ok: false, error: '已取消：未完成性能测试', canceled: true }); return }
        const cleanUrl = extractUrlFromText(url) || String(url || '').trim()
        const r = await api.url.transcribe({ url: cleanUrl || url })
        if (!r || r.ok === false) {
          const err = r && (r.error || r.message) || '网址转写失败'
          if (err === 'busy') { finish({ ok: false, error: '已有转写任务正在进行，请等待完成或取消后重试' }); return }
          finish({ ok: false, error: err === 'canceled' ? '已取消转写' : '网址转写失败：' + err }); return
        }
        if (r.started) return
        finish({ ok: true, result: r })
      } catch (e) { finish({ ok: false, error: '网址转写失败：' + (e && e.message ? e.message : e) }) }
    })
  }

  async function refreshProjectArtifactsSidebar(projectId) {
    try { if (typeof refreshSidebarProjects === 'function') await refreshSidebarProjects() } catch {}
    try { if (typeof refreshProjectsModal === 'function' && _projState && _projState.pageId) await refreshProjectsModal() } catch {}
  }

  function handleIntentProgress(evt) {
    if (!evt || evt.type !== 'modules:progress') return
    const reqId = String(evt.requestId || '')
    if (!reqId) return
    const card = document.querySelector(`[data-gen-req-id="${reqId}"]`)
    if (!card) return
    const pct = Math.max(0, Math.min(100, Number(evt.percent) || 0))
    const fill = card.querySelector('.gen-card-fill')
    const label = card.querySelector('.gen-card-stage')
    const pctEl = card.querySelector('.gen-card-pct')
    if (fill) fill.style.width = pct + '%'
    if (label) label.textContent = String(evt.label || evt.stage || '正在生成…')
    if (pctEl) pctEl.textContent = pct + '%'
    if (!card._t0) card._t0 = Date.now()
    const elx = card.querySelector('.gen-card-elapsed')
    if (elx) elx.textContent = `已用时 ${fmtElapsed(Date.now() - card._t0)}`
  }

  async function persistIntentMessages(chatId) {
    try { await api.chats.replaceMessages({ id: chatId, messages: state.messages, touch: true }) } catch (err) { logErr('persist intent', err) }
  }

  async function runIntentGeneration(ownerId, msg, params) {
    const reqId = 'f1_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    msg.kind = 'artifact-pending'
    msg.requestId = reqId
    msg.module = params.module
    msg.projectId = params.projectId
    msg.title = params.title
    msg.intentLabel = params.intentLabel
    msg.sourceIds = params.sourceIds
    msg.startedAt = Date.now()
    msg.content = ''
    renderThread()
    try { scrollToBottom(true) } catch {}
    await persistIntentMessages(ownerId)
    let r = null
    try {
      r = await api.modules.generate({ projectId: params.projectId, module: params.module, title: params.title, sourceIds: params.sourceIds, requestId: reqId })
    } catch (e) {
      r = { ok: false, message: String(e && e.message ? e.message : e) }
    }
    if (state.activeId !== ownerId) {
      // 结果仍写入原对话；切换后由原对话持久化并在回到时展示
    }
    if (r && r.ok && r.artifactId && r.version) {
      msg.kind = 'artifact-result'
      msg.artifactId = r.artifactId
      msg.version = r.version
      msg.title = r.title || params.title
      msg.projectId = params.projectId
      msg.module = params.module
      msg.content = `已生成《${msg.title}》· v${r.version}`
      delete msg.error
      await refreshProjectArtifactsSidebar(params.projectId)
      try { await refreshChats() } catch {}
    } else {
      const reason = (r && (r.message || r.error)) || '生成失败'
      msg.kind = 'artifact-error'
      msg.error = String(reason)
      msg.content = '生成失败：' + String(reason)
      msg.retry = { projectId: params.projectId, module: params.module, title: params.title, sourceIds: params.sourceIds, intentLabel: params.intentLabel }
      delete msg.requestId
    }
    await persistIntentMessages(ownerId)
    if (state.activeId === ownerId) { renderThread(); try { scrollToBottom(true) } catch {} }
  }

  /* ---------- 第112轮：聊天里的学习指令改为真正调用「学习工具」同源功能 ---------- */
  // 之前聊天自动意图/学习指令走的是另一套「学习成果」artifact 模块（modules:generate），与直接打开学习工具页面
  // （复盘三视图 outline/summary/advice:build，专家 expert:run）产物结构与文件名标题都不同；现统一改为调用同一套功能：
  // 打开学习工具对应页签、填入同一素材/主题并执行同一生成函数，聊天里只记录「已调用学习工具」结果卡。
  const LEARNING_TOOL_ROUTES = {
    outline: { kind: 'review', view: 'map', name: '知识导图' },
    summary: { kind: 'review', view: 'summary', name: '课程总结' },
    advice: { kind: 'review', view: 'advice', name: '学习建议' },
    courseware: { kind: 'expert', expertId: 'courseware', name: '教学课件' },
    slides: { kind: 'expert', expertId: 'slides', name: '演示文稿' },
    research: { kind: 'expert', expertId: 'research', name: '学术研究' },
    paper: { kind: 'expert', expertId: 'paper', name: '论文写作' },
  }

  function learningToolRoute(intent) {
    const key = String(intent && (intent.module || intent.id) || '').trim()
    return LEARNING_TOOL_ROUTES[key] || null
  }

  function intentTopicFromText(text, intent) {
    let s = String(text || '').trim()
    if (!s) return ''
    s = s.replace(/https?:\/\/\S+/gi, ' ')
    const words = [intent && intent.label, ...(intent && Array.isArray(intent.aliases) ? intent.aliases : []), '思维导图', '知识导图', '教学课件', '演示文稿', '学术研究', '论文写作', '研究报告', '学习建议', '课程总结', 'PPTX', 'PPT', '幻灯片', '课件', '论文', '导图', '总结', '建议']
      .filter(Boolean).map(String).sort((a, b) => b.length - a.length)
    for (const w of words) s = s.split(w).join(' ')
    const fillers = ['请', '麻烦', '帮我', '给我', '替我', '为我', '我要', '我想要', '想要', '需要', '生成', '制作', '整理', '梳理', '创建', '输出', '关于', '有关', '针对', '基于', '根据', '这个', '视频', '课程', '内容', '一份', '一个', '一张', '一篇', '做', '画', '写', '来', '弄', '此', '这', '该', '份', '个', '张', '篇']
      .sort((a, b) => b.length - a.length)
    for (const f of fillers) s = s.split(f).join(' ')
    s = s.replace(/^[的地得\s]+|[的地得\s]+$/g, '')
    s = s.replace(/[，。,.、：:；;！!？?《》<>「」『』"'“”]/g, ' ').replace(/\s+/g, ' ').trim()
    if (s.length < 2) return ''
    return s.slice(0, 60)
  }

  async function sourceFileFromSourceId(sourceId) {
    try {
      if (!sourceId) return ''
      const id = String(sourceId)
      if (id.startsWith('book:')) return id
      const r = api && api.sources && typeof api.sources.list === 'function' ? await api.sources.list({}) : null
      const list = r && r.ok !== false && Array.isArray(r.sources) ? r.sources : []
      const s = list.find((x) => x && String(x.id) === id)
      if (!s) return ''
      if (s.kind === 'book') return 'book:' + String(s.key || String(s.id || '').replace(/^book:/, ''))
      if (s.kind === 'log' || s.kind === 'media') {
        const f = String(s.file || '')
        if (/^[A-Za-z]:[\\/]/.test(f) || f.startsWith('\\\\')) return f
        const base = f.replace(/\\/g, '/').split('/').pop() || ''
        if (!base) return ''
        let logsDir = ''
        try { const info = await api.info(); logsDir = String((info && info.logsDir) || '') } catch {}
        if (logsDir) return logsDir.replace(/[\\/]+$/, '') + '\\' + base
      }
    } catch {}
    return ''
  }

  async function projectChatSourceFile(ownerId, kind) {
    try {
      if (!ownerId || !api || !api.chats || typeof api.chats.get !== 'function') return ''
      const full = await api.chats.get({ id: ownerId })
      const chat = full && (full.chat || full)
      const projectId = chat && chat.projectId ? String(chat.projectId) : ''
      if (!projectId) return ''
      const pr = api.projects && typeof api.projects.list === 'function' ? await api.projects.list({ includeArchived: true }) : null
      const proj = pr && pr.ok && Array.isArray(pr.projects) ? pr.projects.find((p) => p && p.id === projectId) : null
      const ids = proj && Array.isArray(proj.sources) ? proj.sources : []
      for (const sid of ids) {
        const f = await sourceFileFromSourceId(sid)
        if (!f) continue
        if (f.startsWith('book:')) { if (kind === 'expert') return f; continue }
        return f
      }
    } catch {}
    return ''
  }

  async function latestChatLogFile(kind) {
    // 优先本地转写/视频日志（media：用户刚导入/录制的视频，按 mtime 新→旧）；没有再退回课程日志
    try {
      if (api && api.media && typeof api.media.list === 'function') {
        const m = await api.media.list()
        const medias = m && Array.isArray(m.logs) ? m.logs.filter((x) => x && x.file) : []
        if (medias.length) return String(medias[0].file)
      }
    } catch {}
    try {
      if (api && api.logs && typeof api.logs.list === 'function') {
        const r = await api.logs.list()
        const logs = r && Array.isArray(r.logs) ? r.logs : []
        const l = logs.find((x) => x && x.file)
        if (l) return String(l.file)
      }
    } catch {}
    return ''
  }

  async function newestLogFileByTitle(title) {
    const t = String(title || '').trim()
    const pick = (arr) => {
      const list = Array.isArray(arr) ? arr.filter((x) => x && x.file) : []
      if (!list.length) return ''
      if (!t) return String(list[0].file)
      const hit = list.find((x) => { const s = String(x.title || ''); return s && (s === t || s.includes(t) || t.includes(s)) })
      return String((hit || list[0]).file)
    }
    try {
      if (api && api.media && typeof api.media.list === 'function') {
        const m = await api.media.list()
        const f = pick(m && m.logs)
        if (f) return f
      }
    } catch {}
    try {
      if (api && api.logs && typeof api.logs.list === 'function') {
        const r = await api.logs.list()
        return pick(r && r.logs)
      }
    } catch {}
    return ''
  }

  async function resolveChatIntentSource(ownerId, text, route) {
    const courseSel = document.getElementById('course-select')
    const picked = courseSel && courseSel.value ? String(courseSel.value).trim() : ''
    if (picked) {
      if (picked.startsWith('book:') && route.kind === 'review') {
        return { ok: false, error: '知识导图 / 课程总结 / 学习建议 需要课程记录或本地转写，请改选一门课程' }
      }
      return { ok: true, value: picked }
    }
    const url = extractUrlFromText(text)
    if (url) {
      const choice = await showComposerFlow(`识别到视频网址。先用现有网址转写生成课程记录，再生成「${route.name}」。`, [
        { id: 'transcribe', label: '转成文字并生成', primary: true },
        { id: 'existing', label: '使用已有资料' },
        { id: 'cancel', label: '取消' },
      ])
      if (!choice || choice === 'cancel') return { ok: false, canceled: true }
      if (choice === 'transcribe') {
        toast('正在把视频网址转成文字…', { kind: 'ok' })
        const tr = await waitUrlTranscribe(url)
        if (!tr || !tr.ok) return { ok: false, error: (tr && tr.error) || '网址转写失败' }
        const res = tr.result || {}
        let f = String(res.file || res.path || '')
        if (!f) f = await newestLogFileByTitle(res.title || '')
        if (!f) return { ok: false, error: '转写已完成，但没有找到新生成的课程记录' }
        return { ok: true, value: f }
      }
    }
    // v1.17.2（复查高#4）：未显式选择日志时不再自动回退「项目素材 / 最新一份日志」——未选择日志不执行任何生成，返回空值由调用方拦截并提示「未选择日志」
    return { ok: true, value: '' }
  }

  async function openLearningToolShell() {
    if (!isModalOpen('modal-expert')) openDrawerModal('modal-expert')
    cancelExpertCloseAnimation()
    initExpertShellOnce()
    if (typeof resetArchiveSelection === 'function') resetArchiveSelection()
  }

  function ensureSelectOption(sel, value, label) {
    if (!sel || !value) return
    if (!Array.from(sel.options || []).some((o) => o.value === value)) {
      const o = document.createElement('option')
      o.value = value
      o.textContent = label || String(value).replace(/\\/g, '/').split('/').pop() || value
      sel.appendChild(o)
    }
    sel.value = value
  }

  async function openReviewToolResultFromChat(view, sourceFile) {
    const v = view === 'summary' || view === 'advice' ? view : 'map'
    await openLearningToolShell()
    await fillOutlineSources()
    if (sourceFile) ensureSelectOption(document.getElementById('outline-select'), sourceFile)
    await switchExpertSection(v, { animate: false, force: true })
    await restoreAllReviewViews()
  }

  async function runReviewToolFromChat(view, sourceFile) {
    const v = view === 'summary' || view === 'advice' ? view : 'map'
    await openLearningToolShell()
    await fillOutlineSources()
    ensureSelectOption(document.getElementById('outline-select'), sourceFile)
    await switchExpertSection(v, { animate: false, force: true })
    const r = v === 'map' ? await buildOutline(false) : await runReviewView(v, false)
    if (!r || r.ok === false) {
      const code = (r && (r.error || r.message)) || 'failed'
      return { ok: false, error: String(code), message: outlineErrText(code) }
    }
    let title = ''
    if (v === 'map') title = String((_outlineData && _outlineData.title) || '知识导图')
    else if (v === 'summary') title = String((r && (r.headline || r.title)) || '课程总结')
    else title = String((r && (r.levelWhy || r.title)) || '学习建议')
    return { ok: true, view: v, title, sourceFile }
  }

  async function runExpertToolFromChat(expertId, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    await openLearningToolShell()
    if (api && api.expert && typeof api.expert.list === 'function' && !expertState._loadedFromApi) {
      try {
        const r = await api.expert.list()
        if (r && r.ok && Array.isArray(r.experts) && r.experts.length) {
          expertState.experts = r.experts.map(normalizeExpertFormatDef)
          expertState._loadedFromApi = true
          renderExpertPick()
        }
      } catch {}
    }
    const def = findExpertDef(expertId)
    if (!def) return { ok: false, error: 'unknown-expert', message: '未知的学习工具' }
    await switchExpertSection(String(def.id), { animate: false, force: true })
    const srcSel = document.getElementById('expert-source-select')
    if (srcSel && o.sourceFile) {
      for (let i = 0; i < 20 && srcSel.childNodes.length <= 1; i++) await new Promise((r) => setTimeout(r, 100))
      ensureSelectOption(srcSel, o.sourceFile)
    }
    if (o.topic) {
      const topicInput = document.querySelector('#expert-form [data-field-key="topic"]')
      if (topicInput) topicInput.value = String(o.topic)
    }
    const data = await runExpertTask()
    if (!data || data.ok === false) {
      const code = (data && (data.error || data.message)) || 'failed'
      const hintText = String((document.getElementById('expert-hint') || {}).textContent || '').trim()
      const message = data && data.message ? String(data.message) : (hintText || (code === 'failed' ? '未能开始生成：请检查主题或素材' : expertErrText(code)))
      return { ok: false, error: String(code), message, data }
    }
    return {
      ok: true,
      expertId: String(def.id),
      title: String(data.title || o.topic || def.name || ''),
      path: String(data.path || ''),
      format: String(data.format || data.kind || ''),
      pages: Number(data.pages) || 0,
      data,
    }
  }

  async function sendIntentMessage(ownerId, text, intent) {
    const input = document.getElementById('input')
    const route = learningToolRoute(intent)
    if (!route) return await sendIntentMessageLegacy(ownerId, text, intent)
    if (genLock.busy) { toast(genLockRejectText(), { kind: 'warn' }); return false }
    const src = await resolveChatIntentSource(ownerId, text, route)
    if (!src.ok) {
      if (!src.canceled && src.error) toast(src.error, { kind: 'warn' })
      return false
    }
    const sourceFile = String(src.value || '')
    const topic = route.kind === 'expert' ? intentTopicFromText(text, intent) : ''
    if (route.kind === 'review' && !sourceFile) {
      toast('还没有可用的课程记录：请先导入视频或录制课程，或在输入框选择课程记录', { kind: 'warn' })
      return false
    }
    if (route.kind === 'expert' && !sourceFile && !topic) {
      toast('请先在输入框选择课程记录，或在指令里写明主题', { kind: 'warn' })
      return false
    }
    // 写入用户消息并清理输入区（与普通发送一致）
    const userMsg = { role: 'user', content: text || ('生成：' + route.name), at: Date.now(), intentLabel: route.name }
    if (state.activeId === ownerId) {
      if (input) input.value = ''
      state.intent = null
      try { renderComposerIntents() } catch {}
      clearImage()
      state.drafts.delete(ownerId)
      autoGrow()
    }
    try { await api.chats.append({ id: ownerId, message: userMsg }) } catch {}
    if (state.activeId === ownerId) {
      state.messages.push(userMsg)
      renderThread()
      try { scrollToBottom(true) } catch {}
    }
    try { await refreshChats() } catch {}
    if (state.activeId === ownerId) updateTopTitle()
    // 真正调用学习工具同源功能（与直接进入对应页面点生成一致）
    let result = null
    try {
      result = route.kind === 'review'
        ? await runReviewToolFromChat(route.view, sourceFile)
        : await runExpertToolFromChat(route.expertId, { sourceFile, topic })
    } catch (err) {
      result = { ok: false, error: String(err && err.message ? err.message : err) }
    }
    const now = Date.now()
    const cardMsg = result && result.ok
      ? {
          role: 'assistant', kind: 'learning-tool-result', content: '', at: now + 1,
          toolKind: route.kind, toolName: route.name, view: route.view || '', expertId: route.expertId || '',
          sourceFile, title: result.title || route.name, path: result.path || '', format: result.format || '', pages: result.pages || 0,
        }
      : {
          role: 'assistant', kind: 'learning-tool-error', content: '', at: now + 1,
          toolKind: route.kind, toolName: route.name, error: (result && (result.message || result.error)) || '生成失败',
        }
    try { await api.chats.append({ id: ownerId, message: cardMsg }) } catch {}
    if (state.activeId === ownerId) {
      state.messages.push(cardMsg)
      renderThread()
      try { scrollToBottom(true) } catch {}
    }
    try { await refreshChats() } catch {}
    if (!result || !result.ok) toast('学习工具生成失败：' + cardMsg.error, { kind: 'warn' })
    return Boolean(result && result.ok)
  }

  async function sendIntentMessageLegacy(ownerId, text, intent) {
    const input = document.getElementById('input')
    const courseSel = document.getElementById('course-select')
    const courseVal = (courseSel && courseSel.value) || ''
    const courseLabel = (document.getElementById('course-picker-input') || {}).value || ''
    let projectId = ''
    let chatObj = null
    try {
      const full = api.chats && typeof api.chats.get === 'function' ? await api.chats.get({ id: ownerId }) : null
      chatObj = full && (full.chat || full)
      projectId = chatObj ? String(chatObj.projectId || '') : String((state.chats.find((c) => c.id === ownerId) || {}).projectId || '')
    } catch {}
    let projects = []
    try {
      const pr = api.projects && typeof api.projects.list === 'function' ? await api.projects.list({ includeArchived: true }) : null
      projects = pr && pr.ok && Array.isArray(pr.projects) ? pr.projects : []
    } catch {}
    const proj = projects.find((p) => p && p.id === projectId) || null
    let sourceId = courseVal ? await resolveCourseSourceId(courseVal, courseLabel) : ''
    let extraAttach = false
    const url = !courseVal ? extractUrlFromText(text) : ''
    if (url) {
      const choice = await showComposerFlow(`识别到视频网址。先用现有网址转写生成课程记录，再生成「${intent.label}」。`, [
        { id: 'transcribe', label: '转成文字并生成', primary: true },
        { id: 'existing', label: '使用已有资料' },
        { id: 'cancel', label: '取消' },
      ])
      if (!choice || choice === 'cancel') return false
      if (choice === 'transcribe') {
        if (!projectId) {
          const pid = await promptProjectBinding(ownerId, intent, (proj && proj.name) || intent.label + ' · 学习成果')
          if (!pid) return false
          projectId = pid
        }
        toast('正在把视频网址转成文字…', { kind: 'ok' })
        const tr = await waitUrlTranscribe(url)
        if (!tr.ok) { toast(tr.error || '转写失败', { kind: 'warn' }); return false }
        const sid = await resolveSourceIdFromTranscribeResult(tr.result || {})
        if (!sid) { toast('转写已完成，但未找到课程记录，请重新选择课程记录', { kind: 'warn' }); return false }
        sourceId = sid
        extraAttach = true
      } else {
        sourceId = ''
      }
    }
    if (!projectId) {
      const pid = await promptProjectBinding(ownerId, intent, intent.label + ' · 学习成果')
      if (!pid) return false
      projectId = pid
    }
    try {
      const pr2 = api.projects && typeof api.projects.list === 'function' ? await api.projects.list({ includeArchived: true }) : null
      const p2 = pr2 && pr2.ok && Array.isArray(pr2.projects) ? pr2.projects.find((p) => p && p.id === projectId) : null
      if (p2 && p2.archived) { toast('项目已归档，请先取消归档或选择其它项目', { kind: 'warn' }); return false }
    } catch {}
    let projNow = projects.find((p) => p && p.id === projectId) || null
    let sourceIds = []
    if (sourceId) {
      const already = Boolean(projNow && Array.isArray(projNow.sources) && projNow.sources.includes(sourceId))
      if (!already && !extraAttach) {
        const okAttach = await showComposerFlow(`将把所选课程记录加入项目「${projNow ? projNow.name : projectId}」，并生成：${intent.label}。`, [
          { id: 'attach', label: '继续', primary: true },
          { id: 'cancel', label: '取消' },
        ])
        if (!okAttach || okAttach === 'cancel') return false
        extraAttach = true
      }
      if (extraAttach) {
        try { const ar = await api.projects.attachSource({ id: projectId, sourceId }); if (ar && ar.ok === false) throw new Error(ar.message || ar.error || '加入资料失败') } catch (e) { toast('加入项目资料失败：' + (e && e.message ? e.message : e), { kind: 'warn' }); return false }
        try {
          const pr3 = await api.projects.list({ includeArchived: true })
          projNow = (pr3 && pr3.projects || []).find((p) => p && p.id === projectId) || projNow
        } catch {}
      }
      sourceIds = [sourceId]
    } else if (projNow && Array.isArray(projNow.sources) && projNow.sources.length) {
      sourceIds = projNow.sources.slice()
    }
    if (!sourceIds.length) {
      const msg = '先在项目添加资料，或在输入框选择课程记录'
      toast(msg, { kind: 'warn' })
      const bar = document.getElementById('composer-flow-bar')
      if (bar) {
        bar.hidden = false; bar.textContent = ''
        bar.appendChild(el('span', 'flow-text', msg))
        const acts = el('span', 'flow-actions')
        const b1 = el('button', 'btn', '打开项目资料'); b1.type = 'button'
        b1.addEventListener('click', () => { bar.hidden = true; try { closeProjectPage && null } catch {}; if (typeof openProjectPage === 'function') openProjectPage(projectId) })
        const b2 = el('button', 'btn primary', '选择课程记录'); b2.type = 'button'
        b2.addEventListener('click', () => { bar.hidden = true; const p = document.getElementById('course-pick'); if (p) p.click() })
        acts.append(b1, b2); bar.appendChild(acts)
      }
      return false
    }
    // 追加用户消息与助手生成卡
    const title = (text || '').slice(0, 60) || (intent.label + ' · ' + (projNow && projNow.name || '学习成果'))
    const userMsg = { role: 'user', content: text || ('生成：' + intent.label), at: Date.now(), intentLabel: intent.label, courseNote: courseLabel || (url ? '视频网址' : '') }
    state.messages.push(userMsg)
    try { await api.chats.append({ id: ownerId, message: userMsg }) } catch {}
    const cardMsg = { role: 'assistant', kind: 'artifact-pending', content: '', at: Date.now() + 1, intentLabel: intent.label, module: intent.module, projectId, title, projectName: projNow ? projNow.name : '' }
    state.messages.push(cardMsg)
    if (state.activeId === ownerId) {
      if (input) input.value = ''
      state.intent = null
      renderComposerIntents()
      clearImage()
      state.drafts.delete(ownerId)
      autoGrow()
      renderThread()
      try { scrollToBottom(true) } catch {}
    }
    try { await refreshChats() } catch {}
    if (state.activeId === ownerId) updateTopTitle()
    void runIntentGeneration(ownerId, cardMsg, { projectId, module: intent.module, title, sourceIds, intentLabel: intent.label })
    return true
  }

  function renderLearningToolCard(msg) {
    const isErr = msg.kind === 'learning-tool-error'
    const card = el('div', 'gen-card gen-card-learning-tool' + (isErr ? ' gen-card-learning-tool-error' : ''))
    if (isErr) {
      card.appendChild(el('div', 'gen-card-title', `学习工具生成失败${msg.toolName ? ' · ' + msg.toolName : ''}`))
      card.appendChild(el('div', 'gen-card-sub', String(msg.error || '未知原因')))
      return card
    }
    if (msg.toolKind === 'expert') {
      card.appendChild(el('div', 'gen-card-title', `已调用学习工具 · ${msg.toolName || ''}：《${String(msg.title || msg.toolName || '学习成果')}》`))
      const meta = [msg.format ? String(msg.format).toUpperCase() : '', msg.pages ? `${msg.pages} 页` : '', msg.path ? '已保存到本机导出目录' : ''].filter(Boolean).join(' · ')
      if (meta) card.appendChild(el('div', 'gen-card-sub', meta))
      const acts = el('div', 'gen-card-actions')
      if (msg.path) {
        const open = el('button', 'btn primary', '打开文件'); open.type = 'button'
        open.addEventListener('click', async () => {
          try {
            const r = await api.shell.openPath(msg.path)
            if (r && r.ok === false) toast((r && (r.message || r.error)) || '打开失败', { kind: 'warn' })
          } catch (e) { toast(String(e && e.message ? e.message : e), { kind: 'warn' }) }
        })
        acts.appendChild(open)
        // v1.17.2：所有产物统一为眼睛图标「打开产物」，一律调用系统默认程序（HTML 不再在应用内预览）
        {
          const pv = el('button', 'btn', '打开产物'); pv.type = 'button'
          pv.title = '打开产物'
          pv.addEventListener('click', async () => {
            try {
              // v1.17.2（复查中#13）：优先走 expert.open（校验导出目录），失败（如旧卡路径在导出目录外）回退 shell.openPath 系统默认程序打开
              let r = null
              if (api && api.expert && typeof api.expert.open === 'function') r = await api.expert.open({ path: msg.path })
              if (!r || r.ok === false) {
                if (api && api.shell && typeof api.shell.openPath === 'function') r = await api.shell.openPath(msg.path)
              }
              if (r && r.ok === false) toast('打开失败：' + expertErrText(r.error), { kind: 'warn' })
            } catch (e) { toast('打开失败：' + String(e && e.message ? e.message : e), { kind: 'warn' }) }
          })
          acts.appendChild(pv)
        }
        const rev = el('button', 'btn', '在文件夹中显示'); rev.type = 'button'
        rev.addEventListener('click', async () => {
          try {
            const r = await api.shell.showItem(msg.path)
            if (r && r.ok === false) toast((r && (r.message || r.error)) || '无法定位文件', { kind: 'warn' })
          } catch (e) { toast(String(e && e.message ? e.message : e), { kind: 'warn' }) }
        })
        acts.appendChild(rev)
      }
      card.appendChild(acts)
      return card
    }
    card.appendChild(el('div', 'gen-card-title', `已调用学习工具 · ${msg.toolName || ''}：《${String(msg.title || msg.toolName || '学习成果')}》`))
    card.appendChild(el('div', 'gen-card-sub', `已按「学习工具 → ${msg.toolName || ''}」同一功能生成，结果已在学习工具页面打开。`))
    const acts = el('div', 'gen-card-actions')
    const open = el('button', 'btn primary', '查看结果'); open.type = 'button'
    open.addEventListener('click', () => { void openReviewToolResultFromChat(msg.view || 'map', msg.sourceFile || '') })
    acts.appendChild(open)
    card.appendChild(acts)
    return card
  }

  function renderArtifactCard(msg) {
    const card = el('div', 'gen-card gen-card-' + String(msg.kind || ''))
    if (msg.kind === 'artifact-pending') {
      card.dataset.genReqId = String(msg.requestId || '')
      card._t0 = Number(msg.startedAt) || Date.now()
      card.appendChild(el('div', 'gen-card-title', `正在生成学习成果：${msg.intentLabel || ART_MODULE_LABEL[msg.module] || '学习成果'}`))
      const track = el('div', 'gen-card-track')
      const fill = el('div', 'gen-card-fill')
      fill.style.width = '0%'
      track.appendChild(fill)
      card.appendChild(track)
      const meta = el('div', 'gen-card-meta')
      meta.appendChild(el('span', 'gen-card-stage', '正在准备…'))
      meta.appendChild(el('span', 'gen-card-pct', '0%'))
      meta.appendChild(el('span', 'gen-card-elapsed', '已用时 0 秒'))
      card.appendChild(meta)
      return card
    }
    if (msg.kind === 'artifact-result') {
      card.appendChild(el('div', 'gen-card-title', `已生成《${msg.title || '学习成果'}》· v${Number(msg.version) || 1}`))
      card.appendChild(el('div', 'gen-card-sub', `已保存到学习项目「${msg.projectName || msg.projectId || '学习项目'}」`))
      const acts = el('div', 'gen-card-actions')
      const open = el('button', 'btn primary', '打开学习成果'); open.type = 'button'; open.dataset.act = 'open-artifact'
      open.addEventListener('click', () => { if (typeof openArtifactEditor === 'function') void openArtifactEditor(msg.projectId, msg.artifactId) })
      const rev = el('button', 'btn', '在文件夹中显示'); rev.type = 'button'
      rev.addEventListener('click', async () => { try { const r = await api.artifacts.reveal({ projectId: msg.projectId, artifactId: msg.artifactId, version: msg.version, target: 'file' }); if (!r || !r.ok) toast((r && (r.message || r.error)) || '无法定位产物文件', { kind: 'warn' }) } catch (e) { toast(String((e && e.message) || e), { kind: 'warn' }) } })
      acts.append(open, rev)
      card.appendChild(acts)
      return card
    }
    card.appendChild(el('div', 'gen-card-title', '生成失败'))
    card.appendChild(el('div', 'gen-card-sub', String(msg.error || '未知原因')))
    const acts = el('div', 'gen-card-actions')
    const retry = el('button', 'btn primary', '重试'); retry.type = 'button'
    retry.addEventListener('click', () => {
      if (!msg.retry) return
      const ownerId = state.activeId
      if (!ownerId) return
      if (state.busy) { toast('当前有任务进行中，请稍后再试', { kind: 'warn' }); return }
      void runIntentGeneration(ownerId, msg, msg.retry)
    })
    const edit = el('button', 'btn', '改一下'); edit.type = 'button'
    edit.addEventListener('click', () => { const inp = document.getElementById('input'); if (inp) { try { inp.focus() } catch {} } })
    acts.append(retry, edit)
    card.appendChild(acts)
    return card
  }

  function initComposer() {
    const input = document.getElementById('input')
    if (input) {
      input.addEventListener('input', () => {
        saveDraft(state.activeId, { text: input.value, image: state.image, intent: state.intent })
        autoGrow()
      })
      input.addEventListener('keydown', (event) => {
        if (composerMenuKey(event)) return
        if (event.key !== 'Enter' || event.shiftKey) return
        if (imeBusy(event)) return
        event.preventDefault()
        sendMessage().catch((err) => logErr('enter send', err))
      })
    }
    initComposerActions()
    renderComposerIntents()
    document.addEventListener('paste', async (event) => {
      const ae = document.activeElement
      const inChatInput = ae === input
      const inRename = !!(ae && ae.classList && ae.classList.contains('chat-rename-input'))
      const anyModal = !!document.querySelector('.modal-mask:not([hidden]), .batch-mask, #img-preview:not([hidden])')
      const inOtherField = !!(ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable))
      if (!inChatInput && (inRename || anyModal || inOtherField)) return
      const items = event.clipboardData && event.clipboardData.items ? Array.from(event.clipboardData.items) : []
      for (const it of items) {
        if (it.kind === 'file') {
          const file = it.getAsFile()
          if (!file) continue
          const v = validateChatAttachment(file)
          if (!v.ok) {
            event.preventDefault()
            toast(v.message, { kind: 'warn' })
            return
          }
          event.preventDefault()
          const had = !!state.image
          try {
            await useImageFile(file)
            if (had) toast('已替换待发送图片')
          } catch (err) {
            logErr('paste image', err)
            toast('图片读取失败：' + (err && err.message ? err.message : err), { kind: 'warn' })
          }
          return
        }
      }
    })
    const btnNew = document.getElementById('btn-new')
    if (btnNew) {
      btnNew.addEventListener('click', () => { newChat() })
    }
    const sendBtn = document.getElementById('btn-send')
    if (sendBtn) {
      sendBtn.addEventListener('click', () => {
        if (state.busy) {
          abortGenerating()
          return
        }
        if (typeof window.sendMessage === 'function') {
          try {
            const p = window.sendMessage()
            if (p && typeof p.catch === 'function') p.catch((err) => logErr('send', err))
          } catch (err) { logErr('send', err) }
        }
      })
    }
    const attachDel = document.getElementById('btn-attach-del')
    if (attachDel) attachDel.addEventListener('click', clearImage)
    const fileImage = document.getElementById('file-image')
    if (fileImage) {
      fileImage.setAttribute('accept', ATTACH_IMAGE_ACCEPT)
      fileImage.addEventListener('change', async () => {
        const file = fileImage.files && fileImage.files[0]
        fileImage.value = ''
        if (!file) return
        try {
          await useImageFile(file)
        } catch (err) {
          logErr('pick image', err)
          toast(err && err.message ? err.message : String(err), { kind: 'warn' })
        }
      })
    }
    autoGrow()
    updateSendBtn()
  }

  function initDragOver() {
    const composerVisible = () => {
      const cw = document.querySelector('.composer-wrap')
      if (!cw || cw.offsetParent === null) return false
      const pp = document.getElementById('project-page')
      if (pp && !pp.hidden) return false
      if (document.querySelector('.modal-mask:not([hidden])')) return false
      return true
    }
    const hasFiles = (event) => {
      const dt = event.dataTransfer
      if (!dt) return false
      const types = dt.types ? Array.from(dt.types) : []
      return types.includes('Files')
    }
    const clear = () => document.body.classList.remove('drag-over', 'drag-reject')
    const setReject = (on) => document.body.classList.toggle('drag-reject', Boolean(on))
    window.addEventListener('dragenter', (event) => {
      if (!hasFiles(event) || !composerVisible()) return
      event.preventDefault()
      document.body.classList.add('drag-over')
      setReject(false)
    })
    window.addEventListener('dragover', (event) => {
      if (!hasFiles(event) || !composerVisible()) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      document.body.classList.add('drag-over')
    })
    window.addEventListener('dragleave', (event) => {
      if (event.relatedTarget) return
      clear()
    })
    window.addEventListener('dragend', clear)
    window.addEventListener('blur', clear)
    window.addEventListener('drop', async (event) => {
      if (!composerVisible()) return
      const dt = event.dataTransfer
      if (!dt) return
      event.preventDefault()
      clear()
      const files = Array.from(dt.files || [])
      if (!files.length) return
      const checked = files.map((f) => ({ f, v: validateChatAttachment(f) }))
      const valid = checked.filter((x) => x.v.ok).map((x) => x.f)
      const invalid = checked.filter((x) => !x.v.ok)
      if (!valid.length) {
        const first = invalid[0]
        toast(first ? first.v.message : '仅支持 PNG / JPG / WebP / GIF 图片', { kind: 'warn' })
        return
      }
      if (valid.length > 1) toast('一次只能附带 1 张图片，已取第一张')
      if (invalid.length) toast(`仅支持图片；已忽略 ${invalid.length} 个不支持的文件`, { kind: 'warn' })
      const had = !!state.image
      try {
        await useImageFile(valid[0])
        if (had) toast('已替换待发送图片')
      } catch (err) {
        logErr('drop image', err)
        toast('图片读取失败：' + (err && err.message ? err.message : err), { kind: 'warn' })
      }
    })
  }

  /* ---------- 提示气泡（§1.3.10） ---------- */

  function closeAllTips() {
    for (const anchor of document.querySelectorAll('.tip-anchor.tip-open')) anchor.classList.remove('tip-open')
    for (const btn of document.querySelectorAll('.tip-btn.active')) btn.classList.remove('active')
  }

  function placeTip(anchor) {
    const pop = anchor.querySelector('.tip-pop')
    if (!pop) return
    pop.classList.remove('up', 'right')
    pop.style.marginTop = ''
    const scroller = anchor.closest('.scroll, .modal-body, .modal')
    const view = scroller
      ? scroller.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
    const rect = pop.getBoundingClientRect()
    if (rect.bottom > view.bottom - 8 && rect.top - rect.height > view.top + 8) {
      pop.classList.add('up')
    } else if (rect.bottom > view.bottom - 8) {
      pop.style.marginTop = `${Math.min(0, view.bottom - 8 - rect.bottom)}px`
    }
    if (rect.right > view.right - 8) pop.classList.add('right')
  }

  function mountTips() {
    for (const pop of document.querySelectorAll('.tip-pop')) {
      const text = (pop.textContent || '').replace(/\s+/g, '')
      if (text.length <= 45) pop.classList.add('short')
    }
    for (const btn of document.querySelectorAll('.tip-btn')) {
      if (btn.tagName === 'BUTTON' && !btn.getAttribute('type')) btn.type = 'button'
      if (!btn.hasAttribute('title') && !btn.hasAttribute('aria-label')) {
        const anchor = btn.closest('.tip-anchor')
        const pop = anchor ? anchor.querySelector('.tip-pop') : null
        const raw = pop ? (pop.textContent || '').trim() : ''
        const first = raw.split(/[。！？!?\n]/)[0].trim()
        const label = `说明：${first.slice(0, 30)}`
        btn.setAttribute('title', label)
        btn.setAttribute('aria-label', label)
      }
    }
    document.addEventListener('click', (event) => {
      const btn = event.target.closest ? event.target.closest('.tip-btn') : null
      if (btn) {
        const anchor = btn.closest('.tip-anchor')
        const wasOpen = !!(anchor && anchor.classList.contains('tip-open'))
        closeAllTips()
        if (anchor && !wasOpen) {
          anchor.classList.add('tip-open')
          btn.classList.add('active')
          placeTip(anchor)
        }
        return
      }
      if (event.target.closest && event.target.closest('.tip-pop')) return
      closeAllTips()
    })
  }

  /* ---------- Toast（§1.3.10） ---------- */

  function toast(text, opts) {
    const box = document.getElementById('toast-box')
    if (!box) return null
    const kind = opts && opts.kind === 'warn' ? 'warn' : ''
    const ms = opts && Number.isFinite(opts.ms) ? opts.ms : 3000
    const msg = String(text)
    box.style.top = ''
    box.style.bottom = ''
    box.style.position = ''
    // 同类 toast 去重：相同文案只保留最新 1 条，避免一次点击堆叠多条
    if (!opts || opts.dedupe !== false) {
      for (const old of Array.from(box.children)) {
        if (old.classList && old.classList.contains('toast') && old.textContent === msg) old.remove()
      }
    }
    const node = el('div', `toast${kind ? ' warn' : ''}`)
    node.appendChild(el('span', 'toast-text', msg))
    if (opts && opts.action && typeof opts.action.onClick === 'function') {
      const ab = el('button', 'toast-action', String(opts.action.label || '查看'))
      ab.type = 'button'
      ab.addEventListener('click', (ev) => {
        ev.stopPropagation()
        try { opts.action.onClick() } catch {}
        try { node.remove() } catch {}
      })
      node.appendChild(ab)
    }
    box.appendChild(node)

    let dropped = 0
    while (box.getBoundingClientRect().top < 8 && box.children.length > 1 && dropped < 10) {
      box.removeChild(box.firstElementChild)
      dropped++
    }
    if (box.getBoundingClientRect().top < 8) {
      box.style.position = 'fixed'
      box.style.top = '8px'
      box.style.bottom = 'auto'
    }

    requestAnimationFrame(() => {
      requestAnimationFrame(() => node.classList.add('in'))
    })
    setTimeout(() => {
      node.classList.remove('in')
      setTimeout(() => node.remove(), 220)
    }, ms)
    return node
  }
  window.__sbToast = toast

  /* ---------- 统一按压反馈（§1.3.4） ---------- */

  const PRESS_SELECTOR = '.chip, .btn, .new-chat, .send, .side-toggle, .side-foot button, .log-more, .log-open'

  function initPressFeedback() {
    const press = (event) => {
      const target = event.target.closest ? event.target.closest(PRESS_SELECTOR) : null
      if (!target || target.disabled) return
      target.classList.remove('sb-release')
      target.classList.add('sb-press')
    }
    const release = (event) => {
      const target = event.target.closest ? event.target.closest(PRESS_SELECTOR) : null
      if (!target || !target.classList.contains('sb-press')) return
      target.classList.remove('sb-press')
      target.classList.add('sb-release')
      let cleared = false
      const clear = () => {
        if (cleared) return
        cleared = true
        target.classList.remove('sb-release')
        target.removeEventListener('animationend', clear)
      }
      target.addEventListener('animationend', clear)
      setTimeout(clear, 500)
    }
    document.addEventListener('pointerdown', press)
    document.addEventListener('pointerup', release)
    document.addEventListener('pointercancel', release)
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') press(event)
    })
    document.addEventListener('keyup', (event) => {
      if (event.key === 'Enter' || event.key === ' ') release(event)
    })
  }

  /* ---------- 会话列表 / 批量 / 右键菜单（§1.4） ---------- */

  let _batchMode = false
  const _batchSel = new Set()
  let _ctxChat = null

  function groupOf(ts) {
    const d = new Date(Number(ts) || 0)
    if (!Number.isFinite(d.getTime())) return '更早'
    const now = new Date()
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const t = d.getTime()
    if (t >= startOfToday) return '今天'
    if (t >= startOfToday - 86400000) return '昨天'
    if (t >= startOfToday - 6 * 86400000) return '7 天内'
    return '更早'
  }

  function updateTopTitle() {
    const titleEl = $('#top-title')
    if (!titleEl) return
    if (typeof _projState !== 'undefined' && _projState && _projState.pageId) {
      const p = (_projState.projects || []).find((x) => x.id === _projState.pageId)
      titleEl.textContent = p ? p.name : '学习项目'
      updateProjectBadge(null)
      return
    }
    const active = state.chats.find((c) => c.id === state.activeId) || null
    titleEl.textContent = active && active.title ? active.title : '新对话'
    updateProjectBadge(active)
  }

  function updateProjectBadge(active) {
    const badge = document.getElementById('top-project-badge')
    const note = document.getElementById('chat-project-note')
    const pid = active && active.projectId ? String(active.projectId) : ''
    const proj = pid ? ((typeof _projState !== 'undefined' && _projState && Array.isArray(_projState.projects) ? _projState.projects : []).find((p) => p.id === pid)) : null
    if (badge) {
      if (pid && proj) {
        badge.hidden = false
        badge.textContent = '项目 · ' + proj.name
        badge.dataset.projectId = pid
        badge.title = '点击打开项目板块页'
      } else if (pid) {
        badge.hidden = false
        badge.textContent = '项目 · 项目信息不可用'
        badge.dataset.projectId = pid
        badge.title = '点击查看学习项目'
      } else {
        badge.hidden = true
        badge.textContent = ''
        delete badge.dataset.projectId
      }
    }
    if (note) {
      if (pid && proj) {
        note.hidden = false
        note.textContent = `当前对话属于项目：${proj.name}（关联素材 ${Array.isArray(proj.sources) ? proj.sources.length : 0} 项）`
      } else if (pid) {
        note.hidden = false
        note.textContent = '当前对话属于项目（项目信息暂不可用）'
      } else {
        note.hidden = true
        note.textContent = ''
      }
    }
  }

  function fmtCost(ms) {
    const n = Math.max(0, Number(ms) || 0)
    const s = Math.round(n / 1000)
    if (s < 60) return `${s} 秒`
    const m = Math.floor(s / 60)
    const r = s % 60
    return r ? `${m} 分 ${r} 秒` : `${m} 分`
  }

  function fmtTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0))
    return v.toLocaleString('en-US')
  }

  function fmtShortTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0))
    if (v >= 1e6) return `${(v / 1e6).toFixed(v % 1e6 === 0 ? 0 : 1).replace(/\.0$/, '')}M`
    if (v >= 1000) return `${Math.round(v / 1000)}K`
    return String(v)
  }

  /* ---------- 015 §3.10 底部统计 / 上下文 / 自动压缩 ---------- */

  const CTX_CHARS_PER_TOKEN = 4

  function readCtxSettings() {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : {}
    let limitTokens = Number(s.contextLimit) > 0 ? Number(s.contextLimit) : 0
    if (!limitTokens) {
      try {
        const c = Number(localStorage.getItem('sb.ctx.limit.cache'))
        if (c > 0) limitTokens = c
      } catch {}
    }
    if (!limitTokens) limitTokens = 128000
    let at = Number(s.contextCompressAt)
    if (!(at > 0) || at > 100) at = 80
    return { limitTokens, compressAt: at }
  }

  function defaultCompressAt(maxInput) {
    const n = Number(maxInput) || 0
    if (n >= 500000) return 85
    if (n >= 200000) return 82
    if (n >= 100000) return 80
    return 75
  }

  async function probeCtxCapacity() {
    try {
      if (!api || typeof api.modelCapacity !== 'function') return
      const cap = await api.modelCapacity({})
      const n = cap ? Number(cap.maxInput > 0 ? cap.maxInput : (cap.contextWindow > 0 ? cap.contextWindow : 0)) : 0
      if (n > 0) {
        if (state.settings && typeof state.settings === 'object') state.settings.contextLimit = n
        try { localStorage.setItem('sb.ctx.limit.cache', String(n)) } catch {}
      }
      if (state.settings && typeof state.settings === 'object') {
        const at = Number(state.settings.contextCompressAt)
        if (!(at > 0) || at > 100) {
          const def = cap && Number(cap.compressAt) > 0 && Number(cap.compressAt) <= 100
            ? Number(cap.compressAt)
            : defaultCompressAt(n || 128000)
          state.settings.contextCompressAt = def
        }
      }
    } catch (e) {
      logErr('probeCtxCapacity', e)
    } finally {
      state._capProbed = true
      try { refreshContextUsage(null) } catch {}
    }
  }
  window.probeCtxCapacity = probeCtxCapacity

  async function refreshTodayTokens() {
    const tv = document.getElementById('foot-token-value')
    if (!tv) return
    if (!api || typeof api.todayTokens !== 'function') {
      tv.textContent = '—'
      return
    }
    try {
      const r = await api.todayTokens()
      if (api && typeof api.log === 'function') api.log('[foot] todayTokens→' + JSON.stringify(r || null).slice(0, 160))
      const n = typeof r === 'number'
        ? r
        : Number((r && (r.totalTokens !== undefined ? r.totalTokens : (r.tokens !== undefined ? r.tokens : (r.used !== undefined ? r.used : r.total)))) || 0) || 0
      tv.textContent = n > 0 ? fmtTokens(n) : '—'
      const calls = Number(r && r.calls) || 0
      if (calls > 0) tv.title = '今日 ' + calls + ' 次 AI 调用累计 · ' + n.toLocaleString('en-US') + ' tokens'
    } catch (e) {
      tv.textContent = '—'
      if (api && typeof api.log === 'function') api.log('[foot] refreshTodayTokens ERROR: ' + (e && e.message ? e.message : e))
    }
  }

  function refreshContextUsage(r) {
    const cv = document.getElementById('foot-ctx-value')
    const fill = document.getElementById('foot-ctx-fill')
    if (!cv || !fill) return
    const msgs = Array.isArray(state.messages) ? state.messages : []
    if (!msgs.length) {
      cv.textContent = '—'
      cv.title = ''
      fill.style.width = '0%'
      const bar0 = fill.parentElement
      if (bar0) bar0.classList.remove('warn', 'danger')
      return
    }
    const { limitTokens, compressAt } = readCtxSettings()
    const limitChars = limitTokens * CTX_CHARS_PER_TOKEN
    let usedChars = 0
    for (const m of msgs) usedChars += String((m && m.content) || '').length
    usedChars += Number(r && r.contextChars) || 0
    const pct = Math.max(0, Math.min(100, Math.round((usedChars / limitChars) * 100)))
    cv.textContent = fmtShortTokens(Math.round(usedChars / 4)) + ' / ' + fmtShortTokens(limitTokens) + ' (' + pct + '%)'
    fill.style.width = pct + '%'
    const bar = fill.parentElement
    if (bar) {
      bar.classList.toggle('warn', pct >= compressAt && pct < Math.min(95, compressAt + 15))
      bar.classList.toggle('danger', pct >= Math.min(95, compressAt + 15))
    }
    cv.title = '已用 ' + fmtTokens(Math.round(usedChars / 4)) + ' / ' + fmtTokens(limitTokens) + ' token｜达到 ' + compressAt + '% 会自动压缩历史'
    if (pct >= compressAt) {
      try { compressContextIfNeeded(pct, compressAt) } catch (e) { logErr('compressContext', e) }
    }
  }

  function updateFootStats(r) {
    if (api && typeof api.log === 'function') {
      api.log('[foot] called usage=' + (r && r.usage ? (r.usage.totalTokens !== undefined ? r.usage.totalTokens : 'none') : 'none') + ' ctxChars=' + ((r && r.contextChars) || 0))
    }
    refreshTodayTokens()
    refreshContextUsage(r)
  }

  async function compressContextIfNeeded(pct, compressAt) {
    const p = Number.isFinite(Number(pct)) ? Number(pct) : 0
    const KEEP_RECENT = p >= 95 ? 4 : 6
    const msgs = Array.isArray(state.messages) ? state.messages : []
    if (msgs.length <= KEEP_RECENT + 2) return false
    if (state._compressing) return false
    state._compressing = true
    try {
      const prevNote = msgs.find((m) => m && m.kind === 'compressed') || null
      const conv = msgs.filter((m) => m && m.kind !== 'compressed')
      if (conv.length <= KEEP_RECENT + 1) return false
      const kept = conv.slice(-KEEP_RECENT)
      const droppedConv = conv.slice(0, conv.length - KEEP_RECENT)
      if (!droppedConv.length) return false
      const prevCount = Number(prevNote && prevNote.compressedCount) || 0
      const compressedCount = prevCount + droppedConv.length
      const note = {
        role: 'assistant',
        kind: 'compressed',
        at: Date.now(),
        compressedCount,
        content: `早前的 ${compressedCount} 条对话已压缩（上下文达到 ${pct}%，超过 ${compressAt}% 阈值）。如需回看完整内容，可翻看左侧的历史会话或重新提问。`,
      }
      const next = [note, ...kept]
      const cid = state.activeId
      state.messages = next
      renderThread()
      if (cid && api && api.chats && typeof api.chats.replaceMessages === 'function') {
        try {
          const res = await api.chats.replaceMessages({ id: cid, messages: next })
          if (state.activeId !== cid || state.messages !== next) return true
          if (res === null || res === undefined || res === false) throw new Error('会话不存在或保存失败')
        } catch (e) {
          logErr('compress write', e)
          if (state.activeId === cid && state.messages === next) {
            toast('压缩结果未能保存：' + (e && e.message ? e.message : e), { kind: 'warn' })
          }
        }
      }
      if (api && typeof api.log === 'function') api.log(`[ctx] 已压缩 ${droppedConv.length} 条消息（${pct}% ≥ ${compressAt}%）`)
      return true
    } finally {
      state._compressing = false
    }
  }

  const STRONG_CORRECTION_RE = /应为|应是|更像是|识别误差|转写误差|可能有误|可能有识别|供你核对|把.{0,20}听错|都是.{0,16}听错|是.{0,16}听错/
  const ASIDE_QUICK_RE = /顺带说明|顺带说一句|转写说明|本条答案依据应用代为联网检索|以上是应用实时检索到的真实结果|以下由应用代为联网检索|需要你自己核对/

  function scanCodeLines(lines) {
    const flags = new Array(lines.length).fill(false)
    let fence = null
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const m = line.match(/^\s*(`{3,}|~{3,})/)
      if (fence) {
        flags[i] = true
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null
        continue
      }
      if (m) {
        fence = m[1]
        flags[i] = true
        continue
      }
      if (/^( {4}|\t)/.test(line)) flags[i] = true
    }
    return flags
  }

  function parseAsideLine(line) {
    let t = String(line == null ? '' : line).trim()
    if (!t) return null
    while (/^>\s?/.test(t)) t = t.replace(/^>\s?/, '')
    t = t.replace(/^#{1,6}\s+/, '')
    t = t.replace(/^(?:[-*+•·▪◦]|\d+[.)、])\s+/, '')
    t = t.replace(/^[*_]+/, '').trimStart()
    let m = t.match(/^(?:【|\[)(顺带说明|顺带说一句|转写说明)(?:】|\])/)
    if (m) return { label: m[1], rest: t.slice(m[0].length) }
    m = t.match(/^(顺带说明|顺带说一句|转写说明)/)
    if (m) {
      const label = m[1]
      const rest = t.slice(label.length)
      if (label === '顺带说一句') {
        if (!/^[\s（(：:—–\-，,\/]/.test(rest)) return null
      } else if (!/^[\s（(：:—–\-]/.test(rest)) return null
      return { label, rest }
    }
    return null
  }

  function splitTextBlocks(lines, flags) {
    const blocks = []
    let cur = null
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) {
        if (cur) { blocks.push(cur); cur = null }
        continue
      }
      if (!cur) cur = { lines: [] }
      cur.lines.push({ text: lines[i], code: flags[i] })
    }
    if (cur) blocks.push(cur)
    return blocks
  }

  function isSuffixBlockText(text) {
    const t = String(text || '').trim()
    if (/^（(?:本条答案依据应用代为联网检索|以上是应用实时检索到的真实结果)/.test(t)) return true
    if (/^【以下由应用代为联网检索/.test(t)) return true
    if (/^⚠️?\s*需要你自己核对/.test(t)) return true
    if (/^——/.test(t) && /(本条答案依据应用代为联网检索|以上是应用实时检索到的真实结果)/.test(t)) return true
    return false
  }

  function blockIsAside(block) {
    const candidates = []
    for (const l of block.lines) {
      if (l.code) continue
      const p = parseAsideLine(l.text)
      if (p) candidates.push(p)
    }
    if (!candidates.length) return false
    const textBlock = block.lines.map((l) => l.text).join('\n')
    return STRONG_CORRECTION_RE.test(textBlock)
  }

  function stripTrailingAside(text) {
    const s = String(text == null ? '' : text)
    if (!ASIDE_QUICK_RE.test(s)) return s
    const lines = s.replace(/\r\n?/g, '\n').split('\n')
    const flags = scanCodeLines(lines)
    const blocks = splitTextBlocks(lines, flags)
    const suffix = []
    let guard = 0
    while (blocks.length && guard < 12) {
      const last = blocks[blocks.length - 1]
      const textBlock = last.lines.map((l) => l.text).join('\n')
      if (!isSuffixBlockText(textBlock)) break
      suffix.unshift(textBlock.trim())
      blocks.pop()
      guard++
    }
    let removed = false
    guard = 0
    while (blocks.length && guard < 12) {
      const last = blocks[blocks.length - 1]
      if (!blockIsAside(last)) break
      blocks.pop()
      removed = true
      guard++
    }
    if (!removed) return s
    let out = blocks.map((b) => b.lines.map((l) => l.text).join('\n')).join('\n\n')
    out = out.replace(/[ \t]+$/gm, '').replace(/^\n+/, '').trimEnd()
    if (suffix.length && out) out += '\n\n' + suffix.join('\n\n')
    out = out.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trimEnd()
    return out || s
  }

  function renderRich(text, stripTime) {
    let s = String(text == null ? '' : text)
    if (stripTime !== false) {
      s = stripTrailingAside(s)
      s = s.replace(/[ \t]*<span class="ts-note">[^<]*<\/span>[ \t]*/g, '')
    }
    s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    s = s.replace(/^\s*#{1,6}\s+(.+)$/gm, '<div class="rt-h">$1</div>')
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    s = s.replace(/^[ \t]*(?:[•·▪◦∙*\-–—]|\d+[.)])\s+(.+)$/gm, '<div class="rt-li">$1</div>')
    s = s.replace(/^\s*-{3,}\s*$/gm, '')
    s = s.replace(/(<\/div>)\n+(?=<div class="rt-li">)/g, '$1')
    if (stripTime !== false) {
      s = s.replace(/[ \t]*（含\s*\d{1,3}:\d{2}(?:\s*\/\s*\d{1,3}:\d{2})*\s*）/g, '')
      s = s.replace(/^[ \t]*[（(\[［【]\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—~～至]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*[)）\]］】][ \t]*/gm, '')
      s = s.replace(/[（(\[［【]\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—~～至]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*[)）\]］】]/g, '')
      s = s.replace(/^-\s+(?=\S)/gm, '')
    }
    return s.replace(/\n{3,}/g, '\n\n')
  }

  function speakerTag(role) {
    const tag = el('span', 'who-tag')
    tag.appendChild(iconSpan(role === 'assistant' ? 'bot' : 'user', 13))
    tag.appendChild(el('span', null, role === 'assistant' ? '学伴答疑' : '我'))
    return tag
  }

  function buildSrcIdBar(sources, opts) {
    const options = opts && typeof opts === 'object' ? opts : {}
    const seen = new Set()
    const list = (Array.isArray(sources) ? sources : []).filter((s) => {
      if (!s) return false
      const k = [String(s.title || ''), String(s.kind || ''), String(s.course || ''), String(s.chapterId || '')].join('|')
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    const bar = el('div', 'src-idbar')
    const ico = el('span', 'src-idbar-ico', '▸')
    bar.appendChild(ico)

    if (!list.length && options.webSearch) {
      bar.classList.add('src-idbar-web')
      bar.appendChild(el('span', 'src-idbar-text', '本机日志没有相关内容 · 已尝试联网检索'))
      return bar
    }
    if (!list.length) {
      bar.classList.add('src-idbar-empty')
      const why = options.reason === 'image' ? '（本轮带了图片，没有走联网检索）'
        : options.reason === 'page' ? '（本轮按网页内容作答，没有走本地日志检索）'
          : options.reason === 'askpage' ? '（本轮问的是页面内容，没有走联网检索）' : ''
      bar.appendChild(el('span', 'src-idbar-text', '没有找到相关日志' + why + ' —— 可换个问法，或在上方指定一篇日志'))
      return bar
    }
    const webSources = list.filter((s) => s && (s.kind === 'web' || s.kind === 'news'))
    if (webSources.length) {
      bar.classList.add('src-idbar-web')
      const via = String(options.via || (webSources[0] && webSources[0].via) || '')
      const n = Number(options.itemCount) || webSources.length
      const isUrlDirect = via === 'url' || (!via && webSources.length === 1 && Boolean(webSources[0].url))
      if (isUrlDirect) {
        const url = String(webSources[0].url || webSources[0].host || '').trim()
        bar.appendChild(el('span', 'src-idbar-text', url ? `已识别到 ${url}，以下对话按网页内容回答` : '已识别到网页内容，以下对话按该网页回答'))
        return bar
      }
      if (via === 'time') {
        bar.appendChild(el('span', 'src-idbar-text', '本机日志没有相关内容 · 已联网获取当前时间'))
        return bar
      }
      const engine = options.engine ? `（${String(options.engine)}）` : ''
      bar.appendChild(el('span', 'src-idbar-text', `本机日志没有相关内容 · 已联网检索到 ${n} 条结果${engine}`))
      return bar
    }
    if (list.some((s) => s && s.auto)) {
      bar.appendChild(el('span', 'src-idbar-text', '未指定日志，以下内容将自动选择相关日志回答'))
      return bar
    }

    const box = el('span', 'src-idbar-text src-idbar-line')
    box.appendChild(el('span', 'src-idbar-prefix', '已识别 '))
    const names = el('span', 'src-idbar-names')
    const tail = el('span', 'src-idbar-tail')
    box.appendChild(names)
    box.appendChild(tail)
    bar.appendChild(box)
    const nameOf = (s) => {
      const title = String(s.title || '未命名').trim() || '未命名'
      return s.kind === 'media' ? `《${title}》（本地转写）` : `《${title}》`
    }
    let expanded = false
    const paint = () => {
      names.textContent = list.map(nameOf).join('')
      tail.textContent = list.length === 1 ? ' 日志，以下对话按该日志回答' : ' 日志，以下对话按这些日志回答'
      box.classList.toggle('more-open', expanded && list.length > 1)
    }
    paint()
    if (list.length > 1) {
      const btn = iconBtn('chev-down', '展开本轮依据', { cls: 'src-idbar-more icon-btn sm' })
      btn.dataset.open = '0'
      btn.addEventListener('click', () => {
        expanded = !expanded
        btn.dataset.open = expanded ? '1' : '0'
        swapIconBtn(btn, expanded ? 'chevron-up' : 'chev-down', expanded ? '收起本轮依据' : '展开本轮依据', 14)
        paint()
      })
      bar.appendChild(btn)
    }
    return bar
  }

  function appendCtxRow(holder, contexts) {
    const list = Array.isArray(contexts) ? contexts : []
    if (!list.length || !holder) return false
    const row = el('div', 'ctx-row')
    row.appendChild(el('span', '', '本轮依据'))
    const seen = new Set()
    const nodes = []
    for (const c of list) {
      if (!c) continue
      const k = [String(c.title || ''), String(c.kind || ''), String(c.course || ''), String(c.chapterId || '')].join('|')
      if (seen.has(k)) continue
      seen.add(k)
      const item = el('span', 'ctx-item')
      item.appendChild(el('span', '', `《${c.title || '?'}》`))
      if (c.file) {
        const btn = iconBtn('file-text', '查看原稿', {
          cls: 'ctx-open icon-btn sm',
          tip: '查看原稿：' + c.file,
          onClick: () => { void openFolderSafely(c.file, { label: '原稿文件' }) },
        })
        btn.title = '打开 ' + c.file
        item.appendChild(btn)
      }
      nodes.push(item)
      row.appendChild(item)
    }
    const extra = nodes.slice(2)
    if (extra.length) {
      for (const n of extra) n.hidden = true
      const btn = iconBtn('chev-down', '展开上下文命中', { cls: 'ctx-more icon-btn sm' })
      btn.dataset.open = '0'
      btn.addEventListener('click', () => {
        const wasOpen = btn.dataset.open === '1'
        const nowOpen = !wasOpen
        for (const n of extra) n.hidden = wasOpen
        btn.dataset.open = nowOpen ? '1' : '0'
        swapIconBtn(btn, nowOpen ? 'chevron-up' : 'chev-down', nowOpen ? '收起上下文命中' : '展开上下文命中', 14)
        row.classList.toggle('ctx-more-open', nowOpen)
      })
      row.appendChild(btn)
    }
    holder.appendChild(row)
    return true
  }

  function renderLogCard(m) {
    const card = el('div', 'log-card')
    const row1 = el('div', 'row')
    row1.appendChild(el('span', 'k', '课程日志'))
    row1.appendChild(el('span', 'v', m.courseName || m.title || m.file || ''))
    card.appendChild(row1)
    if (m.note) card.appendChild(el('div', 'k', String(m.note)))
    return card
  }

  // 转码日志卡固定展示顺序（对齐原版 STEP_ORDER，并覆盖新版文案）
  const MEDIA_STEP_ORDER = [
    /^开始转成文字/, /^转写：/, /^网址转写：/, /^开始批量转写/, /^正在转写 \d+ 个文件/, /^已选择(文件|录音文件)/, /^扩展请求抓取/,
    /^页面读取｜/, /^页面扫描｜/, /^页面就绪｜/, /^定位中｜/, /^章节｜/, /^课程｜/, /^课程名/, /^课程名缓存是通用名/,
    /^媒体下载识别/, /^正在解析网址/, /^已切换到更快的下载线路/, /^下载中/, /^直播流/, /^正在下载视频画面轨/,
    /^画面轨已切换到更快的下载线路/, /^音画不同步/, /^音画同步校验通过/, /^复用已缓存音频/, /^下载完成（/, /^download-start/, /^download-done/,
    /^获取到本地视频路径/, /^下载完成 · 待转写/, /^已下载待转写｜/, /^文字稿｜本地已有/, /^媒体下载｜完成/, /^媒体下载｜进行中/,
    /^探测时长/, /^\[probe\] 素材时长/, /^\[transcribe\]\s*准备中/, /^\[transcribe\]\s*(常驻通道不可用|常驻通道异常|常驻进程不可用)/,
    /^正在转写音频/, /^\[transcribe\]\s*加速档位/, /^\[transcribe\]\s*SenseVoice/, /^transcode-start/, /^\[vframe\]\s*(开始抽帧|转写进程已就绪)/,
    /^\[transcribe\]\s*转成文字中/, /^\[vframe\]\s*(抽帧识别中|抽帧中)/, /^\[transcribe\]\s*注意｜/,
    /^转写完成[｜|]/, /^\[transcribe\]\s*转写完成/, /^转写可信度低/, /^转写特征提示/,
    /^(\[transcribe\]\s*)?语气词密度正常/, /^(\[transcribe\]\s*)?语气词偏多（每千字/, /^已精炼：语气词/,
    /^语气词密度在正常范围，跳过精炼/, /^精炼(稿写入失败|未完成|异常)/, /^\[vframe\]\s*画面识别/, /^文字稿已落盘/, /^写入媒体日志/,
    /^正在写入课程日志/, /^转写稿已保存/, /^转码已完成/, /^扩展任务完成/, /^网址转写完成/, /^transcode-done/, /^ai-start/, /^ai-done/,
    /^正在 AI 修正第\s*\d+\s*\//, /^本地检测到\s*\d+\s*组疑似型号混写/, /^后置阶段异常/,
    /^正在从视频画面提取文字证据/, /^画面识别完成/, /^画面(无可用文字证据|证据不可用)，仅按转写文本核对/, /^正在对照逐帧画面与转写稿/, /^frame-fatal/, /^正在逐帧识别/,
    /^\[vision-understand\]/, /^已整理画面理解/, /^画面理解(未完成|异常)/,
    /^正在通读日志/, /^已识别到\s*\d+\s*个专有名词/, /^正在联网查证/, /^已核对\s*\d+\/\d+\s*批/,
    /^检查日志全文内容合规性/, /^查证到\s*\d+\s*处错误/, /^修正未能应用/, /^联网核对完成/, /^AI 正在核验/, /^AI 已确认/,
    /^已自动修正/, /^日志已保存到/, /^联网核对跳过/, /^正在生成 Total\.md 索引摘要/, /^已写入 Total\.md/, /^索引摘要未生成/,
    /^Total\.md 索引写入失败/, /^正在总结日志内容进行文档重命名/, /^AI 修正完成/, /^AI 修正失败/, /^转写成功，AI 修正失败/,
    /^AI 已重命名日志：/, /^AI 命名失败，保留原文件名/, /^离线模式：仅纯引擎转写/, /^AI 修正失败，保留原文件名/,
    /^转写完成：/,
    // 第102轮（prompt-100 §1.1）：补全新版真实文案（消除 rank=999 漏项/乱序）
    /^批量转写：共\s*\d+\s*个文件/, /^正在转写第\s*\d+\s*\/\s*\d+\s*个/, /^转码\s*\d+\s*·\s*已完成\s*\d+\s*\/\s*\d+/,
    /^开始转写\s*\[\d+\/\d+\]/, /^正在处理第\s*\d+\s*\/\s*\d+\s*个/, /^转码中/, /^读取进度/,
    /^AI 裁定\s*\d+\s*\/\s*\d+/, /^AI 修正：已完成/, /^已保存\s*\d+\s*篇日志/, /^job-failed/, /^pipeline-/,
    /^转写完成\s*·\s*段数/, /^扩展下载/, /^扩展解析/, /^扩展转写/, /^扩展 AI 修正/,
  ]
  const _mediaStepWarned = new Set()
  // 第102轮（prompt-100 §1.1/1.2）：移植原版三段分组（1=任务·视频选取/下载 2=任务·转码/AI前置 3=任务·AI修正与保存）
  function mediaStepNormText(text) {
    return String(text || '').trim().replace(/^\[[^\]]{1,24}\]\s*/, '')
  }
  // 终态行（日志保存成功/完整路径、取消、失败）永远排在卡片最末
  const MEDIA_FINAL_STEP_RE = /^(日志保存成功|日志已保存到|转写完成\s*[：·].*日志|转写成功，AI 修正失败|已取消转写任务|转写失败[：:]|已暂停任务|任务已暂停)/
  // ===== v1.17.2：转码日志卡三段（阶段一 下载/视频选取 · 阶段二 引擎/抽帧识别 · 阶段三 AI 入场修正日志）=====
  const MEDIA_STAGE_TITLES = { 1: '阶段一 · 下载/视频选取', 2: '阶段二 · 引擎/抽帧识别', 3: '阶段三 · AI 入场修正日志' }
  const MEDIA_STAGE_LIMIT = 10
  // 终态行/失败行：永远归入阶段三尾部（不参与阶段归属推断）
  function mediaIsTailLine(text) {
    const t = String(text || '').trim()
    if (MEDIA_FINAL_STEP_RE.test(t)) return true
    if (/^(转写失败[：:]|失败[：:]|已取消转写任务|已暂停任务|任务已暂停|扩展转码｜完成|job-failed|job-canceled|pipeline-job-failed|pipeline-job-canceled)/.test(t)) return true
    if (/：失败/.test(t)) return true
    return false
  }
  // 日志 → 阶段归属（1/2/3；0=未登记，由调用方按「前一条已知阶段」兜底）
  function mediaStageOf(text, key) {
    const t = mediaStepNormText(String(text || ''))
    const k = String(key || '')
    if (!t) return 0
    if (/^pipeline-(ai|verify|offline|proofread)/.test(k)) return 3
    if (/^pipeline-(transcode|transcribe)/.test(k)) return 2
    if (/^pipeline-(download|queued)/.test(k)) return 1
    // 阶段三（AI 入场）：AI 修正/核对/裁定/命名/Total/画面理解/日志保存/终态
    if (/^(AI 裁定|AI 已重命名日志|AI 命名失败|AI 修正失败，保留原文件名|离线模式：仅纯引擎转写|正在 AI 修正|AI 修正|AI 修正完成|AI 修正失败|本地检测到|后置阶段|正在从视频画面|画面|正在对照逐帧|\[vision-understand\]|已整理画面理解|正在通读日志|已识别到|正在联网查证|已核对|检查日志|查证到|修正未能|联网核对|AI 正在核验|AI 已确认|已自动修正|日志已保存|Total\.md|正在生成 Total|已写入 Total|索引摘要|正在总结日志|转写成功|已保存\s*\d+\s*篇日志|扩展 AI 修正|ai-start|ai-done)/.test(t)) return 3
    // 阶段二（引擎/抽帧识别）；注意 mediaStepNormText 已剥掉行首的 [transcribe]/[vframe]/[probe] 标签，这里按剥后文本匹配
    if (/^(探测|转成文字中|加速档位|SenseVoice｜|常驻模式|常驻就绪|音频\s*[\d.]+s|正在转写音频|转写完成｜|转写完成\||转写完成\s*·|转写可信度|转写特征|语气词|已精炼|精炼|文字稿已落盘|写入媒体日志|正在写入课程日志|转写稿已保存|转码已完成|扩展任务完成|扩展转写|网址转写完成|抽帧|画面识别|transcode|pipeline-transcode)/.test(t)) return 2
    // 阶段一（下载/视频选取）
    if (/^(开始转成文字|开始转写|开始批量转写|正在转写第|正在转写\s*\d+\s*个文件|正在转写[：:]|已选择|批量转写：|正在处理第|转码\s*\d+\s*·|转码已完成|转码中|读取进度|转码前|开始转码|网址转写：|扩展请求抓取|扩展下载|扩展解析|页面读取|页面扫描|页面就绪|定位中|章节｜|课程｜|课程名|媒体下载|正在解析网址|下载中|下载完成|已下载待转写|文字稿｜本地已有|复用已缓存|直播流|正在下载视频画面轨|画面轨|音画|获取到本地视频路径|视频名：|download-start|download-done)/.test(t)) return 1
    return 0
  }
  // 汇总：同族折叠（保留最后一次）后，严格按到达顺序（seq=i）堆叠，不再按 rank 回插中间
  function mediaBuildStageModel(m) {
    const raw = Array.isArray(m && m.steps) ? m.steps : []
    const items = []
    for (let i = 0; i < raw.length; i++) {
      const s = raw[i]
      if (!s) continue
      const text = String(s.text || '').trim()
      if (!text) continue
      items.push({ s, text, i })
    }
    const groups = new Map()
    for (const it of items) {
      const key0 = String(it.s.key || '')
      const fam = mediaProgressFamily(key0, it.text)
      const gkey = fam ? ('fam:' + fam) : ('txt:' + it.text)
      let g = groups.get(gkey)
      if (!g) { g = { fam, key: gkey, list: [] }; groups.set(gkey, g) }
      g.list.push(it)
    }
    const uniq = []
    for (const g of groups.values()) {
      const last = g.list[g.list.length - 1]
      const text = g.fam ? mediaFamilyDisplay(g.fam, g.list) : last.text
      uniq.push({ it: last, text, family: g.fam, count: g.list.length })
    }
    uniq.sort((a, b) => a.it.i - b.it.i)
    const stageLines = { 1: [], 2: [], 3: [] }
    const tail = []
    let prevStage = 1
    for (const x of uniq) {
      const sObj = Object.assign({}, x.it.s, { text: x.text })
      const isTail = mediaIsTailLine(x.text)
      let st = mediaStageOf(x.text, sObj.key)
      if (isTail) st = 3
      else if (!st) st = prevStage
      else prevStage = st
      const line = Object.assign({}, sObj, { _group: st, _stage: st, _family: x.family || '', _seq: x.it.i })
      if (isTail) tail.push(line)
      stageLines[st].push(line)
    }
    const stages = [1, 2, 3].map((st) => ({ stage: st, title: MEDIA_STAGE_TITLES[st], lines: stageLines[st] }))
    return { stages, tail, flat: uniq }
  }
  // 状态指示灯：idle=无日志 · running=闪烁（有进行中行）· done=常亮（该阶段全部完成）· failed=红灯常亮（失败/取消）
  function mediaStageLamps(model, m) {
    const lamps = model.stages.map((st) => {
      if (!st.lines.length) return 'idle'
      if (st.lines.some((l) => l.running)) return 'running'
      return 'done'
    })
    const hasErr = Boolean(m && m.error) || model.stages.some((st) => st.lines.some((l) => l.kind === 'err' || (mediaIsTailLine(l.text) && /失败|取消|暂停/.test(l.text))))
    if (hasErr) {
      for (let i = lamps.length - 1; i >= 0; i--) {
        if (lamps[i] === 'idle') continue
        if (lamps[i] !== 'running') lamps[i] = 'failed'
        break
      }
    }
    return lamps
  }
  // 滚动交接判据：阶段自身还能在该方向滚动 → stage；否则（无溢出/已到边界）→ page
  function resolveWheelOwner(o) {
    const x = o && typeof o === 'object' ? o : {}
    if (!x.hasOverflow) return 'page'
    const top = Number(x.scrollTop) || 0
    const max = Math.max(0, (Number(x.scrollHeight) || 0) - (Number(x.clientHeight) || 0))
    const dy = Number(x.deltaY) || 0
    if (dy > 0) return top < max - 0.5 ? 'stage' : 'page'
    if (dy < 0) return top > 0.5 ? 'stage' : 'page'
    return 'page'
  }
  function mediaStageLineEl(s, now) {
    const isRun = !!s.running
    const line = el('div', 'media-step-line' + (s.kind === 'err' ? ' err' : isRun ? ' running' : ''))
    line.dataset.group = String(s._group || 1)
    if (s._family) line.dataset.family = String(s._family)
    line.appendChild(el('span', 'media-step-mark'))
    line.appendChild(el('span', 'media-step-text', String(s.text || '')))
    if (isRun) {
      const st = Number(s.startedAt) > 0 ? Number(s.startedAt) : now
      const tm = el('span', 'media-step-timer', '已等待 ' + fmtElapsed(now - st))
      tm.dataset.start = String(st)
      line.appendChild(tm)
    }
    return line
  }
  // 兼容旧调用：返回按到达顺序排列的扁平步骤（带 _stage）
  // 第104轮（v1.15.6 §12/§15）：进度族识别 + 批量队列事件堆叠（同类/同进度只占一行，文本就地更新）
  const BATCH_STAGE_TYPES = new Set(['download-start', 'download-done', 'transcode-start', 'transcode-done', 'ai-start', 'ai-done', 'job-failed', 'job-canceled'])
  function mediaProgressFamily(key, text) {
    const t = String(text || '').trim()
    const k = String(key || '')
    if (/^download-start\b/.test(t)) return 'batch-download-start'
    if (/^download-done\b/.test(t)) return 'batch-download-done'
    if (/^transcode-start\b/.test(t)) return 'batch-transcribe-start'
    if (/^transcode-done\b/.test(t)) return 'batch-transcribe-done'
    if (/^ai-start\b/.test(t)) return 'batch-ai-start'
    if (/^ai-done\b/.test(t)) return 'batch-ai-done'
    if (/^(已请求取消|正在取消|已取消批量转写)/.test(t)) return 'cancel-progress'
    if (/^下载中\s*\d+%/.test(t)) return 'download-pct'
    if (/^AI 裁定\s*\d+\s*\/\s*\d+/.test(t)) return 'adjudicate'
    if (/^已核对\s*\d+\s*\/\s*\d+\s*批/.test(t)) return 'verify-batch'
    if (/^正在 AI 修正第\s*\d+\s*\/\s*\d+/.test(t)) return 'ai-fix'
    if (/^正在转写第\s*\d+\s*\/\s*\d+\s*个/.test(t)) return 'batch-head'
    if (/^正在处理第\s*\d+\s*\/\s*\d+\s*个/.test(t)) return 'batch-head'
    if (/^开始转写\s*\[\d+\/\d+\]/.test(t)) return 'batch-start-index'
    if (/^转码\s*\d+\s*·\s*已完成\s*\d+\s*\/\s*\d+/.test(t)) return 'batch-queue'
    if (/^转码已完成\s*\d+\s*\/\s*\d+$/.test(t)) return 'batch-queue'
    if (/^AI 修正：已完成\s*\d+\s*\/\s*\d+/.test(t)) return 'batch-ai'
    if (/^batch-/.test(k)) return 'key:' + k
    return ''
  }
  function mediaFamilyDisplay(fam, list) {
    const last = list[list.length - 1]
    const name = String((last && last.text) || '').replace(/^[^：:]*[：:]\s*/, '').replace(/（[^）]*）\s*$/, '').trim().slice(0, 60)
    const n = list.length
    switch (fam) {
      case 'batch-download-start': return `download-start · 下载中：${name}（已记录 ${n} 次）`
      case 'batch-download-done': return `download-done · 下载完成 ${n} 个 · 最近：${name}`
      case 'batch-transcribe-start': return `transcode-start · 正在转写：${name}（已记录 ${n} 次）`
      case 'batch-transcribe-done': return `transcode-done · 转写完成 ${n} 个 · 最近：${name}`
      case 'batch-ai-start': return `ai-start · AI 修正中：${name}（已记录 ${n} 次）`
      case 'batch-ai-done': return `ai-done · AI 修正完成 ${n} 个 · 最近：${name}`
      default: return String((last && last.text) || '')
    }
  }
  // 兼容旧调用：返回按到达顺序排列的扁平步骤（带 _stage）
  function mediaStepsForDisplay(m) {
    const model = mediaBuildStageModel(m)
    return model.stages.reduce((acc, st) => acc.concat(st.lines), [])
  }
  // 每阶段最多显示 10 行：>10 行时设 max-height = 前 10 行实测高度，出现阶段内滚动条；≤10 行不产生任何滚动机制
  function syncMediaStageOverflow(card) {
    if (!card || typeof card.querySelectorAll !== 'function') return
    let bodies = []
    try { bodies = card.querySelectorAll('.media-stage-body') } catch { bodies = [] }
    for (const body of bodies) {
      let lines = []
      try { lines = body.querySelectorAll ? body.querySelectorAll('.media-step-line') : [] } catch { lines = [] }
      const n = Number(body.dataset && body.dataset.count) || lines.length
      const cl = body.classList
      if (n <= MEDIA_STAGE_LIMIT) {
        if (cl && typeof cl.remove === 'function') cl.remove('scrollable')
        body.dataset.scrollable = '0'
        body.style.maxHeight = ''
        body.style.overflowY = ''
        continue
      }
      if (cl && typeof cl.add === 'function') cl.add('scrollable')
      body.dataset.scrollable = '1'
      body.style.maxHeight = 'none'
      body.style.overflowY = 'visible'
      let h = 0
      try {
        const first = lines[0], tenth = lines[MEDIA_STAGE_LIMIT - 1]
        if (first && tenth && typeof first.getBoundingClientRect === 'function') {
          const r1 = first.getBoundingClientRect(), r10 = tenth.getBoundingClientRect()
          h = Math.ceil(r10.bottom - r1.top)
        }
      } catch {}
      if (!(h > 0)) h = Math.round(MEDIA_STAGE_LIMIT * 20 + (MEDIA_STAGE_LIMIT - 1) * 6)
      body.style.maxHeight = (h + 2) + 'px'
      body.style.overflowY = 'auto'
    }
  }
  let _mediaElapsedTimer = 0
  function mediaElapsedTick() {
    const nodes = document.querySelectorAll('.media-step-timer[data-start]')
    if (!nodes.length) { stopMediaElapsedTimer(); return }
    const now = Date.now()
    for (const n of nodes) {
      const st = Number(n.dataset.start) || now
      n.textContent = '已等待 ' + fmtElapsed(now - st)
    }
  }
  function ensureMediaElapsedTimer() {
    if (_mediaElapsedTimer) return
    _mediaElapsedTimer = setInterval(mediaElapsedTick, 1000)
  }
  function stopMediaElapsedTimer() {
    if (_mediaElapsedTimer) { clearInterval(_mediaElapsedTimer); _mediaElapsedTimer = 0 }
  }

  function mediaSourceLabel(source) {
    const s = String(source || '').toLowerCase()
    if (s === 'ext') return '扩展下载（浏览器扩展）'
    if (s === 'ext-page') return '扩展抓取（浏览器扩展）'
    if (s === 'capture') return '应用内抓取'
    if (s === 'url') return '网址转写'
    if (s === 'batch') return '批量转写'
    if (s === 'local' || s === 'media') return '导入视频/音频'
    return ''
  }
  function renderMediaSteps(m) {
    const card = el('div', 'media-steps')
    // 2026-12-26 修复（图1 bug）：转码日志卡头部显示视频名 + 任务来源
    const cardTitle = String((m && (m.title || m.file)) || '').trim()
    const cardSource = mediaSourceLabel(m && m.source)
    if (cardTitle || cardSource) {
      const head = el('div', 'media-card-head')
      if (cardTitle) head.appendChild(el('span', 'media-card-title', `${m && m.mediaKind === 'audio' ? '音频' : '视频'}：${cardTitle}`))
      if (cardSource) head.appendChild(el('span', 'media-card-from', `来源：${cardSource}`))
      card.appendChild(head)
    }
    const model = mediaBuildStageModel(m)
    const lamps = mediaStageLamps(model, m)
    let hasRunning = false
    const now = Date.now()
    const savedScroll = (m && m._stageScroll && typeof m._stageScroll === 'object') ? m._stageScroll : {}
    model.stages.forEach((st, si) => {
      if (!st.lines.length) return
      const sec = el('div', 'media-stage')
      sec.dataset.stage = String(st.stage)
      sec.dataset.status = lamps[si]
      const head = el('div', 'media-stage-head')
      const lamp = el('span', 'media-stage-lamp ' + lamps[si])
      lamp.dataset.lamp = lamps[si]
      try { lamp.setAttribute('aria-label', lamps[si] === 'running' ? '进行中' : lamps[si] === 'done' ? '已完成' : lamps[si] === 'failed' ? '失败' : '未开始') } catch {}
      head.appendChild(lamp)
      head.appendChild(el('span', 'media-stage-title', st.title))
      head.appendChild(el('span', 'media-stage-count', String(st.lines.length)))
      sec.appendChild(head)
      const body = el('div', 'media-stage-body')
      body.dataset.stage = String(st.stage)
      body.dataset.count = String(st.lines.length)
      body.dataset.scrollable = '0'
      const stageRunning = st.lines.some((l) => l.running)
      if (stageRunning) body.dataset.hasRunning = '1'
      for (const s of st.lines) {
        if (s.running) hasRunning = true
        body.appendChild(mediaStageLineEl(s, now))
      }
      if (typeof body.addEventListener === 'function') {
        body.addEventListener('scroll', () => {
          try { if (!m._stageScroll) m._stageScroll = {}; m._stageScroll[st.stage] = body.scrollTop } catch {}
        }, { passive: true })
        // 滚动交接：指针在该阶段上 → 阶段内未到边界时由阶段滚动；到边界/无溢出 → 交给总页面；指针移到其它阶段 → 该阶段自己的监听接管
        body.addEventListener('wheel', (e) => {
          const hasOverflow = body.scrollHeight - body.clientHeight > 1
          const owner = resolveWheelOwner({ hasOverflow, scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, deltaY: e.deltaY })
          if (owner === 'stage') {
            e.preventDefault()
            e.stopPropagation()
            body.scrollTop += e.deltaY
          } else {
            e.preventDefault()
            try { const sc = document.getElementById('scroll'); if (sc) sc.scrollTop += e.deltaY } catch {}
          }
        }, { passive: false })
        body.addEventListener('keydown', (e) => {
          if (!(body.classList && body.classList.contains('scrollable'))) return
          const k = e.key
          let dir = 0, stepPx = 0
          if (k === 'ArrowDown') { dir = 1; stepPx = 40 }
          else if (k === 'ArrowUp') { dir = -1; stepPx = -40 }
          else if (k === 'PageDown') { dir = 1; stepPx = Math.max(40, Math.round(body.clientHeight * 0.9)) }
          else if (k === 'PageUp') { dir = -1; stepPx = -Math.max(40, Math.round(body.clientHeight * 0.9)) }
          else if (k === 'End') { dir = 1; stepPx = body.scrollHeight }
          else if (k === 'Home') { dir = -1; stepPx = -body.scrollHeight }
          else return
          const owner = resolveWheelOwner({ hasOverflow: true, scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, deltaY: dir })
          if (owner === 'stage') { e.preventDefault(); e.stopPropagation(); body.scrollTop += stepPx }
        })
      }
      sec.appendChild(body)
      card.appendChild(sec)
    })
    if (m && m.content) card.appendChild(el('div', 'media-step-text', String(m.content)))
    if (m && m.error) card.appendChild(el('div', 'media-step-line err', String(m.error)))
    if (hasRunning) {
      ensureMediaElapsedTimer()
    } else if (!_mediaCardState.running) {
      stopMediaElapsedTimer()
    }
    // v1.17.2（复查中#11）：任务仍在运行（_mediaCardState.running）但当前无 running 行时不得误判为终态（否则会把正在查看的日志卡强制拉到底）
    const finished = !hasRunning && !(_mediaCardState && _mediaCardState.running)
    try {
      requestAnimationFrame(() => {
        try {
          if (!card.isConnected) return
          syncMediaStageOverflow(card)
          const bodies = card.querySelectorAll('.media-stage-body')
          if (finished) {
            for (const b of bodies) { b.scrollTop = b.scrollHeight }
            card.dataset.finished = '1'
            if (m && !m._latestShown) {
              m._latestShown = true
              try { if (!_userPaused && _scrollFollow && typeof scrollToBottom === 'function') scrollToBottom() } catch {}
            }
          } else {
            for (const b of bodies) {
              const stg = Number(b.dataset.stage) || 0
              if (b.dataset.hasRunning === '1') b.scrollTop = b.scrollHeight
              else if (stg && savedScroll[stg]) b.scrollTop = savedScroll[stg]
            }
          }
          if (!window.__sbMediaResizeBound) {
            window.__sbMediaResizeBound = true
            window.addEventListener('resize', () => { try { document.querySelectorAll('.media-steps').forEach((c) => syncMediaStageOverflow(c)) } catch {} })
          }
        } catch {}
      })
    } catch {}
    return card
  }

  function renderMessage(m) {
    const msg = m && typeof m === 'object' ? m : {}
    const role = msg.role === 'assistant' ? 'assistant' : 'user'
    const wrap = el('div', `msg ${role}`)
    const who = el('div', 'who')
    who.appendChild(speakerTag(role))
    const atNum = Number(msg.at)
    if (Number.isFinite(atNum) && atNum > 0) {
      try {
        who.appendChild(el('span', null, new Date(atNum).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })))
      } catch {}
    }
    wrap.appendChild(who)

    if (msg.kind === 'course-log') {
      wrap.appendChild(renderLogCard(msg))
      return wrap
    }
    if (msg.kind === 'compressed') {
      const note = el('div', 'ctx-compressed-note')
      note.appendChild(el('span', 'ctx-compressed-ico', '⌁'))
      note.appendChild(el('span', null, String(msg.content || '')))
      wrap.appendChild(note)
      return wrap
    }
    if (['media-transcribe', 'url-transcribe', 'recording-transcribe', 'ext-transcribe', 'capture-transcribe'].includes(msg.kind)) {
      wrap.appendChild(renderMediaSteps(msg))
      return wrap
    }
    if (['artifact-pending', 'artifact-result', 'artifact-error', 'learning-tool-result', 'learning-tool-error'].includes(msg.kind)) {
      wrap.appendChild(msg.kind.startsWith('learning-tool-') ? renderLearningToolCard(msg) : renderArtifactCard(msg))
      return wrap
    }

    const bubble = el('div', 'bubble')
    if (msg.thumb) {
      const pic = document.createElement('img')
      pic.className = 'msg-thumb'
      pic.src = msg.thumb
      pic.alt = msg.hasImage ? '我发的图片' : '图片'
      pic.title = '点开看大图'
      pic.draggable = false
      pic.addEventListener('click', async () => {
        if (msg.imgFile && api && api.chats && typeof api.chats.readImage === 'function') {
          pic.style.cursor = 'progress'
          try {
            const r = await api.chats.readImage({ file: msg.imgFile })
            if (r && r.ok && r.dataUrl) { openImagePreview(r.dataUrl); return }
          } catch {} finally { pic.style.cursor = '' }
        }
        openImagePreview(msg.thumb)
      })
      bubble.appendChild(pic)
    }
    if (msg.content) {
      const textNode = el('div', 'bubble-text')
      textNode.innerHTML = renderRich(msg.content, role === 'assistant')
      try { linkifyTimestamps(textNode) } catch {}
      if (msg.error) textNode.style.color = 'var(--err)'
      bubble.appendChild(textNode)
    }
    const ctx = Array.isArray(msg.context) ? msg.context : (Array.isArray(msg.sources) ? msg.sources : [])
    if (role === 'assistant') {
      if (msg.noWebReason) bubble.insertBefore(buildSrcIdBar([], { webSearch: false, reason: msg.noWebReason }), bubble.firstChild)
      else if (ctx.length) bubble.insertBefore(buildSrcIdBar(ctx), bubble.firstChild)
      else if (msg.noSource) bubble.insertBefore(buildSrcIdBar([]), bubble.firstChild)
      else if (msg.webSearch) bubble.insertBefore(buildSrcIdBar([], { webSearch: true }), bubble.firstChild)
      if (msg.degraded) {
        const tag = el('div', 'degraded-tag')
        tag.appendChild(iconSpan('warn', 13))
        tag.appendChild(el('span', null, msg.degradeReason ? '未使用 AI 模型 · 接口这次没调通，下面是这节日志的原文' : '未使用 AI 模型 · 下面是这节日志的原文'))
        bubble.insertBefore(tag, bubble.firstChild)
      }
    }

    if (role === 'assistant' && msg.reasoning) {
      const fold = el('div', 'think-fold done')
      const head = el('button', 'think-fold-head')
      head.type = 'button'
      head.setAttribute('aria-expanded', 'false')
      const chev = el('span', 'think-fold-chevron', '▸')
      const label = el('span', 'think-fold-label', msg.elapsedMs ? `已完成分析 · 用时 ${fmtCost(Number(msg.elapsedMs))}` : '已完成分析')
      head.appendChild(chev); head.appendChild(label)
      const body = el('div', 'think-fold-body', String(msg.reasoning))
      body.hidden = true
      head.addEventListener('click', () => {
        body.hidden = !body.hidden
        head.setAttribute('aria-expanded', String(!body.hidden))
        chev.textContent = body.hidden ? '▸' : '▾'
      })
      fold.appendChild(head); fold.appendChild(body)
      wrap.appendChild(fold)
    }
    if (role === 'assistant' && Array.isArray(msg.modelSwitches) && msg.modelSwitches.length) {
      for (const sw of msg.modelSwitches) wrap.appendChild(el('div', 'model-switch-line', String(sw)))
    }
    wrap.appendChild(bubble)
    if (role === 'assistant' && msg.aborted) wrap.appendChild(el('div', 'msg-stopped-note', '已停止生成'))
    if (role === 'assistant' && ctx.length) appendCtxRow(wrap, ctx)
    return wrap
  }

  function renderThread(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const hero = $('#hero')
    const thread = $('#thread')
    if (!hero || !thread) return
    if (api && typeof api.setActiveChat === 'function') {
      try { api.setActiveChat(state.activeId || null) } catch {}
    }
    const messages = Array.isArray(state.messages) ? state.messages : []
    const hasMessages = messages.length > 0
    const scrollEl = $('#scroll')
    // preserveScroll：媒体日志卡步进重绘时保持外层会话滚动位置不变（内部 .media-steps 自行滚动）
    const keepPaused = o.preserveScroll === true || _userPaused || !_scrollFollow
    const prevTop = scrollEl ? scrollEl.scrollTop : 0
    hero.hidden = hasMessages
    thread.innerHTML = ''
    for (const m of messages) {
      try { thread.appendChild(renderMessage(m)) } catch (err) { console.error('[render] 消息渲染失败', err) }
    }
    updateTopTitle()
    if (typeof window.reattachExtCard === 'function') {
      try { window.reattachExtCard() } catch {}
    }
    if (hasMessages) {
      const lastUsage = [...messages].reverse().find((m) => m && m.role === 'assistant' && m.usage) || null
      try { updateFootStats(lastUsage) } catch (e) { logErr('foot', e) }
      if (keepPaused) {
        setProgrammaticScrollTop(prevTop)
        updateJumpLatest()
      } else {
        scrollToBottom()
      }
    } else {
      try { void refreshTodayTokens() } catch {}
      const cv = document.getElementById('foot-ctx-value')
      const fill = document.getElementById('foot-ctx-fill')
      if (cv) { cv.textContent = '—'; cv.title = '' }
      if (fill) {
        fill.style.width = '0%'
        const bar = fill.parentElement
        if (bar) bar.classList.remove('warn', 'danger')
      }
    }
  }
  window.__sbRender = { renderRich, stripTrailingAside, buildSrcIdBar, renderMessage, renderThread, updateFootStats, refreshContextUsage, compressContextIfNeeded, saveDraft, restoreDraft }
  // 第104轮（§12/§15）日志卡堆叠/计时/折叠的内部自测钩子（仅读取/纯函数验证用）
  window.__sbMediaDebug = { mediaCardStep, mediaStepsForDisplay, renderMediaSteps, mediaProgressFamily, mediaFamilyDisplay, mediaCardFinish, stopMediaElapsedTimer, getMediaState: () => ({ running: _mediaCardState.running, batch: _mediaCardState.batch, hasMsg: Boolean(_mediaCardState.msg) }) }
  window.__sbModalDebug = {
    state: () => {
      const m = document.getElementById('modal-settings')
      return {
        settingsOpen: _settingsOpen,
        closing: m ? (m.dataset.closing || '') : '',
        panelAnim: Boolean(_settingsPanelAnim),
        sideAnim: Boolean(_settingsSideAnim),
        maskHidden: m ? m.hidden : null,
        body: document.body.className,
      }
    },
  }

  function defaultVisibleChats() {
    return (Array.isArray(state.chats) ? state.chats : []).filter((c) => c && !c.projectId)
  }

  function buildChatItem(chat) {
    const item = el('div', 'chat-item')
    item.dataset.chatId = chat.id
    if (!_batchMode && state.activeId === chat.id) item.classList.add('active')
    if (_batchMode && _batchSel.has(chat.id)) item.classList.add('picked')

    if (_batchMode) {
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.className = 'batch-cb'
      cb.checked = _batchSel.has(chat.id)
      cb.addEventListener('click', (event) => event.stopPropagation())
      cb.addEventListener('change', () => toggleBatchPick(chat.id))
      item.appendChild(cb)
    } else {
      item.appendChild(iconSpan('message', 13))
    }

    item.appendChild(el('span', 'name', chat.title || '新对话'))
    item.addEventListener('click', () => {
      if (_batchMode) toggleBatchPick(chat.id)
      else openChat(chat.id)
    })
    item.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      event.stopPropagation()
      showChatContextMenu(event.clientX, event.clientY, chat)
    })
    return item
  }

  function renderChatList() {
    const list = $('#chat-list')
    if (!list) return
    list.innerHTML = ''
    const chats = defaultVisibleChats()
    if (!chats.length) {
      const title = el('div', 'chat-group-title')
      title.appendChild(el('span', '', '还没有对话，点上面「开启新对话」'))
      list.appendChild(title)
      return
    }
    const order = ['今天', '昨天', '7 天内', '更早']
    const groups = new Map(order.map((name) => [name, []]))
    for (const chat of chats) {
      const key = groupOf(chat.updatedAt)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(chat)
    }
    for (const name of order) {
      const items = groups.get(name) || []
      if (!items.length) continue
      const group = el('div', 'chat-group')
      const title = el('div', 'chat-group-title')
      title.appendChild(el('span', '', name))
      group.appendChild(title)
      for (const chat of items) group.appendChild(buildChatItem(chat))
      list.appendChild(group)
    }
  }

  function focusInput() {
    const input = document.getElementById('input')
    if (input) {
      try { input.focus() } catch {}
    }
  }

  async function openChat(id) {
    if (!id) return false
    if (_streamLock && _streamLock.ownerId === state.activeId) {
      toast('正在生成回答，请先点停止或等待完成')
      return false
    }
    const ticket = ++_openSeq
    const prevId = state.activeId
    if (prevId && prevId !== id) {
      const inp = document.getElementById('input')
      saveDraft(prevId, { text: inp ? inp.value : '', image: state.image, intent: state.intent })
    }
    state.activeId = id
    hideChatContextMenu()
    if (_projState.pageId) closeProjectPage({ keepView: true })
    renderChatList()
    renderSideProjects()
    try {
      const detail = await api.chats.get({ id })
      if (ticket !== _openSeq || state.activeId !== id) return false
      if (!detail) {
        toast('该会话已不存在')
        state.drafts.delete(id)
        state.activeId = null
        state.messages = []
        if (api && typeof api.setActiveChat === 'function') {
          try { api.setActiveChat(null) } catch {}
        }
        renderThread()
        await refreshChats()
        return false
      }
      state.messages = Array.isArray(detail.messages) ? detail.messages : []
      if (api && typeof api.setActiveChat === 'function') {
        try { api.setActiveChat(id) } catch {}
      }
      restoreDraft(id)
      resumeFollow()
      renderThread()
      scrollToBottom(true)
      return true
    } catch (err) {
      if (ticket !== _openSeq) return false
      console.error('[chat] 打开会话失败', err)
      toast('打开会话失败：' + (err && err.message ? err.message : err))
      state.activeId = null
      state.messages = []
      if (api && typeof api.setActiveChat === 'function') {
        try { api.setActiveChat(null) } catch {}
      }
      renderThread()
      renderChatList()
      return false
    }
  }

  async function refreshChats() {
    if (api && api.chats && typeof api.chats.list === 'function') {
      try {
        const list = await api.chats.list()
        state.chats = Array.isArray(list) ? list : []
      } catch (err) {
        console.error('[chat] 读取会话列表失败', err)
        toast('加载会话列表失败：' + (err && err.message ? err.message : err))
      }
    }
    hideChatContextMenu()
    if (_batchSel.size) {
      const ids = new Set(state.chats.map((c) => c.id))
      for (const id of [..._batchSel]) {
        if (!ids.has(id)) _batchSel.delete(id)
      }
    }
    if (state.activeId && !state.chats.some((c) => c.id === state.activeId)) {
      if (state.drafts instanceof Map) state.drafts.delete(state.activeId)
      state.activeId = null
      state.messages = []
      if (api && typeof api.setActiveChat === 'function') {
        try { api.setActiveChat(null) } catch {}
      }
      try { renderThread() } catch {}
    }
    if (_batchMode && state.chats.length === 0) {
      setBatchMode(false)
    } else {
      renderChatList()
      updateBatchBar()
    }
    renderSideProjects()
    updateTopTitle()
    return state.chats
  }

  async function newChat() {
    if (_streamLock && _streamLock.ownerId === state.activeId) {
      toast('正在生成回答，请先点停止或等待完成')
      return { blocked: true }
    }
    if (_sidebarView === 'projects') {
      const pid = _projState.currentId
      const proj = (_projState.projects || []).find((p) => p.id === pid)
      if (!proj) {
        toast('请先在项目视图选择一个项目，或切回默认视图', { kind: 'warn' })
        return { blocked: true }
      }
      if (proj.archived) {
        toast('项目已归档，不能新建对话', { kind: 'warn' })
        return { blocked: true }
      }
      return await newProjectChat(pid)
    }
    if (_newChatInFlight) return _newChatInFlight
    _newChatInFlight = (async () => {
      try {
        let chats = []
        try {
          chats = await api.chats.list()
          if (!Array.isArray(chats)) chats = []
        } catch (err) {
          console.error('[chat] 新建前读取列表失败', err)
          toast('加载会话列表失败：' + (err && err.message ? err.message : err))
          return null
        }
        const isShell = (c) => c && (c.projectId || null) === null && c.messageCount === 0 && c.titleAuto !== false && !c.lesson && (c.title || '新对话') === '新对话'
        const empties = chats.filter(isShell)
        const keep = empties.find((c) => c.id === state.activeId) || empties[0] || null
        for (const extra of empties) {
          if (keep && extra.id === keep.id) continue
          try {
            const ok = await api.chats.delete({ id: extra.id })
            if (ok === true && state.drafts instanceof Map) state.drafts.delete(extra.id)
            if (ok !== true) console.warn('[chat] 清理空壳未成功', extra.id)
          } catch (err) { console.error('[chat] 清理空壳失败', err) }
        }
        const oldId = state.activeId
        const oldInput = document.getElementById('input')
        if (oldId && !(keep && keep.id === oldId)) {
          saveDraft(oldId, { text: oldInput ? oldInput.value : '', image: state.image, intent: state.intent })
        }
        if (keep) {
          state.activeId = keep.id
          state.messages = []
          await refreshChats()
          if (_projState.pageId) closeProjectPage({ keepView: true })
          if (api && typeof api.setActiveChat === 'function') {
            try { api.setActiveChat(keep.id) } catch {}
          }
          restoreDraft(keep.id)
          renderChatList()
          renderSideProjects()
          renderThread()
          try { void refreshTodayTokens() } catch {}
          focusInput()
          return { id: keep.id, reused: true }
        }
        let created = null
        try {
          created = await api.chats.create({ projectId: null })
        } catch (err) {
          console.error('[chat] 新建会话失败', err)
          toast('新建会话失败：' + (err && err.message ? err.message : err))
          return null
        }
        if (!created || !created.id) {
          toast('新建会话失败：' + ((created && (created.message || created.error)) || '返回结果无效'))
          return null
        }
        await refreshChats()
        if (_projState.pageId) closeProjectPage({ keepView: true })
        state.activeId = created.id
        state.messages = []
        if (api && typeof api.setActiveChat === 'function') {
          try { api.setActiveChat(created.id) } catch {}
        }
        restoreDraft(created.id)
        renderChatList()
        renderSideProjects()
        renderThread()
        try { void refreshTodayTokens() } catch {}
        focusInput()
        return created
      } finally {
        _newChatInFlight = null
      }
    })()
    return _newChatInFlight
  }

  function updateBatchBar() {
    const total = defaultVisibleChats().length
    const n = _batchSel.size
    const count = $('#batch-count')
    const delBtn = $('#btn-batch-del')
    const allCb = $('#batch-all-cb')
    if (count) count.textContent = `已选 ${n} / ${total}`
    if (delBtn) delBtn.disabled = n === 0
    if (allCb) {
      allCb.checked = total > 0 && n === total
      allCb.indeterminate = n > 0 && n < total
    }
  }

  function setBatchMode(on) {
    if (on && _sidebarView === 'projects') setSidebarView('default')
    _batchMode = !!on
    if (!_batchMode) _batchSel.clear()
    const btn = $('#btn-batch')
    const bar = $('#batch-bar')
    if (btn) btn.classList.toggle('on', _batchMode)
    if (bar) bar.hidden = !_batchMode
    hideChatContextMenu()
    renderChatList()
    updateBatchBar()
  }

  function toggleBatchPick(id) {
    if (_batchSel.has(id)) _batchSel.delete(id)
    else _batchSel.add(id)
    renderChatList()
    updateBatchBar()
  }

  function confirmBatchDelete(n) {
    return new Promise((resolve) => {
      const mask = el('div', 'batch-mask')
      const modal = el('div', 'batch-modal')
      modal.appendChild(el('div', 'batch-modal-title', `删除 ${n} 个会话？`))
      modal.appendChild(el('div', 'batch-modal-text', '删除后无法恢复。这些会话里的消息会一并清除。'))
      const btns = el('div', 'batch-modal-btns')
      const cancelBtn = el('button', 'batch-modal-cancel', '取消')
      cancelBtn.type = 'button'
      const okBtn = el('button', 'batch-modal-ok', '删除')
      okBtn.type = 'button'
      btns.appendChild(cancelBtn)
      btns.appendChild(okBtn)
      modal.appendChild(btns)
      mask.appendChild(modal)
      document.body.appendChild(mask)
      okBtn.focus()

      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        mask.remove()
        document.removeEventListener('keydown', onKey, true)
        resolve(value)
      }
      const onKey = (event) => {
        if (event.key !== 'Escape' || imeBusy(event)) return
        event.preventDefault()
        finish(false)
      }
      cancelBtn.addEventListener('click', () => finish(false))
      okBtn.addEventListener('click', () => finish(true))
      mask.addEventListener('mousedown', (event) => {
        if (event.target === mask) finish(false)
      })
      document.addEventListener('keydown', onKey, true)
    })
  }

  async function deleteSelectedChats() {
    const ids = Array.from(_batchSel)
    const failed = new Set()
    let done = 0
    for (const id of ids) {
      try {
        let ok = false
        if (api && api.chats && typeof api.chats.delete === 'function') ok = await api.chats.delete({ id })
        if (ok === true) {
          done++
          if (state.drafts instanceof Map) state.drafts.delete(id)
        } else {
          failed.add(id)
        }
      } catch (err) {
        console.error('[chat] 批量删除失败', err)
        failed.add(id)
      }
    }
    for (const id of ids) {
      if (!failed.has(id)) _batchSel.delete(id)
    }
    if (state.activeId && ids.includes(state.activeId) && !failed.has(state.activeId)) {
      state.activeId = null
      state.messages = []
      if (api && typeof api.setActiveChat === 'function') {
        try { api.setActiveChat(null) } catch {}
      }
    }
    if (api && typeof api.log === 'function') api.log(`[del] 批量删除完成：成功 ${done} 条，失败 ${failed.size} 条`)
    if (failed.size) toast(`已删除 ${done} 条，${failed.size} 条未删除，请重试`, { kind: 'warn' })
    else {
      _batchSel.clear()
      toast(`已删除 ${done} 个会话`)
    }
    await refreshChats()
    renderThread()
    setBatchMode(failed.size > 0)
  }

  function initChatList() {
    const btnBatch = $('#btn-batch')
    if (btnBatch) btnBatch.addEventListener('click', () => setBatchMode(!_batchMode))

    const btnCancel = $('#btn-batch-cancel')
    if (btnCancel) btnCancel.addEventListener('click', () => setBatchMode(false))

    const allCb = $('#batch-all-cb')
    if (allCb) {
      allCb.addEventListener('change', () => {
        if (allCb.checked) {
          for (const chat of defaultVisibleChats()) _batchSel.add(chat.id)
        } else {
          _batchSel.clear()
        }
        renderChatList()
        updateBatchBar()
      })
    }

    const btnDel = $('#btn-batch-del')
    if (btnDel) {
      btnDel.addEventListener('click', async () => {
        const n = _batchSel.size
        if (!n) return
        const ok = await confirmBatchDelete(n)
        if (ok) await deleteSelectedChats()
      })
    }

    renderChatList()
    updateBatchBar()
  }

  /* ---------- 会话右键菜单（§1.4.3） ---------- */

  function showChatContextMenu(x, y, chat) {
    const menu = document.getElementById('chat-ctx')
    if (!menu) return
    _ctxChat = chat || null
    _ctxProject = null
    const moveBtn = menu.querySelector('[data-act="move-project"]')
    const removeBtn = menu.querySelector('[data-act="remove-project"]')
    const delProjBtn = menu.querySelector('[data-act="delete-project"]')
    const renameBtn = menu.querySelector('[data-act="rename"]')
    const deleteBtn = menu.querySelector('[data-act="delete"]')
    const inProject = Boolean(chat && chat.projectId)
    if (renameBtn) renameBtn.hidden = false
    if (deleteBtn) deleteBtn.hidden = false
    if (moveBtn) moveBtn.hidden = inProject
    if (removeBtn) removeBtn.hidden = !inProject
    if (delProjBtn) delProjBtn.hidden = true
    menu.hidden = false
    menu.style.left = '0px'
    menu.style.top = '0px'
    const w = menu.offsetWidth
    const h = menu.offsetHeight
    const left = Math.max(8, Math.min(x, window.innerWidth - w - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - h - 8))
    menu.style.left = `${left}px`
    menu.style.top = `${top}px`
  }

  function showProjectContextMenu(x, y, project) {
    const menu = document.getElementById('chat-ctx')
    if (!menu || !project) return
    _ctxChat = null
    _ctxProject = project
    for (const sel of ['[data-act="rename"]', '[data-act="move-project"]', '[data-act="remove-project"]', '[data-act="delete"]']) {
      const b = menu.querySelector(sel)
      if (b) b.hidden = true
    }
    const delBtn = menu.querySelector('[data-act="delete-project"]')
    if (delBtn) delBtn.hidden = false
    menu.hidden = false
    menu.style.left = '0px'
    menu.style.top = '0px'
    const w = menu.offsetWidth
    const h = menu.offsetHeight
    const left = Math.max(8, Math.min(x, window.innerWidth - w - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - h - 8))
    menu.style.left = `${left}px`
    menu.style.top = `${top}px`
  }

  function hideChatContextMenu() {
    const menu = document.getElementById('chat-ctx')
    if (menu) menu.hidden = true
    _ctxChat = null
    _ctxProject = null
  }

  let _ctxProject = null

  async function deleteProjectFromSidebar(p) {
    if (!p || !p.id) return false
    const chats = (Array.isArray(state.chats) ? state.chats : []).filter((c) => (c.projectId || null) === p.id)
    if (_streamLock && chats.some((c) => c.id === _streamLock.ownerId)) {
      toast('项目内有对话正在生成回答，请先停止或等待完成', { kind: 'warn' })
      return false
    }
    const chatCount = chats.length
    const okConfirm = window.confirm(`确定删除项目「${p.name}」？只删除项目目录，不会删除课程日志和电子书。\n项目内的 ${chatCount} 个对话将移回默认视图，不会删除。`)
    if (!okConfirm) return false
    let r = null
    try {
      r = await api.projects.remove({ id: p.id })
    } catch (e) {
      r = { ok: false, message: String((e && e.message) || e) }
    }
    if (!r || !r.ok) {
      toast('删除失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
      return false
    }
    if (_projState.currentId === p.id) _projState.currentId = ''
    if (_projState.pageId === p.id) {
      _projState.pageId = ''
      closeProjectPage({ keepView: true })
    }
    toast(`项目已删除${chatCount ? `，${chatCount} 个对话已移回默认视图` : ''}`)
    await refreshChats()
    await refreshSidebarProjects()
    if (_projState.open && !document.getElementById('modal-projects').hidden) await refreshProjectsModal()
    updateTopTitle()
    renderSideProjects()
    return true
  }

  let _delChatCleanup = null

  function openDeleteChatModal(chat) {
    const delModal = document.getElementById('modal-del-chat')
    if (!delModal) return
    // 清理上一次可能残留的监听/动画（异常关闭路径兜底）
    try { if (typeof _delChatCleanup === 'function') _delChatCleanup() } catch {}
    _delChatCleanup = null
    const target = chat || null
    uiClearMotion(delModal)
    const panel = delModal.querySelector('.modal')
    if (panel) uiClearMotion(panel)
    delete delModal.dataset.closing
    delModal.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(delModal)

    let closing = false
    let busy = false
    const close = () => {
      if (closing) return
      closing = true
      const clean = _delChatCleanup
      _delChatCleanup = null
      if (typeof clean === 'function') clean()
      uiLeaveMask(delModal, () => { delModal.hidden = true; syncPanelBodyClasses() })
    }
    const onMask = (event) => {
      if (event.target === delModal) close()
    }
    const onEsc = (event) => {
      if (event.key !== 'Escape' || imeBusy(event)) return
      event.preventDefault()
      close()
    }
    _delChatCleanup = () => {
      document.removeEventListener('mousedown', onMask, true)
      document.removeEventListener('keydown', onEsc, true)
    }
    document.addEventListener('mousedown', onMask, true)
    document.addEventListener('keydown', onEsc, true)

    const cancelBtn = document.getElementById('btn-del-chat-cancel')
    const okBtn = document.getElementById('btn-del-chat-ok')
    if (cancelBtn) cancelBtn.onclick = () => close()
    if (okBtn) {
      okBtn.disabled = false
      okBtn.onclick = async () => {
        if (busy) return
        busy = true
        okBtn.disabled = true
        try {
          if (!target) throw new Error('没有选中会话')
          if (_streamLock && _streamLock.ownerId === target.id) throw new Error('该对话正在生成回答，请先停止或等待完成')
          let res = false
          if (api && api.chats && typeof api.chats.delete === 'function') res = await api.chats.delete({ id: target.id })
          if (res && typeof res === 'object' && res.ok === false) throw new Error(res.message || res.error || '删除失败')
          if (res !== true && !(res && res.ok === true)) throw new Error('主进程未确认删除')
          if (state.drafts instanceof Map) state.drafts.delete(target.id)
          if (state.activeId === target.id) {
            state.activeId = null
            state.messages = []
            if (api && typeof api.setActiveChat === 'function') {
              try { api.setActiveChat(null) } catch {}
            }
          }
          close()
          await refreshChats()
          if (_projState.pageId) { try { await refreshProjectsModal() } catch {} }
          renderThread()
        } catch (err) {
          busy = false
          okBtn.disabled = false
          console.error('[chat] 删除会话失败', err)
          if (api && typeof api.log === 'function') api.log('[del] 删除会话失败：' + (err && err.message ? err.message : err))
          toast('删除会话失败：' + (err && err.message ? err.message : err), { kind: 'warn' })
        }
      }
    }
  }

  function startChatRename(chat) {
    const idText = String(chat.id)
    const safe = window.CSS && typeof window.CSS.escape === 'function' ? window.CSS.escape(idText) : idText.replace(/["\\]/g, '\\$&')
    const nameEl = document.querySelector(`.chat-item[data-chat-id="${safe}"] .name`) || document.querySelector(`.side-chat-item[data-chat-id="${safe}"] .side-chat-name`)
    if (!nameEl) return
    const input = document.createElement('input')
    input.className = 'chat-rename-input'
    input.type = 'text'
    input.maxLength = 60
    input.value = chat.title || '新对话'
    nameEl.replaceWith(input)
    input.focus()
    input.select()
    input.addEventListener('click', (event) => event.stopPropagation())

    let finished = false
    const cancel = () => {
      if (finished) return
      finished = true
      refreshChats()
    }
    const commit = async () => {
      if (finished) return
      finished = true
      const next = input.value.trim()
      const prev = chat.title || ''
      if (next && next !== prev) {
        let res = null
        try {
          if (api && api.chats && typeof api.chats.rename === 'function') res = await api.chats.rename({ id: chat.id, title: next })
        } catch (err) {
          console.error('[chat] 重命名失败', err)
        }
        if (!res) {
          toast('重命名失败', { kind: 'warn' })
          await refreshChats()
          return
        }
        await refreshChats()
        if (state.activeId === chat.id) {
          updateTopTitle()
          renderThread()
        }
      } else {
        await refreshChats()
      }
    }
    input.addEventListener('keydown', async (event) => {
      if (imeBusy(event)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancel()
        return
      }
      if (event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
      await commit()
    })
    input.addEventListener('blur', () => { void commit() })
  }

  function initChatContextMenu() {
    const menu = document.getElementById('chat-ctx')
    if (!menu) return
    menu.addEventListener('click', (event) => {
      const item = event.target.closest ? event.target.closest('.chat-ctx-item') : null
      if (!item) return
      const act = item.dataset.act
      const chat = _ctxChat
      const project = _ctxProject
      hideChatContextMenu()
      if (act === 'delete-project') {
        if (project) void deleteProjectFromSidebar(project)
        return
      }
      if (!chat) return
      if (act === 'rename') startChatRename(chat)
      else if (act === 'move-project') openMoveProjectModal(chat)
      else if (act === 'remove-project') void moveChatToProject(chat, null)
      else if (act === 'delete') {
        if (_streamLock && _streamLock.ownerId === chat.id) { toast('该对话正在生成回答，请先停止或等待完成', { kind: 'warn' }); return }
        openDeleteChatModal(chat)
      }
    })
    document.addEventListener('click', (event) => {
      const menuNow = document.getElementById('chat-ctx')
      if (!menuNow || menuNow.hidden) return
      if (event.target.closest && event.target.closest('#chat-ctx')) return
      hideChatContextMenu()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || imeBusy(event)) return
      hideChatContextMenu()
    })
    window.addEventListener('resize', hideChatContextMenu)
  }

  /* ---------- 回到最新（§1.3.9） ---------- */

  let _scrollFollow = true
  let _userPaused = false
  let _programmaticScroll = false
  let _programmaticTop = -1
  let _programmaticClearTimer = 0
  let _scrollIntent = ''
  let _touchStartY = 0
  const SCROLL_FOLLOW_PX = 60
  const SCROLL_JUMP_PX = 120

  function scrollGap() {
    const scroll = $('#scroll')
    if (!scroll) return 0
    return Math.max(0, scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight)
  }

  function setProgrammaticScrollTop(top) {
    const scroll = $('#scroll')
    if (!scroll) return
    _programmaticScroll = true
    scroll.scrollTop = top
    _programmaticTop = scroll.scrollTop
    if (_programmaticClearTimer) clearTimeout(_programmaticClearTimer)
    requestAnimationFrame(() => { _programmaticScroll = false })
    _programmaticClearTimer = setTimeout(() => { _programmaticScroll = false }, 80)
  }

  function pauseFollow(reason) {
    if (!_userPaused) {
      _userPaused = true
      _scrollFollow = false
      try { if (window.__sbLogScroll) window.__sbLogScroll('pause:' + (reason || '')) } catch {}
    }
    updateJumpLatest()
  }

  function resumeFollow() {
    _userPaused = false
    _scrollFollow = true
    _scrollIntent = ''
  }

  // 只写一次 scrollTop；force 也只在调用当下滚一次，不再保留延迟强制续滚
  function scrollToBottom(force) {
    const scroll = $('#scroll')
    if (!scroll) return
    if (force) resumeFollow()
    if (_userPaused || (!force && !_scrollFollow)) {
      updateJumpLatest()
      return
    }
    setProgrammaticScrollTop(scroll.scrollHeight)
    updateJumpLatest()
    requestAnimationFrame(updateJumpLatest)
  }

  function updateJumpLatest() {
    const scroll = $('#scroll')
    const jump = $('#jump-latest')
    const main = $('.main')
    if (!scroll || !jump || !main) return
    const gap = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight
    if (gap >= SCROLL_JUMP_PX && (_userPaused || !_scrollFollow)) {
      jump.hidden = false
      jump.style.opacity = '1'
      jump.style.filter = ''
      const mainRect = main.getBoundingClientRect()
      const scrollRect = scroll.getBoundingClientRect()
      const bottom = Math.max(12, mainRect.bottom - scrollRect.bottom + 16)
      jump.style.bottom = `${Math.round(bottom)}px`
    } else {
      jump.hidden = true
    }
  }

  function initJumpLatest() {
    const scroll = $('#scroll')
    const jump = $('#jump-latest')
    if (!scroll || !jump) return

    // 任何滚轮都先视为用户意图：向上立即暂停；向下仅当确实回到底部才恢复
    scroll.addEventListener('wheel', (event) => {
      if (event.deltaY < 0) {
        pauseFollow('wheel-up')
      } else if (event.deltaY > 0) {
        _scrollIntent = 'down'
      }
      updateJumpLatest()
    }, { passive: true })

    scroll.addEventListener('auxclick', () => { pauseFollow('auxclick') })
    scroll.addEventListener('mousedown', (event) => {
      if (event.button === 1) {
        event.preventDefault()
        pauseFollow('middle')
        return
      }
      if (event.button === 0 && event.target === scroll) {
        _scrollIntent = 'drag'
        pauseFollow('scrollbar-drag')
      }
    })
    scroll.addEventListener('pointerdown', (event) => {
      if (event.button === 0 && event.target === scroll) {
        _scrollIntent = 'drag'
        pauseFollow('scrollbar-drag')
      }
    })
    const onPointerUp = () => {
      if (_scrollIntent === 'drag') {
        if (scrollGap() <= 2) resumeFollow()
        else _scrollIntent = ''
        updateJumpLatest()
      }
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('mouseup', onPointerUp)
    scroll.addEventListener('touchstart', (event) => {
      const t = event.touches && event.touches[0]
      if (t) _touchStartY = t.clientY
    }, { passive: true })
    scroll.addEventListener('touchmove', (event) => {
      const t = event.touches && event.touches[0]
      if (!t) return
      const dy = t.clientY - _touchStartY
      if (dy > 0) pauseFollow('touch-up')
      else if (dy < 0) _scrollIntent = 'down'
    }, { passive: true })
    scroll.addEventListener('touchend', () => {
      if (_scrollIntent === 'down' && scrollGap() <= 2) resumeFollow()
      updateJumpLatest()
    }, { passive: true })
    document.addEventListener('keydown', (event) => {
      if (imeBusy(event)) return
      const active = document.activeElement
      if (!active || active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable) return
      const k = event.key
      if (k === 'PageUp' || k === 'ArrowUp' || k === 'Home') {
        pauseFollow('key-' + k)
      } else if (k === 'PageDown' || k === 'ArrowDown' || k === 'End') {
        _scrollIntent = 'down'
      }
    })

    scroll.addEventListener('scroll', () => {
      const gap = scrollGap()
      if (_programmaticScroll || (gap <= 1 && Math.abs(scroll.scrollTop - _programmaticTop) <= 1)) {
        updateJumpLatest()
        return
      }
      // 仅当用户明确向下滚/拖回到底部时恢复跟随；绝不因 gap<=60 自动恢复
      if (_scrollIntent === 'down' && gap <= 2) {
        resumeFollow()
      } else if (gap >= SCROLL_JUMP_PX && !_userPaused) {
        // 用户通过未捕获的滚动方式（如滚动条按钮）拉远：同样暂停，防止被流式帧拉回
        pauseFollow('scroll-away')
      }
      updateJumpLatest()
    }, { passive: true })

    const thread = $('#thread')
    const composerWrap = $('.composer-wrap')
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        updateJumpLatest()
      })
      if (thread) ro.observe(thread)
      if (composerWrap) ro.observe(composerWrap)
    }

    window.addEventListener('resize', updateJumpLatest)

    setInterval(() => {
      const gap = scrollGap()
      if ((gap < SCROLL_JUMP_PX || !_userPaused) && !jump.hidden) jump.hidden = true
    }, 1200)

    jump.addEventListener('click', () => {
      resumeFollow()
      scrollToBottom(true)
      setTimeout(() => { jump.hidden = true }, 320)
      updateJumpLatest()
    })

    updateJumpLatest()
  }

  /* ============================================================
     009 B01 第 4/7 片：专家抽屉 / 课程复盘 / 录音 / 转码 / 安装 /
     性能测试 / 运行时浮层 / 加载视觉（外壳层，不触碰 B02 会话渲染）
     ============================================================ */

  /* ---------- §1.8 学习工具抽屉 ---------- */

  const REVIEW_TABS = [
    { view: 'map', name: '知识导图', title: '按主题重组，要点带时间戳可跳转' },
    { view: 'summary', name: '课程总结', title: '知识框架 / 核心概念 / 强调 / 易错点' },
    { view: 'advice', name: '学习建议', title: '难度诊断 / 易错点 / 复习路线 / 自测题' },
  ]

  const EXPERT_DEFS = [
    {
      id: 'courseware',
      name: '教学课件',
      tagline: '把一节课或一个主题，做成零依赖的单文件 HTML 课件',
      kind: 'html',
      formats: ['html', 'docx'],
      defaultFormat: 'html',
      fields: [
        { key: 'topic', label: '内容主题', required: true, placeholder: '如：机器学习入门' },
        { key: 'audience', label: '受众群体', placeholder: '如：本科生 / 高中生 / 零基础转行者' },
        { key: 'pages', label: '分页数', placeholder: '如：5', type: 'number' },
        { key: 'source', label: '素材来源（课程日志 / 本地转写）', type: 'log' },
        { key: 'style', label: '配色风格', placeholder: '如：深色 / 浅色 / 米色纸张' },
        { key: 'outline', label: '生成要点(可选)', placeholder: '一行一条', type: 'points' },
        {
          key: 'format', label: '文件类型', type: 'select', value: '',
          title: '教学课件支持 HTML / Word；要做 PPTX 演示文稿请用「演示文稿」页签',
          options: [['', '自动（默认 HTML 网页）'], ['html', 'HTML 网页'], ['docx', 'Word 文档（.docx）']],
        },
      ],
    },
    {
      id: 'slides',
      name: '演示文稿',
      tagline: '产出真正的 .pptx 演示文稿：16:9 版式由本应用渲染，可直接用 PowerPoint / WPS 打开编辑',
      kind: 'pptx',
      formats: ['pptx', 'html', 'docx'],
      defaultFormat: 'pptx',
      fields: [
        { key: 'topic', label: '演示主题', required: true, placeholder: '如：毕业设计答辩' },
        { key: 'audience', label: '场合 / 听众', placeholder: '如：答辩现场 / 课堂展示' },
        { key: 'pages', label: '幻灯片页数', placeholder: '如：8', type: 'number' },
        { key: 'source', label: '素材来源（课程日志 / 本地转写）', type: 'log' },
        { key: 'style', label: '视觉风格', placeholder: '如：深色专业 / 明亮简约' },
        { key: 'outline', label: '生成要点(可选)', placeholder: '一行一条', type: 'points' },
        {
          key: 'format', label: '文件类型', type: 'select', value: '',
          options: [['', '自动（默认 PPTX 演示文稿）'], ['pptx', 'PPTX 演示文稿'], ['html', 'HTML 网页'], ['docx', 'Word 文档（.docx）']],
        },
      ],
    },
    {
      id: 'research',
      name: '学术研究',
      tagline: '就一个研究问题产出结构化调研报告（背景/现状/分歧/结论）',
      kind: 'html',
      formats: ['html', 'docx'],
      defaultFormat: 'html',
      fields: [
        { key: 'topic', label: '研究问题', required: true, placeholder: '如：大模型在 K12 教育中的应用边界' },
        { key: 'scope', label: '范围 / 限定', placeholder: '如：只看近三年公开研究' },
        { key: 'pages', label: '章节数', placeholder: '如：4', type: 'number' },
        { key: 'source', label: '素材来源（课程日志 / 本地转写）', type: 'log' },
        { key: 'style', label: '配色风格', placeholder: '如：浅色 / 深色' },
        { key: 'outline', label: '生成要点(可选)', placeholder: '一行一条', type: 'points' },
        {
          key: 'format', label: '文件类型', type: 'select', value: '',
          title: '学术研究支持 HTML / Word；要做 PPTX 演示文稿请用「演示文稿」页签',
          options: [['', '自动（默认 HTML 网页）'], ['html', 'HTML 网页'], ['docx', 'Word 文档（.docx）']],
        },
      ],
    },
    {
      id: 'paper',
      name: '论文写作',
      tagline: '支持教练/反馈模式与初稿模式：给结构、论证地图与证据栏；初稿模式须确认并显著标注 AI 生成',
      kind: 'html',
      formats: ['html', 'docx'],
      defaultFormat: 'html',
      fields: [
        { key: 'topic', label: '论文题目 / 方向', required: true, placeholder: '如：面向本科生的在线学习行为分析' },
        { key: 'scope', label: '学科与层次', placeholder: '如：教育学 / 本科毕业论文' },
        { key: 'pages', label: '章节数', placeholder: '如：5', type: 'number' },
        { key: 'source', label: '素材来源（课程日志 / 本地转写）', type: 'log' },
        { key: 'style', label: '配色风格', placeholder: '如：浅色学术' },
        { key: 'outline', label: '生成要点(可选)', placeholder: '一行一条', type: 'points' },
        {
          key: 'format', label: '文件类型', type: 'select', value: '',
          title: '论文写作支持 HTML / Word；要做 PPTX 演示文稿请用「演示文稿」页签',
          options: [['', '自动（默认 HTML 网页）'], ['html', 'HTML 网页'], ['docx', 'Word 文档（.docx）']],
        },
      ],
    },
  ]

  const OFFICE_KINDS = { pptx: 'monitor', docx: 'file', xlsx: 'file' }
  const RICH_KINDS = { pptx: 'PPTX 演示文稿', docx: 'Word 文档', xlsx: 'Excel 表格' }
  const EXPERT_PALETTES = [
    { key: 'dark', label: '深色专业' },
    { key: 'light', label: '明亮简约' },
    { key: 'academic', label: '学术米色' },
    { key: 'vivid', label: '高对比撞色' },
  ]
  const MAX_ARCHIVE = 10

  const expertState = {
    experts: EXPERT_DEFS.slice(),
    current: null,
    runId: null,
    busy: false,
    busyName: '',
    busyExpertName: '',
    topicRetry: false,
    resultFor: null,
    archive: [],
    archiveSelected: new Set(),
    archiveBusy: false,
    archiveToken: 0,
    activeSection: '',
    _loadedFromApi: false,
  }
  let _expertShellReady = false
  let _expertChipsReady = false
  const EXPERT_RUN_IDLE_TIMEOUT_MS = 180000
  const expertActiveRun = {
    runId: '', token: 0, taskId: '', owner: '', expertId: '', startedAt: 0, lastEventAt: 0,
    timer: 0, done: false, result: null, eventResult: null, lastStage: '',
    elapsedTimer: 0, stageBase: '',
  }

  // 第112轮：阶段文案与「已等待 N 秒」统一渲染（前端 1s 定时刷新，后续 streaming 阶段事件只改基础文案，不再把计时器冲掉）
  function renderExpertStageText(baseText, waitedMs) {
    const stageEl = document.getElementById('expert-stage')
    if (!stageEl) return
    const base = String(baseText === undefined || baseText === null ? '' : baseText)
    if (!base) return
    const waited = Number.isFinite(Number(waitedMs))
      ? Math.max(0, Number(waitedMs))
      : (expertActiveRun.startedAt ? Math.max(0, Date.now() - expertActiveRun.startedAt) : 0)
    stageEl.textContent = base + (waited >= 5000 ? `（已等待 ${Math.round(waited / 1000)} 秒）` : '')
  }

  function stopExpertElapsedTimer() {
    if (expertActiveRun.elapsedTimer) {
      try { clearInterval(expertActiveRun.elapsedTimer) } catch {}
      expertActiveRun.elapsedTimer = 0
    }
  }

  function startExpertElapsedTimer() {
    stopExpertElapsedTimer()
    expertActiveRun.elapsedTimer = setInterval(() => {
      if (!expertActiveRun.runId || expertActiveRun.done) return
      renderExpertStageText(expertActiveRun.stageBase || '正在处理…')
    }, 1000)
  }

  function expertDiag(text) {
    try {
      if (api && typeof api.log === 'function') api.log('[expert-ui] ' + String(text || ''))
    } catch {}
  }

  function resetExpertRunUi() {
    expertState.runId = null
    stopExpertElapsedTimer()
    expertActiveRun.stageBase = ''
    setExpertGlobalBusy(false)
    const stopBtn = document.getElementById('btn-expert-stop')
    if (stopBtn) { stopBtn.hidden = true; stopBtn.disabled = false }
    const stage = document.getElementById('expert-stage')
    if (stage) stage.textContent = ''
    finishExpertProgress(false)
  }

  function clearExpertWatchdog() {
    if (expertActiveRun.timer) {
      clearTimeout(expertActiveRun.timer)
      expertActiveRun.timer = 0
    }
  }

  function scheduleExpertWatchdog(runId) {
    clearExpertWatchdog()
    const tick = () => {
      if (expertActiveRun.runId !== runId || expertActiveRun.done) return
      const idle = Date.now() - (expertActiveRun.lastEventAt || expertActiveRun.startedAt || Date.now())
      if (idle >= EXPERT_RUN_IDLE_TIMEOUT_MS) {
        expertDiag(`timeout runId=${runId} idle=${idle}ms -> force finalize`)
        finalizeExpertRun(runId, {
          ok: false, error: 'timeout', expertId: expertActiveRun.expertId, expertName: expertActiveRun.owner,
        }, 'watchdog')
        return
      }
      expertActiveRun.timer = setTimeout(tick, 5000)
    }
    expertActiveRun.timer = setTimeout(tick, 5000)
  }

  // 幂等收尾：事件终态 / invoke resolve / invoke reject / watchdog / 取消 都走同一入口
  function finalizeExpertRun(runId, result, source) {
    const run = expertActiveRun
    if (!runId || run.runId !== runId) return false
    const data = result && typeof result === 'object' ? result : { ok: false, error: 'no-response' }
    if (run.done) {
      // 允许 invoke 的完整结果覆盖事件简版结果，但不重复释放锁/重复收尾
      const richerFail = !data.ok && data.message && (!run.result || !run.result.message)
      if ((data.ok && (!run.result || !run.result.ok || (Array.isArray(data.checks) && !Array.isArray(run.result.checks)))) || richerFail) {
        run.result = data
        try { renderExpertResult(data) } catch (e) { expertDiag('render-update-failed ' + (e && e.message ? e.message : e)) }
      }
      return false
    }
    run.done = true
    run.result = data
    clearExpertWatchdog()
    expertDiag(`finalize runId=${runId} source=${source || ''} ok=${data.ok ? 1 : 0} err=${String(data.error || '').slice(0, 120)}`)
    resetExpertRunUi()
    try {
      renderExpertResult(data)
      if (data.ok) refreshExpertArchive()
      else {
        expertState.topicRetry = false
        // 第103轮（§9）：开工前拒绝等硬失败给出持久可见提示（结果区完整说明 + toast 摘要）
        if (data.message) {
          try { toast(String(data.message).slice(0, 160), { kind: 'warn' }) } catch {}
        }
      }
    } catch (e) {
      expertDiag('render-result-failed ' + (e && e.message ? e.message : e))
      finishExpertProgress(false)
    }
    if (run.token) releaseGenLock(run.token)
    if (run.taskId) endTask(run.taskId)
    run.token = 0
    run.taskId = ''
    return true
  }

  function forceResetExpertState(reason) {
    const runId = expertActiveRun.runId
    const token = expertActiveRun.token
    expertDiag(`force-reset reason=${reason || ''} runId=${runId || '-'}`)
    clearExpertWatchdog()
    if (runId && api && api.expert && typeof api.expert.abort === 'function') {
      try { Promise.resolve(api.expert.abort({ runId })).catch(() => {}) } catch {}
    }
    if (expertActiveRun.taskId) endTask(expertActiveRun.taskId)
    expertActiveRun.runId = ''
    expertActiveRun.done = false
    expertActiveRun.token = 0
    expertActiveRun.taskId = ''
    expertActiveRun.result = null
    expertActiveRun.eventResult = null
    resetExpertRunUi()
    if (token && genLock.busy && genLock.token === token) releaseGenLock(token)
    else if (genLock.busy && genLock.kind === 'expert') releaseGenLock(genLock.token)
  }
  window.__sbResetExpertState = forceResetExpertState

  function expertErrText(code) {
    const c = String(code === undefined || code === null ? '' : code)
    if (!c) return '未知错误'
    if (c === 'ai-not-configured') return '还没配置 AI 模型：请到设置里填接口地址与 Key'
    if (/免费额度|Free quota|FreeTierOnly|AllocationQuota/i.test(c)) return '这个模型的免费额度用完了：到服务商控制台充值，或关闭「仅使用免费额度」后重试；也可以换一个模型'
    if (/^接口返回 401|Unauthorized|invalid.*api.*key/i.test(c)) return 'API Key 无效或已过期：请到设置里重新填写'
    if (/^接口返回 429|rate.?limit/i.test(c)) return '请求太频繁，被服务商限流了：等一会儿再点生成'
    if (/^接口返回 5\d\d/.test(c)) return '模型服务端暂时出错：稍后重试，或换一个模型'
    if (/^接口返回 4\d\d/.test(c)) return '模型接口拒绝了这次请求：请检查设置里的模型名与额度'
    const exact = {
      'no-topic': '请先填主题',
      'no-source-log': '未选择日志：请先在上方「素材来源」选择一篇课程日志后再生成',
      'no-html': '模型这次没有产出完整的正文内容（交付物未生成），可以再点一次生成',
      'no-deck': '模型这次没吐出合法的分页稿（JSON），可以再点一次生成',
      'empty-deck': '分页稿里一页都没有，请把主题写具体一点再试',
      'pptx-engine-missing': 'PPT 渲染引擎缺失（安装包不完整），请重新安装后再试',
      'bad-palette': '这个配色不在可选范围里',
      'not-openable': '这类文件不能在应用内打开',
      'too-large': '产物超过 2MB，已拒绝写入',
      'unknown-expert': '未知的专家',
      'offline-mode': '当前是「离线模式」，不会调用模型。到设置里换成标准或创造模式再试',
      'outside-exports': '只能预览本应用生成的产物',
      'no-runid': '取消失败：缺少任务标识',
      'write-failed': '产物没能写入磁盘：可能是目录权限或磁盘已满',
      'list-failed': '产物目录读取失败：可能是权限问题',
      'material-unreadable': '所选素材读取失败或内容为空；本次未调用 AI，也未生成文档',
      'material-required': '需要具体的视频/作品素材，但未选择课程日志；本次未调用 AI，也未生成文档',
      'material-mismatch': '题目与所选素材明显无关；本次未调用 AI，也未生成文档',
      'not-found': '产物文件不存在，可能已被移动或删除',
      'not-html': '只能打开 HTML 产物',
      'preview-closed': '预览窗口已关闭，请再点一次',
    }
    if (exact[c]) return exact[c]
    if (/^open-failed/.test(c)) return '系统没能打开这个文件：可能没装 PowerPoint / WPS'
    if (/^render-failed/.test(c)) return 'PPT 渲染失败：' + c.replace(/^render-failed:\s*/, '')
    if (/^verify-failed/.test(c)) return 'PPT 生成后校验失败：' + c.replace(/^verify-failed:\s*/, '')
    if (/^write-failed/.test(c)) return '产物没能写入磁盘：可能是目录权限或磁盘已满'
    if (/^list-failed/.test(c)) return '产物目录读取失败：可能是权限问题'
    if (/^ai-failed:\s*/.test(c)) return c.replace(/^ai-failed:\s*/, '')
    if (/abort/i.test(c)) return '已取消'
    return c
  }

  function expertStageText(stage) {
    const map = {
      thinking: '模型正在构思…',
      streaming: '正在生成正文…',
      checking: '正在跑交付前自检…',
      measuring: '正在逐页量取版式，检查内容是否超出一屏、字号是否达标…',
      rendering: '正在把分页稿排成 .pptx，并解包回读校验几何与字号…',
    }
    return map[stage] || ''
  }

  function expertStageProgress(stage, extra) {
    if (stage === 'heartbeat') {
      // 等待模型期间按已等待秒数缓慢推进（最多到 40%），不抢后续自检/渲染阶段进度
      const waited = Math.max(0, Number(extra && extra.waitedMs) || 0)
      return Math.round(12 + Math.min(28, (waited / 1000) * 0.35))
    }
    if (stage === 'thinking') return 10
    if (stage === 'streaming') {
      const chars = Math.min(Math.max(Number(extra && extra.chars) || 0, 0), 11000)
      return Math.round(10 + 40 * Math.min(chars / 11000, 0.9))
    }
    if (stage === 'checking') return 78
    if (stage === 'measuring') return 84
    if (stage === 'rendering') return 96
    return null
  }

  function setExpertProgress(pct) {
    const wrap = document.getElementById('expert-progress')
    const fill = document.getElementById('expert-progress-fill')
    const pctEl = document.getElementById('expert-progress-pct')
    if (!wrap || !fill || !pctEl) return
    const n = Math.max(0, Math.min(99, Math.round(Number(pct) || 0)))
    const prev = Number(wrap.dataset.pct || 0)
    const shown = Math.max(prev, n)
    wrap.dataset.pct = String(shown)
    wrap.hidden = false
    fill.style.width = shown + '%'
    pctEl.textContent = shown + '%'
  }

  function finishExpertProgress(ok) {
    const wrap = document.getElementById('expert-progress')
    const fill = document.getElementById('expert-progress-fill')
    const pctEl = document.getElementById('expert-progress-pct')
    if (!wrap || !fill || !pctEl) return
    const reset = () => {
      wrap.hidden = true
      fill.style.width = '0%'
      pctEl.textContent = '0%'
      wrap.dataset.pct = '0'
    }
    if (!ok) { reset(); return }
    wrap.hidden = false
    fill.style.width = '100%'
    pctEl.textContent = '100%'
    wrap.dataset.pct = '100'
    setTimeout(reset, 700)
  }

  /* ---------- 附录D：书籍检索（第 8 页签） ---------- */

  const BOOK_SOURCE_LABEL = {
    gutendex: 'Project Gutenberg',
    openlibrary: 'Open Library',
    'internet-archive': 'Internet Archive',
    google: 'Google Books',
    standardebooks: 'Standard Ebooks',
    doab: 'DOAB',
    oapen: 'OAPEN',
    openalex: 'OpenAlex',
    openstax: 'OpenStax',
    libretexts: 'LibreTexts',
    'open-textbooks': 'Open Textbook Library',
    hathitrust: 'HathiTrust 公版',
    shuge: '书格',
    ctext: 'Ctext',
    'chinese-external': '中文外链',
    'user-import': '本地导入',
    calibre: 'Calibre 导入',
  }
  const BOOK_EXTERNAL_FALLBACK = [
    { id: 'ncpssd', label: '国家哲学社会科学文献中心（NCPSSD）', url: 'https://www.ncpssd.cn/', desc: '社科期刊/文献检索与在线阅读（部分需注册）', group: 'search' },
    { id: 'shidianguji', label: '识典古籍', url: 'https://www.shidianguji.com/', desc: '古籍影像与整理本在线阅读', group: 'search' },
    { id: 'gjzyk', label: '中华古籍资源库（国家图书馆）', url: 'http://read.nlc.cn/', desc: '国图古籍影像资源库（国图 OPAC/文津搜索当前网络不可达，已改用此入口）', group: 'search' },
    { id: 'smartedu', label: '国家中小学智慧教育平台', url: 'https://basic.smartedu.cn/', desc: '中小学电子教材与课程资源', group: 'search' },
    { id: 'douban', label: '豆瓣读书', url: 'https://book.douban.com/', desc: '书目信息与读者评价', group: 'bookstore' },
    { id: 'kongfz', label: '孔夫子旧书网', url: 'https://www.kongfz.com/', desc: '旧书/古籍购买', group: 'bookstore' },
    { id: 'dangdang', label: '当当', url: 'https://www.dangdang.com/', desc: '纸质书/电子书购买', group: 'bookstore' },
    { id: 'jd', label: '京东图书', url: 'https://book.jd.com/', desc: '纸质书/电子书购买', group: 'bookstore' },
  ]
  const BOOK_MODE_PLACEHOLDER = {
    name: '输入书名、作者或 ISBN（书名模式不限字符）',
    id: '输入 10/13 位数字 ISBN 或 Gutenberg 数字 ID（仅阿拉伯数字）',
  }
  const bookState = {
    mode: 'name',
    query: '',
    hits: [],
    selected: new Set(),
    seq: 0,
    loading: false,
    loaded: false,
    downloading: false,
    taskId: '',
    keys: [],
    progress: new Map(),
    summary: null,
    coverCache: new Map(),
    coverFailed: new Set(),
    debounceTimer: 0,
    bound: false,
    subscribed: false,
    cancelFallbackTimer: 0,
    page: 1,
    pageSize: 12,
    total: 0,
    hasMore: false,
    history: [],
    hot: [],
    tab: 'search',
    shelfItems: [],
    shelfCounts: null,
    fulltextResults: [],
    access: '',
    summary: null,
    academic: [],
    externalLinks: [],
    sourceIssues: [],
  }

  function bookSetStatus(text, kind) {
    const node = document.getElementById('book-status')
    if (!node) return
    node.textContent = ''
    const t = String(text === undefined || text === null ? '' : text)
    if (!t) {
      node.hidden = true
      node.className = 'book-status'
      return
    }
    node.hidden = false
    node.className = 'book-status' + (kind ? ' ' + kind : '')
    node.textContent = t
  }

  function bookShowError(text, retryFn) {
    const node = document.getElementById('book-status')
    if (!node) return
    node.textContent = ''
    node.hidden = false
    node.className = 'book-status bad'
    node.appendChild(el('span', 'book-status-text', String(text || '搜索失败')))
    if (typeof retryFn === 'function') {
      const btn = iconBtn('rotate-ccw', '重试', { cls: 'icon-btn sm', onClick: () => { try { retryFn() } catch {} } })
      node.appendChild(btn)
    }
  }

  function bookSetHint(text) {
    const node = document.getElementById('book-hint')
    if (node) node.textContent = String(text || '')
  }

  function bookFillPlaceholder(box) {
    if (!box) return
    try {
      box.classList.add('book-cover-empty')
      box.replaceChildren(iconSpan('book', 20))
    } catch {}
  }

  function bookSetCoverImage(box, url, dataUrl) {
    if (!box || !box.isConnected) return
    const img = document.createElement('img')
    img.alt = ''
    img.src = dataUrl
    img.addEventListener('error', () => {
      bookState.coverFailed.add(url)
      bookFillPlaceholder(box)
    })
    box.classList.remove('book-cover-empty')
    try { box.replaceChildren(img) } catch {}
  }

  async function bookLoadCover(url, box) {
    if (!url || !box) return
    if (bookState.coverCache.has(url)) {
      bookSetCoverImage(box, url, bookState.coverCache.get(url))
      return
    }
    if (bookState.coverFailed.has(url)) return
    try {
      if (!api || !api.books || typeof api.books.cover !== 'function') throw new Error('no-api')
      const r = await api.books.cover({ url })
      if (!box.isConnected) return
      if (r && r.ok && r.dataUrl) {
        bookState.coverCache.set(url, r.dataUrl)
        bookSetCoverImage(box, url, r.dataUrl)
        return
      }
      bookState.coverFailed.add(url)
    } catch {
      bookState.coverFailed.add(url)
    }
  }

  function bookUpdateModeUi() {
    const isId = bookState.mode === 'id'
    const nameBtn = document.getElementById('book-mode-name')
    const idBtn = document.getElementById('book-mode-id')
    if (nameBtn) nameBtn.classList.toggle('active', !isId)
    if (idBtn) idBtn.classList.toggle('active', isId)
    const input = document.getElementById('book-query')
    if (input) {
      input.placeholder = BOOK_MODE_PLACEHOLDER[isId ? 'id' : 'name']
      input.maxLength = isId ? 20 : 120
      if (isId) {
        input.setAttribute('inputmode', 'numeric')
        input.setAttribute('pattern', '[0-9]*')
        const cleaned = String(input.value || '').replace(/[^0-9]/g, '').slice(0, 20)
        if (cleaned !== input.value) {
          input.value = cleaned
          bookSetHint('按编号检索时请输入纯数字图书编号')
        } else {
          bookSetHint('')
        }
      } else {
        input.removeAttribute('inputmode')
        input.removeAttribute('pattern')
        bookSetHint('')
      }
    }
    bookSyncSearchButton()
  }

  function bookSyncSearchButton() {
    const input = document.getElementById('book-query')
    const btn = document.getElementById('btn-book-search')
    const cancelBtn = document.getElementById('btn-book-cancel-search')
    const q = String((input && input.value) || '').trim()
    if (btn) {
      btn.disabled = bookState.loading || !q
      setBtnBusyIcon(btn, Boolean(bookState.loading), '搜索中…')
    }
    if (cancelBtn) cancelBtn.hidden = !bookState.loading
  }

  function bookOpenExternal(url) {
    const u = String(url || '').trim()
    if (!/^https?:\/\//i.test(u)) {
      toast('来源链接无效', { kind: 'warn' })
      return false
    }
    try {
      window.open(u, '_blank', 'noopener,noreferrer')
      return true
    } catch {
      toast('无法打开来源链接', { kind: 'warn' })
      return false
    }
  }

  function bookEmptyBox(title, sub, actions) {
    const box = el('div', 'book-empty')
    box.appendChild(el('div', 'book-empty-title', title))
    box.appendChild(el('div', 'book-empty-sub', sub))
    if (Array.isArray(actions) && actions.length) {
      const row = el('div', 'book-empty-actions')
      for (const a of actions) {
        const btn = a.icon
          ? iconBtn(a.icon, a.label, { cls: 'icon-btn sm', onClick: () => { try { a.onClick() } catch {} } })
          : (() => { const b = el('button', 'btn', a.label); b.type = 'button'; b.addEventListener('click', () => { try { a.onClick() } catch {} }); return b })()
        row.appendChild(btn)
      }
      box.appendChild(row)
    }
    return box
  }

  function bookEmptySuggestions(title, sub) {
    // Bug33：空态只保留简短文案，不渲染任何按钮或上传图标
    return bookEmptyBox(title, sub, [])
  }

  const BOOK_NO_DOWNLOAD_TIP = '本应用不提供下载，仅提供来源网址与在线阅读入口'

  function bookHitUrl(hit) {
    const u = String((hit && (hit.actionUrl || hit.sourceUrl)) || '').trim()
    return /^https?:\/\//i.test(u) ? u : ''
  }

  function bookRenderInitial() {
    const list = document.getElementById('book-list')
    if (!list) return
    list.textContent = ''
    list.appendChild(bookEmptySuggestions('输入书名、作者或 ISBN 开始查找', '本应用不提供下载，仅提供来源网址与在线阅读入口。'))
    if (!bookState.externalLinks.length) bookRenderExternal(BOOK_EXTERNAL_FALLBACK)
  }

  function bookCardMetaLine(hit) {
    const parts = []
    parts.push('作者：' + ((Array.isArray(hit.authors) && hit.authors.length) ? hit.authors.join('、') : '作者未知'))
    parts.push('出版社：' + (String(hit.publisher || '').trim() || '出版社未知'))
    if (hit.publishDate) parts.push(String(hit.publishDate).slice(0, 10))
    if (hit.language) parts.push(String(hit.language))
    return parts.join(' · ')
  }

  function bookBuildCard(hit, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const online = Boolean(hit.readOnline || hit.onlineReadable || hit.downloadable)
    const academic = Boolean(o.academic)
    const url = bookHitUrl(hit)
    const card = el('div', 'book-card unavailable' + (academic ? ' book-card-academic' : ''))
    card.dataset.bookKey = String(hit.key || '')
    card.tabIndex = 0

    const coverBox = el('div', 'book-cover book-cover-empty')
    bookFillPlaceholder(coverBox)
    card.appendChild(coverBox)
    if (hit.coverUrl) void bookLoadCover(String(hit.coverUrl), coverBox)

    const info = el('div', 'book-info')
    const titleText = String(hit.fullTitle || hit.title || '未命名')
    const title = el('div', 'book-title text-wrap-pretty', titleText)
    title.title = titleText
    info.appendChild(title)
    info.appendChild(el('div', 'book-authors', bookCardMetaLine(hit)))
    const badges = el('div', 'book-badges')
    if (online) {
      const onlineLabel = hit.source === 'ctext' ? '可在线阅读（Ctext）' : '可在线阅读'
      const ob = el('span', 'book-badge info', onlineLabel)
      ob.title = BOOK_NO_DOWNLOAD_TIP
      badges.appendChild(ob)
    } else {
      const b = el('span', 'book-badge muted', '仅来源网址/书目信息')
      b.title = BOOK_NO_DOWNLOAD_TIP
      badges.appendChild(b)
    }
    const isbn = hit.isbn13 || hit.isbn10 || ''
    if (isbn) badges.appendChild(el('span', 'book-badge plain', 'ISBN ' + isbn))
    const srcLabel = BOOK_SOURCE_LABEL[hit.source] || hit.source || ''
    if (srcLabel) badges.appendChild(el('span', 'book-badge plain', srcLabel))
    if (hit.rightsTier) {
      if (!online && hit.rightsTier === 'open') {
        const rb = el('span', 'book-badge muted', (hit.rightsLabel || hit.rightsTier) + '（仅目录）')
        rb.title = hit.rightsDesc || ''
        badges.appendChild(rb)
      } else {
        const rb = el('span', 'book-badge rights rights-' + String(hit.rightsTier).replace(/[^a-z-]/g, ''), hit.rightsLabel || hit.rightsTier)
        rb.title = hit.rightsDesc || ''
        badges.appendChild(rb)
      }
    }
    if (hit.rating) badges.appendChild(el('span', 'book-badge plain', '评分 ' + Number(hit.rating).toFixed(1)))
    if (hit.popularity > 0) badges.appendChild(el('span', 'book-badge plain', '热度 ' + hit.popularity))
    if (hit.externalOnly && !online) badges.appendChild(el('span', 'book-badge muted', '外部链接'))
    info.appendChild(badges)
    if (hit.description) {
      const desc = el('div', 'book-desc text-wrap-pretty', String(hit.description).slice(0, 180))
      desc.title = String(hit.description)
      info.appendChild(desc)
    }
    if (Array.isArray(hit.subjects) && hit.subjects.length) {
      const sub = el('div', 'book-desc text-wrap-pretty', '主题：' + hit.subjects.slice(0, 5).join('、') + (hit.series ? ' · 系列：' + hit.series : ''))
      info.appendChild(sub)
    }
    const actions = el('div', 'book-actions')
    const btn = el('button', 'btn book-cta', online ? '在线阅读（来源站）' : '打开来源网址')
    btn.type = 'button'
    btn.title = BOOK_NO_DOWNLOAD_TIP
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      if (!bookOpenExternal(url)) toast(BOOK_NO_DOWNLOAD_TIP, { kind: 'warn' })
    })
    actions.appendChild(btn)
    info.appendChild(actions)
    card.appendChild(info)
    const openCard = () => {
      if (!bookOpenExternal(url)) toast(BOOK_NO_DOWNLOAD_TIP, { kind: 'warn' })
    }
    card.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('button')) return
      openCard()
    })
    card.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      openCard()
    })
    return card
  }

  function bookRenderList() {
    const list = document.getElementById('book-list')
    if (!list) return
    list.textContent = ''
    if (!bookState.hits.length) {
      list.appendChild(bookEmptySuggestions('未找到匹配的图书', '请尝试完整书名、作者或 ISBN，或更换关键词。'))
      return
    }
    for (const hit of bookState.hits) list.appendChild(bookBuildCard(hit, {}))
  }

  function bookRenderSummary(r) {
    const box = document.getElementById('book-summary')
    if (!box) return
    box.textContent = ''
    const sum = r && r.summary
    if (!sum) {
      box.hidden = true
      return
    }
    box.hidden = false
    const mainTotal = Number(sum.mainTotal) || 0
    const head = el('div', 'book-summary-head')
    const onlineN = Number(sum.onlineCount) || 0
    const catalogN = Math.max(0, mainTotal - onlineN)
    const headText = el('span', 'book-summary-text', `找到 ${mainTotal} 条图书信息：可在线阅读 ${onlineN} 本 · 仅来源网址/书目信息 ${catalogN} 条（本应用不提供下载）`)
    head.appendChild(headText)
    const retry = iconBtn('rotate-ccw', '重新搜索', {
      cls: 'book-summary-retry icon-btn sm',
      tip: '重新搜索',
      onClick: () => { void bookDoSearch({ page: 1, force: true }) },
    })
    head.appendChild(retry)
    box.appendChild(head)
    box.appendChild(el('div', 'book-summary-sub', `其他：学术文献 ${Number(sum.academicCount) || 0} 条 · 外部平台入口 ${Number(sum.externalLinksCount) || 0} 个`))
    const issues = Array.isArray(r.sourceIssues) ? r.sourceIssues : []
    if (issues.length) {
      const det = document.createElement('details')
      det.className = 'book-issues-details'
      const sm = document.createElement('summary')
      sm.textContent = '部分书源暂时不可用，已显示可用来源（查看详情）'
      det.appendChild(sm)
      const list = el('div', 'book-issues-list')
      for (const it of issues) {
        const row = el('div', 'book-issue-row')
        row.appendChild(el('span', 'book-issue-label', String(it.label || it.source || '来源')))
        row.appendChild(el('span', 'book-issue-reason', String(it.human || '暂时不可用')))
        list.appendChild(row)
      }
      det.appendChild(list)
      box.appendChild(det)
    }
  }

  function bookRenderAcademic() {
    const box = document.getElementById('book-academic')
    if (!box) return
    box.textContent = ''
    const items = Array.isArray(bookState.academic) ? bookState.academic : []
    if (!items.length) {
      box.hidden = true
      return
    }
    box.hidden = false
    const det = document.createElement('details')
    det.className = 'book-academic-details'
    const sum = document.createElement('summary')
    sum.className = 'book-academic-summary'
    sum.textContent = `相关学术文献（仅目录） ${items.length} 条`
    det.appendChild(sum)
    const list = el('div', 'book-list book-academic-list')
    for (const hit of items) list.appendChild(bookBuildCard(hit, { academic: true }))
    det.appendChild(list)
    box.appendChild(det)
  }

  function bookRenderExternal(links) {
    const box = document.getElementById('book-external')
    if (!box) return
    box.textContent = ''
    const items = Array.isArray(links) && links.length ? links : (bookState.externalLinks.length ? bookState.externalLinks : BOOK_EXTERNAL_FALLBACK)
    if (!items.length) {
      box.hidden = true
      return
    }
    box.hidden = false
    const head = el('div', 'book-external-head')
    head.appendChild(el('div', 'book-external-title', '其它平台检索 / 购书'))
    head.appendChild(el('div', 'book-external-sub', '以下为外部平台入口（不在本应用内下载）；国图 OPAC / 文津搜索当前网络不可达，已替换为可达入口。'))
    box.appendChild(head)
    const grid = el('div', 'book-external-grid')
    for (const it of items) {
      const card = el('button', 'book-external-card')
      card.type = 'button'
      card.dataset.externalId = String(it.id || '')
      card.appendChild(el('span', 'book-external-card-title', String(it.label || it.id || '')))
      if (it.desc) card.appendChild(el('span', 'book-external-card-desc', String(it.desc)))
      card.addEventListener('click', () => { bookOpenExternal(it.url) })
      grid.appendChild(card)
    }
    box.appendChild(grid)
  }

  function bookToggleSelect(key, checked) {
    const hit = bookState.hits.find((h) => String(h.key || '') === String(key))
    if (!hit || !hit.downloadable) return
    if (checked) bookState.selected.add(key)
    else bookState.selected.delete(key)
    const card = document.querySelector(`#book-list .book-card[data-book-key="${CSS.escape ? CSS.escape(key) : key}"]`)
    if (card) {
      card.classList.toggle('selected', bookState.selected.has(key))
      const cb = card.querySelector('.book-check')
      if (cb) cb.checked = bookState.selected.has(key)
    }
    bookUpdateToolbar()
  }

  function bookSelectableHits() {
    return bookState.hits.filter((h) => h && h.downloadable)
  }

  function bookUpdateToolbar() {
    // 第103轮（§7）：在线找书不提供下载/批量生成入口，工具栏始终隐藏；仅保留搜索按钮状态同步
    const bar = document.getElementById('book-toolbar')
    if (bar) bar.hidden = true
    const gen = document.getElementById('btn-book-generate')
    if (gen) { gen.hidden = true; gen.disabled = true }
    const allBtn = document.getElementById('btn-book-select-all')
    if (allBtn) allBtn.hidden = true
    const searchBtn = document.getElementById('btn-book-search')
    if (searchBtn) bookSyncSearchButton()
  }

  function bookSetSelectedAll(all) {
    const dl = bookSelectableHits()
    if (all) {
      for (const h of dl) bookState.selected.add(String(h.key || ''))
    } else {
      bookState.selected.clear()
    }
    for (const card of document.querySelectorAll('#book-list .book-card')) {
      const key = card.dataset.bookKey || ''
      const on = bookState.selected.has(key)
      card.classList.toggle('selected', on)
      const cb = card.querySelector('.book-check')
      if (cb) cb.checked = on
    }
    bookUpdateToolbar()
  }

  function bookCurrentFilters() {
    const dl = document.getElementById('book-filter-dl')
    const lang = document.getElementById('book-filter-lang')
    const rights = document.getElementById('book-filter-rights')
    const sort = document.getElementById('book-sort')
    return {
      filters: {
        downloadableOnly: false,
        language: lang ? lang.value : '',
        rightsTier: rights ? rights.value : '',
        access: dl ? dl.value : (bookState.access || ''),
      },
      sort: sort ? sort.value : 'relevance',
    }
  }

  function bookRenderHistory() {
    const sel = document.getElementById('book-history-sel')
    if (!sel) return
    sel.innerHTML = ''
    const def = document.createElement('option')
    def.value = ''
    def.textContent = '搜索历史…'
    sel.appendChild(def)
    for (const it of (bookState.history || []).slice(0, 15)) {
      const o = document.createElement('option')
      o.value = it.query
      o.textContent = `${it.query}（${it.mode === 'id' ? '编号' : '书名'}）`
      sel.appendChild(o)
    }
  }

  function bookUpdatePageInfo() {
    const info = document.getElementById('book-page-info')
    const more = document.getElementById('btn-book-load-more')
    if (info) info.textContent = bookState.total ? `找到 ${bookState.total} 条图书信息${bookState.academic && bookState.academic.length ? `（另有学术文献 ${bookState.academic.length} 条）` : ''} · 第 ${bookState.page} 页` : ''
    if (more) more.hidden = !bookState.hasMore || bookState.loading
  }

  async function bookDoSearch(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const input = document.getElementById('book-query')
    const query = String(o.query !== undefined ? o.query : ((input && input.value) || '')).trim()
    if (o.query !== undefined && input) input.value = query
    if (!query) {
      bookSetStatus('', '')
      bookSetHint(bookState.mode === 'id' ? '按编号检索时请输入纯数字图书编号' : '请输入书名、作者或 ISBN')
      bookSyncSearchButton()
      return
    }
    const seq = (bookState.seq = bookState.seq + 1)
    const page = Math.max(1, Number(o.page) || 1)
    bookState.query = query
    bookState.loading = true
    bookSyncSearchButton()
    bookSetStatus(page > 1 ? '正在加载更多…' : '正在搜索公开图书目录（含新增开放数据源）…', 'testing')
    const cf = bookCurrentFilters()
    let r
    try {
      if (!api || !api.books || typeof api.books.search !== 'function') throw new Error('书籍检索服务未连接')
      r = await api.books.search({ mode: bookState.mode, query, page, pageSize: bookState.pageSize, filters: cf.filters, sort: cf.sort, force: Boolean(o.force) })
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    if (seq !== bookState.seq) return
    bookState.loading = false
    bookSyncSearchButton()
    if (!r || r.ok === false) {
      if (page === 1) {
        bookState.hits = []
        bookState.selected.clear()
        bookState.total = 0
        bookState.hasMore = false
        bookState.summary = null
        bookState.academic = []
        bookState.externalLinks = []
        bookState.sourceIssues = []
      }
      bookState.loaded = true
      const msg = (r && (r.message || r.error)) || '搜索失败，请稍后重试'
      bookShowError(msg, () => { void bookDoSearch({ page, force: true }) })
      bookRenderSummary(null)
      bookRenderAcademic()
      bookRenderExternal(bookState.externalLinks)
      const list = document.getElementById('book-list')
      if (list) list.textContent = ''
      bookUpdateToolbar()
      bookUpdatePageInfo()
      return
    }
    const incoming = Array.isArray(r.hits) ? r.hits : []
    if (page === 1) {
      bookState.hits = incoming
      bookState.selected.clear()
    } else {
      const seen = new Set(bookState.hits.map((h) => String(h.key || '')))
      bookState.hits = bookState.hits.concat(incoming.filter((h) => !seen.has(String(h.key || ''))))
    }
    bookState.total = Number(r.total) || bookState.hits.length
    bookState.page = Number(r.page) || page
    bookState.hasMore = Boolean(r.hasMore)
    bookState.history = Array.isArray(r.history) ? r.history : []
    bookState.hot = Array.isArray(r.hot) ? r.hot : []
    bookState.loaded = true
    bookState.summary = r.summary && typeof r.summary === 'object' ? r.summary : null
    bookState.sourceIssues = Array.isArray(r.sourceIssues) ? r.sourceIssues : []
    bookState.externalLinks = Array.isArray(r.externalLinks) ? r.externalLinks : []
    const academicIn = Array.isArray(r.academic) ? r.academic : []
    if (page === 1) {
      bookState.academic = academicIn
    } else {
      const seenA = new Set(bookState.academic.map((h) => String(h.key || '')))
      bookState.academic = bookState.academic.concat(academicIn.filter((h) => !seenA.has(String(h.key || ''))))
    }
    bookSetStatus('', '')
    bookRenderSummary(r)
    bookRenderList()
    bookRenderAcademic()
    bookRenderExternal(bookState.externalLinks)
    bookRenderHistory()
    bookUpdatePageInfo()
    bookUpdateToolbar()
  }

  function bookLoadMore() {
    if (!bookState.hasMore || bookState.loading) return
    void bookDoSearch({ page: bookState.page + 1 })
  }

  // ---------- M3c：书架 / 全文检索 / 本地与 Calibre 导入 ----------

  function bookSetTab(tab) {
    const t = tab === 'shelf' || tab === 'fulltext' ? 'shelf' : 'search'
    bookState.tab = t
    const searchPanel = document.getElementById('book-search-panel')
    const shelfPanel = document.getElementById('book-shelf-panel')
    const showPanel = t === 'search' ? searchPanel : shelfPanel
    const hidePanel = t === 'search' ? shelfPanel : searchPanel
    if (showPanel && hidePanel && !hidePanel.hidden) {
      void uiSwapPanels(hidePanel, showPanel)
    } else {
      if (hidePanel) hidePanel.hidden = true
      if (showPanel) { showPanel.hidden = false; uiStaggerIn(showPanel) }
    }
    for (const [id, key] of [['book-tab-search', 'search'], ['book-tab-shelf', 'shelf']]) {
      const btn = document.getElementById(id)
      if (btn) btn.classList.toggle('active', key === t)
    }
    if (t === 'shelf') {
      void bookLoadShelf()
      if (tab === 'fulltext') { const det = document.getElementById('book-ft-details'); if (det) det.open = true; void bookLoadIndexStatus() }
    }
  }

  function bookShelfSetLine(text) {
    const elx = document.getElementById('book-shelf-status-line')
    if (elx) elx.textContent = String(text || '')
  }

  async function bookLoadShelf() {
    if (!api || !api.books || typeof api.books.shelf !== 'function') return
    const statusSel = document.getElementById('book-shelf-status')
    const qIn = document.getElementById('book-shelf-query')
    const status = statusSel ? statusSel.value : 'all'
    const query = String((qIn && qIn.value) || '').trim()
    try {
      const r = await api.books.shelf({ status, query })
      if (!r || !r.ok) { bookShelfSetLine((r && (r.message || r.error)) || '读取书架失败'); return }
      bookState.shelfItems = Array.isArray(r.items) ? r.items : []
      bookState.shelfCounts = r.statusCounts || null
      const c = r.statusCounts || {}
      const st = r.stats || {}
      bookShelfSetLine(`书架共 ${r.total || 0} 本（已下载 ${c.downloaded || 0} · 想读 ${c.want || 0} · 在读 ${c.reading || 0} · 读完 ${c.finished || 0} · 收藏 ${c.favorite || 0}）；占用 ${Math.round((st.totalBytes || 0) / 1024)} KB，共 ${st.totalChars || 0} 字`)
      bookRenderShelf()
    } catch (e) {
      bookShelfSetLine('读取书架失败：' + (e && e.message ? e.message : e))
    }
  }

  function bookRenderShelf() {
    const list = document.getElementById('book-shelf-list')
    if (!list) return
    list.textContent = ''
    const items = bookState.shelfItems || []
    if (!items.length) {
      const box = el('div', 'book-empty')
      box.appendChild(el('div', 'book-empty-title', '书架还是空的'))
      box.appendChild(el('div', 'book-empty-sub', '可在「在线找书」打开来源网址在线阅读，或使用页面右上角的「导入本地书」。'))
      list.appendChild(box)
      return
    }
    for (const it of items) {
      const card = el('div', 'book-card book-shelf-row')
      card.dataset.shelfKey = String(it.key || '')
      const info = el('div', 'book-info')
      info.appendChild(el('div', 'book-title text-wrap-pretty', it.title || it.key))
      info.appendChild(el('div', 'book-authors', `${(it.authors || []).join('、') || '作者未知'} · ${it.chars || 0} 字 · ${it.downloaded === false ? '仅书架记录' : '已下载'}`))
      const badges = el('div', 'book-badges')
      badges.appendChild(el('span', 'book-badge rights rights-' + String(it.rightsTier || 'catalog-only').replace(/[^a-z-]/g, ''), it.rightsLabel || it.rightsTier || ''))
      if (it.favorite) badges.appendChild(el('span', 'book-badge ok', '已收藏'))
      badges.appendChild(el('span', 'book-badge plain', it.statusLabel || '未分类'))
      info.appendChild(badges)
      if (it.tags && it.tags.length) info.appendChild(el('div', 'book-desc', '标签：' + it.tags.join('、')))
      const row = el('div', 'book-shelf-actions')
      if (it.downloaded !== false && api && api.books && typeof api.books.toc === 'function') {
        const openBtn = el('button', 'btn btn-inline', '阅读 / 学习')
        openBtn.type = 'button'
        openBtn.id = 'book-open-' + it.key
        openBtn.addEventListener('click', () => { void bookReaderOpen(it.key, it.title || it.key) })
        row.appendChild(openBtn)
      }
      const statusSel = document.createElement('select')
      statusSel.className = 'sel'
      statusSel.id = 'shelf-status-' + it.key
      statusSel.setAttribute('aria-label', '阅读状态')
      for (const [v, t] of [['', '未分类'], ['want', '想读'], ['reading', '在读'], ['finished', '读完']]) {
        const o = document.createElement('option')
        o.value = v
        o.textContent = t
        statusSel.appendChild(o)
      }
      statusSel.value = it.status || ''
      statusSel.addEventListener('change', () => { void bookShelfPatch(it.key, { status: statusSel.value }) })
      row.appendChild(statusSel)
      const ratingSel = document.createElement('select')
      ratingSel.className = 'sel'
      ratingSel.id = 'shelf-rating-' + it.key
      ratingSel.setAttribute('aria-label', '评分')
      for (const v of [0, 1, 2, 3, 4, 5]) {
        const o = document.createElement('option')
        o.value = String(v)
        o.textContent = v ? `评分 ${v}` : '未评分'
        ratingSel.appendChild(o)
      }
      ratingSel.value = String(it.rating || 0)
      ratingSel.addEventListener('change', () => { void bookShelfPatch(it.key, { rating: Number(ratingSel.value) || 0 }) })
      row.appendChild(ratingSel)
      const favBtn = iconBtn('star', it.favorite ? '取消收藏' : '收藏这本书', {
        id: 'shelf-fav-' + it.key,
        cls: 'icon-btn sm' + (it.favorite ? ' active' : ''),
        tip: it.favorite ? '取消收藏' : '收藏这本书',
        onClick: () => { void bookShelfPatch(it.key, { favorite: !it.favorite }) },
      })
      favBtn.setAttribute('aria-pressed', it.favorite ? 'true' : 'false')
      row.appendChild(favBtn)
      const tagIn = document.createElement('input')
      tagIn.className = 'inp'
      tagIn.id = 'shelf-tags-' + it.key
      tagIn.placeholder = '标签（逗号分隔）'
      tagIn.value = (it.tags || []).join('，')
      tagIn.addEventListener('change', () => {
        const tags = tagIn.value.split(/[，,、\s]+/).map((s) => s.trim()).filter(Boolean)
        void bookShelfPatch(it.key, { tags })
      })
      row.appendChild(tagIn)
      const delBtn = iconBtn('trash', '从书架删除这本书', {
        id: 'shelf-del-' + it.key,
        cls: 'icon-btn sm',
        tone: 'danger',
        tip: '从书架删除这本书',
        onClick: async () => {
          if (!window.confirm(`确定从书架删除《${it.title || it.key}》？会同时删除本地书籍文件与索引。`)) return
          const r = await api.books.remove({ key: it.key })
          if (r && r.ok) { await bookLoadShelf(); bookShelfSetLine('已删除') } else bookShelfSetLine((r && (r.message || r.error)) || '删除失败')
        },
      })
      row.appendChild(delBtn)
      info.appendChild(row)
      card.appendChild(info)
      list.appendChild(card)
    }
    ensureBookP2Panel()
  }

  // ---------- M5b（P2）：兴趣推荐 / 跨书对比 / 音频概览 / 同步包 ----------

  function ensureBookP2Panel() {
    if (document.getElementById('book-p2-panel')) return
    if (!api || !api.m5b) return
    const shelfPanel = document.getElementById('book-shelf-panel')
    if (!shelfPanel) return
    const panel = el('div', 'art-m4-panel')
    panel.id = 'book-p2-panel'
    panel.appendChild(el('div', 'pane-title', '更多学习工具（高级）'))
    const row = el('div', 'proj-toolbar')
    const result = el('div', 'art-analysis')
    result.id = 'book-p2-result'
    const setRes = (title, text) => {
      result.textContent = ''
      result.appendChild(el('div', 'pane-title', title))
      if (text) result.appendChild(el('div', 'art-analysis-line', text))
      const line = document.getElementById('book-shelf-line')
      if (line) line.textContent = title
    }
    const mkBtn = (id, text, fn, cls) => { const b = el('button', cls || 'btn btn-inline', text); b.type = 'button'; b.id = id; b.addEventListener('click', () => { void fn() }); row.appendChild(b); return b }
    const shelfKeys = () => (bookState.shelfItems || []).filter((x) => x.downloaded !== false).map((x) => String(x.key))
    mkBtn('book-recommend-btn', '兴趣推荐', async () => {
      const r = await api.m5b.recommend({ limit: 5 })
      if (r && r.ok) setRes(`兴趣推荐（${r.recommendations.length} 本）`, r.recommendations.map((x) => `《${x.title}》${x.score} 分 · ${x.reason}`).join('；') || r.note)
      else setRes('推荐失败', (r && (r.message || r.error)) || '')
    }, 'btn')
    mkBtn('book-compare-btn', '跨书对比（前两本）', async () => {
      const keys = shelfKeys()
      if (keys.length < 2) { setRes('跨书对比', '书架至少需要两本已下载书籍'); return }
      const r = await api.m5b.compare.books({ keys: [keys[0], keys[1]] })
      if (r && r.ok) setRes(`跨书对比：相似度 ${Math.round((r.compare.similarity || 0) * 100)}%（${r.compare.verdict}）`, r.compare.rows.map((x) => `${x.dimension}：${x.a} ｜ ${x.b}`).join('；'))
      else setRes('跨书对比失败', (r && (r.message || r.error)) || '')
    })
    mkBtn('book-audio-btn', '音频概览（前两本）', async () => {
      const keys = shelfKeys()
      if (!keys.length) { setRes('音频概览', '书架没有已下载书籍'); return }
      setRes('音频概览生成中…', '正在生成脚本并尝试朗读')
      const r = await api.m5b.audioOverview({ title: '书架音频概览', bookKeys: keys.slice(0, 2), synthesize: true })
      if (r && r.ok) setRes(`音频概览：${r.segments.length} 段（${r.aiUsed ? '在线 AI' : '离线摘录 · 未使用 AI'}）`, r.script.slice(0, 400) + (r.audio ? ` ｜ 音频：${r.audio.file}（${r.audio.engineLabel || r.audio.engine}，${Math.round((r.audio.bytes || 0) / 1024)} KB）` : ` ｜ TTS 不可用：${r.ttsNote || ''}`))
      else setRes('音频概览失败', (r && (r.message || r.error)) || '')
    })
    mkBtn('book-sync-export-btn', '导出同步包', async () => {
      const r = await api.m5b.sync.export({})
      if (r && r.ok) setRes(`同步包已导出：${r.bytes} 字节`, `文件：${r.file} · 书架 ${r.counts.shelf} · 书籍 ${r.counts.books} · 阅读状态 ${r.counts.readerStates}`)
      else setRes('同步包导出失败', (r && (r.message || r.error)) || '')
    })
    panel.appendChild(row)
    panel.appendChild(result)
    shelfPanel.appendChild(panel)
  }

  // ---------- M4d（P1）：阅读器 / RAG 问答 / AI 学习 / 翻译 / TTS / 笔记导出 / 引用 / OCR ----------

  const bookReader = { key: '', title: '', toc: [], index: 0, chapter: null, state: null, bound: false, lastResult: '', askReqId: '' }

  function bookReaderSetStatus(text) {
    bookReader.lastResult = String(text || '')
    const s = document.getElementById('reader-status')
    if (s) s.textContent = bookReader.lastResult
  }

  function ensureBookReaderPanel() {
    let panel = document.getElementById('book-reader-panel')
    if (panel) return panel
    const shelfPanel = document.getElementById('book-shelf-panel')
    if (!shelfPanel) return null
    panel = el('div', 'book-reader-panel')
    panel.id = 'book-reader-panel'
    const head = el('div', 'book-reader-head')
    head.appendChild(el('strong', 'book-reader-title', '阅读器'))
    const closeBtn = iconBtn('chevron-right', '收起阅读器', { id: 'reader-close', onClick: () => { panel.hidden = true } })
    head.appendChild(closeBtn)
    const st = el('span', 'art-status')
    st.id = 'reader-status'
    head.appendChild(st)
    panel.appendChild(head)
    // 章节工具栏
    const bar = el('div', 'proj-toolbar')
    const chSel = document.createElement('select')
    chSel.className = 'sel'; chSel.id = 'reader-chapter-sel'; chSel.setAttribute('aria-label', '章节')
    chSel.addEventListener('change', () => { void bookReaderLoad(Number(chSel.value) || 0) })
    bar.appendChild(chSel)
    for (const [id, text, fn] of [['reader-prev', '上一章', () => bookReaderLoad(bookReader.index - 1)], ['reader-next', '下一章', () => bookReaderLoad(bookReader.index + 1)], ['reader-font-down', 'A-', () => bookReaderSettings({ fontSize: Math.max(12, ((bookReader.state && bookReader.state.settings && bookReader.state.settings.fontSize) || 18) - 2) })], ['reader-font-up', 'A+', () => bookReaderSettings({ fontSize: Math.min(36, ((bookReader.state && bookReader.state.settings && bookReader.state.settings.fontSize) || 18) + 2) })], ['reader-bookmark', '加书签', () => bookReaderAction({ action: 'bookmark', chapterIndex: bookReader.index, title: bookReader.chapter ? bookReader.chapter.title : '' })], ['reader-highlight', '高亮选中文字', () => bookReaderHighlight()]]) {
      const b = el('button', 'btn btn-inline', text)
      b.type = 'button'; b.id = id
      b.addEventListener('click', () => { void fn() })
      bar.appendChild(b)
    }
    const themeSel = document.createElement('select')
    themeSel.className = 'sel'; themeSel.id = 'reader-theme'; themeSel.setAttribute('aria-label', '阅读主题')
    for (const [v, t] of [['light', '浅色'], ['sepia', '护眼'], ['dark', '深色']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; themeSel.appendChild(o) }
    themeSel.addEventListener('change', () => { void bookReaderSettings({ theme: themeSel.value }) })
    bar.appendChild(themeSel)
    panel.appendChild(bar)
    const prog = el('div', 'field-tip')
    prog.id = 'reader-progress'
    panel.appendChild(prog)
    const content = el('div', 'book-reader-content')
    content.id = 'reader-content'
    panel.appendChild(content)
    // RAG 问答
    const askRow = el('div', 'proj-toolbar')
    const askIn = document.createElement('input')
    askIn.className = 'proj-input'; askIn.id = 'reader-ask-input'; askIn.placeholder = '就这本书提问（根据书中内容回答，定位到章节/段落/页码）'
    askRow.appendChild(askIn)
    const askBtn = el('button', 'btn primary', '提问')
    askBtn.type = 'button'; askBtn.id = 'reader-ask-btn'
    askBtn.addEventListener('click', () => { void bookReaderAsk() })
    askRow.appendChild(askBtn)
    const askCancelBtn = iconBtn('close', '取消问答', { id: 'reader-ask-cancel', onClick: () => { void bookReaderAskStop() } })
    askCancelBtn.hidden = true
    askRow.appendChild(askCancelBtn)
    panel.appendChild(askRow)
    const askRes = el('div', 'art-analysis')
    askRes.id = 'reader-ask-result'
    panel.appendChild(askRes)
    // AI 学习闭环
    const studyRow = el('div', 'proj-toolbar')
    for (const [action, label] of [['summary', '章节/全书摘要'], ['mindmap', '思维导图'], ['flashcards', '记忆卡'], ['quiz', '自测题'], ['glossary', '术语表'], ['timeline', '时间线'], ['characters', '人物关系']]) {
      const b = el('button', 'btn btn-inline', label)
      b.type = 'button'; b.id = 'reader-study-' + action
      b.addEventListener('click', () => { void bookReaderStudy(action) })
      studyRow.appendChild(b)
    }
    panel.appendChild(studyRow)
    const studyRes = el('div', 'art-analysis')
    studyRes.id = 'reader-study-result'
    panel.appendChild(studyRes)
    // 翻译 / TTS / 导出 / 引用 / OCR
    const toolRow = el('div', 'proj-toolbar')
    const trIn = document.createElement('input')
    trIn.className = 'proj-input'; trIn.id = 'reader-translate-input'; trIn.placeholder = '要翻译的文本（默认取当前章节前 200 字）'
    toolRow.appendChild(trIn)
    const trLang = document.createElement('select')
    trLang.className = 'sel'; trLang.id = 'reader-translate-lang'
    for (const [v, t] of [['zh', '译为中文'], ['en', '译为英文']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; trLang.appendChild(o) }
    toolRow.appendChild(trLang)
    for (const [id, text, fn] of [['reader-translate-btn', '翻译', () => bookReaderTranslate()], ['reader-tts-btn', '朗读当前章节（朗读）', () => bookReaderTts()], ['reader-ocr-status', '图片文字识别状态', () => bookReaderOcr()]]) {
      const b = el('button', 'btn btn-inline', text)
      b.type = 'button'; b.id = id
      b.addEventListener('click', () => { void fn() })
      toolRow.appendChild(b)
    }
    panel.appendChild(toolRow)
    const expRow = el('div', 'proj-toolbar')
    const expSel = document.createElement('select')
    expSel.className = 'sel'; expSel.id = 'reader-export-format'; expSel.setAttribute('aria-label', '笔记导出格式')
    for (const [v, t] of [['md', 'Markdown'], ['obsidian', 'Obsidian'], ['notion', 'Notion'], ['anki', 'Anki CSV']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; expSel.appendChild(o) }
    expRow.appendChild(expSel)
    const expBtn = iconBtn('download', '导出笔记、高亮与生词', { id: 'reader-export-btn', onClick: () => { void bookReaderExport() } })
    expRow.appendChild(expBtn)
    const citeSel = document.createElement('select')
    citeSel.className = 'sel'; citeSel.id = 'reader-cite-style'; citeSel.setAttribute('aria-label', '引用格式')
    for (const v of ['GB/T 7714-2015', 'APA', 'MLA', 'IEEE', 'BibTeX', 'RIS']) { const o = document.createElement('option'); o.value = v; o.textContent = v; citeSel.appendChild(o) }
    expRow.appendChild(citeSel)
    const citeBtn = iconBtn('quote', '生成引用', { id: 'reader-cite-btn', onClick: () => { void bookReaderCite() } })
    expRow.appendChild(citeBtn)
    panel.appendChild(expRow)
    const toolRes = el('div', 'art-analysis')
    toolRes.id = 'reader-tool-result'
    panel.appendChild(toolRes)
    shelfPanel.appendChild(panel)
    bookReader.bound = true
    return panel
  }

  async function bookReaderOpen(key, title) {
    if (!api || !api.books || typeof api.books.toc !== 'function') return
    const panel = ensureBookReaderPanel()
    if (!panel) return
    panel.hidden = false
    bookReader.key = key; bookReader.title = title || key
    bookReaderSetStatus('正在解析目录与结构…')
    const toc = await api.books.toc({ key })
    if (!toc || !toc.ok) { bookReaderSetStatus('打开失败：' + ((toc && (toc.message || toc.error)) || '无法解析')); return }
    bookReader.toc = Array.isArray(toc.toc) ? toc.toc : []
    const sel = document.getElementById('reader-chapter-sel')
    if (sel) {
      sel.textContent = ''
      for (const c of bookReader.toc) { const o = document.createElement('option'); o.value = String(c.index); o.textContent = `${c.index + 1}. ${c.title}${c.page ? '（第 ' + c.page + ' 页）' : ''}`; sel.appendChild(o) }
    }
    const titleEl = panel.querySelector('.book-reader-title')
    if (titleEl) titleEl.textContent = `阅读器 · ${toc.title || bookReader.title}（${String(toc.format || '').toUpperCase()}${toc.parseWarning ? ' · ' + toc.parseWarning : ''}）`
    const st = await api.books.readerState({ key })
    bookReader.state = st && st.ok ? st.state : null
    const startIdx = bookReader.state && bookReader.state.progress ? Number(bookReader.state.progress.chapterIndex) || 0 : 0
    if (bookReader.state && bookReader.state.settings && bookReader.state.settings.theme) { const th = document.getElementById('reader-theme'); if (th) th.value = bookReader.state.settings.theme }
    await bookReaderLoad(startIdx)
    bookReaderSetStatus(`已打开：${bookReader.toc.length} 章/页${toc.parseWarning ? ' · 警告：' + toc.parseWarning : ''}`)
  }

  async function bookReaderLoad(index) {
    if (!bookReader.key) return
    const r = await api.books.chapter({ key: bookReader.key, index })
    if (!r || !r.ok) { bookReaderSetStatus('读取章节失败：' + ((r && (r.message || r.error)) || '')); return }
    bookReader.index = r.index
    bookReader.chapter = r
    const sel = document.getElementById('reader-chapter-sel')
    if (sel) sel.value = String(r.index)
    const content = document.getElementById('reader-content')
    if (content) {
      content.innerHTML = r.html || ''
      content.dataset.chapter = String(r.index)
      content.className = 'book-reader-content theme-' + ((bookReader.state && bookReader.state.settings && bookReader.state.settings.theme) || 'light')
      const fs = (bookReader.state && bookReader.state.settings && bookReader.state.settings.fontSize) || 18
      content.style.fontSize = fs + 'px'
    }
    const prog = document.getElementById('reader-progress')
    if (prog) prog.textContent = `第 ${r.index + 1} / ${r.total} 章/页 · ${r.title}${r.page ? ' · 第 ' + r.page + ' 页' : ''} · 阅读进度 ${Math.round((r.percent || 0) * 100)}% · 章节 ${r.chars || 0} 字`
    const save = await api.books.readerState({ key: bookReader.key, action: 'progress', chapterIndex: r.index, percent: r.percent || 0, scrollRatio: 0 })
    if (save && save.ok) bookReader.state = save.state
  }

  async function bookReaderSettings(patch) {
    if (!bookReader.key) return
    const r = await api.books.readerState({ key: bookReader.key, action: 'settings', settings: patch })
    if (r && r.ok) {
      bookReader.state = r.state
      const content = document.getElementById('reader-content')
      if (content) {
        content.style.fontSize = (r.state.settings.fontSize || 18) + 'px'
        content.className = 'book-reader-content theme-' + (r.state.settings.theme || 'light')
      }
      const th = document.getElementById('reader-theme'); if (th) th.value = r.state.settings.theme || 'light'
      bookReaderSetStatus(`阅读设置已保存：字号 ${r.state.settings.fontSize}px · 主题 ${r.state.settings.theme}`)
    } else toast((r && (r.message || r.error)) || '设置失败', { kind: 'warn' })
  }

  async function bookReaderAction(patch) {
    if (!bookReader.key) return null
    const r = await api.books.readerState({ key: bookReader.key, ...patch })
    if (r && r.ok) {
      bookReader.state = r.state
      const st = r.state
      bookReaderSetStatus(`已保存：书签 ${st.bookmarks.length} · 高亮 ${st.highlights.length} · 批注 ${st.notes.length} · 生词 ${st.vocab.length}`)
      return r
    }
    toast((r && (r.message || r.error)) || '保存失败', { kind: 'warn' })
    return null
  }

  async function bookReaderHighlight() {
    let quote = ''
    try { quote = String(window.getSelection ? window.getSelection().toString() : '').trim() } catch {}
    if (!quote) { toast('请先在正文中选中要高亮的文字', { kind: 'warn' }); return }
    await bookReaderAction({ action: 'highlight', chapterIndex: bookReader.index, quote: quote.slice(0, 500), color: 'yellow' })
  }

  async function bookReaderAsk() {
    if (!bookReader.key) return
    const inp = document.getElementById('reader-ask-input')
    const q = String((inp && inp.value) || '').trim()
    if (!q) { toast('请输入要提问的问题', { kind: 'warn' }); return }
    if (bookReader.askReqId) { toast('已有一个问答正在进行中，可先点「取消问答」', { kind: 'warn' }); return }
    const reqId = 'ui_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8)
    bookReader.askReqId = reqId
    const askBtn = document.getElementById('reader-ask-btn')
    const cancelBtn = document.getElementById('reader-ask-cancel')
    if (askBtn) askBtn.disabled = true
    if (cancelBtn) { cancelBtn.hidden = false; cancelBtn.disabled = false }
    bookReaderSetStatus('正在检索书籍并生成回答…')
    const box = document.getElementById('reader-ask-result')
    if (box) box.textContent = '检索中…'
    let r = null
    try {
      r = await api.books.ask({ bookKey: bookReader.key, question: q, requestId: reqId })
    } catch (e) {
      r = { ok: false, error: 'exception', message: String((e && e.message) || e) }
    } finally {
      if (bookReader.askReqId === reqId) bookReader.askReqId = ''
      if (askBtn) askBtn.disabled = false
      if (cancelBtn) { cancelBtn.hidden = true; cancelBtn.disabled = false }
    }
    if (!r || !r.ok) {
      if (r && r.error === 'ask-stopped') {
        bookReaderSetStatus('已取消问答')
        if (box) box.textContent = '已取消本次问答（不返回已取消的回答）'
        return
      }
      bookReaderSetStatus('问答失败：' + ((r && (r.message || r.error)) || ''))
      if (box) box.textContent = ''
      return
    }
    if (box) {
      box.textContent = ''
      box.appendChild(el('div', 'pane-title', `问答结果（${r.mode === 'ai' ? '根据书中内容回答' : (r.mode === 'offline-extractive' ? '离线原文摘录 · 未使用 AI' : r.mode)}）`))
      box.appendChild(el('div', 'art-analysis-line', String(r.answer || '')))
      ;(r.citations || []).forEach((c, i) => {
        const row = el('div', 'art-analysis-issue ' + (c.verified === false ? 'high' : 'low'))
        row.appendChild(document.createTextNode(`[${i + 1}] ${c.bookTitle || ''}${c.chapter ? ' · ' + c.chapter : ''}${c.paragraph ? ' · 第 ' + c.paragraph + ' 段' : ''}${c.page > 1 ? ' · 第 ' + c.page + ' 页' : ''}：${c.quote || ''} `))
        if (c.chapter !== undefined && bookReader.toc.length) {
          const jb = iconBtn('external-link', '跳转到原文位置', {
            cls: 'reader-jump icon-btn sm',
            onClick: () => {
              const target = bookReader.toc.find((t) => t.title === c.chapter || (c.chapter && String(t.title).includes(c.chapter)))
              const idx = target ? target.index : 0
              void bookReaderLoad(idx).then(() => {
                const content = document.getElementById('reader-content')
                if (content) content.scrollIntoView({ behavior: 'smooth', block: 'start' })
              })
            },
          })
          jb.dataset.chapter = String(c.chapterIndex !== undefined ? c.chapterIndex : 0)
          row.appendChild(jb)
        }
        box.appendChild(row)
      })
      if (r.note) box.appendChild(el('div', 'field-tip', r.note))
    }
    bookReaderSetStatus(`问答完成：${(r.citations || []).length} 条引用（${r.mode}）`)
  }

  async function bookReaderAskStop(stopFn) {
    const id = bookReader.askReqId
    if (!id) return
    const cancelBtn = document.getElementById('reader-ask-cancel')
    if (cancelBtn) cancelBtn.disabled = true
    try {
      const callStop = typeof stopFn === 'function' ? stopFn : (payload) => api.books.askStop(payload)
      const r = await callStop({ requestId: id })
      if (bookReader.askReqId === id && r && r.ok && r.stopped === true) bookReaderSetStatus('已请求取消问答')
    } catch {}
    finally { if (cancelBtn) cancelBtn.disabled = false }
  }
  // 阅读器问答取消的调试/测试钩子（与 __sbBooks/__sbModal 同类；不改变正常 UI 行为）
  window.__sbReader = {
    askStop: bookReaderAskStop,
    state: () => {
      const cb = document.getElementById('reader-ask-cancel')
      return { askReqId: bookReader.askReqId, lastResult: bookReader.lastResult, cancelHidden: Boolean(cb && cb.hidden), cancelDisabled: Boolean(cb && cb.disabled) }
    },
    setReqId: (id) => { bookReader.askReqId = String(id === undefined || id === null ? '' : id) },
    setStatus: (t) => bookReaderSetStatus(String(t === undefined || t === null ? '' : t)),
  }

  async function bookReaderStudy(action) {
    if (!bookReader.key) return
    bookReaderSetStatus('正在生成：' + action + '…')
    const r = await api.books.study({ action, bookKey: bookReader.key, chapterIndex: bookReader.index })
    const box = document.getElementById('reader-study-result')
    if (!box) return
    box.textContent = ''
    if (!r || !r.ok) { bookReaderSetStatus('生成失败：' + ((r && (r.message || r.error)) || '')); return }
    const label = { summary: '摘要', mindmap: '思维导图', flashcards: '记忆卡', quiz: '自测题', glossary: '术语表', timeline: '时间线', characters: '人物关系' }[action] || action
    box.appendChild(el('div', 'pane-title', `${label}（${r.mode === 'ai' ? '在线 AI' : '离线规则抽取 · 未使用 AI'}）`))
    if (action === 'summary' && r.summary) {
      box.appendChild(el('div', 'art-analysis-line', `《${r.summary.title || bookReader.title}》：${(r.summary.keyPoints || []).join('；')}`))
      for (const s of r.summary.sections || []) box.appendChild(el('div', 'art-analysis-line', `${s.heading}：${s.summary}`))
    } else if (action === 'mindmap' && r.mindmap) {
      const walk = (nodes, d) => { for (const n of nodes || []) { box.appendChild(el('div', 'art-analysis-line', `${'　'.repeat(d)}• ${n.text}`)); walk(n.children, d + 1) } }
      walk(r.mindmap.nodes, 0)
    } else if (action === 'flashcards') {
      for (const c of (r.flashcards || []).slice(0, 12)) box.appendChild(el('div', 'art-analysis-line', `[记忆卡] ${c.front} → ${c.back}`))
    } else if (action === 'quiz') {
      for (const q of (r.quiz || []).slice(0, 8)) box.appendChild(el('div', 'art-analysis-line', `[${q.type}] ${q.question} → ${String(Array.isArray(q.answer) ? q.answer.join(',') : q.answer).slice(0, 80)}`))
    } else if (action === 'glossary') {
      for (const t of (r.glossary || []).slice(0, 10)) box.appendChild(el('div', 'art-analysis-line', `${t.term}：${t.definition}`))
    } else if (action === 'timeline') {
      for (const t of (r.timeline || []).slice(0, 12)) box.appendChild(el('div', 'art-analysis-line', `${t.year} · ${t.event}`))
    } else if (action === 'characters') {
      for (const c of (r.characters || []).slice(0, 8)) box.appendChild(el('div', 'art-analysis-line', `${c.name}（出现 ${c.count} 次）：${c.context || c.relation || ''}`))
    }
    if (r.note) box.appendChild(el('div', 'field-tip', r.note))
    bookReaderSetStatus(`${label}已生成（${r.mode}）`)
  }

  async function bookReaderTranslate() {
    if (!bookReader.key) return
    const inp = document.getElementById('reader-translate-input')
    let text = String((inp && inp.value) || '').trim()
    if (!text && bookReader.chapter) text = String(bookReader.chapter.text || '').slice(0, 200)
    if (!text) { toast('没有可翻译的文本', { kind: 'warn' }); return }
    const lang = (document.getElementById('reader-translate-lang') || {}).value || 'zh'
    const r = await api.books.translate({ text, targetLang: lang })
    const box = document.getElementById('reader-tool-result')
    if (!r || !r.ok) { bookReaderSetStatus('翻译失败：' + ((r && (r.message || r.error)) || '')); if (box) box.textContent = '翻译失败：' + ((r && (r.message || r.error)) || ''); return }
    if (box) { box.textContent = ''; box.appendChild(el('div', 'pane-title', '翻译结果（在线 AI）')); box.appendChild(el('div', 'art-analysis-line', r.text || '')) }
    bookReaderSetStatus('翻译完成')
  }

  async function bookReaderTts() {
    if (!bookReader.key) return
    bookReaderSetStatus('正在朗读 朗读当前章节…')
    const r = await api.books.tts({ bookKey: bookReader.key, chapterIndex: bookReader.index })
    const box = document.getElementById('reader-tool-result')
    if (!box) return
    box.textContent = ''
    if (r && r.ok) {
      box.appendChild(el('div', 'pane-title', '朗读音频已生成（朗读）'))
      box.appendChild(el('div', 'art-analysis-line', `${r.file}（${r.engineLabel || r.engine}，${Math.round((r.bytes || 0) / 1024)} KB，朗读 ${r.chars || 0} 字）`))
      bookReaderSetStatus(`朗读音频已生成：${r.engineLabel || r.engine}`)
    } else {
      box.appendChild(el('div', 'art-analysis-line warn', '朗读 不可用（已置灰降级）：' + ((r && (r.message || r.error)) || '未检测到引擎')))
      bookReaderSetStatus('TTS 不可用：' + ((r && (r.message || r.error)) || ''))
    }
  }

  async function bookReaderExport() {
    if (!bookReader.key) return
    const fmt = (document.getElementById('reader-export-format') || {}).value || 'md'
    const r = await api.books.notesExport({ bookKey: bookReader.key, format: fmt })
    const box = document.getElementById('reader-tool-result')
    if (!box) return
    box.textContent = ''
    if (!r || !r.ok) { bookReaderSetStatus('导出失败：' + ((r && (r.message || r.error)) || '')); return }
    box.appendChild(el('div', 'pane-title', `笔记导出预览（${fmt}，高亮 ${r.counts.highlights} · 批注 ${r.counts.notes} · 生词 ${r.counts.vocab}）`))
    const pre = document.createElement('pre')
    pre.className = 'plain'
    pre.id = 'reader-export-preview'
    pre.textContent = String(r.content || '').slice(0, 3000)
    box.appendChild(pre)
    bookReaderSetStatus(`笔记已导出预览：${fmt}（${String(r.content || '').length} 字符）`)
  }

  async function bookReaderCite() {
    if (!bookReader.key) return
    const style = (document.getElementById('reader-cite-style') || {}).value || 'GB/T 7714-2015'
    const r = await api.books.cite({ bookKey: bookReader.key, style })
    const box = document.getElementById('reader-tool-result')
    if (!box) return
    box.textContent = ''
    if (!r || !r.ok) { bookReaderSetStatus('生成引用失败：' + ((r && (r.message || r.error)) || '')); return }
    box.appendChild(el('div', 'pane-title', `书籍引用（${style}）`))
    box.appendChild(el('div', 'art-analysis-line', r.text || ''))
    bookReaderSetStatus(`已生成引用（${style}）`)
  }

  async function bookReaderOcr() {
    const r = await api.books.ocr({ action: 'status' })
    const box = document.getElementById('reader-tool-result')
    if (!box) return
    box.textContent = ''
    if (!r || !r.ok) { bookReaderSetStatus('OCR 状态读取失败'); return }
    box.appendChild(el('div', 'pane-title', `图片文字识别状态（${r.available ? '可用' : '未安装 · 置灰'}）`))
    for (const e of r.engines || []) box.appendChild(el('div', 'art-analysis-line', `${e.available ? '可用' : '未安装'} · ${e.label}：${e.hint || ''}`))
    box.appendChild(el('div', 'field-tip', r.note || ''))
    bookReaderSetStatus(r.available ? '图片文字识别 引擎可用' : '图片文字识别 未安装（置灰提示）')
  }

  async function bookShelfPatch(key, patch) {
    if (!api || !api.books || typeof api.books.shelfUpdate !== 'function') return
    const r = await api.books.shelfUpdate({ key, patch })
    if (r && r.ok) await bookLoadShelf()
    else toast((r && (r.message || r.error)) || '更新失败', { kind: 'warn' })
  }

  async function bookImportLocalFiles() {
    const input = document.getElementById('book-import-file')
    if (!input) return
    input.click()
  }

  function bookRenderImportResult(r) {
    const box = document.getElementById('book-import-result')
    if (!box) return
    box.textContent = ''
    if (!r) { box.hidden = true; return }
    box.hidden = false
    const imported = Number(r.imported) || 0
    const duplicates = Number(r.duplicates) || 0
    const errors = Array.isArray(r.errors) ? r.errors : []
    const line = el('div', 'book-import-result-line')
    line.appendChild(el('span', 'book-import-result-text', `已导入 ${imported} 本到书架（重复跳过 ${duplicates} 本，失败 ${errors.length} 个）`))
    const shelfBtn = iconBtn('library', '查看书架', { id: 'btn-book-import-goto-shelf', cls: 'icon-btn sm', onClick: () => bookSetTab('shelf') })
    const closeBtn = iconBtn('close', '关闭导入结果', { cls: 'icon-btn sm', onClick: () => { box.hidden = true } })
    line.append(shelfBtn, closeBtn)
    box.appendChild(line)
    if (errors.length) {
      const list = el('div', 'book-import-errors')
      for (const er of errors) {
        const row = el('div', 'book-import-error-row')
        row.appendChild(el('span', 'book-import-error-file', String(er.file || '文件')))
        row.appendChild(el('span', 'book-import-error-msg', String(er.error || '导入失败')))
        list.appendChild(row)
      }
      box.appendChild(list)
    }
  }

  async function bookDoImportPaths(paths) {
    const list = Array.isArray(paths) ? paths.filter(Boolean) : []
    if (!list.length) { toast('没有读到文件路径', { kind: 'warn' }); return }
    bookShelfSetLine('正在导入本地书籍…')
    let r = null
    try {
      if (!api || !api.books || typeof api.books.importLocal !== 'function') throw new Error('书籍导入服务未连接')
      r = await api.books.importLocal({ paths: list })
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    const shortFile = (p) => String(p || '').split(/[\\/]/).pop() || '文件'
    if (r && r.ok) {
      const imported = Number(r.imported) || 0
      const duplicates = Number(r.duplicates) || 0
      const errors = Array.isArray(r.errors) ? r.errors : []
      bookRenderImportResult(r)
      await bookLoadShelf()
      bookShelfSetLine(`本地导入完成：新增 ${imported} 本，重复跳过 ${duplicates} 本，失败 ${errors.length} 个${errors.length ? '：' + errors.map((e) => `${shortFile(e.file)}：${e.error}`).join('；') : ''}`)
      const msg = `已导入 ${imported} 本到书架` + (duplicates ? `（重复跳过 ${duplicates} 本）` : '') + (errors.length ? `，${errors.length} 个失败` : '')
      toast(msg, { kind: errors.length ? 'warn' : 'ok', action: { label: '查看书架', onClick: () => bookSetTab('shelf') } })
    } else {
      const errors = Array.isArray(r && r.errors) ? r.errors : []
      bookRenderImportResult({ imported: 0, duplicates: 0, errors })
      const msg = '导入失败：' + ((r && (r.message || r.error)) || '未知错误') + (errors.length ? '（' + errors.map((e) => `${shortFile(e.file)}：${e.error}`).join('；') + '）' : '')
      bookShelfSetLine(msg)
      toast(msg, { kind: 'warn' })
    }
  }

  async function bookCalibreImport() {
    const dirIn = document.getElementById('book-calibre-dir')
    const dir = String((dirIn && dirIn.value) || '').trim()
    if (!dir) { bookShelfSetLine('请先填写 Calibre 书库文件夹路径'); return }
    bookShelfSetLine('正在只读导入 Calibre 书库…')
    try {
      const r = await api.books.calibreImport({ dir })
      if (r && r.ok) {
        const msg = `Calibre 只读导入完成：发现 ${r.found || 0} 本，新增 ${r.imported || 0} 本，重复 ${r.duplicates || 0} 本（未修改 Calibre 数据库）`
        await bookLoadShelf()
        bookShelfSetLine(msg)
      } else {
        bookShelfSetLine('Calibre 导入失败：' + ((r && (r.message || r.error)) || '未知错误'))
      }
    } catch (e) {
      bookShelfSetLine('Calibre 导入失败：' + (e && e.message ? e.message : e))
    }
  }

  async function bookShelfBackup() {
    const r = await api.books.shelfBackup({})
    if (r && r.ok) bookShelfSetLine(`书架已备份：${r.file}（${r.count} 本）`)
    else bookShelfSetLine('备份失败：' + ((r && (r.message || r.error)) || '未知错误'))
  }

  async function bookDedupe() {
    const r = await api.books.dedupe({})
    if (!r || !r.ok) { bookShelfSetLine('查重失败：' + ((r && (r.message || r.error)) || '未知错误')); return }
    if (!r.groups || !r.groups.length) { bookShelfSetLine('查重完成：没有发现重复书籍'); return }
    bookShelfSetLine(`查重发现 ${r.groups.length} 组重复：` + r.groups.map((g) => g.items.map((x) => x.title).join(' / ')).join('；'))
    if (!window.confirm(`发现 ${r.groups.length} 组重复书籍，是否合并（每组保留第一本，删除其余并合并标签/收藏）？`)) return
    let removed = 0
    for (const g of r.groups) {
      if (!g.items || g.items.length < 2) continue
      const keepKey = g.items[0].key
      const removeKeys = g.items.slice(1).map((x) => x.key)
      const m = await api.books.dedupe({ action: 'merge', keepKey, removeKeys })
      if (m && m.ok) removed += m.removed || 0
    }
    await bookLoadShelf()
    bookShelfSetLine(`合并完成：移除 ${removed} 本重复书籍`)
  }

  async function bookLoadIndexStatus() {
    if (!api || !api.books || typeof api.books.indexStatus !== 'function') return
    try {
      const r = await api.books.indexStatus()
      const node = document.getElementById('book-index-status')
      if (!node) return
      if (!r || !r.ok) { node.textContent = '索引状态不可用：' + ((r && (r.message || r.error)) || ''); return }
      node.textContent = `全文索引：${r.exists ? '已建立' : '尚未建立'}；已索引 ${r.indexed}/${r.totalBooks} 本；引擎 ${r.engine}；${r.exists ? '占用 ' + Math.round((r.bytes || 0) / 1024) + ' KB' : '下载/导入书籍后自动建立'}${r.stale ? '（有书籍未索引，可点击「重建索引」）' : ''}`
    } catch {}
  }

  async function bookFulltextSearch() {
    const qIn = document.getElementById('book-fulltext-query')
    const query = String((qIn && qIn.value) || '').trim()
    const wrap = document.getElementById('book-fulltext-results')
    if (!wrap) return
    if (!query) { wrap.textContent = '请输入要搜索的文字（至少 2 个字）'; return }
    wrap.textContent = '正在搜索书内原文…'
    try {
      const r = await api.books.fulltextSearch({ query, limit: 20 })
      if (!r || !r.ok) { wrap.textContent = '搜索失败：' + ((r && (r.message || r.error)) || '未知错误'); return }
      bookState.fulltextResults = Array.isArray(r.results) ? r.results : []
      wrap.textContent = ''
      const info = document.getElementById('book-index-status')
      if (info) info.textContent = r.total ? `找到 ${r.total || 0} 条相关内容` : '未找到相关内容'
      if (!bookState.fulltextResults.length) {
        const box = el('div', 'book-empty')
        box.appendChild(el('div', 'book-empty-title', '未找到相关内容'))
        box.appendChild(el('div', 'book-empty-sub', '请更换关键词或减少字数。'))
        wrap.appendChild(box)
        return
      }
      for (const it of bookState.fulltextResults) {
        const card = el('div', 'book-card book-ft-item')
        const info2 = el('div', 'book-info')
        info2.appendChild(el('div', 'book-title text-wrap-pretty', `${it.title}${it.heading ? ' · ' + it.heading : ''}`))
        info2.appendChild(el('div', 'book-desc text-wrap-pretty', it.snippet || ''))
        info2.appendChild(el('div', 'book-authors', `位置：第 ${(it.sectionIndex || 0) + 1} 节 · 字符偏移 ${it.charOffset || 0} · 命中 ${it.matchCount || 0} 处`))
        card.appendChild(info2)
        wrap.appendChild(card)
      }
    } catch (e) {
      wrap.textContent = '全文检索失败：' + (e && e.message ? e.message : e)
    }
  }

  async function bookIndexRebuild() {
    const info = document.getElementById('book-index-status')
    if (info) info.textContent = '正在更新书内搜索…'
    const r = await api.books.indexRebuild()
    if (r && r.ok) {
      if (info) info.textContent = `书内搜索已更新：共 ${r.total || 0} 本`
    } else if (info) {
      info.textContent = '重建失败：' + ((r && (r.message || r.error)) || '未知错误')
    }
  }

  function bookCancelSearch() {
    bookState.seq++
    bookState.loading = false
    bookSyncSearchButton()
    bookSetStatus('已取消本次搜索', 'muted')
  }

  function bookProgressLabel(st) {
    const s = st && st.status
    if (s === 'queued' || !s) return '等待中'
    if (s === 'resolving') return '解析下载来源'
    if (s === 'downloading') return '下载中' + (st.progress ? ' ' + Math.round(st.progress) + '%' : '')
    if (s === 'extracting') return '校验并提取正文'
    if (s === 'done') return '完成'
    if (s === 'exists') return '已存在'
    if (s === 'failed') return '失败'
    if (s === 'canceled') return '已取消'
    return String(s)
  }

  function bookRenderProgress() {
    const wrap = document.getElementById('book-progress')
    if (!wrap) return
    wrap.textContent = ''
    const keys = bookState.keys && bookState.keys.length ? bookState.keys : Array.from(bookState.progress.keys())
    if (!keys.length) {
      wrap.hidden = true
      return
    }
    wrap.hidden = false
    if (bookState.summary) {
      const sm = bookState.summary
      const parts = []
      if (sm.success) parts.push(`成功 ${sm.success} 本`)
      if (sm.exists) parts.push(`已存在 ${sm.exists} 本`)
      if (sm.canceled) parts.push(`已取消 ${sm.canceled} 本`)
      if (sm.failed) parts.push(`失败 ${sm.failed} 本`)
      const sum = el('div', 'book-progress-summary ' + (sm.failed ? 'warn' : 'ok'), '生成结果：' + (parts.join('，') || '无变化'))
      wrap.appendChild(sum)
    }
    for (const key of keys) {
      const hit = bookState.hits.find((h) => String(h.key || '') === String(key))
      const st = bookState.progress.get(key) || { status: 'queued', message: '等待中' }
      const row = el('div', 'book-prog-row ' + (st.status || 'queued'))
      const title = String(st.title || (hit && (hit.title || hit.fullTitle)) || key)
      const name = el('span', 'book-prog-title text-single', title)
      name.title = title
      row.appendChild(name)
      row.appendChild(el('span', 'book-prog-state', bookProgressLabel(st)))
      if (st.message && st.status !== 'done' && st.status !== 'exists') {
        const msg = el('span', 'book-prog-msg text-wrap-pretty', String(st.message))
        msg.title = String(st.message)
        row.appendChild(msg)
      }
      wrap.appendChild(row)
    }
  }

  function handleBookEvent(ev) {
    if (!ev || typeof ev !== 'object') return
    if (bookState.taskId && ev.taskId && ev.taskId !== bookState.taskId) return
    if (ev.type === 'start') {
      bookState.taskId = String(ev.taskId || bookState.taskId || '')
      bookState.downloading = true
      bookState.summary = null
      bookState.keys = Array.isArray(ev.keys) ? ev.keys.slice() : bookState.keys
      for (const k of bookState.keys) {
        if (!bookState.progress.has(k)) bookState.progress.set(k, { status: 'queued', message: '等待中' })
      }
      bookRenderProgress()
      bookUpdateToolbar()
      return
    }
    if (ev.type === 'progress' || ev.type === 'item') {
      const key = String(ev.key || '')
      if (!key) return
      if (!bookState.keys.includes(key)) bookState.keys.push(key)
      bookState.progress.set(key, {
        status: ev.status || 'downloading',
        progress: Number(ev.progress) || 0,
        message: ev.message || '',
        title: ev.title || '',
      })
      bookRenderProgress()
      return
    }
    if (ev.type === 'done') {
      bookState.downloading = false
      if (bookState.cancelFallbackTimer) { clearTimeout(bookState.cancelFallbackTimer); bookState.cancelFallbackTimer = 0 }
      bookState.summary = { success: Number(ev.success) || 0, exists: Number(ev.exists) || 0, canceled: Number(ev.canceled) || 0, failed: Number(ev.failed) || 0, total: Number(ev.total) || 0 }
      for (const r of Array.isArray(ev.results) ? ev.results : []) {
        if (!r || !r.key) continue
        bookState.progress.set(String(r.key), { status: r.status || 'failed', progress: r.status === 'done' || r.status === 'exists' ? 100 : 0, message: r.message || '', title: r.title || '' })
      }
      bookRenderProgress()
      bookUpdateToolbar()
      const sm = bookState.summary
      const failedList = (Array.isArray(ev.results) ? ev.results : []).filter((r) => r && r.status === 'failed')
      const failText = failedList.length ? '；失败：' + failedList.map((r) => `${r.title || r.key}（${r.message || r.error || '未知原因'}）`).join('；') : ''
      const msg = `生成完成：成功 ${sm.success} 本，已存在 ${sm.exists} 本，失败 ${sm.failed} 本${sm.canceled ? '，已取消 ' + sm.canceled + ' 本' : ''}${failText}`
      bookSetStatus(msg, sm.failed ? 'warn' : 'ok')
      toast(`书籍生成完成：成功 ${sm.success} 本，失败 ${sm.failed} 本`, { kind: sm.failed ? 'warn' : 'ok' })
    }
  }

  async function bookGenerate() {
    if (bookState.downloading) return
    if (!bookState.selected.size) {
      bookSetStatus(BOOK_NO_DOWNLOAD_TIP, 'warn')
      return
    }
    const keys = Array.from(bookState.selected)
    bookState.downloading = true
    bookState.summary = null
    bookState.taskId = ''
    bookState.keys = keys.slice()
    bookState.progress = new Map()
    for (const k of keys) bookState.progress.set(k, { status: 'queued', message: '等待中' })
    bookRenderProgress()
    bookUpdateToolbar()
    bookSetStatus('正在提交生成任务…', 'testing')
    let r
    try {
      if (!api || !api.books || typeof api.books.download !== 'function') throw new Error('书籍下载服务未连接')
      r = await api.books.download({ keys })
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    if (!r || r.ok === false) {
      bookState.downloading = false
      bookSetStatus((r && (r.message || r.error)) || '提交生成任务失败', 'bad')
      bookUpdateToolbar()
      return
    }
    if (r.taskId) bookState.taskId = String(r.taskId)
    if (Array.isArray(r.keys) && r.keys.length) bookState.keys = r.keys.slice()
    bookRenderProgress()
    bookUpdateToolbar()
  }

  async function bookCancelGenerate() {
    if (!bookState.downloading) return
    bookSetStatus('正在取消生成任务…', 'muted')
    try {
      if (api && api.books && typeof api.books.cancel === 'function') await api.books.cancel({ taskId: bookState.taskId || undefined })
    } catch {}
    if (bookState.cancelFallbackTimer) clearTimeout(bookState.cancelFallbackTimer)
    bookState.cancelFallbackTimer = setTimeout(() => {
      bookState.cancelFallbackTimer = 0
      if (!bookState.downloading) return
      bookState.downloading = false
      bookState.summary = { success: 0, exists: 0, canceled: bookState.keys.length, failed: 0, total: bookState.keys.length }
      for (const k of bookState.keys) {
        const cur = bookState.progress.get(k)
        if (cur && ['done', 'exists', 'failed'].includes(cur.status)) continue
        bookState.progress.set(k, { status: 'canceled', message: '已取消' })
      }
      bookRenderProgress()
      bookUpdateToolbar()
      bookSetStatus('已取消生成任务', 'muted')
    }, 3000)
  }

  async function bookRestoreCurrent() {
    try {
      if (!api || !api.books || typeof api.books.current !== 'function') return
      const r = await api.books.current()
      const task = r && r.task
      if (!task || !task.active) return
      if (bookState.downloading && bookState.taskId === task.taskId) return
      bookState.downloading = true
      bookState.taskId = String(task.taskId || '')
      bookState.keys = Array.isArray(task.keys) ? task.keys.slice() : []
      bookState.progress = new Map()
      for (const k of bookState.keys) bookState.progress.set(k, { status: 'downloading', message: '进行中…' })
      bookRenderProgress()
      bookUpdateToolbar()
    } catch {}
  }

  function bookSetAccess(value) {
    const v = ['download', 'online', 'catalog'].includes(String(value || '')) ? String(value) : ''
    bookState.access = bookState.access === v ? '' : v
    for (const btn of document.querySelectorAll('#book-access-chips .book-chip')) {
      const on = String(btn.dataset.bookAccess || '') === bookState.access
      btn.classList.toggle('active', on)
      btn.setAttribute('aria-pressed', on ? 'true' : 'false')
    }
    if (bookState.loaded && String((document.getElementById('book-query') || {}).value || '').trim()) void bookDoSearch({ page: 1 })
  }

  function bookBindOnce() {
    if (bookState.bound) return
    bookState.bound = true
    const nameBtn = document.getElementById('book-mode-name')
    const idBtn = document.getElementById('book-mode-id')
    if (nameBtn) nameBtn.addEventListener('click', () => { if (bookState.mode === 'name') return; bookState.mode = 'name'; bookUpdateModeUi(); if (String((document.getElementById('book-query') || {}).value || '').trim()) { clearTimeout(bookState.debounceTimer); bookState.debounceTimer = setTimeout(() => { void bookDoSearch() }, 420) } })
    if (idBtn) idBtn.addEventListener('click', () => { if (bookState.mode === 'id') return; bookState.mode = 'id'; bookUpdateModeUi(); if (String((document.getElementById('book-query') || {}).value || '').trim()) { clearTimeout(bookState.debounceTimer); bookState.debounceTimer = setTimeout(() => { void bookDoSearch() }, 420) } })
    const input = document.getElementById('book-query')
    if (input) {
      input.addEventListener('input', () => {
        if (bookState.mode === 'id') {
          const cleaned = String(input.value || '').replace(/[^0-9]/g, '').slice(0, 20)
          if (cleaned !== input.value) {
            input.value = cleaned
            bookSetHint('按编号检索时请输入纯数字图书编号')
          } else {
            bookSetHint('')
          }
        }
        bookSyncSearchButton()
        clearTimeout(bookState.debounceTimer)
        const q = String(input.value || '').trim()
        if (!q) return
        bookState.debounceTimer = setTimeout(() => { void bookDoSearch() }, 420)
      })
      input.addEventListener('paste', () => {
        if (bookState.mode !== 'id') return
        setTimeout(() => {
          const cleaned = String(input.value || '').replace(/[^0-9]/g, '').slice(0, 20)
          if (cleaned !== input.value) {
            input.value = cleaned
            bookSetHint('ID 仅支持阿拉伯数字（0-9）；ISBN-10 以 X 结尾请改用书名检索或输入 13 位 ISBN')
            bookSyncSearchButton()
          }
        }, 0)
      })
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        clearTimeout(bookState.debounceTimer)
        void bookDoSearch()
      })
    }
    const searchBtn = document.getElementById('btn-book-search')
    if (searchBtn) searchBtn.addEventListener('click', () => { clearTimeout(bookState.debounceTimer); void bookDoSearch() })
    const cancelSearchBtn = document.getElementById('btn-book-cancel-search')
    if (cancelSearchBtn) cancelSearchBtn.addEventListener('click', bookCancelSearch)
    const allBtn = document.getElementById('btn-book-select-all')
    if (allBtn) allBtn.addEventListener('click', () => {
      const dl = bookSelectableHits()
      const allSelected = dl.length > 0 && bookState.selected.size >= dl.length
      bookSetSelectedAll(!allSelected)
    })
    const genBtn = document.getElementById('btn-book-generate')
    if (genBtn) genBtn.addEventListener('click', () => { void bookGenerate() })
    const cancelBtn = document.getElementById('btn-book-cancel')
    if (cancelBtn) cancelBtn.addEventListener('click', () => { void bookCancelGenerate() })
    // M3c：标签页 / 筛选 / 历史 / 加载更多 / 书架 / 全文检索
    const tabMap = { 'book-tab-search': 'search', 'book-tab-shelf': 'shelf' }
    for (const [id, key] of Object.entries(tabMap)) {
      const btn = document.getElementById(id)
      if (btn) btn.addEventListener('click', () => bookSetTab(key))
    }
    for (const id of ['book-filter-dl', 'book-filter-lang', 'book-filter-rights', 'book-sort']) {
      const sel = document.getElementById(id)
      if (sel) sel.addEventListener('change', () => { if (String((document.getElementById('book-query') || {}).value || '').trim()) void bookDoSearch({ page: 1 }) })
    }
    const histSel = document.getElementById('book-history-sel')
    if (histSel) histSel.addEventListener('change', () => {
      const q = histSel.value
      if (!q) return
      const input = document.getElementById('book-query')
      if (input) input.value = q
      histSel.value = ''
      void bookDoSearch({ page: 1, query: q })
    })
    const moreBtn = document.getElementById('btn-book-load-more')
    if (moreBtn) moreBtn.addEventListener('click', () => bookLoadMore())
    const shelfStatus = document.getElementById('book-shelf-status')
    if (shelfStatus) shelfStatus.addEventListener('change', () => { void bookLoadShelf() })
    const shelfQuery = document.getElementById('book-shelf-query')
    if (shelfQuery) shelfQuery.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void bookLoadShelf() } })
    const shelfRefresh = document.getElementById('btn-book-shelf-refresh')
    if (shelfRefresh) shelfRefresh.addEventListener('click', () => { void bookLoadShelf() })
    const importHeader = document.getElementById('btn-book-import-header')
    if (importHeader) importHeader.addEventListener('click', () => { void bookImportLocalFiles() })
    const bookDropHost = document.getElementById('expert-book')
    if (bookDropHost) {
      const hasFiles = (event) => {
        try {
          const dt = event.dataTransfer
          if (!dt) return false
          if (dt.files && dt.files.length) return true
          if (dt.types && Array.from(dt.types).includes('Files')) return true
        } catch {}
        return false
      }
      bookDropHost.addEventListener('dragenter', (event) => {
        if (!hasFiles(event)) return
        event.preventDefault(); event.stopPropagation()
        bookDropHost.classList.add('book-drop-active')
      })
      bookDropHost.addEventListener('dragover', (event) => {
        if (!hasFiles(event)) return
        event.preventDefault(); event.stopPropagation()
        try { event.dataTransfer.dropEffect = 'copy' } catch {}
        bookDropHost.classList.add('book-drop-active')
      })
      bookDropHost.addEventListener('dragleave', (event) => {
        if (event.target && bookDropHost.contains(event.relatedTarget)) return
        bookDropHost.classList.remove('book-drop-active')
      })
      bookDropHost.addEventListener('drop', async (event) => {
        if (!hasFiles(event)) return
        event.preventDefault(); event.stopPropagation()
        bookDropHost.classList.remove('book-drop-active')
        const files = Array.from((event.dataTransfer && event.dataTransfer.files) || [])
        const paths = files.map((f) => { try { return window.electronPath ? window.electronPath(f) : '' } catch { return '' } }).filter(Boolean)
        if (!paths.length) { toast('没有读到文件路径，请确认拖入的是本地电子书文件', { kind: 'warn' }); return }
        await bookDoImportPaths(paths)
      })
    }
    const importFile = document.getElementById('book-import-file')
    if (importFile) importFile.addEventListener('change', async () => {
      const files = Array.from(importFile.files || [])
      const paths = files.map((f) => { try { return window.electronPath ? window.electronPath(f) : '' } catch { return '' } }).filter(Boolean)
      importFile.value = ''
      await bookDoImportPaths(paths)
    })
    const backupBtn = document.getElementById('btn-book-shelf-backup')
    if (backupBtn) backupBtn.addEventListener('click', () => { void bookShelfBackup() })
    const dedupeBtn = document.getElementById('btn-book-dedupe')
    if (dedupeBtn) dedupeBtn.addEventListener('click', () => { void bookDedupe() })
    const ftBtn = document.getElementById('btn-book-fulltext-search')
    if (ftBtn) ftBtn.addEventListener('click', () => { void bookFulltextSearch() })
    const ftInput = document.getElementById('book-fulltext-query')
    if (ftInput) ftInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void bookFulltextSearch() } })
    const rebuildBtn = document.getElementById('btn-book-index-rebuild')
    if (rebuildBtn) rebuildBtn.addEventListener('click', () => { void bookIndexRebuild() })
    if (!bookState.subscribed && api && api.books && typeof api.books.onEvent === 'function') {
      try {
        api.books.onEvent((ev) => handleBookEvent(ev))
        bookState.subscribed = true
      } catch {}
    }
  }

  function openBookInExpert() {
    const mask = document.getElementById('modal-expert')
    if (!mask) return
    if (!isModalOpen('modal-expert')) openDrawerModal('modal-expert')
    cancelExpertCloseAnimation()
    initExpertShellOnce()
    if (typeof resetArchiveSelection === 'function') resetArchiveSelection()
    void switchExpertSection('book', { animate: true })
  }
  window.__sbBooks = {
    open: openBookInExpert,
    search: bookDoSearch,
    shelf: bookLoadShelf,
    fulltext: bookFulltextSearch,
    setTab: bookSetTab,
    reader: bookReaderOpen,
    state: () => ({ mode: bookState.mode, query: bookState.query, loading: bookState.loading, hits: bookState.hits.length, total: bookState.total, page: bookState.page, hasMore: bookState.hasMore, selected: Array.from(bookState.selected), downloading: bookState.downloading, summary: bookState.summary, tab: bookState.tab, access: bookState.access, academic: bookState.academic.length, externalLinks: bookState.externalLinks.length, sourceIssues: bookState.sourceIssues.length }),
  }

  function initExpertShellOnce() {
    if (_expertShellReady) return
    _expertShellReady = true
    renderExpertPick()
    refreshExpertArchive()
    bookBindOnce()
    const go = document.getElementById('btn-expert-go')
    if (go) {
      go.addEventListener('click', () => {
        if (typeof window.runExpertTask === 'function') {
          try { window.runExpertTask() } catch (err) { console.error('[expert] 生成失败', err) }
          return
        }
        toast('专家生成服务未连接：请确认应用主进程已启动', { kind: 'warn' })
      })
    }
    const stop = document.getElementById('btn-expert-stop')
    if (stop) {
      stop.addEventListener('click', () => {
        if (typeof window.cancelExpertTask === 'function') {
          try { window.cancelExpertTask() } catch {}
        }
      })
    }
    const resetBtn = document.getElementById('btn-expert-reset')
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        forceResetExpertState('manual')
        toast('已重置专家生成状态', { kind: 'ok' })
      })
    }
    const dirBtn = document.getElementById('btn-expert-dir')
    if (dirBtn) {
      dirBtn.addEventListener('click', async () => {
        try {
          if (!api || !api.expert || typeof api.expert.artifacts !== 'function') {
            alert('打开产物目录失败：产物目录服务未连接')
            return
          }
          const r = await api.expert.artifacts()
          if (!r || r.ok === false || !r.dir) {
            alert('打开产物目录失败：' + String((r && r.error) || '拿不到产物目录'))
            return
          }
          await openFolderSafely(r.dir, { label: '产物目录' })
        } catch (err) {
          alert('打开产物目录失败：' + String(err && err.message ? err.message : err))
        }
      })
    }
    const selAll = document.getElementById('expert-archive-select-all')
    if (selAll) {
      selAll.addEventListener('change', () => {
        if (expertState.archiveBusy) { syncExpertArchiveHead(); return }
        if (selAll.checked) {
          for (const it of (Array.isArray(expertState.archive) ? expertState.archive : [])) if (it && it.name) expertState.archiveSelected.add(it.name)
        } else {
          expertState.archiveSelected.clear()
        }
        syncExpertArchiveHead()
      })
    }
    const delAll = document.getElementById('btn-expert-archive-delete')
    if (delAll) {
      delAll.addEventListener('click', () => {
        const names = Array.from(expertState.archiveSelected || [])
        if (names.length) void deleteArchiveNames(names)
      })
    }
    const run = document.getElementById('expert-run')
    if (run) run.hidden = true
    const progress = document.getElementById('expert-progress')
    if (progress) progress.hidden = true
  }

  // 对 API 返回的专家定义做字段规范化（id/name/fields/formats 等），避免 renderExpertForm 读空字段
  function normalizeExpertFormatDef(def) {
    const d = def && typeof def === 'object' ? def : {}
    const id = String(d.id || '').trim()
    const fields = Array.isArray(d.fields)
      ? d.fields.map((f) => (f && typeof f === 'object' ? { ...f } : null)).filter(Boolean)
      : []
    const formats = Array.isArray(d.formats) && d.formats.length ? d.formats.slice() : ['html']
    return {
      ...d,
      id,
      name: String(d.name || id || '专家'),
      tagline: String(d.tagline || ''),
      kind: String(d.kind || 'html'),
      formats,
      defaultFormat: String(d.defaultFormat || formats[0] || 'html'),
      fields,
    }
  }

  async function openExpertPanel(expertId) {
    const mask = document.getElementById('modal-expert')
    if (!mask) return
    openDrawerModal('modal-expert')
    initExpertShellOnce()
    const hasApi = !!(api && api.expert && typeof api.expert.list === 'function')
    if (hasApi && !expertState._loadedFromApi) {
      let r = null
      try {
        r = await api.expert.list()
      } catch (err) {
        r = { ok: false, error: err && err.message ? err.message : String(err) }
      }
      if (r && r.ok && Array.isArray(r.experts) && r.experts.length) {
        expertState.experts = r.experts.map(normalizeExpertFormatDef)
        expertState._loadedFromApi = true
      } else {
        expertState.experts = []
        renderExpertPick()
        const pick = document.getElementById('expert-pick')
        if (pick) {
          pick.textContent = ''
          pick.appendChild(el('div', 'expert-empty', '专家清单加载失败：' + expertErrText(r && r.error)))
        }
        return
      }
    } else if (!Array.isArray(expertState.experts) || !expertState.experts.length) {
      expertState.experts = EXPERT_DEFS.slice()
    }
    renderExpertPick()
    const list = expertState.experts
    const target = expertId ? list.find((x) => x.id === expertId) : null
    if (target) {
      selectExpert(target.id, false)
    } else {
      // 无显式 expertId：默认选中导航条最左侧第 1 项「知识导图」，不沿用上次停留的页签
      openReviewInExpert('map')
    }
    refreshExpertArchive()
  }

  function openExpertModal() {
    return openExpertPanel()
  }

  function mountExpertPanel() {
    initExpertShellOnce()
    if (api && api.expert && typeof api.expert.onEvent === 'function' && !mountExpertPanel._sub) {
      mountExpertPanel._sub = true
      try {
        api.expert.onEvent((ev) => handleExpertEvent(ev))
      } catch {}
    }
  }

  function handleExpertEvent(d) {
    if (!d || typeof d !== 'object') return
    const runId = String(d.runId || '')
    if (!runId || !expertActiveRun.runId || runId !== expertActiveRun.runId) return
    if (expertActiveRun.done) return
    expertActiveRun.lastEventAt = Date.now()
    if (d.type === 'stage') {
      const stageEl = document.getElementById('expert-stage')
      if (d.stage === 'heartbeat') {
        // 第104轮补充：模型等待期心跳——保持当前阶段文案不变，只追加“已等待 N 秒”，进度缓慢推进，避免看起来卡死在 10%
        const waited = Math.max(0, Number(d.waitedMs) || 0)
        const lastStage = String(expertActiveRun.lastStage || '')
        const baseText = (lastStage === 'streaming' && !(expertActiveRun.lastStageText && /模型正在/.test(expertActiveRun.lastStageText)))
          ? '正在生成正文…'
          : (expertActiveRun.lastStageText || expertStageText(lastStage) || '模型正在构思…')
        if (baseText) {
          expertActiveRun.stageBase = baseText
          renderExpertStageText(baseText, waited)
        }
        const p = expertStageProgress('heartbeat', d)
        if (p != null) setExpertProgress(p)
        return
      }
      const stageText = expertStageText(d.stage)
      if (d.stage !== expertActiveRun.lastStage) {
        expertActiveRun.lastStage = d.stage
        if (stageText) expertActiveRun.lastStageText = stageText
        expertDiag(`stage runId=${runId} stage=${d.stage} chars=${d.chars || 0}`)
      }
      // streaming 事件每 300ms 会重复到达：只更新基础阶段文案，由 renderExpertStageText 按 run.startedAt 续上「已等待 N 秒」，避免计时器被冲掉后闪烁
      if (stageText) {
        expertActiveRun.stageBase = stageText
        renderExpertStageText(stageText)
      }
      const p = expertStageProgress(d.stage, d)
      if (p != null) setExpertProgress(p)
      return
    }
    if (d.type === 'done') {
      expertActiveRun.eventResult = {
        ok: true, expertId: expertActiveRun.expertId, expertName: expertActiveRun.owner,
        path: d.path || '', bytes: Number(d.bytes) || 0,
      }
      finalizeExpertRun(runId, expertActiveRun.eventResult, 'event-done')
      return
    }
    if (d.type === 'failed') {
      expertActiveRun.eventResult = {
        ok: false, error: d.error || 'failed', message: d.message || '', expertId: expertActiveRun.expertId, expertName: expertActiveRun.owner,
      }
      finalizeExpertRun(runId, expertActiveRun.eventResult, 'event-failed')
    }
  }

  function mountExpertChips() {
    if (_expertChipsReady) return
    const hub = document.getElementById('btn-expert-hub')
    if (hub) {
      hub.addEventListener('click', () => {
        hub.classList.add('active')
        setTimeout(() => hub.classList.remove('active'), 300)
        try { showComposerGuide() } catch {}
        openExpertPanel()
      })
    }
    document.addEventListener('click', (event) => {
      const cap = event.target && event.target.closest ? event.target.closest('[data-cap-expert]') : null
      if (!cap) return
      openExpertPanel(cap.dataset.capExpert || '')
    })
    _expertChipsReady = true
  }

  function mountPaneScroll(host) {
    if (!host || host.dataset.scrollBound === '1') return
    host.dataset.scrollBound = '1'
    host.addEventListener('wheel', (event) => {
      if (!event.deltaY) return
      if (host.scrollWidth <= host.clientWidth) return
      event.preventDefault()
      host.scrollLeft += event.deltaY
    }, { passive: false })

    let down = false
    let moved = false
    let startX = 0
    let startLeft = 0
    let suppressClick = false
    host.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      if (host.scrollWidth <= host.clientWidth) return
      down = true
      moved = false
      startX = event.clientX
      startLeft = host.scrollLeft
    })
    window.addEventListener('mousemove', (event) => {
      if (!down) return
      const dx = event.clientX - startX
      if (!moved && Math.abs(dx) > 4) {
        moved = true
        host.style.cursor = 'grabbing'
      }
      if (moved) {
        event.preventDefault()
        host.scrollLeft = startLeft - dx
      }
    })
    window.addEventListener('mouseup', () => {
      if (!down) return
      down = false
      host.style.cursor = ''
      if (moved) {
        suppressClick = true
        setTimeout(() => { suppressClick = false }, 0)
      }
    })
    host.addEventListener('click', (event) => {
      if (suppressClick) {
        event.preventDefault()
        event.stopPropagation()
        suppressClick = false
      }
    }, true)
  }

  function renderExpertPick() {
    const pick = document.getElementById('expert-pick')
    if (!pick) return
    pick.textContent = ''
    for (const rv of REVIEW_TABS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'expert-tab'
      btn.dataset.reviewView = rv.view
      btn.title = rv.title
      btn.textContent = rv.name
      btn.addEventListener('click', () => {
        try { openReviewInExpert(rv.view) } catch (err) { console.error('[expert] open review', err) }
      })
      pick.appendChild(btn)
    }
    const list = Array.isArray(expertState.experts) && expertState.experts.length ? expertState.experts : EXPERT_DEFS
    for (const def of list) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'expert-tab'
      btn.dataset.expertId = def.id
      if (def.tagline) btn.title = def.tagline
      btn.textContent = def.name
      btn.addEventListener('click', () => selectExpert(def.id, true))
      pick.appendChild(btn)
    }
    const bookBtn = document.createElement('button')
    bookBtn.type = 'button'
    bookBtn.className = 'expert-tab'
    bookBtn.dataset.bookTab = '1'
    bookBtn.title = '检索公开图书目录，提供来源网址与在线阅读入口（不提供下载）'
    bookBtn.textContent = '书籍检索'
    bookBtn.addEventListener('click', () => {
      try { openBookInExpert() } catch (err) { console.error('[expert] open book', err) }
    })
    pick.appendChild(bookBtn)
    mountPaneScroll(pick)
    syncExpertTabActive()
  }

  function syncExpertTabActive() {
    const pick = document.getElementById('expert-pick')
    if (!pick) return
    // Bug28：活跃区块单一事实源 expertState.activeSection，不依赖过渡期间会临时变化的 hidden/body class
    const section = String(expertState.activeSection || '')
    for (const tab of pick.querySelectorAll('.expert-tab')) {
      let active = false
      if (tab.dataset.reviewView) active = (section === 'map' || section === 'summary' || section === 'advice') && tab.dataset.reviewView === section
      else if (tab.dataset.bookTab) active = section === 'book'
      else if (tab.dataset.expertId) active = section === tab.dataset.expertId
      tab.classList.toggle('active', active)
      tab.setAttribute('aria-selected', active ? 'true' : 'false')
    }
  }

  function selectExpert(id, replay) {
    const def = findExpertDef(id)
    if (!def) return
    if (typeof resetArchiveSelection === 'function') resetArchiveSelection()
    expertState.topicRetry = false
    markExpertInvalid([])
    setExpertHint('')
    void switchExpertSection(String(def.id || ''), { animate: true, replay: Boolean(replay) })
  }

  function renderExpertForm(def) {
    const form = document.getElementById('expert-form')
    const sourceBar = document.getElementById('expert-source-bar')
    const sourceSelect = document.getElementById('expert-source-select')
    if (!form) return
    form.textContent = ''
    if (sourceBar) sourceBar.hidden = true
    const fields = Array.isArray(def.fields) ? def.fields : []
    // v1.17.2（按用户 03:05 修正）：恢复四专家表单原设计（原 grid 多列布局、原字段顺序与字号）；仅「生成要点」改为动态 + 行
    form.classList.remove('is-stack')
    let idx = 0
    for (const f of fields) {
      if (!f || !f.key) continue
      if (f.type === 'log') {
        if (!sourceSelect || !sourceBar) continue
        sourceSelect.dataset.fieldKey = f.key
        sourceSelect.textContent = ''
        const first = document.createElement('option')
        first.value = ''
        // v1.17.2（按用户 03:05 修正）：未选择日志时选择框显示「未选择日志」占位提示，提醒用户尚未选择；未选日志时拦截生成
        first.textContent = '未选择日志'
        sourceSelect.appendChild(first)
        sourceSelect.classList.add('is-empty')
        sourceSelect.addEventListener('change', () => { try { sourceSelect.classList.toggle('is-empty', !sourceSelect.value) } catch {} })
        sourceBar.hidden = false
        fillSourceOptions(sourceSelect, def.id)
        continue
      }
      if (f.type === 'points') {
        // v1.17.2：生成要点(可选) 动态行——初始 0 行，只显示「+」按钮；每点一次新增一行单行输入框（行尾删除按钮），多行依次堆叠
        const wrapP = el('div', 'field full expert-points-field')
        const labP = document.createElement('label')
        labP.className = 'expert-points-label'
        labP.textContent = f.label || '生成要点(可选)'
        wrapP.appendChild(labP)
        const pointsBox = el('div', 'expert-points')
        pointsBox.dataset.fieldKey = f.key
        pointsBox.dataset.pointsFor = String(def.id || '')
        const rows = el('div', 'ep-rows')
        pointsBox.appendChild(rows)
        const addBtn = el('button', 'ep-add', '+')
        addBtn.type = 'button'
        addBtn.id = `expert-points-add-${String(def.id || 'x')}`
        addBtn.title = '添加一条要点'
        addBtn.setAttribute('aria-label', '添加一条要点')
        const addPointRow = () => {
          const row = el('div', 'ep-row')
          const inp = document.createElement('input')
          inp.type = 'text'
          inp.className = 'ep-input'
          inp.maxLength = 200
          inp.placeholder = f.placeholder || '一行一条'
          inp.dataset.fieldKey = f.key
          inp.dataset.pointsInput = '1'
          const del = el('button', 'ep-row-del', '×')
          del.type = 'button'
          del.title = '删除此条要点'
          del.setAttribute('aria-label', '删除此条要点')
          del.addEventListener('click', () => { try { row.remove() } catch { rows.removeChild(row) } })
          row.appendChild(inp)
          row.appendChild(del)
          rows.appendChild(row)
          try { inp.focus() } catch {}
        }
        addBtn.addEventListener('click', addPointRow)
        pointsBox.appendChild(addBtn)
        wrapP.appendChild(pointsBox)
        form.appendChild(wrapP)
        continue
      }
      const wrap = el('div', `field${f.type === 'textarea' || f.full ? ' full' : ''}`)
      const ctrlId = `expert-f-${String(def.id || 'x')}-${String(f.key).replace(/[^\w-]/g, '')}-${idx++}`
      const lab = document.createElement('label')
      lab.htmlFor = ctrlId
      lab.textContent = `${f.label || f.key}${f.required ? ' *' : ''}`
      let ctrl
      if (f.type === 'select') {
        ctrl = document.createElement('select')
        for (const op of f.options || []) {
          const opt = document.createElement('option')
          if (Array.isArray(op)) {
            opt.value = String(op[0] === undefined || op[0] === null ? '' : op[0])
            opt.textContent = String(op[1] === undefined || op[1] === null ? op[0] : op[1])
          } else if (op && typeof op === 'object') {
            const v = op.value !== undefined ? op.value : (op.id !== undefined ? op.id : '')
            opt.value = String(v === undefined || v === null ? '' : v)
            opt.textContent = String(op.label !== undefined ? op.label : (op.text !== undefined ? op.text : v))
          } else {
            opt.value = String(op === undefined || op === null ? '' : op)
            opt.textContent = String(op === undefined || op === null ? '' : op)
          }
          ctrl.appendChild(opt)
        }
        if (f.value !== undefined && f.value !== null) ctrl.value = String(f.value)
        if (f.title) ctrl.title = f.title
      } else if (f.type === 'textarea') {
        ctrl = document.createElement('textarea')
        ctrl.maxLength = 4000
        ctrl.rows = 3
        if (f.placeholder) ctrl.placeholder = f.placeholder
      } else {
        ctrl = document.createElement('input')
        if (f.type && f.type !== 'text') ctrl.type = f.type
        else ctrl.type = 'text'
        ctrl.maxLength = 200
        if (f.placeholder) ctrl.placeholder = f.placeholder
      }
      ctrl.id = ctrlId
      ctrl.dataset.fieldKey = f.key
      wrap.appendChild(lab)
      wrap.appendChild(ctrl)
      form.appendChild(wrap)
    }
  }

  function collectExpertValues() {
    const scope = document.getElementById('expert-run') || document.getElementById('expert-form')
    const out = {}
    if (!scope) return out
    for (const ctrl of scope.querySelectorAll('[data-field-key]')) {
      const k = ctrl.dataset.fieldKey
      if (!k) continue
      if (ctrl.dataset && ctrl.dataset.pointsFor !== undefined) {
        // v1.17.2：动态要点行 → 按 DOM 顺序以换行拼回 outline 字符串（保持 core/expert.js 契约不变）
        const vals = Array.from(ctrl.querySelectorAll('.ep-input')).map((inp) => String(inp.value === undefined || inp.value === null ? '' : inp.value).trim()).filter(Boolean)
        if (vals.length) out[k] = vals.join('\n')
        continue
      }
      const v = String(ctrl.value === undefined || ctrl.value === null ? '' : ctrl.value).trim()
      if (v) out[k] = v
    }
    return out
  }

  async function fillSourceOptions(select, forExpert) {
    if (!select) return
    if (forExpert) select.dataset.forExpert = String(forExpert)
    let courseLogs = []
    let mediaLogs = []
    try {
      if (api && api.logs && typeof api.logs.list === 'function') {
        const r = await api.logs.list()
        courseLogs = (r && Array.isArray(r.logs)) ? r.logs : []
      }
    } catch {}
    try {
      if (api && api.media && typeof api.media.list === 'function') {
        const r = await api.media.list()
        mediaLogs = (r && Array.isArray(r.logs)) ? r.logs : []
      }
    } catch {}
    if (forExpert && select.dataset.forExpert !== String(forExpert)) return
    const courses = courseLogs.filter((l) => l && l.file)
    if (courses.length) {
      const g = document.createElement('optgroup')
      g.label = '课程日志（浏览器抓的网课）'
      for (const l of courses) {
        const opt = document.createElement('option')
        opt.value = l.file
        opt.textContent = (l.course ? `《${l.course}》· ` : '') + (l.title || '未命名') + (l.duration ? ` · ${l.duration}` : '')
        g.appendChild(opt)
      }
      select.appendChild(g)
    }
    const locals = mediaLogs.filter((m) => m && m.file)
    if (locals.length) {
      const g = document.createElement('optgroup')
      g.label = '本地转写（视频 / 录音 / 网址）'
      for (const m of locals) {
        const opt = document.createElement('option')
        opt.value = m.file
        opt.textContent = (m.title || '未命名') + (m.duration ? ` · ${m.duration}` : '')
        g.appendChild(opt)
      }
      select.appendChild(g)
    }
    // 附录D：已下载电子书也可作为专家素材来源
    try {
      if (api && api.books && typeof api.books.list === 'function') {
        const br = await api.books.list()
        const books = br && Array.isArray(br.books) ? br.books : []
        if (forExpert && select.dataset.forExpert !== String(forExpert)) return
        if (books.length) {
          const g = document.createElement('optgroup')
          g.label = '电子书（本地导入/书架）'
          for (const b of books) {
            if (!b || !b.key) continue
            const opt = document.createElement('option')
            opt.value = 'book:' + b.key
            const by = Array.isArray(b.authors) && b.authors.length ? ` · ${b.authors.join('、')}` : ''
            opt.textContent = '《' + (b.title || b.key) + '》' + by
            g.appendChild(opt)
          }
          select.appendChild(g)
        }
      }
    } catch {}
    if (select.childNodes.length <= 1) {
      select.title = '还没有可用的课程日志、本地转写或电子书。用底部「导入视频」导入视频、抓课程日志，或在「书籍检索」导入本地书。'
    }
    try { select.classList.toggle('is-empty', !select.value) } catch {}
  }

  function setExpertHint(text) {
    const hint = document.getElementById('expert-hint')
    if (!hint) return
    const t = String(text === undefined || text === null ? '' : text)
    if (t) {
      hint.textContent = t
      hint.hidden = false
      const isErr = /^(生成失败|错误|无法|拒绝)|失败[：:]|不可用|异常/.test(t) && !/正在/.test(t)
      hint.classList.toggle('is-error', isErr)
    } else {
      hint.textContent = ''
      hint.hidden = true
      hint.classList.remove('is-error')
    }
  }

  function markExpertInvalid(keys) {
    const want = new Set(Array.isArray(keys) ? keys : [])
    const form = document.getElementById('expert-form')
    if (form) {
      for (const field of form.querySelectorAll('.field')) {
        const ctrl = field.querySelector('[data-field-key]')
        const k = ctrl ? ctrl.dataset.fieldKey : ''
        field.classList.toggle('invalid', want.has(k))
      }
    }
    const src = document.getElementById('expert-source-select')
    if (src && src.dataset.fieldKey) src.classList.toggle('invalid', want.has(src.dataset.fieldKey))
  }

  async function suggestTopicBySource(source) {
    if (!source || !api || !api.expert || typeof api.expert.suggestTopic !== 'function') return ''
    try {
      const r = await api.expert.suggestTopic({ source })
      return r && r.ok && r.topic ? String(r.topic).trim() : ''
    } catch {
      return ''
    }
  }

  function expertCandidateTopic(values, source) {
    const pickFirst = (v) => {
      const s = String(v === undefined || v === null ? '' : v).trim()
      if (!s) return ''
      const part = s.split(/[\n，,。;；]/).map((x) => x.trim()).find(Boolean) || ''
      return part.slice(0, 30)
    }
    for (const k of ['scope', 'audience', 'outline']) {
      const t = pickFirst(values && values[k])
      if (t) return t
    }
    if (source) {
      const base = String(source).split(/[\\/]/).pop() || ''
      const noExt = base.replace(/\.[^.]+$/, '').replace(/^\d+[-_]/, '')
      const t = noExt.trim().slice(0, 30)
      if (t) return t
    }
    return ''
  }

  function setExpertGlobalBusy(busy, ownerName) {
    expertState.busy = !!busy
    expertState.busyExpertName = busy ? String(ownerName || '') : ''
    expertState.busyName = expertState.busyExpertName
    const stop = document.getElementById('btn-expert-stop')
    if (stop) {
      stop.hidden = !busy
      if (!busy) stop.disabled = false
    }
    // 生成按钮的真实 disabled / 文案 / title 统一由全局单通道锁维护
    applyGenLockUI()
  }

  async function runExpertTask() {
    const x = expertState.current
    if (!x) return
    // v1.17.2：未选择日志素材时不执行任何生成（不建任务、不调 AI、不写文件），报错指向未选择日志
    const srcSel = document.getElementById('expert-source-select')
    if (srcSel && !String(srcSel.value || '').trim()) {
      setExpertHint('未选择日志：请先在上方「素材来源」选择一篇课程日志后再生成')
      try { toast('未选择日志：请先选择一篇课程日志后再生成', { kind: 'warn' }) } catch {}
      return { ok: false, error: 'no-source-log' }
    }
    if (expertState.busy) {
      const who = expertState.busyExpertName || '另一个任务'
      setExpertHint(`「${who}」正在生成中，同一时间只能跑一条。等它完成或点「取消」后再试。`)
      return
    }
    const token = acquireGenLock(x.name || '学习工具', 'expert')
    if (token == null) {
      setExpertHint(genLockRejectText())
      return
    }
    const taskId = beginTask('expert', x.name || '学习工具', () => cancelExpertTask())
    try {
      return await runExpertTaskInner(x, token, taskId)
    } finally {
      endTask(taskId)
      // 正常/事件/取消收尾会释放 token；这里兜底处理“尚未开始运行就提前返回”的情况
      if (genLock.busy && genLock.token === token) {
        expertDiag('release-lock-fallback (no active run finalized)')
        releaseGenLock(token)
      }
    }
  }

  async function runExpertTaskInner(x, token, taskId) {
    const values = collectExpertValues()
    if (!values.topic) {
      let guess = ''
      if (values.source) {
        setExpertHint('未填主题，正在按选中的日志内容拟定…')
        guess = await suggestTopicBySource(values.source)
      }
      if (!guess) guess = expertCandidateTopic(values, values.source)
      if (!guess) {
        const need = (x.fields || []).filter((f) => f.required).map((f) => f.key)
        markExpertInvalid(need)
        if (!expertState.topicRetry) {
          expertState.topicRetry = true
          setExpertHint('未识别到主题输入。必填项已标红——再点一次「生成」，我会按你填的其它字段自动拟定主题后直接生成。')
        } else {
          expertState.topicRetry = false
          const firstReq = (x.fields || []).find((f) => f.required)
          setExpertHint(`还是没有可用的主题线索：请在「${firstReq ? firstReq.label : '主题'}」里写一句，或先选一份素材。`)
        }
        return
      }
      values.topic = guess
      const topicInput = document.querySelector('#expert-form [data-field-key="topic"]')
      if (topicInput) topicInput.value = guess
      markExpertInvalid([])
      setExpertHint(values.source
        ? `已按日志内容拟定主题：「${guess}」，本次按它生成（文件名也用它）。不满意可以改完再点生成。`
        : `已自动拟定主题：「${guess}」，本次按它生成。不满意可以改完再点生成。`)
    } else {
      expertState.topicRetry = false
      markExpertInvalid([])
      setExpertHint('')
    }

    const runId = 'ex-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    clearExpertWatchdog()
    expertActiveRun.runId = runId
    expertActiveRun.token = token
    expertActiveRun.taskId = taskId || ''
    expertActiveRun.owner = x.name || '学习工具'
    expertActiveRun.expertId = x.id
    expertActiveRun.startedAt = Date.now()
    expertActiveRun.lastEventAt = expertActiveRun.startedAt
    expertActiveRun.done = false
    expertActiveRun.result = null
    expertActiveRun.eventResult = null
    expertActiveRun.lastStage = ''
    expertActiveRun.lastStageText = ''
    expertActiveRun.stageBase = '正在准备…'
    expertState.runId = runId
    setExpertGlobalBusy(true, x.name)
    const stopBtn = document.getElementById('btn-expert-stop')
    const stage = document.getElementById('expert-stage')
    const res = document.getElementById('expert-result')
    const wrap = document.getElementById('expert-progress')
    const fill = document.getElementById('expert-progress-fill')
    const pctEl = document.getElementById('expert-progress-pct')
    if (stopBtn) { stopBtn.hidden = false; stopBtn.disabled = false }
    if (res) res.hidden = true
    expertState.resultFor = null
    const checksBox = document.getElementById('expert-checks')
    const outBox = document.getElementById('expert-out')
    if (checksBox) checksBox.textContent = ''
    if (outBox) outBox.textContent = ''
    if (stage) renderExpertStageText('正在准备…', 0)
    startExpertElapsedTimer()
    if (wrap) { wrap.hidden = false; wrap.dataset.pct = '0' }
    if (fill) { fill.style.transition = 'width 480ms cubic-bezier(.22,.61,.36,1)'; fill.style.width = '0%' }
    if (pctEl) pctEl.textContent = '0%'
    expertState.topicRetry = false
    markExpertInvalid([])
    expertDiag(`start runId=${runId} expertId=${x.id} owner=${x.name || ''}`)
    scheduleExpertWatchdog(runId)

    let r = null
    try {
      if (!api || !api.expert || typeof api.expert.run !== 'function') {
        throw new Error('专家生成服务未连接（缺少 api.expert.run）')
      }
      r = await api.expert.run({ expertId: x.id, values, runId })
    } catch (e) {
      r = { ok: false, error: String(e && e.message ? e.message : e), expertId: x.id, expertName: x.name }
    }
    const data = r && typeof r === 'object'
      ? { ...r, expertId: r.expertId || x.id, expertName: r.expertName || x.name }
      : { ok: false, error: 'no-response', expertId: x.id, expertName: x.name }
    finalizeExpertRun(runId, data, 'invoke')
    return data
  }
  window.runExpertTask = runExpertTask

  async function cancelExpertTask() {
    const id = expertActiveRun.runId || expertState.runId
    if (!id) return
    const stage = document.getElementById('expert-stage')
    const stopBtn = document.getElementById('btn-expert-stop')
    stopExpertElapsedTimer()
    expertActiveRun.stageBase = '正在取消…'
    if (stage) stage.textContent = '正在取消…'
    if (stopBtn) stopBtn.disabled = true
    expertDiag(`cancel request runId=${id}`)
    let ab = null
    try {
      if (api && api.expert && typeof api.expert.abort === 'function') {
        ab = await api.expert.abort({ runId: id })
      }
    } catch (e) {
      expertDiag('cancel abort-error ' + (e && e.message ? e.message : e))
    }
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && expertActiveRun.runId === id && !expertActiveRun.done) {
      await new Promise((r) => setTimeout(r, 100))
    }
    if (expertActiveRun.runId === id && !expertActiveRun.done) {
      const reason = ab && ab.aborted ? 'aborted' : 'aborted'
      finalizeExpertRun(id, {
        ok: false, error: reason, expertId: expertActiveRun.expertId, expertName: expertActiveRun.owner,
      }, 'cancel')
    }
  }
  window.cancelExpertTask = cancelExpertTask

  function renderExpertResult(r) {
    const res = document.getElementById('expert-result')
    if (!res) return
    const data = r && typeof r === 'object' ? r : { ok: false, error: 'no-response' }
    const currentId = expertState.current && expertState.current.id ? expertState.current.id : null
    const resultFor = data.expertId || currentId
    expertState.resultFor = resultFor
    res.hidden = resultFor !== currentId

    const checksBox = document.getElementById('expert-checks')
    if (checksBox) {
      checksBox.textContent = ''
      for (const c of Array.isArray(data.checks) ? data.checks : []) {
        if (!c) continue
        const tag = el('span', `expert-check ${c.ok ? 'ok' : 'bad'}`)
        tag.appendChild(iconSpan(c.ok ? 'check' : 'close', 12))
        tag.appendChild(document.createTextNode(' ' + String(c.label || c.key || '')))
        if (c.detail) tag.title = String(c.detail)
        checksBox.appendChild(tag)
      }
    }
    const out = document.getElementById('expert-out')
    if (!out) return
    out.textContent = ''

    if (!data.ok) {
      if (data.error === 'format-mismatch') {
        out.appendChild(el('div', 'expert-fmt-block', '这份内容做不成该格式'))
        if (data.formatReason) out.appendChild(el('div', 'expert-fmt-why', String(data.formatReason)))
        const rec = data.recommend && data.recommend.format ? data.recommend : null
        if (rec) {
          out.appendChild(el('div', 'expert-fmt-rec', '推荐改用：' + (rec.label || rec.format) + (rec.why ? '　' + rec.why : '')))
          const btn = el('button', 'btn primary', '改用' + (rec.label || rec.format) + '重新生成')
          btn.type = 'button'
          btn.addEventListener('click', () => {
            const sel = document.querySelector('#expert-form [data-field-key="format"]')
            if (!sel) return
            sel.value = String(rec.format)
            sel.dispatchEvent(new Event('change', { bubbles: true }))
            sel.focus()
          })
          out.appendChild(btn)
        }
        return
      }
      // 第103轮（§9）：开工前拒绝（material-unreadable / material-required / material-mismatch）展示后端完整说明
      const hardMsg = (data.error === 'material-unreadable' || data.error === 'material-required' || data.error === 'material-mismatch' || data.error === 'no-html' || data.error === 'no-source-log') && data.message ? String(data.message) : ''
      const msg = hardMsg || expertErrText(data.error)
      const line = el('span', null, '未产出文件：' + msg)
      if (String(data.error || '').length > msg.length) line.title = String(data.error)
      out.appendChild(line)
      return
    }

    const richKind = String(data.format || data.kind || '').toLowerCase()
    const isDeck = Boolean(RICH_KINDS[richKind])
    const kindText = isDeck
      ? ' · ' + RICH_KINDS[richKind] + (data.format === 'pptx' && data.pages ? ' · ' + data.pages + ' 页' : '')
      : ''
    out.appendChild(el('span', null,
      String(data.expertName || '') + kindText + ' · ' + ((Number(data.bytes) || 0) / 1024).toFixed(1) + ' KB · 自检' + (data.passed ? '全过' : '有未通过项')))
    if (data.formatNote) out.appendChild(el('div', 'expert-format-note', String(data.formatNote)))
    if (data.repaired && ((data.repaired.tags || 0) + (data.repaired.attrs || 0)) > 0) {
      const n = (Number(data.repaired.tags) || 0) + (Number(data.repaired.attrs) || 0)
      const rep = el('span', 'expert-repaired', '已自动修正 ' + n + ' 处标记粘连')
      rep.title = `模型输出的 HTML 里有 ${data.repaired.tags || 0} 处标签名粘连、${data.repaired.attrs || 0} 处属性粘连；不修的话整页样式会失效`
      out.appendChild(rep)
    }

    if (isDeck) {
      const openBtn = el('button', 'btn primary', '打开 ' + (richKind === 'pptx' ? 'PPTX' : (RICH_KINDS[richKind] || '文件')))
      openBtn.type = 'button'
      openBtn.addEventListener('click', async () => {
        try {
          if (!api || !api.expert || typeof api.expert.open !== 'function') throw new Error('not-openable')
          const rr = await api.expert.open({ path: data.path })
          if (!rr || !rr.ok) alert('打开失败：' + expertErrText(rr && rr.error))
        } catch (err) {
          alert('打开失败：' + expertErrText(err && err.message ? err.message : err))
        }
      })
      out.appendChild(openBtn)
      // 规格 5.7.3 / 5.8.4：PPTX 产物支持换配色重排（expert:retheme）
      if (richKind === 'pptx') {
        const reBtn = el('button', 'btn', '换配色重排')
        reBtn.type = 'button'
        reBtn.dataset.genBtn = 'retheme'
        reBtn.title = '按下一套配色重新排版这份演示文稿'
        reBtn.addEventListener('click', async () => {
          if (reBtn.disabled) return
          if (!api || !api.expert || typeof api.expert.retheme !== 'function') {
            alert('换配色服务未连接（expert:retheme）')
            return
          }
          const token = acquireGenLock('换配色重排', 'retheme')
          if (token == null) { toast(genLockRejectText(), { kind: 'warn' }); return }
          const taskId = beginTask('retheme', '换配色重排')
          const palettes = ['dark', 'light', 'academic', 'vivid']
          const cur = String(data.palette || 'dark')
          const next = palettes[(palettes.indexOf(cur) + 1 + palettes.length) % palettes.length]
          try {
            const rr = await api.expert.retheme({ path: data.path, spec: data.spec, palette: next, title: data.title })
            if (rr && rr.ok) {
              toast('已按「' + next + '」配色重排', { kind: 'ok' })
              renderExpertResult({ ...data, ...rr, expertId: rr.expertId || data.expertId, expertName: rr.expertName || data.expertName })
              try { void refreshExpertArchive() } catch {}
            } else {
              alert('重排失败：' + expertErrText(rr && rr.error))
            }
          } catch (err) {
            alert('重排失败：' + expertErrText(err && err.message ? err.message : err))
          } finally {
            endTask(taskId)
            releaseGenLock(token)
          }
        })
        out.appendChild(reBtn)
        applyGenLockUI()
      }
      if (data.outline && Array.isArray(data.outline.lines) && data.outline.lines.length) {
        const box = el('div', 'expert-outline')
        box.appendChild(el('div', 'expert-outline-head', '大纲 · ' + (data.outline.count || data.outline.lines.length) + ' 页'))
        for (const line of data.outline.lines) box.appendChild(el('div', 'expert-outline-row', String(line)))
        out.appendChild(box)
      }
    } else {
      // v1.17.2：统一为眼睛图标 + 「打开产物」，一律调用系统默认程序打开（HTML 也用本地默认浏览器，不再应用内预览）
      const openBtnMain = iconBtn('eye', '打开产物', {
        cls: 'icon-btn primary',
        tone: 'primary',
        onClick: async () => {
          try {
            if (!api || !api.expert || typeof api.expert.open !== 'function') throw new Error('not-openable')
            const rr = await api.expert.open({ path: data.path })
            if (!rr || !rr.ok) alert('打开失败：' + expertErrText(rr && rr.error))
          } catch (err) {
            alert('打开失败：' + expertErrText(err && err.message ? err.message : err))
          }
        },
      })
      out.appendChild(openBtnMain)
    }

    const locateBtn = iconBtn('folder-open', '在文件管理器中显示', {
      onClick: async () => {
        try {
          if (api && api.shell && typeof api.shell.showItem === 'function') {
            const rr = await api.shell.showItem(data.path)
            if (rr && rr.ok) return
          }
          const dir = String(data.path || '').replace(/[\\/][^\\/]*$/, '')
          if (dir) await openFolderSafely(dir, { label: '产物所在文件夹' })
        } catch {}
      },
    })
    out.appendChild(locateBtn)
  }

  function resetArchiveSelection(opts) {
    expertState.archiveToken = (expertState.archiveToken || 0) + 1
    expertState.archiveSelected = new Set()
    expertState.archiveBusy = false
    const panel = document.querySelector('#modal-expert .expert-archive')
    if (panel) panel.removeAttribute('aria-busy')
    const status = document.getElementById('expert-archive-status')
    if (status && !(opts && opts.keepStatus)) { status.hidden = true; status.textContent = '' }
    syncExpertArchiveHead()
  }

  function syncExpertArchiveHead() {
    const items = Array.isArray(expertState.archive) ? expertState.archive : []
    if (!(expertState.archiveSelected instanceof Set)) expertState.archiveSelected = new Set()
    const names = new Set(items.map((it) => it && it.name).filter(Boolean))
    for (const n of Array.from(expertState.archiveSelected)) if (!names.has(n)) expertState.archiveSelected.delete(n)
    const selectedCount = expertState.archiveSelected.size
    const count = document.getElementById('expert-archive-count')
    if (count) count.textContent = items.length ? `共 ${items.length} 项` : ''
    const all = document.getElementById('expert-archive-select-all')
    if (all) {
      all.disabled = !items.length || expertState.archiveBusy
      all.checked = items.length > 0 && selectedCount === items.length
      all.indeterminate = selectedCount > 0 && selectedCount < items.length
    }
    const del = document.getElementById('btn-expert-archive-delete')
    if (del) {
      del.disabled = selectedCount === 0 || expertState.archiveBusy
      del.setAttribute('aria-disabled', del.disabled ? 'true' : 'false')
    }
    const lbl = document.getElementById('expert-archive-delete-label')
    if (lbl) lbl.textContent = `删除所选（${selectedCount}）`
    const list = document.getElementById('expert-archive-list')
    if (list) {
      for (const cb of list.querySelectorAll('.expert-art-check')) {
        const nm = cb.dataset.name || ''
        cb.checked = expertState.archiveSelected.has(nm)
        cb.disabled = expertState.archiveBusy
      }
      for (const b of list.querySelectorAll('.expert-art-del')) b.disabled = expertState.archiveBusy
    }
  }

  async function deleteArchiveNames(names) {
    const list = Array.isArray(names) ? Array.from(new Set(names.filter((x) => typeof x === 'string' && x))) : []
    if (!list.length || expertState.archiveBusy) return
    const single = list.length === 1
    const okConfirm = window.confirm(single ? `将把「${list[0]}」移至系统回收站。是否继续？` : `将把选中的 ${list.length} 项已归档产物移至系统回收站。是否继续？`)
    if (!okConfirm) return
    expertState.archiveBusy = true
    const token = ++expertState.archiveToken
    const activeAtStart = expertState.activeSection
    const panel = document.querySelector('#modal-expert .expert-archive')
    if (panel) panel.setAttribute('aria-busy', 'true')
    const status = document.getElementById('expert-archive-status')
    if (status) { status.hidden = true; status.textContent = '' }
    syncExpertArchiveHead()
    let res = null
    try {
      if (!api || !api.expert || typeof api.expert.deleteArtifacts !== 'function') throw new Error('删除服务未连接')
      res = await api.expert.deleteArtifacts({ names: list })
    } catch (e) {
      res = { ok: false, error: String(e && e.message ? e.message : e) }
    }
    if (token !== expertState.archiveToken) return
    expertState.archiveBusy = false
    if (panel) panel.removeAttribute('aria-busy')
    const deleted = res && Array.isArray(res.deleted) ? res.deleted : []
    const missing = res && Array.isArray(res.missing) ? res.missing : []
    const failed = res && Array.isArray(res.failed) ? res.failed : []
    for (const n of deleted.concat(missing)) expertState.archiveSelected.delete(n)
    if (expertState.activeSection === activeAtStart) {
      try { await refreshExpertArchive() } catch {}
    }
    if (token !== expertState.archiveToken) return
    const warnings = res && Array.isArray(res.warnings) ? res.warnings : []
    const st = document.getElementById('expert-archive-status')
    const showStatus = (text) => { if (st) { st.textContent = text; st.hidden = !text } }
    if (res && res.ok && deleted.length) {
      const msg = `已移除 ${deleted.length} 项产物，可在系统回收站恢复`
      toast(msg, { kind: 'ok' })
      const extra = []
      if (missing.length) extra.push(`另有 ${missing.length} 项已不存在，列表已刷新`)
      if (warnings.includes('index-cleanup-failed')) extra.push('导出索引清理失败，请稍后在导出记录中检查')
      showStatus(extra.join('；'))
    } else if (res && res.ok && !deleted.length && missing.length) {
      const msg = `所选 ${missing.length} 项已不存在，列表已刷新`
      toast(msg)
      showStatus(msg)
    } else if (deleted.length && failed.length) {
      const msg = `已移除 ${deleted.length} 项，${failed.length} 项未能删除`
      toast(msg, { kind: 'warn' })
      showStatus(msg + '：' + failed.map((f) => `${f.name}（${f.error || '失败'}）`).join('；'))
    } else {
      const reason = res && (res.message || res.error) ? String(res.message || res.error) : (failed.length ? failed.map((f) => `${f.name}（${f.error || '失败'}）`).join('；') : '未知错误')
      const msg = `删除失败：${reason}`
      toast(msg, { kind: 'warn' })
      showStatus(msg)
    }
    syncExpertArchiveHead()
  }

  function buildExpertArtRow(it) {
    const row = el('div', 'expert-art')
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.className = 'expert-art-check'
    cb.dataset.name = String(it.name || '')
    cb.setAttribute('aria-label', `选择 ${it.name || ''}`)
    cb.checked = expertState.archiveSelected.has(String(it.name || ''))
    cb.disabled = expertState.archiveBusy
    cb.addEventListener('change', () => {
      const nm = String(it.name || '')
      if (cb.checked) expertState.archiveSelected.add(nm)
      else expertState.archiveSelected.delete(nm)
      syncExpertArchiveHead()
    })
    row.appendChild(cb)
    const name = el('span', 'expert-art-name')
    const kind = String(it.kind || 'html').toLowerCase()
    const isOffice = Object.prototype.hasOwnProperty.call(OFFICE_KINDS, kind)
    name.appendChild(iconSpan(isOffice ? OFFICE_KINDS[kind] : 'file', 13))
    const kb = ((Number(it.bytes !== undefined ? it.bytes : it.size) || 0) / 1024).toFixed(1)
    name.appendChild(el('span', null, ` ${it.name || ''} · ${kb} KB`))
    row.appendChild(name)

    const btns = el('div', 'expert-art-btns')
    // v1.17.2：归档列表所有产物统一为眼睛图标 + 「打开产物」，直接调用系统默认程序（不再区分 HTML 走应用内预览）
    const openBtn = iconBtn('eye', '打开产物', {
      cls: 'icon-btn sm',
      onClick: async () => {
        try {
          if (!api || !api.expert || typeof api.expert.open !== 'function') throw new Error('not-openable')
          const rr = await api.expert.open({ path: it.path })
          if (!rr || !rr.ok) alert('打开失败：' + expertErrText(rr && rr.error))
        } catch (err) {
          alert('打开失败：' + expertErrText(err && err.message ? err.message : err))
        }
      },
    })
    const locateBtn = iconBtn('map-pin', '定位产物文件', {
      cls: 'icon-btn sm',
      onClick: async () => {
        try {
          if (api && api.shell && typeof api.shell.showItem === 'function') {
            const rr = await api.shell.showItem(it.path)
            if (rr && rr.ok) return
          }
          const dir = String(it.path || '').replace(/[\\/][^\\/]*$/, '')
          if (dir) await openFolderSafely(dir, { label: '产物所在文件夹' })
        } catch {}
      },
    })
    btns.appendChild(openBtn)
    btns.appendChild(locateBtn)
    const delBtn = iconBtn('trash', '删除此产物', {
      cls: 'icon-btn sm danger expert-art-del',
      tip: '删除此产物',
      onClick: () => { void deleteArchiveNames([String(it.name || '')]) },
    })
    delBtn.setAttribute('aria-label', `删除此产物：${it.name || ''}`)
    delBtn.disabled = expertState.archiveBusy
    btns.appendChild(delBtn)
    row.appendChild(btns)
    return row
  }

  async function refreshExpertArchive() {
    const list = document.getElementById('expert-archive-list')
    if (!list) return
    list.textContent = ''
    const artFn = api && api.expert && (typeof api.expert.artifacts === 'function' ? api.expert.artifacts : (typeof api.expert.listArchive === 'function' ? api.expert.listArchive : null))
    if (!artFn) {
      list.appendChild(el('div', 'expert-empty', '产物目录服务未连接'))
      return
    }
    let r = null
    try {
      r = await artFn()
    } catch (err) {
      r = { ok: false, error: err && err.message ? err.message : String(err) }
    }
    if (!r || r.ok === false) {
      expertState.archive = []
      list.appendChild(el('div', 'expert-empty', '产物目录读取失败：' + ((r && r.error) || 'list-failed') + '（可能是权限问题或目录被占用）'))
      syncExpertArchiveHead()
      return
    }
    const rawItems = Array.isArray(r.items) ? r.items : (Array.isArray(r.artifacts) ? r.artifacts : [])
    const items = rawItems.slice().sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0))
    expertState.archive = items
    if (!items.length) {
      list.appendChild(el('div', 'expert-empty', '还没有产物。选一个专家，填主题，点「生成」。'))
      syncExpertArchiveHead()
      return
    }
    for (const it of items) list.appendChild(buildExpertArtRow(it))
    syncExpertArchiveHead()
  }

  window.__sbExpert = {
    state: expertState,
    defs: EXPERT_DEFS,
    selectExpert,
    renderExpertPick,
    refreshExpertArchive,
    setExpertGlobalBusy,
    runExpertTask,
    cancelExpertTask,
    renderExpertResult,
    collectExpertValues,
    markExpertInvalid,
    setExpertHint,
    expertErrText,
    expertStageText,
    expertStageProgress,
  }

  /* ---------- §1.9 课程复盘与三视图 ---------- */

  const OUTLINE_HINTS = {
    map: '',
    summary: '',
    advice: '',
  }
  const OUTLINE_BUILD_LABELS = { map: '生成导图', summary: '生成总结', advice: '生成建议' }

  let _outlineView = 'map'
  let _outlineViewGen = 0
  let _outlineShellReady = false
  let _lastReviewView = ''
  const _reviewPaneAnims = new Map()
  const REVIEW_VIEW_ORDER = ['map', 'summary', 'advice']

  function initOutlineShellOnce() {
    if (_outlineShellReady) return
    _outlineShellReady = true
    try { void ensureOutlinePromptVer() } catch {}
    const tabs = document.querySelectorAll('#review-tabs .rtab')
    for (const tab of tabs) {
      tab.addEventListener('click', () => switchView(tab.dataset.view))
    }
    const build = document.getElementById('btn-outline-build')
    if (build) {
      build.addEventListener('click', () => {
        if (_outlineView === 'map') {
          if (typeof window.buildOutline === 'function') {
            try {
              Promise.resolve(window.buildOutline(false)).catch((err) => console.error('[outline] 生成导图失败', err))
            } catch (err) { console.error('[outline] 生成导图失败', err) }
            return
          }
        } else if (typeof window.runReviewView === 'function') {
          try {
            Promise.resolve(window.runReviewView(_outlineView, false)).catch((err) => console.error('[outline] 生成视图失败', err))
          } catch (err) { console.error('[outline] 生成视图失败', err) }
          return
        }
        toast('复盘生成将在 B07 接入', { kind: 'warn' })
      })
    }
    switchView('map')
    try { initOutlineTools() } catch {}
  }

  function mountOutline() {
    initOutlineShellOnce()
    const trigger = document.getElementById('btn-outline')
    if (trigger && trigger.dataset.bound !== '1') {
      trigger.dataset.bound = '1'
      trigger.addEventListener('click', () => {
        const target = window.__outlineTargetView
        window.__outlineTargetView = ''
        openReviewInExpert(target || 'map')
      })
    }
    // 单壳后统一由 #btn-expert-close（data-close）关闭整个抽屉，不再保留第二个关闭入口
  }

  function switchView(view) {
    const v = view === 'summary' || view === 'advice' ? view : 'map'
    if (!isModalOpen('modal-expert')) { applyReviewView(v, {}); return }
    return switchExpertSection(v, { animate: true })
  }

  /* ---------- 复盘三视图：素材下拉 / 生成 / 渲染 ---------- */

  let _outlineBuilding = false
  let _outlineData = null
  let _reviewBusy = { summary: false, advice: false }
  let _reviewData = { summary: null, advice: null }
  let _reviewFile = { summary: '', advice: '' }
  let _reviewFromCache = { summary: false, advice: false }

  function fmtSec(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0))
    const m = Math.floor(n / 60)
    const s = n % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }

  function outlineErrText(code) {
    const c = String(code === undefined || code === null ? '' : code)
    const map = {
      'no-file': '未选择日志：请先选择一篇课程日志后再生成',
      'no-source-log': '未选择日志：请先在上方下拉框选择一篇课程日志后再生成',
      'bad-file': '只能选择本机课程日志或本地转写',
      'outside-notes': '只能读取本机课程日志目录里的文件',
      'log-not-found': '课程日志不存在或已被移动',
      'log-empty': '这份日志没有可用的正文内容',
      'ai-not-configured': '还没配置 AI 模型：请到设置里填接口地址与 Key',
      'offline-mode': '当前是「离线模式」，该视图不会调用模型；到设置里换成标准或创造模式再试',
      'no-valid-branches': '模型输出里没有可用的时间戳',
      'parse-failed': '模型输出解析失败，可以再点一次生成',
      'ai-failed': '模型调用失败：请检查网络、Key 与额度后重试',
      'canceled': '已取消本次生成',
      'aborted': '已取消本次生成',
      'sec-mismatch': '模型给出的时间戳都不在原文里，已拒绝；请再点一次生成',
      'empty-content': '模型这次没有给出有效内容，可以再点一次生成',
      'busy': '已有生成任务在运行，请稍候',
      'not-allowed': '这个文件不能生成复盘',
      'too-large': '日志文件过大，已拒绝读取',
    }
    if (map[c]) return map[c]
    if (/^接口返回 401|Unauthorized/i.test(c)) return 'API Key 无效或已过期：请到设置里重新填写'
    if (/^接口返回 429|rate.?limit/i.test(c)) return '请求太频繁，被服务商限流了：等一会儿再试'
    return c || '未知错误'
  }

  function setOutlineHint(text) {
    const hint = document.getElementById('outline-hint')
    if (!hint) return
    const t = String(text === undefined || text === null ? '' : text)
    hint.textContent = t
    // 第104轮补充：报错/失败类提示统一红字标注（生成失败、渲染失败、无法开工等），普通提示/进行中保持默认色
    const isErr = /^(生成失败|导图渲染失败|跳转失败|错误|无法)|失败[：:]|没有可用|不可用|异常|拒绝/.test(t) && !/正在/.test(t)
    hint.classList.toggle('is-error', isErr)
  }

  async function fillOutlineSources() {
    const sel = document.getElementById('outline-select')
    if (!sel) return
    const prev = sel.value
    let logs = []
    let media = []
    try {
      if (api && api.logs && typeof api.logs.list === 'function') {
        const r = await api.logs.list()
        logs = r && Array.isArray(r.logs) ? r.logs : []
      }
    } catch {}
    try {
      if (api && api.media && typeof api.media.list === 'function') {
        const r = await api.media.list()
        media = r && Array.isArray(r.logs) ? r.logs : []
      }
    } catch {}
    sel.textContent = ''
    _outlineSourceMeta = new Map()
    const auto = document.createElement('option')
    auto.value = ''
    // v1.17.2（按用户 03:05 修正）：未选择日志时下拉框显示「未选择日志」占位提示；未选日志时拦截生成并提示先选择日志
    auto.textContent = '未选择日志'
    sel.appendChild(auto)
    if (sel.dataset.emptyBound !== '1') { sel.dataset.emptyBound = '1'; sel.addEventListener('change', () => { try { sel.classList.toggle('is-empty', !sel.value) } catch {} }) }
    const courses = logs.filter((l) => l && l.file)
    for (const l of courses) {
      _outlineSourceMeta.set(l.file, {
        title: l.title || '', course: l.course || '', duration: l.duration || '',
        segments: Number(l.segments) || 0, time: l.time || '', mtime: Number(l.mtime) || 0,
      })
    }
    if (courses.length) {
      const g = document.createElement('optgroup')
      g.label = '课程日志'
      for (const l of courses) {
        const o = document.createElement('option')
        o.value = l.file
        o.textContent = (l.course ? `《${l.course}》· ` : '') + (l.title || '未命名') + (l.duration ? ` · ${l.duration}` : '')
        g.appendChild(o)
      }
      sel.appendChild(g)
    }
    const locals = media.filter((m) => m && m.file)
    for (const m of locals) {
      _outlineSourceMeta.set(m.file, {
        title: m.title || '', course: '', duration: m.duration || '',
        segments: Number(m.segments) || 0, time: '', mtime: Number(m.mtime) || 0,
      })
    }
    if (locals.length) {
      const g = document.createElement('optgroup')
      g.label = '本地转写'
      for (const m of locals) {
        const o = document.createElement('option')
        o.value = m.file
        o.textContent = (m.title || '未命名') + (m.duration ? ` · ${m.duration}` : '')
        g.appendChild(o)
      }
      sel.appendChild(g)
    }
    try { void ensureOutlinePromptVer() } catch {}
    const values = Array.from(sel.options).map((o) => o.value)
    if (prev && values.includes(prev)) sel.value = prev
    else sel.value = '' // v1.17.2：不再默认选中第一篇；未选择日志前保持空值，生成会被拦截
    try { sel.classList.toggle('is-empty', !sel.value) } catch {}
  }
  window.fillOutlineSources = fillOutlineSources

  let _raster = null
  let _domZoom = 1
  let _outlineFile = ''
  let _outlineToolsReady = false
  let _outlineSourceMeta = new Map()
  let _outlinePromptVerFetched = false
  let _outlinePromptVerPending = null
  let _meState = null
  let _drawChain = Promise.resolve()
  let _drawSeq = 0
  let _mapLoading = null
  let _mmZoom = 1
  let _domPan = { tx: 0, ty: 0 }
  let _pendingKeepView = null

  // 原版导图视口常量：2x 位图 + 受约束视口（逻辑 1:1 对应 k=0.5）
  const RASTER_MAX_SCALE = 2
  const RASTER_UNIT = 1 / RASTER_MAX_SCALE
  // 第113轮：用户要求缩放范围改为最小 10% / 最大 100%（按界面显示的 k 百分比）
  const RASTER_MIN_K = 0.1
  const RASTER_MAX_K = 1

  const OUTLINE_LOOKS = {
    none: '#1b1c1f',
    dark: '#1b1c1f',
    light: '#ffffff',
    paper: '#f0e7d0',
    blue: '#d4e4ff',
  }
  const BRANCH_COLORS = ['#4f8cff', '#8b5cf6', '#10b981', '#f59e0b', '#ef4444', '#06b6d4']

  function cleanTopic(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[。；;，,、\s]+$/g, '').trim()
  }

  function outlineBgInfo() {
    const sel = document.getElementById('outline-bg')
    const key = sel && sel.value ? sel.value : 'none'
    const bg = OUTLINE_LOOKS[key] || OUTLINE_LOOKS.none
    const r = parseInt(bg.slice(1, 3), 16) || 0
    const g = parseInt(bg.slice(3, 5), 16) || 0
    const b = parseInt(bg.slice(5, 7), 16) || 0
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    return { key, bg, light: lum > 140 }
  }

  function hashText(str) {
    let h = 5381
    const s = String(str || '')
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
    return h.toString(16)
  }

  function outlineSourceTag(file) {
    const m = _outlineSourceMeta.get(String(file || ''))
    if (!m) return 'nosrc'
    const mtime = Number(m.mtime) || 0
    const sig = hashText([m.title, m.course, m.duration, m.segments, m.time].join('|'))
    return mtime > 0 ? `m${Math.round(mtime)}h${sig}` : `h${sig}`
  }

  function ensureOutlinePromptVer() {
    if (_outlinePromptVerFetched) return Promise.resolve(Number(window.__outlinePromptVer) || 0)
    if (_outlinePromptVerPending) return _outlinePromptVerPending
    _outlinePromptVerPending = (async () => {
      try {
        if (api && api.outline && typeof api.outline.promptVer === 'function') {
          const r = await api.outline.promptVer()
          if (r && r.ok && r.promptVer !== undefined && r.promptVer !== null && Number.isFinite(Number(r.promptVer))) {
            window.__outlinePromptVer = Number(r.promptVer)
            _outlinePromptVerFetched = true
          }
        }
      } catch {}
      if (!Number.isFinite(Number(window.__outlinePromptVer))) window.__outlinePromptVer = 0
      return Number(window.__outlinePromptVer) || 0
    })().finally(() => { _outlinePromptVerPending = null })
    return _outlinePromptVerPending
  }

  function outlineCacheKey(file) {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : {}
    const look = document.getElementById('outline-bg') ? document.getElementById('outline-bg').value : 'none'
    const font = document.getElementById('outline-font') ? document.getElementById('outline-font').value : 'sans'
    const size = document.getElementById('outline-fontsize') ? document.getElementById('outline-fontsize').value : '13'
    const base = String(file || _outlineFile || '').split(/[\\/]/).pop() || ''
    const mode = s.aiMode === 'offline' || s.aiMode === 'creative' ? s.aiMode : 'standard'
    const ver = Number.isFinite(Number(window.__outlinePromptVer)) ? Number(window.__outlinePromptVer) : 0
    const theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
    const ext = `${extColorKey(s.extColor)}:${extFontKey(s.extFont)}:${extSizeKey(s.extFontSize)}`
    const src = outlineSourceTag(file || _outlineFile)
    return [
      // s27（v1.17.2）：节点文本左对齐 + 同分支末级要点按字数均值进一取整等宽 + 扩展要点星芒图标 UI，旧位图缓存自动重绘
      'v' + ver, 's27', mode, theme, String(s.model || '').trim().slice(0, 24), ext,
      look, font, size + 'px', src, base,
    ].join('__').replace(/[\\/:*?"<>|]/g, '_').slice(0, 170)
  }

  function outlineDtoSnapshotKey(file) {
    const s = state.settings && typeof state.settings === 'object' ? state.settings : {}
    const mode = s.aiMode === 'offline' || s.aiMode === 'creative' ? s.aiMode : 'standard'
    const base = String(file || _outlineFile || '').split(/[\\/]/).pop() || ''
    // v2：创造模式扩展内容修复后，旧快照（v1 / promptVer 旧 / 创造模式 ext=0）不再恢复
    return `sb.outline.dto.v2__${mode}__${String(s.model || '').trim().slice(0, 24)}__${base}`
  }

  function saveOutlineDtoSnapshot(file, data) {
    if (!file || !data || !Array.isArray(data.branches) || !data.branches.length) return
    try {
      const snap = {
        ok: true,
        title: data.title || '',
        duration: data.duration || '',
        promptVer: data.promptVer,
        branches: data.branches,
        dropped: data.dropped || 0,
        ext: data.ext || 0,
        creative: Boolean(data.creative),
        degraded: Boolean(data.degraded),
        offline: Boolean(data.offline),
        at: data.at || Date.now(),
      }
      localStorage.setItem(outlineDtoSnapshotKey(file), JSON.stringify(snap))
    } catch {}
  }

  function loadOutlineDtoSnapshot(file) {
    try {
      const raw = localStorage.getItem(outlineDtoSnapshotKey(file))
      if (!raw) return null
      const d = JSON.parse(raw)
      if (!d || !Array.isArray(d.branches) || !d.branches.length) return null
      // 旧 promptVer 或「创造模式但没有任何扩展要点」的旧快照不恢复，避免一直显示 ext=0 的旧导图
      const curVer = Number(window.__outlinePromptVer) || 0
      const snapVer = Number(d.promptVer) || 0
      if (curVer > 0 && snapVer > 0 && snapVer !== curVer) return null
      if (d.creative === true && !(Number(d.ext) > 0)) return null
      return d
    } catch { return null }
  }

  async function restoreOutlineData(file) {
    try {
      if (api && api.review && typeof api.review.get === 'function') {
        const r = await api.review.get({ file, kind: 'outline' })
        if (r && r.ok && r.hit && r.data && Array.isArray(r.data.branches) && r.data.branches.length) {
          const d = Object.assign({}, r.data, { ok: true })
          if (d.promptVer !== undefined && d.promptVer !== null && Number.isFinite(Number(d.promptVer))) {
            window.__outlinePromptVer = Number(d.promptVer)
            _outlinePromptVerFetched = true
          }
          return d
        }
      }
    } catch {}
    const snap = loadOutlineDtoSnapshot(file)
    if (snap) return snap
    const meta = _outlineSourceMeta.get(String(file || ''))
    const base = String(file || '').split(/[\\/]/).pop() || '知识导图'
    const title = (meta && meta.title) || base.replace(/\.[^.]+$/, '')
    return { ok: true, title, duration: (meta && meta.duration) || '', branches: [], cachedImg: true }
  }

  // 自动载入缓存位图（打开面板/选课/换肤时调用，绝不调模型）
  async function tryAutoLoadCachedMap(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    if (_outlineBuilding) return false
    const sel = document.getElementById('outline-select')
    const file = sel ? sel.value : ''
    const tree = document.getElementById('outline-tree')
    if (!file || !tree) return false
    const sameFile = _outlineFile === file
    const hasCanvas = !!tree.querySelector('.me-host, .omap-img, .mm-svg')
    if (!o.forceReload && sameFile && hasCanvas) {
      if (!o.silent && _outlineView === 'map') {
        if (_raster) setOutlineHint('已从缓存恢复知识导图')
        else if (_outlineData) {
          const n = Array.isArray(_outlineData.branches) ? _outlineData.branches.length : 0
          setOutlineHint('已生成 ' + n + ' 个主题' + (_outlineData.degraded ? ' · 离线草稿' : ''))
        }
      }
      return true
    }
    _outlineFile = file
    await ensureOutlinePromptVer()
    let hit = false
    try {
      if (api && api.outline && typeof api.outline.loadCacheImg === 'function') {
        const c = await api.outline.loadCacheImg({ key: outlineCacheKey(file) })
        if (c && c.ok && c.dataUrl) {
          _outlineData = await restoreOutlineData(file)
          const keep = _pendingKeepView
          _pendingKeepView = null
          mountRaster(c.dataUrl, 0, 0, keep)
          if (!o.silent && _outlineView === 'map') setOutlineHint('已从缓存恢复知识导图')
          hit = true
        }
      }
    } catch {}
    if (!hit && (o.clearOnMiss || (!sameFile && hasCanvas))) {
      clearOutlineTreeKeepLoading(tree)
      tree.appendChild(el('div', 'outline-empty', '还没有生成导图'))
      _outlineData = null
      _meState = null
      _raster = null
      const banner = document.getElementById('outline-src-banner')
      if (banner) { banner.textContent = ''; banner.hidden = true }
      if (!o.silent) setOutlineHint(OUTLINE_HINTS.map)
    }
    return hit
  }

  function clearOutlineTreeKeepLoading(tree) {
    const node = tree || document.getElementById('outline-tree')
    if (!node) return
    for (const ch of Array.from(node.children)) {
      if (ch.classList && ch.classList.contains('map-loading')) continue
      ch.remove()
    }
  }

  function showMapLoading(text) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return null
    clearMapLoading()
    const box = el('div', 'map-loading map-loading-solid')
    box.dataset.mapLoading = '1'
    let pg = null
    const label = text || '正在准备知识导图…'
    try {
      if (window.SBLoading && typeof window.SBLoading.buildSkeleton === 'function') {
        const sk = el('div', 'map-loading-skel')
        sk.appendChild(window.SBLoading.buildSkeleton({ rows: 3, title: true }))
        box.appendChild(sk)
      } else {
        box.appendChild(el('div', 'map-loading-ring'))
      }
      if (window.SBLoading && typeof window.SBLoading.SmoothProgress === 'function') {
        pg = new window.SBLoading.SmoothProgress({ label, showPct: true })
        box.appendChild(pg.el)
      }
      box.appendChild(el('div', 'map-loading-text', label))
    } catch {
      box.appendChild(el('div', 'map-loading-ring'))
      box.appendChild(el('div', 'map-loading-text', label))
    }
    tree.classList.add('map-generating')
    tree.appendChild(box)
    _mapLoading = { box, pg }
    try { if (pg) pg.setProgress(12) } catch {}
    return _mapLoading
  }

  function setMapLoadingProgress(pct, label) {
    if (!_mapLoading) return
    try {
      if (_mapLoading.pg) {
        _mapLoading.pg.setProgress(pct)
        if (label) _mapLoading.pg.setLabel(label)
      }
    } catch {}
    if (label) {
      const t = _mapLoading.box ? _mapLoading.box.querySelector('.map-loading-text') : null
      if (t) t.textContent = label
    }
  }

  function clearMapLoading() {
    const tree = document.getElementById('outline-tree')
    if (tree) tree.classList.remove('map-generating')
    if (!_mapLoading) return
    const cur = _mapLoading
    _mapLoading = null
    try { if (cur.pg) { cur.pg.destroy(); cur.pg = null } } catch {}
    try { if (cur.box && cur.box.parentNode) cur.box.parentNode.removeChild(cur.box) } catch {}
  }

  function waitMeReady(ms) {
    const limit = Number(ms) || 3000
    return new Promise((resolve) => {
      const t0 = Date.now()
      const tick = () => {
        if (window.MindElixir && window.__meReady) { resolve(true); return }
        if (window.__meError || Date.now() - t0 > limit) { resolve(false); return }
        setTimeout(tick, 80)
      }
      tick()
    })
  }

  function rasterZoomLabel(k) {
    const pct = Math.max(0, (Number(k) || 0) * 100)
    if (pct < 10) return pct.toFixed(1) + '%'
    return Math.round(pct) + '%'
  }

  // 唯一真值坐标系：tx/ty 是图片左上角相对画布左上角的偏移
  function rasterLayout() {
    const r = _raster
    if (!r) return null
    const cw = r.map.clientWidth || 0
    const ch = r.map.clientHeight || 0
    const ww = r.nw * r.k
    const hh = r.nh * r.k
    if (!cw || !ch || !r.nw || !r.nh) {
      return { cw, ch, ww, hh, minTx: 0, maxTx: 0, minTy: 0, maxTy: 0, canPan: false, measurable: false }
    }
    const minTx = ww <= cw ? (cw - ww) / 2 : cw - ww
    const maxTx = ww <= cw ? (cw - ww) / 2 : 0
    const minTy = hh <= ch ? (ch - hh) / 2 : ch - hh
    const maxTy = hh <= ch ? (ch - hh) / 2 : 0
    return {
      cw, ch, ww, hh, minTx, maxTx, minTy, maxTy,
      canPan: ww > cw + 0.5 || hh > ch + 0.5,
      measurable: true,
    }
  }

  function clampRaster() {
    const r = _raster
    if (!r) return
    const L = rasterLayout()
    if (!L || !L.measurable) return
    r.tx = Math.min(L.maxTx, Math.max(L.minTx, r.tx))
    r.ty = Math.min(L.maxTy, Math.max(L.minTy, r.ty))
  }

  function applyRaster() {
    const r = _raster
    if (!r) return
    const L = rasterLayout()
    if (!L) return
    if (!L.measurable) r.needsFit = true
    r.img.style.width = Math.round(r.nw * r.k) + 'px'
    r.img.style.height = Math.round(r.nh * r.k) + 'px'
    r.img.style.transform = `translate3d(${Math.round(r.tx)}px, ${Math.round(r.ty)}px, 0)`
    const zv = document.getElementById('zoom-val')
    if (zv) zv.textContent = rasterZoomLabel(r.k)
    r.map.style.cursor = L.canPan ? 'grab' : 'default'
    const gesture = document.getElementById('outline-gesture')
    if (gesture) {
      gesture.textContent = L.canPan
        ? '画布操作：滚轮缩放 · 左键拖动画布（中键或按住空格拖同样可平移） · 双击切换适屏／实际大小'
        : '整图已完整显示 · 滚轮或点「＋」放大后可拖动查看细节 · 双击切换适屏／实际大小'
    }
  }

  function rasterComputeFitK() {
    const r = _raster
    if (!r) return RASTER_MIN_K
    const L = rasterLayout()
    if (!L || !L.measurable || !r.nw || !r.nh) return RASTER_MIN_K
    return Math.max(RASTER_MIN_K, Math.min(RASTER_MAX_K, L.cw / r.nw, L.ch / r.nh))
  }

  function rasterZoom(k2, cx, cy) {
    const r = _raster
    if (!r) return
    // 用户主动缩放/点击适宽时中断正在进行的适宽展开动画，避免动画把缩放拉回旧目标
    try { outlineFitCancel() } catch {}
    const L = rasterLayout()
    if (!L || !L.measurable) return
    const k = Math.min(RASTER_MAX_K, Math.max(RASTER_MIN_K, Number(k2) || r.k))
    if (Math.abs(k - r.k) < 1e-4) return
    const rect = r.map.getBoundingClientRect()
    const ox = rect.left + (r.map.clientLeft || 0)
    const oy = rect.top + (r.map.clientTop || 0)
    const ax = typeof cx === 'number' && Number.isFinite(cx) ? cx - ox : L.cw / 2
    const ay = typeof cy === 'number' && Number.isFinite(cy) ? cy - oy : L.ch / 2
    const ux = (ax - r.tx) / r.k
    const uy = (ay - r.ty) / r.k
    r.k = k
    r.tx = ax - ux * k
    r.ty = ay - uy * k
    clampRaster()
    applyRaster()
  }

  function rasterFit() {
    const r = _raster
    if (!r) return
    try { outlineFitCancel() } catch {}
    r.fitK = rasterComputeFitK()
    rasterZoom(r.fitK)
  }

  // 第113轮：首次展示（无 keepView）时把中心主题节点放到画布正中，而不是位图左上角
  function rasterCenterOnRoot(r) {
    const L = rasterLayout()
    if (!r || !L || !L.measurable) return
    const c = r.rootCenter && Number.isFinite(Number(r.rootCenter.rx)) && Number.isFinite(Number(r.rootCenter.ry))
      ? r.rootCenter
      : { rx: 0.5, ry: 0.5 }
    const rx = Math.max(0, Math.min(1, Number(c.rx)))
    const ry = Math.max(0, Math.min(1, Number(c.ry)))
    r.tx = L.cw / 2 - rx * L.ww
    r.ty = L.ch / 2 - ry * L.hh
    clampRaster()
  }

  // v1.17.2：「适应画布宽度」原位丝滑展开——rAF 插值缩放（约 320ms easeOutCubic），以当前视口中心为锚点把图像平滑过渡到适应画布宽度的目标缩放/位置。
  // 位图模式：动画直接改 _raster.k/tx/ty 并 applyRaster；DOM/markmap 兜底模式：按当前值插值 setOutlineZoom。可被用户后续缩放/拖拽/重新渲染中断（每次调用递增 token）。
  let _outlineFitAnim = { token: 0, raf: 0 }
  function outlineFitCancel() {
    _outlineFitAnim.token++
    if (_outlineFitAnim.raf) { try { cancelAnimationFrame(_outlineFitAnim.raf) } catch {} _outlineFitAnim.raf = 0 }
    // 动画中途被用户操作打断：还原位图 transform-origin，后续 applyRaster 会重写宽高与 transform
    try { if (_raster && _raster.img) _raster.img.style.transformOrigin = '' } catch {}
  }
  function animateOutlineFit(durationMs) {
    outlineFitCancel()
    const token = _outlineFitAnim.token
    const dur = Math.max(0, Number(durationMs) || 320)
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const ease = (t) => 1 - Math.pow(1 - t, 3)
    if (_raster) {
      const r = _raster
      const L = rasterLayout()
      if (!L || !L.measurable) { rasterFit(); return }
      r.fitK = rasterComputeFitK()
      const targetK = r.fitK
      if (reduce || dur === 0) { rasterFit(); return }
      const fromK = r.k, fromTx = r.tx, fromTy = r.ty
      const ax = L.cw / 2, ay = L.ch / 2
      const ux = (ax - fromTx) / fromK, uy = (ay - fromTy) / fromK
      let targetTx = ax - ux * targetK, targetTy = ay - uy * targetK
      // 目标位置按目标缩放夹取到合法平移范围
      const ww = r.nw * targetK, hh = r.nh * targetK
      const minTx = ww <= L.cw ? (L.cw - ww) / 2 : L.cw - ww, maxTx = ww <= L.cw ? (L.cw - ww) / 2 : 0
      const minTy = hh <= L.ch ? (L.ch - hh) / 2 : L.ch - hh, maxTy = hh <= L.ch ? (L.ch - hh) / 2 : 0
      targetTx = Math.min(maxTx, Math.max(minTx, targetTx)); targetTy = Math.min(maxTy, Math.max(minTy, targetTy))
      // 原位展开动画：动画期间固定位图基准尺寸（起始缩放），只用 transform(translate + scale) 插值——只走合成层，不逐帧改宽高触发大图重排，保证丝滑
      r.img.style.width = Math.round(r.nw * fromK) + 'px'
      r.img.style.height = Math.round(r.nh * fromK) + 'px'
      r.img.style.transformOrigin = '0 0'
      const t0 = performance.now()
      const zvEl = document.getElementById('zoom-val')
      const step = (now) => {
        if (_outlineFitAnim.token !== token || _raster !== r) return
        const t = Math.min(1, Math.max(0, (now - t0) / dur))
        const e2 = ease(t)
        const k = fromK + (targetK - fromK) * e2
        const tx = fromTx + (targetTx - fromTx) * e2
        const ty = fromTy + (targetTy - fromTy) * e2
        r.k = k; r.tx = tx; r.ty = ty
        r.img.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${k / fromK})`
        if (zvEl) zvEl.textContent = rasterZoomLabel(k)
        if (t < 1) _outlineFitAnim.raf = requestAnimationFrame(step)
        else { _outlineFitAnim.raf = 0; r.img.style.transformOrigin = ''; r.k = targetK; r.tx = targetTx; r.ty = targetTy; clampRaster(); applyRaster() }
      }
      _outlineFitAnim.raf = requestAnimationFrame(step)
      return
    }
    const tree = document.getElementById('outline-tree')
    if (tree && tree.querySelector('.mm-svg')) {
      const from = Number(_mmZoom) || 1
      if (reduce || dur === 0) { resetDomPan(); setOutlineZoom(1); return }
      const t0 = performance.now()
      const step = (now) => {
        if (_outlineFitAnim.token !== token) return
        const t = Math.min(1, Math.max(0, (now - t0) / dur))
        setOutlineZoom(from + (1 - from) * ease(t))
        if (t < 1) _outlineFitAnim.raf = requestAnimationFrame(step)
        else { _outlineFitAnim.raf = 0; resetDomPan(); setOutlineZoom(1) }
      }
      _outlineFitAnim.raf = requestAnimationFrame(step)
      return
    }
    const from = Number(_domZoom) || 1
    const target = fitMindElixirZoom()
    if (reduce || dur === 0) { resetDomPan(); setOutlineZoom(target); return }
    const t0 = performance.now()
    const step = (now) => {
      if (_outlineFitAnim.token !== token) return
      const t = Math.min(1, Math.max(0, (now - t0) / dur))
      setOutlineZoom(from + (target - from) * ease(t))
      if (t < 1) _outlineFitAnim.raf = requestAnimationFrame(step)
      else { _outlineFitAnim.raf = 0; setOutlineZoom(target) }
    }
    _outlineFitAnim.raf = requestAnimationFrame(step)
  }

  function mountRaster(dataUrl, w, h, keepView, rootCenter) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return false
    clearOutlineTreeKeepLoading(tree)
    const look = outlineBgInfo()
    const map = el('div', 'omap omap-raster')
    map.style.background = look.bg
    const world = el('div', 'omap-world')
    const img = el('img', 'omap-img')
    img.alt = '知识导图'
    img.draggable = false
    img.src = dataUrl
    world.appendChild(img)
    map.appendChild(world)
    tree.appendChild(map)
    _raster = {
      img, world, map,
      k: RASTER_UNIT, tx: 0, ty: 0,
      fitK: RASTER_UNIT,
      nw: Number(w) || 0,
      nh: Number(h) || 0,
      needsFit: false,
      keepView: keepView && typeof keepView === 'object' ? keepView : null,
      rootCenter: rootCenter && Number.isFinite(Number(rootCenter.rx)) && Number.isFinite(Number(rootCenter.ry))
        ? { rx: Number(rootCenter.rx), ry: Number(rootCenter.ry) }
        : { rx: 0.5, ry: 0.5 },
    }
    _meState = null
    _domPan = { tx: 0, ty: 0 }
    const r = _raster
    r.refit = () => {
      const cur = _raster
      if (!cur) return
      try { outlineFitCancel() } catch {}
      const L = rasterLayout()
      if (!L || !L.measurable) { cur.needsFit = true; return }
      if (!cur.nw) cur.nw = img.naturalWidth || 1200
      if (!cur.nh) cur.nh = img.naturalHeight || 700
      cur.fitK = rasterComputeFitK()
      if (cur.keepView) {
        const kv = cur.keepView
        cur.keepView = null
        cur.k = Math.min(RASTER_MAX_K, Math.max(RASTER_MIN_K, Number(kv.k) || RASTER_UNIT))
        cur.tx = Number(kv.tx) || 0
        cur.ty = Number(kv.ty) || 0
        cur.needsFit = false
      } else if (cur.needsFit) {
        cur.k = RASTER_UNIT
        rasterCenterOnRoot(cur)
        cur.needsFit = false
      }
      clampRaster()
      applyRaster()
    }
    r.fit = rasterFit
    const onReady = () => {
      const cur = _raster
      if (!cur || cur !== r) return
      r.nw = img.naturalWidth || r.nw || 1200
      r.nh = img.naturalHeight || r.nh || 700
      const L = rasterLayout()
      if (!L || !L.measurable) {
        r.k = RASTER_UNIT
        r.needsFit = true
        applyRaster()
        return
      }
      r.fitK = rasterComputeFitK()
      if (r.keepView) {
        const kv = r.keepView
        r.keepView = null
        r.k = Math.min(RASTER_MAX_K, Math.max(RASTER_MIN_K, Number(kv.k) || RASTER_UNIT))
        r.tx = Number(kv.tx) || 0
        r.ty = Number(kv.ty) || 0
      } else {
        // 初始逻辑 1:1（k=0.5），并把中心主题节点放到视口正中（此前大图会停在位图左上角，看不到中心主题）
        r.k = RASTER_UNIT
        rasterCenterOnRoot(r)
      }
      r.needsFit = false
      clampRaster()
      applyRaster()
    }
    if (img.complete && img.naturalWidth > 0) onReady()
    else {
      img.addEventListener('load', onReady, { once: true })
      img.addEventListener('error', () => {
        const t = document.getElementById('outline-tree')
        if (t) { t.textContent = ''; t.appendChild(el('div', 'outline-empty', '导图位图加载失败')) }
      }, { once: true })
    }
    // 容器此刻可能不可见（宽高为 0）：等一帧后重新量取
    requestAnimationFrame(() => { if (_raster === r) r.refit() })
    return true
  }

  function setOutlineZoom(k) {
    if (_raster) {
      rasterZoom(Number(k) || _raster.k)
      return
    }
    const next = Math.max(RASTER_MIN_K, Math.min(RASTER_MAX_K, Number(k) || 1))
    const tree = document.getElementById('outline-tree')
    const mmSvg = tree && tree.querySelector('.mm-svg')
    if (mmSvg) {
      _mmZoom = next
      mmSvg.style.width = `${(next * 100).toFixed(1)}%`
      mmSvg.style.height = 'auto'
      applyDomPan()
      const zv = document.getElementById('zoom-val')
      if (zv) zv.textContent = rasterZoomLabel(next)
      return
    }
    const host = tree && tree.querySelector('.me-host')
    if (host) {
      _domZoom = next
      host.style.zoom = String(next)
      applyDomPan()
    }
    const zv = document.getElementById('zoom-val')
    if (zv) zv.textContent = rasterZoomLabel(next)
  }

  function fitMindElixirZoom() {
    const tree = document.getElementById('outline-tree')
    const wrap = tree && tree.querySelector('.omap.me-wrap')
    if (!wrap) return 1
    const wr = wrap.getBoundingClientRect()
    const host = wrap.querySelector('.me-host') || wrap.firstElementChild
    if (!host) return 1
    const cw = host.scrollWidth || host.getBoundingClientRect().width || 0
    const ch = host.scrollHeight || host.getBoundingClientRect().height || 0
    if (!cw || !ch || !wr.width || !wr.height) return 1
    return Math.max(RASTER_MIN_K, Math.min(RASTER_MAX_K, wr.width / cw, wr.height / ch))
  }

  function clampDomPan(tx, ty) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return { tx: 0, ty: 0 }
    const wrap = tree.querySelector('.omap.me-wrap')
    if (!wrap) return { tx: 0, ty: 0 }
    const wr = wrap.getBoundingClientRect()
    const host = wrap.querySelector('.me-host')
    const world = wrap.querySelector('.omap-world')
    let cw = 0
    let ch = 0
    if (host) {
      cw = (host.scrollWidth || 0) * (_domZoom || 1)
      ch = (host.scrollHeight || 0) * (_domZoom || 1)
    } else if (world) {
      cw = world.scrollWidth || world.getBoundingClientRect().width || 0
      ch = world.scrollHeight || world.getBoundingClientRect().height || 0
    }
    const maxX = Math.max(0, cw - (wr.width || 0))
    const maxY = Math.max(0, ch - (wr.height || 0))
    return {
      tx: Math.min(0, Math.max(-maxX, Number(tx) || 0)),
      ty: Math.min(0, Math.max(-maxY, Number(ty) || 0)),
    }
  }

  function resetDomPan() {
    _domPan = { tx: 0, ty: 0 }
    applyDomPan()
  }

  function applyDomPan() {
    const tree = document.getElementById('outline-tree')
    if (!tree) return
    const clamped = clampDomPan(_domPan.tx, _domPan.ty)
    _domPan = clamped
    const tr = (clamped.tx || clamped.ty) ? `translate(${Math.round(clamped.tx)}px, ${Math.round(clamped.ty)}px)` : ''
    const host = tree.querySelector('.me-host')
    if (host) host.style.transform = tr
    const world = tree.querySelector('.mm-wrap .omap-world')
    if (world) world.style.transform = tr
  }

  // v1.17.2：扩展要点图标 UI（用 lucide sparkles 星芒图标标明这是 AI 扩展内容，取代原「创 」文字前缀）
  const EXT_BADGE_SVG = '<svg class="ext-badge-svg" xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/></svg>'
  function escapeHtmlText(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  // 节点内容渲染器（MindElixir markdown 回调）：扩展节点 = 星芒图标 + 文本；其它节点 = 纯文本转义
  function mindNodeHtml(topic, node) {
    const txt = escapeHtmlText(topic === undefined || topic === null ? '' : topic)
    if (node && node.isExt) return '<span class="ext-badge" aria-label="扩展要点" title="AI 扩展要点">' + EXT_BADGE_SVG + '</span><span class="ext-text">' + txt + '</span>'
    return txt
  }

  // 纯函数：一组末级要点的显示文本 → 字数均值进一取整（Array.from 按 Unicode 码点计，中文/英文/数字/空格各算 1 字）
  function computeLeafBoxChars(texts) {
    const arr = Array.isArray(texts) ? texts : []
    const lens = []
    for (const t of arr) {
      const s = String(t === undefined || t === null ? '' : t)
      if (!s.length) continue
      lens.push(Array.from(s).length)
    }
    if (!lens.length) return 0
    const sum = lens.reduce((a, b) => a + b, 0)
    return Math.ceil(sum / lens.length)
  }

  function buildMindElixirData(data) {
    const C = window.MeConst || {}
    const look = outlineBgInfo()
    const light = look.light
    const sizeEl = document.getElementById('outline-fontsize')
    const basePx = Math.max(10, Math.min(40, Number(sizeEl && sizeEl.value) || 13))
    const fontEl = document.getElementById('outline-font')
    const fontKey = (fontEl && fontEl.value) || 'sans'
    const stacks = {
      sans: '"Microsoft YaHei", "PingFang SC", sans-serif',
      serif: 'SimSun, "Songti SC", serif',
      kai: 'KaiTi, "Kaiti SC", STKaiti, serif',
    }
    const baseFont = stacks[fontKey] || stacks.sans
    // 第113轮：节点最大宽度随字号同步放宽（默认 13px 对应 280px）。40px 时仍锁 280px 会让文字只能逐字竖排、导图只长高不横向展开。
    const fontScale = Math.max(0.6, basePx / 13)
    const baseMaxWidth = Math.max(200, Math.round(280 * fontScale))
    const rootFontPx = Math.max(15, Math.round(basePx * 1.15))
    // 第104轮补充（用户要求）：只去掉末级（叶子）文本框的填充与边框；根节点（总主题）和一级分支保留原来的填充/边框。
    // 总主题（根节点）文本保持不换行，单行完整显示。
    const rootStyle = {
      background: light ? '#3f5bd8' : '#4f6bf0',
      color: '#ffffff',
      border: 'none',
      borderRadius: '10px',
      padding: '8px 14px',
      fontSize: `${rootFontPx}px`,
      fontWeight: '500',
      maxWidth: 'none',
      whiteSpace: 'nowrap',
      wordBreak: 'normal',
      overflowWrap: 'normal',
      textAlign: 'left',
    }
    // 次级（一级分支）节点：背景色与该分支连线颜色 branchColor 一致（实色填充 + 同色边框保留），文字按底色亮度选深/浅保证可读
    const branchStyleFor = (branchColor) => {
      const hex = String(branchColor || '').replace('#', '')
      const r = parseInt(hex.slice(0, 2), 16) || 0
      const g = parseInt(hex.slice(2, 4), 16) || 0
      const b = parseInt(hex.slice(4, 6), 16) || 0
      const lum = 0.299 * r + 0.587 * g + 0.114 * b
      const text = lum > 170 ? '#1f2937' : '#ffffff'
      return {
        background: branchColor,
        color: text,
        border: `1px solid ${branchColor}`,
        borderRadius: '8px',
        padding: '6px 10px',
        fontFamily: baseFont,
        fontSize: `${basePx}px`,
        lineHeight: '1.55',
        maxWidth: `${baseMaxWidth}px`,
        whiteSpace: 'normal',
        wordBreak: 'break-word',
        overflowWrap: 'anywhere',
        textAlign: 'left',
      }
    }
    // 末级节点：文本框透明背景 + 透明边框（只显示文字，壁纸背景直接透出）
    const leafStyle = {
      background: 'transparent',
      color: light ? '#1f2937' : '#d6dae1',
      border: '1px solid transparent',
      borderRadius: '6px',
      padding: '4px 8px',
      fontFamily: baseFont,
      fontSize: `${basePx}px`,
      lineHeight: '1.55',
      maxWidth: `${baseMaxWidth}px`,
      whiteSpace: 'normal',
      wordBreak: 'break-word',
      overflowWrap: 'anywhere',
      textAlign: 'left',
    }
    // 扩展要点字号/字体必须在建树阶段就写入节点内联样式，让 MindElixir 首次布局按真实尺寸测量；
    // 否则布局完成后再套用更大字号/不同字体会换行错位，连线穿过文字。
    const docCss = getComputedStyle(document.documentElement)
    const extScale = Number(docCss.getPropertyValue('--ext-font-scale')) || 1
    const extFont = docCss.getPropertyValue('--ext-font-family').trim() || baseFont
    const extColor = docCss.getPropertyValue('--ext-color').trim() || 'var(--accent-text)'
    const extNodeStyle = {
      ...leafStyle,
      color: extColor,
      background: 'transparent',
      fontFamily: extFont,
      fontSize: `${Math.round(basePx * extScale * 100) / 100}px`,
      lineHeight: '1.55',
      // 字号放大后同步放宽最大宽度，避免长句被挤成「最后一个字单独一行」
      maxWidth: `${Math.round(baseMaxWidth * Math.max(1, extScale))}px`,
      textAlign: 'left',
    }
    const branches = Array.isArray(data && data.branches) ? data.branches : []
    const secMap = {}
    // v1.17.2（用户规格）：末分支文本框长度 = 同分支全部末级要点字数（中文/英文/数字/空格各算 1）的算术平均，进一法取整；
    // 同分支所有末级文本框统一固定宽度 = 字数 × 字号px + 左右内边距，使末分支线水平段等长。
    const leafPadX = 16 // 末级节点 padding 4px 8px → 左右共 16px
    const children = branches.map((b, i) => {
      const direction = i % 2 === 1 ? (C.LEFT || 'left') : (C.RIGHT || 'right')
      const branchColor = BRANCH_COLORS[i % BRANCH_COLORS.length]
      const points = Array.isArray(b && b.points) ? b.points : []
      // v1.17.2（用户 03:05 修正）：扩展内容不再用「创 」文字前缀，改由图标 UI 标明（见 EXT_BADGE_SVG / markdown 渲染）；扩展内容与主内容同一套排版限制（左对齐/同宽/同内边距/同公式）
      const kidTopics = points.map((p) => cleanTopic(String((p && p.text) || '').replace(/[\[(（【]\s*\d{1,3}:\d{2}\s*[\])）】]/g, '')))
      const leafChars = computeLeafBoxChars(kidTopics)
      const boxPx = leafChars > 0 ? Math.round(leafChars * basePx + leafPadX) : baseMaxWidth
      const leafBoxStyle = Object.assign({}, leafStyle, { width: `${boxPx}px`, minWidth: `${boxPx}px`, maxWidth: `${boxPx}px`, boxSizing: 'border-box', flex: 'none' })
      const extBoxStyle = Object.assign({}, extNodeStyle, { width: `${boxPx}px`, minWidth: `${boxPx}px`, maxWidth: `${boxPx}px`, boxSizing: 'border-box', flex: 'none' })
      const kids = points.map((p, j) => {
        const id = 'p' + i + '_' + j
        const secNum = Number(p && p.sec)
        if (p && p.sec !== undefined && p.sec !== null && Number.isFinite(secNum)) secMap[id] = secNum
        return {
          id,
          topic: kidTopics[j],
          style: p && p.ext ? extBoxStyle : leafBoxStyle,
          branchColor,
          isExt: Boolean(p && p.ext),
          _boxChars: leafChars,
          _boxPx: boxPx,
        }
      })
      const bSec = Number(b && b.sec)
      if (b && b.sec !== undefined && b.sec !== null && Number.isFinite(bSec)) secMap['b' + i] = bSec
      return {
        id: 'b' + i,
        topic: cleanTopic(String((b && b.title) || '')),
        direction,
        style: branchStyleFor(branchColor),
        branchColor,
        children: kids,
      }
    })
    return {
      treeData: {
        nodeData: {
          id: 'root',
          topic: cleanTopic(String((data && data.title) || '知识导图')),
          style: rootStyle,
          children,
        },
      },
      secMap,
    }
  }

  async function drawTreeByMindElixir(data, keepView) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return false
    const ready = await waitMeReady(3000)
    const ME = window.MindElixir
    if (!ready || !ME) return false
    try {
      const { treeData, secMap } = buildMindElixirData(data)
      const look = outlineBgInfo()
      const host = el('div', 'me-host')
      const sizeEl = document.getElementById('outline-fontsize')
      const baseSize = Math.max(10, Math.min(40, Number(sizeEl && sizeEl.value) || 13))
      host.style.setProperty('--me-font-size', baseSize + 'px')
      const fontEl = document.getElementById('outline-font')
      const fontKey = (fontEl && fontEl.value) || 'sans'
      const stacks = {
        sans: '"Microsoft YaHei", "PingFang SC", sans-serif',
        serif: 'SimSun, "Songti SC", serif',
        kai: 'KaiTi, "Kaiti SC", STKaiti, serif',
      }
      if (stacks[fontKey]) host.style.setProperty('--me-font', stacks[fontKey])
      host.style.background = look.bg
      const wrap = el('div', 'omap me-wrap')
      wrap.appendChild(host)
      clearOutlineTreeKeepLoading(tree)
      tree.appendChild(wrap)
      _domPan = { tx: 0, ty: 0 }
      const C = window.MeConst || {}
      const mind = new ME({
        el: host,
        direction: C.SIDE || 2,
        draggable: false,
        contextMenu: false,
        toolBar: false,
        keypress: false,
        scaleSensitivity: 0,
        overflowHidden: false,
        // v1.17.2：扩展要点用星芒图标 UI 标明（不再用「创 」文字前缀）
        markdown: (topic, node) => mindNodeHtml(topic, node),
        theme: look.light ? undefined : (ME.DARK_THEME || undefined),
      })
      mind.init(treeData)
      _meState = { mind, data, bg: look.bg, host }
      if (data && data.promptVer !== undefined && data.promptVer !== null && Number.isFinite(Number(data.promptVer))) {
        window.__outlinePromptVer = Number(data.promptVer)
        _outlinePromptVerFetched = true
      }
      // 等字体/换行/布局稳定
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 80))
        if (host.querySelector('.me-tpc')) break
      }
      await new Promise((r) => setTimeout(r, 260))
      let marked = 0
      for (const [id, sec] of Object.entries(secMap)) {
        const node = host.querySelector(`.me-tpc[data-nodeid="me${id}"]`)
        if (!node) continue
        node.dataset.sec = String(sec)
        node.classList.add('ts-node')
        node.title = `点击跳转到 ${fmtSec(sec)}`
        marked++
      }
      for (const node of host.querySelectorAll('.me-tpc[data-nodeid]')) {
        const nid = String(node.dataset.nodeid || '').replace(/^me/, '')
        // v1.17.2：扩展节点以星芒图标（.ext-badge）标明，不再依赖「创 」文字前缀
        if (node.querySelector('.ext-badge') || (treeData.nodeData.children || []).some((b) => (b.children || []).some((k) => k.id === nid && k.isExt))) {
          node.setAttribute('data-ext', '1')
        }
      }
      // v1.17.2（03:05 修正）：扩展要点与主内容同一套排版限制——同一分支内主内容/扩展要点共享统一宽度（不再按 extScale 放大字号或另设宽度）
      for (const node of host.querySelectorAll('.me-tpc[data-ext="1"]')) {
        try {
          const cs = getComputedStyle(node)
          node.style.setProperty('font-size', `${basePx}px`, 'important')
          node.style.setProperty('line-height', '1.55', 'important')
          node.style.setProperty('padding', '4px 8px', 'important')
        } catch {}
      }
      // 扩展要点：把颜色 / 字体 / 字号（按当前设置计算后的真实值）烘焙到内联样式，导出位图时保留
      for (const node of host.querySelectorAll('.me-tpc[data-ext="1"]')) {
        try {
          const cs = getComputedStyle(node)
          node.style.setProperty('font-family', cs.fontFamily, 'important')
          node.style.setProperty('font-size', cs.fontSize, 'important')
          node.style.setProperty('color', cs.color, 'important')
        } catch {}
      }
      const nodeCount = host.querySelectorAll('.me-tpc').length
      // 记录中心主题节点（根节点）在整个导图位图中的归一化位置，供首次展示居中到该点
      let rootCenter = { rx: 0.5, ry: 0.5 }
      try {
        const rootTpc = host.querySelector('.me-root .me-tpc') || host.querySelector('.me-root')
        const nodesEl = (mind && mind.nodes) || host.querySelector('.me-nodes')
        if (rootTpc && nodesEl) {
          const nr = nodesEl.getBoundingClientRect()
          const rr = rootTpc.getBoundingClientRect()
          if (nr.width > 0 && nr.height > 0 && rr.width > 0 && rr.height > 0) {
            const rx = (rr.left + rr.width / 2 - nr.left) / nr.width
            const ry = (rr.top + rr.height / 2 - nr.top) / nr.height
            if (Number.isFinite(rx) && Number.isFinite(ry)) rootCenter = { rx: Math.max(0, Math.min(1, rx)), ry: Math.max(0, Math.min(1, ry)) }
          }
        }
      } catch {}
      // 主路径：2x 位图 + 受约束视口（与原版 RASTER_UNIT/RASTER_MIN_K 一致），不再用活 DOM style.zoom 展示
      let dataUrl = ''
      try { dataUrl = await exportMindElixirPng(mind, look.bg, 12000) } catch {}
      if (dataUrl) {
        const keep = keepView && typeof keepView === 'object' ? keepView : null
        const mounted = mountRaster(dataUrl, 0, 0, keep, rootCenter)
        if (mounted) {
          window.__meLast = { ok: true, nodes: nodeCount, marked, mode: 'raster', zoom: RASTER_UNIT }
          if (api && api.outline && typeof api.outline.saveCacheImg === 'function') {
            try {
              const key = outlineCacheKey(_outlineFile)
              Promise.resolve(api.outline.saveCacheImg({ key, dataUrl }))
                .then((r) => { window.__meCache = { ok: !!(r && r.ok), key } })
                .catch((e) => { window.__meCache = { ok: false, error: String(e && e.message ? e.message : e) } })
            } catch (e) {
              window.__meCache = { ok: false, error: String(e && e.message ? e.message : e) }
            }
          }
          return true
        }
      }
      // 位图导出失败：保留真实 MindElixir DOM 作为降级，但缩放与平移同样受约束
      _domZoom = fitMindElixirZoom()
      host.style.zoom = String(_domZoom)
      applyDomPan()
      const zv = document.getElementById('zoom-val')
      if (zv) zv.textContent = rasterZoomLabel(_domZoom)
      window.__meLast = { ok: true, nodes: nodeCount, marked, mode: 'dom', zoom: _domZoom }
      return true
    } catch (err) {
      _meState = null
      window.__meFail = String(err && err.message ? err.message : err)
      try { if (api && typeof api.log === 'function') api.log('[outline] MindElixir 渲染失败：' + window.__meFail) } catch {}
      return false
    }
  }

  async function blobUrlToDataUrl(url) {
    if (!url) return ''
    if (String(url).startsWith('data:')) return String(url)
    return new Promise((resolve) => {
      try {
        const img = new Image()
        img.onload = () => {
          try {
            const c = document.createElement('canvas')
            c.width = img.naturalWidth
            c.height = img.naturalHeight
            const g = c.getContext('2d')
            if (!g) { resolve(''); return }
            g.drawImage(img, 0, 0)
            resolve(c.toDataURL('image/png'))
          } catch { resolve('') }
        }
        img.onerror = () => resolve('')
        img.src = url
      } catch { resolve('') }
    })
  }

  async function exportMindElixirPng(mind, bg, timeoutMs) {
    if (!mind || !window.MeExport || typeof window.MeExport.exportImage !== 'function') return ''
    try {
      const raw = await Promise.race([
        window.MeExport.exportImage(mind, 'png', { scale: 2, watermarkEnabled: false, backgroundColor: bg }),
        new Promise((resolve) => setTimeout(() => resolve(''), Number(timeoutMs) || 8000)),
      ])
      if (!raw) return ''
      const dataUrl = await blobUrlToDataUrl(raw)
      return dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : ''
    } catch { return '' }
  }

  function fitMarkmapSvg(svg) {
    if (!svg) return false
    const g = svg.querySelector('g')
    if (!g) return false
    try {
      g.removeAttribute('transform')
      g.style.transform = ''
    } catch {}
    let bb = null
    try {
      const prevVB = svg.getAttribute('viewBox')
      svg.removeAttribute('viewBox')
      const sr = svg.getBoundingClientRect()
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0
      for (const fo of svg.querySelectorAll('foreignObject')) {
        const r = fo.getBoundingClientRect()
        if (!r.width || !r.height) continue
        n++
        const lx = r.left - sr.left
        const ly = r.top - sr.top
        x0 = Math.min(x0, lx); y0 = Math.min(y0, ly)
        x1 = Math.max(x1, lx + r.width); y1 = Math.max(y1, ly + r.height)
      }
      if (prevVB) svg.setAttribute('viewBox', prevVB)
      if (n > 0 && Number.isFinite(x0) && x1 > x0 && y1 > y0) bb = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    } catch {}
    if (!bb) {
      try {
        const b = g.getBBox()
        if (b && b.width && b.height) bb = { x: b.x, y: b.y, w: b.width, h: b.height }
      } catch {}
    }
    if (!bb) return false
    const pad = 16
    svg.setAttribute('viewBox', `${(bb.x - pad).toFixed(1)} ${(bb.y - pad).toFixed(1)} ${(bb.w + pad * 2).toFixed(1)} ${(bb.h + pad * 2).toFixed(1)}`)
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    svg.removeAttribute('width')
    svg.removeAttribute('height')
    svg.style.width = '100%'
    svg.style.height = 'auto'
    return true
  }

  async function drawTreeByMarkmap(data) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return false
    const lib = window.markmap
    if (!lib || typeof lib.Transformer !== 'function' || typeof lib.Markmap !== 'function') return false
    try {
      const branches = Array.isArray(data && data.branches) ? data.branches : []
      const lines = [`# ${cleanTopic(String((data && data.title) || '知识导图'))}`]
      // markmap 兜底路径：扩展要点的字号/字体/颜色必须在布局前通过内联 HTML 写入，否则 markmap 量完布局再改样式会换行错位
      const docCss = getComputedStyle(document.documentElement)
      const mmExtScale = Number(docCss.getPropertyValue('--ext-font-scale')) || 1
      const mmExtFont = (docCss.getPropertyValue('--ext-font-family').trim() || '"Microsoft YaHei", "PingFang SC", sans-serif').replace(/"/g, "'")
      const mmExtColor = docCss.getPropertyValue('--ext-color').trim() || 'var(--accent-text)'
      const mmExtStyle = `color:${mmExtColor};font-family:${mmExtFont};font-size:${Math.round(14 * mmExtScale * 100) / 100}px`
      const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
      for (const b of branches) {
        const bsec = b && b.sec !== undefined && b.sec !== null && Number.isFinite(Number(b.sec)) ? ` [${fmtSec(b.sec)}](#${b.sec})` : ''
        lines.push(`- ${cleanTopic(String((b && b.title) || ''))}${bsec}`)
        for (const p of (b && Array.isArray(b.points) ? b.points : [])) {
          const psec = p && p.sec !== undefined && p.sec !== null && Number.isFinite(Number(p.sec)) ? ` [${fmtSec(p.sec)}](#${p.sec})` : ''
          const ptxt = cleanTopic(String((p && p.text) || ''))
          if (p && p.ext) lines.push(`  - <span class="ext-item" style="${mmExtStyle}">${EXT_BADGE_SVG.replace(/width="13" height="13"/, 'width="12" height="12" style="vertical-align:-1px;margin-right:4px"')} ${escHtml(ptxt)}</span>`)
          else lines.push(`  - ${ptxt}${psec}`)
        }
      }
      const look = outlineBgInfo()
      clearOutlineTreeKeepLoading(tree)
      const wrap = el('div', 'omap me-wrap mm-wrap')
      wrap.dataset.look = look.key
      wrap.style.background = look.bg
      const world = el('div', 'omap-world mm-world')
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('class', 'mm-svg')
      svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
      svg.style.width = '100%'
      svg.style.height = '100%'
      world.appendChild(svg)
      wrap.appendChild(world)
      tree.appendChild(wrap)
      _domPan = { tx: 0, ty: 0 }
      const transformer = new lib.Transformer(lib.builtInPlugins || [])
      const { root } = transformer.transform(lines.join('\n'))
      const opts = { autoFit: false, duration: 0, maxWidth: 260, spacingHorizontal: 32, spacingVertical: 6, paddingX: 10, colorFreezeLevel: 2 }
      let mm = null
      try {
        mm = lib.Markmap.create(svg, opts, null)
        if (mm && typeof mm.setData === 'function') await mm.setData(root)
        else mm = lib.Markmap.create(svg, opts, root)
      } catch {
        mm = lib.Markmap.create(svg, opts, root)
      }
      try { if (mm && mm.svg && typeof mm.svg.on === 'function') mm.svg.on('.zoom', null) } catch {}
      await new Promise((r) => setTimeout(r, 450))
      try {
        const wide = 420
        for (const g of svg.querySelectorAll('g[data-depth="0"], g[data-depth="1"]')) {
          const depth = String(g.getAttribute('data-depth') || '')
          const fo = g.querySelector('foreignObject')
          const dv = g.querySelector('foreignObject div')
          // 总主题（depth=0）不换行：按文本长度放宽 foreignObject，并关闭 maxWidth/断行
          const rootNoWrap = depth === '0'
          const w = rootNoWrap ? Math.max(wide, Math.round(((dv && dv.textContent) || '').length * 17) + 28) : wide
          if (fo) fo.setAttribute('width', String(w))
          if (dv) {
            dv.style.maxWidth = rootNoWrap ? 'none' : (wide + 'px')
            dv.style.whiteSpace = rootNoWrap ? 'nowrap' : 'normal'
            dv.style.overflowWrap = rootNoWrap ? 'normal' : 'anywhere'
            dv.style.wordBreak = rootNoWrap ? 'normal' : 'break-word'
            dv.style.textAlign = 'left'
          }
        }
      } catch {}
      // 扩展要点：标记 .ext-item 并烘焙颜色 / 字体 / 字号，保证 markmap 兜底路径三种样式同样生效
      try {
        for (const dv of svg.querySelectorAll('foreignObject div')) {
          if (!(dv.classList.contains('ext-item') || dv.querySelector('.ext-badge') || (dv.textContent || '').trim().startsWith('创 '))) continue
          dv.classList.add('ext-item')
          const cs = getComputedStyle(dv)
          dv.style.setProperty('color', cs.color, 'important')
          dv.style.setProperty('font-family', cs.fontFamily, 'important')
          dv.style.setProperty('font-size', cs.fontSize, 'important')
        }
      } catch {}
      const fitted = fitMarkmapSvg(svg)
      await new Promise((r) => setTimeout(r, 160))
      if (!fitted || !svg.getAttribute('viewBox')) fitMarkmapSvg(svg)
      _raster = null
      _meState = null
      _domZoom = 1
      _mmZoom = 1
      window.__mmLast = { ok: true, fitted, viewBox: svg.getAttribute('viewBox') || '', nodes: svg.querySelectorAll('foreignObject').length }
      const zv = document.getElementById('zoom-val')
      if (zv) zv.textContent = '100%'
      return svg.querySelectorAll('path, rect, text, foreignObject').length > 0
    } catch (err) {
      window.__mmFail = String(err && err.message ? err.message : err)
      return false
    }
  }

  async function renderOutlineTree(r) {
    const tree = document.getElementById('outline-tree')
    if (!tree) return false
    const branches = Array.isArray(r && r.branches) ? r.branches : []
    if (!branches.length) {
      clearOutlineTreeKeepLoading(tree)
      tree.appendChild(el('div', 'outline-empty', '还没有生成导图'))
      return false
    }
    const keepView = _pendingKeepView
    _pendingKeepView = null
    _raster = null
    _meState = null
    const banner = document.getElementById('outline-src-banner')
    if (banner) {
      const parts = [
        r.title || '',
        r.duration ? '时长 ' + r.duration : '',
        r.offline ? '离线模式（按时间切分草稿）' : '',
        r.degraded ? '模型失败已降级' : '',
        r.creative ? '创造模式（扩展要点带星芒图标）' : '',
      ].filter(Boolean)
      banner.textContent = parts.join(' · ')
      banner.hidden = !banner.textContent.trim() || _outlineView !== 'map'
    }
    let ok = false
    try { ok = await drawTreeByMindElixir(r, keepView) } catch (e) { window.__meFail = String(e && e.message ? e.message : e) }
    if (!ok) {
      try { ok = await drawTreeByMarkmap(r) } catch (e) { window.__mmFail = String(e && e.message ? e.message : e) }
    }
    if (!ok) {
      clearOutlineTreeKeepLoading(tree)
      const why = window.__meFail || window.__mmFail || window.__meError || '未知原因'
      tree.appendChild(el('div', 'outline-empty', '导图渲染失败：' + why))
      return false
    }
    return true
  }
  window.renderOutlineTree = renderOutlineTree

  // 串行化绘制：连续触发时后一次排队，避免前一次把新画布清掉
  function drawTreeSerial(data, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const seq = ++_drawSeq
    const run = async () => {
      if (seq !== _drawSeq) return false
      if (o.loading !== false) showMapLoading(o.label || '正在绘制导图…')
      try {
        const ok = await renderOutlineTree(data)
        if (ok && seq === _drawSeq) {
          try { setMapLoadingProgress(100, '导图已生成') } catch {}
        }
        return ok
      } finally {
        if (seq === _drawSeq && o.loading !== false) clearMapLoading()
      }
    }
    _drawChain = _drawChain.then(run, run)
    return _drawChain
  }
  window.drawTreeSerial = drawTreeSerial

  async function buildOutline(force) {
    if (_outlineBuilding) {
      setOutlineHint('正在生成中，请稍候…')
      return { ok: false, error: 'busy' }
    }
    const sel = document.getElementById('outline-select')
    const file = sel ? sel.value : ''
    if (!file) {
      // v1.17.2：未选择日志不执行任何生成，报错指向「未选择日志」
      setOutlineHint('未选择日志：请先在上方下拉框选择一篇课程日志后再生成')
      try { toast('未选择日志：请先选择一篇课程日志后再生成', { kind: 'warn' }) } catch {}
      return { ok: false, error: 'no-source-log' }
    }
    _outlineFile = file
    _outlineBuilding = true
    const btn = document.getElementById('btn-outline-build')
    const tree = document.getElementById('outline-tree')
    let lockToken = 0
    let taskId = null
    setOutlineHint('正在重组为知识导图（约 30～90 秒）…')
    try {
      await ensureOutlinePromptVer()
      if (!force && api && api.outline && typeof api.outline.loadCacheImg === 'function') {
        try {
          const c = await api.outline.loadCacheImg({ key: outlineCacheKey(file) })
          if (c && c.ok && c.dataUrl) {
            _outlineData = await restoreOutlineData(file)
            mountRaster(c.dataUrl)
            setOutlineHint('已从缓存恢复知识导图')
            return { ok: true, cached: true }
          }
        } catch {}
      }
      if (!api || !api.outline || typeof api.outline.build !== 'function') {
        throw new Error('导图生成服务未连接（outline:build）')
      }
      lockToken = acquireGenLock('知识导图', 'outline')
      if (lockToken == null) {
        setOutlineHint(genLockRejectText())
        return { ok: false, error: 'busy' }
      }
      taskId = beginTask('outline', '知识导图', () => { try { if (api && api.review && typeof api.review.abort === 'function') api.review.abort() } catch {} })
      showMapLoading('正在重组为知识导图（约 30～90 秒）…')
      setMapLoadingProgress(28, '正在通读课程内容')
      const r = await api.outline.build({ file, force: Boolean(force) })
      if (!r || !r.ok) {
        setOutlineHint('生成失败：' + outlineErrText(r && r.error))
        return r || { ok: false, error: 'no-response' }
      }
      _outlineData = r
      if (r.promptVer !== undefined && r.promptVer !== null && Number.isFinite(Number(r.promptVer))) {
        window.__outlinePromptVer = Number(r.promptVer)
        _outlinePromptVerFetched = true
      }
      saveOutlineDtoSnapshot(file, r)
      setMapLoadingProgress(78, '正在绘制导图')
      setOutlineHint('正在绘制导图…')
      const drawn = await drawTreeSerial(r, { loading: false })
      if (!drawn) {
        setOutlineHint('导图渲染失败：' + (window.__meFail || window.__mmFail || '未知原因'))
        return { ok: false, error: 'render-failed' }
      }
      const n = Array.isArray(r.branches) ? r.branches.length : 0
      setOutlineHint('已生成 ' + n + ' 个主题' + (r.dropped ? `（丢掉 ${r.dropped} 条找不到出处的要点）` : '') + (r.degraded ? ' · 离线草稿' : ''))
      return r
    } catch (err) {
      setOutlineHint('生成失败：' + (err && err.message ? err.message : err))
      return { ok: false, error: String(err && err.message ? err.message : err) }
    } finally {
      clearMapLoading()
      _outlineBuilding = false
      if (taskId) endTask(taskId)
      if (lockToken) releaseGenLock(lockToken)
      else if (btn) btn.textContent = genLock.busy ? '生成中…' : (OUTLINE_BUILD_LABELS[_outlineView] || '生成导图')
      if (tree) tree.classList.remove('map-generating')
    }
  }
  window.buildOutline = buildOutline

  function invalidateReviewViews(reason) {
    const isCacheClean = String(reason || '') === 'cache-clean'
    try {
      for (const id of ['summary-pane', 'advice-pane']) {
        const p = document.getElementById(id)
        if (p) p.textContent = ''
      }
      _reviewData = { summary: null, advice: null }
      _reviewFile = { summary: '', advice: '' }
      _reviewFromCache = { summary: false, advice: false }
    } catch {}
    if (isCacheClean) return
    try {
      const tree = document.getElementById('outline-tree')
      if (tree) tree.textContent = ''
      const banner = document.getElementById('outline-src-banner')
      if (banner) { banner.textContent = ''; banner.hidden = true }
      _outlineData = null
      _raster = null
      _meState = null
      _domZoom = 1
      _mmZoom = 1
      _domPan = { tx: 0, ty: 0 }
      const zv = document.getElementById('zoom-val')
      if (zv) zv.textContent = '100%'
      setOutlineHint('模式已切换 · 点右上角「生成导图」按新模式重新生成')
    } catch {}
  }
  window.__sbInvalidateReviewViews = invalidateReviewViews

  window.__outlineDebug = {
    getData: () => _outlineData,
    getMe: () => (_meState ? { hasMind: !!_meState.mind, bg: _meState.bg } : null),
    exportFullPng: async () => exportMindElixirPng(_meState && _meState.mind, _meState && _meState.bg, 15000),
    cacheKey: () => outlineCacheKey(_outlineFile),
    promptVer: () => Number(window.__outlinePromptVer) || 0,
    loadingVisible: () => !!document.querySelector('#outline-tree .map-loading'),
    getMm: () => {
      const svg = document.querySelector('#outline-tree .mm-svg')
      if (!svg) return null
      const r = svg.getBoundingClientRect()
      return { viewBox: svg.getAttribute('viewBox') || '', rect: { w: Math.round(r.width), h: Math.round(r.height) }, zoom: _mmZoom }
    },
    getPan: () => ({ tx: _domPan.tx, ty: _domPan.ty }),
    exportImage: (opts) => exportOutlineImage(opts),
  }

  function renderSummary(r) {
    const pane = document.getElementById('summary-pane')
    if (!pane) return
    pane.textContent = ''
    const head = el('div', 'rv-card')
    head.appendChild(el('div', 'rv-headline', String(r.headline || r.title || '课程总结')))
    const meta = [r.title || '', r.duration ? '时长 ' + r.duration : '', r.creative ? '创造模式' : ''].filter(Boolean).join(' · ')
    if (meta) head.appendChild(el('div', 'rv-meta', meta))
    pane.appendChild(head)
    const rvIndex = (idx) => el('span', 'rv-idx', `${(Number(idx) || 0) + 1}.`)
    const sec = (title, items, render) => {
      if (!Array.isArray(items) || !items.length) return
      const card = el('div', 'rv-card')
      card.appendChild(el('div', 'rv-sec-title', title))
      const list = el('div', 'rv-list')
      items.forEach((it, idx) => list.appendChild(render(it, idx)))
      card.appendChild(list)
      pane.appendChild(card)
    }
    sec('知识框架', r.outline, (it, idx) => {
      const row = el('div', 'rv-item')
      row.appendChild(rvIndex(idx))
      row.appendChild(el('span', 'rv-text rv-primary', String((it && (it.text || it.label)) || '')))
      return row
    })
    sec('核心概念', r.concepts, (it, idx) => {
      const row = el('div', 'rv-item')
      row.appendChild(rvIndex(idx))
      row.appendChild(el('strong', 'rv-term', String((it && it.name) || '')))
      row.appendChild(el('span', 'rv-text', '　' + String((it && it.what) || '')))
      return row
    })
    sec('老师强调', r.emphasis, (it, idx) => {
      const row = el('div', 'rv-item')
      row.appendChild(rvIndex(idx))
      row.appendChild(el('span', 'rv-text rv-primary', String((it && it.text) || '')))
      return row
    })
    sec('易错点', r.pitfalls, (it, idx) => {
      const row = el('div', 'rv-item')
      row.appendChild(rvIndex(idx))
      row.appendChild(el('span', 'rv-text rv-primary', String((it && it.text) || '')))
      return row
    })
  }

  function renderAdvice(r) {
    const pane = document.getElementById('advice-pane')
    if (!pane) return
    pane.textContent = ''
    const head = el('div', 'rv-card')
    const lv = el('span', 'rv-level ' + String(r.level || 'medium'), r.level === 'hard' ? '较难' : r.level === 'easy' ? '入门' : '中等')
    head.appendChild(lv)
    head.appendChild(el('div', 'rv-headline', String(r.levelWhy || r.title || '学习建议')))
    if (r.nextStep) head.appendChild(el('div', 'rv-meta', '下一步：' + String(r.nextStep)))
    pane.appendChild(head)
    const rvIndex = (idx) => el('span', 'rv-idx', `${(Number(idx) || 0) + 1}.`)
    // v1.17.2：自测题「重新生成」文字按钮移到「自测题」主题名旁（同一标题行右侧）
    let quizActionBtn = null
    const sec = (title, items, render) => {
      if (!Array.isArray(items) || !items.length) return
      const card = el('div', 'rv-card')
      const titleRow = el('div', 'rv-sec-head')
      titleRow.appendChild(el('div', 'rv-sec-title', title))
      if (title === '自测题') {
        quizActionBtn = el('button', 'rv-sec-action', '重新生成')
        quizActionBtn.type = 'button'
        quizActionBtn.dataset.genBtn = 'quiz'
        quizActionBtn.title = '重新生成自测题（只替换题目，不影响其它内容）'
        titleRow.appendChild(quizActionBtn)
      }
      card.appendChild(titleRow)
      const list = el('div', 'rv-list')
      items.forEach((it, idx) => list.appendChild(render(it, idx)))
      card.appendChild(list)
      pane.appendChild(card)
    }
    sec('易错点 / 易混淆', r.weakSpots, (it, idx) => {
      const row = el('div', 'rv-item col')
      const top = el('div', 'rv-item')
      top.appendChild(rvIndex(idx))
      top.appendChild(el('strong', 'rv-term', String((it && it.point) || '')))
      row.appendChild(top)
      if (it && it.fix) row.appendChild(el('div', 'rv-fix', '怎么区分：' + String(it.fix)))
      return row
    })
    sec('复习路线', r.reviewPath, (it, idx) => {
      const row = el('div', 'rv-item col')
      const top = el('div', 'rv-item')
      top.appendChild(rvIndex(idx))
      top.appendChild(el('strong', 'rv-term', String((it && it.label) || '')))
      row.appendChild(top)
      if (it && it.why) row.appendChild(el('div', 'rv-fix', String(it.why)))
      return row
    })
    sec('自测题', r.quiz, (it, idx) => {
      // 第103轮（§5）：对齐原版——每题独立卡片，参考答案默认折叠，点「看参考答案 / 收起答案」切换
      const card = el('div', 'adv-quiz-item')
      const q = el('div', 'adv-quiz-q')
      q.appendChild(el('span', 'adv-quiz-no', `Q${(Number(idx) || 0) + 1}`))
      q.appendChild(el('span', 'adv-quiz-text', String((it && it.question) || '')))
      card.appendChild(q)
      const ans = el('div', 'adv-quiz-a', String((it && it.answer) || ''))
      ans.hidden = true
      const toggle = el('button', 'btn adv-quiz-toggle', '看参考答案')
      toggle.type = 'button'
      toggle.setAttribute('aria-expanded', 'false')
      toggle.addEventListener('click', () => {
        ans.hidden = !ans.hidden
        toggle.textContent = ans.hidden ? '看参考答案' : '收起答案'
        toggle.setAttribute('aria-expanded', ans.hidden ? 'false' : 'true')
      })
      card.appendChild(toggle)
      card.appendChild(ans)
      return card
    })
    // 规格 5.7.3：自测题「重新生成」只替换题目，不清空整份学习建议；v1.17.2 按钮改为文字按钮并位于「自测题」标题旁（不再在底部）
    const reBtn = quizActionBtn || el('button', 'rv-sec-action', '重新生成')
    reBtn.dataset.genBtn = 'quiz'
    reBtn.addEventListener('click', async () => {
      if (reBtn.disabled) return
      const sel = document.getElementById('outline-select')
      // v1.17.2（复查中#22）：只认当前选择框的值；选择框为空时不得回退旧的 _reviewFile.advice 绕过「未选日志」拦截
      const file = (sel && sel.value) || ''
      if (!file) { toast('未选择日志：请先选择一篇课程日志后再生成', { kind: 'warn' }); return }
      if (!api || !api.advice || typeof api.advice.regenerateQuiz !== 'function') {
        toast('换题服务未连接（advice:regenerateQuiz）', { kind: 'warn' })
        return
      }
      const token = acquireGenLock('换一批题', 'quiz')
      if (token == null) { toast(genLockRejectText(), { kind: 'warn' }); return }
      const taskId = beginTask('quiz', '换一批题', () => { try { if (api && api.review && typeof api.review.abort === 'function') api.review.abort() } catch {} })
      try {
        const count = Array.isArray(r.quiz) && r.quiz.length ? r.quiz.length : 5
        const rr = await api.advice.regenerateQuiz({ file, count })
        const list = rr && (Array.isArray(rr.quiz) ? rr.quiz : (rr.data && Array.isArray(rr.data.quiz) ? rr.data.quiz : null))
        if (rr && rr.ok !== false && list && list.length) {
          const next = { ...r, quiz: list }
          if (_reviewData) _reviewData.advice = next
          renderAdvice(next)
          toast('已换一批自测题', { kind: 'ok' })
        } else {
          toast('换题失败：' + outlineErrText((rr && (rr.error || rr.message)) || 'no-quiz'), { kind: 'warn' })
        }
      } catch (err) {
        toast('换题失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' })
      } finally {
        endTask(taskId)
        releaseGenLock(token)
      }
    })
    applyGenLockUI()
  }

  function reviewCacheHint(v, r) {
    if (v === 'summary') return `已从缓存恢复课程总结 · 框架 ${Array.isArray(r && r.outline) ? r.outline.length : 0} 条`
    return `已从缓存恢复学习建议 · 易错 ${Array.isArray(r && r.weakSpots) ? r.weakSpots.length : 0} 条`
  }

  function reviewGeneratedHint(v, r) {
    if (v === 'summary') return `已生成课程总结 · 框架 ${Array.isArray(r && r.outline) ? r.outline.length : 0} 条`
    return `已生成学习建议 · 易错 ${Array.isArray(r && r.weakSpots) ? r.weakSpots.length : 0} 条`
  }

  async function restoreReviewViewFromCache(view, opts) {
    const v = view === 'advice' ? 'advice' : 'summary'
    const o = opts && typeof opts === 'object' ? opts : {}
    const pane = document.getElementById(v === 'summary' ? 'summary-pane' : 'advice-pane')
    if (!pane) return false
    const sel = document.getElementById('outline-select')
    const file = sel ? sel.value : ''
    if (!file) return false
    if (!o.force && pane.children.length > 0 && _reviewFile[v] === file) {
      if (!o.silent && _outlineView === v && _reviewData[v]) {
        setOutlineHint(_reviewFromCache[v] ? reviewCacheHint(v, _reviewData[v]) : reviewGeneratedHint(v, _reviewData[v]))
      }
      return true
    }
    try {
      if (!api || !api.review || typeof api.review.get !== 'function') return false
      const r = await api.review.get({ file, kind: v })
      if (r && r.ok && r.hit && r.data && typeof r.data === 'object') {
        if (v === 'summary') renderSummary(r.data)
        else renderAdvice(r.data)
        _reviewFile[v] = file
        _reviewData[v] = r.data
        _reviewFromCache[v] = true
        if (!o.silent && _outlineView === v) setOutlineHint(reviewCacheHint(v, r.data))
        return true
      }
    } catch {}
    return false
  }

  function clearReviewPanes() {
    for (const v of ['summary', 'advice']) {
      const pane = document.getElementById(v === 'summary' ? 'summary-pane' : 'advice-pane')
      if (pane) pane.textContent = ''
      _reviewData[v] = null
      _reviewFile[v] = ''
      _reviewFromCache[v] = false
    }
  }

  async function restoreAllReviewViews() {
    const v = _outlineView
    if (v === 'map') {
      await tryAutoLoadCachedMap()
      void restoreReviewViewFromCache('summary', { silent: true })
      void restoreReviewViewFromCache('advice', { silent: true })
    } else {
      await restoreReviewViewFromCache(v)
      void tryAutoLoadCachedMap({ silent: true })
      void restoreReviewViewFromCache(v === 'summary' ? 'advice' : 'summary', { silent: true })
    }
  }

  async function runReviewView(view, force) {
    const v = view === 'summary' || view === 'advice' ? view : 'map'
    if (v === 'map') return buildOutline(force)
    if (_reviewBusy[v]) {
      setOutlineHint('正在生成中，请稍候…')
      return { ok: false, error: 'busy' }
    }
    const sel = document.getElementById('outline-select')
    const file = sel ? sel.value : ''
    if (!file) {
      // v1.17.2（复查高#3）：未选日志不执行生成，提示统一指向「未选择日志」
      setOutlineHint('未选择日志：请先在上方下拉框选择一篇课程日志后再生成')
      try { toast('未选择日志：请先选择一篇课程日志后再生成', { kind: 'warn' }) } catch {}
      return { ok: false, error: 'no-source-log' }
    }
    if (!force) {
      const hit = await restoreReviewViewFromCache(v, { force: true })
      if (hit) return _reviewData[v] || { ok: true, cached: true }
    }
    const lockToken = acquireGenLock(v === 'summary' ? '课程总结' : '学习建议', v)
    if (lockToken == null) {
      setOutlineHint(genLockRejectText())
      return { ok: false, error: 'busy' }
    }
    const taskId = beginTask(v === 'summary' ? 'summary' : 'advice', v === 'summary' ? '课程总结' : '学习建议', () => {
      try { if (api && api.review && typeof api.review.abort === 'function') api.review.abort() } catch {}
    })
    _reviewBusy[v] = true
    setOutlineHint(v === 'summary' ? '正在生成课程总结（约 30～90 秒）…' : '正在生成学习建议（约 30～90 秒）…')
    try {
      const fn = v === 'summary'
        ? (api && api.summary && typeof api.summary.build === 'function' ? api.summary.build : null)
        : (api && api.advice && typeof api.advice.build === 'function' ? api.advice.build : null)
      if (!fn) throw new Error(v === 'summary' ? '课程总结服务未连接（summary:build）' : '学习建议服务未连接（advice:build）')
      const r = await fn({ file, force: Boolean(force) })
      if (!r || !r.ok) {
        setOutlineHint('生成失败：' + outlineErrText(r && r.error))
        return r || { ok: false, error: 'no-response' }
      }
      if (v === 'summary') renderSummary(r)
      else renderAdvice(r)
      _reviewFile[v] = file
      _reviewData[v] = r
      _reviewFromCache[v] = false
      setOutlineHint(reviewGeneratedHint(v, r))
      return r
    } catch (err) {
      setOutlineHint('生成失败：' + (err && err.message ? err.message : err))
      return { ok: false, error: String(err && err.message ? err.message : err) }
    } finally {
      _reviewBusy[v] = false
      endTask(taskId)
      releaseGenLock(lockToken)
    }
  }
  window.runReviewView = runReviewView

  const SEEK_ERROR_TEXT = {
    'no-tab': '浏览器里没有打开学习通页面',
    'no-video': '这个页面没有找到视频（切到「视频」附件再点）',
    'send-failed': '扩展无响应，请在 edge://extensions 重新加载「学伴答疑」',
    'no-extension': '浏览器插件还没连上，请先打开学习通页面',
    'seek-timeout': '浏览器那边没有响应（超过 8 秒），请确认学习通页面还开着',
    'no-extension-tab': '浏览器里没有打开学习通页面',
  }

  // 本机扩展服务 /ext/seek：当 IPC ext:seekTo 仍返回 no-extension 时，由渲染层直接投递跳转任务给已连接的扩展
  async function extSeekViaHttp(sec) {
    try {
      if (!api || typeof api.info !== 'function') return null
      const info = await api.info()
      const port = info && Number(info.port)
      if (!port) return null
      const resp = await fetch(`http://127.0.0.1:${port}/ext/seek`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sec: Math.floor(Number(sec) || 0), source: 'app' }),
      })
      const j = await resp.json().catch(() => null)
      if (!j || typeof j !== 'object') return { ok: false, error: resp.status === 503 ? 'no-extension' : 'bad-response' }
      return j
    } catch {
      return null
    }
  }

  async function seekVideo(sec) {
    const n = Number(sec)
    if (sec === null || sec === undefined || sec === '' || !Number.isFinite(n) || n < 0) return
    if (!api || !api.ext || typeof api.ext.seekTo !== 'function') {
      const via0 = await extSeekViaHttp(n)
      if (via0 && via0.ok) { setOutlineHint(`已请求跳转到 ${fmtSec(n)}`); return }
      setOutlineHint('跳转失败：浏览器插件还没连上，请先打开学习通页面')
      return
    }
    try {
      const r = await api.ext.seekTo(n)
      if (r && r.ok) {
        setOutlineHint(`已请求跳转到 ${fmtSec(n)}`)
        return
      }
      const code = String((r && r.error) || '')
      if (code === 'no-extension') {
        const via = await extSeekViaHttp(n)
        if (via && via.ok) {
          setOutlineHint(`已请求跳转到 ${fmtSec(n)}`)
          return
        }
        if (via && via.error && via.error !== 'no-extension') {
          setOutlineHint('跳转失败：' + (SEEK_ERROR_TEXT[via.error] || via.error))
          return
        }
      }
      setOutlineHint('跳转失败：' + (SEEK_ERROR_TEXT[code] || code || '跳转失败'))
    } catch (err) {
      setOutlineHint('跳转失败：' + (err && err.message ? err.message : err))
    }
  }

  function outlineTitleFallback() {
    const base = String(_outlineFile || '').split(/[\\/]/).pop() || ''
    return base.replace(/\.[^.]+$/, '') || '知识导图'
  }

  async function exportSvgToPng(svg) {
    if (!svg) return ''
    try {
      const clone = svg.cloneNode(true)
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
      const vb = svg.viewBox && svg.viewBox.baseVal ? svg.viewBox.baseVal : null
      const w = Math.max(1, Math.round(vb && vb.width ? vb.width : Number(svg.getAttribute('width')) || 1400))
      const h = Math.max(1, Math.round(vb && vb.height ? vb.height : Number(svg.getAttribute('height')) || 820))
      clone.setAttribute('width', String(w))
      clone.setAttribute('height', String(h))
      const xml = new XMLSerializer().serializeToString(clone)
      const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)
      return await new Promise((resolve) => {
        const img = new Image()
        img.onload = () => {
          try {
            const c = document.createElement('canvas')
            c.width = w * 2
            c.height = h * 2
            const g = c.getContext('2d')
            if (!g) { resolve(''); return }
            g.fillStyle = '#1b1c1f'
            g.fillRect(0, 0, c.width, c.height)
            g.drawImage(img, 0, 0, c.width, c.height)
            resolve(c.toDataURL('image/png'))
          } catch { resolve('') }
        }
        img.onerror = () => resolve('')
        img.src = url
      })
    } catch { return '' }
  }

  async function exportOutlineImage(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const saveDataUrl = typeof o.saveDataUrl === 'function'
      ? o.saveDataUrl
      : (api && api.outline && typeof api.outline.saveDataUrl === 'function' ? api.outline.saveDataUrl.bind(api.outline) : null)
    const tree = document.getElementById('outline-tree')
    const hint = document.getElementById('outline-hint')
    if (!tree) return
    const img = tree.querySelector('.omap-img')
    const host = tree.querySelector('.me-host')
    const svg = tree.querySelector('.mm-svg')
    if (!_outlineData && !img && !host && !svg) {
      if (hint) hint.textContent = '先点「生成导图」，再导出。'
      return
    }
    const title = String((_outlineData && _outlineData.title) || outlineTitleFallback() || '知识导图')
    if (hint) hint.textContent = '正在导出图片…'
    try {
      // 1) 位图路线：导出原始位图（完整分辨率，不受缩放/滚动影响）
      if (img && img.src) {
        const dataUrl = await blobUrlToDataUrl(img.src)
        if (!dataUrl) throw new Error('位图转换失败')
        if (!saveDataUrl) throw new Error('导出保存服务未连接（saveDataUrl）')
        const r = await saveDataUrl({ dataUrl, title })
        if (r && r.ok) { if (hint) hint.textContent = `已保存图片：${r.path}（${r.w || '?'}×${r.h || '?'}）`; return }
        if (r && r.canceled) { if (hint) hint.textContent = '已取消导出'; return }
        throw new Error((r && r.error) || '未知原因')
      }
      // 2) MindElixir DOM 路线：MeExport 导出完整画布位图（不按缩放可见区域截屏）
      if (host && _meState && _meState.mind) {
        const fullUrl = await exportMindElixirPng(_meState.mind, _meState.bg, 15000)
        if (fullUrl) {
          if (!saveDataUrl) throw new Error('导出保存服务未连接（saveDataUrl）')
          const r = await saveDataUrl({ dataUrl: fullUrl, title })
          if (r && r.ok) { if (hint) hint.textContent = `已保存完整导图：${r.path}（${r.w || '?'}×${r.h || '?'}）`; return }
          if (r && r.canceled) { if (hint) hint.textContent = '已取消导出'; return }
          throw new Error((r && r.error) || '未知原因')
        }
      }
      // 3) markmap SVG 路线：序列化完整 SVG 画布导出
      if (svg) {
        const svgUrl = await exportSvgToPng(svg)
        if (svgUrl && svgUrl.startsWith('data:image/')) {
          if (!saveDataUrl) throw new Error('导出保存服务未连接（saveDataUrl）')
          const r = await saveDataUrl({ dataUrl: svgUrl, title })
          if (r && r.ok) { if (hint) hint.textContent = `已保存完整导图：${r.path}（${r.w || '?'}×${r.h || '?'}）`; return }
          if (r && r.canceled) { if (hint) hint.textContent = '已取消导出'; return }
          throw new Error((r && r.error) || '未知原因')
        }
      }
      // 4) 兜底：旧矢量路径 exportPng / raster（仅截可见矩形）
      const target = host || svg
      if (!target) { if (hint) hint.textContent = '画布还没生成，先点「生成导图」。'; return }
      const rect = target.getBoundingClientRect()
      if (!rect.width || !rect.height) { if (hint) hint.textContent = '画布还没生成，先点「生成导图」。'; return }
      const clip = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      if (api && api.outline && typeof api.outline.exportPng === 'function') {
        const er = await api.outline.exportPng({ rect: clip, scale: 2, title })
        if (er && er.ok) { if (hint) hint.textContent = `已保存图片：${er.path}（${er.w || '?'}×${er.h || '?'}）`; return }
        if (er && er.canceled) { if (hint) hint.textContent = '已取消导出'; return }
      }
      if (!api || !api.outline || typeof api.outline.raster !== 'function') throw new Error('导图栅格化服务未连接（raster）')
      const rr = await api.outline.raster({ rect: clip, scale: 2, title })
      if (!rr || !rr.ok) throw new Error((rr && rr.error) || '未知原因')
      if (!saveDataUrl) throw new Error('导出保存服务未连接（saveDataUrl）')
      const sr = await saveDataUrl({ dataUrl: rr.dataUrl, title })
      if (sr && sr.ok) { if (hint) hint.textContent = `已保存图片：${sr.path}（${sr.w || '?'}×${sr.h || '?'}）`; return }
      if (sr && sr.canceled) { if (hint) hint.textContent = '已取消导出'; return }
      throw new Error((sr && sr.error) || '未知原因')
    } catch (err) {
      if (hint) hint.textContent = '导出失败：' + (err && err.message ? err.message : err)
    }
  }

  function initOutlineTools() {
    if (_outlineToolsReady) return
    _outlineToolsReady = true
    try { void ensureOutlinePromptVer() } catch {}
    const tree = document.getElementById('outline-tree')
    const zin = document.getElementById('btn-zoom-in')
    const zout = document.getElementById('btn-zoom-out')
    const zfit = document.getElementById('btn-zoom-fit')
    const currentOutlineZoom = () => {
      if (_raster) return _raster.k || 1
      if (tree && tree.querySelector('.mm-svg')) return _mmZoom
      return _domZoom
    }
    if (zin) zin.addEventListener('click', () => {
      if (_raster) rasterZoom((_raster.k || RASTER_UNIT) * 1.25)
      else setOutlineZoom(currentOutlineZoom() * 1.25)
    })
    if (zout) zout.addEventListener('click', () => {
      if (_raster) rasterZoom((_raster.k || RASTER_UNIT) / 1.25)
      else setOutlineZoom(currentOutlineZoom() / 1.25)
    })
    if (zfit) zfit.addEventListener('click', () => {
      // v1.17.2：原位丝滑展开（缩放从当前值平滑插值到适应画布宽度目标，锚点居中；可被后续操作中断）
      try { animateOutlineFit() } catch (err) { try { if (_raster && typeof _raster.fit === 'function') _raster.fit() } catch {} }
    })
    window.addEventListener('resize', () => {
      if (_raster && typeof _raster.refit === 'function') _raster.refit()
    })
    // 侧栏收起/展开、面板尺寸变化时重新量取画布并夹取视角
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (_raster && typeof _raster.refit === 'function') _raster.refit()
      })
      const treeEl = document.getElementById('outline-tree')
      if (treeEl) ro.observe(treeEl)
    }
    const pngBtn = document.getElementById('btn-outline-png')
    if (pngBtn) pngBtn.addEventListener('click', () => { void exportOutlineImage() })

    const lookEls = ['outline-bg', 'outline-font', 'outline-fontsize']
    try {
      const saved = JSON.parse(localStorage.getItem('sb.outline.look') || '{}')
      if (saved && typeof saved === 'object') {
        for (const id of lookEls) {
          const node = document.getElementById(id)
          if (node && saved[id] !== undefined && saved[id] !== null) node.value = String(saved[id])
        }
      }
    } catch {}
    const onLook = () => {
      const sizeEl = document.getElementById('outline-fontsize')
      if (sizeEl) {
        const v = Math.max(10, Math.min(40, Math.round(Number(sizeEl.value) || 13)))
        sizeEl.value = String(v)
      }
      try {
        const data = {}
        for (const id of lookEls) {
          const node = document.getElementById(id)
          if (node) data[id] = node.value
        }
        localStorage.setItem('sb.outline.look', JSON.stringify(data))
      } catch {}
      // 换肤 / 重绘：保留当前视角（k/tx/ty），夹取到合法范围
      if (_raster) _pendingKeepView = { k: _raster.k, tx: _raster.tx, ty: _raster.ty }
      void (async () => {
        // 换肤：先尝试重载对应 look 的缓存位图；没有则用 DTO 重绘或走 buildOutline(false)
        const hit = await tryAutoLoadCachedMap({ forceReload: true })
        if (hit) return
        if (_outlineData && Array.isArray(_outlineData.branches) && _outlineData.branches.length) {
          _raster = null
          await drawTreeSerial(_outlineData, { forceRedraw: true })
        } else {
          _pendingKeepView = null
          _raster = null
          const t = document.getElementById('outline-tree')
          if (t) t.textContent = ''
          await buildOutline(false)
        }
      })()
    }
    for (const id of lookEls) {
      const node = document.getElementById(id)
      if (node) node.addEventListener('change', onLook)
    }
    const sel = document.getElementById('outline-select')
    if (sel) {
      sel.addEventListener('change', () => {
        try { sel.classList.toggle('is-empty', !sel.value) } catch {}
        if (!sel.value) return
        _outlineFile = sel.value
        clearReviewPanes()
        setOutlineHint('已选择课程，点右上角「生成导图」开始生成（约 30~90 秒）')
        if (_outlineView === 'map') {
          void tryAutoLoadCachedMap({ clearOnMiss: true }).then((hit) => {
            if (!hit && sel.value && _outlineView === 'map') setOutlineHint('已选择课程，点右上角「生成导图」开始生成（约 30~90 秒）')
          })
        } else {
          void restoreReviewViewFromCache(_outlineView, { force: true }).then((hit) => {
            if (!hit && sel.value && _outlineView !== 'map') setOutlineHint('已选择课程，点右上角「生成导图」开始生成（约 30~90 秒）')
          })
        }
      })
    }
    for (const paneId of ['summary-pane', 'advice-pane']) {
      const pane = document.getElementById(paneId)
      if (pane && pane.dataset.tsBound !== '1') {
        pane.dataset.tsBound = '1'
        pane.addEventListener('click', (event) => {
          const node = event.target && event.target.closest ? event.target.closest('.ts-btn, .ts-jump, [data-sec]') : null
          if (!node) return
          event.preventDefault()
          const sec = node.dataset && node.dataset.sec !== undefined ? node.dataset.sec : ''
          if (sec !== '') void seekVideo(sec)
        })
      }
    }
    if (tree) {
      let _domDraggedAt = 0
      tree.addEventListener('click', (event) => {
        if (Date.now() - _domDraggedAt < 250) { event.preventDefault(); return }
        const node = event.target && event.target.closest ? event.target.closest('.me-tpc[data-sec]') : null
        if (node) { event.preventDefault(); void seekVideo(node.dataset.sec); return }
        const link = event.target && event.target.closest ? event.target.closest('a[href^="#"], .ts-btn, .ts-jump') : null
        if (link) {
          event.preventDefault()
          const href = link.getAttribute ? link.getAttribute('href') : ''
          const sec = link.dataset && link.dataset.sec !== undefined ? link.dataset.sec : (href ? href.replace(/^#/, '') : '')
          void seekVideo(sec)
        }
      })
      let drag = null
      tree.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        const t = event.target
        if (!t || !t.closest) return
        if (_raster && t.closest('.omap-raster')) {
          event.preventDefault()
          // v1.17.2（复查补充 9）：拖拽开始即中断正在进行的适宽展开动画，避免动画每帧把平移拉回
          try { outlineFitCancel() } catch {}
          const L = rasterLayout()
          if (!L || !L.canPan) return
          drag = { mode: 'raster', x: event.clientX, y: event.clientY, tx: _raster.tx, ty: _raster.ty }
          _raster.map.style.cursor = 'grabbing'
          try { if (typeof _raster.map.setPointerCapture === 'function' && event.pointerId !== undefined) _raster.map.setPointerCapture(event.pointerId) } catch {}
          return
        }
        const wrap = t.closest('.omap.me-wrap')
        if (wrap && !t.closest('a, button, input, select, textarea')) {
          event.preventDefault()
          drag = { mode: 'dom', x: event.clientX, y: event.clientY, tx: _domPan.tx, ty: _domPan.ty, wrap, moved: false }
        }
      })
      window.addEventListener('mousemove', (event) => {
        if (!drag) return
        if (drag.mode === 'raster') {
          if (!_raster) return
          _raster.tx = drag.tx + (event.clientX - drag.x)
          _raster.ty = drag.ty + (event.clientY - drag.y)
          clampRaster()
          applyRaster()
          return
        }
        if (drag.mode === 'dom') {
          const dx = event.clientX - drag.x
          const dy = event.clientY - drag.y
          if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true
          if (drag.moved) {
            _domPan.tx = drag.tx + dx
            _domPan.ty = drag.ty + dy
            applyDomPan()
          }
        }
      })
      const endDrag = () => {
        if (drag && drag.mode === 'dom' && drag.moved) _domDraggedAt = Date.now()
        if (drag && drag.mode === 'raster' && _raster) applyRaster()
        drag = null
      }
      window.addEventListener('mouseup', endDrag)
      window.addEventListener('pointercancel', endDrag)
      window.addEventListener('blur', endDrag)
      // 捕获阶段拦截滚轮：MindElixirLite 在 .map-container 上自带 wheel 监听会 stopPropagation 并平移画布，
      // 必须在祖先捕获阶段先接管，才能让主路径滚轮真正缩放。
      tree.addEventListener('wheel', (event) => {
        const t = event.target
        if (!t || !t.closest) return
        if (_raster && t.closest('.omap-raster')) {
          event.preventDefault()
          event.stopPropagation()
          const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1
          rasterZoom((_raster.k || RASTER_UNIT) * factor, event.clientX, event.clientY)
          return
        }
        if (t.closest('.omap.me-wrap')) {
          event.preventDefault()
          event.stopPropagation()
          const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1
          setOutlineZoom(currentOutlineZoom() * factor)
        }
      }, { passive: false, capture: true })
      tree.addEventListener('dblclick', (event) => {
        const t = event.target
        if (!t || !t.closest) return
        if (_raster && t.closest('.omap-raster')) {
          const fitK = rasterComputeFitK()
          if (Math.abs((_raster.k || RASTER_UNIT) - fitK) < 0.01) rasterZoom(RASTER_MAX_K, event.clientX, event.clientY)
          else rasterZoom(fitK, event.clientX, event.clientY)
          return
        }
        if (!t.closest('.omap.me-wrap') || t.closest('a, button, input, select, textarea')) return
        if (tree.querySelector('.mm-svg')) {
          resetDomPan()
          setOutlineZoom(Math.abs(_mmZoom - 1) < 0.01 ? 1.5 : 1)
          return
        }
        const fit = fitMindElixirZoom()
        resetDomPan()
        if (Math.abs(_domZoom - fit) < 0.02) setOutlineZoom(1)
        else setOutlineZoom(fit)
      })
    }
  }

  // 扩展内容样式修改后即时刷新已渲染导图（MindElixir DOM / markmap 兜底 / 位图重绘）
  // 字号/字体变化会影响节点换行与尺寸，必须重新走布局渲染，只改内联样式会让连线与文字错位。
  function refreshOutlineExtStyle() {
    const tree = document.getElementById('outline-tree')
    if (!tree) return
    if (_outlineData && Array.isArray(_outlineData.branches) && _outlineData.branches.length) {
      _pendingKeepView = _raster ? { k: _raster.k, tx: _raster.tx, ty: _raster.ty } : null
      void drawTreeSerial(_outlineData, { loading: false })
      return
    }
    const host = tree.querySelector('.me-host')
    if (host) {
      for (const node of host.querySelectorAll('.me-tpc[data-ext="1"]')) {
        try {
          node.style.removeProperty('font-family')
          node.style.removeProperty('font-size')
          node.style.removeProperty('color')
          const cs = getComputedStyle(node)
          node.style.setProperty('font-family', cs.fontFamily, 'important')
          node.style.setProperty('font-size', cs.fontSize, 'important')
          node.style.setProperty('color', cs.color, 'important')
        } catch {}
      }
      return
    }
    const mm = tree.querySelector('.mm-svg')
    if (mm) {
      for (const dv of mm.querySelectorAll('foreignObject div.ext-item')) {
        try {
          dv.style.removeProperty('color')
          dv.style.removeProperty('font-family')
          dv.style.removeProperty('font-size')
          const cs = getComputedStyle(dv)
          dv.style.setProperty('color', cs.color, 'important')
          dv.style.setProperty('font-family', cs.fontFamily, 'important')
          dv.style.setProperty('font-size', cs.fontSize, 'important')
        } catch {}
      }
      return
    }
  }
  window.__sbRefreshOutlineExtStyle = refreshOutlineExtStyle
  window.resetZoomUI = function resetZoomUI() {
    if (_raster && typeof _raster.refit === 'function') _raster.refit()
    else setOutlineZoom(1)
  }

  function openReviewInExpert(view) {
    if (!isModalOpen('modal-expert')) openDrawerModal('modal-expert')
    cancelExpertCloseAnimation()
    initExpertShellOnce()
    const review = document.getElementById('expert-review')
    if (!review) return
    if (typeof resetArchiveSelection === 'function') resetArchiveSelection()
    const target = view === 'summary' || view === 'advice' ? view : 'map'
    if (typeof window.fillOutlineSources === 'function') {
      try { Promise.resolve(window.fillOutlineSources()).then(() => restoreAllReviewViews()).catch(() => {}) } catch {}
    }
    void switchExpertSection(target, { animate: true })
    // 第102轮（§5）：仅在切到知识导图时做一次 rAF refit；切到总结/建议时不再触发导图画布重排，避免与 pane 动画叠加抖动
    if (target === 'map') requestAnimationFrame(() => { if (_raster && typeof _raster.refit === 'function') _raster.refit() })
  }
  window.openReviewInExpert = openReviewInExpert

  window.__sbOutline = {
    switchView,
    openReviewInExpert,
    getView: () => _outlineView,
    getGen: () => _outlineViewGen,
  }

  /* ---------- §1.10 录制课程弹窗（系统音频录制 + 快捷键） ---------- */

  let _recordPick = null
  let _recordListeners = null
  let _recordShellReady = false
  let _recordHotkeyUnsub = null
  let _recordHotkey = { hotkey: '', active: false, defaultHotkey: 'CommandOrControl+Alt+G' }

  function detachRecordListeners() {
    if (!_recordListeners) return
    const mask = document.getElementById('modal-record')
    if (mask) mask.removeEventListener('click', _recordListeners.onMask)
    document.removeEventListener('keydown', _recordListeners.onKey)
    _recordListeners = null
  }

  function attachRecordListeners(mask) {
    detachRecordListeners()
    if (!mask) return
    const onMask = (event) => {
      if (event.target === mask) closeRecordModal()
    }
    const onKey = (event) => {
      if (event.key !== 'Escape' || imeBusy(event)) return
      const hk = document.getElementById('record-hotkey-input')
      if (hk && hk.classList.contains('capturing')) return
      event.preventDefault()
      closeRecordModal()
    }
    mask.addEventListener('click', onMask)
    document.addEventListener('keydown', onKey)
    _recordListeners = { onMask, onKey }
  }

  function syncRecordStartButton() {
    const btn = document.getElementById('btn-record-start')
    if (!btn) return
    const active = !!(window.__sbRecordState && window.__sbRecordState.active)
    btn.disabled = active
    btn.textContent = active ? '录音中…' : '开始录音'
  }

  function recordRemainingSec() {
    const st = window.__sbRecordState
    if (!st || !st.active) return 0
    const minMs = Number(st.minMs) || 30000
    return Math.max(0, Math.ceil((Number(st.startedAt || Date.now()) + minMs - Date.now()) / 1000))
  }

  function updateRecordChipLabel() {
    const st = window.__sbRecordState
    const active = !!(st && st.active)
    const chip = document.getElementById('btn-realtime-record')
    if (chip) {
      chip.classList.toggle('recording', active)
      const label = chip.querySelector('.chip-label')
      const rem = active ? recordRemainingSec() : 0
      if (label) {
        if (!active) label.textContent = '录制课程'
        else if (rem > 0) label.textContent = '强制停止录音'
        else label.textContent = '停止录音'
      }
      chip.title = active
        ? (rem > 0
          ? `点击立即强制停止录音（不足 30 秒，中途停止不保存、不转写）`
          : '点击停止录音并转写')
        : '录制课程：录制电脑正在播放的声音（含所有应用），再自动转写'
    }
    const recText = document.getElementById('rec-strip-text')
    if (recText && active) {
      const rem = recordRemainingSec()
      recText.textContent = rem > 0
        ? `正在录音 · 不足 30 秒，点击可强制停止（中途停止不保存）`
        : '正在录音 · 点击停止并转写'
    }
  }

  function syncRecordButtonState(active) {
    const on = !!active
    updateRecordChipLabel()
    const btn = document.getElementById('btn-record-start')
    if (btn) {
      btn.disabled = on
      btn.textContent = on ? '录音中…' : '开始录音'
    }
  }

  function refreshRecordSources() {
    const list = document.getElementById('record-list')
    if (!list) return
    list.innerHTML = ''
    const active = !!(window.__sbRecordState && window.__sbRecordState.active)
    const row = el('div', 'record-row selected live')
    row.dataset.kind = 'system'
    row.appendChild(el('span', 'record-dot'))
    row.appendChild(el('div', 'record-name', '系统音频（全部声音）'))
    row.appendChild(el('div', 'record-meta', active ? '录制中' : '待开始'))
    row.addEventListener('click', () => {
      _recordPick = 'system'
      for (const r of list.querySelectorAll('.record-row')) r.classList.toggle('selected', r === row)
    })
    list.appendChild(row)
    _recordPick = 'system'
    syncRecordStartButton()
  }

  function recordHotkeyShort(hk) {
    return String(hk || '')
      .replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl')
      .replace(/Command|Super|Meta/g, 'Win')
      .replace(/Return/g, 'Enter')
      .replace(/Left/g, '←').replace(/Right/g, '→').replace(/Up/g, '↑').replace(/Down/g, '↓')
  }

  const RECORD_HOTKEY_DEFAULT_TIP = '点上面的框，然后直接按键盘组合键（例如 Ctrl+Alt+G）即可设置；按 Esc 取消。设置后，在任意界面按该组合键会直接开始/停止录音。'

  function applyRecordHotkeyUI(message) {
    const hk = document.getElementById('record-hotkey-input')
    const hint = document.getElementById('record-hotkey-hint')
    if (hk) hk.value = recordHotkeyShort(_recordHotkey.hotkey)
    if (!hint) return
    if (message) { hint.textContent = message; return }
    if (_recordHotkey.hotkey) {
      hint.textContent = `当前生效：${recordHotkeyShort(_recordHotkey.hotkey)}${_recordHotkey.active ? '' : '（未注册成功，可能被其它软件占用）'}；点上面的框可重新设置，按 Esc 取消。`
    } else {
      hint.textContent = '全局快捷键已关闭。' + RECORD_HOTKEY_DEFAULT_TIP
    }
  }

  async function refreshRecordHotkey() {
    try {
      if (!api || !api.shortcuts || typeof api.shortcuts.get !== 'function') return
      const r = await api.shortcuts.get()
      if (r && r.ok) {
        _recordHotkey = {
          hotkey: String(r.hotkey || ''),
          active: Boolean(r.active),
          defaultHotkey: String(r.defaultHotkey || 'CommandOrControl+Alt+G'),
        }
        applyRecordHotkeyUI()
      }
    } catch {}
  }

  function handleGlobalToggleRecord() {
    try {
      void toggleRecordFlow()
    } catch (err) {
      try { toast('全局快捷键触发失败：' + (err && err.message ? err.message : err), { kind: 'warn' }) } catch {}
    }
  }

  let _recTimer = null
  function showRecStrip(on) {
    const strip = document.getElementById('rec-strip')
    if (!strip) return
    strip.hidden = !on
    if (_recTimer) { clearInterval(_recTimer); _recTimer = null }
    if (!on) return
    const timeEl = document.getElementById('rec-strip-time')
    const limitEl = document.getElementById('rec-strip-limit')
    if (limitEl) limitEl.textContent = '02:00:00'
    const paint = () => {
      const st = window.__sbRecordState
      if (!st || !st.active) return
      if (timeEl) {
        const sec = Math.max(0, Math.floor((Date.now() - (st.startedAt || Date.now())) / 1000))
        const h = String(Math.floor(sec / 3600)).padStart(2, '0')
        const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
        const s = String(sec % 60).padStart(2, '0')
        timeEl.textContent = `${h}:${m}:${s}`
      }
      updateRecordChipLabel()
    }
    paint()
    _recTimer = setInterval(paint, 1000)
  }

  const _mediaCardState = { msg: null, running: false, file: '', kind: 'media-transcribe', taskId: null }
  let _mediaCardRenderTimer = 0
  let _mediaStarting = false

  function ensureMediaTask(file) {
    if (_mediaCardState.taskId && activeTasks.has(_mediaCardState.taskId)) return _mediaCardState.taskId
    _mediaCardState.taskId = beginTask('media', '导入视频', async () => {
      try { if (api && api.media && typeof api.media.cancel === 'function') await api.media.cancel() } catch {}
      try { if (api && api.url && typeof api.url.cancel === 'function') await api.url.cancel() } catch {}
    })
    return _mediaCardState.taskId
  }

  function mediaCardRenderSoon() {
    if (_mediaCardRenderTimer) return
    _mediaCardRenderTimer = setTimeout(() => {
      _mediaCardRenderTimer = 0
      // 第104轮补充：日志卡步进更新只重绘卡片，不把外层对话页强制滚到底部（避免每一步流程都拉低页面）
      try { renderThread({ preserveScroll: true }) } catch {}
    }, 80)
  }

  function mediaCardEnsure(kind, file, title) {
    if (_mediaCardState.msg && _mediaCardState.running) return _mediaCardState.msg
    const k = kind || 'media-transcribe'
    const msg = { role: 'assistant', kind: k, at: Date.now(), title: title || '', file: file || '', steps: [], content: '' }
    state.messages.push(msg)
    _mediaCardState.msg = msg
    _mediaCardState.running = true
    _mediaCardState.file = file || ''
    _mediaCardState.kind = k
    mediaCardRenderSoon()
    return msg
  }

  function mediaCardStep(msg, key, text, opts) {
    if (!msg) return
    const steps = Array.isArray(msg.steps) ? msg.steps : (msg.steps = [])
    const t = text === undefined ? '' : String(text)
    const o = opts && typeof opts === 'object' ? opts : {}
    const fam = mediaProgressFamily(key, t)
    // 进度族/同类批量事件：复用同一行原地更新（保留 seq/位置/running 起始时间），不逐条堆叠
    let s = fam ? steps.find((x) => x && x.progressFamily === fam) : null
    if (!s) s = steps.find((x) => x && x.key === key && String(x.text || '') === t)
    if (!s && t === '') s = steps.find((x) => x && x.key === key && !x.text)
    if (!s) {
      s = { key, text: t, kind: '', running: false, seq: steps.length + 1 }
      if (fam) s.progressFamily = fam
      steps.push(s)
    } else if (text !== undefined) {
      s.text = t
      if (fam) s.progressFamily = fam
    }
    if (o.kind !== undefined) s.kind = String(o.kind || '')
    if (o.running !== undefined) {
      s.running = !!o.running
      if (s.running && !(Number(s.startedAt) > 0)) s.startedAt = Date.now()
    }
    if (o.running) {
      for (const x of steps) {
        if (x === s) continue
        // 批量汇总行（batch-head / batch-transcribe / batch-ai-cur 等）各自代表一条仍在运行的流水线通道，
        // 不因普通阶段步骤更新而被熄灭状态灯；它们只在自身收到完成事件或 mediaCardFinish 时灭灯。
        if (/^batch-/.test(String(x.key || ''))) continue
        x.running = false
      }
    }
    mediaCardRenderSoon()
  }

  function mediaProofreadFailText(err) {
    const t = String(err || '')
    if (/403|free|quota|FreeTierOnly|AllocationQuota|额度/i.test(t)) return '模型额度不足或免费额度已用完'
    if (/401|Unauthorized|invalid.*key/i.test(t)) return 'API Key 无效或已过期'
    if (/429|rate.?limit/i.test(t)) return '请求被限流'
    return t.slice(0, 120) || '未知原因'
  }

  function mediaCardFinish(res, canceled, errText) {
    const msg = _mediaCardState.msg
    _mediaCardState.running = false
    _mediaCardState.batch = null
    _mediaCardState.jobId = ''
    stopMediaElapsedTimer()
    if (_mediaCardState.taskId) {
      endTask(_mediaCardState.taskId)
      _mediaCardState.taskId = null
    }
    if (msg) {
      for (const x of Array.isArray(msg.steps) ? msg.steps : []) x.running = false
      const r = res && typeof res === 'object' ? res : {}
      if (canceled) {
        const savedList = Array.isArray(r.results)
          ? r.results.filter((x) => x && x.ok && x.file).map((x) => String(x.file))
          : (r.ok && r.file ? [String(r.file)] : [])
        const lineText = savedList.length
          ? `已取消转写任务（已保存日志：${savedList.join('；')}）`
          : '已取消转写任务'
        mediaCardStep(msg, 'result', lineText, { running: false })
      } else if (r.ok) {
        const title = r.title || ''
        const segs = Number(r.segments) || 0
        const results = Array.isArray(r.results) ? r.results : null
        // AI 重命名成功后，卡片标题与终态行同步为新日志名（视频名在头部 media-card-head 里保留）
        if (title && !results) msg.title = title
        if (r.proofreadError) {
          mediaCardStep(msg, 'proofread', `转写成功，AI 修正失败：${mediaProofreadFailText(r.proofreadError)}（转写稿已保留，可换模型或充值后重试；AI 修正失败，保留原文件名）`, { kind: 'err', running: false })
        } else if (r.offline || (r.proofread && r.proofread.offline)) {
          mediaCardStep(msg, 'proofread', String((r.proofread && r.proofread.note) || r.note || '离线模式：仅纯引擎转写，跳过 AI 修正与命名'), { running: false })
        } else if (r.proofreadSkipped) {
          mediaCardStep(msg, 'proofread', '未检测到有效语音内容，已自动跳过 AI 修正', { running: false })
        } else if (r.proofread) {
          mediaCardStep(msg, 'proofread', 'AI 修正完成', { running: false })
          if (r.renamed && title) mediaCardStep(msg, 'rename-done', `AI 已重命名日志：${title}`, { running: false })
          else if (r.renameSkipped || r.renameError) mediaCardStep(msg, 'rename-skip', 'AI 命名失败，保留原文件名', { running: false })
        }
        // 终态行：必须显示「日志保存成功 + 完整日志路径」（批量列出各篇路径）
        if (results) {
          const saved = results.filter((x) => x && x.ok !== false && x.file).map((x) => String(x.file))
          const okCount = results.filter((x) => x && x.ok).length
          const shown = saved.slice(0, 20)
          const tail = saved.length > shown.length ? ` 等共 ${saved.length} 篇` : ''
          const lineText = shown.length
            ? `日志保存成功（共 ${saved.length} 篇，成功 ${okCount}/${results.length}）：${shown.join('；')}${tail}`
            : `转写完成（成功 ${okCount}/${results.length}），但未取得日志路径`
          mediaCardStep(msg, 'result', lineText, { running: false })
        } else {
          const file = String(r.file || '')
          const head = `转写完成${title ? '：' + title : ''} · 段数 ${segs}`
          mediaCardStep(msg, 'result', file ? `${head} · 日志保存成功：${file}` : `${head} · 日志保存成功（未返回路径）`, { running: false })
        }
      } else {
        const err = errText || r.error || r.detail || r.message || '未知原因'
        const paused = r.paused === true || r.fatal === true || /vision-thinking-budget-exhausted|思考预算耗尽|只输出了思考过程/.test(String(err))
        if (paused) {
          let msgText = String(r.detail || r.proofreadError || err || '').replace(/^vision-thinking-budget-exhausted[:：]?\s*/, '').trim()
          if (!msgText || /^vision-thinking-budget-exhausted$/.test(msgText)) msgText = '画面识别思考预算耗尽，已暂停任务（请提高预算或更换识图模型后重试）'
          if (!/已暂停/.test(msgText)) msgText = '画面识别思考预算耗尽，已暂停任务：' + msgText
          mediaCardStep(msg, 'result', `已暂停任务：${msgText}`, { kind: 'err', running: false })
        } else {
          mediaCardStep(msg, 'result', `转写失败：${err}`, { kind: 'err', running: false })
        }
      }
    }
    syncMediaStartButton()
    mediaCardRenderSoon()
  }

  function mediaStageKey(stage) {
    const s = String(stage || '')
    if (s === 'canceled' || s === 'canceling' || s === 'cancel') return 'canceled'
    if (s === 'probe') return 'probe'
    if (s === 'transcribe') return 'transcribe'
    if (s === 'proofread') return 'proofread'
    if (s === 'download') return 'download'
    if (s === 'save') return 'save'
    if (s === 'done') return 'result'
    return s || 'stage'
  }

  function subscribeMediaEventsOnce() {
    if (subscribeMediaEventsOnce.done) return
    if (!api || !api.media || typeof api.media.onEvent !== 'function') return
    subscribeMediaEventsOnce.done = true
    try {
      api.media.onEvent((ev) => {
        if (!ev) return
        const status = document.getElementById('media-status')
        const text = ev.message || ev.text || ev.stage || ''
        if (status && text && ev.type !== 'done' && ev.type !== 'fail') status.textContent = String(text).slice(0, 140)
        if (ev.type === 'start') {
          const file = ev.file || ''
          const isUrl = /^https?:\/\//i.test(String(file))
          ensureMediaTask(file)
          _mediaCardState.jobId = ev.jobId || ''
          _mediaCardState.batch = ev.batch && Number(ev.total) > 1
            ? { total: Number(ev.total) || 0, downloaded: 0, transcoded: 0, aiDone: 0, aiFailed: 0, aiCanceled: 0, index: 0 }
            : null
          const msg = mediaCardEnsure(isUrl ? 'url-transcribe' : 'media-transcribe', file, ev.name || '')
          if (msg) {
            if (ev.title) msg.title = String(ev.title).slice(0, 160)
            msg.source = String(ev.source || (isUrl ? 'url' : (ev.batch && Number(ev.total) > 1 ? 'batch' : 'local')))
            if (file && /\.(mp3|wav|m4a|aac|flac|ogg|opus|wma)$/i.test(String(file))) msg.mediaKind = 'audio'
          }
          const startText = isUrl
            ? `网址转写：${ev.name || file}`
            : `开始转成文字：${ev.name || file}${ev.batch && ev.total > 1 ? ` 等 ${ev.total} 个文件` : ''}`
          mediaCardStep(msg, 'start', startText, { running: true })
          syncMediaStartButton()
          return
        }
        // 第104轮（§15）：批量队列事件（batch）堆叠成固定汇总行 + 同类阶段行，不逐文件平铺
        if (ev.type === 'batch') {
          if (!_mediaCardState.running && !_mediaStarting) return
          const msg = mediaCardEnsure(_mediaCardState.kind, _mediaCardState.file, '')
          const type = String(ev.stage || '')
          const idx = Number(ev.index) || 0
          const total = Number(ev.total) || 0
          const name = String(ev.name || '')
          const b = _mediaCardState.batch || (_mediaCardState.batch = { total: total || 0, downloaded: 0, transcoded: 0, aiDone: 0, aiFailed: 0, aiCanceled: 0, index: 0 })
          if (total > 0) b.total = total
          const T = b.total || total || 1
          if (type === 'local-pick') {
            // 本地文件批量转码：只更新队头行，不显示「下载中/下载成功」
            b.index = idx || b.index
            mediaCardStep(msg, 'batch-head', `正在处理第 ${idx || b.index}/${T} 个：${name}`, { running: true })
          } else if (type === 'download-start') {
            b.index = idx || b.index
            mediaCardStep(msg, 'batch-head', `正在处理第 ${idx || b.index}/${T} 个：${name}`, { running: true })
            mediaCardStep(msg, 'batch-download', `下载中：${name}（已完成 ${b.downloaded}/${T}）`, { running: true })
          } else if (type === 'download-done') {
            b.downloaded += 1
            mediaCardStep(msg, 'batch-download', `下载完成 ${b.downloaded}/${T} · 最近：${name}`, { running: false })
          } else if (type === 'transcode-start') {
            b.index = idx || b.index
            mediaCardStep(msg, 'batch-head', `正在处理第 ${idx || b.index}/${T} 个：${name}`, { running: true })
            mediaCardStep(msg, 'batch-transcribe', `正在转写：${name}（已完成 ${b.transcoded}/${T}）`, { running: true })
          } else if (type === 'transcode-done') {
            b.transcoded += 1
            mediaCardStep(msg, 'batch-queue', `转码已完成 ${b.transcoded}/${T}`, { running: false })
            mediaCardStep(msg, 'batch-transcribe', `转写完成 ${b.transcoded}/${T} · 最近：${name}`, { running: false })
            if (b.transcoded >= T) mediaCardStep(msg, 'batch-head', `已转写完全部 ${T}/${T} 个文件`, { running: false })
          } else if (type === 'ai-start') {
            mediaCardStep(msg, 'batch-ai-cur', `AI 修正中：${name}（已完成 ${b.aiDone}/${T}）`, { running: true })
          } else if (type === 'ai-done') {
            b.aiDone += 1
            mediaCardStep(msg, 'batch-ai-cur', `AI 修正完成 ${b.aiDone}/${T} · 最近：${name}`, { running: false })
            mediaCardStep(msg, 'batch-ai', `AI 修正：已完成 ${b.aiDone}/${T} · 失败 ${b.aiFailed} · 未修正 ${b.aiCanceled}`, { running: false })
          } else if (type === 'job-failed') {
            const lane = String(ev.lane || '')
            if (lane === 'ai') {
              b.aiFailed += 1
              mediaCardStep(msg, 'batch-ai', `AI 修正：已完成 ${b.aiDone}/${T} · 失败 ${b.aiFailed} · 未修正 ${b.aiCanceled}`, { running: false })
            }
            mediaCardStep(msg, 'batch-fail', `失败：${name}${ev.error ? '（' + String(ev.error).slice(0, 80) + '）' : ''}`, { kind: 'err', running: false })
          } else if (type === 'job-canceled') {
            if (String(ev.lane || '') === 'ai') {
              b.aiCanceled += 1
              mediaCardStep(msg, 'batch-ai', `AI 修正：已完成 ${b.aiDone}/${T} · 失败 ${b.aiFailed} · 未修正 ${b.aiCanceled}`, { running: false })
            }
            mediaCardStep(msg, 'canceled', `正在取消：${name}`, { running: false })
          } else if (type === 'frame-fatal') {
            mediaCardStep(msg, 'frame-fatal', '画面识别思考预算耗尽，已暂停任务', { kind: 'err', running: false })
          }
          return
        }
        if (ev.type === 'stage') {
          // 录音进程日志（stage=record）不属于转码日志卡；没有进行中的转写任务时也不凭空建卡
          if (ev.stage === 'record') return
          if (BATCH_STAGE_TYPES.has(String(ev.stage || ''))) return // 批量阶段由 batch 事件堆叠处理，避免重复平铺
          if (!_mediaCardState.running && !_mediaStarting) return
          if (ev.stage === 'queued') {
            // 排队事件属于另一个等待中的任务：不写进当前运行中的日志卡（提交时已 toast 提示队列位次）
            if (ev.jobId && _mediaCardState.running && _mediaCardState.jobId && String(ev.jobId) !== String(_mediaCardState.jobId)) return
            const qmsg = mediaCardEnsure(_mediaCardState.kind, _mediaCardState.file, '')
            mediaCardStep(qmsg, 'queued', String(text || '排队中…'), { running: false })
            return
          }
          const msg = mediaCardEnsure(_mediaCardState.kind, _mediaCardState.file, '')
          if (msg) {
            // 占位标题「网址转写」在下载解析出真实标题后替换
            if (ev.title && (!msg.title || msg.title === '网址转写')) msg.title = String(ev.title).slice(0, 160)
            if (ev.source && !msg.source) msg.source = String(ev.source)
          }
          const key = mediaStageKey(ev.stage)
          if (key === 'result') {
            mediaCardStep(msg, 'result', String(text || '转写完成'), { running: false })
          } else if (key === 'canceled') {
            // 取消进行中：明确提示「正在取消」，不当作普通运行步骤脉冲
            mediaCardStep(msg, 'canceled', String(text || '已请求取消：正在停止当前转写任务…'), { running: false })
          } else {
            mediaCardStep(msg, key, String(text || ev.stage || ''), { running: true })
          }
          return
        }
        if (ev.type === 'done') {
          const res = ev.result && typeof ev.result === 'object' ? ev.result : {}
          mediaCardEnsure(_mediaCardState.kind, _mediaCardState.file, '')
          const title = res.title || ev.title || res.file || ev.file || ''
          const canceledDone = Boolean(res.canceled)
          if (canceledDone) { try { mediaCardStep(_mediaCardState.msg, 'cancel-progress', '正在取消：已请求停止转写任务…', { running: false }) } catch {} }
          if (canceledDone) {
            if (status) status.textContent = '已取消转写任务'
            toast('已取消转写任务', { kind: 'ok' })
          } else {
            if (status) status.textContent = '转写完成' + (title ? '：' + title : '')
            toast('转写完成' + (title ? '：' + title : ''), { kind: 'ok' })
          }
          mediaCardFinish(res, canceledDone)
          try { void loadCoursePickerItems() } catch {}
          try { if (typeof fillOutlineSources === 'function') void fillOutlineSources() } catch {}
        } else if (ev.type === 'fail') {
          const res = ev.result && typeof ev.result === 'object' ? ev.result : {}
          const canceled = Boolean(res.canceled) || res.error === 'canceled' || /^canceled$/i.test(String(res.error || ev.error || ''))
          const err = res.error || ev.error || ev.text || '未知原因'
          if (status) status.textContent = canceled ? '已取消转写' : '转写失败：' + err
          if (!canceled) toast('转写失败：' + err, { kind: 'warn' })
          mediaCardEnsure(_mediaCardState.kind, _mediaCardState.file, '')
          mediaCardFinish(res, canceled, err)
        }
      })
    } catch {}
  }

  async function restoreMediaCurrent() {
    try {
      // 第104轮补充：已有进行中的日志卡（正在转写）时，不再用 job 快照覆盖实时步骤（避免进行中再打开导入视频弹窗时刷新覆盖当前卡片）
      if (_mediaCardState && _mediaCardState.running) { syncMediaStartButton(); return }
      if (!api || !api.media || typeof api.media.current !== 'function') return
      const r = await api.media.current()
      let job = r && r.ok ? r.job : null
      if (!job && api.url && typeof api.url.current === 'function') {
        try {
          const ur = await api.url.current()
          if (ur && ur.ok && ur.job) job = ur.job
        } catch {}
      }
      if (!job) {
        if (!_mediaCardState.running) syncMediaStartButton()
        return
      }
      const files = Array.isArray(job.files) ? job.files : []
      const file = job.current || files[0] || ''
      const running = !job.finished
      if (running) ensureMediaTask(file)
      const msg = mediaCardEnsure(job.kind === 'url' ? 'url-transcribe' : 'media-transcribe', file, job.batch ? `批量转写（${files.length} 个文件）` : '')
      if (Array.isArray(job.steps) && job.steps.length) {
        const restoreNow = Date.now()
        const jobStart = Number(job.startedAt) > 0 ? Number(job.startedAt) : restoreNow
        msg.steps = job.steps.map((s, i) => ({
          key: 'restored-' + i,
          text: String((s && s.text) || ''),
          kind: s && s.kind === 'err' ? 'err' : '',
          running: !!(s && s.running),
          startedAt: s && Number(s.startedAt) > 0 ? Number(s.startedAt) : (s && s.running ? jobStart : 0),
        }))
      } else {
        mediaCardStep(msg, 'start', `正在转写：${file || '任务'}`, { running })
      }
      _mediaCardState.running = running
      if (job.terminal && job.terminal.text) {
        mediaCardStep(msg, 'result', String(job.terminal.text), { kind: job.terminal.canceled ? '' : 'err', running: false })
      }
      syncMediaStartButton()
      mediaCardRenderSoon()
    } catch {}
  }

  async function restoreRecordState() {
    try {
      if (!api || !api.audio || typeof api.audio.current !== 'function') return
      const r = await api.audio.current()
      const rec = r && r.recording
      if (rec) {
        if (!(window.__sbRecordState && window.__sbRecordState.active)) {
          window.__sbRecordState = {
            active: true,
            startedAt: Number(rec.startedAt) || Date.now(),
            minMs: (Number(rec.minSeconds) || 30) * 1000,
            stopPending: false,
            stopTimer: 0,
            path: rec.outPath || '',
            taskId: beginTask('record', '录制课程', () => stopRecordFlow(false, { force: true, discard: true })),
          }
        }
        syncRecordButtonState(true)
        showRecStrip(true)
        updateRecordChipLabel()
      } else if (window.__sbRecordState && window.__sbRecordState.active && !_recordStopInFlight) {
        if (window.__sbRecordState.taskId) endTask(window.__sbRecordState.taskId)
        window.__sbRecordState = { active: false }
        syncRecordButtonState(false)
        showRecStrip(false)
      }
    } catch {}
  }

  async function startRecordFlow() {
    try {
      const hint = document.getElementById('record-hint')
      if (!api || !api.audio || typeof api.audio.startRecord !== 'function') {
        if (hint) hint.textContent = '录音服务未连接：请确认应用主进程已启动，并允许系统音频采集。'
        toast('录音服务未连接', { kind: 'warn' })
        return
      }
      if (!(await ensurePerfTested())) {
        if (hint) hint.textContent = '已取消：请先完成性能测试'
        syncRecordButtonState(false)
        return
      }
      if (hint) hint.textContent = '正在开始录制系统音频…'
      const r = await api.audio.startRecord({ seconds: 7200, name: '系统音频' })
      if (!r || r.ok === false) {
        const msg = friendlyApiError(r, '未知原因')
        if (hint) hint.textContent = '开始录音失败：' + msg
        toast('开始录音失败：' + msg, { kind: 'warn' })
        return
      }
      window.__sbRecordState = {
        active: true,
        startedAt: Number(r.startedAt) || Date.now(),
        minMs: (Number(r.minSeconds) || 30) * 1000,
        stopPending: false,
        stopTimer: 0,
        path: (r && r.path) || '',
        taskId: beginTask('record', '录制课程', () => stopRecordFlow(false, { force: true, discard: true })),
      }
      syncRecordButtonState(true)
      closeRecordModal()
      showRecStrip(true)
      updateRecordChipLabel()
      toast('已开始录音；录制中可随时点「强制停止录音」中途停止（中途停止不保存任何内容）', { kind: 'ok' })
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      const hint = document.getElementById('record-hint')
      if (hint) hint.textContent = '开始录音失败：' + msg
      toast('开始录音失败：' + msg, { kind: 'warn' })
    }
  }

  let _recordStopInFlight = false
  function scheduleRecordAutoStop(st, delayMs) {
    if (!st || !st.active) return
    if (st.stopTimer) clearTimeout(st.stopTimer)
    st.stopTimer = setTimeout(() => {
      if (window.__sbRecordState !== st || !st.active) return
      st.stopPending = false
      st.stopTimer = 0
      void stopRecordFlow(true)
    }, Math.max(0, delayMs) + 80)
  }

  async function stopRecordFlow(force = false, opts = {}) {
    const st = window.__sbRecordState
    if (!st || !st.active) return
    if (_recordStopInFlight) return
    const minMs = Number(st.minMs) || 30000
    const elapsedMs = Math.max(0, Date.now() - (Number(st.startedAt) || Date.now()))
    const discard = Boolean(opts && opts.discard) || elapsedMs < minMs
    if (!discard && !force && elapsedMs < minMs) return // 理论不会走到：不足最短时长一律按中途强制停止丢弃处理
    if (!api || !api.audio || typeof api.audio.stopRecord !== 'function') {
      toast('录音服务未连接', { kind: 'warn' })
      return
    }
    _recordStopInFlight = true
    try {
      if (st.stopTimer) { clearTimeout(st.stopTimer); st.stopTimer = 0 }
      st.stopPending = false
      updateRecordChipLabel()
      if (discard) {
        // 中途强制停止：杀录制进程并丢弃录音文件，不保存、不转写、不产生日志/对话记录
        toast('正在强制停止录音（不保存）…')
        try { await api.audio.stopRecord({ force: true, discard: true }) } catch {}
        const discardTaskId = st.taskId
        window.__sbRecordState = { active: false }
        syncRecordButtonState(false)
        showRecStrip(false)
        endTask(discardTaskId)
        toast('已强制停止录音：本次录音不保存、不转写', { kind: 'ok' })
        return
      }
      toast('正在停止录音…')
      const r = await api.audio.stopRecord({ force: true, discard: false })
      if (r && r.error === 'record-too-short') {
        // 兜底：后端仍判过短 → 按中途强制停止丢弃
        try { await api.audio.stopRecord({ force: true, discard: true }) } catch {}
        const recordTaskId = st.taskId
        window.__sbRecordState = { active: false }
        syncRecordButtonState(false)
        showRecStrip(false)
        endTask(recordTaskId)
        toast('已强制停止录音：本次录音不保存、不转写', { kind: 'ok' })
        return
      }
      const recordTaskId = st.taskId
      if (!r || r.ok === false) {
        window.__sbRecordState = { active: false }
        syncRecordButtonState(false)
        showRecStrip(false)
        endTask(recordTaskId)
        toast('停止录音失败：' + friendlyApiError(r, '未知原因'), { kind: 'warn' })
        return
      }
      window.__sbRecordState = { active: false }
      syncRecordButtonState(false)
      showRecStrip(false)
      const file = (r && (r.path || r.file)) || ''
      if (file && api.media && typeof api.media.transcribe === 'function') {
        if (!(await ensurePerfTested())) {
          endTask(recordTaskId)
          toast('已取消转写：请先完成性能测试', { kind: 'warn' })
          return
        }
      }
      toast('录音已保存，开始转成文字…', { kind: 'ok' })
      if (file && api.media && typeof api.media.transcribe === 'function') {
        subscribeMediaEventsOnce()
        const tr = await api.media.transcribe({ file })
        if (tr && tr.ok === false) toast('录音转写失败：' + friendlyApiError(tr, '未知原因'), { kind: 'warn' })
        else {
          ensureMediaTask(file)
          toast('录音转写任务已提交', { kind: 'ok' })
        }
        endTask(recordTaskId)
      } else {
        endTask(recordTaskId)
        if (file) toast('录音已保存：' + file, { kind: 'ok' })
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      if (st && st.taskId) endTask(st.taskId)
      window.__sbRecordState = { active: false }
      syncRecordButtonState(false)
      showRecStrip(false)
      toast('停止录音失败：' + msg, { kind: 'warn' })
    } finally {
      _recordStopInFlight = false
    }
  }

  function toggleRecordFlow() {
    if (window.__sbRecordState && window.__sbRecordState.active) return stopRecordFlow()
    return startRecordFlow()
  }
  window.__sbToggleRecord = toggleRecordFlow

  const HOTKEY_MOD_LABELS = { Control: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' }

  function hotkeyModsOf(event) {
    const mods = []
    const labels = []
    if (event.ctrlKey) { mods.push('CommandOrControl'); labels.push('Ctrl') }
    if (event.altKey) { mods.push('Alt'); labels.push('Alt') }
    if (event.shiftKey) { mods.push('Shift'); labels.push('Shift') }
    if (event.metaKey) { mods.push('Super'); labels.push('Win') }
    return { mods, labels }
  }

  function hotkeyKeyOf(event) {
    const key = String(event.key || '')
    if (!key || HOTKEY_MOD_LABELS[key]) return { key: '', label: '' }
    const map = {
      ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
      Escape: 'Esc', Enter: 'Return', Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab',
      Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
    }
    let accKey = key
    let label = key
    if (map[key]) { accKey = map[key]; label = key === ' ' ? 'Space' : map[key] }
    else if (/^[a-z]$/i.test(key)) { accKey = key.toUpperCase(); label = accKey }
    else if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(key)) { accKey = key.toUpperCase(); label = accKey }
    else if (key.length > 1) return null
    return { key: accKey, label }
  }

  // 捕获按键：纯修饰键 / 无修饰单键也会返回可展示的预览与明确原因，不再静默 return
  function recordEventToAccelerator(event) {
    const { mods, labels } = hotkeyModsOf(event)
    const isModKey = !!HOTKEY_MOD_LABELS[event.key]
    if (isModKey) {
      const preview = labels.length ? labels.join(' + ') : (HOTKEY_MOD_LABELS[event.key] || event.key)
      return { error: 'modifier-only', preview, label: preview }
    }
    const k = hotkeyKeyOf(event)
    if (!k) return null
    if (!mods.length) return { error: 'no-mod', preview: k.label, label: k.label }
    const preview = labels.concat([k.label]).join(' + ')
    return { acc: mods.concat([k.key]).join('+'), preview, label: preview }
  }

  function initRecordShellOnce() {
    if (_recordShellReady) return
    _recordShellReady = true
    const startBtn = document.getElementById('btn-record-start')
    if (startBtn) {
      startBtn.addEventListener('click', () => {
        void startRecordFlow()
      })
    }
    // 订阅主进程全局快捷键 app:toggle-record（只订阅一次）
    if (!_recordHotkeyUnsub && api && api.shortcuts && typeof api.shortcuts.onToggleRecord === 'function') {
      try {
        const unsub = api.shortcuts.onToggleRecord(() => { handleGlobalToggleRecord() })
        if (typeof unsub === 'function') _recordHotkeyUnsub = unsub
      } catch {}
    }
    void refreshRecordHotkey()
    const clearBtn = document.getElementById('btn-record-hotkey-clear')
    const hk = document.getElementById('record-hotkey-input')
    const pressedMods = new Set()
    const modsPreview = () => {
      const order = ['Control', 'Alt', 'Shift', 'Meta']
      return order.filter((k) => pressedMods.has(k)).map((k) => HOTKEY_MOD_LABELS[k]).join(' + ')
    }
    const exitCapture = (restore) => {
      pressedMods.clear()
      if (!hk) return
      hk.classList.remove('capturing')
      hk.placeholder = '点这里，然后按键盘上的组合键'
      if (restore !== false) {
        applyRecordHotkeyUI()
        void refreshRecordHotkey()
      }
    }
    const enterCapture = () => {
      if (!hk) return
      pressedMods.clear()
      hk.classList.add('capturing')
      hk.value = ''
      hk.placeholder = '请按下要使用的组合键…'
      const hint = document.getElementById('record-hotkey-hint')
      if (hint) hint.textContent = '正在等待按键…按 Ctrl / Alt / Shift + 任意普通键即可保存（Esc 取消）'
    }
    if (clearBtn && hk) {
      clearBtn.addEventListener('click', async () => {
        clearBtn.disabled = true
        try {
          if (api && api.shortcuts && typeof api.shortcuts.set === 'function') {
            const r = await api.shortcuts.set('')
            if (r && r.ok) {
              _recordHotkey = { hotkey: '', active: false, defaultHotkey: _recordHotkey.defaultHotkey }
              exitCapture(false)
              applyRecordHotkeyUI('已关闭全局快捷键。' + RECORD_HOTKEY_DEFAULT_TIP)
            } else {
              const msg = (r && r.error) || '未知原因'
              applyRecordHotkeyUI('关闭快捷键失败：' + msg)
              toast('关闭快捷键失败：' + msg, { kind: 'warn' })
            }
          } else {
            hk.value = ''
            hk.classList.remove('capturing')
            toast('快捷键服务未连接', { kind: 'warn' })
          }
        } catch (err) {
          toast('关闭快捷键失败：' + (err && err.message ? err.message : err), { kind: 'warn' })
        } finally {
          clearBtn.disabled = false
        }
      })
    }
    if (hk) {
      hk.addEventListener('click', enterCapture)
      hk.addEventListener('focus', enterCapture)
      hk.addEventListener('blur', () => { if (hk.classList.contains('capturing')) exitCapture() })
      hk.addEventListener('keyup', (event) => {
        if (!hk.classList.contains('capturing')) return
        if (!HOTKEY_MOD_LABELS[event.key]) return
        pressedMods.delete(event.key)
        // 松开后保留最近组合预览，仅当仍有修饰键按住时更新
        const left = modsPreview()
        if (left) hk.value = left
      })
      hk.addEventListener('keydown', async (event) => {
        if (!hk.classList.contains('capturing')) return
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape') { exitCapture(); hk.blur(); return }
        const hint = document.getElementById('record-hotkey-hint')
        if (HOTKEY_MOD_LABELS[event.key]) {
          pressedMods.add(event.key)
          const preview = modsPreview() || HOTKEY_MOD_LABELS[event.key]
          hk.value = preview
          if (hint) hint.textContent = `已按下：${preview} —— 还需要一个普通键（如 A~Z、F1~F12）才能保存`
          return
        }
        const got = recordEventToAccelerator(event)
        if (!got) return
        if (got.error === 'modifier-only') {
          hk.value = got.preview
          if (hint) hint.textContent = `已按下：${got.preview} —— 还需要一个普通键（如 A~Z、F1~F12）才能保存`
          return
        }
        if (got.error === 'no-mod') {
          hk.value = got.preview
          if (hint) hint.textContent = `单键「${got.preview}」不能作为全局快捷键，请加上 Ctrl / Alt / Shift（例如 Ctrl+${got.preview}）`
          return
        }
        hk.value = got.preview
        if (hint) hint.textContent = '正在应用 ' + got.preview + ' …'
        try {
          if (!api || !api.shortcuts || typeof api.shortcuts.set !== 'function') throw new Error('快捷键服务未连接')
          const r = await api.shortcuts.set(got.acc)
          if (r && r.ok) {
            _recordHotkey = { hotkey: String(r.hotkey || got.acc), active: Boolean(r.active), defaultHotkey: _recordHotkey.defaultHotkey }
            exitCapture(false)
            applyRecordHotkeyUI('已生效：' + recordHotkeyShort(_recordHotkey.hotkey))
          } else {
            const msg = (r && r.error) || '快捷键注册失败'
            exitCapture(false)
            applyRecordHotkeyUI('设置失败：' + msg)
            toast('设置失败：' + msg, { kind: 'warn' })
          }
        } catch (err) {
          exitCapture(false)
          const msg = err && err.message ? err.message : String(err)
          if (hint) hint.textContent = '设置失败：' + msg
          toast('设置失败：' + msg, { kind: 'warn' })
        }
      })
    }
    void restoreRecordState()
  }
  window.__sbRecordDebug = {
    trigger: () => handleGlobalToggleRecord(),
    getHotkey: () => ({ ..._recordHotkey }),
    refreshHotkey: () => refreshRecordHotkey(),
  }

  function closeRecordModal() {
    const mask = document.getElementById('modal-record')
    const finish = () => {
      if (mask) { uiClearMotion(mask); const p = uiMaskPanel(mask); if (p && p !== mask) uiClearMotion(p); mask.hidden = true }
      _recordPick = null
      detachRecordListeners()
      syncRecordButtonState(Boolean(window.__sbRecordState && window.__sbRecordState.active))
      syncPanelBodyClasses()
    }
    if (mask && !mask.hidden) uiLeaveMask(mask, finish)
    else finish()
  }

  /* ---------- §1.11 导入视频弹窗（本地文件 / 拖入 / 视频网址） ---------- */

  let _mediaPick = null
  let _mediaPicks = []
  let _mediaShellReady = false

  function fmtFileSize(bytes) {
    const n = Number(bytes) || 0
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`
    if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
    return `${n} B`
  }

  function mediaFilePath(file) {
    try {
      if (typeof window.electronPath === 'function') {
        const p = window.electronPath(file)
        if (p) return p
      }
    } catch {}
    return (file && file.path) || ''
  }

  function friendlyApiError(r, fallback) {
    const obj = r && typeof r === 'object' ? r : null
    const code = obj ? String(obj.error || '') : ''
    const map = {
      'audio-core-missing': '录音核心未就绪（core/audio.js）',
      'media-core-missing': '媒体转写核心未就绪（core/media.js）',
      'media-batch-core-missing': '批量转写核心未就绪（core/media-batch.js）',
      'capture-core-missing': '视频抓取核心未就绪（core/capture.js）',
      'url-core-missing': '网址下载核心未就绪（core/urldl.js）',
      'urldl-core-missing': '网址下载核心未就绪（core/urldl.js）',
      'engine-missing': '网址下载引擎未就绪（core/urldl.js）',
      'bad-url': '这不是一个有效的网址（要以 http:// 或 https:// 开头）',
      'no-url': '没识别到网址：请粘贴包含 http:// 或 https:// 的视频网址或分享文案',
      'not-media': '下载到的是网页/非媒体文件，不是可播放的视频或音频',
      'douyin-parse-failed': '抖音链接解析失败',
      'yt-dlp-missing': '缺少 yt-dlp 下载组件',
      'file-not-found': '找不到文件',
      'unsupported-format': '不支持的文件格式',
      busy: '已有转写任务在进行，请等它完成或先取消',
      'no-file': '请选择本地文件或粘贴视频网址',
      'no-job': '当前没有正在运行的转写任务',
      'not-lesson': '当前页面不是课程页',
      'no-extension': '浏览器扩展未连接',
      canceled: '已取消',
      'download-failed': '下载失败',
      'audio-unavailable': '当前系统没有可用的音频输出设备',
    }
    if (code && map[code]) {
      const detail = obj && obj.detail ? String(obj.detail) : ''
      const extra = detail && !/未就绪/.test(detail) && !map[code].includes(detail) ? '：' + detail : ''
      return map[code] + extra
    }
    if (obj) {
      const raw = obj.message || obj.detail || obj.error || ''
      if (raw) return String(raw)
    }
    return fallback || '未知原因'
  }

  function isValidVideoUrl(value) {
    const v = extractUrlFromText(value) || String(value || '').trim()
    if (!/^https?:\/\/[^\s]+/i.test(v)) return false
    try {
      const u = new URL(v)
      return Boolean(u.hostname) && (u.hostname.includes('.') || u.hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname))
    } catch { return false }
  }

  function syncMediaStartButton() {
    const btn = document.getElementById('btn-media-start')
    if (!btn) return
    const url = document.getElementById('url-input')
    const raw = url ? String(url.value || '').trim() : ''
    const extracted = raw ? extractUrlFromText(raw) : ''
    const urlOk = Boolean(extracted && isValidVideoUrl(extracted))
    const fileOk = _mediaPicks.length > 0
    // 第104轮补充：转码任务进行中仍允许继续提交——后端统一 FIFO 队列会返回「已加入转写队列（第 N 位）」，
    // 不再因已有任务而禁用按钮或误报失败（仅提交请求进行中时禁用，防重复点击）。
    const submitting = !!_mediaStarting
    btn.disabled = submitting || !(fileOk || urlOk)
    btn.textContent = submitting ? '提交中…' : '开始转成文字'
    btn.title = submitting ? '正在提交转写任务…' : ''
    const st = document.getElementById('url-status')
    if (st && raw && !extracted && !fileOk && /[\s\u4e00-\u9fff]/.test(raw)) {
      st.textContent = '没识别到网址：请粘贴包含 http:// 或 https:// 的视频网址或分享文案'
      st.classList.add('err')
    } else if (st && extracted && st.textContent && /没识别到网址/.test(st.textContent)) {
      st.textContent = ''
      st.classList.remove('err')
    }
  }

  // 输入/粘贴/失焦时从分享文案自动提取网址并回填（让用户看到抽成了什么）
  function maybeExtractUrlInput(input, opts) {
    if (!input) return ''
    const raw = String(input.value || '')
    const ex = extractUrlFromText(raw)
    const st = document.getElementById('url-status')
    if (ex && ex !== raw.trim()) {
      input.value = ex
      try { input.setSelectionRange(ex.length, ex.length) } catch {}
      if (st) { st.textContent = '已从文案中提取网址：' + ex; st.classList.remove('err') }
      input.classList.remove('invalid')
      syncMediaStartButton()
      return ex
    }
    if (!ex && raw.trim() && opts && opts.final && /[\s\u4e00-\u9fff]/.test(raw)) {
      if (st) { st.textContent = '没识别到网址：请粘贴包含 http:// 或 https:// 的视频网址或分享文案'; st.classList.add('err') }
    }
    return ex
  }

  function renderMediaPickList() {
    const box = document.getElementById('media-picked')
    const list = document.getElementById('media-picked-list')
    const count = document.getElementById('media-picked-count')
    if (!box || !list) return
    list.innerHTML = ''
    const n = _mediaPicks.length
    box.hidden = n === 0
    const empty = document.getElementById('media-drop-empty')
    if (empty) empty.hidden = n > 0
    const drop = document.getElementById('media-drop')
    if (drop) drop.classList.toggle('has-files', n > 0)
    const total = _mediaPicks.reduce((sum, it) => sum + (Number(it.size) || 0), 0)
    if (count) count.textContent = `${n} 个文件 · 共 ${(total / (1024 * 1024)).toFixed(1)} MB`
    for (let i = 0; i < n; i++) {
      const it = _mediaPicks[i]
      const row = el('div', 'media-picked-item')
      row.appendChild(el('span', 'media-picked-item-name', it.name || '未命名文件'))
      row.appendChild(el('span', 'media-picked-item-size', fmtFileSize(it.size)))
      const del = el('button', 'media-picked-item-del', '×')
      del.type = 'button'
      del.title = '移除'
      del.addEventListener('click', () => {
        _mediaPicks.splice(i, 1)
        renderMediaPickList()
      })
      row.appendChild(del)
      list.appendChild(row)
    }
    syncMediaStartButton()
  }

  function resetMediaPickState() {
    _mediaPick = null
    _mediaPicks = []
  }

  function onMediaStartClick() {
    if (typeof window.startMediaTranscode === 'function') {
      try { window.startMediaTranscode() } catch (err) { console.error('[media] 启动失败', err) }
      return
    }
    void startMediaTranscodeFlow()
  }

  async function startMediaTranscodeFlow() {
    const status = document.getElementById('media-status')
    let ack = null
    try {
      const urlInput = document.getElementById('url-input')
      const rawUrlInput = urlInput ? String(urlInput.value || '').trim() : ''
      const url = extractUrlFromText(rawUrlInput) || rawUrlInput
      if (url && isValidVideoUrl(url)) {
        if (urlInput && urlInput.value.trim() !== url) urlInput.value = url
        if (!(await ensurePerfTested())) {
          if (status) status.textContent = '已取消：请先完成性能测试'
          syncMediaStartButton()
          return
        }
        if (!api || !api.url || typeof api.url.transcribe !== 'function') {
          if (status) status.textContent = '网址转写服务未连接：请确认应用主进程已启动'
          toast('网址转写服务未连接', { kind: 'warn' })
          return
        }
        subscribeMediaEventsOnce()
        _mediaStarting = true
        syncMediaStartButton()
        if (status) status.textContent = '正在解析视频网址…'
        const r = await api.url.transcribe({ url })
        _mediaStarting = false
        if (!r || r.ok === false) {
          if (r && r.error === 'busy') {
            await restoreMediaCurrent()
            if (status) status.textContent = '已有转写任务正在进行，请查看对话区转码日志卡，或点「取消」后重试'
            syncMediaStartButton()
            return
          }
          const msg = friendlyApiError(r, '未知原因')
          if (status) status.textContent = '网址转写失败：' + msg
          toast('网址转写失败：' + msg, { kind: 'warn' })
          syncMediaStartButton()
          return
        }
        if (r.started) {
          ensureMediaTask(url)
          toast(r.queued ? `已加入转写队列（第 ${r.position || 1} 位），轮到后自动开始` : '已开始转成文字，可在对话区查看转码日志', { kind: 'ok' })
          closeMediaModal()
          return
        }
        const title = (r && (r.title || r.file || r.name)) || ''
        if (status) status.textContent = '转写完成' + (title ? '：' + title : '')
        toast('转写完成' + (title ? '：' + title : ''), { kind: 'ok' })
        closeMediaModal()
        return
      }
      const files = _mediaPicks.map((p) => p.path || mediaFilePath(p.file)).filter(Boolean)
      if (!files.length) {
        if (status) status.textContent = '请选择本地文件或粘贴视频网址'
        return
      }
      if (!(await ensurePerfTested())) {
        if (status) status.textContent = '已取消：请先完成性能测试'
        syncMediaStartButton()
        return
      }
      if (!api || !api.media || typeof api.media.transcribe !== 'function') {
        if (status) status.textContent = '导入视频服务未连接：请确认应用主进程已启动'
        toast('导入视频服务未连接', { kind: 'warn' })
        return
      }
      subscribeMediaEventsOnce()
      _mediaStarting = true
      syncMediaStartButton()
      if (status) status.textContent = `正在转写 ${files.length} 个文件…`
      let r = null
      if (files.length > 1 && typeof api.media.transcribeBatch === 'function') r = await api.media.transcribeBatch({ files })
      else r = await api.media.transcribe({ file: files[0] })
      _mediaStarting = false
      if (!r || r.ok === false) {
        if (r && r.error === 'busy') {
          await restoreMediaCurrent()
          if (status) status.textContent = '已有转写任务正在进行，请查看对话区转码日志卡，或点「取消」后重试'
          syncMediaStartButton()
          return
        }
        const msg = friendlyApiError(r, '未知原因')
        if (status) status.textContent = '转写失败：' + msg
        toast('转写失败：' + msg, { kind: 'warn' })
        syncMediaStartButton()
        return
      }
      if (r.started) {
        ensureMediaTask(files[0])
        toast(r.queued ? `已加入转写队列（第 ${r.position || 1} 位），轮到后自动开始` : '已开始转成文字，可在对话区查看转码日志', { kind: 'ok' })
        closeMediaModal()
        return
      }
      const title = (r && (r.title || r.file || r.name)) || ''
      if (status) status.textContent = '转写完成' + (title ? '：' + title : '')
      toast('转写完成' + (title ? '：' + title : ''), { kind: 'ok' })
      closeMediaModal()
    } catch (err) {
      _mediaStarting = false
      const msg = err && err.message ? err.message : String(err)
      if (status) status.textContent = '转写失败：' + msg
      toast('转写失败：' + msg, { kind: 'warn' })
      syncMediaStartButton()
    }
  }
  window.startMediaTranscode = startMediaTranscodeFlow

  function closeMediaModal() {
    const mask = document.getElementById('modal-media')
    const finish = () => {
      if (mask) { uiClearMotion(mask); const p = uiMaskPanel(mask); if (p && p !== mask) uiClearMotion(p); mask.hidden = true }
      _mediaPick = null
      _mediaPicks = []
      const url = document.getElementById('url-input')
      if (url) {
        url.value = ''
        url.classList.remove('invalid')
      }
      const urlStatus = document.getElementById('url-status')
      if (urlStatus) {
        urlStatus.textContent = ''
        urlStatus.classList.remove('err')
      }
      syncPanelBodyClasses()
      syncMediaStartButton()
    }
    if (mask && !mask.hidden) uiLeaveMask(mask, finish)
    else finish()
  }

  function initMediaShellOnce() {
    if (_mediaShellReady) return
    _mediaShellReady = true

    const cancelBtn = document.getElementById('btn-media-cancel')
    if (cancelBtn) cancelBtn.addEventListener('click', () => {
      // 第104轮补充：「取消」只关闭导入视频弹窗（不再调用转码取消接口，避免无任务时弹「取消失败：no-job」）；
      // 真正中止转码任务请点输入区停止按钮（会取消子进程/在途 AI 并清空排队）。
      closeMediaModal()
    })
    const clearBtn = document.getElementById('btn-media-clear')
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        _mediaPicks = []
        renderMediaPickList()
      })
    }
    const startBtn = document.getElementById('btn-media-start')
    if (startBtn) startBtn.addEventListener('click', onMediaStartClick)

    const url = document.getElementById('url-input')
    if (url) {
      url.addEventListener('input', (event) => {
        url.classList.remove('invalid')
        if (event && event.isComposing) { syncMediaStartButton(); return }
        const before = String(url.value || '')
        const ex = maybeExtractUrlInput(url, { final: false })
        if (!ex) {
          const st = document.getElementById('url-status')
          if (st) {
            st.textContent = ''
            st.classList.remove('err')
          }
        }
        void before
        syncMediaStartButton()
      })
      url.addEventListener('paste', () => {
        setTimeout(() => { try { maybeExtractUrlInput(url, { final: false }); syncMediaStartButton() } catch {} }, 0)
      })
      url.addEventListener('blur', () => { try { maybeExtractUrlInput(url, { final: true }); syncMediaStartButton() } catch {} })
      url.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || imeBusy(event)) return
        if (!url.value.trim()) return
        if (startBtn && startBtn.disabled) return
        event.preventDefault()
        onMediaStartClick()
      })
    }

    // 选择文件（隐藏 input，选中后加入待转写列表）
    const pickInput = document.createElement('input')
    pickInput.type = 'file'
    pickInput.multiple = true
    pickInput.accept = 'video/*,audio/*,.mkv,.avi,.mov,.flv,.ts,.m4a,.flac,.wav,.mp3'
    pickInput.hidden = true
    document.body.appendChild(pickInput)
    const pickBtn = document.getElementById('btn-media-pick')
    if (pickBtn) {
      pickBtn.addEventListener('click', () => pickInput.click())
    }
    const pickMoreBtn = document.getElementById('btn-media-pick-more')
    if (pickMoreBtn) {
      pickMoreBtn.addEventListener('click', () => pickInput.click())
    }
    pickInput.addEventListener('change', () => {
      const files = Array.from(pickInput.files || [])
      for (const f of files) _mediaPicks.push({ name: f.name, size: f.size, file: f, path: mediaFilePath(f) })
      pickInput.value = ''
      renderMediaPickList()
    })
    subscribeMediaEventsOnce()

    const drop = document.getElementById('media-drop')
    if (drop) {
      const stop = (event) => {
        event.preventDefault()
        event.stopPropagation()
      }
      drop.addEventListener('dragenter', (event) => {
        stop(event)
        drop.classList.add('dragover')
      })
      drop.addEventListener('dragover', (event) => {
        stop(event)
        drop.classList.add('dragover')
      })
      drop.addEventListener('dragleave', (event) => {
        stop(event)
        drop.classList.remove('dragover')
      })
      drop.addEventListener('drop', (event) => {
        stop(event)
        drop.classList.remove('dragover')
        const files = Array.from((event.dataTransfer && event.dataTransfer.files) || [])
        if (!files.length) return
        const picked = files.map((f) => ({ name: f.name, size: f.size, file: f, path: mediaFilePath(f) }))
        if (picked.some((p) => !p.path)) {
          const status = document.getElementById('media-status')
          if (status) status.textContent = '没能读到文件路径，请改用「选择文件…」。'
          return
        }
        for (const p of picked) _mediaPicks.push(p)
        renderMediaPickList()
      })
    }

    // 转码弹窗打开时，整窗 dragover 阻止默认打开文件
    window.addEventListener('dragover', (event) => {
      const mask = document.getElementById('modal-media')
      if (mask && !mask.hidden) {
        const dt = event.dataTransfer
        const types = dt && dt.types ? Array.from(dt.types) : []
        if (types.includes('Files')) event.preventDefault()
      }
    })
    // 启动时恢复进行中的转写任务状态与日志卡
    void restoreMediaCurrent()
  }

  /* ---------- §1.12 / §1.13 配置系统环境 / 性能测试 ---------- */

  // 第102轮（§4）：恢复原版「首次使用必须做一次性能测试」强制门
  let _perfForceMode = false
  let _perfFailed = false
  let _perfGateResolvers = []
  let _perfSubDefaultText = ''
  let _setupPerfShellReady = false

  function perfGateFinish(ok) {
    _perfForceMode = false
    _perfFailed = false
    const list = _perfGateResolvers.splice(0)
    for (const fn of list) { try { fn(Boolean(ok)) } catch {} }
  }

  async function ensurePerfTested() {
    if (!api || !api.perf || typeof api.perf.needTest !== 'function') return true
    let r = null
    try { r = await api.perf.needTest() } catch { return true }
    if (r && r.ok && r.needTest === false) {
      try {
        if (state.settings && typeof state.settings === 'object') {
          state.settings.perfTestedAt = r.testedAt || state.settings.perfTestedAt
          if (r.accelMode) state.settings.accelMode = r.accelMode
          if (r.result) state.settings.perfResult = r.result
        }
      } catch {}
      return true
    }
    // 无可用结果：强制弹窗（不可 ×/遮罩/Esc 跳过），直到应用所选模式或失败后明确放弃
    return await new Promise((resolve) => {
      _perfGateResolvers.push(resolve)
      if (_perfGateResolvers.length === 1) {
        openPerfModal({ force: true })
        void runPerfBench()
      }
    })
  }

  function openSetupModal() {
    envClearAutoClose()
    hideAllModals('modal-setup')
    const mask = document.getElementById('modal-setup')
    if (!mask) return
    mask.hidden = false
    syncPanelBodyClasses()
    uiEnterMask(mask)
    try { bindEnvEvents(); void refreshEnvPanel(); refreshEnvBgPill() } catch {}
  }

  function closeSetupModal() {
    envClearAutoClose()
    const wasRunning = Boolean(_envUi.running)
    const mask = document.getElementById('modal-setup')
    if (mask && !mask.hidden) uiLeaveMask(mask, () => { mask.hidden = true; syncPanelBodyClasses(); refreshEnvBgPill() })
    else { syncPanelBodyClasses(); refreshEnvBgPill() }
    // 第106/108轮：关闭配置窗口不会中断后台下载——轻提示 + 右下角常驻悬浮进度条（点击可返回）
    if (wasRunning) {
      try {
        if (typeof toast === 'function') {
          toast('转写环境正在后台下载，可点右下角进度条随时查看进度', {
            kind: 'info',
            ms: 6000,
            action: { label: '查看进度', onClick: () => { try { openSetupModal() } catch {} } },
          })
        }
      } catch {}
      try { refreshEnvBgPill() } catch {}
    }
  }

  function openPerfModal(opts) {
    const force = Boolean(opts && opts.force)
    _perfForceMode = force
    _perfFailed = false
    hideAllModals('mask-perf')
    const mask = document.getElementById('mask-perf')
    if (!mask) return
    mask.hidden = false
    const closeBtn = document.getElementById('perf-close')
    if (closeBtn) closeBtn.style.display = force ? 'none' : ''
    const sub = mask.querySelector('.modal-sub')
    if (sub) {
      if (!_perfSubDefaultText) _perfSubDefaultText = sub.textContent || ''
      sub.textContent = force
        ? '首次使用必须先完成一次性能测试：用一段 120 秒真实语音分别跑三种模式（约 1~3 分钟）。测试完成后点击「应用所选模式」才会开始转码；结果只保留最近一次，之后再次转码无需重复测试。'
        : _perfSubDefaultText
    }
    syncPanelBodyClasses()
    uiEnterMask(mask)
  }

  function closePerfModal() {
    // 强制模式未失败时不可关闭（×、遮罩、Esc 均由调用方与守卫拦截）
    if (_perfForceMode && !_perfFailed) return
    const mask = document.getElementById('mask-perf')
    const wasForce = _perfForceMode
    const failed = _perfFailed
    if (wasForce) {
      _perfForceMode = false
      _perfFailed = false
      const closeBtn = document.getElementById('perf-close')
      if (closeBtn) closeBtn.style.display = ''
      const list = _perfGateResolvers.splice(0)
      if (failed) {
        for (const fn of list) { try { fn(false) } catch {} }
        if (typeof toast === 'function') toast('已放弃本次转码：请先修复性能测试环境后重试', { kind: 'warn' })
      }
    }
    if (mask && !mask.hidden) uiLeaveMask(mask, () => { mask.hidden = true; syncPanelBodyClasses() })
    else syncPanelBodyClasses()
  }

  function initSetupPerfShellOnce() {
    if (_setupPerfShellReady) return
    _setupPerfShellReady = true
    const closeSetup = document.getElementById('btn-close-setup')
    if (closeSetup) closeSetup.addEventListener('click', closeSetupModal)
    const closePerf = document.getElementById('perf-close')
    if (closePerf) closePerf.addEventListener('click', closePerfModal)
    const setupBtn = document.getElementById('btn-setup-transcribe')
    if (setupBtn) setupBtn.addEventListener('click', () => { openSetupModal() })
    const dlBtn = document.getElementById('btn-dl-model')
    if (dlBtn) dlBtn.addEventListener('click', () => { void downloadVoiceModel() })
    try { bindEnvEvents() } catch {}
    const perfBtn = document.getElementById('btn-perf-test')
    if (perfBtn) perfBtn.addEventListener('click', () => { openPerfModal(); void runPerfBench() })
    const rerun = document.getElementById('perf-rerun')
    if (rerun) rerun.addEventListener('click', () => { void runPerfBench() })
    const apply = document.getElementById('perf-apply')
    if (apply) apply.addEventListener('click', () => { void applyPerfMode() })
    const gpuBtn = document.getElementById('btn-gpu-status')
    if (gpuBtn) gpuBtn.addEventListener('click', async () => {
      const hint = document.getElementById('set-gpu-hint')
      if (hint) { hint.style.color = ''; hint.textContent = '正在检测显卡状态…' }
      const r = await checkGpuStatus(false)
      if (r && r.text) toast('显卡状态：' + r.text, { kind: r.dmlOk ? 'ok' : 'warn' })
    })
  }

  /* ---------- 配置系统环境安装 / 语音模型下载 ---------- */

  let _transcribeLogBound = false
  let _modelDlBound = false

  function bindTranscribeEvents() {
    if (!_transcribeLogBound && api && api.transcribe && typeof api.transcribe.onLog === 'function') {
      _transcribeLogBound = true
      try {
        api.transcribe.onLog((line) => {
          const box = document.getElementById('setup-log')
          if (!box) return
          box.textContent += (box.textContent ? '\n' : '') + String(line || '')
          box.scrollTop = box.scrollHeight
        })
      } catch {}
    }
    if (!_modelDlBound && api && api.transcribe && typeof api.transcribe.onModelDownload === 'function') {
      _modelDlBound = true
      try {
        api.transcribe.onModelDownload((ev) => {
          if (!ev) return
          const wrap = document.getElementById('dl-model-wrap')
          const fill = document.getElementById('dl-model-fill')
          const hint = document.getElementById('dl-model-hint')
          if (wrap) wrap.hidden = false
          let pct = NaN
          if (ev.pct !== undefined) pct = Number(ev.pct)
          else if (ev.percent !== undefined) pct = Number(ev.percent)
          else if (Number(ev.received) && Number(ev.total)) pct = (Number(ev.received) / Number(ev.total)) * 100
          if (fill && Number.isFinite(pct)) fill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%'
          if (hint) hint.textContent = ev.text || ev.message || (Number.isFinite(pct) ? `正在下载语音模型 ${pct.toFixed(1)}%` : '正在下载语音模型…')
          if (ev.done || ev.type === 'done' || (Number.isFinite(pct) && pct >= 100)) {
            if (hint) hint.textContent = '语音模型下载完成'
            setTimeout(() => { try { void checkTranscribe() } catch {} }, 600)
          }
        })
      } catch {}
    }
  }

  async function runTranscribeSetup() {
    openSetupModal()
    bindTranscribeEvents()
    const log = document.getElementById('setup-log')
    const result = document.getElementById('setup-result')
    if (log) log.textContent = ''
    if (!api || !api.transcribe || typeof api.transcribe.setup !== 'function') {
      if (result) { result.className = 'test-result bad'; result.textContent = '转写服务未连接：请确认应用主进程已启动' }
      if (log) log.textContent = '[ui] 未检测到 transcribe.setup 接口，请确认应用主进程已启动'
      return
    }
    if (result) { result.className = 'test-result testing'; result.textContent = '正在安装 / 修复语音转写运行环境…' }
    try {
      const r = await api.transcribe.setup()
      if (r && r.ok) {
        if (result) { result.className = 'test-result ok'; result.textContent = '配置系统环境已就绪' }
        try { await refreshEnvPanel({ silent: true }) } catch {}
        try { await checkTranscribe() } catch {}
      } else {
        const msg = friendlyApiError(r, '安装失败')
        if (result) { result.className = 'test-result bad'; result.textContent = '安装失败：' + msg }
        if (log) log.textContent += (log.textContent ? '\n' : '') + '[error] ' + msg
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      if (result) { result.className = 'test-result bad'; result.textContent = '安装失败：' + msg }
      if (log) log.textContent += (log.textContent ? '\n' : '') + '[error] ' + msg
    }
  }

  async function downloadVoiceModel() {
    bindTranscribeEvents()
    const wrap = document.getElementById('dl-model-wrap')
    const fill = document.getElementById('dl-model-fill')
    const hint = document.getElementById('dl-model-hint')
    const btn = document.getElementById('btn-dl-model')
    if (wrap) wrap.hidden = false
    if (fill) fill.style.width = '0%'
    if (hint) hint.textContent = '正在准备下载…'
    if (!api || !api.transcribe || typeof api.transcribe.downloadModel !== 'function') {
      if (hint) hint.textContent = '转写服务未连接：请确认应用主进程已启动'
      return
    }
    if (btn) btn.disabled = true
    try {
      const r = await api.transcribe.downloadModel()
      if (r && r.ok !== false) {
        if (hint) hint.textContent = '语音模型下载完成'
        try { await refreshEnvPanel({ silent: true }) } catch {}
        try { await checkTranscribe() } catch {}
      } else if (hint) {
        hint.textContent = '下载失败：' + friendlyApiError(r, '未知原因')
      }
    } catch (err) {
      if (hint) hint.textContent = '下载失败：' + (err && err.message ? err.message : String(err))
    } finally {
      if (btn) btn.disabled = false
    }
  }

  /* ---------- 第101轮：配置系统环境（统一检测 + 一键下载全部引擎；DirectML 显卡加速独立） ---------- */

  const _envUi = {
    bound: false,
    status: null,
    running: false,
    pausing: false,
    paused: false,
    activeId: '',
    failed: [],
    rows: {},
    curIndex: 0,
    curTotal: 0,
    lastLog: {},
    closeTimer: 0,
    lastReadyToastAt: 0,
  }

  function envClearAutoClose() {
    if (_envUi.closeTimer) {
      try { clearTimeout(_envUi.closeTimer) } catch {}
      _envUi.closeTimer = 0
    }
  }

  // 第103轮（§2）：全部就绪后在弹窗展示约 1 秒再自动收起，回到原页面
  function envScheduleReadyClose() {
    envClearAutoClose()
    _envUi.closeTimer = setTimeout(() => {
      _envUi.closeTimer = 0
      const mask = document.getElementById('modal-setup')
      if (mask && !mask.hidden && !_envUi.running) closeSetupModal()
    }, 1000)
  }

  function envNotifyReady(okN, skipN) {
    envSetResult('ok', `系统环境已就绪（成功 ${okN} 项、跳过 ${skipN} 项）`)
    const now = Date.now()
    if (!_envUi.lastReadyToastAt || now - _envUi.lastReadyToastAt > 1500) {
      _envUi.lastReadyToastAt = now
      if (typeof toast === 'function') toast('系统环境已就绪', { kind: 'ok' })
    }
    envScheduleReadyClose()
  }

  function envEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }

  function envSetResult(kind, text) {
    const result = document.getElementById('setup-result')
    if (!result) return
    result.className = 'test-result' + (kind ? ' ' + kind : '')
    result.textContent = text
    result.title = text
  }

  function envAppendLog(line) {
    const box = document.getElementById('setup-log')
    if (!box) return
    box.textContent += (box.textContent ? '\n' : '') + String(line == null ? '' : line)
    box.scrollTop = box.scrollHeight
  }

  // 第108轮：后台安装转写环境的悬浮进度条。模态窗关闭但安装仍在跑时显示在右下角（始终可见，可点击回到配置窗）。
  function envInstallingSnapshot() {
    const items = (_envUi.status && _envUi.status.items) || []
    const parts = []
    for (const it of items) {
      const r = _envUi.rows[it.id]
      if (r && r.state === 'installing') parts.push(`${it.name} ${Math.round(Number(r.pct) || 0)}%`)
    }
    return parts
  }

  function refreshEnvBgPill() {
    const pill = document.getElementById('env-bg-pill')
    if (!pill) return
    const mask = document.getElementById('modal-setup')
    const modalOpen = Boolean(mask && !mask.hidden)
    if (!_envUi.running || modalOpen) { pill.hidden = true; return }
    const parts = envInstallingSnapshot()
    const text = parts.length
      ? `后台正在配置系统环境：${parts.join(' · ')}（点击查看）`
      : '后台正在配置系统环境，点击查看进度'
    pill.innerHTML = ''
    const dot = document.createElement('span')
    dot.className = 'env-bg-dot'
    const txt = document.createElement('span')
    txt.className = 'env-bg-text'
    txt.textContent = text
    pill.appendChild(dot)
    pill.appendChild(txt)
    pill.title = text
    pill.hidden = false
  }

  function envBadgeOf(item, rowState) {
    if (rowState === 'installing') return { cls: 'installing', text: '安装中' }
    if (rowState === 'paused') return { cls: 'optional', text: '已暂停' }
    if (rowState === 'failed') return { cls: 'bad', text: '失败' }
    if (rowState === 'skipped') return { cls: 'ok', text: '已安装（跳过）' }
    if (rowState === 'done') return { cls: 'ok', text: '已安装' }
    if (item.installed) return { cls: 'ok', text: '已安装' }
    return { cls: item.required ? 'bad' : 'optional', text: item.required ? '未安装' : '可选' }
  }

  // 同步更新缓存状态中的 installed 标记：安装过程中单项完成（如 DirectML / 模型）后，徽标、按钮和总览立即一致
  function envSetCachedInstalled(id, installed, detail) {
    const st = _envUi.status
    if (!st || !Array.isArray(st.items)) return
    const it = st.items.find((x) => x.id === id)
    if (it) {
      it.installed = Boolean(installed)
      it.status = installed ? 'installed' : (it.required ? 'missing' : 'optional-missing')
      if (detail) it.detail = detail
    }
    const req = st.items.filter((x) => x.required)
    if (st.summary) {
      st.summary.installed = st.items.filter((x) => x.installed).length
      st.summary.requiredInstalled = req.filter((x) => x.installed).length
      st.summary.ready = req.every((x) => x.installed)
    }
  }

  // 并行安装时的总览行：列出所有仍在安装的项与各自进度（≥2 项并行时使用）
  function envParallelLine() {
    const items = (_envUi.status && _envUi.status.items) || []
    const parts = []
    for (const it of items) {
      const r = _envUi.rows[it.id]
      if (r && r.state === 'installing') parts.push(`${it.name} ${Math.round(Number(r.pct) || 0)}%`)
    }
    if (parts.length < 2) return ''
    return `正在并行安装 ${parts.length} 项：${parts.join(' · ')}`
  }

  function renderEnvOverall(text) {
    const el = document.getElementById('env-overall')
    if (!el) return
    if (text) {
      el.textContent = text
      el.className = 'env-overall'
      return
    }
    const st = _envUi.status
    if (!st || !st.summary) {
      el.textContent = '正在检查系统环境…'
      el.className = 'env-overall'
      return
    }
    const s = st.summary
    el.className = 'env-overall ' + (s.ready ? 'ok' : 'bad')
    el.textContent = s.ready
      ? `系统环境已就绪：必需引擎 ${s.requiredInstalled}/${s.requiredTotal} 项已安装（工具目录：${s.toolsDir || ''}）`
      : `系统环境未就绪：必需引擎 ${s.requiredInstalled}/${s.requiredTotal} 项已安装，点击「一键配置全部」一键下载安装（已装自动跳过；DirectML 显卡加速独立配置）`
  }

  // 第103轮（§2）：可选/配置项的真实入口（外链仅 http/https 白名单；不显示假下载按钮）
  const ENV_OPT_LINKS = {
    ocr: [
      { label: 'Tesseract（UB Mannheim）', url: 'https://github.com/UB-Mannheim/tesseract/wiki' },
      { label: 'Docling', url: 'https://github.com/docling-project/docling' },
      { label: 'MinerU', url: 'https://github.com/opendatalab/MinerU' },
    ],
  }

  function envOpenExternal(url) {
    const u = String(url || '').trim()
    if (!/^https?:\/\//i.test(u)) {
      toast('只允许打开 http/https 外链', { kind: 'warn' })
      return false
    }
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        toast('当前网络离线，无法打开外部下载页，请联网后重试', { kind: 'warn' })
        return false
      }
    } catch {}
    try {
      const w = window.open(u, '_blank', 'noopener,noreferrer')
      if (w === null && typeof navigator !== 'undefined' && navigator.onLine === false) {
        toast('打开外部链接失败：当前可能离线', { kind: 'warn' })
        return false
      }
      return true
    } catch {
      toast('打开外部链接失败，请检查网络后重试', { kind: 'warn' })
      return false
    }
  }

  function envOptionalActions(item) {
    const id = String(item.id || '')
    const links = ENV_OPT_LINKS[id] || []
    if (!links.length) return ''
    return links.map((l) => `<button class="btn sm env-link-btn" type="button" data-env-url="${envEsc(l.url)}" title="在浏览器打开 ${envEsc(l.url)}">${envEsc(l.label)}</button>`).join('')
  }

  function renderEnvItems() {
    const host = document.getElementById('env-items')
    if (!host) return
    const st = _envUi.status
    if (!st || !Array.isArray(st.items) || !st.items.length) {
      host.innerHTML = '<div class="env-empty">未获取到系统环境状态，请确认应用主进程已启动后重试。</div>'
    } else {
      host.innerHTML = st.items.map((item, i) => {
        const r = _envUi.rows[item.id] || {}
        const state = String(r.state || '')
        const installedNow = Boolean(item.installed || state === 'done' || state === 'skipped')
        const badge = envBadgeOf(item, state)
        const pct = Number.isFinite(Number(r.pct)) ? Math.max(0, Math.min(100, Number(r.pct))) : 0
        const showBar = state === 'installing'
        const err = r.error || ''
        const busy = _envUi.running || state === 'installing'
        const btnText = state === 'installing' ? '安装中…' : (state === 'failed' ? '重试' : (state === 'paused' ? '继续' : (installedNow ? '重新安装' : '安装')))
        const btn = item.installable
          ? `<button class="btn sm env-item-btn" type="button" data-id="${envEsc(item.id)}" ${busy ? 'disabled' : ''}>${btnText}</button>`
          : ''
        // 可选可安装项（如 OCR 引擎）：同时展示「安装」按钮与官方说明链接
        const optActions = !item.required ? envOptionalActions(item) : ''
        const tagText = item.required ? '一键必装' : '可选'
        const desc = item.desc
        return `<div class="env-item${state ? ' is-' + state : ''}${installedNow ? ' is-installed' : ''}" role="listitem" data-id="${envEsc(item.id)}" data-state="${envEsc(state || (installedNow ? 'installed' : 'missing'))}">
          <div class="env-item-head">
            <span class="env-item-index">${i + 1}</span>
            <span class="env-item-name">${envEsc(item.name)}</span>
            <span class="env-tag ${item.required ? 'req' : 'opt'}">${tagText}</span>
            <span class="env-item-badge ${badge.cls}">${badge.text}</span>
            <span class="env-item-spacer"></span>
            ${item.sizeHint ? `<span class="env-item-size">${envEsc(item.sizeHint)}</span>` : ''}
            ${btn}
          </div>
          <div class="env-item-desc">${envEsc(desc)}</div>
          ${optActions ? `<div class="env-item-actions">${optActions}</div>` : ''}
          <div class="env-item-detail">${envEsc(r.msg || item.detail || '')}</div>
          ${showBar ? `<div class="dl-bar env-item-bar"><div class="dl-bar-fill" style="width:${pct}%"></div></div>` : ''}
          ${err ? `<div class="env-item-error">失败原因：${envEsc(err)}</div>` : ''}
        </div>`
      }).join('')
    }
    const btnAll = document.getElementById('btn-env-setup-all')
    if (btnAll) {
      const ready = Boolean(_envUi.status && _envUi.status.summary && _envUi.status.summary.ready)
      btnAll.disabled = _envUi.running
      if (_envUi.running) {
        btnAll.textContent = '正在配置系统环境…'
        btnAll.dataset.mode = 'install'
      } else if (_envUi.paused && !ready) {
        btnAll.textContent = '继续安装'
        btnAll.dataset.mode = 'install'
      } else if (ready) {
        btnAll.textContent = '重新检测'
        btnAll.dataset.mode = 'recheck'
      } else {
        btnAll.textContent = '一键配置全部'
        btnAll.dataset.mode = 'install'
      }
    }
    const btnPause = document.getElementById('btn-env-pause')
    if (btnPause) {
      btnPause.hidden = !_envUi.running
      btnPause.disabled = !_envUi.running || _envUi.pausing
      btnPause.textContent = _envUi.pausing ? '正在暂停…' : '暂停'
    }
    const btnRetry = document.getElementById('btn-env-retry-failed')
    if (btnRetry) {
      btnRetry.hidden = _envUi.running || !_envUi.failed.length
      btnRetry.disabled = _envUi.running
      btnRetry.textContent = _envUi.failed.length ? `重试失败项（${_envUi.failed.length}）` : '重试失败项'
    }
    refreshEnvBgPill()
  }

  async function refreshEnvPanel(opts) {
    if (!api || !api.env || typeof api.env.status !== 'function') {
      renderEnvOverall('配置系统环境服务未连接：请确认应用主进程已启动')
      renderEnvItems()
      return null
    }
    let st = null
    try { st = await api.env.status() } catch { st = null }
    if (st && st.ok) {
      _envUi.status = st
      _envStatusCache = st
    }
    renderEnvItems()
    if (!(opts && opts.keepOverall)) renderEnvOverall('')
    return st
  }

  function handleEnvEvent(ev) {
    if (!ev || typeof ev !== 'object') return
    const type = String(ev.type || '')
    if (type === 'item-log' || type === 'log') {
      envAppendLog(ev.message || '')
      return
    }
    if (type === 'all-start') {
      envClearAutoClose()
      _envUi.running = true
      _envUi.pausing = false
      _envUi.paused = false
      _envUi.failed = []
      _envUi.rows = {}
      _envUi.lastLog = {}
      _envUi.curIndex = 0
      _envUi.curTotal = Number(ev.total) || 0
      const det = document.getElementById('env-log-details')
      if (det) det.open = true
      envAppendLog(`== ${ev.message || '开始一键配置系统环境'} ==`)
      envSetResult('testing', ev.message || '正在一键配置系统环境…')
      renderEnvOverall(ev.message || '正在一键配置系统环境…')
      renderEnvItems()
      return
    }
    if (type === 'item-start') {
      const id = String(ev.itemId || '')
      _envUi.activeId = id
      _envUi.curIndex = Number(ev.index) || _envUi.curIndex
      _envUi.curTotal = Number(ev.total) || _envUi.curTotal
      _envUi.rows[id] = { state: 'installing', pct: 0, msg: ev.message || '' }
      envAppendLog(ev.message || '')
      const startLine = envParallelLine() || ev.message || `正在安装 ${_envUi.curIndex}/${_envUi.curTotal} · ${ev.itemName || ''}…`
      envSetResult('testing', startLine)
      renderEnvOverall(startLine)
      renderEnvItems()
      return
    }
    if (type === 'item-progress') {
      const id = String(ev.itemId || _envUi.activeId || '')
      const pct = Number(ev.pct)
      let dup = false
      if (id) {
        const prev = _envUi.rows[id] || {}
        const r = Object.assign({}, prev, { state: 'installing' })
        if (Number.isFinite(pct)) r.pct = Math.max(0, Math.min(100, pct))
        if (ev.message) r.msg = ev.message
        // 同一项同一进度同一文案的重复事件（模型进度会双发）直接跳过，避免无谓重绘
        dup = prev.state === 'installing' && Number(prev.pct) === Number(r.pct) && prev.msg === r.msg
        _envUi.rows[id] = r
      }
      if (dup) return
      const name = ev.itemName || (id && _envUi.status && (_envUi.status.items || []).find((x) => x.id === id) || {}).name || ''
      const pctTxt = Number.isFinite(pct) ? ` ${Math.round(pct)}%` : ''
      const idx = Number(ev.index) || _envUi.curIndex || ''
      const tot = Number(ev.total) || _envUi.curTotal || ''
      const line = envParallelLine() || `正在安装 ${idx}/${tot} · ${name}${pctTxt}`
      // 第108轮：进度事件只刷新进度条/状态行，不再逐 1% 往「安装日志」里追加文本
      envSetResult('testing', line)
      renderEnvOverall(line)
      renderEnvItems()
      return
    }
    if (type === 'item-skip') {
      const id = String(ev.itemId || '')
      _envUi.rows[id] = { state: 'skipped', pct: 100, msg: '已安装，跳过（不重复下载）' }
      envSetCachedInstalled(id, true, '已安装')
      envAppendLog(ev.message || `已安装，跳过：${ev.itemName || ''}`)
      renderEnvItems()
      return
    }
    if (type === 'item-done') {
      const id = String(ev.itemId || '')
      _envUi.rows[id] = { state: 'done', pct: 100, msg: '安装完成' }
      envSetCachedInstalled(id, true, '安装完成')
      if (id === 'runtime') setTimeout(() => { try { void checkGpuStatus(true) } catch {} }, 600)
      _envUi.failed = _envUi.failed.filter((f) => f.id !== id)
      envAppendLog(ev.message || `完成：${ev.itemName || ''}`)
      renderEnvItems()
      return
    }
    if (type === 'item-failed') {
      const id = String(ev.itemId || '')
      const err = String(ev.error || '安装失败')
      // 第108轮：用户点了「暂停」→ 因取消而中断的项显示为「已暂停」，不记成失败
      if (_envUi.pausing) {
        const prev = _envUi.rows[id] || {}
        _envUi.rows[id] = Object.assign({}, prev, { state: 'paused', pct: Number(prev.pct) || Number(ev.pct) || 0, error: '', msg: '已暂停（已完成的部分保留）' })
        renderEnvItems()
        return
      }
      _envUi.rows[id] = { state: 'failed', pct: Number(ev.pct) || 0, error: err, msg: '' }
      envSetCachedInstalled(id, false)
      if (!_envUi.failed.some((f) => f.id === id)) _envUi.failed.push({ id, name: ev.itemName || id, error: err })
      envAppendLog(ev.message || `失败：${ev.itemName || ''}（${err}）`)
      renderEnvItems()
      return
    }
    if (type === 'item-status') {
      const id = String(ev.itemId || '')
      const installed = Boolean(ev.installed)
      _envUi.rows[id] = { state: installed ? 'done' : 'optional', pct: installed ? 100 : 0, msg: ev.detail || ev.message || '' }
      envSetCachedInstalled(id, installed, ev.detail || ev.message || '')
      if (id === 'runtime' && installed) setTimeout(() => { try { void checkGpuStatus(true) } catch {} }, 600)
      renderEnvItems()
      return
    }
    if (type === 'all-done') {
      const wasPausing = _envUi.pausing
      _envUi.running = false
      _envUi.pausing = false
      _envUi.activeId = ''
      if (wasPausing) {
        // 第108轮：暂停收尾——保留已完成项，被中断项标为「已暂停」，主按钮变「继续安装」
        _envUi.paused = true
        _envUi.failed = []
        for (const s of (Array.isArray(ev.succeeded) ? ev.succeeded : [])) {
          _envUi.rows[s.id] = { state: 'done', pct: 100, msg: '安装完成' }
        }
        for (const s of (Array.isArray(ev.skipped) ? ev.skipped : [])) {
          _envUi.rows[s.id] = { state: 'skipped', pct: 100, msg: '已安装，跳过（不重复下载）' }
        }
        for (const f of (Array.isArray(ev.failed) ? ev.failed : [])) {
          const prev = _envUi.rows[f.id] || {}
          _envUi.rows[f.id] = Object.assign({}, prev, { state: 'paused', error: '', msg: '已暂停（已完成的部分保留）' })
        }
        envClearAutoClose()
        const pmsg = '已暂停：已完成的组件与已下载分片会保留，点击「继续安装」接着装剩余部分'
        envSetResult('testing', pmsg)
        renderEnvOverall(pmsg)
        envAppendLog('== 安装已暂停 ==')
        renderEnvItems()
        try { void refreshEnvPanel({ keepOverall: true }) } catch {}
        return
      }
      _envUi.paused = false
      const failed = Array.isArray(ev.failed) ? ev.failed : []
      _envUi.failed = failed
      for (const s of (Array.isArray(ev.succeeded) ? ev.succeeded : [])) {
        _envUi.rows[s.id] = { state: 'done', pct: 100, msg: '安装完成' }
      }
      for (const s of (Array.isArray(ev.skipped) ? ev.skipped : [])) {
        _envUi.rows[s.id] = { state: 'skipped', pct: 100, msg: '已安装，跳过（不重复下载）' }
      }
      for (const f of failed) {
        _envUi.rows[f.id] = Object.assign({ state: 'failed', pct: 0 }, _envUi.rows[f.id] || {}, { error: f.error || '安装失败' })
      }
      const okN = Array.isArray(ev.succeeded) ? ev.succeeded.length : 0
      const skipN = Array.isArray(ev.skipped) ? ev.skipped.length : 0
      if (ev.ok) {
        envNotifyReady(okN, skipN)
        envAppendLog(`== ${ev.message || '系统环境已就绪'} ==`)
      } else {
        envClearAutoClose()
        const detail = failed.map((f) => `${f.name || f.id}：${f.error || '未知原因'}`).join('；')
        envSetResult('bad', `配置结束：成功 ${okN} 项、跳过 ${skipN} 项、失败 ${failed.length} 项（${detail}）`)
        envAppendLog(`== ${ev.message || '配置结束'} ==`)
      }
      renderEnvItems()
      return
    }
    if (type === 'all-failed') {
      envClearAutoClose()
      const wasPausing = _envUi.pausing
      _envUi.running = false
      _envUi.pausing = false
      _envUi.activeId = ''
      if (wasPausing) {
        _envUi.paused = true
        envSetResult('testing', '已暂停：已完成的组件会保留，点击「继续安装」接着装剩余部分')
        renderEnvOverall('已暂停：已完成的组件会保留，点击「继续安装」接着装剩余部分')
        renderEnvItems()
        return
      }
      envSetResult('bad', '配置系统环境失败：' + String(ev.error || ev.message || '未知错误'))
      envAppendLog('[error] ' + String(ev.error || ev.message || '未知错误'))
      renderEnvItems()
      return
    }
  }

  function bindEnvEvents() {
    if (_envUi.bound) return
    _envUi.bound = true
    try {
      if (api && api.env && typeof api.env.onEvent === 'function') {
        api.env.onEvent((ev) => { try { handleEnvEvent(ev) } catch {} })
      }
    } catch {}
    const host = document.getElementById('env-items')
    if (host) {
      host.addEventListener('click', (e) => {
        const link = e.target && typeof e.target.closest === 'function' ? e.target.closest('.env-link-btn') : null
        if (link) {
          const url = link.getAttribute('data-env-url') || ''
          if (url) envOpenExternal(url)
          return
        }
        const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.env-item-btn') : null
        if (!btn || btn.disabled) return
        const id = btn.getAttribute('data-id') || ''
        if (id) void runEnvInstallItem(id)
      })
    }
    const btnAll = document.getElementById('btn-env-setup-all')
    if (btnAll) btnAll.addEventListener('click', () => {
      if (btnAll.dataset.mode === 'recheck') { void refreshEnvPanel() ; return }
      void runEnvSetupAll()
    })
    const btnRetry = document.getElementById('btn-env-retry-failed')
    if (btnRetry) btnRetry.addEventListener('click', () => { void runEnvSetupAll() })
    // 第108轮：暂停按钮（停止本次安装，保留已完成项与模型已下分片；之后主按钮变「继续安装」）
    const btnPause = document.getElementById('btn-env-pause')
    if (btnPause) btnPause.addEventListener('click', () => { void pauseEnvInstall() })
    // 第108轮：后台进度悬浮条，点击回到配置窗口
    const pill = document.getElementById('env-bg-pill')
    if (pill) pill.addEventListener('click', () => { try { openSetupModal() } catch {} })
  }

  async function pauseEnvInstall() {
    if (!_envUi.running || _envUi.pausing) return
    _envUi.pausing = true
    envClearAutoClose()
    const pmsg = '正在暂停…已完成的文件会保留'
    envSetResult('testing', pmsg)
    renderEnvOverall(pmsg)
    renderEnvItems()
    try {
      if (api && api.env && typeof api.env.cancel === 'function') await api.env.cancel()
    } catch {}
  }

  async function runEnvSetupAll() {
    bindEnvEvents()
    envClearAutoClose()
    openSetupModal()
    if (_envUi.running) return
    if (!api || !api.env || typeof api.env.setupAll !== 'function') {
      envSetResult('bad', '配置系统环境服务未连接：请确认应用主进程已启动')
      return
    }
    await refreshEnvPanel({ keepOverall: true })
    _envUi.running = true
    _envUi.pausing = false
    _envUi.paused = false
    _envUi.failed = []
    _envUi.rows = {}
    _envUi.lastLog = {}
    _envUi.curIndex = 0
    _envUi.curTotal = 0
    const logBox = document.getElementById('setup-log')
    if (logBox) logBox.textContent = ''
    const det = document.getElementById('env-log-details')
    if (det) det.open = true
    envSetResult('testing', '正在准备一键配置系统环境…')
    renderEnvOverall('正在准备一键配置系统环境…')
    renderEnvItems()
    let r = null
    let thrown = null
    try {
      r = await api.env.setupAll()
    } catch (err) {
      thrown = err
    }
    // all-done / all-failed 事件处理器会先把 pausing 清成 false 并置 paused=true，这里两处都要判断，避免暂停结果被「失败 N 项」覆盖
    const wasPausing = _envUi.pausing || _envUi.paused
    _envUi.running = false
    _envUi.pausing = false
    _envUi.activeId = ''
    if (wasPausing) {
      // 第108轮：暂停收尾（all-done 事件已把行状态标为已暂停；这里只覆盖结果文案，避免被「失败」覆盖）
      _envUi.paused = true
      _envUi.failed = []
      const pmsg = '已暂停：已完成的组件与已下载分片会保留，点击「继续安装」接着装剩余部分'
      envSetResult('testing', pmsg)
      renderEnvOverall(pmsg)
      envClearAutoClose()
    } else if (thrown) {
      const msg = thrown && thrown.message ? thrown.message : String(thrown)
      envSetResult('bad', '配置失败：' + msg)
      envAppendLog('[error] ' + msg)
    } else if (!r || typeof r !== 'object') {
      envSetResult('bad', '配置系统环境没有返回结果')
    } else {
      const failed = Array.isArray(r.failed) ? r.failed : []
      _envUi.failed = failed
      const okN = Array.isArray(r.succeeded) ? r.succeeded.length : 0
      const skipN = Array.isArray(r.skipped) ? r.skipped.length : 0
      if (r.ok) {
        _envUi.paused = false
        envNotifyReady(okN, skipN)
      } else if (failed.length) {
        envClearAutoClose()
        envSetResult('bad', `配置结束：成功 ${okN} 项、跳过 ${skipN} 项、失败 ${failed.length} 项（${failed.map((f) => `${f.name || f.id}：${f.error || '未知原因'}`).join('；')}）`)
      } else if (r.error) {
        envClearAutoClose()
        envSetResult('bad', '配置失败：' + r.error)
        envAppendLog('[error] ' + r.error)
      }
    }
    await refreshEnvPanel({ keepOverall: wasPausing })
    renderEnvItems()
    // 第103轮（§3）：后台刷新转写状态，不阻塞弹窗关闭与后续交互
    try { void checkTranscribe() } catch {}
    // 第106轮：安装完成后重新检测显卡（DirectML 运行时随转写环境一起装好）→ 决定 GPU 加速区块显隐
    setTimeout(() => { try { void checkGpuStatus(true) } catch {} }, 400)
  }

  async function runEnvInstallItem(id) {
    const key = String(id || '')
    if (!key || _envUi.running) return
    if (!api || !api.env || typeof api.env.installItem !== 'function') {
      envSetResult('bad', '配置系统环境服务未连接：请确认应用主进程已启动')
      return
    }
    bindEnvEvents()
    openSetupModal()
    _envUi.running = true
    _envUi.pausing = false
    _envUi.paused = false
    _envUi.activeId = key
    const meta = ((_envUi.status && _envUi.status.items) || []).find((x) => x.id === key)
    const name = meta ? meta.name : key
    _envUi.rows[key] = { state: 'installing', pct: 0, msg: '正在准备安装…' }
    const det = document.getElementById('env-log-details')
    if (det) det.open = true
    envSetResult('testing', `正在安装 ${name}…`)
    envAppendLog(`== 单项安装：${name} ==`)
    renderEnvOverviewSafe(name)
    renderEnvItems()
    let r = null
    try {
      r = await api.env.installItem({ id: key })
    } catch (err) {
      r = { ok: false, error: String((err && err.message) || err) }
    }
    const wasPausing = _envUi.pausing || _envUi.paused
    _envUi.running = false
    _envUi.pausing = false
    _envUi.activeId = ''
    const res = r && r.result ? r.result : r
    if (res && res.ok) {
      _envUi.rows[key] = { state: 'done', pct: 100, msg: '安装完成' }
      _envUi.failed = _envUi.failed.filter((f) => f.id !== key)
      envSetResult('ok', `${name} 安装完成`)
      if (typeof toast === 'function') toast(`${name} 安装完成`, { kind: 'ok' })
    } else if (wasPausing) {
      _envUi.paused = true
      _envUi.failed = []
      const prev = _envUi.rows[key] || {}
      _envUi.rows[key] = Object.assign({}, prev, { state: 'paused', pct: Number(prev.pct) || 0, error: '', msg: '已暂停（已完成的部分保留）' })
      const pmsg = '已暂停：已完成的文件会保留，点击「继续安装」接着装'
      envSetResult('testing', pmsg)
      renderEnvOverall(pmsg)
      envAppendLog('== 安装已暂停 ==')
    } else {
      const errTxt = String((res && res.error) || (r && r.error) || '安装失败')
      _envUi.rows[key] = { state: 'failed', pct: Number((res && res.pct) || 0), error: errTxt, msg: '' }
      if (!_envUi.failed.some((f) => f.id === key)) _envUi.failed.push({ id: key, name, error: errTxt })
      envSetResult('bad', `${name} 安装失败：${errTxt}`)
      envAppendLog(`[error] ${name} 安装失败：${errTxt}`)
    }
    if (r && Array.isArray(r.items)) {
      _envUi.status = { ok: true, items: r.items, summary: r.summary }
      _envStatusCache = _envUi.status
    }
    await refreshEnvPanel({ keepOverall: wasPausing })
    renderEnvItems()
    try { await checkTranscribe() } catch {}
    setTimeout(() => { try { void checkGpuStatus(true) } catch {} }, 400)
  }

  function renderEnvOverviewSafe(name) {
    renderEnvOverall(`正在安装 ${name}…`)
  }

  /* ---------- 转码前性能测试（对齐原版：模式标签 / 真实耗时 wall / radio / 推荐徽标 / 推荐文案） ---------- */

  let _perfUnsub = null
  let _perfLastResult = null
  let _perfSelectedMode = ''

  const PERF_MODES = [
    { id: 'cpu', label: '仅 CPU', desc: '不使用硬件加速（仅处理器）' },
    { id: 'gpu', label: '仅 GPU', desc: '强制使用显卡（DirectML）' },
    { id: 'auto', label: '自动分配', desc: '有可用显卡时用显卡，否则用 CPU' },
  ]

  function isGpuProv(p) {
    return /dml|cuda|rocm|openvino|coreml/i.test(String(p || ''))
  }

  function perfModeLabel(mode) {
    const m = String(mode || '')
    if (m === 'parallel' || m === 'auto' || m === 'balanced') return '自动分配'
    if (m === 'gpu' || m === 'performance') return '仅 GPU'
    if (m === 'cpu' || m === 'quiet') return '仅 CPU'
    const meta = PERF_MODES.find((x) => x.id === m)
    return meta ? meta.label : (m || '未知模式')
  }

  function perfEl(id) { return document.getElementById(id) }

  function perfWallOf(m) {
    if (!m || !m.ok) return null
    if (m.wall !== undefined && m.wall !== null && Number.isFinite(Number(m.wall))) return Number(m.wall)
    if (m.seconds !== undefined && m.seconds !== null && Number.isFinite(Number(m.seconds))) return Number(m.seconds)
    if (m.ms !== undefined && m.ms !== null && Number.isFinite(Number(m.ms))) return Number(m.ms) / 1000
    if (m.time !== undefined && m.time !== null && Number.isFinite(Number(m.time))) return Number(m.time)
    return null
  }

  function renderPerfResult(r) {
    const stateEl = perfEl('perf-state')
    const table = perfEl('perf-table')
    const rows = perfEl('perf-rows')
    const note = perfEl('perf-note')
    const applyBtn = perfEl('perf-apply')
    if (!rows || !table) return
    const result = r && typeof r === 'object' && !Array.isArray(r) ? r : { modes: Array.isArray(r) ? r : [] }
    if (stateEl) stateEl.hidden = true
    table.hidden = false
    rows.textContent = ''

    const modes = (Array.isArray(result.modes) ? result.modes : (Array.isArray(result.results) ? result.results : (Array.isArray(result.rows) ? result.rows : []))).slice()
    const byId = {}
    for (const m of modes) {
      if (!m) continue
      const id = String(m.id || m.mode || m.key || '')
      byId[id === 'auto' ? 'parallel' : id] = m
    }
    const gpuOk = !!(byId.gpu && byId.gpu.ok)
    const parOk = !!(byId.parallel && byId.parallel.ok)
    const onlyCpu = !gpuOk && !parOk

    let recRaw = result.recommend
    if (recRaw && typeof recRaw === 'object') recRaw = recRaw.mode || ''
    let recId = String(recRaw || '')
    if (recId === 'parallel') recId = 'auto'

    let current = 'auto'
    try {
      if (state && state.settings && state.settings.accelMode) current = String(state.settings.accelMode)
    } catch {}
    const defaultPick = recId || (onlyCpu ? 'cpu' : current)

    const theadRow = table.querySelector('thead tr')
    if (theadRow) {
      // 第102轮（§4）：三档始终列出，允许用户自选 cpu/gpu/auto（失败档显示 — 与原因）
      theadRow.innerHTML = '<th>模式</th><th>耗时</th><th>实时率</th><th>引擎</th>'
    }

    const shown = PERF_MODES
    for (const meta of shown) {
      const key = meta.id === 'auto' ? 'parallel' : meta.id
      const m = byId[key]
      const tr = document.createElement('tr')
      if (meta.id === recId) tr.className = 'pick'

      // 模式名 + radio + 推荐徽标
      const td1 = document.createElement('td')
      const lab = document.createElement('label')
      lab.className = 'perf-radio'
      const radio = document.createElement('input')
      radio.type = 'radio'
      radio.name = 'perfmode'
      radio.value = meta.id
      radio.checked = meta.id === defaultPick
      const syncPick = () => {
        _perfSelectedMode = meta.id
        if (applyBtn) applyBtn.disabled = false
      }
      radio.addEventListener('change', syncPick)
      lab.appendChild(radio)
      const nameSpan = document.createElement('span')
      nameSpan.textContent = meta.label
      if (meta.id === recId && !onlyCpu) {
        const b = document.createElement('span')
        b.className = 'perf-badge'
        b.textContent = '推荐'
        nameSpan.appendChild(b)
      }
      lab.appendChild(nameSpan)
      td1.appendChild(lab)
      tr.appendChild(td1)
      tr.addEventListener('click', (ev) => {
        if (ev && ev.target && ev.target.tagName === 'INPUT') return
        radio.checked = true
        syncPick()
      })

      // 耗时：优先 wall（秒，1 位小数）；缺省回退 seconds/ms/time；失败/无 ok 显示 —
      const td2 = document.createElement('td')
      if (m && m.ok) {
        const wall = perfWallOf(m)
        if (wall !== null) {
          td2.textContent = wall.toFixed(1) + 's'
          const load = Number(m.load || 0)
          td2.title = load > 0
            ? '模型加载 ' + load.toFixed(1) + 's 后、预热一次的单次转写耗时（不含模型加载）'
            : '模型预热后的单次转写耗时（不含模型加载）'
          if (meta.id === recId) td2.className = 'perf-fast'
        } else {
          td2.textContent = '—'
          td2.title = m.err || m.error || '未测到'
        }
      } else {
        td2.textContent = '—'
        td2.title = (m && (m.err || m.error)) || '未测到'
      }
      tr.appendChild(td2)

      // 实时率
      const td3 = document.createElement('td')
      td3.textContent = m && m.ok && m.rtf !== undefined && m.rtf !== null && Number.isFinite(Number(m.rtf))
        ? Number(m.rtf).toFixed(3)
        : '—'
      tr.appendChild(td3)

      // 引擎列
      {
        const td4 = document.createElement('td')
        td4.style.color = 'var(--text-faint)'
        td4.style.fontSize = '12px'
        let descTxt = meta.desc
        if (m && m.ok && m.engine) {
          const engTxt = m.engine === 'sensevoice' ? 'SenseVoice' : String(m.engine)
          let devTxt = ''
          if (m.provider) {
            if (isGpuProv(m.provider)) devTxt = '显卡'
            else if (/CPU/i.test(m.provider)) devTxt = 'CPU'
          }
          descTxt = engTxt + (devTxt ? ' · ' + devTxt : '')
          const load = Number(m.load || 0)
          if (load > 0) descTxt += ' · 加载 ' + load.toFixed(1) + 's'
        } else if (m && m.ok === false) {
          descTxt = '本档失败：' + String(m.err || m.error || '不可用').slice(0, 60)
        }
        td4.textContent = descTxt
        tr.appendChild(td4)
      }
      rows.appendChild(tr)
    }

    // 推荐文案（对齐原版口径）
    if (note) {
      if (onlyCpu) {
        note.hidden = false
        note.textContent = '暂无发现 DirectML 可用设备；转写自动退回 CPU'
      } else if (recId) {
        note.hidden = false
        const recMeta = PERF_MODES.find((x) => x.id === recId)
        const recMode = byId[recId === 'auto' ? 'parallel' : recId]
        let txt = '测试结果：' + (recMeta ? recMeta.label : recId) + ' 最快'
        const recWall = perfWallOf(recMode)
        if (recWall !== null) txt += '（' + recWall.toFixed(1) + 's）'
        if (Number(result.gainVsSecond) > 0) txt += '，比次快的省 ' + Number(result.gainVsSecond).toFixed(1) + 's'
        if (recMode && recMode.ok && recMode.provider && recId !== 'cpu' && !isGpuProv(recMode.provider)) {
          txt += '；不过这一档本次实测跑在 CPU 上，没启用显卡加速'
        }
        const gpuRow = byId.gpu
        if (recId !== 'gpu' && gpuRow && gpuRow.ok && gpuRow.provider && !isGpuProv(gpuRow.provider)) {
          txt += '；「仅 GPU」这一档本次也跑在 CPU 上'
        }
        txt += '。可以选择它，也可以自行选其他模式。'
        note.textContent = txt
      } else {
        note.hidden = true
        note.textContent = ''
      }
    }

    const checked = rows.querySelector('input[name="perfmode"]:checked')
    _perfSelectedMode = checked ? checked.value : (recId || '')
    if (applyBtn) applyBtn.disabled = !checked
  }

  async function runPerfBench() {
    const stateEl = perfEl('perf-state')
    const table = perfEl('perf-table')
    const rows = perfEl('perf-rows')
    const note = perfEl('perf-note')
    const rerun = perfEl('perf-rerun')
    const apply = perfEl('perf-apply')
    if (stateEl) { stateEl.hidden = false; stateEl.textContent = '准备中…' }
    if (table) table.hidden = true
    if (rows) rows.textContent = ''
    if (note) { note.hidden = true; note.textContent = '' }
    if (apply) { apply.disabled = true; apply.textContent = '应用所选模式' }
    _perfSelectedMode = ''
    _perfLastResult = null
    if (!api || !api.perf || typeof api.perf.bench !== 'function') {
      if (stateEl) stateEl.textContent = '性能测试服务未连接：请确认应用主进程已启动'
      if (rerun) rerun.disabled = false
      return
    }
    if (rerun) rerun.disabled = true
    try {
      if (!_perfUnsub && typeof api.perf.onEvent === 'function') {
        _perfUnsub = api.perf.onEvent((ev) => {
          if (!ev) return
          const st = perfEl('perf-state')
          if (st && st.hidden === false && (ev.text || ev.message || ev.stage)) {
            st.textContent = String(ev.text || ev.message || ev.stage)
          }
        })
      }
      const r = await api.perf.bench({})
      const modes = (r && Array.isArray(r.modes)) ? r.modes : []
      const anyOk = modes.some((m) => m && m.ok)
      if (!r || r.ok === false || (modes.length && !anyOk)) {
        const reason = (r && (r.err || r.error)) || (modes.length && !anyOk ? '三档基准全部失败' : '未知原因')
        if (stateEl) {
          stateEl.hidden = false
          stateEl.textContent = '性能测试失败：' + reason
          stateEl.style.whiteSpace = 'pre-wrap'
        }
        if (_perfForceMode) {
          _perfFailed = true
          const closeBtn = document.getElementById('perf-close')
          if (closeBtn) closeBtn.style.display = ''
          if (note) {
            note.hidden = false
            note.style.whiteSpace = 'pre-wrap'
            note.textContent = '怎么修：① 语音转写运行环境或 SenseVoice 模型缺失 → 打开「设置 → 其他设置 → 安装 / 修复转写环境」→「一键配置全部」；② 缺少性能测试组件或素材 → 在「安装 / 修复转写环境」里重新配置系统环境（会补全 perf-bench.py 与 perf-speech-120s.ogg），然后点右上角「重新测试」；③ 显卡/驱动异常可先改用「仅 CPU」。修好后点右上角「重新测试」；也可以点右上角 × 关闭并放弃本次转码。'
          }
        }
        return
      }
      _perfLastResult = r
      if (note) { note.style.whiteSpace = '' }
      renderPerfResult(r)
    } catch (err) {
      if (stateEl) {
        stateEl.hidden = false
        stateEl.textContent = '性能测试失败：' + (err && err.message ? err.message : String(err))
      }
      if (_perfForceMode) {
        _perfFailed = true
        const closeBtn = document.getElementById('perf-close')
        if (closeBtn) closeBtn.style.display = ''
      }
    } finally {
      if (rerun) rerun.disabled = false
    }
  }

  async function applyPerfMode() {
    const rows = perfEl('perf-rows')
    const picked = rows && rows.querySelector('input[name="perfmode"]:checked')
    if (!picked) {
      const st = perfEl('perf-state')
      if (st) { st.hidden = false; st.textContent = '请先选一个模式' }
      return
    }
    if (_perfForceMode && (!_perfLastResult || _perfLastResult.ok === false)) {
      const st = perfEl('perf-state')
      if (st) { st.hidden = false; st.textContent = '性能测试尚未完成，请先等待测试完成或点右上角重新测试' }
      return
    }
    const mode = picked.value
    const payload = {
      accelMode: mode,
      mode,
      result: _perfLastResult || { dur: 0, timing: '', modes: [], recommend: '', gainVsSecond: 0, recGpu: true, note: '' },
    }
    try {
      if (api && api.perf && typeof api.perf.saveResult === 'function') {
        const r = await api.perf.saveResult(payload)
        if (r && r.ok === false) throw new Error((r && (r.error || r.err)) || '保存失败')
      }
      if (api && api.perf && typeof api.perf.saveMode === 'function') {
        const r = await api.perf.saveMode(mode)
        if (r && r.ok === false) throw new Error((r && (r.error || r.err)) || '保存失败')
      }
      if (state.settings && typeof state.settings === 'object') {
        state.settings.accelMode = mode
        state.settings.perfTestedAt = Date.now()
        if (_perfLastResult) state.settings.perfResult = _perfLastResult
        syncAccelUI(state.settings)
      }
      const wasForce = _perfForceMode
      _perfForceMode = false
      _perfFailed = false
      const closeBtn = document.getElementById('perf-close')
      if (closeBtn) closeBtn.style.display = ''
      closePerfModal()
      if (wasForce) perfGateFinish(true)
      toast('已应用模式：' + perfModeLabel(mode), { kind: 'ok', duration: 2600 })
    } catch (err) {
      toast('应用模式失败：' + (err && err.message ? err.message : String(err)), { kind: 'warn' })
    }
  }

  window.__sbEnsurePerfTested = ensurePerfTested
  window.__sbPerfGateState = () => ({ force: _perfForceMode, failed: _perfFailed, pending: _perfGateResolvers.length })

  /* ---------- §1.15.3 可见的 .model-pop 关闭 ---------- */

  function closeVisibleModelPop() {
    const pops = Array.from(document.querySelectorAll('.model-pop'))
    const visible = pops.filter((p) => !p.hidden && p.getClientRects().length > 0)
    if (!visible.length) return false
    for (const p of visible) p.hidden = true
    if (typeof window.clearTransientPopups === 'function') {
      try { window.clearTransientPopups() } catch {}
    }
    return true
  }

  /* ---------- §1.15.1 图片大图预览（完整外壳） ---------- */

  let _pv = null
  let _pvShellReady = false

  function initImagePreviewShellOnce() {
    if (_pvShellReady) return
    _pvShellReady = true
    const root = document.createElement('div')
    root.className = 'img-preview'
    root.id = 'img-preview'
    root.hidden = true

    const canvas = el('div', 'img-pv-canvas')
    const world = el('div', 'img-pv-world')
    const img = document.createElement('img')
    img.className = 'img-preview-img'
    img.alt = '图片大图'
    img.draggable = false
    world.appendChild(img)
    canvas.appendChild(world)

    const bar = el('div', 'img-pv-bar')
    const mkBtn = (icon, label, act, tip) => {
      const b = iconBtn(icon, label, { tip: tip || label })
      b.dataset.pv = act
      bar.appendChild(b)
      return b
    }
    mkBtn('minus', '缩小图片', 'out')
    const val = el('span', 'img-pv-val', '100%')
    bar.appendChild(val)
    mkBtn('plus', '放大图片', 'in')
    mkBtn('maximize', '适屏', 'fit', '整张图完整显示在窗口内')
    const actualBtn = el('button', 'btn icon-btn pv-actual', '1:1')
    actualBtn.type = 'button'
    attachTip(actualBtn, '按图片原始像素 1:1 显示', { ariaLabel: '实际大小（1:1）' })
    actualBtn.dataset.pv = 'actual'
    bar.appendChild(actualBtn)
    mkBtn('close', '关闭图片预览', 'close', '关闭（Esc）')

    const hint = el('div', 'img-pv-hint', '滚轮缩放 · 按住拖动 · 双击切换适屏/实际大小 · Esc 关闭')
    root.appendChild(canvas)
    root.appendChild(bar)
    root.appendChild(hint)
    document.body.appendChild(root)

    _pv = {
      root, canvas, world, img, val,
      k: 1, tx: 0, ty: 0, fitK: 1,
      minK: 0.05, maxK: 8,
      drag: null,
    }

    const apply = () => {
      const p = _pv
      p.world.style.transform = `translate(${p.tx}px, ${p.ty}px) scale(${p.k})`
      p.val.textContent = `${Math.round(p.k * 100)}%`
    }
    const canvasSize = () => {
      const r = _pv.canvas.getBoundingClientRect()
      return { w: r.width || 1, h: r.height || 1 }
    }
    const clamp = (k) => Math.max(_pv.minK, Math.min(_pv.maxK, k))
    const fit = () => {
      const p = _pv
      const { w, h } = canvasSize()
      const nw = p.img.naturalWidth || 1
      const nh = p.img.naturalHeight || 1
      const k = clamp(Math.min(w / nw, h / nh))
      p.fitK = k
      p.k = k
      p.tx = (w - nw * k) / 2
      p.ty = (h - nh * k) / 2
      apply()
    }
    const actual = () => {
      const p = _pv
      const { w, h } = canvasSize()
      const nw = p.img.naturalWidth || 1
      const nh = p.img.naturalHeight || 1
      p.k = 1
      p.tx = (w - nw) / 2
      p.ty = (h - nh) / 2
      apply()
    }
    const zoomAt = (nextK, cx, cy) => {
      const p = _pv
      const oldK = p.k
      const k = clamp(nextK)
      if (k === oldK) return
      p.tx = cx - ((cx - p.tx) / oldK) * k
      p.ty = cy - ((cy - p.ty) / oldK) * k
      p.k = k
      apply()
    }
    const zoomCenter = (factor) => {
      const { w, h } = canvasSize()
      zoomAt(_pv.k * factor, w / 2, h / 2)
    }
    _pv.fit = fit
    _pv.actual = actual
    _pv.zoomAt = zoomAt
    _pv.zoomCenter = zoomCenter
    _pv.apply = apply

    canvas.addEventListener('wheel', (event) => {
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      zoomAt(_pv.k * factor, event.clientX - rect.left, event.clientY - rect.top)
    }, { passive: false })

    canvas.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      const p = _pv
      p.drag = { sx: event.clientX, sy: event.clientY, tx: p.tx, ty: p.ty }
      canvas.classList.add('panning')
      world.classList.add('panning-anim')
    })
    window.addEventListener('mousemove', (event) => {
      const p = _pv
      if (!p || !p.drag) return
      p.tx = p.drag.tx + (event.clientX - p.drag.sx)
      p.ty = p.drag.ty + (event.clientY - p.drag.sy)
      apply()
    })
    window.addEventListener('mouseup', () => {
      const p = _pv
      if (!p || !p.drag) return
      p.drag = null
      canvas.classList.remove('panning')
      world.classList.remove('panning-anim')
    })

    canvas.addEventListener('dblclick', () => {
      const p = _pv
      if (Math.abs(p.k - p.fitK) < 0.001) actual()
      else fit()
    })

    bar.addEventListener('click', (event) => {
      const btn = event.target.closest ? event.target.closest('[data-pv]') : null
      if (!btn) return
      const act = btn.dataset.pv
      if (act === 'out') zoomCenter(1 / 1.25)
      else if (act === 'in') zoomCenter(1.25)
      else if (act === 'fit') fit()
      else if (act === 'actual') actual()
      else if (act === 'close') root.hidden = true
    })

    document.addEventListener('keydown', (event) => {
      if (!_pv || _pv.root.hidden) return
      if (event.key === 'Escape') {
        event.preventDefault()
        _pv.root.hidden = true
        return
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomCenter(1.25)
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        zoomCenter(1 / 1.25)
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        fit()
      }
    })
  }

  function openImagePreviewFull(src) {
    if (!src) return
    initImagePreviewShellOnce()
    const p = _pv
    if (!p) return
    p.root.hidden = false
    p.k = 1
    p.tx = 0
    p.ty = 0
    const onReady = () => {
      if (p.root.hidden) return
      if ((p.img.naturalWidth || 0) > 0) p.fit()
    }
    p.img.onload = onReady
    p.img.src = src
    if (p.img.complete && (p.img.naturalWidth || 0) > 0) onReady()
  }

  /* ---------- 聊天气泡时间戳跳转（[mm:ss] / [h:mm:ss] → .ts-jump） ---------- */

  function linkifyTimestamps(root) {
    if (!root || !document.createTreeWalker) return
    const skipTags = new Set(['PRE', 'CODE', 'A', 'BUTTON', 'SCRIPT', 'STYLE', 'TEXTAREA'])
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    let cur = walker.nextNode()
    while (cur) {
      const parent = cur.parentNode
      if (parent && !skipTags.has(String(parent.nodeName || '').toUpperCase()) && !(parent.closest && parent.closest('.ts-jump'))) {
        if (/\[\d{1,2}:\d{2}(?::\d{2})?\]/.test(cur.nodeValue || '')) nodes.push(cur)
      }
      cur = walker.nextNode()
    }
    for (const node of nodes) {
      const text = String(node.nodeValue || '')
      const re = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g
      const frag = document.createDocumentFragment()
      let last = 0
      let m
      while ((m = re.exec(text))) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)))
        const sec = m[3] !== undefined ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2])
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'ts-jump'
        btn.dataset.sec = String(sec)
        btn.title = `点击跳转到 ${fmtSec(sec)}`
        btn.textContent = m[0]
        frag.appendChild(btn)
        last = m.index + m[0].length
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)))
      if (node.parentNode) node.parentNode.replaceChild(frag, node)
    }
  }

  function initTimestampJumpDelegation() {
    if (initTimestampJumpDelegation.done) return
    initTimestampJumpDelegation.done = true
    document.addEventListener('click', (event) => {
      const t = event.target
      if (!t || !t.closest) return
      const node = t.closest('.ts-jump, .ts-btn, [data-sec]')
      if (!node) return
      // 复盘面板与导图树已有各自监听，避免重复触发
      if (node.closest('#summary-pane, #advice-pane, #outline-tree')) return
      const sec = node.dataset && node.dataset.sec !== undefined ? node.dataset.sec : ''
      if (sec === '') return
      event.preventDefault()
      void seekVideo(sec)
    })
  }

  /* ---------- 日志变更自动刷新（logs:changed） ---------- */

  function initLogsChangedOnce() {
    if (initLogsChangedOnce.done) return
    if (!api || !api.logs || typeof api.logs.onChanged !== 'function') return
    initLogsChangedOnce.done = true
    let timer = null
    try {
      api.logs.onChanged(() => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          try { void loadCoursePickerItems() } catch {}
          try { if (typeof fillOutlineSources === 'function') void fillOutlineSources() } catch {}
        }, 200)
      })
    } catch {}
  }

  /* ---------- 扩展下载转码进度（capture:event → 应用内转码日志卡，不再单独浮层卡片） ---------- */

  const extCaptureCardState = { active: false, stage: '', taskId: null, jobId: '', title: '', finishedAt: 0 }

  function extCaptureMapStep(ev) {
    const stageRaw = String((ev && (ev.stage || ev.type)) || '').trim()
    const low = stageRaw.toLowerCase()
    const p = ev && ev.pipeline && typeof ev.pipeline === 'object' ? ev.pipeline : {}
    const ptype = String(p.type || '').toLowerCase()
    const title = String((ev && ev.title) || p.title || '').slice(0, 90)
    const rawText = String((ev && (ev.text || ev.message)) || '').trim()
    const clean = (t) => String(t || '').replace(/^pipeline-[a-z-]+[：:]\s*/i, '').trim()
    if (low === 'pipeline-job-failed' || ptype === 'job-failed' || low === 'failed' || low === 'error') {
      const why = String((ev && (ev.reason || ev.detail || ev.error)) || clean(rawText) || '下载转码失败').replace(/\s+/g, ' ').trim()
      return { terminal: 'failed', why, title }
    }
    if (low === 'pipeline-job-canceled' || ptype === 'job-canceled' || low === 'pipeline-canceled' || low === 'canceled') {
      return { terminal: 'canceled' }
    }
    if (ptype === 'download-start' || low === 'pipeline-download-start') return { line: `扩展下载｜开始下载${title ? '：' + title : ''}`, running: true }
    if (ptype === 'download-done' || low === 'pipeline-download-done') return { line: `扩展下载｜下载完成${title ? '：' + title : ''}`, running: false }
    if (ptype === 'transcode-start' || low === 'pipeline-transcode-start') return { line: `扩展转写｜开始转写${title ? '：' + title : ''}`, running: true }
    if (ptype === 'transcode-done' || low === 'pipeline-transcode-done') return { line: `扩展转写｜转写完成${title ? '：' + title : ''}`, running: false }
    if (ptype === 'ai-start' || low === 'pipeline-ai-start') return { line: `扩展 AI 修正｜开始${title ? '：' + title : ''}`, running: true }
    if (ptype === 'ai-done' || low === 'pipeline-ai-done') return { line: `扩展 AI 修正｜完成${title ? '：' + title : ''}`, running: false, done: true }
    if (ptype === 'offline-done' || low === 'pipeline-offline-done') return { line: `扩展转码｜完成（离线模式，跳过 AI 修正）${title ? '：' + title : ''}`, running: false, done: true }
    if (low === 'done' || low === 'complete' || low === 'completed' || low === 'finished') return { line: '扩展任务完成', running: false, done: true }
    if (low === 'connect') return { line: '扩展请求抓取 · 正在准备…', running: true }
    if (low === 'pipeline-queued') return { line: '扩展请求抓取 · ' + (clean(rawText) || '已入队三级流水线'), running: true }
    const text = clean(rawText) || rawText
    if (!text) return null
    const isRunning = /正在|开始|准备|下载中|转写中|识别中|抽帧|处理中|…$|\.\.\.$/.test(text)
    return { line: text.slice(0, 200), running: isRunning }
  }

  function extCaptureStepLine(msg, key, text, opts) {
    if (!msg) return
    // 同类阶段步骤仅保留最新状态，避免长日志刷屏（保留终态行）
    mediaCardStep(msg, key, text, opts || {})
  }

  function updateExtCaptureCard(ev) {
    if (!ev || typeof ev !== 'object') return
    const step = extCaptureMapStep(ev)
    if (!step) return
    extCaptureCardState.active = true
    extCaptureCardState.stage = String(ev.stage || ev.type || '')
    const title = String(ev.title || (ev.pipeline && ev.pipeline.title) || '').slice(0, 90)
    const msg = mediaCardEnsure('ext-transcribe', '', title || '')
    const isNewCard = Boolean(msg && (!Array.isArray(msg.steps) || !msg.steps.length))
    if (msg && title && !msg.title) msg.title = title
    // 真实视频名（下载解析结果）优先于扩展传进来的页面标题；来源固定标记为扩展下载
    const realVideoTitle = String(ev.videoTitle || '').trim().slice(0, 120)
    if (msg && realVideoTitle) msg.title = realVideoTitle
    if (msg && !msg.source) msg.source = String(ev.source || 'ext')
    if (isNewCard) { try { renderThread() } catch {} }
    if (!extCaptureCardState.taskId) {
      extCaptureCardState.taskId = beginTask('capture', '扩展下载转码', () => {
        try { if (api && api.capture && typeof api.capture.cancel === 'function') api.capture.cancel() } catch {}
      })
    }
    if (step.terminal === 'failed') {
      for (const x of Array.isArray(msg && msg.steps) ? msg.steps : []) x.running = false
      const whyText = `${step.title ? step.title + ' · ' : ''}${step.why || '下载转码失败'}`
      mediaCardFinish({ ok: false, error: step.why || 'download-failed', title: step.title || '' }, false, whyText)
      extCaptureCardState.active = false
      extCaptureCardState.finishedAt = Date.now()
      if (extCaptureCardState.taskId) { try { endTask(extCaptureCardState.taskId) } catch {} extCaptureCardState.taskId = null }
      return
    }
    if (step.terminal === 'canceled') {
      mediaCardFinish({ ok: false, canceled: true }, true, '')
      extCaptureCardState.active = false
      extCaptureCardState.finishedAt = Date.now()
      if (extCaptureCardState.taskId) { try { endTask(extCaptureCardState.taskId) } catch {} extCaptureCardState.taskId = null }
      return
    }
    if (step.done) {
      extCaptureStepLine(msg, 'ext-ai-done', step.line, { running: false })
      if (extCaptureCardState.taskId) { try { endTask(extCaptureCardState.taskId) } catch {} extCaptureCardState.taskId = null }
      mediaCardFinish({ ok: true, file: String(ev.file || ''), title: String(ev.videoTitle || ev.title || msg.title || ''), segments: Number(ev.segments) || 0 }, false, '')
      extCaptureCardState.active = false
      extCaptureCardState.finishedAt = Date.now()
      return
    }
    const key = `ext:${String((ev.pipeline && ev.pipeline.type) || ev.stage || 'step')}`
    extCaptureStepLine(msg, key, step.line, { running: Boolean(step.running) })
  }

  function initCaptureEventsOnce() {
    if (initCaptureEventsOnce.done) return
    if (!api || !api.capture || typeof api.capture.onEvent !== 'function') return
    initCaptureEventsOnce.done = true
    try {
      api.capture.onEvent((ev) => {
        if (!ev || typeof ev !== 'object') return
        if (ev.fromExt !== true) return
        try { updateExtCaptureCard(ev) } catch (e) { logErr('extCaptureCard', e) }
      })
    } catch {}
  }

  window.reattachExtCard = function reattachExtCard() {
    // 扩展下载进度已并入应用内转码日志卡，不再维护独立浮层卡片
  }

  /* ---------- 015 §3.11 外部写回订阅 ---------- */

  function initExternalAppend() {
    if (!api || typeof api.onExternalAppend !== 'function') return
    try {
      api.onExternalAppend(async (payload) => {
        try {
          const cid = payload && typeof payload === 'object' ? String(payload.chatId || '') : ''
          await refreshChats()
          const active = state.activeId
          if (!active) {
            // 应用停在「新对话」空页时，扩展答疑自动新建/写回的会话直接打开，答疑记录立刻可见
            const input = document.getElementById('input')
            const typing = Boolean(input && input.value && input.value.trim())
            if (cid && !typing) { await openChat(cid); return }
            if (cid) toast('收到网页端新消息')
            return
          }
          if (cid && cid !== active) {
            toast('收到网页端新消息')
            return
          }
          if (!state.chats.some((c) => c.id === active)) return
          const streaming = !!(_streamLock && _streamLock.ownerId === active)
          if (streaming) {
            state._pendingExternal = true
            return
          }
          if (api.chats && typeof api.chats.get === 'function') {
            const full = await api.chats.get({ id: active })
            if (state.activeId !== active) return
            state.messages = (full && Array.isArray(full.messages)) ? full.messages : []
            renderThread()
          }
        } catch (err) {
          logErr('externalAppend', err)
        }
      })
    } catch (err) {
      logErr('initExternalAppend', err)
    }
  }

  /* ---------- 课程选择器（B04 §3.2 / 可搜索下拉） ---------- */

  async function loadCoursePickerItems() {
    coursePickerState.loading = true
    coursePickerState.error = ''
    const seq = (coursePickerState.seq = (coursePickerState.seq || 0) + 1)
    let logs = []
    let media = []
    let err = ''
    try {
      if (!api || !api.logs || typeof api.logs.list !== 'function') throw new Error('课程日志服务未连接（logs:list）')
      const r = await api.logs.list()
      if (r && r.ok === false) err = String(r.error || '读取失败')
      else logs = r && Array.isArray(r.logs) ? r.logs : []
    } catch (e) {
      err = String(e && e.message ? e.message : e)
    }
    try {
      if (!err && api && api.media && typeof api.media.list === 'function') {
        const m = await api.media.list()
        if (m && m.ok !== false && Array.isArray(m.logs)) media = m.logs
      }
    } catch {}
    let books = []
    try {
      if (api && api.books && typeof api.books.list === 'function') {
        const br = await api.books.list()
        if (br && br.ok !== false && Array.isArray(br.books)) books = br.books
      }
    } catch {}
    if (seq !== coursePickerState.seq) return
    const items = []
    for (const l of logs) {
      if (!l || !l.file) continue
      items.push({
        value: String(l.file),
        title: String(l.title || l.name || '未命名课程'),
        sub: [l.course ? `《${l.course}》` : '', l.chapterId || '', l.duration || ''].filter(Boolean).join(' · '),
        group: '课程日志',
      })
    }
    for (const m of media) {
      if (!m || !m.file) continue
      items.push({
        value: String(m.file),
        title: String(m.title || m.name || '未命名转写'),
        sub: [m.source || '', m.duration || ''].filter(Boolean).join(' · '),
        group: '本地转写',
      })
    }
    for (const b of books) {
      if (!b || !b.key) continue
      items.push({
        value: 'book:' + String(b.key),
        title: String(b.title || '未命名电子书'),
        sub: [(Array.isArray(b.authors) && b.authors.length ? b.authors.join('、') : '作者未知'), b.publisher || '', b.chars ? `${b.chars} 字` : ''].filter(Boolean).join(' · '),
        group: '电子书',
      })
    }
    coursePickerState.items = items
    coursePickerState.error = err
    coursePickerState.loaded = !err
    coursePickerState.loading = false
  }

  function selectCoursePick(value, label) {
    const pick = document.getElementById('course-pick')
    const input = document.getElementById('course-picker-input')
    const sel = document.getElementById('course-select')
    coursePickerState.value = String(value || '')
    coursePickerState.label = String(label || '')
    if (pick) pick.classList.toggle('picked', Boolean(value))
    if (input) input.value = coursePickerState.label
    if (sel) {
      let found = Array.from(sel.options).some((o) => o.value === coursePickerState.value)
      if (!found && coursePickerState.value) {
        const o = document.createElement('option')
        o.value = coursePickerState.value
        o.textContent = coursePickerState.label || coursePickerState.value
        sel.appendChild(o)
        found = true
      }
      sel.value = coursePickerState.value
      try { sel.dispatchEvent(new Event('change', { bubbles: true })) } catch {}
    }
    renderComposerIntents()
  }

  function renderCoursePickerList() {
    const pop = document.getElementById('course-picker-pop')
    const input = document.getElementById('course-picker-input')
    if (!pop) return
    pop.textContent = ''
    pop.appendChild(el('div', 'cp-hint', '不选：自动检索全部课程记录；选定：只参考这一门课'))
    if (coursePickerState.loading && !coursePickerState.loaded) {
      pop.appendChild(el('div', 'cp-empty', '正在读取课程记录…'))
      return
    }
    if (coursePickerState.error) {
      pop.appendChild(el('div', 'cp-empty', '读取课程日志失败：' + coursePickerState.error))
      return
    }
    const typed = input ? input.value.trim().toLowerCase() : ''
    const match = (it) => !typed || `${it.title} ${it.sub}`.toLowerCase().includes(typed)
    if (!typed || '自动选择（不指定课程）'.includes(typed)) {
      const auto = el('button', 'cp-item' + (!coursePickerState.value ? ' active' : ''))
      auto.type = 'button'
      auto.dataset.value = ''
      auto.appendChild(el('span', 'cp-item-title', '自动选择（不指定课程）'))
      auto.appendChild(el('span', 'cp-item-sub', '按问题自动检索全部课程记录'))
      auto.addEventListener('click', (event) => {
        event.stopPropagation()
        selectCoursePick('', '')
        closeCoursePicker(true)
      })
      pop.appendChild(auto)
    }
    const shown = coursePickerState.items.filter(match)
    let lastGroup = ''
    for (const it of shown) {
      if (it.group !== lastGroup) {
        lastGroup = it.group
        pop.appendChild(el('div', 'cp-group', it.group))
      }
      const row = el('button', 'cp-item' + (it.value === coursePickerState.value ? ' active' : ''))
      row.type = 'button'
      row.dataset.value = it.value
      row.appendChild(el('span', 'cp-item-title', it.title))
      if (it.sub) row.appendChild(el('span', 'cp-item-sub', it.sub))
      row.addEventListener('click', (event) => {
        event.stopPropagation()
        selectCoursePick(it.value, it.title)
        closeCoursePicker(true)
      })
      pop.appendChild(row)
    }
    if (!shown.length) {
      const emptyText = typed ? '没有匹配的课程记录' : '还没有课程记录。用「录制课程」录制正在播放的网课，或用「导入视频」把视频转成文字。'
      const empty = el('div', 'cp-empty', emptyText)
      empty.id = 'course-picker-empty'
      pop.appendChild(empty)
    }
  }

  async function openCoursePicker() {
    const pop = document.getElementById('course-picker-pop')
    const input = document.getElementById('course-picker-input')
    if (!pop || !input) return
    if (coursePickerState.open) return
    coursePickerState.open = true
    pop.hidden = false
    input.readOnly = false
    input.value = ''
    input.placeholder = '输入关键词搜索课程…'
    renderCoursePickerList()
    input.focus()
    if (!coursePickerState.loaded || coursePickerState.error) {
      coursePickerState.loading = true
      renderCoursePickerList()
      await loadCoursePickerItems()
      if (coursePickerState.open) renderCoursePickerList()
    }
  }

  function closeCoursePicker(restore) {
    const pop = document.getElementById('course-picker-pop')
    const input = document.getElementById('course-picker-input')
    if (!coursePickerState.open && pop && pop.hidden) return
    coursePickerState.open = false
    if (pop) pop.hidden = true
    if (input) {
      input.readOnly = true
      input.placeholder = '日志选择'
      if (restore !== false) input.value = coursePickerState.label
    }
    const host = document.getElementById('composer-course-host')
    if (host) host.hidden = false
    renderComposerIntents()
  }

  /* ===== v1.17.2：输入区按钮「焦点追光」——鼠标靠近即从左下角到右上角 0.5s 蓝色渐变填充，完成后悬浮放大 5% ===== */
  const COMPOSER_LIGHT_PAD = 36
  // 纯函数：指针 (px,py) 是否进入按钮矩形外扩 pad 的接近区（进入阈值带滞回，防边界抖动）
  function composerNear(px, py, rect, pad, wasLit) {
    if (!rect) return false
    const p = pad === undefined ? COMPOSER_LIGHT_PAD : Number(pad) || 0
    const h = wasLit ? p + 8 : p
    return px >= rect.left - h && px <= rect.right + h && py >= rect.top - h && py <= rect.bottom + h
  }
  function initComposerFocusGlow() {
    if (initComposerFocusGlow.done) return
    initComposerFocusGlow.done = true
    const bar = document.querySelector('.composer-bar')
    if (!bar) return
    const targets = Array.from(bar.querySelectorAll('#btn-composer-plus, #btn-expert-hub, #btn-realtime-record, #btn-local-transcode, #course-pick, #btn-send'))
    if (!targets.length) return
    let raf = 0, lastX = -9999, lastY = -9999
    const lit = new Set()
    const light = (el) => {
      if (lit.has(el)) return
      lit.add(el)
      el.classList.remove('is-lit')
      // 重启动画：读一次布局强制回流
      void el.offsetWidth
      el.classList.add('is-lit')
    }
    const unlight = (el) => {
      if (!lit.has(el)) return
      lit.delete(el)
      el.classList.remove('is-lit')
    }
    const evaluate = () => {
      raf = 0
      const inWin = lastX >= 0 && lastY >= 0 && lastX <= window.innerWidth && lastY <= window.innerHeight
      for (const el of targets) {
        const rect = el.getBoundingClientRect()
        const near = inWin && composerNear(lastX, lastY, rect, COMPOSER_LIGHT_PAD, lit.has(el))
        if (near) light(el)
        else if (lit.has(el) && !el.matches(':focus-visible')) unlight(el)
      }
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(evaluate) }
    document.addEventListener('pointermove', (ev) => { lastX = ev.clientX; lastY = ev.clientY; schedule() }, { passive: true })
    document.addEventListener('mouseleave', () => { lastX = -9999; lastY = -9999; schedule() })
    bar.addEventListener('pointerleave', () => { /* 指针离开输入区后由外扩阈值自然熄灭 */ })
    for (const el of targets) {
      el.addEventListener('focus', () => { try { if (el.matches(':focus-visible')) light(el) } catch {} })
      el.addEventListener('blur', () => { if (!lit.has(el)) return; try { if (!el.matches(':focus-visible')) unlight(el) } catch {} })
    }
    evaluate()
  }

  function initCoursePicker() {
    const pick = document.getElementById('course-pick')
    const input = document.getElementById('course-picker-input')
    const pop = document.getElementById('course-picker-pop')
    if (!pick || !input || !pop) return
    pick.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('#course-picker-pop')) return
      event.preventDefault()
      event.stopPropagation()
      if (coursePickerState.open) closeCoursePicker(true)
      else openCoursePicker()
    })
    pop.addEventListener('click', (event) => event.stopPropagation())
    input.addEventListener('input', () => {
      if (!coursePickerState.open) {
        coursePickerState.open = true
        pop.hidden = false
        input.readOnly = false
      }
      renderCoursePickerList()
    })
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && coursePickerState.open) {
        event.preventDefault()
        event.stopPropagation()
        closeCoursePicker(true)
        return
      }
      if (event.key === 'Enter' && coursePickerState.open) {
        event.preventDefault()
        event.stopPropagation()
        const first = pop.querySelector('.cp-item')
        if (first) first.click()
      }
    })
    document.addEventListener('click', (event) => {
      if (!coursePickerState.open) return
      if (event.target && event.target.closest && event.target.closest('#course-pick')) return
      closeCoursePicker(true)
    })
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !coursePickerState.open) return
      if (imeBusy(event)) return
      event.preventDefault()
      event.stopPropagation()
      closeCoursePicker(true)
    }, true)
  }

  /* ---------- 命令面板（Ctrl+K）：搜索只筛选，确认才执行 ---------- */

  function initCommandPalette() {
    const mask = document.getElementById('cmdk-mask')
    const input = document.getElementById('cmdk-input')
    const list = document.getElementById('cmdk-list')
    if (!mask || !input || !list) return
    let filtered = []
    let active = 0
    let lastFocus = null

    function clickIf(id) {
      const node = document.getElementById(id)
      if (node && typeof node.click === 'function') node.click()
    }

    function allCommands() {
      const isLight = document.documentElement.getAttribute('data-theme') === 'light'
      const collapsed = document.body.classList.contains('side-collapsed')
      return [
        { id: 'new-chat', title: '新建对话', sub: '开启一个新会话', keys: 'new chat 新会话', icon: 'plus', run: () => clickIf('btn-new') },
        { id: 'settings', title: '打开设置', sub: 'API 设置 / AI 设置 / 其他设置', keys: 'settings 设置 配置', icon: 'settings', run: () => clickIf('btn-settings') },
        { id: 'expert', title: '学习工具', sub: '知识导图 / 总结 / 课件 / 演示 / 论文与书籍检索', keys: 'expert 学习工具 专家 课件 ppt', icon: 'bot', run: () => clickIf('btn-expert-hub') },
        { id: 'review-map', title: '课程复盘 · 知识导图', sub: '按主题重组课程内容，要点带时间戳', keys: 'outline map 导图 复盘', icon: 'message', run: () => { window.__outlineTargetView = 'map'; clickIf('btn-outline') } },
        { id: 'review-summary', title: '课程复盘 · 课程总结', sub: '', keys: 'summary 总结 复盘', icon: 'clipboard', run: () => { window.__outlineTargetView = 'summary'; clickIf('btn-outline') } },
        { id: 'review-advice', title: '课程复盘 · 学习建议', sub: '难度诊断 / 复习路线 / 自测题', keys: 'advice 建议 自测题 复盘', icon: 'bot', run: () => { window.__outlineTargetView = 'advice'; clickIf('btn-outline') } },
        { id: 'record', title: '录制课程', sub: '录制电脑正在播放的网课声音并转成文字', keys: 'record 录音 录制课程 音频', icon: 'mic', run: () => clickIf('btn-realtime-record') },
        { id: 'transcode', title: '导入视频', sub: '选择视频/音频文件或粘贴视频网址并转成文字', keys: 'media video transcode 导入视频 转成文字 视频 网址', icon: 'file', run: () => clickIf('btn-local-transcode') },
        { id: 'projects', title: '学习项目', sub: '打开学习项目（项目视图 / 新建项目）', keys: 'projects 学习项目 项目 工作区 workspace', icon: 'graduation-cap', run: () => openProjectsEntry() },
        { id: 'new-project', title: '新建学习项目', sub: '创建课程 / 书籍 / 课题工作区', keys: 'new project 新建 学习项目 项目', icon: 'graduation-cap', run: () => openNewProjectEntry() },
        { id: 'view-default', title: '切换到默认视图', sub: '侧栏只显示不属于任何项目的对话', keys: 'default view 默认视图 侧栏', icon: 'monitor', run: () => setSidebarView('default') },
        { id: 'view-projects', title: '切换到项目视图', sub: '侧栏显示学习项目工作区树', keys: 'projects view 项目视图 侧栏', icon: 'graduation-cap', run: () => setSidebarView('projects') },
        { id: 'new-project-chat', title: '新建项目对话', sub: '在当前选中的学习项目里新建对话', keys: 'new project chat 新建项目对话 项目对话', icon: 'graduation-cap', run: () => { const pid = _projState.currentId; if (!pid) { toast('请先选择一个学习项目', { kind: 'warn' }); return } void newProjectChat(pid) } },
        { id: 'templates', title: '模板中心', sub: '查看内置与自定义产物模板', keys: 'templates 模板 模板中心', icon: 'clipboard', run: () => { void openTemplatesModal() } },
        { id: 'profile', title: '我的学习情况', sub: '设置角色、学段、目标与输出语言', keys: 'profile 画像 角色 学生 教师', icon: 'user', run: () => { void openProfileModal() } },
        { id: 'books', title: '书籍检索', sub: '检索公版古籍 / 在线全文 / 导入电子书', keys: 'books 书籍 检索 电子书 读书', icon: 'book', run: () => { openBookInExpert() } },
        { id: 'theme', title: isLight ? '切换到深色主题' : '切换到浅色主题', sub: '在深色与浅色之间切换', keys: 'theme dark light 主题 深色 浅色', icon: 'moon', run: () => clickIf('btn-theme') },
        { id: 'sidebar', title: collapsed ? '展开侧边栏' : '收起侧边栏', sub: '把空间还给主内容', keys: 'sidebar 侧边栏 收起 展开', icon: 'monitor', run: () => clickIf(collapsed ? 'btn-side-show' : 'btn-side-hide') },
        { id: 'open-logs', title: '打开日志文件夹', sub: '在资源管理器中查看课程日志目录', keys: 'logs folder 日志 文件夹', icon: 'folder', run: () => clickIf('btn-open-logs') },
        { id: 'total-check', title: '检查日志完整性', sub: '检查 Total.md 索引与日志是否一致', keys: 'total check 索引 完整性', icon: 'clipboard', run: async () => { try { if (api && api.totalNotes && typeof api.totalNotes.check === 'function') { const r = await api.totalNotes.check(); toast(r && r.ok ? '日志完整性检查完成' : '检查失败：' + ((r && r.error) || '未知原因'), { kind: r && r.ok ? 'ok' : 'warn' }) } else toast('日志索引服务未连接', { kind: 'warn' }) } catch (e) { toast('检查失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) } } },
        { id: 'total-rebuild', title: '重建日志总索引', sub: '重新生成 Total.md（可能需要一点时间）', keys: 'total rebuild 重建 索引', icon: 'clipboard', run: async () => { try { if (api && api.totalNotes && typeof api.totalNotes.rebuild === 'function') { const r = await api.totalNotes.rebuild(); toast(r && r.ok ? '日志总索引已重建' : '重建失败：' + ((r && r.error) || '未知原因'), { kind: r && r.ok ? 'ok' : 'warn' }) } else toast('日志索引服务未连接', { kind: 'warn' }) } catch (e) { toast('重建失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) } } },
        { id: 'close-modal', title: '关闭当前弹窗', sub: '关闭最上层的弹窗或抽屉', keys: 'close modal drawer 关闭 弹窗', icon: 'close', run: () => {
          const opened = Array.from(document.querySelectorAll('.modal-mask:not(#cmdk-mask):not([hidden])')).filter((m) => m.id !== 'cmdk-mask')
          const top = opened[opened.length - 1]
          if (!top) return
          // 设置抽屉走取消按钮的未保存保护；其余走统一 closeModal（同步 body 状态 / 叠层清理）
          if (top.id === 'modal-settings') {
            const cancel = document.getElementById('btn-cancel-settings')
            if (cancel) { cancel.click(); return }
          }
          if (window.__sbModal && typeof window.__sbModal.close === 'function') {
            window.__sbModal.close(top.id)
            return
          }
          const btn = top.querySelector('[data-close], .modal-close')
          if (btn) btn.click()
          else top.hidden = true
        } },
      ]
    }

    function paintActive() {
      const nodes = Array.from(list.querySelectorAll('.cmdk-item'))
      for (const node of nodes) {
        const on = Number(node.dataset.index) === active
        node.classList.toggle('active', on)
        node.setAttribute('aria-selected', on ? 'true' : 'false')
        if (on) { try { node.scrollIntoView({ block: 'nearest' }) } catch {} }
      }
    }

    function render(query) {
      const q = String(query || '').trim().toLowerCase()
      const all = allCommands()
      filtered = !q ? all : all.filter((c) => `${c.title} ${c.sub} ${c.keys}`.toLowerCase().includes(q))
      if (active >= filtered.length) active = Math.max(0, filtered.length - 1)
      list.textContent = ''
      if (!filtered.length) {
        list.appendChild(el('div', 'cmdk-empty', '没有匹配的命令'))
        return
      }
      filtered.forEach((cmd, idx) => {
        const row = el('button', 'cmdk-item' + (idx === active ? ' active' : ''))
        row.type = 'button'
        row.setAttribute('role', 'option')
        row.setAttribute('aria-selected', idx === active ? 'true' : 'false')
        row.dataset.index = String(idx)
        row.appendChild(iconSpan(cmd.icon || 'search', 15))
        const body = el('span', 'cmdk-item-body')
        body.appendChild(el('span', 'cmdk-item-title', cmd.title))
        if (cmd.sub) body.appendChild(el('span', 'cmdk-item-sub', cmd.sub))
        row.appendChild(body)
        row.addEventListener('mousemove', () => { if (active !== idx) { active = idx; paintActive() } })
        row.addEventListener('click', (event) => { event.preventDefault(); runCommand(cmd) })
        list.appendChild(row)
      })
    }

    function open() {
      lastFocus = document.activeElement && document.activeElement.focus ? document.activeElement : null
      mask.hidden = false
      document.body.classList.add('cmdk-open')
      input.value = ''
      active = 0
      render('')
      try { input.focus(); input.select() } catch {}
    }

    function close() {
      if (mask.hidden) return
      mask.hidden = true
      document.body.classList.remove('cmdk-open')
      const target = lastFocus
      lastFocus = null
      if (target && target.isConnected && typeof target.focus === 'function') {
        try { target.focus() } catch {}
      }
    }

    function runCommand(cmd) {
      if (!cmd) return
      close()
      try { cmd.run() } catch (err) { console.error('[cmdk] 执行命令失败', err) }
    }

    input.addEventListener('input', () => { active = 0; render(input.value) })
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); event.stopPropagation()
        if (!filtered.length) return
        active = (active + (event.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length
        paintActive()
        return
      }
      if (event.key === 'Enter') {
        if (event.isComposing || event.keyCode === 229) return
        event.preventDefault(); event.stopPropagation()
        runCommand(filtered[active])
      }
    })
    mask.addEventListener('mousedown', (event) => { if (event.target === mask) close() })

    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === 'k' || event.key === 'K')) {
        if (event.isComposing || event.keyCode === 229) return
        event.preventDefault(); event.stopPropagation()
        if (mask.hidden) open(); else close()
        return
      }
      if (mask.hidden) return
      if (event.key === 'Escape') {
        if (imeBusy(event)) return
        event.preventDefault(); event.stopPropagation(); close()
      }
    }, true)
    const trigger = document.getElementById('btn-cmdk')
    if (trigger) trigger.addEventListener('click', () => { if (mask.hidden) open(); else close() })
  }

  /* ---------- M1：学习项目 / 统一素材库 / 溯源浮层 ---------- */

  let _projState = { open: false, projects: [], currentId: '', sources: [], legacy: [], templates: [], pageId: '', pageFromView: 'projects' }
  let _projNoteEditId = ''
  let _sideProjState = { expanded: new Set(), archivedOpen: false }
  let _sidebarView = 'default'
  const SRC_KIND_LABEL = { log: '课程日志', media: '本地转写', book: '电子书', pdf: 'PDF', webclip: '网页/文本', image: '图片', audio: '录音', slide: '课件' }

  function projBtn(text, cls, onClick) {
    const b = el('button', cls || 'btn', text)
    b.type = 'button'
    if (typeof onClick === 'function') b.addEventListener('click', onClick)
    return b
  }

  function openProjectsEntry() {
    setSidebarView('projects')
    void refreshSidebarProjects()
  }

  function openNewProjectEntry() {
    openNewProjectForm()
  }

  const COMPOSER_GUIDE_DISMISS_KEY = 'sb.composerGuideDismissed'
  let _composerGuideShown = false
  function composerGuideDismissed() {
    try { return localStorage.getItem(COMPOSER_GUIDE_DISMISS_KEY) === '1' } catch { return false }
  }
  function dismissComposerGuide() {
    _composerGuideShown = true
    try { localStorage.setItem(COMPOSER_GUIDE_DISMISS_KEY, '1') } catch {}
    const box = document.getElementById('composer-guide')
    if (box) { box.hidden = true; box.textContent = '' }
  }
  function showComposerGuide() {
    const box = document.getElementById('composer-guide')
    if (!box) return
    if (_composerGuideShown || composerGuideDismissed()) return
    const courseSel = document.getElementById('course-select')
    const hasCourse = Boolean(courseSel && courseSel.value)
    const activeChat = (Array.isArray(state.chats) ? state.chats : []).find((c) => c.id === state.activeId)
    const hasProject = Boolean(activeChat && activeChat.projectId)
    if (hasCourse || hasProject) return
    _composerGuideShown = true
    box.textContent = ''
    box.appendChild(el('span', 'composer-guide-text', '可添加到某学习项目 / 新建项目：AI 会优先使用项目资料；不强制，直接提问也可以。'))
    const newBtn = el('button', 'btn link', '新建项目')
    newBtn.type = 'button'
    newBtn.addEventListener('click', () => { dismissComposerGuide(); openNewProjectEntry() })
    const okBtn = el('button', 'btn link', '知道了')
    okBtn.type = 'button'
    okBtn.addEventListener('click', () => { dismissComposerGuide() })
    box.append(newBtn, okBtn)
    box.hidden = false
  }

  function fmtSideChatTime(ts) {
    const t = Number(ts) || 0
    if (!t) return ''
    const d = new Date(t)
    const now = new Date()
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
    if (sameDay) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    const y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) return '昨天'
    return `${d.getMonth() + 1}/${d.getDate()}`
  }

  function initSidebarViewUi() {
    const dBtn = document.getElementById('sb-view-default')
    const pBtn = document.getElementById('sb-view-projects')
    if (dBtn) dBtn.addEventListener('click', () => setSidebarView('default'))
    if (pBtn) pBtn.addEventListener('click', () => setSidebarView('projects'))
    let saved = 'default'
    try { saved = localStorage.getItem('sb.sidebarView') === 'projects' ? 'projects' : 'default' } catch {}
    setSidebarView(saved, { initial: true })
  }

  function setSidebarView(view, opts) {
    const v = view === 'projects' ? 'projects' : 'default'
    const o = opts && typeof opts === 'object' ? opts : {}
    if (v === 'projects' && typeof _batchMode !== 'undefined' && _batchMode) { try { setBatchMode(false) } catch {} }
    _sidebarView = v
    try { localStorage.setItem('sb.sidebarView', v) } catch {}
    const dBtn = document.getElementById('sb-view-default')
    const pBtn = document.getElementById('sb-view-projects')
    if (dBtn) { dBtn.classList.toggle('active', v === 'default'); dBtn.setAttribute('aria-selected', v === 'default' ? 'true' : 'false') }
    if (pBtn) { pBtn.classList.toggle('active', v === 'projects'); pBtn.setAttribute('aria-selected', v === 'projects' ? 'true' : 'false') }
    const chatList = document.getElementById('chat-list')
    const sideProj = document.getElementById('side-projects')
    const newBtn = document.getElementById('btn-new')
    if (chatList) chatList.hidden = v !== 'default'
    if (sideProj) sideProj.hidden = v !== 'projects'
    if (newBtn) newBtn.hidden = v !== 'default'
    if (v === 'projects') {
      const bb = document.getElementById('batch-bar')
      if (bb) bb.hidden = true
      renderSideProjects()
      if (!o.initial) void refreshSidebarProjects()
    } else {
      renderChatList()
      updateBatchBar()
    }
  }

  async function refreshSidebarProjects() {
    if (!api || !api.projects) return
    try {
      const [pl, sl] = await Promise.all([
        api.projects.list({ includeArchived: true }),
        api.sources && typeof api.sources.list === 'function' ? api.sources.list({}) : Promise.resolve({ ok: true, sources: [] }),
      ])
      _projState.projects = pl && pl.ok && Array.isArray(pl.projects) ? pl.projects : []
      _projState.sources = sl && sl.ok && Array.isArray(sl.sources) ? sl.sources : []
      if (_projState.currentId && !_projState.projects.some((p) => p.id === _projState.currentId)) _projState.currentId = ''
      renderSideProjects()
      updateTopTitle()
      if (_projState.pageId) {
        if (_projState.projects.some((p) => p.id === _projState.pageId)) await refreshProjectsModal()
        else closeProjectPage()
      }
    } catch (e) {
      toast('读取项目失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
    }
  }

  function buildSideProjectNode(p, archived) {
    const pid = String(p.id || '')
    const chats = (Array.isArray(state.chats) ? state.chats : []).filter((c) => (c.projectId || null) === pid).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const expanded = _sideProjState.expanded.has(pid)
    const node = el('div', 'side-proj-node' + (pid === _projState.currentId ? ' active' : '') + (archived ? ' archived' : ''))
    node.dataset.projectId = pid
    const row = el('div', 'side-proj-row')
    const toggle = iconBtn(expanded ? 'chevron-down' : 'chevron-right', expanded ? '收起项目对话' : '展开项目对话', {
      cls: 'icon-btn sm side-proj-toggle',
      tip: '展开/收起这个项目的对话子列表（不是折叠整个项目）。',
      attrs: { 'aria-expanded': expanded ? 'true' : 'false' },
      onClick: (event) => {
        if (event) event.stopPropagation()
        if (_sideProjState.expanded.has(pid)) _sideProjState.expanded.delete(pid)
        else _sideProjState.expanded.add(pid)
        renderSideProjects()
      },
    })
    const openBtn = el('button', 'side-proj-open')
    openBtn.type = 'button'
    openBtn.dataset.projectId = pid
    attachTip(openBtn, '打开项目工作台：管理素材、对话、产物、笔记与归档。')
    openBtn.appendChild(iconSpan('graduation-cap', 13))
    const txt = el('span', 'side-proj-main')
    txt.appendChild(el('span', 'side-proj-name', p.name || '未命名项目'))
    const typeLabel = { course: '课程', book: '书籍', topic: '课题' }[p.type] || p.type || ''
    txt.appendChild(el('span', 'side-proj-meta', `${typeLabel}${archived ? ' · 已归档' : ''} · ${chats.length} 对话 · ${(p.sources || []).length} 素材 · ${(p.artifacts || []).length} 产物`))
    openBtn.appendChild(txt)
    openBtn.addEventListener('click', () => { void openProjectPage(pid) })
    const openProjMenu = (event) => {
      event.preventDefault()
      event.stopPropagation()
      const x = Number.isFinite(event.clientX) && event.clientX ? event.clientX : openBtn.getBoundingClientRect().left + 16
      const y = Number.isFinite(event.clientY) && event.clientY ? event.clientY : openBtn.getBoundingClientRect().bottom
      showProjectContextMenu(x, y, p)
    }
    openBtn.addEventListener('contextmenu', openProjMenu)
    openBtn.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openProjMenu(event)
    })
    row.append(toggle, openBtn)
    node.appendChild(row)
    if (expanded) {
      const chatWrap = el('div', 'side-proj-chats')
      if (!chats.length) chatWrap.appendChild(el('div', 'side-proj-empty-chat', '还没有项目对话'))
      for (const chat of chats) {
        const item = el('div', 'side-chat-item' + (state.activeId === chat.id ? ' active' : ''))
        item.dataset.chatId = chat.id
        item.appendChild(el('span', 'side-chat-name', chat.title || '新对话'))
        item.appendChild(el('span', 'side-chat-time', fmtSideChatTime(chat.updatedAt)))
        item.addEventListener('click', () => { void openChat(chat.id) })
        item.addEventListener('contextmenu', (event) => {
          event.preventDefault()
          event.stopPropagation()
          showChatContextMenu(event.clientX, event.clientY, chat)
        })
        chatWrap.appendChild(item)
      }
      if (!archived) {
        const newBtn = iconBtn('plus', '在本项目下新建对话', {
          cls: 'icon-btn sm side-new-chat',
          tip: '在本项目下新建对话并带上项目资料。',
          onClick: (event) => { if (event) event.stopPropagation(); void newProjectChat(pid) },
        })
        chatWrap.appendChild(newBtn)
      } else {
        const tip = el('div', 'side-proj-archived-tip', '已归档：不能新建或移入对话')
        attachTip(tip, '先打开项目点「取消归档」，即可恢复新建与移入对话。')
        chatWrap.appendChild(tip)
      }
      node.appendChild(chatWrap)
    }
    return node
  }

  function renderSideProjects() {
    const root = document.getElementById('side-projects')
    if (!root) return
    root.textContent = ''
    const head = el('div', 'side-proj-head')
    head.appendChild(el('span', 'side-proj-title', '学习项目'))
    const newBtn = iconBtn('plus', '新建学习项目', {
      id: 'btn-project-new', cls: 'icon-btn sm side-proj-new',
      tip: '新建学习项目',
      onClick: () => openNewProjectForm(),
    })
    head.appendChild(newBtn)
    const impBtn = iconBtn('upload', '导入项目包', { id: 'btn-project-import', cls: 'icon-btn sm', tip: '导入项目包' })
    const impIn = document.createElement('input')
    impIn.type = 'file'; impIn.id = 'project-import-file'; impIn.accept = '.zip,.sbproj,.sbproj.zip,application/zip'; impIn.hidden = true
    impIn.addEventListener('change', async () => {
      const f = impIn.files && impIn.files[0]
      if (!f) return
      try {
        const b64 = await new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result || '').split(',')[1] || ''); fr.onerror = () => reject(fr.error); fr.readAsDataURL(f) })
        const r = await api.projects.import({ base64: b64, name: String(f.name || '').replace(/\.sbproj\.zip$/i, '').replace(/\.zip$/i, '') })
        if (r && r.ok) { toast('已导入项目：' + ((r.project && r.project.name) || f.name)); if (r.project && r.project.id) { _projState.currentId = r.project.id; _sideProjState.expanded.add(r.project.id) } await refreshSidebarProjects() }
        else toast('导入项目失败：' + ((r && (r.message || r.error)) || '项目包损坏或格式不支持'), { kind: 'warn' })
      } catch (e) { toast('导入项目失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
      impIn.value = ''
    })
    impBtn.addEventListener('click', () => impIn.click())
    head.append(impBtn, impIn)
    root.appendChild(head)
    const all = Array.isArray(_projState.projects) ? _projState.projects : []
    const active = all.filter((p) => !p.archived)
    const archived = all.filter((p) => p.archived)
    if (!all.length) {
      root.appendChild(el('div', 'side-proj-empty', '还没有学习项目'))
      return
    }
    if (!active.length) root.appendChild(el('div', 'side-proj-empty', '没有活动项目；已归档项目见下方'))
    for (const p of active) root.appendChild(buildSideProjectNode(p, false))
    if (archived.length) {
      const det = document.createElement('details')
      det.className = 'side-archived'
      det.open = Boolean(_sideProjState.archivedOpen)
      det.addEventListener('toggle', () => { _sideProjState.archivedOpen = det.open })
      const sum = document.createElement('summary')
      sum.className = 'side-archived-summary'
      sum.textContent = `已归档（${archived.length}）`
      attachTip(sum, '集中收纳已归档项目；点一下展开或收起，归档不会删除内容。')
      det.appendChild(sum)
      for (const p of archived) det.appendChild(buildSideProjectNode(p, true))
      root.appendChild(det)
    }
  }

  function setNewProjectError(text) {
    const err = document.getElementById('new-project-error')
    const nameIn = document.getElementById('new-project-name')
    if (err) { err.hidden = !text; err.textContent = text ? String(text) : '' }
    if (nameIn) nameIn.classList.toggle('invalid', Boolean(text))
  }

  function openNewProjectForm() {
    const nameIn = document.getElementById('new-project-name')
    const descIn = document.getElementById('new-project-desc')
    const radios = document.querySelectorAll('input[name="new-project-type"]')
    if (nameIn) nameIn.value = ''
    if (descIn) descIn.value = ''
    for (const r of radios) r.checked = r.value === 'course'
    setNewProjectError('')
    openModal('modal-project-new')
    setTimeout(() => { try { if (nameIn) nameIn.focus() } catch {} }, 60)
  }

  function initProjectFormUi() {
    const nameIn = document.getElementById('new-project-name')
    const createBtn = document.getElementById('btn-new-project-create')
    const cancelBtn = document.getElementById('btn-new-project-cancel')
    const moveCancel = document.getElementById('btn-move-project-cancel')
    if (nameIn) nameIn.addEventListener('input', () => { if (nameIn.classList.contains('invalid')) setNewProjectError('') })
    if (cancelBtn) cancelBtn.addEventListener('click', () => closeModal('modal-project-new'))
    if (moveCancel) moveCancel.addEventListener('click', () => closeModal('modal-move-project'))
    if (createBtn) createBtn.addEventListener('click', async () => {
      const name = String((nameIn && nameIn.value) || '').trim()
      if (!name) {
        setNewProjectError('请填写项目名称（必填）')
        try { if (nameIn) nameIn.focus() } catch {}
        return
      }
      const checked = document.querySelector('input[name="new-project-type"]:checked')
      const type = checked ? checked.value : 'course'
      const description = String((document.getElementById('new-project-desc') || {}).value || '').trim()
      createBtn.disabled = true
      try {
        const r = await api.projects.create({ name, type, description })
        if (r && r.ok && r.project) {
          const pid = r.project.id
          _projState.currentId = pid
          _sideProjState.expanded.add(pid)
          setNewProjectError('')
          closeModal('modal-project-new')
          await refreshSidebarProjects()
          setSidebarView('projects')
          renderSideProjects()
          toast('学习项目已创建')
          const node = document.querySelector(`.side-proj-node[data-project-id="${pid}"]`)
          if (node && node.scrollIntoView) { try { node.scrollIntoView({ block: 'nearest' }) } catch {} }
        } else {
          setNewProjectError('创建失败：' + ((r && (r.message || r.error)) || '未知错误'))
        }
      } catch (e) {
        setNewProjectError('创建失败：' + (e && e.message ? e.message : e))
      } finally {
        createBtn.disabled = false
      }
    })
  }

  function openMoveProjectModal(chat) {
    if (!chat) return
    _moveProjectChat = chat
    const list = document.getElementById('move-project-list')
    const tip = document.getElementById('move-project-tip')
    if (tip) tip.textContent = `把「${chat.title || '新对话'}」移入哪个学习项目？（只列活动项目）`
    if (list) {
      list.textContent = ''
      const active = (Array.isArray(_projState.projects) ? _projState.projects : []).filter((p) => !p.archived)
      if (!active.length) {
        list.appendChild(el('div', 'proj-empty-sm', '还没有活动项目，请先新建学习项目。'))
        const nb = iconBtn('plus', '新建学习项目', { id: 'btn-move-project-new', cls: 'icon-btn primary', tone: 'primary', onClick: () => { closeModal('modal-move-project'); openNewProjectForm() } })
        list.appendChild(nb)
      } else {
        for (const p of active) {
          const b = el('button', 'move-project-item')
          b.type = 'button'
          b.dataset.projectId = p.id
          b.appendChild(el('span', 'move-project-name', p.name || '未命名项目'))
          b.appendChild(el('span', 'move-project-meta', `${(p.sources || []).length} 素材 · ${(p.artifacts || []).length} 产物`))
          b.addEventListener('click', async () => {
            closeModal('modal-move-project')
            await moveChatToProject(chat, p.id)
          })
          list.appendChild(b)
        }
      }
    }
    openModal('modal-move-project')
  }

  let _moveProjectChat = null

  async function moveChatToProject(chat, projectId) {
    if (!chat) return false
    if (_streamLock && _streamLock.ownerId === chat.id) {
      toast('该对话正在生成回答，请先停止或等待完成', { kind: 'warn' })
      return false
    }
    const target = projectId ? String(projectId) : null
    if (target) {
      if (!_projState.projects.length) await refreshSidebarProjects()
      const p = (_projState.projects || []).find((x) => x.id === target)
      if (!p) { toast('目标项目不存在', { kind: 'warn' }); return false }
      if (p.archived) { toast('项目已归档，不能再移入对话', { kind: 'warn' }); return false }
    }
    let r = null
    try {
      if (!api || !api.chats || typeof api.chats.setProject !== 'function') throw new Error('会话服务未连接')
      r = await api.chats.setProject({ id: chat.id, projectId: target })
    } catch (e) {
      r = { ok: false, message: String((e && e.message) || e) }
    }
    if (!r || !r.ok) {
      toast((r && (r.message || r.error)) || '移动失败', { kind: 'warn' })
      return false
    }
    if (target) _sideProjState.expanded.add(target)
    await refreshChats()
    if (target) renderSideProjects()
    if (_projState.pageId) { try { await refreshProjectsModal() } catch {} }
    updateTopTitle()
    toast(target ? '已移入学习项目' : '已移出项目，回到默认视图')
    return true
  }

  async function newProjectChat(projectId) {
    const pid = String(projectId || '')
    if (!pid) return null
    if (_streamLock && _streamLock.ownerId === state.activeId) {
      toast('正在生成回答，请先点停止或等待完成')
      return null
    }
    if (!_projState.projects.some((p) => p.id === pid)) await refreshSidebarProjects()
    const proj = (_projState.projects || []).find((p) => p.id === pid)
    if (!proj) { toast('项目不存在', { kind: 'warn' }); return null }
    if (proj.archived) { toast('项目已归档，不能新建对话', { kind: 'warn' }); return null }
    let chats = []
    try {
      const list = await api.chats.list()
      chats = Array.isArray(list) ? list : []
      state.chats = chats
    } catch (e) {
      toast('读取会话列表失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
      return null
    }
    const isShell = (c) => c && (c.projectId || null) === pid && c.messageCount === 0 && c.titleAuto !== false && !c.lesson && (c.title || '新对话') === '新对话'
    const empties = chats.filter(isShell)
    const keep = empties.find((c) => c.id === state.activeId) || empties[0] || null
    for (const extra of empties) {
      if (keep && extra.id === keep.id) continue
      try {
        const res = await api.chats.delete({ id: extra.id })
        if (res === true && state.drafts instanceof Map) state.drafts.delete(extra.id)
      } catch {}
    }
    let target = keep
    if (!target) {
      let created = null
      try { created = await api.chats.create({ projectId: pid }) } catch (e) { created = { ok: false, message: String((e && e.message) || e) } }
      if (!created || !created.id) { toast('新建项目对话失败：' + ((created && (created.message || created.error)) || '未知错误'), { kind: 'warn' }); return null }
      target = created
    }
    _projState.currentId = pid
    _sideProjState.expanded.add(pid)
    await refreshChats()
    if (_projState.pageId) closeProjectPage({ keepView: true })
    state.activeId = target.id
    state.messages = []
    if (api && typeof api.setActiveChat === 'function') { try { api.setActiveChat(target.id) } catch {} }
    restoreDraft(target.id)
    renderChatList()
    renderSideProjects()
    renderThread()
    if (_projState.pageId) { try { await refreshProjectsModal() } catch {} }
    focusInput()
    return target
  }

  async function openProjectPage(projectId) {
    const pid = String(projectId || '')
    if (!pid) return
    if (!_projState.projects.some((p) => p.id === pid)) await refreshSidebarProjects()
    const p = (_projState.projects || []).find((x) => x.id === pid)
    if (!p) { toast('项目不存在', { kind: 'warn' }); return }
    if (!_projState.pageId) _projState.pageFromView = _sidebarView
    _projState.pageId = pid
    _projState.currentId = pid
    _sideProjState.expanded.add(pid)
    setSidebarView('projects', { initial: true })
    renderSideProjects()
    await refreshProjectsModal()
    updateTopTitle()
  }

  let _projGenRun = null
  let _modulesProgressBound = false

  function fmtElapsed(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
  }

  function projGenStepsHtml(step) {
    const names = ['校验参数', '读取素材', '匹配模板', '在线生成', '校验内容', '保存产物']
    return names.map((n, i) => `<span class="${i + 1 < step ? 'done' : (i + 1 === step ? 'current' : '')}">${i + 1 < step ? '✓ ' : ''}${i + 1}. ${n}</span>`).join('')
  }

  function projGenRenderDom() {
    const run = _projGenRun
    const panel = document.getElementById('proj-gen-panel')
    if (!panel) return
    if (!run || (run.projectId && _projState.pageId && run.projectId !== _projState.pageId)) { panel.hidden = true; return }
    panel.hidden = false
    panel.classList.toggle('is-error', run.state === 'error')
    panel.classList.toggle('is-done', run.state === 'done')
    panel.classList.toggle('is-cancelled', run.state === 'cancelled')
    const titleEl = document.getElementById('proj-gen-title')
    const stepEl = document.getElementById('proj-gen-step')
    const pctEl = document.getElementById('proj-gen-percent')
    const elEl = document.getElementById('proj-gen-elapsed')
    const fill = document.getElementById('proj-gen-fill')
    const shimmer = document.getElementById('proj-gen-shimmer')
    const track = document.getElementById('proj-gen-track')
    const labelEl = document.getElementById('proj-gen-label')
    const stepsEl = document.getElementById('proj-gen-steps')
    const hintEl = document.getElementById('proj-gen-hint')
    const iconEl = document.getElementById('proj-gen-icon')
    if (titleEl) titleEl.textContent = run.state === 'running' ? '正在生成（在线 AI）' : (run.state === 'done' ? '生成完成' : (run.state === 'error' ? '生成失败' : '已取消'))
    if (stepEl) stepEl.textContent = run.totalSteps ? `第 ${Math.max(1, Number(run.step) || 1)}/${run.totalSteps} 步` : ''
    if (pctEl) pctEl.textContent = run.indeterminate && run.state === 'running' ? '等待模型…' : `已完成 ${Number(run.percent) || 0}%`
    if (elEl) elEl.textContent = `已用时 ${fmtElapsed(run.state === 'running' ? Date.now() - run.startedAt : (run.elapsedMs || (Date.now() - run.startedAt)))}`
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, Number(run.percent) || 0))}%`
    if (shimmer) shimmer.hidden = !(run.indeterminate && run.state === 'running')
    if (track) {
      track.setAttribute('aria-valuenow', String(Math.max(0, Math.min(100, Number(run.percent) || 0))))
      track.setAttribute('aria-valuetext', `第 ${Number(run.step) || 1} 步：${run.label || ''}`)
      track.setAttribute('aria-busy', run.indeterminate && run.state === 'running' ? 'true' : 'false')
    }
    if (labelEl) labelEl.textContent = run.label || ''
    if (stepsEl) stepsEl.innerHTML = projGenStepsHtml(Number(run.step) || 1)
    if (hintEl) hintEl.hidden = !(run.state === 'running')
    if (iconEl) {
      iconEl.textContent = ''
      const icoName = run.state === 'done' ? 'check' : (run.state === 'error' ? 'warn' : (run.state === 'cancelled' ? 'close' : 'loader'))
      iconEl.appendChild(iconSpan(icoName, 15))
      iconEl.classList.toggle('spin', run.state === 'running')
    }
    const genBtn = document.getElementById('btn-proj-generate')
    if (genBtn) {
      const mineRunning = run.state === 'running' && (!run.projectId || run.projectId === _projState.pageId)
      genBtn.disabled = Boolean(mineRunning)
      genBtn.setAttribute('aria-busy', mineRunning ? 'true' : 'false')
    }
  }

  function projGenStart(projectId, module, title) {
    if (_projGenRun && _projGenRun.timer) clearInterval(_projGenRun.timer)
    const requestId = `pg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    _projGenRun = { projectId: String(projectId || ''), module: String(module || ''), title: String(title || ''), requestId, startedAt: Date.now(), step: 1, totalSteps: 6, stage: 'prepare', label: '正在准备生成…', percent: 4, indeterminate: false, state: 'running', timer: 0, elapsedMs: 0 }
    _projGenRun.timer = setInterval(() => { if (_projGenRun && _projGenRun.state === 'running') projGenRenderDom() }, 500)
    projGenRenderDom()
    return requestId
  }

  function projGenHandleProgress(evt) {
    if (!evt || evt.type !== 'modules:progress') return
    const run = _projGenRun
    if (!run || run.state !== 'running') return
    if (String(evt.requestId || '') !== run.requestId) return
    if (evt.projectId && run.projectId && String(evt.projectId) !== run.projectId) return
    run.step = Number(evt.step) || run.step
    run.totalSteps = Number(evt.totalSteps) || run.totalSteps
    run.stage = String(evt.stage || run.stage)
    run.label = String(evt.label || run.label)
    if (Number.isFinite(Number(evt.percent))) run.percent = Math.max(Number(run.percent) || 0, Math.min(100, Number(evt.percent)))
    run.indeterminate = Boolean(evt.indeterminate)
    projGenRenderDom()
  }

  function projGenFinish(result, opts) {
    const run = _projGenRun
    if (!run) return
    const o = opts && typeof opts === 'object' ? opts : {}
    if (run.timer) { clearInterval(run.timer); run.timer = 0 }
    run.elapsedMs = Date.now() - run.startedAt
    if (o.cancelled) { run.state = 'cancelled'; run.label = o.label || '已取消生成'; run.indeterminate = false }
    else if (result && result.ok) { run.state = 'done'; run.stage = 'done'; run.step = run.totalSteps || 6; run.percent = 100; run.label = '生成完成'; run.indeterminate = false }
    else { run.state = 'error'; run.indeterminate = false; run.label = `生成失败：${(result && (result.message || result.error)) || o.message || '未知错误'}` }
    projGenRenderDom()
  }

  function initModulesProgress() {
    if (_modulesProgressBound) return
    _modulesProgressBound = true
    try {
      if (api && api.modules && typeof api.modules.onEvent === 'function') {
        api.modules.onEvent((evt) => { if (evt && evt.type === 'modules:progress') projGenHandleProgress(evt) })
      }
    } catch {}
  }

  let _projMoreMenuBound = false
  function initProjectMoreMenuGlobal() {
    if (_projMoreMenuBound) return
    _projMoreMenuBound = true
    document.addEventListener('click', (event) => {
      const menu = document.getElementById('project-more-menu')
      if (!menu || menu.hidden) return
      if (event.target && event.target.closest && event.target.closest('.project-page-more-wrap')) return
      menu.hidden = true
      const btn = document.getElementById('btn-project-more')
      if (btn) btn.setAttribute('aria-expanded', 'false')
    })
    document.addEventListener('keydown', (event) => {
      const menu = document.getElementById('project-more-menu')
      if (!menu || menu.hidden) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        menu.hidden = true
        const btn = document.getElementById('btn-project-more')
        if (btn) { btn.setAttribute('aria-expanded', 'false'); try { btn.focus() } catch {} }
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const items = Array.from(menu.querySelectorAll('.pm-item'))
        if (!items.length) return
        const idx = items.indexOf(document.activeElement)
        const next = (idx + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        try { items[next].focus() } catch {}
      }
    }, true)
  }

  function projectActionItems(p) {
    return [
      { id: 'btn-project-page-templates', label: '模板中心', icon: 'layout-template', run: () => { void openTemplatesModal() } },
      { id: 'btn-project-page-profile', label: '我的学习情况', icon: 'circle-user', run: () => { void openProfileModal() } },
      { sep: true },
      {
        id: 'btn-proj-archive', label: p.archived ? '取消归档' : '归档项目', icon: p.archived ? 'archive-restore' : 'archive',
        run: async () => {
          const r = await api.projects.archive({ id: p.id, archived: !p.archived })
          if (r && r.ok) await refreshProjectsModal()
        },
      },
      {
        id: 'btn-proj-duplicate', label: '复制项目', icon: 'copy',
        run: async () => {
          const r = await api.projects.duplicate({ id: p.id })
          if (r && r.ok) {
            _projState.currentId = r.project.id
            if (_projState.pageId) _projState.pageId = r.project.id
            toast('已复制')
            await refreshProjectsModal()
          } else toast('复制失败', { kind: 'warn' })
        },
      },
      {
        id: 'btn-proj-export', label: '导出项目包', icon: 'package',
        run: async () => {
          const r = await api.projects.export({ id: p.id })
          if (r && r.ok) {
            _projState.lastExport = r.file
            const out = document.getElementById('proj-export-out')
            if (out) { out.hidden = false; out.textContent = '项目包已导出：' + r.file }
            toast('项目包已导出')
          } else toast('导出失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        },
      },
      { sep: true },
      {
        id: 'btn-proj-delete', label: '删除项目', icon: 'trash', danger: true,
        run: async () => {
          const chatCount = (Array.isArray(state.chats) ? state.chats : []).filter((c) => (c.projectId || null) === p.id).length
          if (!window.confirm(`确定删除项目「${p.name}」？只删除项目目录，不会删除课程日志和电子书。\n项目内的 ${chatCount} 个对话将移回默认视图，不会删除。`)) return
          const r = await api.projects.remove({ id: p.id })
          if (r && r.ok) {
            _projState.currentId = ''
            if (_projState.pageId === p.id) {
              _projState.pageId = ''
              closeProjectPage({ keepView: true })
            }
            toast(`项目已删除${chatCount ? `，${chatCount} 个对话已移回默认视图` : ''}`)
            await refreshProjectsModal()
            await refreshChats()
            renderThread()
            renderSideProjects()
          } else toast('删除失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        },
      },
    ]
  }

  function renderProjectPage() {
    const page = document.getElementById('project-page')
    if (!page) return
    const pid = _projState.pageId
    if (!pid) return
    const p = (_projState.projects || []).find((x) => x.id === pid)
    if (!p) { closeProjectPage(); return }
    const wasHidden = page.hidden
    _uiMotion.pageToken++
    uiClearMotion(page)
    page.textContent = ''
    initProjectMoreMenuGlobal()
    const head = el('div', 'project-page-head')
    const back = iconBtn('arrow-left', '返回上一级', { id: 'btn-project-page-back', cls: 'icon-btn project-page-back', tip: '返回项目列表', onClick: () => closeProjectPage() })
    head.appendChild(back)
    const titleWrap = el('div', 'project-page-title-wrap')
    titleWrap.appendChild(el('h1', 'project-page-title', p.name || '未命名项目'))
    const typeLabel = { course: '课程', book: '书籍', topic: '课题' }[p.type] || p.type || ''
    titleWrap.appendChild(el('span', 'proj-badge', typeLabel))
    if (p.archived) titleWrap.appendChild(el('span', 'proj-badge archived', '已归档'))
    else titleWrap.appendChild(el('span', 'proj-badge active-badge', '活动中'))
    head.appendChild(titleWrap)
    const acts = el('div', 'project-page-actions')
    const newChatBtn = iconBtn('message-square-plus', '新建对话', {
      id: 'btn-project-page-new-chat',
      cls: 'btn',
      text: '新建对话',
      disabled: Boolean(p.archived),
      tip: p.archived ? '取消归档后可新建或移入对话' : '新建项目对话',
      onClick: () => {
        if (p.archived) { toast('项目已归档，不能新建对话', { kind: 'warn' }); return }
        void newProjectChat(p.id)
      },
    })
    const moreWrap = el('div', 'project-page-more-wrap')
    const moreBtn = iconBtn('more-horizontal', '更多', {
      id: 'btn-project-more',
      cls: 'btn project-more-btn',
      text: '更多',
      tip: '项目操作：模板中心、学习情况、归档、复制、导出与删除',
      attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'project-more-menu' },
    })
    const moreMenu = el('div', 'project-page-more-menu')
    moreMenu.id = 'project-more-menu'
    moreMenu.setAttribute('role', 'menu')
    moreMenu.setAttribute('aria-label', '项目操作')
    moreMenu.hidden = true
    for (const item of projectActionItems(p)) {
      if (item.sep) { moreMenu.appendChild(el('div', 'pm-sep')); continue }
      const b = el('button', 'pm-item' + (item.danger ? ' danger' : ''))
      b.type = 'button'
      b.id = item.id
      b.setAttribute('role', 'menuitem')
      b.appendChild(iconSpan(item.icon, 16))
      b.appendChild(el('span', 'pm-label', item.label))
      b.addEventListener('click', async () => {
        moreMenu.hidden = true
        moreBtn.setAttribute('aria-expanded', 'false')
        try { await item.run() } catch (err) { logErr('project action', err) }
      })
      moreMenu.appendChild(b)
    }
    moreBtn.addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation()
      const open = moreMenu.hidden
      moreMenu.hidden = !open
      moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
      if (open) { const first = moreMenu.querySelector('.pm-item'); if (first) { try { first.focus() } catch {} } }
      else { try { moreBtn.focus() } catch {} }
    })
    moreWrap.append(moreBtn, moreMenu)
    acts.append(newChatBtn, moreWrap)
    head.appendChild(acts)
    page.appendChild(head)
    // 项目对话列表
    const chats = (Array.isArray(state.chats) ? state.chats : []).filter((c) => (c.projectId || null) === p.id).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const projLegacy = p.artifacts.filter((a) => a.legacyPath)
    const isEmptyProject = !p.sources.length && !p.artifacts.length && !p.notes.length && !chats.length && !projLegacy.length
    if (isEmptyProject) page.appendChild(el('div', 'project-page-flow-hint', '还没有资料'))
    page.appendChild(renderProjectDetail(p, { inPage: true }))
    const sec = el('div', 'project-page-chats proj-section')
    sec.id = 'project-page-chats'
    sec.appendChild(el('h2', 'ui-section-title', `项目对话（${chats.length}）`))

    if (p.archived) sec.appendChild(el('div', 'field-tip', '项目已归档：不能新建或移入对话，已有对话仍可打开查看。'))
    const list = el('div', 'project-chat-list')
    if (!chats.length) list.appendChild(el('div', 'proj-empty-sm', '还没有对话'))
    for (const chat of chats) {
      const row = el('div', 'project-chat-row')
      row.dataset.chatId = chat.id
      const info = el('div', 'project-chat-info')
      info.appendChild(el('span', 'project-chat-title', chat.title || '新对话'))
      info.appendChild(el('span', 'project-chat-meta', `${Number(chat.messageCount) || 0} 条消息 · ${chat.updatedAt ? new Date(chat.updatedAt).toLocaleString('zh-CN') : ''}`))
      row.appendChild(info)
      const rowActs = el('div', 'project-chat-actions')
      rowActs.appendChild(iconBtn('message-square', '打开这条对话', { cls: 'icon-btn sm', tip: '在对话页继续这条项目对话。', onClick: () => { void openChat(chat.id) } }))
      rowActs.appendChild(iconBtn('folder-minus', '把对话移出项目', { cls: 'icon-btn sm', tip: '把这条对话移回默认视图，不删除对话内容。', onClick: () => { void moveChatToProject(chat, null) } }))
      rowActs.appendChild(iconBtn('trash', '删除这条对话', {
        cls: 'icon-btn sm', tone: 'danger', tip: '永久删除这条对话与消息记录，不可恢复。',
        onClick: () => {
          if (_streamLock && _streamLock.ownerId === chat.id) { toast('该对话正在生成回答，请先停止或等待完成', { kind: 'warn' }); return }
          openDeleteChatModal(chat)
        },
      }))
      row.appendChild(rowActs)
      list.appendChild(row)
    }
    sec.appendChild(list)
    page.appendChild(sec)
    page.hidden = false
    const scroll = document.getElementById('scroll')
    const cw = document.querySelector('.composer-wrap')
    const jl = document.getElementById('jump-latest')
    if (scroll) scroll.hidden = true
    if (cw) cw.hidden = true
    if (jl) jl.hidden = true
    document.body.classList.add('project-page-open')
    if (wasHidden) {
      if (!uiReduceMotion()) uiRunAnim(page, [{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' })
      uiStaggerIn(page)
    }
  }

  function closeProjectPage(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const page = document.getElementById('project-page')
    const wasOpen = _projState.pageId
    _projState.pageId = ''
    const token = ++_uiMotion.pageToken
    const scroll = document.getElementById('scroll')
    const cw = document.querySelector('.composer-wrap')
    const finish = () => {
      if (token !== _uiMotion.pageToken) return
      if (page) { uiClearMotion(page); page.hidden = true; page.textContent = '' }
      if (scroll) scroll.hidden = false
      if (cw) cw.hidden = false
      document.body.classList.remove('project-page-open')
    }
    if (wasOpen && !o.keepView) {
      setSidebarView(_projState.pageFromView || 'projects')
      renderThread()
      updateTopTitle()
    }
    if (page && !page.hidden && !uiReduceMotion()) {
      void uiStaggerOut(page, { duration: 110, maxDelay: 50 }).then(finish)
    } else {
      finish()
    }
  }

  async function refreshProjectsModal() {
    if (!api || !api.projects) return
    try {
      const [pl, sl, lg, tl, cl] = await Promise.all([
        api.projects.list({ includeArchived: true }),
        api.sources && typeof api.sources.list === 'function' ? api.sources.list({}) : Promise.resolve({ ok: true, sources: [] }),
        typeof api.projects.legacy === 'function' ? api.projects.legacy({}) : Promise.resolve({ ok: true, items: [] }),
        api.templates && typeof api.templates.list === 'function' ? api.templates.list({}) : Promise.resolve({ ok: true, templates: [] }),
        api.chats && typeof api.chats.list === 'function' ? api.chats.list().catch(() => null) : Promise.resolve(null),
      ])
      _projState.projects = pl && pl.ok && Array.isArray(pl.projects) ? pl.projects : []
      _projState.sources = sl && sl.ok && Array.isArray(sl.sources) ? sl.sources : []
      _projState.legacy = lg && lg.ok && Array.isArray(lg.items) ? lg.items : []
      _projState.templates = tl && tl.ok && Array.isArray(tl.templates) ? tl.templates : []
      if (Array.isArray(cl)) state.chats = cl
      if (_projState.currentId && !_projState.projects.some((p) => p.id === _projState.currentId)) _projState.currentId = ''
      if (_projState.pageId && !_projState.projects.some((p) => p.id === _projState.pageId)) {
        closeProjectPage({ keepView: true })
        renderSideProjects()
        updateTopTitle()
        return
      }
      renderSideProjects()
      if (_projState.pageId) {
        renderProjectPage()
      } else {
        renderProjectsModal()
      }
      updateTopTitle()
    } catch (e) {
      toast('读取项目失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
    }
  }

  function renderProjectsModal() {
    const root = document.getElementById('proj-root')
    if (!root) return
    root.innerHTML = ''

    const bar = el('div', 'proj-toolbar')
    const nameIn = el('input', 'proj-input')
    nameIn.id = 'proj-new-name'
    nameIn.placeholder = '新项目名称（如：机器学习入门）'
    nameIn.maxLength = 120
    const typeSel = el('select', 'sel')
    typeSel.id = 'proj-new-type'
    for (const [v, t] of [['course', '课程'], ['book', '书籍'], ['topic', '课题']]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      typeSel.appendChild(o)
    }
    const createBtn = iconBtn('plus', '新建项目', {
      id: 'btn-proj-create', cls: 'icon-btn primary', tone: 'primary',
      tip: '用左侧名称与类型新建一个学习项目。',
      onClick: async () => {
        const name = nameIn.value.trim()
        if (!name) { toast('请填写项目名称', { kind: 'warn' }); nameIn.focus(); return }
        const r = await api.projects.create({ name, type: typeSel.value })
        if (r && r.ok) {
          _projState.currentId = r.project.id
          nameIn.value = ''
          toast('项目已创建')
          await refreshProjectsModal()
        } else {
          toast('创建失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        }
      },
    })
    bar.append(nameIn, typeSel, createBtn,
      iconBtn('refresh', '刷新项目列表', { cls: 'icon-btn', tip: '刷新项目列表。', onClick: () => refreshProjectsModal() }),
      iconBtn('layout-template', '模板中心', { cls: 'icon-btn', tip: '打开模板中心。', onClick: () => { void openTemplatesModal() } }),
      iconBtn('circle-user', '我的学习情况', { cls: 'icon-btn', tip: '打开我的学习情况。', onClick: () => { void openProfileModal() } }))
    root.appendChild(bar)

    const listWrap = el('div', 'proj-list')
    if (!_projState.projects.length) {
      listWrap.appendChild(el('div', 'proj-empty', '还没有项目'))
    }
    for (const p of _projState.projects) {
      const row = el('button', 'proj-item' + (p.id === _projState.currentId ? ' active' : ''))
      row.type = 'button'
      const top = el('div', 'proj-item-top')
      top.appendChild(el('span', 'proj-item-name', p.name))
      top.appendChild(el('span', 'proj-badge', p.archived ? '已归档' : ({ course: '课程', book: '书籍', topic: '课题' }[p.type] || p.type)))
      row.appendChild(top)
      row.appendChild(el('div', 'proj-item-sub', `${p.sources.length} 个素材 · ${p.artifacts.length} 个产物 · 更新于 ${new Date(p.updatedAt).toLocaleString('zh-CN')}`))
      row.addEventListener('click', () => { _projState.currentId = p.id; renderProjectsModal() })
      listWrap.appendChild(row)
    }
    root.appendChild(listWrap)

    const cur = _projState.projects.find((p) => p.id === _projState.currentId)
    if (!cur) return
    root.appendChild(renderProjectDetail(cur))
  }

  function renderProjectDetail(p, opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const inPage = Boolean(o.inPage)
    const det = el('div', 'proj-detail')
    const infoBlock = el('div', 'proj-info-block')
    const head = el('div', 'proj-detail-head')
    const nameIn = el('input', 'proj-input proj-name-edit')
    nameIn.value = p.name
    nameIn.maxLength = 120
    nameIn.setAttribute('aria-label', '项目名称')
    attachTip(nameIn, '修改后请保存')
    head.appendChild(nameIn)

    const desc = el('textarea', 'proj-desc')
    desc.rows = 2
    desc.placeholder = '项目说明（可选）'
    desc.value = p.description || ''
    attachTip(desc, '修改后请保存')
    const descRow = el('div', 'proj-desc-row')
    descRow.appendChild(desc)
    infoBlock.appendChild(descRow)

    const saveAll = async () => {
      const name = nameIn.value.trim()
      if (!name) { toast('请填写项目名称', { kind: 'warn' }); nameIn.focus(); return }
      const r = await api.projects.update({ id: p.id, patch: { name, description: desc.value } })
      if (r && r.ok) { toast('已保存'); await refreshProjectsModal() } else toast('保存失败', { kind: 'warn' })
    }
    const saveNameOnly = async () => {
      const name = nameIn.value.trim()
      if (!name) { toast('请填写项目名称', { kind: 'warn' }); nameIn.focus(); return }
      const r = await api.projects.update({ id: p.id, patch: { name } })
      if (r && r.ok) { toast('已保存'); await refreshProjectsModal() } else toast('保存失败', { kind: 'warn' })
    }
    const saveDescOnly = async () => {
      const r = await api.projects.update({ id: p.id, patch: { description: desc.value } })
      if (r && r.ok) { toast('已保存'); await refreshProjectsModal() } else toast('保存失败', { kind: 'warn' })
    }
    head.appendChild(iconBtn('save', '保存修改', {
      id: 'btn-proj-save', cls: 'btn proj-info-save', text: '保存修改', tip: '保存项目名称与说明',
      onClick: saveAll,
    }))
    infoBlock.appendChild(head)
    // 旧 id 保留为隐藏测试钩子，不产生多余可见按钮
    const legacyNameBtn = iconBtn('save', '保存名称', { id: 'btn-proj-save-name', cls: 'icon-btn', tip: '保存项目名称', onClick: saveNameOnly })
    legacyNameBtn.hidden = true
    const legacyDescBtn = iconBtn('save', '保存项目说明', { id: 'btn-proj-save-desc', cls: 'icon-btn', tip: '保存项目说明', onClick: saveDescOnly })
    legacyDescBtn.hidden = true
    infoBlock.append(legacyNameBtn, legacyDescBtn)
    det.appendChild(infoBlock)

    if (!inPage) {
      const row0 = el('div', 'proj-actions')
      row0.setAttribute('role', 'group')
      row0.setAttribute('aria-label', '项目操作')
      for (const item of projectActionItems(p)) {
        if (item.sep) continue
        row0.appendChild(iconBtn(item.icon, item.label, {
          cls: 'icon-btn' + (item.danger ? ' danger' : ''),
          tip: item.label,
          onClick: () => { void item.run() },
        }))
      }
      det.appendChild(row0)
    }
    const expOut = el('div', 'field-tip', '')
    expOut.id = 'proj-export-out'
    if (_projState.lastExport) { expOut.hidden = false; expOut.textContent = '项目包已导出：' + _projState.lastExport }
    else expOut.hidden = true
    det.appendChild(expOut)

    // 资料区
    const srcSec = el('section', 'proj-section')
    srcSec.appendChild(el('h2', 'ui-section-title', '项目资料'))

    det.appendChild(srcSec)
    const srcList = el('div', 'proj-src-list')
    const attached = p.sources.map((sid) => _projState.sources.find((s) => s.id === sid) || { id: sid, kind: sid.split(':')[0], title: sid, chars: 0 })
    if (!attached.length) srcList.appendChild(el('div', 'proj-empty-sm', '还没有关联素材'))
    for (const s of attached) {
      const row = el('div', 'proj-src-row')
      row.appendChild(el('span', 'proj-kind-tag', SRC_KIND_LABEL[s.kind] || s.kind))
      row.appendChild(el('span', 'proj-src-title', s.title || s.id))
      row.appendChild(el('span', 'proj-src-meta', s.chars ? `${s.chars} 字` : ''))
      row.appendChild(iconBtn('folder-minus', `移出素材 ${s.title || s.id}`, {
        cls: 'icon-btn sm', tip: '把这份素材从本项目移除关联；素材本身仍保留在统一素材库，不会被删除。',
        onClick: async () => {
          const r = await api.projects.detachSource({ id: p.id, sourceId: s.id })
          if (r && r.ok) await refreshProjectsModal()
        },
      }))
      srcList.appendChild(row)
    }
    srcSec.appendChild(srcList)

    const addRow = el('div', 'proj-toolbar')
    const pick = el('select', 'sel proj-src-pick')
    pick.id = 'proj-src-pick'
    attachTip(pick, '选择已有素材')
    const attachedSet = new Set(p.sources)
    const byKind = new Map()
    for (const s of _projState.sources) {
      if (attachedSet.has(s.id)) continue
      if (!byKind.has(s.kind)) byKind.set(s.kind, [])
      byKind.get(s.kind).push(s)
    }
    if (!byKind.size) {
      const o = document.createElement('option')
      o.value = ''
      o.textContent = '没有可添加的素材'
      pick.appendChild(o)
    }
    for (const [kind, arr] of byKind) {
      const og = document.createElement('optgroup')
      og.label = SRC_KIND_LABEL[kind] || kind
      for (const s of arr) {
        const o = document.createElement('option')
        o.value = s.id
        o.textContent = s.title || s.id
        og.appendChild(o)
      }
      pick.appendChild(og)
    }
    addRow.appendChild(pick)
    addRow.appendChild(iconBtn('plus', '添加素材', {
      id: 'btn-proj-add-source', cls: 'btn', text: '添加素材',
      tip: '添加所选已有素材到项目',
      onClick: async () => {
        const sid = pick.value
        if (!sid) return
        const r = await api.projects.attachSource({ id: p.id, sourceId: sid })
        if (r && r.ok) { toast('已添加素材'); await refreshProjectsModal() } else toast('添加失败', { kind: 'warn' })
      },
    }))
    const fileIn = document.createElement('input')
    fileIn.type = 'file'
    fileIn.multiple = true
    fileIn.id = 'proj-import-files'
    fileIn.hidden = true
    fileIn.addEventListener('change', async () => {
      const files = Array.from(fileIn.files || [])
      const paths = files.map((f) => { try { return window.electronPath ? window.electronPath(f) : '' } catch { return '' } }).filter(Boolean)
      if (!paths.length) { toast('没有读到文件路径', { kind: 'warn' }); return }
      toast('正在导入素材…')
      const r = await api.sources.importFiles({ paths })
      const okN = r && Array.isArray(r.items) ? r.items.filter((x) => !x.duplicate).length : 0
      const dupN = r && Array.isArray(r.items) ? r.items.filter((x) => x.duplicate).length : 0
      const errN = r && Array.isArray(r.errors) ? r.errors.length : 0
      toast(`素材导入完成：新增 ${okN}，已存在 ${dupN}，失败 ${errN}`, errN ? { kind: 'warn' } : undefined)
      fileIn.value = ''
      await refreshProjectsModal()
    })
    addRow.appendChild(fileIn)
    addRow.appendChild(iconBtn('upload', '导入文件', {
      id: 'btn-proj-import-files', cls: 'btn', text: '导入文件',
      tip: '导入本地素材',
      onClick: () => fileIn.click(),
    }))
    srcSec.appendChild(addRow)

    // 学习成果区
    const artSec = el('section', 'proj-section')
    artSec.appendChild(el('h2', 'ui-section-title', '学习成果'))

    const artToolbar = el('div', 'proj-toolbar proj-art-bar')
    artToolbar.id = 'proj-art-bar'
    const artTitleIn = el('input', 'proj-input')
    artTitleIn.id = 'proj-art-title'
    artTitleIn.placeholder = '新产物标题（如：监督学习总结）'
    artTitleIn.maxLength = 120
    attachTip(artTitleIn, '留空自动命名')
    const artModSel = el('select', 'sel')
    artModSel.id = 'proj-art-module'
    attachTip(artModSel, '选择产物类型')
    for (const [v, t] of [['summary', '课程总结'], ['outline', '知识导图'], ['advice', '学习建议'], ['courseware', '教学课件'], ['slides', '演示文稿'], ['research', '学术研究'], ['paper', '论文写作'], ['booknotes', '读书笔记']]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      artModSel.appendChild(o)
    }
    artToolbar.append(artTitleIn, artModSel)
    const artTplSel = document.createElement('select')
    artTplSel.className = 'sel proj-tpl-pick'
    artTplSel.id = 'proj-art-template'
    artTplSel.setAttribute('aria-label', '生成模板')
    attachTip(artTplSel, '仅影响新建或生成的产物')
    const fillTplOptions = (module) => {
      artTplSel.innerHTML = ''
      const arr = _projState.templates.filter((t) => t.module === module)
      const def = document.createElement('option')
      def.value = ''
      def.textContent = arr.length ? `默认模板（${arr[0].name || arr[0].id}）` : '默认模板'
      artTplSel.appendChild(def)
      for (const t of arr) {
        const o = document.createElement('option')
        o.value = t.id
        o.textContent = `${t.name || t.id}${t.role === 'teacher' ? '（教师）' : (t.role === 'student' ? '（学生）' : '')}`
        artTplSel.appendChild(o)
      }
    }
    fillTplOptions(artModSel.value)
    const paperModeSel = document.createElement('select')
    paperModeSel.className = 'sel proj-paper-mode'
    paperModeSel.id = 'proj-paper-mode'
    paperModeSel.setAttribute('aria-label', '论文写作模式')
    attachTip(paperModeSel, '教练提建议，初稿生成草稿')
    for (const [v, t] of [['coach', '论文：教练/反馈模式'], ['draft', '论文：初稿模式（需确认）']]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      paperModeSel.appendChild(o)
    }
    const syncPaperMode = () => {
      const isPaper = artModSel.value === 'paper'
      paperModeSel.classList.toggle('is-placeholder', !isPaper)
      paperModeSel.setAttribute('aria-hidden', isPaper ? 'false' : 'true')
      if (isPaper) paperModeSel.removeAttribute('tabindex')
      else paperModeSel.setAttribute('tabindex', '-1')
      if (!isPaper) paperModeSel.disabled = true
      else paperModeSel.disabled = false
    }
    syncPaperMode()
    artModSel.addEventListener('change', () => {
      fillTplOptions(artModSel.value)
      syncPaperMode()
    })
    artToolbar.appendChild(artTplSel)
    artToolbar.appendChild(paperModeSel)
    const artActions = el('div', 'proj-art-actions')
    artActions.appendChild(iconBtn('file-plus', '新建空白文档', {
      id: 'btn-proj-art-blank', cls: 'btn', text: '新建空白文档',
      tip: '新建空白文档',
      onClick: async () => {
        const title = artTitleIn.value.trim() || '未命名产物'
        const module = artModSel.value
        // Bug27：空白产物不得把提示语写进真实正文；outline 不预填虚构节点；手动来源写入 meta（非 AI）
        const emptyDoc = module === 'outline'
          ? { nodes: [] }
          : (module === 'courseware' || module === 'slides'
            ? { [module === 'courseware' ? 'pages' : 'slides']: [{ title: '', blocks: [{ type: 'paragraph', text: '', origin: 'source' }] }] }
            : { sections: [{ title: '主要内容', blocks: [{ type: 'paragraph', text: '', origin: 'source' }] }] })
        const r = await api.artifacts.create({ projectId: p.id, module, title, roleView: p.roleView || null, sourceRefs: p.sources.slice(), doc: emptyDoc, meta: { aiGenerated: false, aiLabel: '手动创建' } })
        if (r && r.ok) { toast('已创建产物'); await refreshProjectsModal(); await openArtifactEditor(p.id, r.artifactId, { glowAll: true, glowReason: 'new' }) }
        else toast('创建失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
      },
    }))
    let genBtn = null
    if (api && api.modules && typeof api.modules.generate === 'function') {
      initModulesProgress()
      genBtn = iconBtn('file-text', 'AI 生成学习成果', {
        id: 'btn-proj-generate', cls: 'btn', tone: 'primary', text: 'AI 生成学习成果',
        tip: '用 AI 生成学习成果',
        onClick: async () => {
          const module = artModSel.value
          const title = artTitleIn.value.trim() || `${artModSel.options[artModSel.selectedIndex] ? artModSel.options[artModSel.selectedIndex].textContent : ''}·${p.name}`
          const st = document.getElementById('proj-gen-status')
          if (st) st.textContent = ''
          // v1.17.2（复查高#4）：项目未选择日志素材时不执行生成，报错指向「未选择日志」
          if (!Array.isArray(p.sources) || !p.sources.length) {
            const msgNoSrc = '未选择日志：请先在项目中添加至少一个日志素材后再生成'
            if (st) st.textContent = msgNoSrc
            toast(msgNoSrc, { kind: 'warn' })
            return
          }
          let requestId = projGenStart(p.id, module, title)
          try {
            const basePayload = { projectId: p.id, module, title, templateId: artTplSel.value || '', sourceIds: p.sources.slice(), requestId }
            const mode = module === 'paper' && paperModeSel.value === 'draft' ? 'draft' : 'coach'
            let r = await api.modules.generate({ ...basePayload, mode })
            if (r && !r.ok && r.error === 'draft-confirm-required') {
              projGenFinish(r, { cancelled: true, label: '等待确认论文初稿模式…' })
              const okConfirm = window.confirm(String(r.confirmText || '初稿模式需先确认 AI 使用声明与人工核对要求。继续？'))
              if (!okConfirm) {
                projGenFinish(null, { cancelled: true, label: '已取消初稿模式生成（未确认 AI 使用声明）' })
                if (st) st.textContent = '已取消初稿模式生成（未确认 AI 使用声明）'
                return
              }
              requestId = projGenStart(p.id, module, title)
              r = await api.modules.generate({ ...basePayload, requestId, mode: 'draft', confirmDraft: true, confirmToken: r.requiredToken })
            }
            if (r && r.ok) {
              projGenFinish(r)
              if (st) st.textContent = `已生成：${r.title || title}（模板 ${r.templateName || r.templateId || '默认'}${r.cached ? ' · 命中缓存' : ''}${r.artifact && r.artifact.doc && r.artifact.doc.mode === 'draft' ? ' · AI 生成初稿，需人工核对与修改' : ''}）`
              toast('已生成学习成果')
              _projGenRun = null
              await refreshProjectsModal()
              await openArtifactEditor(p.id, r.artifactId, { glowAll: true, glowReason: 'new' })
            } else {
              projGenFinish(r || { ok: false, message: '生成失败' })
              const msg = (r && (r.message || r.error)) || '生成失败'
              if (st) st.textContent = '生成失败：' + msg
              toast(msg, { kind: 'warn' })
            }
          } catch (e) {
            const msg = String(e && e.message ? e.message : e)
            projGenFinish({ ok: false, message: msg })
            if (st) st.textContent = '生成失败：' + msg
            toast('生成失败：' + msg, { kind: 'warn' })
          }
        },
      })
      artActions.appendChild(genBtn)
    }
    artSec.appendChild(artToolbar)
    artSec.appendChild(artActions)
    const genPanel = el('div', 'proj-gen-panel')
    genPanel.id = 'proj-gen-panel'
    genPanel.hidden = true
    genPanel.setAttribute('role', 'status')
    genPanel.setAttribute('aria-live', 'polite')
    genPanel.innerHTML = '<div class="proj-gen-head"><span id="proj-gen-icon" class="ico"></span><span class="proj-gen-title" id="proj-gen-title">正在生成…</span><span class="proj-gen-step" id="proj-gen-step"></span><span class="proj-gen-percent" id="proj-gen-percent"></span><span class="proj-gen-elapsed" id="proj-gen-elapsed"></span></div><div class="proj-gen-track" id="proj-gen-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="proj-gen-fill" id="proj-gen-fill" style="width:0%"></div><div class="proj-gen-shimmer" id="proj-gen-shimmer" hidden></div></div><div class="proj-gen-label" id="proj-gen-label"></div><div class="proj-gen-hint" id="proj-gen-hint">生成由在线 AI 完成，耗时取决于模型服务商、素材长度与输出长度，请保持页面打开并耐心等待；可继续查看本页其他内容，但不要重复提交。</div><div class="proj-gen-steps" id="proj-gen-steps"></div>'
    artSec.appendChild(genPanel)
    const genStatus = el('div', 'field-tip')
    genStatus.id = 'proj-gen-status'
    artSec.appendChild(genStatus)
    if (_projGenRun && _projGenRun.projectId === p.id) projGenRenderDom()
    const artList = el('div', 'proj-art-list')
    if (!p.artifacts.length) artList.appendChild(el('div', 'proj-empty-sm', '还没有学习成果'))
    for (const a of p.artifacts) {
      const isLegacy = Boolean(a.legacyPath)
      const row = el('div', 'proj-src-row' + (isLegacy ? ' proj-legacy-row' : ''))
      const tag = el('span', 'proj-kind-tag', isLegacy ? '旧产物' : (a.module || '产物'))
      if (isLegacy) {
        const modLabel = ART_MODULE_LABEL[a.module] || a.module || '旧版'
        tag.title = `旧版${modLabel}文件（只读登记）`
      }
      row.appendChild(tag)
      row.appendChild(el('span', 'proj-src-title', a.title || a.artifactId))
      row.appendChild(el('span', 'proj-src-meta', isLegacy ? '只读登记' : `v${a.latestVersion || 0}`))
      if (isLegacy) {
        row.appendChild(iconBtn('folder-open', '在文件夹中显示原文件', {
          cls: 'icon-btn sm', tip: '显示原文件',
          onClick: async () => {
            try {
              const r = await api.projects.revealLegacy({ id: p.id, artifactId: a.artifactId })
              if (!r || !r.ok) toast((r && (r.message || r.error)) || '无法定位旧产物文件', { kind: 'warn' })
            } catch (e) { toast(String((e && e.message) || e), { kind: 'warn' }) }
          },
        }))
        row.appendChild(iconBtn('trash', '从项目移除旧产物登记', {
          cls: 'icon-btn sm', tone: 'danger', tip: '移除登记',
          onClick: async () => {
            const r = await api.projects.removeArtifact({ id: p.id, artifactId: a.artifactId })
            if (r && r.ok) await refreshProjectsModal()
          },
        }))
      } else {
        row.appendChild(iconBtn('square-pen', '打开产物编辑器', {
          cls: 'icon-btn sm', tip: '打开编辑器',
          onClick: () => { void openArtifactEditor(p.id, a.artifactId) },
        }))
        row.appendChild(iconBtn('trash', '从项目移除产物', {
          cls: 'icon-btn sm', tone: 'danger', tip: '从项目移除',
          onClick: async () => {
            const r = await api.projects.removeArtifact({ id: p.id, artifactId: a.artifactId })
            if (r && r.ok) await refreshProjectsModal()
          },
        }))
      }
      artList.appendChild(row)
    }
    artSec.appendChild(artList)
    det.appendChild(artSec)

    // 历史文件（原未归属旧产物；数量为 0 时整节隐藏）
    const legacyItems = _projState.legacy.filter((x) => !p.artifacts.some((a) => a.legacyPath && String(a.legacyPath) === String(x.legacyPath)))
    const legSec = el('section', 'proj-section')
    legSec.id = 'proj-legacy-section'
    if (legacyItems.length) {
      legSec.appendChild(el('h2', 'ui-section-title', `历史文件（${legacyItems.length}）`))

      det.appendChild(legSec)
    }
    const legList = el('div', 'proj-art-list')
    for (const x of legacyItems.slice(0, 30)) {
      const row = el('div', 'proj-src-row')
      row.appendChild(el('span', 'proj-kind-tag', x.module || '旧产物'))
      const pathEl = el('span', 'proj-src-title', x.legacyPath)
      pathEl.title = x.legacyPath
      row.appendChild(pathEl)
      row.appendChild(iconBtn('folder-plus', '归入本项目', {
        cls: 'icon-btn sm', tip: '把这条旧产物登记为本项目的历史产物（只读记录）；不会移动或修改原文件，也不会写入学习笔记。',
        onClick: async () => {
          const artId = 'art_legacy' + String(x.legacyPath).replace(/[^A-Za-z0-9]/g, '').slice(-20).padStart(4, '0')
          const r = await api.projects.addArtifact({ id: p.id, artifact: { artifactId: artId, module: x.module || 'unknown', title: x.title || x.legacyPath, latestVersion: 0, updatedAt: x.mtimeMs || Date.now(), legacyPath: x.legacyPath } })
          if (r && r.ok) { toast('已归入项目'); await refreshProjectsModal() } else toast('归入失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        },
      }))
      legList.appendChild(row)
    }
    if (legacyItems.length) legSec.appendChild(legList)

    // 笔记（仅真正的项目随手备忘）
    const noteSec = el('section', 'proj-section')
    noteSec.appendChild(el('h2', 'ui-section-title', '学习笔记'))
    noteSec.appendChild(el('div', 'proj-section-hint', '仅保存在本机，不会发送给 AI。'))
    const noteList = el('div', 'proj-note-list')
    if (!p.notes.length) noteList.appendChild(el('div', 'proj-empty-sm', '还没有笔记'))
    for (const n of p.notes.slice().reverse()) {
      const row = el('div', 'proj-note-row')
      if (_projNoteEditId === n.id) {
        const editArea = document.createElement('textarea')
        editArea.className = 'proj-desc proj-note-edit'
        editArea.value = n.text
        editArea.rows = 3
        editArea.maxLength = 20000
        const saveEdit = async () => {
          const text = editArea.value.trim()
          if (!text) { toast('笔记内容不能为空', { kind: 'warn' }); editArea.focus(); return }
          const r = await api.projects.updateNote({ id: p.id, noteId: n.id, text })
          if (r && r.ok) { _projNoteEditId = ''; toast('笔记已更新'); await refreshProjectsModal() } else toast('保存失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        }
        const cancelEdit = () => { _projNoteEditId = ''; void refreshProjectsModal() }
        editArea.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void saveEdit() }
          else if (e.key === 'Escape') { e.preventDefault(); cancelEdit() }
        })
        row.appendChild(editArea)
        row.appendChild(iconBtn('check', '保存笔记修改', { cls: 'icon-btn sm', tip: '保存这条笔记的修改（Ctrl+Enter）。', onClick: saveEdit }))
        row.appendChild(iconBtn('close', '取消编辑笔记', { cls: 'icon-btn sm', tip: '取消编辑，保留原文。', onClick: cancelEdit }))
        noteList.appendChild(row)
        setTimeout(() => { try { editArea.focus(); editArea.setSelectionRange(editArea.value.length, editArea.value.length) } catch {} }, 30)
        continue
      }
      row.appendChild(el('span', 'proj-note-text', n.text))
      row.appendChild(iconBtn('pencil', '编辑笔记', {
        cls: 'icon-btn sm', tip: '编辑这条笔记（保存后立即更新）。',
        onClick: () => { _projNoteEditId = n.id; void refreshProjectsModal() },
      }))
      row.appendChild(iconBtn('trash', '删除这条笔记', {
        cls: 'icon-btn sm', tone: 'danger', tip: '删除这一条学习笔记，不可恢复（仅影响该条笔记，不影响产物与素材）。',
        onClick: async () => {
          if (!window.confirm('删除这条笔记？此操作不可恢复。')) return
          const r = await api.projects.removeNote({ id: p.id, noteId: n.id })
          if (r && r.ok) await refreshProjectsModal()
        },
      }))
      noteList.appendChild(row)
    }
    noteSec.appendChild(noteList)
    const noteIn = document.createElement('textarea')
    noteIn.className = 'proj-desc'
    noteIn.rows = 2
    noteIn.maxLength = 20000
    noteIn.placeholder = '写一条学习笔记…'
    noteIn.id = 'proj-note-input'
    noteSec.appendChild(noteIn)
    noteSec.appendChild(iconBtn('plus', '添加笔记', {
      id: 'btn-proj-add-note', cls: 'btn', text: '添加笔记',
      tip: '添加笔记',
      onClick: async () => {
        const text = noteIn.value.trim()
        if (!text) { toast('先写点内容再添加', { kind: 'warn' }); noteIn.focus(); return }
        const r = await api.projects.addNote({ id: p.id, text })
        if (r && r.ok) { noteIn.value = ''; await refreshProjectsModal() } else toast('添加失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
      },
    }))
    det.appendChild(noteSec)
    return det
  }

  // 溯源浮层（M1 统一组件；M2/M3 产物渲染时调用 window.__sbShowProvenance(anchors)）
  function ensureProvenancePopover() {
    let pop = document.getElementById('sb-prov-pop')
    if (pop) return pop
    pop = el('div', 'prov-pop')
    pop.id = 'sb-prov-pop'
    pop.hidden = true
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', '来源与依据')
    document.body.appendChild(pop)
    document.addEventListener('mousedown', (ev) => {
      if (pop.hidden) return
      if (pop.contains(ev.target)) return
      pop.hidden = true
    }, true)
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !pop.hidden) { pop.hidden = true }
    })
    return pop
  }

  window.__sbShowProvenance = function (anchors, opts) {
    const list = Array.isArray(anchors) ? anchors : (anchors ? [anchors] : [])
    const o = opts && typeof opts === 'object' ? opts : {}
    const pop = ensureProvenancePopover()
    pop.innerHTML = ''
    const head = el('div', 'prov-head')
    head.appendChild(el('span', 'prov-title', '来源与依据'))
    const close = iconBtn('close', '关闭来源浮层', { cls: 'prov-close icon-btn sm', onClick: () => { pop.hidden = true } })
    head.appendChild(close)
    pop.appendChild(head)
    const body = el('div', 'prov-body')
    if (!list.length) {
      body.appendChild(el('div', 'prov-empty', '该内容未标注来源（属于推断或资料未提及），请结合原文核对。'))
    }
    for (const a of list) {
      const x = a && typeof a === 'object' ? a : {}
      const card = el('div', 'prov-card')
      const top = el('div', 'prov-card-top')
      if (x.originLabel) top.appendChild(el('span', 'prov-origin', String(x.originLabel)))
      const loc = typeof x.locatorLabel === 'string' ? x.locatorLabel : ''
      if (loc) top.appendChild(el('span', 'prov-loc', loc))
      const vd = el('span', 'prov-verified ' + (x.verified ? 'ok' : 'bad'), x.verified ? '已在原文核对' : '未在原文找到（需核对）')
      top.appendChild(vd)
      card.appendChild(top)
      card.appendChild(el('div', 'prov-quote', x.quote ? '“' + String(x.quote) + '”' : '（无引文片段）'))
      if (x.sourceId) card.appendChild(el('div', 'prov-src', '来源：' + String(x.sourceId)))
      if (x.jumpHint) card.appendChild(el('div', 'prov-jump', String(x.jumpHint)))
      body.appendChild(card)
    }
    pop.appendChild(body)
    pop.hidden = false
    const w = pop.offsetWidth || 380
    const h = pop.offsetHeight || 200
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = Number(o.x)
    let top = Number(o.y)
    if (!Number.isFinite(left)) left = Math.max(12, Math.round((vw - w) / 2))
    if (!Number.isFinite(top)) top = Math.max(12, Math.round((vh - h) / 3))
    left = Math.max(12, Math.min(vw - w - 12, left))
    top = Math.max(12, Math.min(vh - h - 12, top))
    pop.style.left = left + 'px'
    pop.style.top = top + 'px'
    return pop
  }

  function initProjectsUi() {
    initSidebarViewUi()
    initProjectFormUi()
    const badge = document.getElementById('top-project-badge')
    if (badge) badge.addEventListener('click', () => { const pid = badge.dataset.projectId; if (pid) void openProjectPage(pid) })
    const onProjectsChanged = () => {
      if (_sidebarView === 'projects' || _projState.pageId) void refreshSidebarProjects()
      if (_projState.open && !document.getElementById('modal-projects').hidden) refreshProjectsModal()
    }
    try {
      if (api && api.projects && typeof api.projects.onEvent === 'function') api.projects.onEvent(onProjectsChanged)
      if (api && api.sources && typeof api.sources.onEvent === 'function') api.sources.onEvent(onProjectsChanged)
    } catch {}
  }

  /* ---------- M2a：学习成果编辑器（块编辑 / 锁定 / 局部重写 / 评论 / 版本 / diff / 回滚 / 导出） ---------- */

  const ART_MODULE_LABEL = { outline: '知识导图', summary: '课程总结', advice: '学习建议', courseware: '教学课件', slides: '演示文稿', research: '学术研究', paper: '论文写作', booknotes: '读书笔记', flashcards: '记忆卡', studyplan: '学习计划' }
  const ART_ORIGIN_LABEL = { source: '原文', inference: '推断', external: '外部知识', unstated: '资料未提及' }
  const ART_REASON_LABEL = { generate: '生成', edit: '编辑', rewrite: '局部改写', repair: 'AI 修正', rollback: '回滚', import: '导入/另存', template: '模板', 'ai-revise': 'AI 修改' }

  let _artState = { projectId: '', artifactId: '', version: 0, artifact: null, versions: [], diff: null, pending: new Map(), saveTimer: 0, busy: false, preview: false, analysis: null, quizResult: null, quizAnswers: {}, citationResult: null, aiStatement: null, storage: null, lastExport: null, glow: new Map(), renderedSigs: null, removedCount: 0, pendingGlowAll: '', aiReviseInput: '', aiReviseStatus: '', aiReviseResult: null, aiReviseFailed: null, aiReviseBusy: false, aiReviseUndoBusy: false, advancedOpen: false }
  let _artGlowObserver = null
  let _artRendering = false
  let _artGlowApplying = false

  function artBlockSig(block) {
    try { return JSON.stringify(block || {}) } catch { return String(block && block.id || '') }
  }

  function artGlowBadgeLabel(kind) {
    return { new: '新生成', updated: '已更新', linked: '已联动', version: '新版本', export: '已导出' }[kind] || '已更新'
  }

  function artGlowWantLabel(g) {
    return (g && g.label) || artGlowBadgeLabel(g && g.kind)
  }

  function artApplyGlow(node, key) {
    if (!node) return
    const g = _artState.glow.get(key)
    const oldBadge = node.querySelector ? node.querySelector(':scope > .art-glow-badge') : null
    if (!g) {
      const hasClass = Boolean(node.classList && node.classList.contains('is-glow'))
      const hasTarget = Boolean(node.dataset && (node.dataset.glowTarget !== undefined || node.dataset.glowKind !== undefined))
      if (!hasClass && !hasTarget && !oldBadge) return
      _artGlowApplying = true
      try {
        if (hasClass) node.classList.remove('is-glow')
        if (node.dataset) { delete node.dataset.glowTarget; delete node.dataset.glowKind }
        if (oldBadge) oldBadge.remove()
      } finally { _artGlowApplying = false }
      return
    }
    const wantLabel = artGlowWantLabel(g)
    const wantKind = g.kind || 'updated'
    const hasClass = Boolean(node.classList && node.classList.contains('is-glow'))
    const sameTarget = Boolean(node.dataset && node.dataset.glowTarget === key)
    const sameKind = Boolean(node.dataset && node.dataset.glowKind === wantKind)
    const sameBadgeText = Boolean(oldBadge && oldBadge.textContent === wantLabel)
    if (hasClass && sameTarget && sameKind && oldBadge && sameBadgeText) return
    _artGlowApplying = true
    try {
      if (!hasClass) node.classList.add('is-glow')
      if (node.dataset) {
        if (!sameTarget) node.dataset.glowTarget = key
        if (!sameKind) node.dataset.glowKind = wantKind
      }
      let badge = oldBadge
      if (!badge && node.appendChild) {
        badge = el('span', 'art-glow-badge', wantLabel)
        if (node.classList.contains('art-block')) {
          const head = node.querySelector('.art-block-head')
          if (head) head.appendChild(badge)
          else node.insertBefore(badge, node.firstChild)
        } else {
          node.insertBefore(badge, node.firstChild)
        }
      } else if (badge && badge.textContent !== wantLabel) {
        badge.textContent = wantLabel
      }
    } finally { _artGlowApplying = false }
  }

  function artMarkGlow(key, kind, label) {
    if (!key) return
    const k = String(key)
    const nextKind = kind || 'linked'
    const nextLabel = label || artGlowBadgeLabel(nextKind)
    const prev = _artState.glow.get(k)
    const id = k.startsWith('panel:') ? k.slice(6) : ''
    const target = id ? document.getElementById(id) : null
    if (prev && prev.kind === nextKind && prev.label === nextLabel && target) {
      const badge = target.querySelector ? target.querySelector(':scope > .art-glow-badge') : null
      if (target.classList && target.classList.contains('is-glow') && target.dataset && target.dataset.glowTarget === k && badge && badge.textContent === nextLabel) return
    }
    _artState.glow.set(k, { kind: nextKind, label: nextLabel, at: Date.now() })
    if (target) artApplyGlow(target, k)
  }

  function artClearGlow(key) {
    _artState.glow.delete(String(key))
  }

  function artClearStaleDiff() {
    if (_artState.diff && (Number(_artState.diff.fromVersion) === Number(_artState.diff.toVersion) || Number(_artState.diff.toVersion) !== Number(_artState.version))) _artState.diff = null
  }

  function artCopyText(text, okMsg) {
    const s = String(text || '')
    if (!s) return
    const done = () => toast(okMsg || '已复制')
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(s).then(done).catch(() => {
          try { const ta = document.createElement('textarea'); ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); done() } catch { toast('复制失败', { kind: 'warn' }) }
        })
        return
      }
    } catch {}
    try { const ta = document.createElement('textarea'); ta.value = s; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); done() } catch { toast('复制失败', { kind: 'warn' }) }
  }

  function initArtGlowObserver() {
    if (_artGlowObserver) return
    const root = document.getElementById('art-root')
    if (!root) return
    _artGlowObserver = new MutationObserver((muts) => {
      if (_artRendering || _artGlowApplying) return
      for (const m of muts) {
        const t = m.target
        if (t && t.nodeType === 1 && t.closest && t.closest('.art-glow-badge')) continue
        if (t && t.parentElement && t.parentElement.closest && t.parentElement.closest('.art-glow-badge')) continue
        let badgeMutation = false
        if (m.addedNodes) {
          for (const n of m.addedNodes) {
            if (n && n.nodeType === 1 && n.classList && (n.classList.contains('art-glow-badge') || (n.closest && n.closest('.art-glow-badge')))) { badgeMutation = true; break }
          }
        }
        if (!badgeMutation && m.removedNodes) {
          for (const n of m.removedNodes) {
            if (n && n.nodeType === 1 && n.classList && (n.classList.contains('art-glow-badge') || (n.closest && n.closest('.art-glow-badge')))) { badgeMutation = true; break }
          }
        }
        if (badgeMutation) continue
        const node = t && t.nodeType === 1 ? t : (t && t.parentElement)
        if (!node) continue
        const container = node.closest ? node.closest('[id]') : null
        if (!container || !root.contains(container)) continue
        if (container.closest('.art-block')) continue
        const id = container.id || ''
        if (!id || id === 'art-root' || id === 'art-status' || id === 'art-versions' || id === 'art-export-result') continue
        if (!/(result|panel|box|analysis|diff|report|weakness|resources|exam|heat|links|gaps|plan)/i.test(id)) continue
        artMarkGlow('panel:' + id, 'linked')
      }
    })
    _artGlowObserver.observe(root, { childList: true, subtree: true, characterData: true })
    const clearGlowAt = (ev) => {
      const t = ev.target && ev.target.closest ? ev.target.closest('[data-glow-target]') : null
      if (!t) return
      const key = t.dataset.glowTarget
      if (!key) return
      if (key === 'notice:removed') {
        _artState.removedCount = 0
        _artState.glow.delete(key)
        try { t.remove() } catch {}
        return
      }
      _artState.glow.delete(key)
      artApplyGlow(t, key)
    }
    root.addEventListener('pointerdown', clearGlowAt, true)
    root.addEventListener('focusin', clearGlowAt, true)
  }
  let _m4State = { heat: null, filter: null, gaps: null, outlineDiff: null, sumQuality: null, sumAsk: null, sumTts: null, sumInc: null, weakness: null, resources: null, report: null, exam: null, examResult: null, cwDesign: null, cwA11y: null, cwVariant: null, slRehearsal: null, slQa: null, slCheck: null, rDesign: null, rLit: null, rPrisma: null, rMatrix: null, rThemes: null, rGaps: null, rNetwork: null, rRetract: null, rCite: null, pArg: null, pFall: null, pOutline: null, pWriting: null, p评分表: null, pAnnot: null, pSim: null, pAiStyle: null, pLink: null, pCiteCheck: null }

  function artCollectBlocks(doc) {
    const out = []
    const addArr = (arr, prefix) => {
      if (!Array.isArray(arr)) return
      arr.forEach((b, i) => { if (b && typeof b === 'object') out.push({ block: b, label: prefix ? `${prefix} · #${i + 1}` : `#${i + 1}` }) })
    }
    addArr(doc.blocks, '')
    for (const key of ['sections', 'pages', 'slides']) {
      if (!Array.isArray(doc[key])) continue
      doc[key].forEach((sec, si) => {
        if (sec && Array.isArray(sec.blocks)) sec.blocks.forEach((b, bi) => {
          if (b && typeof b === 'object') out.push({ block: b, label: `${(sec.title || (key + ' ' + (si + 1)))} · #${bi + 1}` })
        })
      })
    }
    const walk = (nodes, prefix) => {
      if (!Array.isArray(nodes)) return
      nodes.forEach((n, i) => {
        if (!n || typeof n !== 'object') return
        out.push({ block: n, label: `${prefix}${i + 1}`, isNode: true })
        if (Array.isArray(n.children)) walk(n.children, `${prefix}${i + 1}.`)
      })
    }
    walk(doc.nodes, '节点 ')
    return out
  }

  function artSetStatus(text) {
    _artState.lastStatus = String(text || '')
    const s = document.getElementById('art-status')
    if (s) s.textContent = _artState.lastStatus
  }

  function artStorageMatches(version, st) {
    if (!st || !st.versionFile) return false
    const v = Number(version) || 0
    if (!v) return false
    if (Number(st.version) && Number(st.version) !== v) return false
    const expected = `v${String(v).padStart(4, '0')}.json`
    return String(st.versionFile).replace(/\\/g, '/').endsWith('/' + expected) || String(st.versionFile).replace(/\\/g, '/').endsWith(expected)
  }

  function artApplyResponse(r) {
    if (!r || !r.ok) return false
    const prevVersion = _artState.version
    if (r.artifact) _artState.artifact = r.artifact
    if (r.version) _artState.version = r.version
    if (Array.isArray(r.versions)) _artState.versions = r.versions
    if (r.storage && artStorageMatches(_artState.version, r.storage)) _artState.storage = r.storage
    else if (r.storage) _artState.storage = null
    if (r.version && prevVersion && Number(r.version) !== Number(prevVersion)) {
      _artState.diff = null
      artMarkGlow('version:' + r.version, 'version', '新版本')
    }
    // Bug26 双保险：版本变化但响应缺 storage / storage 指向旧版时，不得继续展示或复制旧路径，自动回读最新 storage
    if (r.version && !artStorageMatches(_artState.version, _artState.storage)) {
      _artState.storage = null
      const needProject = _artState.projectId
      const needArtifact = _artState.artifactId
      const needVersion = _artState.version
      Promise.resolve().then(async () => {
        try {
          const rr = await api.artifacts.get({ projectId: needProject, artifactId: needArtifact, version: needVersion })
          if (rr && rr.ok && rr.storage && artStorageMatches(_artState.version, rr.storage)) {
            _artState.storage = rr.storage
            if (_artState.projectId === needProject && _artState.artifactId === needArtifact) renderArtifactEditor()
          }
        } catch {}
      })
    }
    return true
  }

  async function openArtifactEditor(projectId, artifactId, opts) {
    if (!api || !api.artifacts) return
    const o = opts && typeof opts === 'object' ? opts : {}
    _artState = { projectId, artifactId, version: 0, artifact: null, versions: [], diff: null, pending: new Map(), saveTimer: 0, busy: false, preview: false, analysis: null, quizResult: null, quizAnswers: {}, citationResult: null, aiStatement: null, storage: null, lastExport: null, glow: new Map(), renderedSigs: null, removedCount: 0, pendingGlowAll: o.glowAll ? (o.glowReason || 'new') : '', aiReviseInput: '', aiReviseStatus: '', aiReviseResult: null, aiReviseBusy: false, aiReviseUndoBusy: false, advancedOpen: false, uiEnterPending: true }
    _m4State = { heat: null, filter: null, gaps: null, outlineDiff: null, sumQuality: null, sumAsk: null, sumTts: null, sumInc: null, weakness: null, resources: null, report: null, exam: null, examResult: null, cwDesign: null, cwA11y: null, cwVariant: null, slRehearsal: null, slQa: null, slCheck: null, rDesign: null, rLit: null, rPrisma: null, rMatrix: null, rThemes: null, rGaps: null, rNetwork: null, rRetract: null, rCite: null, pArg: null, pFall: null, pOutline: null, pWriting: null, p评分表: null, pAnnot: null, pSim: null, pAiStyle: null, pLink: null, pCiteCheck: null }
    openModal('modal-artifact')
    initArtGlowObserver()
    const root = document.getElementById('art-root')
    if (root) root.textContent = '正在加载产物…'
    const r = await api.artifacts.get({ projectId, artifactId, version: 0 })
    if (!r || !r.ok) {
      if (root) root.textContent = ''
      toast('读取产物失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
      return
    }
    _artState.artifact = r.artifact
    _artState.version = r.versionMeta ? r.versionMeta.version : ((r.meta && r.meta.latestVersion) || 0)
    _artState.versions = Array.isArray(r.versions) ? r.versions : []
    _artState.storage = r.storage || null
    renderArtifactEditor()
  }

  async function reloadArtifactEditor() {
    const r = await api.artifacts.get({ projectId: _artState.projectId, artifactId: _artState.artifactId, version: 0 })
    if (r && r.ok) {
      _artState.artifact = r.artifact
      _artState.version = r.versionMeta ? r.versionMeta.version : _artState.version
      _artState.versions = Array.isArray(r.versions) ? r.versions : _artState.versions
      if (r.storage) _artState.storage = r.storage
      _artState.diff = null
      renderArtifactEditor()
    }
  }

  function scheduleArtSave(blockId, patch) {
    if (!_artState.pending.has(blockId)) _artState.pending.set(blockId, {})
    Object.assign(_artState.pending.get(blockId), patch)
    artSetStatus('编辑中…')
    clearTimeout(_artState.saveTimer)
    _artState.saveTimer = setTimeout(() => { void flushArtPending() }, 900)
  }

  async function flushArtPending() {
    if (_artState.busy) return
    if (!_artState.pending.size) return
    _artState.busy = true
    const entries = Array.from(_artState.pending.entries())
    _artState.pending.clear()
    try {
      let anyUpdated = false
      for (const [blockId, patch] of entries) {
        const r = await api.artifacts.saveBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId, patch })
        if (r && r.ok) {
          artApplyResponse(r)
          artSetStatus(`已自动保存 · 当前 v${_artState.version}`)
          // 同步本地块文本（以服务端规范化结果为准）
          const local = artCollectBlocks(_artState.artifact.doc).find((x) => x.block.id === blockId)
          if (local && patch.text !== undefined) local.block.text = patch.text
          if (local) {
            const sig = artBlockSig(local.block)
            const old = _artState.renderedSigs ? _artState.renderedSigs.get(blockId) : null
            if (old !== undefined && old !== sig) {
              artMarkGlow('block:' + blockId, 'updated')
              if (_artState.renderedSigs) _artState.renderedSigs.set(blockId, sig)
              anyUpdated = true
            }
          }
          anyUpdated = true
        } else {
          toast('保存失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
          artSetStatus('保存失败')
        }
      }
      if (anyUpdated) renderArtifactEditor()
      else renderArtVersionsOnly()
    } finally {
      _artState.busy = false
    }
  }

  function artBtn(text, cls, onClick, opts) {
    const b = el('button', cls || 'btn btn-inline', text)
    b.type = 'button'
    if (opts && opts.disabled) b.disabled = true
    if (opts && opts.title) b.title = opts.title
    if (typeof onClick === 'function') b.addEventListener('click', onClick)
    return b
  }

  async function artOp(fn, okText) {
    if (_artState.busy) return
    await flushArtPending()
    _artState.busy = true
    try {
      const r = await fn()
      if (r && r.ok) {
        artApplyResponse(r)
        _artState.diff = null
        renderArtifactEditor()
        if (okText) artSetStatus(okText)
      } else {
        toast((r && (r.message || r.error)) || '操作失败', { kind: 'warn' })
      }
    } catch (e) {
      toast('操作失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
    } finally {
      _artState.busy = false
    }
  }

  function renderArtVersionsOnly() {
    const wrap = document.getElementById('art-versions')
    if (!wrap || !_artState.artifact) return
    wrap.innerHTML = ''
    renderArtVersionsInto(wrap)
  }

  function renderArtVersionsInto(wrap) {
    const art = _artState.artifact
    const meta = art.versionMeta || {}
    wrap.appendChild(el('div', 'field-tip', `当前版本 v${_artState.version} · ${ART_REASON_LABEL[meta.reason] || meta.reason || '—'} · ${meta.createdAt ? new Date(meta.createdAt).toLocaleString('zh-CN') : ''}`))
    const list = el('div', 'art-version-list')
    for (const v of _artState.versions.slice().reverse()) {
      const isCurrent = Number(v.version) === Number(_artState.version)
      const row = el('div', 'art-version-row' + (isCurrent ? ' current' : ''))
      row.dataset.version = String(v.version)
      row.appendChild(el('span', 'art-version-no', `v${v.version}`))
      row.appendChild(el('span', 'art-version-meta', `${ART_REASON_LABEL[v.reason] || v.reason || ''}${v.editor ? ' · ' + v.editor : ''}${v.note ? ' · ' + v.note : ''} · ${v.createdAt ? new Date(v.createdAt).toLocaleString('zh-CN') : ''}`))
      if (!isCurrent) {
        row.appendChild(iconBtn('git-compare', '与当前版本对比', {
          cls: 'icon-btn sm', tip: `与当前版本 v${_artState.version} 对比`,
          onClick: async () => {
            if (Number(v.version) === Number(_artState.version)) return
            const r = await api.artifacts.diff({ projectId: _artState.projectId, artifactId: _artState.artifactId, fromVersion: v.version, toVersion: _artState.version })
            if (r && r.ok && Number(r.fromVersion) !== Number(r.toVersion)) { _artState.diff = r; artMarkGlow('panel:art-diff', 'linked'); renderArtifactEditor() } else toast((r && (r.message || r.error)) || '对比失败', { kind: 'warn' })
          },
        }))
        row.appendChild(iconBtn('rotate-ccw', '回滚到此版本', {
          cls: 'icon-btn sm', tip: `回滚到 v${v.version} 的内容（生成新版本，不覆盖旧版本）`,
          onClick: async () => {
            if (!window.confirm(`回滚到 v${v.version}？会生成一个新版本，不覆盖旧版本。`)) return
            await artOp(() => api.artifacts.rollback({ projectId: _artState.projectId, artifactId: _artState.artifactId, toVersion: v.version }), `已回滚到 v${v.version} 的内容`)
          },
        }))
      }
      row.addEventListener('pointerdown', () => { artClearGlow('version:' + v.version); artApplyGlow(row, 'version:' + v.version) }, true)
      artApplyGlow(row, 'version:' + v.version)
      list.appendChild(row)
    }
    wrap.appendChild(list)
  }

  function renderArtAnalysis(r) {
    const box = el('div', 'art-analysis')
    box.id = 'art-analysis'
    const head = el('div', 'pane-title', `质量分析 · ${ART_MODULE_LABEL[r.module] || r.module || ''}`)
    box.appendChild(head)
    if (r.coverage) {
      const miss = Array.isArray(r.coverage.missingSections) && r.coverage.missingSections.length ? `（缺：${r.coverage.missingSections.join('、')}）` : ''
      box.appendChild(el('div', 'art-analysis-line', `覆盖度：${r.coverage.covered}/${r.coverage.total} 个小节有实质内容${miss}`))
    }
    if (r.provenance) {
      box.appendChild(el('div', 'art-analysis-line', `节点溯源：${r.provenance.total} 个节点，带原文锚点 ${r.provenance.withAnchors} 个；引文核验通过 ${r.provenance.verified}/${r.provenance.totalAnchors}`))
    }
    if (r.anchorStats) {
      box.appendChild(el('div', 'art-analysis-line', `引文核验：带锚点内容块 ${r.anchorStats.blocksWithAnchors} 个，通过 ${r.anchorStats.verifiedAnchors}/${r.anchorStats.totalAnchors}`))
    }
    if (r.originStats) {
      box.appendChild(el('div', 'art-analysis-line', `内容性质：原文 ${r.originStats.source || 0} · 推断 ${r.originStats.inference || 0} · 外部 ${r.originStats.external || 0} · 未提及 ${r.originStats.unstated || 0}`))
    }
    if (r.quizStats) {
      box.appendChild(el('div', 'art-analysis-line', `自测题：共 ${r.quizStats.total} 题；带解析 ${r.quizStats.withExplanation} 题；标来源 ${r.quizStats.withSource} 题`))
    }
    if (typeof r.score === 'number') {
      box.appendChild(el('div', 'art-analysis-line', `检查得分：${Math.round(r.score * 100)}%（${Array.isArray(r.checks) ? r.checks.filter((c) => c.passed).length + '/' + r.checks.length : ''}）${r.readability ? ' · 平均句长 ' + r.readability.avgSentenceLen + ' 字（' + r.readability.level + '）' : ''}${r.estimatedMinutes ? ' · 估计时长 ' + r.estimatedMinutes + ' 分钟' : ''}`))
    }
    if (r.references) {
      box.appendChild(el('div', 'art-analysis-line', `参考文献：共 ${r.references.total} 条；有 DOI ${r.references.withDoi} 条、有 URL ${r.references.withUrl} 条、已核验 ${r.references.verified} 条`))
    }
    if (r.evidenceMatrix) {
      box.appendChild(el('div', 'art-analysis-line', `证据矩阵：${r.evidenceMatrix.rows} 行（证据 ${r.evidenceMatrix.stanceCounts.evidence} · 推断 ${r.evidenceMatrix.stanceCounts.inference} · 争议 ${r.evidenceMatrix.stanceCounts.controversy}）`))
    }
    if (Array.isArray(r.checks) && r.checks.length) {
      box.appendChild(el('div', 'pane-title', `检查项（通过 ${r.checks.filter((c) => c.passed).length}/${r.checks.length}）`))
      for (const c of r.checks) box.appendChild(el('div', 'art-analysis-issue ' + (c.passed ? 'low' : (c.severity || 'medium')), `${c.passed ? '通过' : '未通过'} · ${c.label}：${c.detail}`))
    }
    if (r.stale && r.stale.stale) {
      box.appendChild(el('div', 'art-analysis-line warn', `素材已变更（${r.stale.changed.map((c) => c.sourceId).join('、')}），当前产物可能过期，建议重新生成或对照更新`))
    }
    if (Array.isArray(r.contradictions) && r.contradictions.length) {
      box.appendChild(el('div', 'pane-title', `疑似矛盾（${r.contradictions.length}）`))
      for (const c of r.contradictions.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue', `关键词「${c.term}」· ${c.basis}：${c.a.text} ↔ ${c.b.text}`))
    }
    if (Array.isArray(r.duplicates) && r.duplicates.length) {
      box.appendChild(el('div', 'pane-title', `重复内容（${r.duplicates.length}）`))
      for (const d of r.duplicates.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue', d.text))
    }
    if (Array.isArray(r.issues) && r.issues.length) {
      box.appendChild(el('div', 'pane-title', `问题清单（${r.issues.length}）`))
      for (const it of r.issues) box.appendChild(el('div', 'art-analysis-issue ' + (it.severity || 'medium'), `[${it.dimension || 'check'}] ${it.message}${it.fixHint ? ' — ' + it.fixHint : ''}`))
    } else if (!r.contradictions || !r.contradictions.length) {
      box.appendChild(el('div', 'field-tip', '未发现明显问题'))
    }
    return box
  }

  function renderArtQuizPanel(art) {
    const doc = art.doc || {}
    const quiz = Array.isArray(doc.quiz) ? doc.quiz : []
    const wrap = el('div', 'art-quiz-panel')
    wrap.id = 'art-quiz-panel'
    wrap.appendChild(el('div', 'pane-title', `自测与诊断（${quiz.length} 题）`))
    if (!quiz.length) wrap.appendChild(el('div', 'proj-empty-sm', '还没有题目。可点上方「生成诊断测验」，或在课程总结里「生成自测题」后在此批改。'))
    const answers = _artState.quizAnswers
    const typeLabel = { single: '单选', multiple: '多选', judge: '判断', short: '简答', case: '案例', code: '编程' }
    quiz.forEach((q, i) => {
      const card = el('div', 'art-quiz-card')
      const head = el('div', 'art-quiz-head')
      head.appendChild(el('span', 'art-kind-tag', `${i + 1}. ${typeLabel[q.type] || q.type} · ${q.difficulty || 'medium'}`))
      if (q.concept) head.appendChild(el('span', 'art-quiz-concept', q.concept))
      if (q.lastResult) head.appendChild(el('span', 'art-quiz-badge ' + (q.lastResult.correct ? 'ok' : 'bad'), q.lastResult.correct ? '上次答对' : '上次答错'))
      card.appendChild(head)
      card.appendChild(el('div', 'art-quiz-q', q.question || ''))
      const opts = Array.isArray(q.options) ? q.options : []
      if (opts.length) {
        const ol = el('ol', 'art-quiz-opts')
        for (const o of opts) ol.appendChild(el('li', '', String(o)))
        card.appendChild(ol)
      }
      let input
      if (q.type === 'single') {
        input = document.createElement('select')
        input.className = 'sel art-quiz-input'
        const def = document.createElement('option')
        def.value = ''
        def.textContent = '选择答案'
        input.appendChild(def)
        opts.forEach((o, oi) => {
          const op = document.createElement('option')
          op.value = String.fromCharCode(65 + oi)
          op.textContent = String.fromCharCode(65 + oi) + '. ' + String(o)
          input.appendChild(op)
        })
        input.value = answers[q.id] !== undefined ? answers[q.id] : ''
      } else if (q.type === 'judge') {
        input = document.createElement('select')
        input.className = 'sel art-quiz-input'
        for (const [v, t] of [['', '选择答案'], ['true', '正确'], ['false', '错误']]) {
          const op = document.createElement('option')
          op.value = v
          op.textContent = t
          input.appendChild(op)
        }
        input.value = answers[q.id] !== undefined ? String(answers[q.id]) : ''
      } else if (q.type === 'multiple') {
        input = document.createElement('input')
        input.className = 'proj-input art-quiz-input'
        input.placeholder = '如：A,C'
        input.value = answers[q.id] !== undefined ? String(answers[q.id]) : ''
      } else {
        input = document.createElement('textarea')
        input.className = 'proj-desc art-quiz-input'
        input.rows = 2
        input.placeholder = '输入你的答案…'
        input.value = answers[q.id] !== undefined ? String(answers[q.id]) : ''
      }
      input.id = 'art-quiz-input-' + q.id
      input.setAttribute('aria-label', `第 ${i + 1} 题作答`)
      const sync = () => { answers[q.id] = input.value }
      input.addEventListener('input', sync)
      input.addEventListener('change', sync)
      card.appendChild(input)
      wrap.appendChild(card)
    })
    if (quiz.length) {
      const bar2 = el('div', 'proj-toolbar')
      const gBtn = artBtn('提交批改（更新掌握度与错题本）', 'btn primary', async () => {
        const ans = {}
        for (const q of quiz) {
          const inp = document.getElementById('art-quiz-input-' + q.id)
          if (inp) ans[q.id] = inp.value
        }
        artSetStatus('正在批改…')
        try {
          const r = await api.modules.quiz({ action: 'grade', projectId: _artState.projectId, artifactId: _artState.artifactId, answers: ans })
          if (r && r.ok) {
            _artState.quizResult = r
            await reloadArtifactEditor()
            artSetStatus(`批改完成：${r.correct}/${r.total}（${Math.round((Number(r.score) || 0) * 100)}%），已更新掌握度与错题本`)
            toast('批改完成')
          } else {
            artSetStatus('批改失败')
            toast((r && (r.message || r.error)) || '批改失败', { kind: 'warn' })
          }
        } catch (e) {
          artSetStatus('批改失败')
          toast('批改失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
        }
      })
      gBtn.id = 'art-quiz-grade'
      bar2.appendChild(gBtn)
      wrap.appendChild(bar2)
    }
    if (_artState.quizResult) {
      const r = _artState.quizResult
      const res = el('div', 'art-quiz-result')
      res.id = 'art-quiz-result'
      res.appendChild(el('div', 'art-analysis-line', `批改结果：答对 ${r.correct}/${r.total}，得分 ${Math.round((Number(r.score) || 0) * 100)}%；已更新掌握度 ${(r.masteryUpdated || []).length} 项，加入错题本 ${r.errorBookAdded || 0} 题`))
      for (const w of (Array.isArray(r.wrong) ? r.wrong : []).slice(0, 10)) {
        res.appendChild(el('div', 'art-analysis-issue high', `错题：${w.question}｜你的答案：${w.userAnswer || '（未作答）'}｜正确答案：${w.correctAnswer}${w.explanation ? '｜解析：' + w.explanation : ''}${w.sourceRef ? '｜来源：' + w.sourceRef : ''}`))
      }
      wrap.appendChild(res)
    }
    return wrap
  }

  // ---------- M4a（P1）：导图 / 总结 / 建议增强面板 ----------

  function artFlattenNodes(doc) {
    const out = []
    const walk = (nodes, parentId, depth) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        out.push({ node: n, parentId: parentId || '', depth })
        walk(n.children, n.id, depth + 1)
      }
    }
    walk(doc && doc.nodes, '', 0)
    return out
  }

  function artOutlineHidden(doc) {
    const hidden = new Set()
    const walk = (nodes, hiddenBy) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        if (hiddenBy) hidden.add(n.id)
        const collapsed = Boolean(n.attrs && n.attrs.collapsed)
        walk(n.children, hiddenBy || collapsed ? n.id : '')
      }
    }
    walk(doc && doc.nodes, '')
    return hidden
  }

  function artMatchedSet(nodes, set) {
    for (const n of Array.isArray(nodes) ? nodes : []) {
      if (!n) continue
      set.add(n.id)
      artMatchedSet(n.children, set)
    }
    return set
  }

  function m4Select(id, label, options, value) {
    const s = document.createElement('select')
    s.className = 'sel'
    s.id = id
    s.setAttribute('aria-label', label)
    for (const [v, t] of options) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      s.appendChild(o)
    }
    s.value = value === undefined || value === null ? '' : String(value)
    return s
  }

  function m4Input(id, placeholder, value, type) {
    const inp = document.createElement('input')
    inp.className = 'proj-input'
    inp.id = id
    inp.type = type || 'text'
    inp.placeholder = placeholder || ''
    inp.value = value === undefined || value === null ? '' : String(value)
    return inp
  }

  function mInput(id, placeholder, value, type) {
    return m4Input(id, placeholder, value, type)
  }

  function renderM4OutlinePanel(art) {
    const doc = art.doc || {}
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-outline-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '导图工具'))
    const row1 = el('div', 'proj-toolbar')
    const laySel = m4Select('art-outline-layout', '导图结构形态', [['tree', '树形'], ['radial', '放射'], ['timeline', '时间轴'], ['fishbone', '鱼骨'], ['concept', '概念图'], ['matrix', '对比矩阵'], ['flow', '流程图']], doc.layout || 'tree')
    laySel.addEventListener('change', async () => {
      const r = await api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'setLayout', layout: laySel.value })
      if (r && r.ok) { artApplyResponse(r); _m4State.filter = null; artSetStatus(`结构形态已切换为 ${laySel.options[laySel.selectedIndex].textContent}`); renderArtifactEditor() }
      else toast((r && (r.message || r.error)) || '切换失败', { kind: 'warn' })
    })
    row1.appendChild(laySel)
    const addRootBtn = iconBtn('plus', '新增中心主题', {
      id: 'art-outline-add-root',
      onClick: async () => {
        await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'addNode', text: '新主题' }), '已新增中心主题')
      },
    })
    row1.appendChild(addRootBtn)
    const heatBtn = artBtn('热度/考频统计', 'btn btn-inline', async () => {
      const r = await api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'heat' })
      if (r && r.ok) { _m4State.heat = r; renderArtifactEditor(); artSetStatus(`节点 ${r.total} 个 · 重点/考点 ${r.keyPoints} 个 · 高频节点 ${r.levelCounts.high} 个`) }
      else toast((r && (r.message || r.error)) || '统计失败', { kind: 'warn' })
    })
    heatBtn.id = 'art-outline-heat-btn'
    row1.appendChild(heatBtn)
    wrap.appendChild(row1)
    if (_m4State.heat) {
      const h = _m4State.heat
      const line = el('div', 'art-analysis-line', `热度统计：节点 ${h.total} 个；重点/考点 ${h.keyPoints} 个；掌握度 未学 ${h.masteryCounts.unlearned} / 模糊 ${h.masteryCounts.fuzzy} / 掌握 ${h.masteryCounts.mastered}；难度 易 ${h.difficultyCounts.easy} / 中 ${h.difficultyCounts.medium} / 难 ${h.difficultyCounts.hard}；热力 高 ${h.levelCounts.high} / 中 ${h.levelCounts.medium} / 低 ${h.levelCounts.low}`)
      line.id = 'art-outline-heat-line'
      wrap.appendChild(line)
      if (Array.isArray(h.hot) && h.hot.length) wrap.appendChild(el('div', 'field-tip', '高频考点：' + h.hot.slice(0, 8).map((x) => `${x.text}(${x.score})`).join('、')))
    }
    // 筛选
    const row2 = el('div', 'proj-toolbar')
    const qIn = m4Input('art-outline-search', '搜索节点…', _m4State.filter && _m4State.filter.query ? _m4State.filter.query : '')
    row2.appendChild(qIn)
    const mSel = m4Select('art-outline-mastery', '按掌握度筛选', [['', '全部掌握度'], ['unlearned', '未学'], ['fuzzy', '模糊'], ['mastered', '掌握']], _m4State.filter && _m4State.filter.mastery ? _m4State.filter.mastery : '')
    row2.appendChild(mSel)
    const kpWrap = document.createElement('label')
    kpWrap.className = 'field-tip'
    const kpChk = document.createElement('input')
    kpChk.type = 'checkbox'
    kpChk.id = 'art-outline-keypoint'
    kpChk.checked = Boolean(_m4State.filter && _m4State.filter.keyPoint)
    kpWrap.append(kpChk, document.createTextNode(' 仅重点/考点'))
    row2.appendChild(kpWrap)
    const fBtn = iconBtn('filter', '按关键词筛选节点', {
      id: 'art-outline-filter-btn',
      onClick: async () => {
        const filter = { query: qIn.value.trim(), mastery: mSel.value || '', keyPoint: kpChk.checked }
        if (!filter.query && !filter.mastery && !filter.keyPoint) { _m4State.filter = null; renderArtifactEditor(); return }
        const r = await api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'filter', filter })
        if (r && r.ok) { _m4State.filter = { ...filter, matched: r.matched, total: r.total, hidden: r.hidden, nodes: r.nodes }; renderArtifactEditor(); artSetStatus(`筛选命中 ${r.matched}/${r.total} 个节点（含祖先路径）`) }
        else toast((r && (r.message || r.error)) || '筛选失败', { kind: 'warn' })
      },
    })
    row2.appendChild(fBtn)
    const clrBtn = iconBtn('close', '清除筛选', { id: 'art-outline-filter-clear', onClick: () => { _m4State.filter = null; renderArtifactEditor() } })
    row2.appendChild(clrBtn)
    wrap.appendChild(row2)
    if (_m4State.filter) wrap.appendChild(el('div', 'field-tip', `当前筛选：命中 ${_m4State.filter.matched}/${_m4State.filter.total} 个节点${_m4State.filter.query ? ' · 关键词「' + _m4State.filter.query + '」' : ''}${_m4State.filter.mastery ? ' · 掌握度 ' + _m4State.filter.mastery : ''}${_m4State.filter.keyPoint ? ' · 仅重点' : ''}`))
    // 跨分支连线
    const flat = artFlattenNodes(doc)
    const nodeOpts = flat.map((x) => [x.node.id, `${'　'.repeat(x.depth)}${String(x.node.text || '').slice(0, 20)}`])
    const row3 = el('div', 'proj-toolbar')
    const fromSel = m4Select('art-outline-link-from', '连线起点', nodeOpts, '')
    const toSel = m4Select('art-outline-link-to', '连线终点', nodeOpts, '')
    const lblIn = m4Input('art-outline-link-label', '连线标签（可选）', '')
    row3.append(fromSel, toSel, lblIn)
    const linkBtn = iconBtn('git-merge', '添加跨分支连线', {
      id: 'art-outline-add-link',
      onClick: async () => {
        if (!fromSel.value || !toSel.value) { toast('请选择连线起点和终点', { kind: 'warn' }); return }
        await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'addLink', from: fromSel.value, to: toSel.value, label: lblIn.value }), '已添加跨分支连线')
      },
    })
    row3.appendChild(linkBtn)
    wrap.appendChild(row3)
    const links = Array.isArray(doc.links) ? doc.links : []
    if (links.length) {
      const lwrap = el('div', 'art-m4-links')
      lwrap.id = 'art-outline-links'
      for (const l of links) {
        const lr = el('div', 'proj-src-row')
        lr.appendChild(el('span', 'proj-src-title', `连线：${l.from} → ${l.to}${l.label ? '（' + l.label + '）' : ''}`))
        lr.appendChild(iconBtn('trash', '删除这条连线', {
          cls: 'icon-btn sm',
          tone: 'danger',
          onClick: async () => {
            await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'removeLink', linkId: l.id }), '已删除连线')
          },
        }))
        lwrap.appendChild(lr)
      }
      wrap.appendChild(lwrap)
    }
    // 缺口对齐
    const gapsWrap = el('div', 'art-m4-sub')
    gapsWrap.appendChild(el('div', 'field-tip', '每行一条，与当前导图比对'))
    const gta = document.createElement('textarea')
    gta.className = 'art-textarea'
    gta.id = 'art-outline-gaps-text'
    gta.rows = 4
    gta.placeholder = '例如：\n1. 监督学习\n1.1 线性回归\n2. 过拟合与正则化'
    gta.value = _m4State.gapsText || ''
    gta.setAttribute('aria-label', '教材目录或考试大纲')
    gta.addEventListener('input', () => { _m4State.gapsText = gta.value })
    gapsWrap.appendChild(gta)
    const gRow = el('div', 'proj-toolbar')
    const gBtn = artBtn('缺口对齐', 'btn', async () => {
      const text = gta.value.trim()
      if (!text) { toast('请先粘贴教材目录 / 考试大纲', { kind: 'warn' }); return }
      artSetStatus('正在对齐缺口…')
      const r = await api.modules.outlineGaps({ projectId: _artState.projectId, artifactId: _artState.artifactId, outlineText: text })
      if (r && r.ok) { _m4State.gaps = r; renderArtifactEditor(); artSetStatus(`缺口对齐完成：讲了没展开 ${r.notExpanded.length} · 书里有课没讲 ${r.missingInMap.length} · 疑似遗漏 ${r.possibleOmission.length}`) }
      else { artSetStatus('对齐失败'); toast((r && (r.message || r.error)) || '对齐失败', { kind: 'warn' }) }
    })
    gBtn.id = 'art-outline-gaps-btn'
    gRow.appendChild(gBtn)
    gapsWrap.appendChild(gRow)
    if (_m4State.gaps) {
      const g = _m4State.gaps
      const res = el('div', 'art-analysis')
      res.id = 'art-outline-gaps-result'
      res.appendChild(el('div', 'art-analysis-line', `缺口对齐：大纲条目 ${g.totalEntries} 条，已覆盖 ${g.matchedEntries} 条（${Math.round(g.coverage * 100)}%）；导图节点 ${g.totalNodes} 个，对齐 ${g.matchedNodes} 个（${Math.round(g.nodeCoverage * 100)}%）`))
      if (g.notExpanded.length) res.appendChild(el('div', 'art-analysis-issue medium', `讲了没展开（${g.notExpanded.length}）：` + g.notExpanded.slice(0, 8).map((x) => `${x.entry}→节点「${x.node}」`).join('；')))
      if (g.missingInMap.length) res.appendChild(el('div', 'art-analysis-issue high', `书里有课没讲（${g.missingInMap.length}）：` + g.missingInMap.slice(0, 10).map((x) => x.entry).join('、')))
      if (g.possibleOmission.length) res.appendChild(el('div', 'art-analysis-issue low', `疑似遗漏/超出大纲（${g.possibleOmission.length}）：` + g.possibleOmission.slice(0, 10).map((x) => x.node).join('、')))
      gapsWrap.appendChild(res)
    }
    wrap.appendChild(gapsWrap)
    // 两版 diff
    const row4 = el('div', 'proj-toolbar')
    const vers = _artState.versions || []
    const diffSel = mSelect('art-outline-diff-ver', '对比版本', vers.map((v) => [String(v.version), `v${v.version} · ${ART_REASON_LABEL[v.reason] || v.reason || ''}`]), vers.length > 1 ? String(vers[vers.length - 2].version) : (vers[0] ? String(vers[0].version) : ''))
    row4.appendChild(diffSel)
    const dBtn = iconBtn('git-compare', '与当前版本对比', {
      id: 'art-outline-diff-btn',
      onClick: async () => {
        const r = await api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'diff', fromVersion: Number(diffSel.value), toVersion: _artState.version })
        if (r && r.ok) { _m4State.outlineDiff = r; renderArtifactEditor(); artSetStatus(`导图版本对比：新增 ${r.summary.added} · 删除 ${r.summary.removed} · 修改 ${r.summary.modified} · 移动 ${r.summary.moved} · 连线 +${r.summary.linksAdded}/-${r.summary.linksRemoved}`) }
        else toast((r && (r.message || r.error)) || '对比失败', { kind: 'warn' })
      },
    })
    row4.appendChild(dBtn)
    wrap.appendChild(row4)
    if (_m4State.outlineDiff) {
      const d = _m4State.outlineDiff
      const box = el('div', 'art-analysis')
      box.id = 'art-outline-diff-result'
      box.appendChild(el('div', 'art-analysis-line', `导图对比 v${d.fromVersion} → v${d.toVersion}：新增 ${d.summary.added} · 删除 ${d.summary.removed} · 修改 ${d.summary.modified} · 移动 ${d.summary.moved} · 连线 +${d.summary.linksAdded}/-${d.summary.linksRemoved}${d.layoutChanged ? ' · 结构形态 ' + d.layoutBefore + '→' + d.layoutAfter : ''}`))
      for (const x of d.added.slice(0, 10)) box.appendChild(el('div', 'art-diff-row add', `新增节点：${x.text}`))
      for (const x of d.removed.slice(0, 10)) box.appendChild(el('div', 'art-diff-row del', `删除节点：${x.text}`))
      for (const x of d.modified.slice(0, 10)) box.appendChild(el('div', 'art-diff-row mod', `修改节点 ${x.text}：${x.fields.map((f) => `${f.field} ${f.before} → ${f.after}`).join('；')}`))
      for (const x of d.moved.slice(0, 10)) box.appendChild(el('div', 'art-diff-row mov', `移动节点 ${x.text}：${x.kind === 'reparent' ? '父节点 ' + (x.from || '根') + ' → ' + (x.to || '根') : '顺序 #' + (x.from + 1) + ' → #' + (x.to + 1)}`))
      wrap.appendChild(box)
    }
    return wrap
  }

  function mSelect(id, label, options, value) {
    const s = document.createElement('select')
    s.className = 'sel'
    s.id = id
    s.setAttribute('aria-label', label)
    for (const [v, t] of options) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      s.appendChild(o)
    }
    s.value = value === undefined || value === null ? '' : String(value)
    return s
  }

  function renderM4SummaryPanel(art) {
    const doc = art.doc || {}
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-summary-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '总结工具'))
    const row1 = el('div', 'proj-toolbar')
    const lvlSel = mSelect('art-sum-persona-level', '基础水平', [['basic', '基础薄弱'], ['standard', '中等水平'], ['advanced', '进阶提高']], (doc.personalize && doc.personalize.level) || 'standard')
    const examIn = mInput('art-sum-exam-date', '', '', 'date')
    const biWrap = document.createElement('label')
    biWrap.className = 'field-tip'
    const biChk = document.createElement('input')
    biChk.type = 'checkbox'
    biChk.id = 'art-sum-bilingual'
    biChk.checked = doc.lang === 'bilingual' || Boolean(doc.personalize && doc.personalize.language === 'bilingual')
    biWrap.append(biChk, document.createTextNode(' 中英双语'))
    row1.append(lvlSel, examIn, biWrap)
    const regenBtn = artBtn('按我的情况重新生成', 'btn', async () => {
      await flushArtPending()
      artSetStatus('正在按我的情况重新生成（在线 AI）…')
      try {
        const r = await api.modules.generate({ projectId: _artState.projectId, module: 'summary', artifactId: _artState.artifactId, title: art.title, sourceIds: art.sourceRefs || [], templateId: art.templateId || '', force: true, values: { level: lvlSel.value, examDate: examIn.value || '', language: biChk.checked ? 'bilingual' : 'zh' } })
        if (r && r.ok) { await reloadArtifactEditor(); artSetStatus(`已按我的情况重新生成（${r.artifact && r.artifact.doc && r.artifact.doc.personalize ? r.artifact.doc.personalize.length + ' / ' + r.artifact.doc.personalize.language : ''}）`) }
        else { artSetStatus('重新生成失败'); toast((r && (r.message || r.error)) || '重新生成失败', { kind: 'warn' }) }
      } catch (e) { artSetStatus('重新生成失败'); toast('重新生成失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
    })
    regenBtn.id = 'art-sum-regenerate'
    row1.appendChild(regenBtn)
    wrap.appendChild(row1)
    const incBtnRow = el('div', 'proj-toolbar')
    const qBtn = artBtn('质量检查', 'btn btn-inline', async () => {
      const r = await api.modules.summaryOp({ action: 'quality', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.sumQuality = r; renderArtifactEditor(); artSetStatus(`质量检查：可读性 ${r.readability.label} · 重复率 ${Math.round(r.duplication.rate * 100)}% · 术语${r.terminology.consistent ? '一致' : '不一致'} · 约 ${r.duration.readingMinutes} 分钟`) }
      else toast((r && (r.message || r.error)) || '质量检查失败', { kind: 'warn' })
    })
    qBtn.id = 'art-sum-quality-btn'
    incBtnRow.appendChild(qBtn)
    const incBtn = artBtn('检查素材更新', 'btn btn-inline', async () => {
      const r = await api.modules.summaryOp({ action: 'incremental', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) {
        _m4State.sumInc = r
        if (r.stateChanged) { artApplyResponse(r); await reloadArtifactEditor() } else renderArtifactEditor()
        artSetStatus(r.needsUpdate ? `检查素材更新：需更新（${r.changed.map((c) => c.sourceId).join('、')}）` : '检查素材更新：素材未变化，总结为最新')
      } else toast((r && (r.message || r.error)) || '检查素材更新失败', { kind: 'warn' })
    })
    incBtn.id = 'art-sum-inc-btn'
    incBtnRow.appendChild(incBtn)
    const ttsBtn = artBtn('生成朗读音频', 'btn btn-inline', async () => {
      artSetStatus('正在生成本地朗读音频…')
      const r = await api.modules.summaryOp({ action: 'tts', projectId: _artState.projectId, artifactId: _artState.artifactId })
      _m4State.sumTts = r || { ok: false, message: '无响应' }
      if (r && r.ok) { artApplyResponse(r); renderArtifactEditor(); artSetStatus(`朗读音频已生成：${r.engineLabel || r.engine}（${Math.round((r.bytes || 0) / 1024)} KB）`) }
      else { renderArtifactEditor(); artSetStatus('朗读音频不可用：' + ((r && (r.message || r.error)) || '未安装朗读 引擎')) }
    })
    ttsBtn.id = 'art-sum-tts-btn'
    incBtnRow.appendChild(ttsBtn)
    wrap.appendChild(incBtnRow)
    const us = doc.updateState && typeof doc.updateState === 'object' ? doc.updateState : null
    if (us) wrap.appendChild(el('div', 'art-analysis-line' + (us.needsUpdate ? ' warn' : ''), `增量状态：${us.needsUpdate ? '需更新' : '已更新/最新'}${Array.isArray(us.updatedSections) && us.updatedSections.length ? ' · 已更新小节：' + us.updatedSections.join('、') : ''}${Array.isArray(us.changedSources) && us.changedSources.length ? ' · 变更素材：' + us.changedSources.join('、') : ''}`))
    if (_m4State.sumInc) wrap.appendChild(el('div', 'field-tip', _m4State.sumInc.message || ''))
    if (_m4State.sumQuality) {
      const q = _m4State.sumQuality
      const box = el('div', 'art-analysis')
      box.id = 'art-sum-quality-result'
      box.appendChild(el('div', 'art-analysis-line', `质量：字数 ${q.words}（汉字 ${q.cjkChars} + 英文词 ${q.asciiWords}）· 句数 ${q.sentences} · 平均句长 ${q.avgSentenceLen} 字（${q.readability.label}）`))
      box.appendChild(el('div', 'art-analysis-line', `重复率 ${Math.round(q.duplication.rate * 100)}% · 术语${q.terminology.consistent ? '写法一致' : '不一致（' + q.terminology.variants.map((v) => v.canonical + ':' + v.variants.map((x) => x.form + '×' + x.count).join('/')).join('；') + '）'} · 阅读约 ${q.duration.readingMinutes} 分钟 / 音频约 ${q.duration.audioMinutes} 分钟`))
      for (const it of q.issues || []) box.appendChild(el('div', 'art-analysis-issue ' + (it.severity || 'low'), `[${it.dimension}] ${it.message}${it.fixHint ? ' — ' + it.fixHint : ''}`))
      wrap.appendChild(box)
    }
    if (_m4State.sumTts) {
      const t = _m4State.sumTts
      const line = el('div', 'art-analysis-line' + (t.ok ? '' : ' warn'), t.ok ? `朗读音频：${t.file}（${t.engineLabel || t.engine}，${Math.round((t.bytes || 0) / 1024)} KB）` : `朗读音频不可用（朗读 未安装，已置灰降级）：${t.message || ''}`)
      line.id = 'art-sum-tts-result'
      wrap.appendChild(line)
    }
    const askRow = el('div', 'proj-toolbar')
    const askIn = mInput('art-sum-ask-input', '就当前总结追问（如：过拟合怎么缓解？）', '')
    askRow.appendChild(askIn)
    const askBtn = iconBtn('message-square', '追问', {
      id: 'art-sum-ask-btn',
      onClick: async () => {
        const q = askIn.value.trim()
        if (!q) { toast('请输入要追问的问题', { kind: 'warn' }); return }
        artSetStatus('正在追问（在线 AI）…')
        const r = await api.modules.summaryOp({ action: 'ask', projectId: _artState.projectId, artifactId: _artState.artifactId, question: q })
        if (r && r.ok) { _m4State.sumAsk = r; renderArtifactEditor(); artSetStatus(`追问完成：参考文献检查通过 ${r.verifiedCount}/${r.citations.length}`) }
        else { artSetStatus('追问失败：' + ((r && (r.message || r.error)) || '')); toast((r && (r.message || r.error)) || '追问失败', { kind: 'warn' }) }
      },
    })
    askRow.appendChild(askBtn)
    wrap.appendChild(askRow)
    if (_m4State.sumAsk) {
      const a = _m4State.sumAsk
      const box = el('div', 'art-analysis')
      box.id = 'art-sum-ask-result'
      box.appendChild(el('div', 'art-analysis-line', `追问：${a.question}`))
      box.appendChild(el('div', 'art-analysis-line', `回答：${a.answer}`))
      for (const c of a.citations || []) box.appendChild(el('div', 'art-analysis-issue ' + (c.verified ? 'low' : 'high'), `${c.verified ? '已在总结中核对' : '未在总结中找到（需核对）'}：“${c.quote}”`))
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM4AdvicePanel(art) {
    const doc = art.doc || {}
    const plan = doc.studyPlan && typeof doc.studyPlan === 'object' ? doc.studyPlan : null
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-advice-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '学习计划与复习'))
    const row1 = el('div', 'proj-toolbar')
    const examIn = mInput('art-plan-exam-date', '考试日期', plan && plan.examDate ? plan.examDate : '', 'date')
    const minIn = mInput('art-plan-daily-minutes', '每日分钟', plan && plan.dailyMinutes ? String(plan.dailyMinutes) : '60', 'number')
    row1.append(examIn, minIn)
    const planBtn = artBtn(plan ? '更新学习计划' : '生成学习计划', 'btn', async () => {
      artSetStatus('正在生成学习计划…')
      const r = await api.modules.plan({ action: plan ? 'update' : 'generate', projectId: _artState.projectId, artifactId: _artState.artifactId, title: art.title || '学习计划', examDate: examIn.value || '', dailyMinutes: Number(minIn.value) || 60 })
      if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`已生成学习计划：${r.plan.days.length} 天，共 ${r.plan.progress.total} 项任务${r.note ? '（' + r.note + '）' : ''}`) }
      else { artSetStatus('生成学习计划失败'); toast((r && (r.message || r.error)) || '生成失败', { kind: 'warn' }) }
    })
    planBtn.id = 'art-plan-btn'
    row1.appendChild(planBtn)
    const wkBtn = artBtn('薄弱点诊断', 'btn btn-inline', async () => {
      const r = await api.modules.weakness({ projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.weakness = r; artApplyResponse(r); renderArtifactEditor(); artSetStatus(`薄弱点诊断：薄弱 ${r.summary.weak} 个 / 共 ${r.summary.concepts} 个概念，混淆对 ${r.confusionPairs.length} 组`) }
      else toast((r && (r.message || r.error)) || '诊断失败', { kind: 'warn' })
    })
    wkBtn.id = 'art-weakness-btn'
    row1.appendChild(wkBtn)
    const rsBtn = artBtn('推荐资源', 'btn btn-inline', async () => {
      artSetStatus('正在推荐资源…')
      const r = await api.modules.resources({ projectId: _artState.projectId, artifactId: _artState.artifactId, limit: 3 })
      if (r && r.ok) { _m4State.resources = r; artApplyResponse(r); renderArtifactEditor(); artSetStatus(`资源推荐：日志片段 ${r.counts.logSnippet} · 书章节 ${r.counts.bookChapter} · 开放资源 ${r.counts.openResource} · 练习题 ${r.counts.exercise}`) }
      else toast((r && (r.message || r.error)) || '推荐失败', { kind: 'warn' })
    })
    rsBtn.id = 'art-resources-btn'
    row1.appendChild(rsBtn)
    const exBtn = artBtn('限时模考组卷', 'btn btn-inline', async () => {
      artSetStatus('正在组模考卷…')
      const r = await api.modules.quiz({ action: 'exam', projectId: _artState.projectId, artifactId: _artState.artifactId, count: 5, durationMin: 15 })
      if (r && r.ok) { _m4State.exam = r; _m4State.examResult = null; renderArtifactEditor(); artSetStatus(`已组模考卷：${r.paper.questions.length} 题，限时 ${r.paper.durationMin} 分钟`) }
      else toast((r && (r.message || r.error)) || '组卷失败（需先有自测题）', { kind: 'warn' })
    })
    exBtn.id = 'art-exam-btn'
    row1.appendChild(exBtn)
    wrap.appendChild(row1)
    if (plan) {
      const box = el('div', 'art-plan-box')
      box.id = 'art-plan-box'
      box.appendChild(el('div', 'art-analysis-line', `学习计划：${plan.title} · 考试日期 ${plan.examDate} · 共 ${plan.days.length} 天 · 每日 ${plan.dailyMinutes} 分钟 · 进度 ${plan.progress.done}/${plan.progress.total}（${Math.round((plan.progress.ratio || 0) * 100)}%）`))
      const rem = Array.isArray(plan.reminders) && plan.reminders[0] ? plan.reminders[0].time : ''
      if (rem) box.appendChild(el('div', 'field-tip', `每日提醒：${rem}（iCal 导出含 VALARM 提醒）`))
      for (const day of plan.days) {
        const dbox = el('div', 'art-plan-day')
        dbox.appendChild(el('div', 'art-plan-day-head', `第 ${day.index} 天 · ${day.date}（${day.weekday}）· ${day.minutes} 分钟${day.isRest ? ' · 复盘日' : ''}`))
        for (const t of day.tasks) {
          const trow = el('label', 'art-plan-task' + (t.done ? ' done' : ''))
          const chk = document.createElement('input')
          chk.type = 'checkbox'
          chk.id = 'art-plan-task-' + t.id
          chk.checked = Boolean(t.done)
          chk.addEventListener('change', async () => {
            const r = await api.modules.plan({ action: 'complete', projectId: _artState.projectId, artifactId: _artState.artifactId, taskId: t.id, done: chk.checked })
            if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`学习进度：${r.progress.done}/${r.progress.total}（${Math.round((r.progress.ratio || 0) * 100)}%）`) }
            else toast((r && (r.message || r.error)) || '更新任务失败', { kind: 'warn' })
          })
          trow.append(chk, document.createTextNode(` [${t.type}] ${t.title}（${t.minutes} 分钟）`))
          dbox.appendChild(trow)
        }
        box.appendChild(dbox)
      }
      const rRow = el('div', 'proj-toolbar')
      const repBtn = artBtn('生成周报', 'btn btn-inline', async () => {
        const r = await api.modules.plan({ action: 'report', projectId: _artState.projectId, artifactId: _artState.artifactId })
        if (r && r.ok) { _m4State.report = r; renderArtifactEditor(); artSetStatus(`周报：完成 ${r.tasksDone}/${r.tasksTotal}（${Math.round(r.completionRate * 100)}%），连续学习 ${r.streak} 天`) }
        else toast((r && (r.message || r.error)) || '周报生成失败', { kind: 'warn' })
      })
      repBtn.id = 'art-plan-report-btn'
      rRow.appendChild(repBtn)
      box.appendChild(rRow)
      wrap.appendChild(box)
    }
    if (_m4State.report) {
      const r = _m4State.report
      const box = el('div', 'art-analysis')
      box.id = 'art-plan-report'
      box.appendChild(el('div', 'art-analysis-line', `周报（${r.range.from} ~ ${r.range.to}）：完成 ${r.tasksDone}/${r.tasksTotal}（${Math.round(r.completionRate * 100)}%），学习 ${r.minutesDone} 分钟，连续学习 ${r.streak} 天`))
      for (const s of r.suggestions || []) box.appendChild(el('div', 'art-analysis-line', '建议：' + s))
      wrap.appendChild(box)
    }
    if (_m4State.weakness) {
      const w = _m4State.weakness
      const box = el('div', 'art-analysis')
      box.id = 'art-weakness-panel'
      box.appendChild(el('div', 'pane-title', `薄弱点诊断：薄弱 ${w.summary.weak} / 概念 ${w.summary.concepts} · 已掌握 ${w.summary.mastered} · 错题 ${w.summary.errors} · 平均掌握度 ${w.summary.avgMastery === null ? '—' : w.summary.avgMastery}`))
      for (const c of (w.weak || []).slice(0, 10)) box.appendChild(el('div', 'art-analysis-issue ' + (c.risk >= 0.6 ? 'high' : 'medium'), `薄弱：${c.concept} · 风险 ${c.risk} · 掌握度 ${c.mastery === null ? '未标' : c.mastery} · 错题 ${c.errors} · 测验错 ${c.quizWrong}/${c.quizTotal}`))
      for (const p of (w.confusionPairs || []).slice(0, 6)) box.appendChild(el('div', 'art-analysis-issue medium', `混淆对：${p.a} ↔ ${p.b}（${p.reason}，强度 ${p.strength}）`))
      box.appendChild(el('div', 'field-tip', `知识图谱：${w.graph.nodes.length} 个概念节点，${w.graph.edges.length} 条关系边`))
      wrap.appendChild(box)
    }
    if (_m4State.resources) {
      const rs = _m4State.resources
      const box = el('div', 'art-analysis')
      box.id = 'art-resources-panel'
      box.appendChild(el('div', 'pane-title', `资源推荐（薄弱点：${(rs.concepts || []).join('、') || '无'}）：日志片段 ${rs.counts.logSnippet} · 书章节 ${rs.counts.bookChapter} · 开放资源 ${rs.counts.openResource} · 练习题 ${rs.counts.exercise}`))
      for (const it of (rs.items || []).slice(0, 24)) {
        const label = it.kind === 'log-snippet' ? `[日志片段·${it.concept}] ${it.title}${it.sourceId ? ' · 来源 ' + it.sourceId : ''}` : it.kind === 'book-chapter' ? `[书章节·${it.concept}] ${it.title}：${it.snippet || ''}` : it.kind === 'open-resource' ? `[开放资源·${it.concept}] ${it.title}${it.url ? ' · ' + it.url : ''}` : `[练习题·${it.concept}] ${it.title}`
        box.appendChild(el('div', 'art-analysis-line', label))
      }
      if (rs.note) box.appendChild(el('div', 'field-tip', rs.note))
      wrap.appendChild(box)
    }
    if (_m4State.exam) {
      const ex = _m4State.exam
      const box = el('div', 'art-analysis')
      box.id = 'art-exam-panel'
      box.appendChild(el('div', 'pane-title', `限时模考：${ex.paper.title} · ${ex.paper.questions.length} 题 · 限时 ${ex.paper.durationMin} 分钟 · 满分 ${ex.paper.totalScore}`))
      box.appendChild(el('div', 'field-tip', ex.note || ''))
      const ans = {}
      ex.paper.questions.forEach((q, i) => {
        const card = el('div', 'art-quiz-card')
        card.appendChild(el('div', 'art-quiz-head', `${i + 1}. ${q.type} · ${q.difficulty || 'medium'} · ${q.score} 分${q.concept ? ' · ' + q.concept : ''}`))
        card.appendChild(el('div', 'art-quiz-q', q.question || ''))
        if (Array.isArray(q.options) && q.options.length) {
          const ol = el('ol', 'art-quiz-opts')
          for (const o of q.options) ol.appendChild(el('li', '', String(o)))
          card.appendChild(ol)
        }
        const inp = document.createElement('textarea')
        inp.className = 'proj-desc art-quiz-input'
        inp.rows = 2
        inp.id = 'art-exam-input-' + q.id
        inp.placeholder = '输入答案…'
        inp.addEventListener('input', () => { ans[q.id] = inp.value })
        card.appendChild(inp)
        box.appendChild(card)
      })
      const sub = artBtn('交卷（计时评分）', 'btn primary', async () => {
        const timeSpentSec = Math.max(0, Math.round((Date.now() - ex.paper.startedAt) / 1000))
        const r = await api.modules.quiz({ action: 'grade', projectId: _artState.projectId, artifactId: _artState.artifactId, quiz: ex.paper.questions, answers: ans, timeSpentSec })
        if (r && r.ok) { _m4State.examResult = r; renderArtifactEditor(); artSetStatus(`模考交卷：${r.correct}/${r.total}（${Math.round((r.score || 0) * 100)}%），用时 ${timeSpentSec} 秒`) }
        else toast((r && (r.message || r.error)) || '交卷失败', { kind: 'warn' })
      })
      sub.id = 'art-exam-submit'
      box.appendChild(sub)
      if (_m4State.examResult) {
        const er = _m4State.examResult
        box.appendChild(el('div', 'art-analysis-line', `模考结果：答对 ${er.correct}/${er.total}，得分 ${Math.round((er.score || 0) * 100)}%，用时 ${er.timeSpentSec || 0} 秒；错题 ${er.wrong.length} 道已进入错题本`))
      }
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM4CoursewarePanel(art) {
    const doc = art.doc || {}
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-courseware-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '课件工具'))
    const row1 = el('div', 'proj-toolbar')
    const lvlSel = mSelect('art-cw-level', '版本层次', [['basic', '基础版'], ['standard', '标准版'], ['advanced', '提高版']], (doc.variant && doc.variant.level) || 'standard')
    const stageSel = mSelect('art-cw-stage', '学段', [['primary', '小学'], ['middle', '初中'], ['high', '高中'], ['university', '大学']], (doc.variant && doc.variant.stage) || 'middle')
    const biWrap = document.createElement('label')
    biWrap.className = 'field-tip'
    const biChk = document.createElement('input')
    biChk.type = 'checkbox'
    biChk.id = 'art-cw-bilingual'
    biChk.checked = Boolean(doc.variant && doc.variant.bilingual)
    biWrap.append(biChk, document.createTextNode(' 双语'))
    row1.append(lvlSel, stageSel, biWrap)
    const varBtn = artBtn('生成多版本', 'btn', async () => {
      artSetStatus('正在生成多版本课件…')
      const r = await api.modules.coursewareOp({ action: 'variant', projectId: _artState.projectId, artifactId: _artState.artifactId, level: lvlSel.value, stage: stageSel.value, bilingual: biChk.checked })
      if (r && r.ok) { _m4State.cwVariant = r; artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`已生成多版本：${r.variant.label}${r.aiUsed ? '（双语 AI）' : ''}${r.note ? ' · ' + r.note : ''}`) }
      else { artSetStatus('生成多版本失败'); toast((r && (r.message || r.error)) || '生成失败', { kind: 'warn' }) }
    })
    varBtn.id = 'art-cw-variant'
    row1.appendChild(varBtn)
    wrap.appendChild(row1)
    const row2 = el('div', 'proj-toolbar')
    const dBtn = artBtn('教学设计完整度', 'btn btn-inline', async () => {
      const r = await api.modules.coursewareOp({ action: 'designCheck', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.cwDesign = r.design; _m4State.cwA11y = r.accessibility; renderArtifactEditor(); artSetStatus(`教学设计完整度 ${Math.round(r.design.completeness * 100)}%（${r.design.checks.filter((c) => c.passed).length}/${r.design.checks.length}）；无障碍 ${Math.round(r.accessibility.score * 100)}%`) }
      else toast((r && (r.message || r.error)) || '检查失败', { kind: 'warn' })
    })
    dBtn.id = 'art-cw-design-btn'
    row2.appendChild(dBtn)
    const aBtn = artBtn('无障碍检查', 'btn btn-inline', async () => {
      const r = await api.modules.coursewareOp({ action: 'a11y', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.cwA11y = r; renderArtifactEditor(); artSetStatus(`无障碍检查 ${Math.round(r.score * 100)}%（${r.checks.filter((c) => c.passed).length}/${r.checks.length}）`) }
      else toast((r && (r.message || r.error)) || '检查失败', { kind: 'warn' })
    })
    aBtn.id = 'art-cw-a11y-btn'
    row2.appendChild(aBtn)
    const hcBtn = artBtn('切换高对比度', 'btn btn-inline', async () => {
      const cur = doc.accessibility && doc.accessibility.highContrast
      await artOp(() => api.modules.coursewareOp({ action: 'setAccessibility', projectId: _artState.projectId, artifactId: _artState.artifactId, patch: { highContrast: !cur } }), !cur ? '已开启高对比度' : '已关闭高对比度')
    })
    hcBtn.id = 'art-cw-hc'
    row2.appendChild(hcBtn)
    const dysBtn = artBtn('切换读写障碍字体', 'btn btn-inline', async () => {
      const cur = doc.accessibility && doc.accessibility.dyslexiaFont
      await artOp(() => api.modules.coursewareOp({ action: 'setAccessibility', projectId: _artState.projectId, artifactId: _artState.artifactId, patch: { dyslexiaFont: !cur } }), !cur ? '已启用读写障碍友好字体' : '已关闭读写障碍友好字体')
    })
    dysBtn.id = 'art-cw-dyslexia'
    row2.appendChild(dysBtn)
    const bigBtn = artBtn('放大字号', 'btn btn-inline', async () => {
      const cur = Number(doc.accessibility && doc.accessibility.fontScale) || 1
      await artOp(() => api.modules.coursewareOp({ action: 'setAccessibility', projectId: _artState.projectId, artifactId: _artState.artifactId, patch: { fontScale: Math.min(2, Math.round((cur + 0.1) * 10) / 10) } }), '已放大字号')
    })
    bigBtn.id = 'art-cw-font-up'
    row2.appendChild(bigBtn)
    wrap.appendChild(row2)
    if (_m4State.cwVariant) wrap.appendChild(el('div', 'art-analysis-line', `当前版本：${_m4State.cwVariant.variant.label}${_m4State.cwVariant.note ? ' · ' + _m4State.cwVariant.note : ''}`))
    if (_m4State.cwDesign) {
      const d = _m4State.cwDesign
      const box = el('div', 'art-analysis')
      box.id = 'art-cw-design-result'
      box.appendChild(el('div', 'pane-title', `教学设计完整度 ${Math.round(d.completeness * 100)}%（${d.checks.filter((c) => c.passed).length}/${d.checks.length}）`))
      for (const c of d.checks) box.appendChild(el('div', 'art-analysis-issue ' + (c.passed ? 'low' : 'medium'), `${c.passed ? '通过' : '缺失'} · ${c.label}：${c.detail}`))
      if (d.missing.length) box.appendChild(el('div', 'field-tip', '待补全：' + d.missing.join('、')))
      wrap.appendChild(box)
    }
    if (_m4State.cwA11y) {
      const a = _m4State.cwA11y
      const box = el('div', 'art-analysis')
      box.id = 'art-cw-a11y-result'
      box.appendChild(el('div', 'pane-title', `无障碍检查 ${Math.round(a.score * 100)}%（${a.checks.filter((c) => c.passed).length}/${a.checks.length}）`))
      for (const c of a.checks) box.appendChild(el('div', 'art-analysis-issue ' + (c.passed ? 'low' : 'medium'), `${c.passed ? '通过' : '未通过'} · ${c.label}：${c.detail}`))
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM4SlidesPanel(art) {
    const doc = art.doc || {}
    const ds = doc.designSystem && typeof doc.designSystem === 'object' ? doc.designSystem : null
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-slides-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '演示工具'))
    const row1 = el('div', 'proj-toolbar')
    const masterSel = mSelect('art-sl-master', '母版', [['academic-clean', '学术简约'], ['dark-tech', '深色科技'], ['vivid-pitch', '路演活力'], ['academic-warm', '学术暖色']], (ds && ds.masterId) || 'academic-clean')
    const targetIn = mInput('art-sl-target-minutes', '目标分钟', ds && ds.timing ? String(ds.timing.targetMinutes) : '15', 'number')
    row1.append(masterSel, targetIn)
    const dsBtn = artBtn('应用设计系统', 'btn', async () => {
      await artOp(() => api.modules.slidesOp({ action: 'design', projectId: _artState.projectId, artifactId: _artState.artifactId, masterId: masterSel.value, targetMinutes: Number(targetIn.value) || 15 }), '已应用设计系统（母版/栅格/页脚/逐页时间估计）')
    })
    dsBtn.id = 'art-sl-design-btn'
    row1.appendChild(dsBtn)
    const rehBtn = artBtn('排练反馈', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'rehearsal', projectId: _artState.projectId, artifactId: _artState.artifactId, targetMinutes: Number(targetIn.value) || 15 })
      if (r && r.ok) { _m4State.slRehearsal = r; renderArtifactEditor(); artSetStatus(`排练反馈：估计 ${r.totalMinutes} 分钟 / 目标 ${r.targetMinutes} 分钟，得分 ${Math.round(r.score * 100)}%`) }
      else toast((r && (r.message || r.error)) || '排练反馈失败', { kind: 'warn' })
    })
    rehBtn.id = 'art-sl-rehearsal-btn'
    row1.appendChild(rehBtn)
    wrap.appendChild(row1)
    const row2 = el('div', 'proj-toolbar')
    const qaBtn = artBtn('答辩问题预测', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'qa', projectId: _artState.projectId, artifactId: _artState.artifactId, count: 6 })
      if (r && r.ok) { _m4State.slQa = r; artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`已生成 ${r.questions.length} 个答辩预测问题（${r.aiUsed ? '在线 AI' : '离线启发式·标推断'}）`) }
      else toast((r && (r.message || r.error)) || '预测失败', { kind: 'warn' })
    })
    qaBtn.id = 'art-sl-qa-btn'
    row2.appendChild(qaBtn)
    const scriptBtn = artBtn('生成讲稿', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'script', projectId: _artState.projectId, artifactId: _artState.artifactId, targetMinutes: Number(targetIn.value) || 15 })
      if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`讲稿已更新 ${r.updated || 0} 页（${r.aiUsed ? '在线 AI' : '离线草稿·未使用 AI'}）${r.note ? ' · ' + r.note : ''}`) }
      else toast((r && (r.message || r.error)) || '生成讲稿失败', { kind: 'warn' })
    })
    scriptBtn.id = 'art-sl-script-btn'
    row2.appendChild(scriptBtn)
    const audSel = mSelect('art-sl-audience', '听众', [['student', '学生'], ['teacher', '教师/同行'], ['academic', '学术评委'], ['industry', '行业/企业'], ['executive', '管理层']], 'academic')
    row2.appendChild(audSel)
    const audBtn = artBtn('按听众调整', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'audience', projectId: _artState.projectId, artifactId: _artState.artifactId, audience: audSel.value })
      if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`已按听众调整：${r.note || ''}`) }
      else toast((r && (r.message || r.error)) || '调整失败', { kind: 'warn' })
    })
    audBtn.id = 'art-sl-audience-btn'
    row2.appendChild(audBtn)
    const biBtn = artBtn('双语对照', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'bilingual', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { if (r.aiUsed) { artApplyResponse(r); await reloadArtifactEditor() } artSetStatus(`双语：${r.note || ''}`) }
      else toast((r && (r.message || r.error)) || '双语生成失败', { kind: 'warn' })
    })
    biBtn.id = 'art-sl-bilingual-btn'
    row2.appendChild(biBtn)
    wrap.appendChild(row2)
    const row3 = el('div', 'proj-toolbar')
    const upBtn = artBtn('从上游产物生成新演示', 'btn btn-inline', async () => {
      artSetStatus('正在查找上游产物…')
      const pr = await api.projects.get({ id: _artState.projectId })
      const arts = pr && pr.ok && pr.project && Array.isArray(pr.project.artifacts) ? pr.project.artifacts : []
      const pick = arts.find((a) => ['outline', 'summary', 'courseware', 'research', 'paper'].includes(a.module) && a.artifactId !== _artState.artifactId)
      if (!pick) { toast('项目里还没有导图 / 总结等上游产物', { kind: 'warn' }); artSetStatus('没有可用于联动的上游产物'); return }
      artSetStatus(`正在从「${pick.title || pick.module}」生成演示文稿（在线 AI）…`)
      const r = await api.modules.slidesOp({ action: 'fromUpstream', projectId: _artState.projectId, upstreamArtifactId: pick.artifactId, title: (pick.title || '演示') + '·演示' })
      if (r && r.ok) { toast('已从上游产物生成演示文稿'); await openArtifactEditor(_artState.projectId, r.artifactId); artSetStatus(`已联动生成演示文稿（上游：${pick.module} v${r.upstream ? r.upstream.version : ''}）`) }
      else { artSetStatus('联动生成失败：' + ((r && (r.message || r.error)) || '')); toast((r && (r.message || r.error)) || '联动生成失败（需在线 AI）', { kind: 'warn' }) }
    })
    upBtn.id = 'art-sl-from-upstream'
    row3.appendChild(upBtn)
    const upStatBtn = artBtn('上游同步检查', 'btn btn-inline', async () => {
      const r = await api.modules.slidesOp({ action: 'upstreamStatus', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.slCheck = r; renderArtifactEditor(); artSetStatus(r.hasUpstream ? (r.stale ? '上游产物已更新：演示文稿「需更新」' : '上游产物未变化') : '未关联上游产物') }
      else toast((r && (r.message || r.error)) || '检查失败', { kind: 'warn' })
    })
    upStatBtn.id = 'art-sl-upstream-btn'
    row3.appendChild(upStatBtn)
    wrap.appendChild(row3)
    if (ds) wrap.appendChild(el('div', 'art-analysis-line', `设计系统：母版 ${ds.masterName || ds.masterId} · 配色 ${ds.palette} · 字体 ${ds.fonts ? ds.fonts.title + '/' + ds.fonts.body : ''} · 栅格 ${ds.grid ? ds.grid.cols + '×' + ds.grid.rows : ''} · 页脚 ${ds.footer || '—'} · 逐页时间合计 ${ds.timing ? ds.timing.total : 0} 分钟（目标 ${ds.timing ? ds.timing.targetMinutes : '—'}）`))
    if (doc.upstream) wrap.appendChild(el('div', 'art-analysis-line', `上游联动：${doc.upstream.module} 「${doc.upstream.title}」v${doc.upstream.version}${_m4State.slCheck && _m4State.slCheck.stale ? ' · 需更新（上游已变化）' : ''}`))
    if (_m4State.slRehearsal) {
      const r = _m4State.slRehearsal
      const box = el('div', 'art-analysis')
      box.id = 'art-sl-rehearsal-result'
      box.appendChild(el('div', 'pane-title', `排练反馈：得分 ${Math.round(r.score * 100)}% · 估计 ${r.totalMinutes} 分钟 / 目标 ${r.targetMinutes} 分钟 · 缺讲稿 ${r.notesMissing} 页 · 语速过快 ${r.tooDense} 页 · 文字过多 ${r.overBody} 页`))
      for (const s of r.suggestions || []) box.appendChild(el('div', 'art-analysis-line', '建议：' + s))
      wrap.appendChild(box)
    }
    if (_m4State.slQa || (Array.isArray(doc.qa) && doc.qa.length)) {
      const qs = _m4State.slQa ? _m4State.slQa.questions : doc.qa
      const box = el('div', 'art-analysis')
      box.id = 'art-sl-qa-result'
      box.appendChild(el('div', 'pane-title', `答辩问题预测（${qs.length} 条${_m4State.slQa && !_m4State.slQa.aiUsed ? ' · 离线启发式，均为推断' : ''}）`))
      for (const q of qs.slice(0, 12)) box.appendChild(el('div', 'art-analysis-issue ' + (q.basis === 'source' && q.verified ? 'low' : 'medium'), `[${q.basis === 'source' && q.verified ? '页面依据' : '推断'}] ${q.question}${q.answerHint ? ' → ' + q.answerHint : ''}`))
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM4ResearchPanel(art) {
    const doc = art.doc || {}
    const lit = doc.literature && typeof doc.literature === 'object' ? doc.literature : {}
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-research-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '研究工具'))
    const row1 = el('div', 'proj-toolbar')
    const tplSel = mSelect('art-res-design-template', '研究设计模板', [['course-survey', '课程调研'], ['experiment', '实验研究'], ['case-study', '案例研究'], ['literature-review', '文献综述'], ['action-research', '行动研究']], (doc.design && doc.design.template) || 'course-survey')
    const fwSel = mSelect('art-res-framework', '框架', [['PICO', 'PICO'], ['FINER', 'FINER']], (doc.design && doc.design.framework) || 'PICO')
    const topicIn = mInput('art-res-topic', '研究选题', (doc.design && doc.design.topic) || art.title || '')
    row1.append(tplSel, fwSel, topicIn)
    const dBtn = artBtn('生成研究设计', 'btn', async () => {
      const r = await api.modules.researchOp({ action: 'design', projectId: _artState.projectId, artifactId: _artState.artifactId, topic: topicIn.value.trim(), researchTemplate: tplSel.value, framework: fwSel.value })
      if (r && r.ok) { _m4State.rDesign = r.design; artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`研究设计已生成：${r.design.framework} · ${r.design.templateName} · 问题 ${r.design.questions.length} 条 · 假设 ${r.design.hypotheses.length} 条`) }
      else { artSetStatus('研究设计失败'); toast((r && (r.message || r.error)) || '生成失败', { kind: 'warn' }) }
    })
    dBtn.id = 'art-res-design-btn'
    row1.appendChild(dBtn)
    wrap.appendChild(row1)
    if (_m4State.rDesign || doc.design) {
      const d = _m4State.rDesign || doc.design
      const box = el('div', 'art-analysis')
      box.id = 'art-res-design-result'
      box.appendChild(el('div', 'art-analysis-line', `研究设计：选题「${d.topic}」· 模板 ${d.templateName} · 框架 ${d.framework} · PICO 完整度 ${Math.round((d.completeness && d.completeness.pico) || 0)}%`))
      box.appendChild(el('div', 'art-analysis-line', `研究问题：${(d.questions || []).join('；')}`))
      box.appendChild(el('div', 'art-analysis-line', `研究假设：${(d.hypotheses || []).map((h) => `${h.type === 'null' ? '零假设' : '备择假设'}：${h.text}`).join('；')}`))
      box.appendChild(el('div', 'art-analysis-line', `方法论：${d.methodology ? d.methodology.design + ' · 抽样 ' + d.methodology.sampling : ''}`))
      box.appendChild(el('div', 'art-analysis-line', `数据计划：${d.dataPlan ? d.dataPlan.sources.join('、') : ''}；伦理：${d.ethics ? d.ethics.consent + '；' + d.ethics.anonymity : ''}`))
      wrap.appendChild(box)
    }
    const row2 = el('div', 'proj-toolbar')
    const qIn = mInput('art-res-lit-query', '文献检索关键词（OpenAlex/Crossref/S2/DOAJ/arXiv/PubMed）', lit.query || '')
    row2.appendChild(qIn)
    const litBtn = artBtn('检索文献', 'btn', async () => {
      const q = qIn.value.trim()
      if (!q) { toast('请输入文献检索关键词', { kind: 'warn' }); return }
      artSetStatus('正在检索公开学术 API（不爬 Google Scholar）…')
      const r = await api.modules.researchOp({ action: 'literatureSearch', projectId: _artState.projectId, artifactId: _artState.artifactId, query: q, limit: 8 })
      if (r && r.ok) { _m4State.rLit = r; artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`文献检索完成：${r.total} 篇；成功源 ${Object.entries(r.perSource || {}).filter(([, v]) => v && v.ok).map(([k, v]) => k + '(' + v.count + ')').join('、') || '无'}${r.warnings && r.warnings.length ? ' · 警告 ' + r.warnings.length + ' 条' : ''}`) }
      else { artSetStatus('文献检索失败'); toast((r && (r.message || r.error)) || '检索失败', { kind: 'warn' }) }
    })
    litBtn.id = 'art-res-lit-search'
    row2.appendChild(litBtn)
    const kwIn = mInput('art-res-lit-keywords', 'PRISMA 纳入关键词（逗号分隔，可空）', '')
    row2.appendChild(kwIn)
    wrap.appendChild(row2)
    const records = Array.isArray(lit.records) ? lit.records : []
    if (records.length) {
      const line = el('div', 'field-tip', `已存文献 ${records.length} 篇${lit.warnings && lit.warnings.length ? ' · 警告：' + lit.warnings.map((w) => w.source + ':' + w.error).join('；') : ''}`)
      line.id = 'art-res-lit-summary'
      wrap.appendChild(line)
      const list = el('div', 'art-analysis')
      list.id = 'art-res-lit-result'
      for (const r of records.slice(0, 10)) list.appendChild(el('div', 'art-analysis-line', `[${r.source}${r.year ? ' · ' + r.year : ''}${r.doi ? ' · DOI ' + r.doi : ''}] ${r.title}${r.quality ? ' · 质量 ' + r.quality.tierLabel + ' ' + r.quality.score : ''}${r.isRetracted ? ' · 已撤稿' : ''}`))
      wrap.appendChild(list)
    }
    const row3 = el('div', 'proj-toolbar')
    const ops = [
      ['prisma', 'art-res-prisma-btn', 'PRISMA 筛选', 'rPrisma'],
      ['evidenceMatrix', 'art-res-matrix-btn', '证据矩阵', 'rMatrix'],
      ['synthesize', 'art-res-themes-btn', '主题综合', 'rThemes'],
      ['gaps', 'art-res-gaps-btn', '研究空白', 'rGaps'],
      ['network', 'art-res-network-btn', '引用网络/时间线', 'rNetwork'],
      ['retraction', 'art-res-retract-btn', '撤稿检查', 'rRetract'],
    ]
    for (const [action, id, text, key] of ops) {
      const b = artBtn(text, 'btn btn-inline', async () => {
        const payload = { action, projectId: _artState.projectId, artifactId: _artState.artifactId }
        if (action === 'prisma') payload.criteria = { keywords: kwIn.value.split(/[,，、\s]+/).filter(Boolean) }
        if (action === 'gaps') payload.now = Date.now()
        artSetStatus('正在执行：' + text + '…')
        const r = await api.modules.researchOp(payload)
        if (r && r.ok) {
          _m4State[key] = r
          if (r.version) artApplyResponse(r)
          await reloadArtifactEditor()
          if (action === 'prisma') artSetStatus(`PRISMA：识别 ${r.prisma.counts.identified} · 筛选 ${r.prisma.counts.screened} · 排除 ${r.prisma.counts.excluded} · 纳入 ${r.prisma.counts.included}`)
          else if (action === 'evidenceMatrix') artSetStatus(`证据矩阵：${r.matrix.total} 行（待核实字段 ${r.matrix.pendingFields} 处）`)
          else if (action === 'synthesize') artSetStatus(`主题综合：${r.synthesis.themes.length} 个主题`)
          else if (action === 'gaps') artSetStatus(`研究空白：${r.gaps.length} 项（冲突证据 ${(r.conflicts || []).length} 组）`)
          else if (action === 'network') artSetStatus(`引用网络：节点 ${r.network.nodes.length} · 边 ${r.network.edges.length} · 时间线 ${r.network.timeline.length} 年`)
          else artSetStatus(`撤稿检查：${r.retraction.summary.retracted} 篇撤稿 / 共 ${r.retraction.summary.total} 篇`)
        } else { artSetStatus(text + ' 失败'); toast((r && (r.message || r.error)) || '失败', { kind: 'warn' }) }
      })
      b.id = id
      row3.appendChild(b)
    }
    wrap.appendChild(row3)
    if (_m4State.rPrisma) wrap.appendChild(el('div', 'art-analysis-line', `PRISMA 结果：${(_m4State.rPrisma.prisma.flow || []).map((f) => `${f.label} ${f.count}`).join(' → ')}；排除原因：${(_m4State.rPrisma.prisma.excluded || []).slice(0, 5).map((e) => e.title.slice(0, 16) + '(' + e.reason + ')').join('、') || '无'}`))
    if (_m4State.rMatrix) {
      const box = el('div', 'art-analysis'); box.id = 'art-res-matrix-result'
      box.appendChild(el('div', 'pane-title', `证据矩阵（${_m4State.rMatrix.matrix.total} 行）`))
      for (const row of _m4State.rMatrix.matrix.rows.slice(0, 8)) box.appendChild(el('div', 'art-analysis-line', `[${row.stance}] ${row.title.slice(0, 50)}｜方法 ${row.method}｜样本 ${row.sample}｜结论 ${row.conclusion.slice(0, 60)}｜局限 ${row.limitations.slice(0, 40)}`))
      wrap.appendChild(box)
    }
    if (_m4State.rThemes) wrap.appendChild(el('div', 'art-analysis-line', `主题综合：${_m4State.rThemes.synthesis.themes.map((t) => `${t.theme}(${t.count})`).join('、')}`))
    if (_m4State.rGaps) {
      const box = el('div', 'art-analysis'); box.id = 'art-res-gaps-result'
      box.appendChild(el('div', 'pane-title', `研究空白（${_m4State.rGaps.gaps.length} 项）`))
      for (const g of _m4State.rGaps.gaps) box.appendChild(el('div', 'art-analysis-issue ' + (g.type === 'conflict' ? 'high' : 'medium'), `[${g.label}] ${g.detail}`))
      for (const c of (_m4State.rGaps.conflicts || []).slice(0, 4)) box.appendChild(el('div', 'art-analysis-line', `冲突证据并列：${c.a.slice(0, 30)} ↔ ${c.b.slice(0, 30)}（${c.reason}）`))
      wrap.appendChild(box)
    }
    if (_m4State.rNetwork) wrap.appendChild(el('div', 'art-analysis-line', `引用网络：节点 ${_m4State.rNetwork.network.nodes.length} · 边 ${_m4State.rNetwork.network.edges.length} · 时间线 ${_m4State.rNetwork.network.timeline.map((t) => t.year + ':' + t.count).join(' ')}`))
    if (_m4State.rRetract) wrap.appendChild(el('div', 'art-analysis-line' + (_m4State.rRetract.retraction.summary.retracted ? ' warn' : ''), `撤稿检查：撤稿 ${_m4State.rRetract.retraction.summary.retracted} · 未发现 ${_m4State.rRetract.retraction.summary.clear} · 未检查 ${_m4State.rRetract.retraction.summary.unchecked} · 无 DOI ${_m4State.rRetract.retraction.summary.noDoi}`))
    const row4 = el('div', 'proj-toolbar')
    const styleSel = mSelect('art-res-cite-style', '引用风格', [['GB/T 7714-2015', 'GB/T 7714-2015'], ['APA', 'APA'], ['MLA', 'MLA'], ['IEEE', 'IEEE']], 'GB/T 7714-2015')
    row4.appendChild(styleSel)
    const citeBtn = artBtn('引用格式化', 'btn btn-inline', async () => {
      const r = await api.modules.researchOp({ action: 'formatBibliography', projectId: _artState.projectId, artifactId: _artState.artifactId, style: styleSel.value })
      if (r && r.ok) { _m4State.rCite = r; renderArtifactEditor(); artSetStatus(`引用格式化（${r.style}）：${r.count} 条`) }
      else toast((r && (r.message || r.error)) || '格式化失败', { kind: 'warn' })
    })
    citeBtn.id = 'art-res-cite-btn'
    row4.appendChild(citeBtn)
    wrap.appendChild(row4)
    if (_m4State.rCite) {
      const box = el('div', 'art-analysis'); box.id = 'art-res-cite-result'
      box.appendChild(el('div', 'pane-title', `参考文献格式化（${_m4State.rCite.style}，${_m4State.rCite.count} 条）`))
      for (const e of _m4State.rCite.entries.slice(0, 10)) box.appendChild(el('div', 'art-analysis-line', e))
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM4PaperPanel(art) {
    const doc = art.doc || {}
    const wrap = el('div', 'art-m4-panel')
    wrap.id = 'art-paper-panel'
    wrap.appendChild(el('h3', 'ui-section-title', '论文写作工具'))
    const row1 = el('div', 'proj-toolbar')
    const simpleOps = [
      ['argument', 'art-paper-arg-btn', '论证地图检查', 'pArg'],
      ['fallacies', 'art-paper-fall-btn', '逻辑谬误检查', 'pFall'],
      ['reverseOutline', 'art-paper-outline-btn', '反向大纲', 'pOutline'],
      ['writing', 'art-paper-writing-btn', '写作检查', 'pWriting'],
      ['rubric', 'art-paper-rubric-btn', '评分表评分', 'p评分表'],
      ['annotate', 'art-paper-annot-btn', '逐段批注', 'pAnnot'],
      ['similarity', 'art-paper-sim-btn', '文字重复度检查', 'pSim'],
      ['aiStyle', 'art-paper-ai-btn', '表达自然度检测', 'pAiStyle'],
      ['linkEvidence', 'art-paper-link-btn', '联动素材证据', 'pLink'],
    ]
    for (const [action, id, text, key] of simpleOps) {
      const b = artBtn(text, 'btn btn-inline', async () => {
        artSetStatus('正在执行：' + text + '…')
        const r = await api.modules.paperOp({ action, projectId: _artState.projectId, artifactId: _artState.artifactId })
        if (r && r.ok) {
          _m4State[key] = r
          if (r.version) artApplyResponse(r)
          await reloadArtifactEditor()
          if (action === 'argument') artSetStatus(`论证地图：${r.arguments.length} 条 · 完整度 ${Math.round(r.completeness * 100)}% · 问题 ${r.issues.length} 处`)
          else if (action === 'fallacies') artSetStatus(`逻辑谬误检查：发现 ${r.count} 处疑似谬误（检查 ${r.checkedSentences} 句）`)
          else if (action === 'reverseOutline') artSetStatus(`反向大纲：${r.sectionCount} 个章节`)
          else if (action === 'writing') artSetStatus(`写作检查：得分 ${Math.round(r.score * 100)}% · 主题句薄弱 ${r.topicSentence.weak} · 口语化 ${r.tone.colloquialHits}`)
          else if (action === 'rubric') artSetStatus(`评分表评分：${r.total}（${r.level}）`)
          else if (action === 'annotate') artSetStatus(`逐段批注：${r.annotations.length} 段 / ${r.totalComments} 条建议`)
          else if (action === 'similarity') artSetStatus(`文字重复度检查：${r.riskLabel} · 最大相似度 ${Math.round(r.maxSimilarity * 100)}% · 内部重复率 ${Math.round(r.selfSimilarity * 100)}%`)
          else if (action === 'aiStyle') artSetStatus(`表达自然度检查：AI 味 ${Math.round(r.aiFlavorScore * 100)}% · 口语化 ${Math.round(r.colloquialScore * 100)}% · 模板化 ${Math.round(r.templateScore * 100)}%`)
          else artSetStatus(`引用素材建议：候选证据 ${r.poolSize} 条 · 建议 ${r.suggestions.length} 段`)
        } else { artSetStatus(text + ' 失败'); toast((r && (r.message || r.error)) || '失败', { kind: 'warn' }) }
      })
      b.id = id
      row1.appendChild(b)
    }
    wrap.appendChild(row1)
    const row2 = el('div', 'proj-toolbar')
    const refs = Array.isArray(doc.references) ? doc.references : []
    const refSel = mSelect('art-paper-cite-ref', '插入引用的文献', refs.map((r, i) => [String(r.id || ('ref' + (i + 1))), `[${i + 1}] ${String(r.title || r.id || '').slice(0, 28)}`]), refs[0] ? String(refs[0].id || 'ref1') : '')
    row2.appendChild(refSel)
    const citeBtn = artBtn('插入引用', 'btn btn-inline', async () => {
      const r = await api.modules.paperOp({ action: 'insertCitation', projectId: _artState.projectId, artifactId: _artState.artifactId, refId: refSel.value })
      if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`已插入引用 ${r.marker || ''}（${r.changed ? '新版本' : '已存在'}）`) }
      else toast((r && (r.message || r.error)) || '插入失败', { kind: 'warn' })
    })
    citeBtn.id = 'art-paper-cite-btn'
    row2.appendChild(citeBtn)
    const ccBtn = artBtn('参考文献检查', 'btn btn-inline', async () => {
      const r = await api.modules.paperOp({ action: 'citationCheck', projectId: _artState.projectId, artifactId: _artState.artifactId })
      if (r && r.ok) { _m4State.pCiteCheck = r; artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(`参考文献检查：覆盖 ${Math.round(r.coverage * 100)}% · 未引用 ${r.uncited.length} 条 · 无法解析 ${r.unresolved.length} 处`) }
      else toast((r && (r.message || r.error)) || '核对失败', { kind: 'warn' })
    })
    ccBtn.id = 'art-paper-citecheck-btn'
    row2.appendChild(ccBtn)
    const tplBtn = artBtn('插入方法/数据/伦理/局限模板', 'btn btn-inline', async () => {
      const r = await api.modules.paperOp({ action: 'templates', projectId: _artState.projectId, artifactId: _artState.artifactId, which: ['method', 'data', 'ethics', 'limitation'] })
      if (r && r.ok) { artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(r.added.length ? `已插入模板章节：${r.added.join('、')}` : '方法/数据/伦理/局限章节已存在') }
      else toast((r && (r.message || r.error)) || '插入失败', { kind: 'warn' })
    })
    tplBtn.id = 'art-paper-tpl-btn'
    row2.appendChild(tplBtn)
    const pmSel = mSelect('art-paper-polish-mode', '处理方式', [['polish', '润色'], ['translate', '翻译']], 'polish')
    const plSel = mSelect('art-paper-polish-lang', '语言', [['zh', '中文'], ['en', '英文']], 'zh')
    const pBtn = artBtn('润色/翻译', 'btn btn-inline', async () => {
      artSetStatus('正在润色/翻译（在线 AI）…')
      const r = await api.modules.paperOp({ action: 'polish', projectId: _artState.projectId, artifactId: _artState.artifactId, mode: pmSel.value, lang: plSel.value })
      if (r && r.ok) { if (r.version) artApplyResponse(r); await reloadArtifactEditor(); artSetStatus(r.updated ? `已处理 ${r.updated} 段（${r.note || ''}）` : '内容无变化') }
      else { artSetStatus('润色/翻译失败：' + ((r && (r.message || r.error)) || '')); toast((r && (r.message || r.error)) || '失败', { kind: 'warn' }) }
    })
    pBtn.id = 'art-paper-polish-btn'
    row2.append(pmSel, plSel, pBtn)
    wrap.appendChild(row2)
    if (_m4State.pArg) {
      const a = _m4State.pArg
      const box = el('div', 'art-analysis'); box.id = 'art-paper-arg-result'
      box.appendChild(el('div', 'pane-title', `论证地图：${a.arguments.length} 条 · 完整度 ${Math.round(a.completeness * 100)}%`))
      for (const it of a.issues.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue medium', `[${it.type}] ${it.message}${it.fixHint ? ' — ' + it.fixHint : ''}`))
      wrap.appendChild(box)
    }
    if (_m4State.pFall) {
      const box = el('div', 'art-analysis'); box.id = 'art-paper-fall-result'
      box.appendChild(el('div', 'pane-title', `逻辑谬误检查：${_m4State.pFall.count} 处疑似`))
      for (const h of _m4State.pFall.hits.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue medium', `[${h.label}] ${h.quote} — ${h.suggestion}`))
      wrap.appendChild(box)
    }
    if (_m4State.pOutline) {
      const box = el('div', 'art-analysis'); box.id = 'art-paper-outline-result'
      box.appendChild(el('div', 'pane-title', `反向大纲（${_m4State.pOutline.sectionCount} 章）`))
      for (const s of _m4State.pOutline.sections) box.appendChild(el('div', 'art-analysis-line', `${s.title}（${s.role}）· ${s.paragraphs} 段：${s.topicSentences.map((t) => t.text.slice(0, 36)).join(' / ') || '无'}${s.flags.length ? ' 注意：' + s.flags.join('；') : ''}`))
      wrap.appendChild(box)
    }
    if (_m4State.pWriting) {
      const w = _m4State.pWriting
      const box = el('div', 'art-analysis'); box.id = 'art-paper-writing-result'
      box.appendChild(el('div', 'pane-title', `写作检查：得分 ${Math.round(w.score * 100)}% · 平均句长 ${w.avgSentenceLen} 字 · 连贯性 ${Math.round(w.cohesion.ratio * 100)}%`))
      box.appendChild(el('div', 'art-analysis-line', `主题句薄弱 ${w.topicSentence.weak} 处 · 冗余率 ${Math.round(w.redundancy.rate * 100)}% · 口语化 ${w.tone.colloquialHits} 处 · 术语${w.terminology.consistent ? '一致' : '不一致'}`))
      for (const it of w.issues.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue low', `[${it.type}] ${it.message}`))
      wrap.appendChild(box)
    }
    if (_m4State.p评分表) {
      const r = _m4State.p评分表
      const box = el('div', 'art-analysis'); box.id = 'art-paper-rubric-result'
      box.appendChild(el('div', 'pane-title', `评分表评分：${r.total} 分（${r.level}）`))
      for (const c of r.criteria) box.appendChild(el('div', 'art-analysis-line', `${c.label} ${c.score} 分（权重 ${Math.round(c.weight * 100)}%）：${c.basis}${c.comments ? ' · ' + c.comments : ''}`))
      wrap.appendChild(box)
    }
    if (_m4State.pAnnot) {
      const box = el('div', 'art-analysis'); box.id = 'art-paper-annot-result'
      box.appendChild(el('div', 'pane-title', `逐段批注：${_m4State.pAnnot.annotations.length} 段 / ${_m4State.pAnnot.totalComments} 条建议`))
      for (const a of _m4State.pAnnot.annotations.slice(0, 10)) box.appendChild(el('div', 'art-analysis-issue low', `「${a.sectionTitle}」第 ${a.index} 段：${a.comments.map((c) => c.message).join('；')}`))
      wrap.appendChild(box)
    }
    if (_m4State.pSim) {
      const s = _m4State.pSim
      const box = el('div', 'art-analysis'); box.id = 'art-paper-sim-result'
      box.appendChild(el('div', 'pane-title', `文字重复度检查：${s.riskLabel} · 最大相似度 ${Math.round(s.maxSimilarity * 100)}% · 内部重复率 ${Math.round(s.selfSimilarity * 100)}%`))
      for (const m of (s.externalMatches || []).slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue medium', `相似 ${Math.round(m.similarity * 100)}%：${m.sentence.slice(0, 50)} ← ${m.title}`))
      box.appendChild(el('div', 'field-tip', s.note || ''))
      wrap.appendChild(box)
    }
    if (_m4State.pAiStyle) {
      const a = _m4State.pAiStyle
      const box = el('div', 'art-analysis'); box.id = 'art-paper-ai-result'
      box.appendChild(el('div', 'pane-title', `表达自然度检查：AI 味 ${Math.round(a.aiFlavorScore * 100)}% · 口语化 ${Math.round(a.colloquialScore * 100)}% · 模板化 ${Math.round(a.templateScore * 100)}%`))
      for (const h of a.hits.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue low', `[${h.label}] ${h.quote} — ${h.suggestion}`))
      wrap.appendChild(box)
    }
    if (_m4State.pLink) {
      const l = _m4State.pLink
      const box = el('div', 'art-analysis'); box.id = 'art-paper-link-result'
      box.appendChild(el('div', 'pane-title', `引用素材建议：候选证据 ${l.poolSize} 条 · 可引用段落 ${l.suggestions.length} 段`))
      for (const s of l.suggestions.slice(0, 6)) box.appendChild(el('div', 'art-analysis-line', `段落「${s.text.slice(0, 30)}…」可引用：${s.evidence.map((e) => `「${e.quote.slice(0, 40)}」(${e.module}${e.sourceId ? ' · ' + e.sourceId : ''})`).join('；')}`))
      if (l.note) box.appendChild(el('div', 'field-tip', l.note))
      wrap.appendChild(box)
    }
    if (_m4State.pCiteCheck) {
      const c = _m4State.pCiteCheck
      const box = el('div', 'art-analysis'); box.id = 'art-paper-cite-result'
      box.appendChild(el('div', 'pane-title', `参考文献检查：覆盖 ${Math.round(c.coverage * 100)}% · 正文标记 ${c.inTextCount} 处 · 未引用 ${c.uncited.length} 条 · 无法解析 ${c.unresolved.length} 处`))
      for (const u of c.uncited.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue low', `未在正文引用：${u.title}`))
      for (const u of c.unresolved.slice(0, 8)) box.appendChild(el('div', 'art-analysis-issue high', `无法解析：${u.marker}（${u.reason}）`))
      wrap.appendChild(box)
    }
    return wrap
  }

  function renderM5Panel(art) {
    if (!api || !api.collab || !api.m5) return null
    const wrap = el('details', 'art-m4-panel adv-details')
    wrap.id = 'm5-panel'
    wrap.appendChild(el('summary', '', '更多工具（高级）：批注反馈与扩展工具'))
    const body = el('div', 'adv-details-body')

    const row = el('div', 'proj-toolbar')
    const result = el('div', 'art-analysis')
    result.id = 'm5-result'
    const setResult = (title, text, html) => {
      result.textContent = ''
      result.appendChild(el('div', 'pane-title', title))
      if (text) result.appendChild(el('div', 'art-analysis-line', text))
      if (html) { const box = document.createElement('div'); box.innerHTML = html; result.appendChild(box) }
      const st = document.getElementById('art-status')
      if (st) st.textContent = title
      else { _artState.lastStatus = title }
    }
    const btn = (id, text, fn, cls) => { const b = artBtn(text, cls || 'btn btn-inline', fn); b.id = id; row.appendChild(b); return b }
    // 协作评论
    const cIn = document.createElement('input'); cIn.className = 'proj-input'; cIn.id = 'm5-comment-input'; cIn.placeholder = '批注与反馈（如：教师审阅意见）'
    row.appendChild(cIn)
    btn('m5-comment-add', '添加反馈', async () => {
      const r = await api.collab.comments.add({ artifactId: _artState.artifactId, text: cIn.value, role: 'teacher', author: 'reviewer' })
      if (r && r.ok) { cIn.value = ''; setResult('反馈已添加', `当前反馈 ${r.comments.length} 条：` + r.comments.map((c) => c.text).join('；')) }
      else toast((r && (r.message || r.error)) || '反馈失败', { kind: 'warn' })
    })
    btn('m5-comment-list', '查看反馈', async () => {
      const r = await api.collab.comments.list({ artifactId: _artState.artifactId })
      if (r && r.ok) setResult(`批注与反馈（${r.comments.length} 条）`, r.comments.map((c) => `[${c.resolved ? '已解决' : '待处理'}] ${c.text}`).join('；') || '暂无反馈')
    })
    if (art.module === 'courseware') {
      btn('m5-cw-unit', '生成单元计划', async () => {
        const r = await api.m5.coursewareUnit({ projectId: _artState.projectId, artifactId: _artState.artifactId, title: art.title, weeks: 4 })
        if (r && r.ok) { artApplyResponse(r); setResult(`单元计划：${r.unitPlan.weeks.length} 周 / ${r.unitPlan.totalLessons} 课时 / ${r.unitPlan.totalMinutes} 分钟`, r.unitPlan.courseMap.map((w) => `第${w.week}周 ${w.topic}(${w.lessonCount}课时)`).join('；')) }
        else toast((r && (r.message || r.error)) || '单元计划失败', { kind: 'warn' })
      })
      btn('m5-cw-visual', '视觉资产版权检查', async () => {
        const r = await api.m5.visualCheck({ projectId: _artState.projectId, artifactId: _artState.artifactId })
        if (r && r.ok) setResult(`视觉资产版权检查：${r.pass ? '通过' : '存在问题'}（${r.counts.licensed}/${r.counts.total} 已授权）`, (r.issues || []).map((i) => i.message).join('；') || '全部资产有许可/来源与 alt')
      })
    }
    if (art.module === 'slides') {
      btn('m5-sl-motion', '应用动画/切换', async () => {
        const r = await api.m5.slidesMotion({ projectId: _artState.projectId, artifactId: _artState.artifactId, transition: 'fade', speed: 'medium' })
        if (r && r.ok) { artApplyResponse(r); setResult(`动画已应用：${r.motion.slides} 页 · 切换 ${r.motion.transition}/${r.motion.speed} · 动画块 ${r.motion.animatedBlocks}`, '') }
        else toast((r && (r.message || r.error)) || '动画应用失败', { kind: 'warn' })
      })
      btn('m5-sl-toc', '生成可点击目录', async () => {
        const r = await api.m5.slidesToc({ projectId: _artState.projectId, artifactId: _artState.artifactId })
        if (r && r.ok) { artApplyResponse(r); setResult(`可点击目录已生成：${r.tocEntries.length} 条`, r.tocEntries.map((e) => `${e.index}. ${e.title}`).join('；')) }
        else toast((r && (r.message || r.error)) || '目录生成失败', { kind: 'warn' })
      })
    }
    if (art.module === 'research') {
      body.appendChild(el('div', 'field-tip', '研究数据（高级）：填写 JSON 数组，每项包含 label 与 value，例如 [{"label":"基线","value":88},{"label":"本文","value":92}]'))
      const dIn = document.createElement('textarea'); dIn.className = 'proj-desc'; dIn.id = 'm5-res-data'; dIn.rows = 2; dIn.value = '[{"label":"基线","value":88},{"label":"本文","value":92}]'
      row.appendChild(dIn)
      btn('m5-res-analysis', '分析研究数据并生成图表', async () => {
        let data = []
        try { data = JSON.parse(dIn.value) } catch { toast('数据需为 JSON 数组，每项含 label 与 value', { kind: 'warn' }); return }
        const r = await api.m5.researchAnalysis({ projectId: _artState.projectId, artifactId: _artState.artifactId, title: art.title, data })
        if (r && r.ok) { artApplyResponse(r); setResult(`研究分析：均值 ${r.analysis.stats.mean} · 中位数 ${r.analysis.stats.median} · SD ${r.analysis.stats.sd}`, `${r.analysis.methodSuggestion} · 已附图表 SVG / Python / R 片段与可复现说明`, r.analysis.chartSvg) }
        else toast((r && (r.message || r.error)) || '分析失败', { kind: 'warn' })
      })
    }
    if (art.module === 'paper') {
      btn('m5-paper-process', '论文过程管理', async () => {
        const r = await api.m5.paperProcess({ projectId: _artState.projectId, artifactId: _artState.artifactId })
        if (r && r.ok) { artApplyResponse(r); const p = r.process; setResult(`论文过程管理：${p.stages.map((s) => `${s.label}${s.done ? '✓' : '○'}`).join(' ')}`, `清单 ${p.checklist.length} 项 · 答辩问题 ${p.defenseQuestions.length} 条 · 修改计划 ${p.revisionPlan.length} 条 · 已生成 cover letter 与审稿回复模板`) }
        else toast((r && (r.message || r.error)) || '过程管理失败', { kind: 'warn' })
      })
    }
    body.appendChild(row)
    body.appendChild(result)
    wrap.appendChild(body)
    return wrap
  }

  function renderM4Panels(art) {
    if (art.module === 'outline' && api && api.modules && typeof api.modules.outlineEdit === 'function') return renderM4OutlinePanel(art)
    if (art.module === 'summary' && api && api.modules && typeof api.modules.summaryOp === 'function') return renderM4SummaryPanel(art)
    if (art.module === 'advice' && api && api.modules && typeof api.modules.plan === 'function') return renderM4AdvicePanel(art)
    if (art.module === 'courseware' && api && api.modules && typeof api.modules.coursewareOp === 'function') return renderM4CoursewarePanel(art)
    if (art.module === 'slides' && api && api.modules && typeof api.modules.slidesOp === 'function') return renderM4SlidesPanel(art)
    if (art.module === 'research' && api && api.modules && typeof api.modules.researchOp === 'function') return renderM4ResearchPanel(art)
    if (art.module === 'paper' && api && api.modules && typeof api.modules.paperOp === 'function') return renderM4PaperPanel(art)
    return null
  }

  let _artMoreBound = false
  function bindArtMoreOutside() {
    if (_artMoreBound) return
    _artMoreBound = true
    document.addEventListener('click', (ev) => {
      const menu = document.getElementById('art-more-menu')
      if (!menu || menu.hidden) return
      if (ev.target && ev.target.closest && ev.target.closest('.art-more-wrap')) return
      menu.hidden = true
      const btn = document.getElementById('art-more-toggle')
      if (btn) btn.setAttribute('aria-expanded', 'false')
    })
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return
      const menu = document.getElementById('art-more-menu')
      if (!menu || menu.hidden) return
      menu.hidden = true
      const btn = document.getElementById('art-more-toggle')
      if (btn) { btn.setAttribute('aria-expanded', 'false'); try { btn.focus() } catch {} }
    })
  }

  function syncArtAiCardDom() {
    const inputEl = document.getElementById('art-ai-revise-input')
    const runEl = document.getElementById('art-ai-revise-run')
    const statusEl = document.getElementById('art-ai-revise-status')
    if (inputEl) {
      inputEl.disabled = Boolean(_artState.aiReviseBusy)
      if (inputEl.value !== (_artState.aiReviseInput || '')) inputEl.value = _artState.aiReviseInput || ''
    }
    if (runEl) {
      const busy = Boolean(_artState.aiReviseBusy)
      // 仅在修改进行中禁用；空输入时保持可点击，点击后提示输入（避免按钮灰显让人误以为不可用）
      runEl.disabled = busy
      const lbl = runEl.querySelector('.btn-label')
      if (lbl) lbl.textContent = busy ? '正在修改…' : '让 AI 修改'
      else runEl.textContent = busy ? '正在修改…' : '让 AI 修改'
    }
    if (statusEl) statusEl.textContent = _artState.aiReviseStatus || ''
    // N51：失败/无变化时移除旧的「已更新为 vN」结果盒，避免与失败提示并列显示
    if (!_artState.aiReviseResult) {
      const stale = document.getElementById('art-ai-revise-result')
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale)
    }
    const retryEl = document.getElementById('art-ai-revise-retry')
    if (retryEl) {
      retryEl.hidden = !_artState.aiReviseFailed || Boolean(_artState.aiReviseBusy) || Boolean(_artState.aiReviseUndoBusy)
      retryEl.disabled = Boolean(_artState.aiReviseBusy) || Boolean(_artState.aiReviseUndoBusy)
    }
  }

  function artAiReviseErrorLabel(code) {
    const map = {
      'ai-timeout': 'AI 修改超时',
      'ai-empty-shell': '列表缺少条目正文',
      'ai-invalid-output': '返回内容无法应用',
      'ai-empty-output': 'AI 返回为空',
      'ai-failed': 'AI 调用失败',
      'ai-not-configured': '未配置在线 AI 模型',
      aborted: '已取消修改',
      busy: '正在修改中',
    }
    return map[code] || ''
  }

  async function runArtAiRevise() {
    if (_artState.aiReviseBusy || _artState.aiReviseUndoBusy) return
    const inputEl = document.getElementById('art-ai-revise-input')
    if (inputEl) _artState.aiReviseInput = inputEl.value
    const instruction = String(_artState.aiReviseInput || '').trim()
    if (!instruction) {
      _artState.aiReviseStatus = '请先输入想让 AI 怎么修改（例如：把第 2 节拆细一点）'
      syncArtAiCardDom()
      if (inputEl) { try { inputEl.focus() } catch {} }
      return
    }
    await flushArtPending()
    if (!_artState.artifact) return
    const projectId = _artState.projectId
    const artifactId = _artState.artifactId
    _artState.aiReviseBusy = true
    _artState.aiReviseStatus = 'AI 正在自动分析并按要求修改…'
    _artState.aiReviseResult = null
    _artState.aiReviseFailed = null
    syncArtAiCardDom()
    let res = null
    try {
      if (!api || !api.artifacts || typeof api.artifacts.aiRevise !== 'function') throw new Error('AI 修改服务未连接')
      res = await api.artifacts.aiRevise({ projectId, artifactId, instruction })
    } catch (e) {
      res = { ok: false, error: 'exception', message: 'AI 修改失败：' + (e && e.message ? e.message : e) }
    }
    if (_artState.projectId !== projectId || _artState.artifactId !== artifactId) return
    _artState.aiReviseBusy = false
    if (res && res.ok && res.changed) {
      _artState.aiReviseInput = ''
      _artState.aiReviseFailed = null
      _artState.aiReviseResult = { version: res.version, fromVersion: res.fromVersion, summary: res.summary || '已按指令修改', at: Date.now() }
      _artState.aiReviseStatus = `已更新为 v${res.version}`
      _artState.lastStatus = `AI 修改完成：v${res.version}`
      if (res.artifact) { _artState.artifact = res.artifact; _artState.version = res.version }
      if (Array.isArray(res.versions)) _artState.versions = res.versions
      await reloadArtifactEditor()
      toast(`已更新为 v${res.version}`)
    } else if (res && res.ok && res.changed === false) {
      _artState.aiReviseStatus = '内容没有变化，请换一种说法后重试'
      _artState.aiReviseResult = null
      _artState.aiReviseFailed = null
      syncArtAiCardDom()
      toast('内容没有变化，请换一种说法后重试')
    } else {
      const code = String((res && res.error) || 'ai-failed')
      const msg = res && (res.message || res.error) ? String(res.message || res.error) : 'AI 修改失败，内容未变'
      const label = artAiReviseErrorLabel(code)
      // N51：失败时清掉旧的「AI 修改完成：vN」状态，避免成功/失败并列显示；展示错误码并保留输入以便重试
      _artState.lastStatus = ''
      artSetStatus('')
      _artState.aiReviseResult = null
      _artState.aiReviseFailed = { code, message: msg, at: Date.now() }
      const prefix = label && !msg.startsWith(label) ? label + '：' : ''
      _artState.aiReviseStatus = `${prefix}${msg}（错误码：${code}）`
      syncArtAiCardDom()
      toast(_artState.aiReviseStatus, { kind: 'warn' })
    }
  }

  async function undoArtAiRevise() {
    const r = _artState.aiReviseResult
    if (!r || _artState.aiReviseUndoBusy || _artState.aiReviseBusy) return
    const targetVersion = Number(r.fromVersion) || 0
    if (!targetVersion) return
    _artState.aiReviseUndoBusy = true
    const btn = document.getElementById('art-ai-revise-undo')
    if (btn) { btn.disabled = true; const l = btn.querySelector('.btn-label'); if (l) l.textContent = '正在撤销…' }
    let res = null
    try {
      if (!api || !api.artifacts || typeof api.artifacts.rollback !== 'function') throw new Error('回滚服务未连接')
      res = await api.artifacts.rollback({ projectId: _artState.projectId, artifactId: _artState.artifactId, toVersion: targetVersion })
    } catch (e) {
      res = { ok: false, error: String(e && e.message ? e.message : e) }
    }
    _artState.aiReviseUndoBusy = false
    if (res && res.ok) {
      const nv = res.version
      _artState.aiReviseResult = null
      _artState.aiReviseStatus = `已撤销，当前 v${nv}`
      if (res.artifact) { _artState.artifact = res.artifact; _artState.version = nv }
      if (Array.isArray(res.versions)) _artState.versions = res.versions
      await reloadArtifactEditor()
      toast(`已撤销，当前 v${nv}`)
    } else {
      const msg = res && (res.message || res.error) ? String(res.message || res.error) : '撤销失败'
      _artState.aiReviseStatus = '撤销失败：' + msg
      syncArtAiCardDom()
      toast('撤销失败：' + msg, { kind: 'warn' })
    }
  }

  function renderArtifactEditor() {
    if (_artRendering) return
    _artRendering = true
    try { renderArtifactEditorBody() } finally { _artRendering = false }
  }

  function renderArtifactEditorBody() {
    const root = document.getElementById('art-root')
    if (!root || !_artState.artifact) return
    initArtGlowObserver()
    bindArtMoreOutside()
    artClearStaleDiff()
    const art = _artState.artifact
    root.innerHTML = ''
    const head = el('div', 'art-head')
    const titleWrap = el('div', 'art-title-wrap')
    titleWrap.appendChild(el('div', 'art-title', art.title || '未命名产物'))
    titleWrap.appendChild(el('div', 'art-sub', `${ART_MODULE_LABEL[art.module] || art.module}${art.roleView ? ' · ' + (art.roleView === 'teacher' ? '教师版' : '学生版') : ''}${art.templateId ? ' · 模板 ' + art.templateId : ''}${art.doc && art.doc.mode === 'draft' ? ' · 初稿模式（AI 生成初稿，需人工核对与修改）' : ''} · v${_artState.version}`))
    head.appendChild(titleWrap)
    const isManualArt = Boolean(art.meta && art.meta.aiGenerated === false)
    const aiBadge = el('span', 'art-ai-badge' + (isManualArt ? ' manual' : ''), isManualArt ? ((art.meta && art.meta.aiLabel) || '手动创建') : ((art.meta && art.meta.aiLabel) || '本内容由 AI 生成，需人工核对'))
    head.appendChild(aiBadge)
    root.appendChild(head)
    const st = _artState.storage || {}
    const storageOk = artStorageMatches(_artState.version, st)
    const storagePath = storageOk ? (st.versionFile || st.relativeFile || '') : ''
    const storageBar = el('div', 'art-storage')
    storageBar.id = 'art-storage'
    storageBar.title = storagePath ? `数据目录：${st.dataDir || ''}\n完整路径：${storagePath}` : '存储路径更新中'
    storageBar.appendChild(iconSpan('folder', 14))
    const storageText = el('span', 'art-storage-path', storagePath ? `本机自动保存 · 学习成果 v${_artState.version}：${storagePath}` : `本机自动保存 · 学习成果 v${_artState.version}（路径更新中…）`)
    storageBar.appendChild(storageText)
    if (storagePath) {
      storageBar.appendChild(iconBtn('folder-open', '在文件夹中显示产物文件', {
        cls: 'icon-btn sm', tip: '在文件夹中显示当前版本产物 JSON 文件（不打开、不修改）。',
        onClick: async () => {
          const r = await api.artifacts.reveal({ projectId: _artState.projectId, artifactId: _artState.artifactId, version: _artState.version, target: 'file' })
          if (!r || !r.ok) toast((r && (r.message || r.error)) || '无法定位产物文件', { kind: 'warn' })
        },
      }))
      storageBar.appendChild(iconBtn('copy', '复制产物完整路径', {
        cls: 'icon-btn sm', tip: '复制当前版本产物 JSON 的完整路径。',
        onClick: () => artCopyText(storagePath, '已复制产物路径'),
      }))
    }
    root.appendChild(storageBar)

    // Bug51：AI 修改卡（真实调用已配置模型，结果保存为新版本）
    const aiCard = el('section', 'art-ai-revise')
    aiCard.id = 'art-ai-revise'
    const aiRow = el('div', 'art-ai-revise-row')
    const aiInput = document.createElement('textarea')
    aiInput.id = 'art-ai-revise-input'
    aiInput.rows = 1
    aiInput.maxLength = 1000
    aiInput.placeholder = '告诉 AI 你想怎么改，例如：把第三章拆细一点，每个要点补一个例子'
    aiInput.setAttribute('aria-label', '告诉 AI 想怎么修改当前学习成果')
    aiInput.value = _artState.aiReviseInput || ''
    aiInput.disabled = Boolean(_artState.aiReviseBusy)
    const autoGrowAi = () => {
      try {
        const lines = String(aiInput.value || '').split('\n').length
        aiInput.rows = Math.max(1, Math.min(4, lines + (String(aiInput.value || '').length > 60 ? 1 : 0)))
      } catch {}
    }
    autoGrowAi()
    const aiRun = iconBtn('bot', '让 AI 修改', {
      id: 'art-ai-revise-run', cls: 'btn primary', text: _artState.aiReviseBusy ? '正在修改…' : '让 AI 修改',
      tip: '点击后自动做质量分析并按你的要求修改，结果保存为新版本',
      disabled: Boolean(_artState.aiReviseBusy),
      onClick: () => { void runArtAiRevise() },
    })
    aiInput.addEventListener('input', () => {
      _artState.aiReviseInput = aiInput.value
      autoGrowAi()
      if (aiRun) aiRun.disabled = Boolean(_artState.aiReviseBusy)
    })
    aiInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.isComposing) {
        ev.preventDefault()
        if (aiRun && !aiRun.disabled) aiRun.click()
      }
    })
    aiRow.appendChild(aiInput)
    aiRow.appendChild(aiRun)
    aiCard.appendChild(aiRow)
    aiCard.appendChild(el('div', 'art-ai-revise-hint', '将调用已配置的在线模型，结果保存为新版本（点击后会自动先做质量分析并按你的要求修改，不新增未确认事实）'))
    const aiStatusRow = el('div', 'art-ai-revise-status-row')
    const aiStatusEl = el('div', 'art-ai-revise-status', _artState.aiReviseStatus || '')
    aiStatusEl.id = 'art-ai-revise-status'
    aiStatusEl.setAttribute('role', 'status')
    const aiRetryBtn = iconBtn('rotate-ccw', '重试 AI 修改', {
      id: 'art-ai-revise-retry', cls: 'btn sm', text: '重试',
      tip: '用同一句修改要求重新调用 AI 修改',
      onClick: () => { if (!_artState.aiReviseBusy) void runArtAiRevise() },
    })
    aiRetryBtn.hidden = !_artState.aiReviseFailed
    aiRetryBtn.disabled = Boolean(_artState.aiReviseBusy) || Boolean(_artState.aiReviseUndoBusy)
    aiStatusRow.appendChild(aiStatusEl)
    aiStatusRow.appendChild(aiRetryBtn)
    aiCard.appendChild(aiStatusRow)
    root.appendChild(aiCard)

    const bar = el('div', 'art-quick-actions')
    const moreWrap = el('div', 'art-more-wrap')
    const moreMenu = el('div', 'art-more-menu')
    moreMenu.id = 'art-more-menu'
    moreMenu.hidden = true
    moreMenu.setAttribute('role', 'menu')
    const moreBtn = iconBtn('more-horizontal', '更多操作', {
      id: 'art-more-toggle', cls: 'btn', text: '更多操作', tip: '更多操作：另存、预览、分析、转换等',
      onClick: () => {
        const open = moreMenu.hidden
        moreMenu.hidden = !open
        moreBtn.setAttribute('aria-expanded', String(open))
      },
    })
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.setAttribute('aria-controls', 'art-more-menu')
    moreBtn.setAttribute('aria-expanded', 'false')
    moreWrap.appendChild(moreBtn)
    moreWrap.appendChild(moreMenu)
    const addMore = (node) => {
      if (!node) return node
      node.classList.add('art-more-item')
      if (!node.querySelector('.btn-label') && !node.textContent.trim()) {
        const lbl = node.getAttribute('aria-label') || node.getAttribute('data-tip') || node.title || ''
        if (lbl) node.appendChild(el('span', 'btn-label', lbl))
      }
      moreMenu.appendChild(node)
      return node
    }
    addMore(iconBtn('copy', '另存为新产物', {
      id: 'art-save-as-new', tip: '把当前内容另存为一个新的独立产物（不影响原产物）。',
      onClick: async () => {
        await flushArtPending()
        const title = window.prompt('另存为新产物的标题：', (art.title || '产物') + '（另存）')
        if (title === null) return
        await artOp(() => api.artifacts.saveAsNew({ projectId: _artState.projectId, artifactId: _artState.artifactId, version: _artState.version, title }), '已另存为新产物')
      },
    }))
    if (api && api.exports && typeof api.exports.run === 'function') {
      const fmtSel = document.createElement('select')
      fmtSel.className = 'sel art-export-sel'
      fmtSel.id = 'art-export-format'
      fmtSel.setAttribute('aria-label', '导出格式')
      fmtSel.title = '不确定格式时保留默认的网页文档即可'
      const fmtGroups = [
        ['常用文档', [['html', '网页文档 HTML（默认/推荐）'], ['md', 'Markdown'], ['docx', 'Word 文档（.docx）'], ['xlsx', '表格 XLSX'], ['pptx', '演示文稿 PPTX'], ['pdf', 'PDF']]],
        ['图片', [['png', 'PNG 长图/导图'], ['svg', 'SVG 矢量图']]],
        ['互动教学材料', [['html-interactive', '互动网页'], ['handout', '可打印讲义'], ['presenter', '演示者视图页面'], ['poster', '研究海报'], ['plan-pdf', '学习计划 PDF'], ['ics', '学习计划日历 .ics']]],
        ['记忆卡与题库', [['anki-apkg', 'Anki 记忆卡包 .apkg'], ['anki-csv', 'Anki 兼容表格 .csv'], ['quizlet-csv', 'Quizlet 导入表格 .csv'], ['qti', 'QTI 3.0 题库 .xml']]],
        ['文献与数据', [['bibtex', 'BibTeX 参考文献'], ['ris', 'RIS 参考文献'], ['latex', 'LaTeX 源码'], ['json', 'JSON 数据'], ['opml', 'OPML 大纲'], ['csv', 'CSV 表格']]],
        ['教学平台格式（高级）', [['scorm', 'SCORM 1.2 课程包'], ['imscc', 'Common Cartridge 课程包'], ['xapi', 'xAPI 学习记录'], ['cmi5', 'cmi5 课程包'], ['caliper', 'Caliper 学习记录'], ['h5p', 'H5P 互动内容包']]],
      ]
      for (const [label, items] of fmtGroups) {
        const grp = document.createElement('optgroup')
        grp.label = label
        for (const [v, t] of items) {
          const o = document.createElement('option')
          o.value = v
          o.textContent = t
          grp.appendChild(o)
        }
        fmtSel.appendChild(grp)
      }
      fmtSel.value = 'html'
      bar.appendChild(fmtSel)
      const expBtn = iconBtn('download', '导出当前格式', {
        id: 'art-export-run', cls: 'btn primary', tone: 'primary', text: '导出',
        tip: '按左侧下拉框选择的格式导出当前版本产物；默认导出默认文档（HTML）。',
        onClick: async () => {
          await flushArtPending()
          artSetStatus('正在导出…')
          const fmt = fmtSel.value
          expBtn.disabled = true
          try {
            const r = await api.exports.run({ projectId: _artState.projectId, artifactId: _artState.artifactId, version: _artState.version, format: fmt })
            if (r && r.ok) {
              _artState.lastExport = { file: r.file || '', format: String(r.format || fmt), at: Date.now() }
              artMarkGlow('export:last', 'export', '已导出')
              artSetStatus(`已导出 ${String(r.format || fmt).toUpperCase()}：${r.file || ''}（AI 标识校验：${r.metaVerified ? '通过' : '未通过'}）`)
              toast('已导出 ' + String(r.format || fmt).toUpperCase())
              renderArtifactEditor()
            } else {
              artSetStatus('导出失败：' + ((r && (r.message || r.error)) || '未知错误'))
              toast((r && (r.message || r.error)) || '导出失败', { kind: 'warn' })
            }
          } finally { expBtn.disabled = false }
        },
      })
      bar.appendChild(expBtn)
      bar.appendChild(moreWrap)
    }
    if (!moreWrap.parentNode) bar.appendChild(moreWrap)
    // v1.17.2：产物编辑器里的「预览 HTML」改为统一的眼睛图标 + 「打开产物」：导出为本地文件后调用系统默认程序打开（不再在应用内 iframe 预览）
    addMore(iconBtn('eye', '打开产物', {
      id: 'art-preview-toggle', tip: '打开产物：用系统默认程序打开当前版本的 HTML 导出文件',
      onClick: async () => {
        try {
          await flushArtPending()
          artSetStatus('正在准备打开产物…')
          const r = await api.exports.run({ projectId: _artState.projectId, artifactId: _artState.artifactId, version: _artState.version, format: 'html' })
          if (r && r.ok) {
            const rec = r.record || {}
            if (rec.id && api.exports && typeof api.exports.open === 'function') {
              const rr = await api.exports.open({ id: rec.id })
              if (rr && rr.ok) { artSetStatus('已用系统默认程序打开产物：' + String(r.file || '')); toast('已打开产物', { kind: 'ok' }) }
              else { artSetStatus('打开失败：' + String((rr && (rr.message || rr.error)) || '未知原因')); toast('打开失败', { kind: 'warn' }) }
            } else {
              artSetStatus('已导出产物：' + String(r.file || '') + '（未取得导出记录，无法直接打开）')
            }
          } else {
            artSetStatus('打开失败：' + String((r && (r.message || r.error)) || '导出产物失败'))
            toast((r && (r.message || r.error)) || '打开失败', { kind: 'warn' })
          }
        } catch (err) {
          artSetStatus('打开失败：' + String(err && err.message ? err.message : err))
        }
      },
    }))
    if (api && api.modules && typeof api.modules.analyze === 'function') {
      const anBtn = iconBtn('shield-check', '质量分析', {
        id: 'art-analyze-btn', tip: '分析当前产物的覆盖度、溯源、引文与自测题质量。',
        onClick: async () => {
          await flushArtPending()
          artSetStatus('正在分析…')
          try {
            const r = await api.modules.analyze({ projectId: _artState.projectId, artifactId: _artState.artifactId })
            if (r && r.ok) { _artState.analysis = r; artMarkGlow('panel:art-analysis', 'linked'); renderArtifactEditor(); artSetStatus('分析完成') }
            else { artSetStatus('分析失败'); toast((r && (r.message || r.error)) || '分析失败', { kind: 'warn' }) }
          } catch (e) {
            artSetStatus('分析失败')
            toast('分析失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
          }
        },
      })
      addMore(anBtn)
    }
    if (api && api.modules && typeof api.modules.convert === 'function' && art.module === 'summary') {
      const fBtn = artBtn('生成记忆卡', 'btn', async () => {
        await flushArtPending()
        const r = await api.modules.convert({ projectId: _artState.projectId, artifactId: _artState.artifactId, to: 'flashcards' })
        if (r && r.ok) { artApplyResponse(r); _artState.diff = null; _artState.analysis = null; renderArtifactEditor(); artSetStatus(`已生成 ${r.cards || 0} 张记忆卡并保存新版本`) }
        else toast((r && (r.message || r.error)) || '转换失败', { kind: 'warn' })
      })
      fBtn.id = 'art-to-flashcards'
      addMore(fBtn)
      const qBtn = artBtn('生成自测题', 'btn', async () => {
        await flushArtPending()
        const r = await api.modules.convert({ projectId: _artState.projectId, artifactId: _artState.artifactId, to: 'quiz' })
        if (r && r.ok) { artApplyResponse(r); _artState.diff = null; _artState.analysis = null; renderArtifactEditor(); artSetStatus(`已生成 ${r.quiz || 0} 道自测题并保存新版本${r.quizMode === 'ai' ? '（AI 出题）' : '（离线派生，未调用模型）'}`) }
        else toast((r && (r.message || r.error)) || '转换失败', { kind: 'warn' })
      })
      qBtn.id = 'art-to-quiz'
      addMore(qBtn)
    }
    if (api && api.modules && typeof api.modules.quiz === 'function' && art.module === 'advice') {
      const dgBtn = artBtn('生成诊断测验', 'btn', async () => {
        await flushArtPending()
        artSetStatus('正在生成诊断测验…')
        const r = await api.modules.quiz({ action: 'generate', projectId: _artState.projectId, artifactId: _artState.artifactId, topic: art.title || '', sourceIds: art.sourceRefs || [], count: 6 })
        if (r && r.ok) { artApplyResponse(r); _artState.diff = null; renderArtifactEditor(); artSetStatus(`已生成 ${Array.isArray(r.quiz) ? r.quiz.length : 0} 道诊断题（建议难度：${r.recommendedDifficulty || 'medium'}）`) }
        else { artSetStatus('生成失败'); toast((r && (r.message || r.error)) || '生成失败', { kind: 'warn' }) }
      })
      dgBtn.id = 'art-quiz-diag'
      addMore(dgBtn)
      const rtBtn = artBtn('错题再测', 'btn', async () => {
        await flushArtPending()
        artSetStatus('正在生成错题再测…')
        const r = await api.modules.quiz({ action: 'retest', projectId: _artState.projectId, artifactId: _artState.artifactId, count: 6 })
        if (r && r.ok) { artApplyResponse(r); _artState.diff = null; renderArtifactEditor(); artSetStatus(`已生成 ${Array.isArray(r.quiz) ? r.quiz.length : 0} 道再测题（${r.mode === 'ai-variant' ? 'AI 变式' : '错题重放 · 离线降级'}）`) }
        else { artSetStatus('再测生成失败'); toast((r && (r.message || r.error)) || '错题本为空', { kind: 'warn' }) }
      })
      rtBtn.id = 'art-quiz-retest'
      addMore(rtBtn)
    }
    if (api && api.modules && typeof api.modules.verifyCitations === 'function' && (art.module === 'research' || art.module === 'paper')) {
      const vBtn = artBtn('核验引用', 'btn', async () => {
        await flushArtPending()
        artSetStatus('正在核验引用（联网比对 DOI/URL）…')
        try {
          const r = await api.modules.verifyCitations({ projectId: _artState.projectId, artifactId: _artState.artifactId })
          if (r && r.ok) {
            _artState.citationResult = r
            const s = r.summary || {}
            await reloadArtifactEditor()
            artSetStatus(`引文核验完成：共 ${s.total || 0} 条；通过 ${s.verified || 0} · 可访问 ${s.reachable || 0} · 不符 ${s.mismatch || 0} · 未找到 ${s.notFound || 0} · 不可达 ${s.unreachable || 0} · 待核实 ${s.unverifiable || 0}`)
          } else {
            artSetStatus('引文核验失败')
            toast((r && (r.message || r.error)) || '引文核验失败', { kind: 'warn' })
          }
        } catch (e) {
          artSetStatus('引文核验失败')
          toast('引文核验失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
        }
      })
      vBtn.id = 'art-verify-citations'
      addMore(vBtn)
    }
    if (api && api.modules && typeof api.modules.aiStatement === 'function' && art.module === 'paper') {
      const sBtn = artBtn('AI 使用声明', 'btn', async () => {
        try {
          const r = await api.modules.aiStatement({ purpose: art.title || '' })
          if (r && r.ok) { _artState.aiStatement = r; renderArtifactEditor(); artSetStatus('已生成 AI 使用声明模板（可编辑后写入产物）') }
          else toast((r && (r.message || r.error)) || '生成声明失败', { kind: 'warn' })
        } catch (e) { toast('生成声明失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
      })
      sBtn.id = 'art-ai-statement'
      addMore(sBtn)
    }
    if (api && api.modules && typeof api.modules.blindAnonymize === 'function' && art.module === 'paper') {
      const bBtn = artBtn('盲审匿名化', 'btn', async () => {
        await flushArtPending()
        if (!window.confirm('盲审匿名化会移除作者姓名/单位/致谢等身份信息，但会保留 AI 使用声明与 AI 标识（本应用不提供去标识）。继续？')) return
        artSetStatus('正在执行盲审匿名化…')
        try {
          const r = await api.modules.blindAnonymize({ projectId: _artState.projectId, artifactId: _artState.artifactId })
          if (r && r.ok) {
            artApplyResponse(r)
            _artState.diff = null
            _artState.analysis = null
            renderArtifactEditor()
            artSetStatus(`盲审匿名化完成：移除 ${(r.removed || []).length} 项作者信息；保留 AI 声明=${r.retained && r.retained.aiStatement ? '是' : '否'}，AI 标识=${r.retained && r.retained.aiLabel ? '是' : '否'}`)
            toast('盲审匿名化完成（保留 AI 声明）')
          } else {
            artSetStatus('盲审匿名化失败')
            toast((r && (r.message || r.error)) || '盲审匿名化失败', { kind: 'warn' })
          }
        } catch (e) {
          artSetStatus('盲审匿名化失败')
          toast('盲审匿名化失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
        }
      })
      bBtn.id = 'art-blind-anon'
      addMore(bBtn)
    }
    addMore(iconBtn('refresh', '刷新产物', { id: 'art-refresh', tip: '刷新产物（先保存未保存的编辑再重新读取）。', onClick: async () => { await flushArtPending(); await reloadArtifactEditor() } }))
    const status = el('span', 'art-status')
    status.id = 'art-status'
    status.textContent = _artState.lastStatus || ''
    bar.appendChild(status)
    root.appendChild(bar)
    if (_artState.lastExport && _artState.lastExport.file) {
      const ex = el('div', 'art-export-result')
      ex.id = 'art-export-result'
      ex.title = _artState.lastExport.file
      ex.appendChild(iconSpan('download', 14))
      ex.appendChild(el('span', 'art-export-result-path', `最近导出（${String(_artState.lastExport.format || '').toUpperCase()}）：${_artState.lastExport.file}`))
      ex.appendChild(iconBtn('folder-open', '在导出文件夹中显示', {
        cls: 'icon-btn sm', tip: '在文件夹中显示最近一次导出的文件。',
        onClick: async () => {
          const r = await api.artifacts.revealExport({ file: _artState.lastExport.file })
          if (!r || !r.ok) toast((r && (r.message || r.error)) || '无法定位导出文件', { kind: 'warn' })
        },
      }))
      ex.appendChild(iconBtn('copy', '复制导出文件路径', { cls: 'icon-btn sm', tip: '复制最近导出文件的完整路径。', onClick: () => artCopyText(_artState.lastExport.file, '已复制导出路径') }))
      artApplyGlow(ex, 'export:last')
      root.appendChild(ex)
    }
    const expRecWrap = el('div', 'art-export-records')
    expRecWrap.id = 'art-export-records'
    root.appendChild(expRecWrap)
    void fillArtExportRecords(expRecWrap)

    const m4Panel = renderM4Panels(art)
    if (m4Panel) root.appendChild(m4Panel)
    const m5Panel = renderM5Panel(art)
    if (m5Panel) root.appendChild(m5Panel)

    if (_artState.preview && _artState.previewHtml) {
      const frame = document.createElement('iframe')
      frame.className = 'art-preview'
      frame.setAttribute('sandbox', '')
      frame.setAttribute('title', '产物预览')
      frame.srcdoc = _artState.previewHtml
      root.appendChild(frame)
    }

    if (_artState.analysis) root.appendChild(renderArtAnalysis(_artState.analysis))
    if (_artState.citationResult) {
      const cr = _artState.citationResult
      const box = el('div', 'art-analysis')
      box.id = 'art-citation-result'
      box.appendChild(el('div', 'pane-title', `引文核验结果（${(cr.results || []).length} 条）`))
      for (const it of (cr.results || []).slice(0, 30)) {
        const st = String(it.status || '')
        const cls = st === 'verified' || st === 'reachable' ? 'low' : (st === 'mismatch' || st === 'not-found' || st === 'broken' || st === 'unverifiable' ? 'high' : 'medium')
        box.appendChild(el('div', 'art-analysis-issue ' + cls, `[${it.label || st}] ${it.title || it.id || ''}${it.doi ? ' · DOI ' + it.doi : (it.url ? ' · ' + it.url : '')}${it.meta && it.meta.title ? ' · Crossref 题名：' + it.meta.title : ''}`))
      }
      root.appendChild(box)
    }
    if (_artState.aiStatement) {
      const st = _artState.aiStatement
      const box = el('div', 'art-analysis')
      box.id = 'art-ai-statement-panel'
      box.appendChild(el('div', 'pane-title', 'AI 使用声明模板（可编辑）'))
      const ta = document.createElement('textarea')
      ta.className = 'art-textarea'
      ta.id = 'art-ai-statement-text'
      ta.rows = 10
      ta.value = String(st.text || '')
      ta.setAttribute('aria-label', 'AI 使用声明模板')
      box.appendChild(ta)
      const sbtn = artBtn('写入产物（作为声明块）', 'btn', async () => {
        const text = ta.value.trim()
        if (!text) { toast('声明内容不能为空', { kind: 'warn' }); return }
        await artOp(() => api.artifacts.addBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, block: { type: 'callout', text, origin: 'inference' } }), 'AI 使用声明已写入产物')
      })
      sbtn.id = 'art-ai-statement-save'
      box.appendChild(sbtn)
      root.appendChild(box)
    }

    const verLine = el('div', 'art-version-current field-tip', `当前 v${_artState.version} · 已保存`)
    verLine.id = 'art-version-current'
    root.appendChild(verLine)
    if (_artState.aiReviseResult) {
      const rr = _artState.aiReviseResult
      const rbox = el('div', 'art-ai-revise-result')
      rbox.id = 'art-ai-revise-result'
      rbox.appendChild(el('span', null, `已更新为 v${rr.version}：${rr.summary}`))
      const undoBtn = iconBtn('rotate-ccw', '撤销这次修改', {
        id: 'art-ai-revise-undo', cls: 'btn', text: _artState.aiReviseUndoBusy ? '正在撤销…' : '撤销这次修改',
        tip: '撤销这次 AI 修改，恢复到修改前内容（生成新版本）', disabled: Boolean(_artState.aiReviseUndoBusy),
        onClick: () => { void undoArtAiRevise() },
      })
      rbox.appendChild(undoBtn)
      root.appendChild(rbox)
    }
    const verFold = el('details', 'art-versions-fold')
    verFold.id = 'art-versions-fold'
    verFold.appendChild(el('summary', null, `版本记录（${_artState.versions.length}）`))
    const versionsWrap = el('div', 'art-versions')
    versionsWrap.id = 'art-versions'
    renderArtVersionsInto(versionsWrap)
    verFold.appendChild(versionsWrap)
    root.appendChild(verFold)

    if (_artState.diff && Number(_artState.diff.fromVersion) !== Number(_artState.diff.toVersion)) {
      const d = _artState.diff
      const box = el('div', 'art-diff')
      box.id = 'art-diff'
      box.appendChild(el('div', 'pane-title', `版本对比：v${d.fromVersion} → v${d.toVersion}（新增 ${d.summary.added} · 删除 ${d.summary.removed} · 修改 ${d.summary.modified} · 移动 ${d.summary.moved}）`))
      for (const m of d.modified) box.appendChild(el('div', 'art-diff-row mod', `修改 ${m.id}：${m.before} → ${m.after}`))
      for (const a of d.added) box.appendChild(el('div', 'art-diff-row add', `新增 ${a.id}：${a.text}`))
      for (const r of d.removed) box.appendChild(el('div', 'art-diff-row del', `删除 ${r.id}：${r.text}`))
      for (const mv of d.moved) box.appendChild(el('div', 'art-diff-row mov', `移动 ${mv.id}：#${mv.from + 1} → #${mv.to + 1}`))
      if (!d.modified.length && !d.added.length && !d.removed.length && !d.moved.length) box.appendChild(el('div', 'field-tip', '两个版本内容一致'))
      root.appendChild(box)
    }

    const blocksWrap = el('div', 'art-blocks')
    const allEntries = artCollectBlocks(art.doc || {})
    const hiddenIds = art.module === 'outline' ? artOutlineHidden(art.doc || {}) : new Set()
    const matchedIds = art.module === 'outline' && _m4State.filter && Array.isArray(_m4State.filter.nodes) ? artMatchedSet(_m4State.filter.nodes, new Set()) : null
    const entries = allEntries.filter((ent) => {
      if (!ent.isNode) return true
      if (hiddenIds.has(ent.block.id)) return false
      if (matchedIds && !matchedIds.has(ent.block.id)) return false
      return true
    })
    const nodeParentMap = new Map()
    for (const x of artFlattenNodes(art.doc || {})) if (x.parentId) nodeParentMap.set(x.node.id, x.parentId)
    const sigs = new Map()
    for (const ent of allEntries) { const id = ent.block && ent.block.id; if (id) sigs.set(id, artBlockSig(ent.block)) }
    if (_artState.pendingGlowAll) {
      for (const ent of entries) if (ent.block && ent.block.id) artMarkGlow('block:' + ent.block.id, _artState.pendingGlowAll === 'new' ? 'new' : 'updated')
      _artState.pendingGlowAll = ''
    } else if (_artState.renderedSigs) {
      let removed = 0
      for (const ent of entries) {
        const id = ent.block && ent.block.id
        if (!id) continue
        if (!_artState.renderedSigs.has(id)) artMarkGlow('block:' + id, 'new', '新生成')
        else if (_artState.renderedSigs.get(id) !== sigs.get(id)) artMarkGlow('block:' + id, 'updated')
      }
      for (const oldId of _artState.renderedSigs.keys()) if (!sigs.has(oldId)) removed++
      if (removed > 0) { _artState.removedCount = removed; artMarkGlow('notice:removed', 'updated', `刚刚移除了 ${removed} 个内容块`) }
    }
    _artState.renderedSigs = sigs
    if (_artState.removedCount > 0) {
      const note = el('div', 'art-removed-note')
      note.appendChild(el('span', '', `刚刚移除了 ${_artState.removedCount} 个内容块（已保存为新版本）`))
      note.appendChild(iconBtn('close', '关闭移除提示', { cls: 'icon-btn sm', tip: '关闭提示', onClick: () => { _artState.removedCount = 0; _artState.glow.delete('notice:removed'); note.remove() } }))
      artApplyGlow(note, 'notice:removed')
      blocksWrap.appendChild(note)
    }
    const M4_STRUCT_MODULES = new Set(['outline', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper'])
    if (!entries.length) {
      const emptyMsg = art.module === 'outline'
        ? '还没有内容'
        : (M4_STRUCT_MODULES.has(art.module) ? '还没有内容' : '还没有内容块')
      blocksWrap.appendChild(el('div', 'proj-empty-sm', emptyMsg))
    }
    for (const ent of entries) {
      const b = ent.block
      const card = el('div', 'art-block' + (b.locked ? ' locked' : ''))
      const isOutlineNode = ent.isNode && art.module === 'outline' && api && api.modules && typeof api.modules.outlineEdit === 'function'
      const attrs = b.attrs && typeof b.attrs === 'object' ? b.attrs : {}
      const hasKids = Array.isArray(b.children) && b.children.length > 0
      const bh = el('div', 'art-block-head')
      bh.appendChild(el('span', 'art-block-label', ent.label))
      bh.appendChild(el('span', 'art-kind-tag', ent.isNode ? '节点' : (b.type || 'paragraph')))
      if (isOutlineNode && hasKids) {
        const colBtn = iconBtn(attrs.collapsed ? 'chevron-down' : 'chevron-right', attrs.collapsed ? '展开分支' : '折叠分支', {
          id: 'art-node-collapse-' + b.id,
          sm: true,
          onClick: async () => {
            await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'collapse', nodeId: b.id, collapsed: !attrs.collapsed }), attrs.collapsed ? '已展开分支' : '已折叠分支')
          },
        })
        bh.appendChild(colBtn)
      }
      card.appendChild(bh)

      const more = el('details', 'art-block-more')
      more.appendChild(el('summary', null, '更多'))
      const moreBody = el('div', 'art-block-more-body')

      const originSel = document.createElement('select')
      originSel.className = 'sel art-origin-sel'
      originSel.setAttribute('aria-label', '内容性质')
      for (const o of ['source', 'inference', 'external', 'unstated']) {
        const opt = document.createElement('option')
        opt.value = o
        opt.textContent = ART_ORIGIN_LABEL[o]
        originSel.appendChild(opt)
      }
      originSel.value = b.origin || 'inference'
      originSel.disabled = Boolean(b.locked)
      originSel.addEventListener('change', () => {
        b.origin = originSel.value
        void artOp(() => api.artifacts.saveBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, patch: { origin: originSel.value } }), '已保存内容性质')
      })
      moreBody.appendChild(originSel)

      if (ent.isNode) {
        const mSel = document.createElement('select')
        mSel.className = 'sel art-origin-sel'
        mSel.setAttribute('aria-label', '掌握度')
        for (const [v, t] of [['', '掌握度：未标'], ['unlearned', '未学'], ['fuzzy', '模糊'], ['mastered', '掌握']]) {
          const opt = document.createElement('option')
          opt.value = v
          opt.textContent = t
          mSel.appendChild(opt)
        }
        mSel.value = b.mastery || ''
        mSel.disabled = Boolean(b.locked)
        mSel.addEventListener('change', () => { void artOp(() => api.artifacts.saveBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, patch: { mastery: mSel.value || null } }), '已保存掌握度') })
        moreBody.appendChild(mSel)
        if (art.module === 'outline' && api && api.modules && typeof api.modules.localOp === 'function') {
          const opSel = document.createElement('select')
          opSel.className = 'sel art-op-sel'
          opSel.id = 'art-op-' + b.id
          opSel.setAttribute('aria-label', '节点局部 AI 操作')
          opSel.disabled = Boolean(b.locked)
          const ops = [['', '局部 AI 操作…'], ['expand', '扩写'], ['condense', '精简'], ['example', '换例子'], ['translate', '翻译'], ['proofread', '纠错'], ['quiz', '出题'], ['flashcard', '生成记忆卡']]
          for (const [v, t] of ops) {
            const op = document.createElement('option')
            op.value = v
            op.textContent = t
            opSel.appendChild(op)
          }
          opSel.addEventListener('change', async () => {
            const op = opSel.value
            if (!op) return
            artSetStatus('正在执行节点局部操作…')
            try {
              const r = await api.modules.localOp({ projectId: _artState.projectId, artifactId: _artState.artifactId, nodeId: b.id, op })
              if (r && r.ok) {
                if (r.changed) await reloadArtifactEditor()
                artSetStatus(r.changed ? `节点已${r.op === 'expand' ? '扩写' : r.op === 'condense' ? '精简' : r.op === 'example' ? '换例' : r.op === 'translate' ? '翻译' : '纠错'}并保存新版本` : (r.generated ? '已生成并附加到节点' : '内容未变化'))
                if (r.generated) await reloadArtifactEditor()
                toast('节点操作完成')
              } else {
                artSetStatus('节点操作失败')
                toast((r && (r.message || r.error)) || '节点操作失败', { kind: 'warn' })
                opSel.value = ''
              }
            } catch (e) {
              artSetStatus('节点操作失败')
              toast('节点操作失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
              opSel.value = ''
            }
          })
          moreBody.appendChild(opSel)
        }
        if (art.module === 'outline' && api && api.modules && typeof api.modules.outlineEdit === 'function') {
          const splitBtn = iconBtn('split', '拆分节点', {
            id: 'art-node-split-' + b.id,
            sm: true,
            disabled: Boolean(b.locked),
            onClick: async () => {
              const parts = String(b.text || '').split(/[、,，;；\/]/).map((x) => x.trim()).filter(Boolean)
              if (parts.length < 2) { toast('节点文字需包含分隔符（、，/）才能拆分', { kind: 'warn' }); return }
              await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'splitNode', nodeId: b.id, parts }), `已拆分为 ${parts.length} 个节点`)
            },
          })
          moreBody.appendChild(splitBtn)
          const parentId = nodeParentMap.get(b.id)
          if (parentId) {
            const mergeBtn = iconBtn('git-merge', '合并到父节点', {
              id: 'art-node-merge-' + b.id,
              sm: true,
              disabled: Boolean(b.locked),
              onClick: async () => {
                await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'mergeNodes', sourceId: b.id, targetId: parentId }), '已合并到父节点')
              },
            })
            moreBody.appendChild(mergeBtn)
          }
          const kpLabel = document.createElement('label')
          kpLabel.className = 'field-tip'
          const kp = document.createElement('input')
          kp.type = 'checkbox'
          kp.id = 'art-node-key-' + b.id
          kp.checked = Boolean(attrs.keyPoint)
          kp.disabled = Boolean(b.locked)
          kp.addEventListener('change', () => { void artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'updateNode', nodeId: b.id, patch: { keyPoint: kp.checked } }), kp.checked ? '已标为重点/考点' : '已取消重点/考点') })
          kpLabel.append(kp, document.createTextNode(' 重点/考点'))
          moreBody.appendChild(kpLabel)
          const diffSel = document.createElement('select')
          diffSel.className = 'sel art-origin-sel'
          diffSel.id = 'art-node-diff-' + b.id
          diffSel.setAttribute('aria-label', '难度')
          for (const [v, t] of [['', '难度：未标'], ['easy', '易'], ['medium', '中'], ['hard', '难']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; diffSel.appendChild(o) }
          diffSel.value = attrs.difficulty || ''
          diffSel.disabled = Boolean(b.locked)
          diffSel.addEventListener('change', () => { void artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'updateNode', nodeId: b.id, patch: { difficulty: diffSel.value } }), '已保存难度') })
          moreBody.appendChild(diffSel)
          const freqSel = document.createElement('select')
          freqSel.className = 'sel art-origin-sel'
          freqSel.id = 'art-node-freq-' + b.id
          freqSel.setAttribute('aria-label', '考频')
          for (const [v, t] of [['', '考频：未标'], ['low', '低'], ['medium', '中'], ['high', '高']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; freqSel.appendChild(o) }
          freqSel.value = attrs.frequency || ''
          freqSel.disabled = Boolean(b.locked)
          freqSel.addEventListener('change', () => { void artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'updateNode', nodeId: b.id, patch: { frequency: freqSel.value } }), '已保存考频') })
          moreBody.appendChild(freqSel)
          const colorSel = document.createElement('select')
          colorSel.className = 'sel art-origin-sel'
          colorSel.id = 'art-node-color-' + b.id
          colorSel.setAttribute('aria-label', '节点颜色')
          for (const [v, t] of [['', '颜色：默认'], ['#eef2ff', '蓝'], ['#d1fadf', '绿'], ['#fef0c7', '黄'], ['#fee4e2', '红'], ['#e0f2fe', '青']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; colorSel.appendChild(o) }
          colorSel.value = attrs.color || ''
          colorSel.disabled = Boolean(b.locked)
          colorSel.addEventListener('change', () => { void artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'updateNode', nodeId: b.id, patch: { color: colorSel.value } }), '已保存节点颜色') })
          moreBody.appendChild(colorSel)
          const dragHandle = el('span', 'field-tip art-drag-handle', '拖拽移动')
          dragHandle.draggable = true
          dragHandle.addEventListener('dragstart', (ev) => { try { ev.dataTransfer.setData('text/plain', b.id); ev.dataTransfer.effectAllowed = 'move' } catch {} })
          moreBody.appendChild(dragHandle)
        }
      }
      const anchors = Array.isArray(b.anchors) ? b.anchors : []
      if (anchors.length) {
        moreBody.appendChild(iconBtn('file-text', '查看节点来源', {
          sm: true,
          onClick: () => {
            window.__sbShowProvenance(anchors.map((a) => ({ ...a, originLabel: ART_ORIGIN_LABEL[a.origin || b.origin] || ART_ORIGIN_LABEL[b.origin] || '', locatorLabel: a.locator && a.locator.timestamp !== undefined ? String(a.locator.timestamp) : '' })), { x: 160, y: 160 })
          },
        }))
      }
      const lockBtn = iconBtn(b.locked ? 'lock-open' : 'lock', b.locked ? '解锁节点' : '锁定节点', {
        sm: true,
        tip: b.locked ? '解锁节点' : '锁定节点',
        onClick: () => {
          void artOp(() => api.artifacts.lockBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, locked: !b.locked }), b.locked ? '已解锁' : '已锁定（AI 改写/删除不会改动它）')
        },
      })
      lockBtn.setAttribute('aria-pressed', b.locked ? 'true' : 'false')
      moreBody.appendChild(lockBtn)
      moreBody.appendChild(iconBtn('pencil', '改写节点', {
        sm: true,
        disabled: Boolean(b.locked),
        tip: b.locked ? '已锁定，解锁后才能改写' : '用 AI 只改写这一块',
        onClick: async () => {
          const instruction = window.prompt('局部改写要求（只改写这一个内容块）：', '扩写并保持原意')
          if (instruction === null) return
          artSetStatus('正在改写…')
          await artOp(() => api.artifacts.rewriteBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, instruction }), '改写完成并已保存新版本')
        },
      }))
      moreBody.appendChild(iconBtn('message-square', '评论节点', {
        sm: true,
        onClick: async () => {
          const text = window.prompt('批注内容：', '')
          if (!text || !text.trim()) return
          await artOp(() => api.artifacts.comment({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, text }), '批注已添加')
        },
      }))
      moreBody.appendChild(iconBtn('arrow-up', '上移节点', { sm: true, onClick: () => { void artOp(() => api.artifacts.moveBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, dir: 'up' }), '已上移') } }))
      moreBody.appendChild(iconBtn('arrow-down', '下移节点', { sm: true, onClick: () => { void artOp(() => api.artifacts.moveBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id, dir: 'down' }), '已下移') } }))
      if (!isOutlineNode) {
        moreBody.appendChild(iconBtn('trash', '删除该内容块', {
          sm: true,
          tone: 'danger',
          onClick: async () => {
            if (b.locked) { toast('该块已锁定，解锁后才能删除', { kind: 'warn' }); return }
            await artOp(() => api.artifacts.removeBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, blockId: b.id }), '已删除')
          },
        }))
      }
      moreBody.appendChild(iconBtn('plus', '在下方新增内容块', {
        sm: true,
        onClick: () => {
          void artOp(() => api.artifacts.addBlock({ projectId: _artState.projectId, artifactId: _artState.artifactId, block: { type: 'paragraph', text: '', origin: 'source' }, afterId: b.id }), '已新增内容块')
        },
      }))
      more.appendChild(moreBody)

      const ta = document.createElement('textarea')
      ta.className = 'art-textarea'
      ta.placeholder = '在这里编辑内容…'
      ta.value = String(b.text === undefined || b.text === null ? '' : b.text)
      ta.rows = Math.max(2, Math.min(12, ta.value.split('\n').length + 1))
      ta.disabled = Boolean(b.locked)
      ta.setAttribute('aria-label', '内容块文本')
      ta.addEventListener('input', () => {
        b.text = ta.value
        ta.rows = Math.max(2, Math.min(12, ta.value.split('\n').length + 1))
        scheduleArtSave(b.id, { text: ta.value })
      })
      ta.addEventListener('blur', () => { void flushArtPending() })
      card.appendChild(ta)

      if (isOutlineNode) {
        const actions = el('div', 'art-block-actions')
        const addChildBtn = artBtn('＋添加子节点', 'btn btn-inline', async () => {
          await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'addNode', parentId: b.id, text: '新子节点' }), '已添加子节点')
        }, { disabled: Boolean(b.locked) })
        addChildBtn.id = 'art-node-addchild-' + b.id
        actions.appendChild(addChildBtn)
        const delNodeBtn = artBtn('删除节点', 'btn btn-inline art-node-delete-danger', async () => {
          const countDesc = (node) => {
            let n = 0
            for (const c of (Array.isArray(node && node.children) ? node.children : [])) n += 1 + countDesc(c)
            return n
          }
          const desc = countDesc(b)
          const isRoot = !nodeParentMap.get(b.id)
          const nm = b.text ? `「${String(b.text).slice(0, 30)}」` : '该节点'
          const msg = desc > 0 ? `将删除${isRoot ? '根节点' : '节点'}${nm}及其 ${desc} 个子节点，是否继续？` : `将删除${isRoot ? '根节点' : '节点'}${nm}，是否继续？`
          if (!window.confirm(msg)) return
          await artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'removeNode', nodeId: b.id }), '已删除节点')
        }, { disabled: Boolean(b.locked) })
        delNodeBtn.id = 'art-node-del-' + b.id
        actions.appendChild(delNodeBtn)
        card.appendChild(actions)
      }

      if (ent.isNode && art.module === 'outline' && api && api.modules && typeof api.modules.outlineEdit === 'function') {
        const noteIn = document.createElement('input')
        noteIn.className = 'proj-input art-node-note'
        noteIn.id = 'art-node-note-' + b.id
        noteIn.placeholder = '节点笔记（可选）'
        noteIn.value = String(b.note || '')
        noteIn.disabled = Boolean(b.locked)
        noteIn.setAttribute('aria-label', '节点笔记')
        noteIn.addEventListener('change', () => { void artOp(() => api.modules.outlineEdit({ projectId: _artState.projectId, artifactId: _artState.artifactId, action: 'updateNode', nodeId: b.id, patch: { note: noteIn.value } }), '已保存节点笔记') })
        moreBody.appendChild(noteIn)
      }
      card.appendChild(more)

      const comments = b.attrs && Array.isArray(b.attrs.comments) ? b.attrs.comments : []
      if (comments.length) {
        const cwrap = el('div', 'art-comments')
        for (const c of comments) cwrap.appendChild(el('div', 'art-comment', `批注（${c.author || 'user'}）：${c.text || ''}`))
        card.appendChild(cwrap)
      }
      artApplyGlow(card, 'block:' + (b.id || ''))
      blocksWrap.appendChild(card)
    }
    root.appendChild(blocksWrap)
    if (art.module === 'advice') root.appendChild(renderArtQuizPanel(art))
    // Bug51：默认首屏顺序重排 + 高级手动工具默认折叠
    const advTools = el('details', 'art-advanced-tools')
    advTools.id = 'art-advanced-tools'
    advTools.open = Boolean(_artState.advancedOpen)
    advTools.appendChild(el('summary', null, '高级手动工具（可选）'))
    const advBody = el('div', 'art-advanced-body')
    advTools.appendChild(advBody)
    const analysisEl = root.querySelector('#art-analysis')
    const citationEl = root.querySelector('#art-citation-result')
    const statementEl = root.querySelector('#art-ai-statement-panel')
    const diffEl = root.querySelector('#art-diff')
    for (const node of [m4Panel, m5Panel, analysisEl, citationEl, statementEl, diffEl, expRecWrap]) {
      if (node) advBody.appendChild(node)
    }
    advTools.addEventListener('toggle', () => { _artState.advancedOpen = advTools.open })
    root.appendChild(advTools)
    if (blocksWrap && verLine && verLine.parentNode === root) root.insertBefore(blocksWrap, verLine)
    const previewFrame = root.querySelector('.art-preview')
    if (previewFrame && blocksWrap) root.insertBefore(previewFrame, blocksWrap)
    for (const key of Array.from(_artState.glow.keys())) {
      if (key.startsWith('panel:')) { const elx = document.getElementById(key.slice(6)); if (elx) artApplyGlow(elx, key) }
    }
    if (_artState.glow.has('export:last')) { const ex = document.getElementById('art-export-result'); if (ex) artApplyGlow(ex, 'export:last') }
    if (_artState.uiEnterPending) {
      _artState.uiEnterPending = false
      uiStaggerIn(root)
    }
  }

  /* ---------- M2b：模板中心 ---------- */

  let _tplState = { templates: [], brands: [], form: null, brandForm: null, lastExport: '' }

  async function fillArtExportRecords(wrap) {
    if (!wrap || !api || !api.exports || typeof api.exports.list !== 'function') return
    try {
      const r = await api.exports.list()
      if (!wrap.isConnected) return
      wrap.textContent = ''
      const recs = r && r.ok && Array.isArray(r.records) ? r.records.slice(0, 8) : []
      wrap.appendChild(el('div', 'pane-title', '导出记录'))
      if (!recs.length) { wrap.appendChild(el('div', 'proj-empty-sm', '还没有导出记录，导出后会出现在这里')); return }
      for (const rec of recs) {
        const row = el('div', 'art-export-record-row')
        const base = String(rec.path || '').split(/[\\/]/).pop() || ''
        const title = rec.artifactId === _artState.artifactId && _artState.artifact ? (_artState.artifact.title || '当前产物') : base
        row.appendChild(el('span', 'art-export-record-main', `${title} · v${rec.version || 0} · ${String(rec.format || '').toUpperCase()} · ${base} · ${rec.createdAt ? new Date(rec.createdAt).toLocaleString('zh-CN') : ''}`))
        row.appendChild(iconBtn('external-link', '打开导出文件', {
          cls: 'icon-btn sm', tip: '用系统默认程序打开这个导出文件。',
          onClick: async () => {
            const rr = await api.exports.open({ id: rec.id })
            if (!rr || !rr.ok) toast((rr && (rr.message || rr.error)) || '打开失败（文件可能已被移动或删除）', { kind: 'warn' })
          },
        }))
        row.appendChild(iconBtn('folder-open', '在文件夹中显示导出文件', {
          cls: 'icon-btn sm', tip: '在文件夹中显示这个导出文件。',
          onClick: async () => {
            const rr = await api.exports.reveal({ id: rec.id })
            if (!rr || !rr.ok) toast((rr && (rr.message || rr.error)) || '定位失败（文件可能已被移动或删除）', { kind: 'warn' })
          },
        }))
        wrap.appendChild(row)
      }
    } catch {}
  }

  async function openTemplatesModal() {
    openModal('modal-templates')
    await refreshTemplatesModal()
  }

  async function refreshTemplatesModal() {
    if (!api || !api.templates) return
    const root = document.getElementById('tpl-root')
    if (root) root.textContent = '正在加载模板…'
    try {
      const [l, b] = await Promise.all([api.templates.list({}), api.templates.brand && typeof api.templates.brand.list === 'function' ? api.templates.brand.list() : Promise.resolve({ ok: true, brands: [] })])
      _tplState.templates = l && l.ok && Array.isArray(l.templates) ? l.templates : []
      _tplState.brands = b && b.ok && Array.isArray(b.brands) ? b.brands : []
      renderTemplatesModal()
    } catch (e) {
      if (root) root.textContent = ''
      toast('读取模板失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
    }
  }

  function tplOpenForm(t) {
    _tplState.form = t ? { id: t.id || '', name: t.name || '', module: t.module || 'summary', role: t.role || 'both', description: t.description || '', promptFragment: t.promptFragment || '', blueprint: JSON.stringify(Array.isArray(t.blueprint) ? t.blueprint : [{ title: '主要内容', blocks: [{ type: 'paragraph' }] }], null, 2), error: '' } : { id: '', name: '', module: 'summary', role: 'both', description: '', promptFragment: '', blueprint: '[{"title":"主要内容","blocks":[{"type":"paragraph"}]}]', error: '' }
    renderTemplatesModal()
  }

  function renderTemplatesModal() {
    const root = document.getElementById('tpl-root')
    if (!root) return
    root.innerHTML = ''

    const builtinN = _tplState.templates.filter((t) => t.builtin).length
    const userN = _tplState.templates.filter((t) => !t.builtin).length
    const bar = el('div', 'proj-toolbar tpl-toolbar')
    bar.appendChild(el('span', 'field-tip', `内置模板 ${builtinN} 个 · 自定义模板 ${userN} 个 · 品牌包 ${_tplState.brands.length} 个`))
    bar.appendChild(iconBtn('plus', '新建模板', { id: 'btn-tpl-new', tip: '新建一个自定义模板（名称/模块/角色/描述/结构）。', onClick: () => tplOpenForm(null) }))
    const impIn = document.createElement('input')
    impIn.type = 'file'; impIn.id = 'tpl-import-file'; impIn.accept = '.json,application/json'; impIn.hidden = true
    impIn.addEventListener('change', async () => {
      const f = impIn.files && impIn.files[0]
      if (!f) return
      try {
        const text = await f.text()
        const r = await api.templates.import({ package: text })
        if (r && r.ok) toast(`已导入模板 ${(r.imported || []).length} 个${(r.errors || []).length ? '，失败 ' + r.errors.length + ' 个' : ''}`)
        else toast('导入模板失败：' + ((r && (r.message || r.error)) || '格式不受支持'), { kind: 'warn' })
      } catch (e) { toast('读取模板文件失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
      impIn.value = ''
      await refreshTemplatesModal()
    })
    bar.appendChild(impIn)
    bar.appendChild(iconBtn('upload', '导入模板 JSON', { id: 'btn-tpl-import', tip: '从本机选择模板包 JSON 导入为自定义模板。', onClick: () => impIn.click() }))
    bar.appendChild(iconBtn('download', '导出全部模板 JSON', {
      id: 'btn-tpl-export-all', tip: '导出全部模板包到本机导出目录（data/exports）。',
      onClick: async () => {
        const r = await api.templates.exportFile({ kind: 'templates' })
        if (r && r.ok) { _tplState.lastExport = r.file; toast('已导出模板包：' + r.file); renderTemplatesModal() } else toast('导出失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
      },
    }))
    bar.appendChild(iconBtn('refresh', '刷新模板列表', { id: 'btn-tpl-refresh', tip: '重新读取内置与自定义模板。', onClick: () => refreshTemplatesModal() }))
    bar.appendChild(iconBtn('rotate-ccw', '重置内置模板', {
      id: 'btn-tpl-reset', tone: 'danger', tip: '清除所有自定义模板并恢复内置模板（自动备份到 data/templates）。',
      onClick: async () => {
        if (!window.confirm('将清除所有自定义模板（自动备份到 data/templates 目录），内置模板保留。继续？')) return
        const r = await api.templates.resetBuiltin()
        if (r && r.ok) { toast('已重置内置模板'); await refreshTemplatesModal() } else toast('重置失败', { kind: 'warn' })
      },
    }))
    root.appendChild(bar)
    if (_tplState.lastExport) root.appendChild(el('div', 'field-tip', '最近导出模板包：' + _tplState.lastExport))

    if (_tplState.form) {
      const f = _tplState.form
      const box = el('div', 'tpl-form')
      box.id = 'tpl-form'
      const fname = el('input', 'inp'); fname.id = 'tpl-form-name'; fname.placeholder = '模板名称（必填）'; fname.value = f.name
      const fmod = document.createElement('select'); fmod.className = 'sel'; fmod.id = 'tpl-form-module'
      for (const [v, t] of [['summary', '课程总结'], ['outline', '知识导图'], ['advice', '学习建议'], ['courseware', '教学课件'], ['slides', '演示文稿'], ['research', '学术研究'], ['paper', '论文写作'], ['booknotes', '读书笔记']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; fmod.appendChild(o) }
      fmod.value = f.module
      const frole = document.createElement('select'); frole.className = 'sel'; frole.id = 'tpl-form-role'
      for (const [v, t] of [['both', '通用'], ['student', '学生'], ['teacher', '教师']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; frole.appendChild(o) }
      frole.value = f.role
      const fdesc = el('input', 'inp'); fdesc.id = 'tpl-form-desc'; fdesc.placeholder = '描述（可选）'; fdesc.value = f.description
      const fprompt = el('textarea', 'inp'); fprompt.id = 'tpl-form-prompt'; fprompt.rows = 2; fprompt.placeholder = '提示词片段（可选）'; fprompt.value = f.promptFragment
      const fbp = document.createElement('textarea'); fbp.className = 'inp'; fbp.id = 'tpl-form-blueprint'; fbp.rows = 4; fbp.value = f.blueprint; fbp.placeholder = '模板结构 JSON 数组（如 [{"title":"主要内容","blocks":[{"type":"paragraph"}]}]）'
      const err = el('div', 'new-proj-error', f.error || ''); err.id = 'tpl-form-error'; err.hidden = !f.error
      const row = el('div', 'proj-toolbar')
      row.append(fmod, frole)
      box.append(el('div', 'pane-title', f.id ? '编辑自定义模板' : '新建自定义模板'), fname, row, fdesc, fprompt, fbp, err)
      const acts = el('div', 'proj-actions')
      acts.appendChild(projBtn('保存模板', 'btn primary', async () => {
        const name = fname.value.trim()
        if (!name) { f.error = '请填写模板名称'; renderTemplatesModal(); return }
        let blueprint
        try { blueprint = JSON.parse(fbp.value || '[]') } catch { f.error = '模板结构需为合法 JSON 数组'; renderTemplatesModal(); return }
        if (!Array.isArray(blueprint)) { f.error = '模板结构需为 JSON 数组'; renderTemplatesModal(); return }
        const tpl = { name, module: fmod.value, role: frole.value, description: fdesc.value.trim(), promptFragment: fprompt.value.trim(), blueprint }
        if (f.id) tpl.id = f.id
        const r = await api.templates.save({ template: tpl })
        if (r && r.ok) { _tplState.form = null; toast('模板已保存'); await refreshTemplatesModal() } else { f.error = (r && (r.message || r.error)) || '保存失败'; renderTemplatesModal() }
      }))
      acts.appendChild(projBtn('取消', 'btn', () => { _tplState.form = null; renderTemplatesModal() }))
      box.appendChild(acts)
      root.appendChild(box)
    }

    const groups = new Map()
    for (const t of _tplState.templates) {
      if (!groups.has(t.module)) groups.set(t.module, [])
      groups.get(t.module).push(t)
    }
    for (const [mod, arr] of groups) {
      root.appendChild(el('div', 'pane-title', `${ART_MODULE_LABEL[mod] || mod}（${arr.length}）`))
      const list = el('div', 'tpl-list')
      for (const t of arr) {
        const row = el('div', 'tpl-row')
        row.dataset.templateId = t.id
        row.appendChild(el('span', 'tpl-name', t.name || t.id))
        row.appendChild(el('span', 'proj-kind-tag', t.kind || 'template'))
        row.appendChild(el('span', 'tpl-role', t.role === 'teacher' ? '教师' : (t.role === 'student' ? '学生' : '通用')))
        row.appendChild(el('span', 'tpl-desc', t.description || (Array.isArray(t.blueprint) ? t.blueprint.map((b) => b.title).filter(Boolean).join(' → ') : '')))
        row.appendChild(el('span', 'tpl-ver', `v${t.version || 1}${t.builtin ? '' : ' · 自定义'}`))
        const acts = el('span', 'tpl-actions')
        if (!t.builtin) {
          acts.appendChild(iconBtn('pencil', '编辑模板', { cls: 'icon-btn sm', tip: '编辑这个自定义模板（保存后版本号 +1）。', onClick: () => tplOpenForm(t) }))
        }
        acts.appendChild(iconBtn('copy', '复制为自定义模板', { cls: 'icon-btn sm', tip: '复制为新的自定义模板，不改原模板。', onClick: async () => {
          const copy = { name: `${t.name || t.id}（副本）`, module: t.module, role: t.role || 'both', description: t.description || '', promptFragment: t.promptFragment || '', blueprint: Array.isArray(t.blueprint) ? t.blueprint : [{ title: '主要内容', blocks: [{ type: 'paragraph' }] }] }
          const r = await api.templates.save({ template: copy })
          if (r && r.ok) { toast('已复制为自定义模板'); await refreshTemplatesModal() } else toast('复制失败：' + ((r && (r.message || r.error)) || '未知错误'), { kind: 'warn' })
        } }))
        acts.appendChild(iconBtn('download', '导出该模板 JSON', { cls: 'icon-btn sm', tip: '导出这个模板为 JSON 文件（data/exports）。', onClick: async () => {
          const r = await api.templates.exportFile({ kind: 'templates', ids: [t.id] })
          if (r && r.ok) { _tplState.lastExport = r.file; toast('已导出模板：' + r.file); renderTemplatesModal() } else toast('导出失败', { kind: 'warn' })
        } }))
        if (!t.builtin) {
          acts.appendChild(iconBtn('trash', '删除自定义模板', { cls: 'icon-btn sm', tone: 'danger', tip: '删除这个自定义模板（内置模板不可删除）。', onClick: async () => {
            if (!window.confirm(`删除自定义模板「${t.name || t.id}」？`)) return
            const r = await api.templates.remove({ id: t.id })
            if (r && r.ok) { toast('已删除模板'); await refreshTemplatesModal() } else toast('删除失败：' + ((r && (r.message || r.error)) || '内置模板不可删除'), { kind: 'warn' })
          } }))
        }
        row.appendChild(acts)
        list.appendChild(row)
      }
      root.appendChild(list)
    }

    root.appendChild(el('div', 'pane-title', `品牌包（${_tplState.brands.length}）`))
    const bbar = el('div', 'proj-toolbar')
    bbar.appendChild(iconBtn('plus', '新建品牌包', { id: 'btn-brand-new', tip: '新建品牌包（主色/辅色/字体/页脚等）。', onClick: () => { _tplState.brandForm = { id: '', name: '', logoPath: '', primary: '#4d6bfe', secondary: '#8a8f98', fontFamily: '', footer: '', error: '' }; renderTemplatesModal() } }))
    const bImp = document.createElement('input'); bImp.type = 'file'; bImp.id = 'brand-import-file'; bImp.accept = '.json,application/json'; bImp.hidden = true
    bImp.addEventListener('change', async () => {
      const f = bImp.files && bImp.files[0]; if (!f) return
      try {
        const text = await f.text()
        const r = await api.templates.brand.import({ package: text })
        if (r && r.ok) toast(`已导入品牌包 ${(r.imported || []).length} 个`)
        else toast('导入品牌包失败：' + ((r && (r.message || r.error)) || '格式不受支持'), { kind: 'warn' })
      } catch (e) { toast('读取品牌包文件失败：' + (e && e.message ? e.message : e), { kind: 'warn' }) }
      bImp.value = ''
      await refreshTemplatesModal()
    })
    bbar.appendChild(bImp)
    bbar.appendChild(iconBtn('upload', '导入品牌包 JSON', { id: 'btn-brand-import', tip: '从本机选择品牌包 JSON 导入。', onClick: () => bImp.click() }))
    bbar.appendChild(iconBtn('download', '导出全部品牌包 JSON', { id: 'btn-brand-export-all', tip: '导出全部品牌包到 data/exports。', onClick: async () => {
      const r = await api.templates.exportFile({ kind: 'brands' })
      if (r && r.ok) { _tplState.lastExport = r.file; toast('已导出品牌包：' + r.file); renderTemplatesModal() } else toast('导出失败', { kind: 'warn' })
    } }))
    root.appendChild(bbar)
    if (_tplState.brandForm) {
      const b = _tplState.brandForm
      const box = el('div', 'tpl-form'); box.id = 'brand-form'
      const bn = el('input', 'inp'); bn.id = 'brand-form-name'; bn.placeholder = '品牌包名称（必填）'; bn.value = b.name || ''
      const bp = el('input', 'inp'); bp.id = 'brand-form-primary'; bp.placeholder = '主色（如 #4d6bfe）'; bp.value = b.primary || ''
      const bs = el('input', 'inp'); bs.id = 'brand-form-secondary'; bs.placeholder = '辅色（如 #8a8f98）'; bs.value = b.secondary || ''
      const bf = el('input', 'inp'); bf.id = 'brand-form-font'; bf.placeholder = '字体（可选）'; bf.value = b.fontFamily || ''
      const bl = el('input', 'inp'); bl.id = 'brand-form-logo'; bl.placeholder = 'Logo 路径（可选）'; bl.value = b.logoPath || ''
      const bft = el('input', 'inp'); bft.id = 'brand-form-footer'; bft.placeholder = '页脚（可选）'; bft.value = b.footer || ''
      const err = el('div', 'new-proj-error', b.error || ''); err.id = 'brand-form-error'; err.hidden = !b.error
      box.append(el('div', 'pane-title', b.id ? '编辑品牌包' : '新建品牌包'), bn, bp, bs, bf, bl, bft, err)
      const acts = el('div', 'proj-actions')
      acts.appendChild(projBtn('保存品牌包', 'btn primary', async () => {
        if (!bn.value.trim()) { b.error = '请填写品牌包名称'; renderTemplatesModal(); return }
        const brand = { name: bn.value.trim(), primary: bp.value.trim(), secondary: bs.value.trim(), fontFamily: bf.value.trim(), logoPath: bl.value.trim(), footer: bft.value.trim() }
        if (b.id) brand.id = b.id
        const r = await api.templates.brand.save({ brand })
        if (r && r.ok) { _tplState.brandForm = null; toast('品牌包已保存'); await refreshTemplatesModal() } else { b.error = (r && (r.message || r.error)) || '保存失败'; renderTemplatesModal() }
      }))
      acts.appendChild(projBtn('取消', 'btn', () => { _tplState.brandForm = null; renderTemplatesModal() }))
      box.appendChild(acts)
      root.appendChild(box)
    }
    if (!_tplState.brands.length) root.appendChild(el('div', 'proj-empty-sm', '还没有自定义品牌包（logo / 主色 / 辅色 / 字体 / 页脚）'))
    else {
      const blist = el('div', 'tpl-list')
      for (const b of _tplState.brands) {
        const row = el('div', 'tpl-row'); row.dataset.brandId = b.id
        row.appendChild(el('span', 'tpl-name', b.name || b.id))
        row.appendChild(el('span', 'tpl-desc', `主色 ${b.primary || ''} · 辅色 ${b.secondary || ''}${b.footer ? ' · 页脚 ' + b.footer : ''}`))
        const acts = el('span', 'tpl-actions')
        acts.appendChild(iconBtn('pencil', '编辑品牌包', { cls: 'icon-btn sm', tip: '编辑这个品牌包。', onClick: () => { _tplState.brandForm = { ...b, error: '' }; renderTemplatesModal() } }))
        acts.appendChild(iconBtn('download', '导出该品牌包 JSON', { cls: 'icon-btn sm', tip: '导出这个品牌包 JSON。', onClick: async () => {
          const r = await api.templates.exportFile({ kind: 'brands', ids: [b.id] })
          if (r && r.ok) { _tplState.lastExport = r.file; toast('已导出品牌包：' + r.file); renderTemplatesModal() } else toast('导出失败', { kind: 'warn' })
        } }))
        acts.appendChild(iconBtn('trash', '删除品牌包', { cls: 'icon-btn sm', tone: 'danger', tip: '删除这个品牌包。', onClick: async () => {
          if (!window.confirm(`删除品牌包「${b.name || b.id}」？`)) return
          const r = await api.templates.brand.remove({ id: b.id })
          if (r && r.ok) { toast('已删除品牌包'); await refreshTemplatesModal() } else toast('删除失败', { kind: 'warn' })
        } }))
        row.appendChild(acts)
        blist.appendChild(row)
      }
      root.appendChild(blist)
    }
  }

  /* ---------- M2c：角色与学习者画像 ---------- */

  let _profileState = { profile: null, role: null, notice: null }

  async function openProfileModal() {
    _profileState.notice = null
    openModal('modal-profile')
    await refreshProfileModal()
  }

  async function refreshProfileModal() {
    if (!api || !api.profile) return
    const root = document.getElementById('profile-root')
    if (root) root.textContent = '正在读取画像…'
    try {
      const r = await api.profile.get()
      _profileState.profile = r && r.ok ? r.profile : null
      _profileState.role = _profileState.profile && _profileState.profile.role ? _profileState.profile.role : null
      renderProfileModal()
    } catch (e) {
      if (root) root.textContent = ''
      toast('读取画像失败：' + (e && e.message ? e.message : e), { kind: 'warn' })
    }
  }

  function renderProfileModal() {
    const root = document.getElementById('profile-root')
    if (!root) return
    const keepScroll = _profileState.scrollTop || 0
    root.innerHTML = ''
    const p = _profileState.profile || {}
    const scroll = el('div', 'profile-scroll')
    root.appendChild(scroll)



    const note = el('div', 'profile-note')
    note.id = 'profile-notice'
    note.setAttribute('role', 'status')
    const setNotice = (text, kind) => {
      _profileState.notice = text ? { text: String(text), kind: kind || 'ok' } : null
      note.hidden = !text
      note.className = 'profile-note' + (kind ? ' ' + kind : '')
      note.textContent = text ? String(text) : ''
    }
    if (_profileState.notice && _profileState.notice.text) {
      note.hidden = false
      note.className = 'profile-note' + (_profileState.notice.kind ? ' ' + _profileState.notice.kind : '')
      note.textContent = _profileState.notice.text
    } else {
      note.hidden = true
    }
    scroll.appendChild(note)

    const mkField = (labelText, inputEl, hintText, exampleText) => {
      const f = el('div', 'field profile-field')
      f.appendChild(el('label', '', labelText))
      f.appendChild(inputEl)
      const tip = el('div', 'field-tip profile-field-tip')
      tip.appendChild(el('span', 'profile-field-hint', hintText || ''))
      if (exampleText) tip.appendChild(el('span', 'profile-field-example', ' 例：' + exampleText))
      f.appendChild(tip)
      return f
    }

    // ---- 身份 ----
    const groupId = el('div', 'profile-group')
    groupId.appendChild(el('div', 'profile-group-title', '身份'))
    const roleField = el('div', 'field profile-field')
    roleField.appendChild(el('label', '', '角色'))
    const roleRow = el('div', 'profile-role-row')
    const roleButtons = []
    for (const [val, label, desc] of [['student', '学生自学', '偏重理解、练习与复习'], ['teacher', '教师备课', '偏重教案、课件与课堂设计']]) {
      const b = projBtn(label + ' · ' + desc, 'btn profile-role-btn' + (_profileState.role === val ? ' active' : ''), () => {
        _profileState.role = val
        for (const rb of roleButtons) rb.classList.toggle('active', rb.dataset.role === val)
      })
      b.dataset.role = val
      roleButtons.push(b)
      roleRow.appendChild(b)
    }
    roleField.appendChild(roleRow)

    groupId.appendChild(roleField)

    const stageIn = document.createElement('input')
    stageIn.id = 'profile-stage'
    stageIn.placeholder = '如：本科 / 高中 / 初中'
    stageIn.value = p.stage || ''
    const majorIn = document.createElement('input')
    majorIn.id = 'profile-major'
    majorIn.placeholder = '如：计算机科学 / 大学物理'
    majorIn.value = p.major || ''
    const idGrid = el('div', 'profile-fields-grid')
    idGrid.appendChild(mkField('学段', stageIn, '', '如：高中 / 本科'))
    idGrid.appendChild(mkField('专业 / 学科', majorIn, '影响术语与案例领域。', '计算机 → 算法与代码案例'))
    groupId.appendChild(idGrid)
    scroll.appendChild(groupId)

    // ---- 目标 ----
    const groupGoal = el('div', 'profile-group')
    groupGoal.appendChild(el('div', 'profile-group-title', '目标'))
    const goalsIn = document.createElement('input')
    goalsIn.id = 'profile-goals'
    goalsIn.placeholder = '如：期末复习、考研、备课（逗号分隔）'
    goalsIn.value = Array.isArray(p.goals) ? p.goals.join('、') : ''
    groupGoal.appendChild(mkField('学习 / 教学目标', goalsIn, '决定总结与建议的侧重点。', '期末复习 → 考点与易错；考研 → 知识框架与真题'))
    const levelSel = document.createElement('select')
    levelSel.className = 'sel'
    levelSel.id = 'profile-level'
    for (const v of ['', '零基础', '基础', '进阶', '考研', '教师备课']) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = v || '不指定'
      levelSel.appendChild(o)
    }
    levelSel.value = p.level || ''
    const langSel = document.createElement('select')
    langSel.className = 'sel'
    langSel.id = 'profile-language'
    for (const [v, t] of [['zh-CN', '简体中文'], ['en', 'English'], ['zh-TW', '繁體中文']]) {
      const o = document.createElement('option')
      o.value = v
      o.textContent = t
      langSel.appendChild(o)
    }
    langSel.value = p.language || 'zh-CN'
    const goalGrid = el('div', 'profile-fields-grid')
    goalGrid.appendChild(mkField('当前水平', levelSel, '决定讲解起点与难度。', '零基础 → 先补前置概念'))
    goalGrid.appendChild(mkField('输出语言', langSel, '影响生成文本的语言。', 'English → 生成英文内容'))
    groupGoal.appendChild(goalGrid)
    scroll.appendChild(groupGoal)

    // 危险区：清空画像（二次确认）
    const danger = el('div', 'profile-danger-zone')
    danger.appendChild(el('div', 'profile-danger-title', '危险操作'))
    danger.appendChild(el('div', 'field-tip', '清空会删除角色、学段、目标、掌握度记录与错题本，且不可恢复。'))
    const clearBtn = projBtn('清空画像', 'btn danger', () => { confirmRow.hidden = false; clearBtn.hidden = true })
    clearBtn.id = 'btn-profile-clear'
    const confirmRow = el('div', 'profile-confirm-row')
    confirmRow.hidden = true
    confirmRow.appendChild(el('span', 'profile-confirm-text', '确定清空画像（角色、学段、掌握度、错题本）？'))
    const yesBtn = projBtn('确认清空', 'btn danger', async () => {
      const r = await api.profile.clear()
      if (r && r.ok) {
        _profileState.profile = r.profile
        _profileState.role = null
        _profileState.notice = { text: '画像已清空', kind: 'ok' }
        _profileState.scrollTop = 0
        renderProfileModal()
      } else setNotice('清空失败：' + ((r && (r.error || r.message)) || '未知错误'), 'bad')
    })
    yesBtn.id = 'btn-profile-clear-confirm'
    const noBtn = projBtn('取消', 'btn', () => { confirmRow.hidden = true; clearBtn.hidden = false })
    confirmRow.append(yesBtn, noBtn)
    danger.append(clearBtn, confirmRow)
    scroll.appendChild(danger)

    const masteryN = Object.keys(p.mastery || {}).length
    const errorN = Array.isArray(p.errorBook) ? p.errorBook.length : 0
    const summary = el('div', 'profile-summary')
    summary.appendChild(el('div', 'field-tip', p.updatedAt ? `最近更新：${new Date(p.updatedAt).toLocaleString('zh-CN')} · 掌握度记录 ${masteryN} 条 · 错题本 ${errorN} 条` : '尚未保存过画像 · 掌握度记录 0 条 · 错题本 0 条'))
    if (!masteryN && !errorN) summary.appendChild(el('div', 'profile-empty-tip', '完成一次自测后，这里会出现掌握度与错题；目前可以先填写上面的身份与目标。'))
    scroll.appendChild(summary)

    // 固定底部主操作栏（不随内容滚动）
    const footer = el('div', 'profile-footer')
    const saveBtn = projBtn('保存', 'btn primary', async () => {
      if (!_profileState.role) {
        setNotice('请先选择角色（学生自学 / 教师备课）', 'warn')
        try { scroll.scrollTop = 0; note.scrollIntoView({ block: 'nearest' }) } catch {}
        const firstRole = roleButtons[0]
        if (firstRole) { try { firstRole.focus() } catch {} }
        return
      }
      const goals = goalsIn.value.split(/[,，、;；\s]+/).map((s) => s.trim()).filter(Boolean)
      const r = await api.profile.set({ role: _profileState.role, stage: stageIn.value.trim(), major: majorIn.value.trim(), goals, level: levelSel.value, language: langSel.value })
      if (r && r.ok) {
        _profileState.profile = r.profile
        _profileState.notice = { text: '画像已保存（仅保存在本机 data/profile.json）', kind: 'ok' }
        _profileState.scrollTop = scroll.scrollTop
        renderProfileModal()
      } else setNotice('保存失败：' + ((r && (r.error || r.message)) || '未知错误'), 'bad')
    })
    saveBtn.id = 'btn-profile-save'
    const skipBtn = projBtn('跳过', 'btn', () => { closeModal('modal-profile') })
    skipBtn.id = 'btn-profile-skip'
    skipBtn.title = '不保存任何内容，直接关闭'
    footer.append(saveBtn, skipBtn)
    root.appendChild(footer)
    if (keepScroll) { try { scroll.scrollTop = keepScroll } catch {} }
  }

  /* ---------- 启动 ---------- */

  // 第104轮（v1.15.6 §13）：未捕获异常落盘便于定位，同时保持页面可继续使用
  try {
    window.addEventListener('error', (ev) => {
      try {
        if (api && typeof api.log === 'function') api.log('[renderer:error] ' + String((ev && ev.message) || 'error').slice(0, 200) + ' @' + String((ev && ev.filename) || '').slice(-80) + ':' + String((ev && ev.lineno) || 0))
      } catch {}
    })
    window.addEventListener('unhandledrejection', (ev) => {
      try {
        const r = ev && ev.reason
        if (api && typeof api.log === 'function') api.log('[renderer:unhandledrejection] ' + String((r && (r.stack || r.message)) || r).slice(0, 240))
      } catch {}
    })
  } catch {}

  // 011 §3.1：initTheme 必须先于 mountIcons（#theme-ico 的初始 <i data-ico="moon"> 由主题接管）
  initTheme()
  initGlobalTooltips()
  initUiMotionGlobal()
  mountIcons()
  mountTips()
  initPressFeedback()
  initSidebar()
  initChatContextMenu()
  initChatList()
  initComposer()
  initCoursePicker()
  try { initComposerFocusGlow() } catch {}
  initDragOver()
  initModals()
  initProjectsUi()
  initCommandPalette()
  mountUnsavedGuard()
  mountModelPicker()
  mountAiSettings()
  bindAccelHandlers()
  mountOtherSettings()
  mountDiskUsage()
  mountExpertPanel()
  mountExpertChips()
  mountOutline()
  initJumpLatest()
  initVersion()
  initUpdaterUi()
  initExternalAppend()
  initLogsChangedOnce()
  initCaptureEventsOnce()
  initTimestampJumpDelegation()
  refreshChats().then(async () => {
    if (Array.isArray(state.chats) && state.chats.length) openChat(state.chats[0].id)
    else renderThread()
    void refreshSidebarProjects()
    try {
      if (api && api.settings && typeof api.settings.load === 'function') state.settings = await api.settings.load()
      else if (api && api.settings && typeof api.settings.get === 'function') state.settings = await api.settings.get()
      applyExtStyleVars()
    } catch {}
    try { void probeCtxCapacity() } catch {}
  }).catch(() => renderThread())
  setTimeout(() => { autoCollapseBySize() }, 400)
})()
