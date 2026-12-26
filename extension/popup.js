'use strict'

const $ = (id) => document.getElementById(id)

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        const err = chrome.runtime.lastError
        if (err) resolve({ ok: false, error: err.message })
        else resolve(resp || { ok: false, error: 'no-response' })
      })
    } catch (err) {
      resolve({ ok: false, error: String(err && err.message ? err.message : err) })
    }
  })
}

function fmtTime(ms) {
  if (!ms) return '—'
  try {
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  } catch { return '—' }
}

function renderState(state) {
  const st = state || {}
  const connected = Boolean(st.connected)
  const dot = $('status-dot')
  dot.className = 'dot ' + (connected ? 'ok' : (st.lastError ? 'bad' : 'wait'))
  $('status-text').textContent = connected ? '已连接本机应用' : '未连接本机应用'
  $('meta-port').textContent = '端口：' + (st.port || '—')
  $('meta-version').textContent = '版本：' + (st.appVersion || st.version || '—')
  $('meta-instance').textContent = '实例：' + (st.instanceId ? String(st.instanceId).slice(0, 18) : '—')
  const portInput = $('port-input')
  if (portInput && document.activeElement !== portInput) portInput.value = st.port || 39516
  const bits = []
  if (st.lastHello) bits.push('握手 ' + fmtTime(st.lastHello))
  if (st.lastPollAt) bits.push('轮询 ' + fmtTime(st.lastPollAt))
  if (st.lastError) bits.push('错误：' + st.lastError)
  $('status-detail').textContent = bits.join(' · ') || '等待握手…'
  const job = st.lastJob
  const footJob = $('foot-job')
  if (job) {
    const ct = job.currentTime !== null && job.currentTime !== undefined ? ` · currentTime=${Number(job.currentTime).toFixed(2)}s` : ''
    const frame = job.ok && job.frameTitle ? ` · 帧:${String(job.frameTitle).slice(0, 16)}` : ''
    footJob.textContent = `最近任务：seek ${job.sec}s ${job.ok ? '成功' + ct + frame : '失败' + (job.error ? '(' + job.error + ')' : '')}`
    footJob.title = job.ok ? String(job.frameUrl || '') : String(job.error || '')
  } else {
    footJob.textContent = '最近任务：—'
    footJob.title = ''
  }
  renderPrecheck(st.lastPrecheck)
  if (st.lastCapture) {
    const c = st.lastCapture
    const map = { queued: '已入队', running: '处理中', done: '已完成', failed: '失败', canceled: '已取消' }
    const why = String(c.reason || c.detail || c.error || '').replace(/\s+/g, ' ').trim()
    if (c.ok && c.status === 'failed') {
      $('sniff-status').textContent = `最近下载任务：失败（${c.title || '视频'}）${why ? ' · ' + why.slice(0, 60) + (why.length > 60 ? '…' : '') : ''}`
    } else {
      $('sniff-status').textContent = c.ok
        ? `最近下载任务：${map[c.status] || c.status || '已提交'}（${c.title || '视频'}）${c.file ? ' · ' + String(c.file).split(/[\\/]/).pop() : ''}`
        : `最近下载提交失败：${why || '未知原因'}`
    }
  }
}

function renderPrecheck(pc) {
  const el = $('precheck-info')
  if (!el) return
  if (!pc) { el.textContent = '静默预检：等待页面加载…'; return }
  const bits = [
    `正文 ${Number(pc.textLen) || 0} 字`,
    pc.blocked ? '正文抓取不全' : '正文可读',
    `视频 ${Number(pc.videos) || 0} 个`,
    `资源 ${Number(pc.sniffCount) || 0} 个`,
  ]
  if (pc.blocked && pc.blockReason) bits.push(`原因：${pc.blockReason}`)
  if (pc.font && pc.font.detected) {
    const fromFrame = Boolean((pc.font.frameId !== undefined && pc.font.frameId !== null && pc.font.frameId !== 0) || pc.font.frameUrl)
    bits.push(`加密字体已解密 ${Number(pc.font.hit) || 0}/${Number(pc.font.total) || 0}（${pc.font.source || 'font-map'}${fromFrame ? ' · 子帧' : ''}）`)
  }
  if (pc.shotOk === true) bits.push('静默截图可用')
  else if (pc.shotOk === false) bits.push('静默截图失败：' + (pc.reason || '未知'))
  bits.push('预检 ' + fmtTime(pc.at))
  el.textContent = '静默预检：' + bits.join(' · ')
}

async function refreshState() {
  const r = await send({ type: 'sb-get-state' })
  if (r && r.ok) renderState(r.state)
}

async function refreshPage() {
  const r = await send({ type: 'sb-get-page' })
  if (r && r.ok && r.page) {
    const p = r.page
    $('page-title').textContent = p.pageTitle || '（无标题）'
    $('page-url').textContent = p.pageUrl || '—'
    const len = Number(p.pageTextLen || (p.pageText || '').length || 0)
    const vids = Number(p.videos || 0)
    const frameTag = p.frames && p.frames > 1 ? ` · 含 ${p.frames} 帧` : ''
    const vinfo = p.video
      ? ` · 当前 ${Number(p.video.currentTime || 0).toFixed(1)}s` + (p.video.duration ? ` / ${Number(p.video.duration).toFixed(1)}s` : '')
      : ''
    const pageInfo = $('page-info')
    pageInfo.textContent = `正文 ${len} 字 · 视频 ${vids} 个${frameTag}${vinfo}`
    pageInfo.title = p.videoFrameTitle ? `视频所在帧：${p.videoFrameTitle}` : ''
  } else {
    $('page-info').textContent = '读取页面失败：' + ((r && r.error) || '未知原因')
  }
}

async function refreshSniff(force) {
  const r = await send({ type: 'sb-sniff', force: Boolean(force) })
  const info = $('sniff-info')
  const list = $('sniff-list')
  if (!list) return
  list.textContent = ''
  if (!r || !r.ok) {
    if (info) info.textContent = '嗅探失败：' + ((r && r.error) || '未知原因')
    return
  }
  const items = Array.isArray(r.items) ? r.items : []
  if (info) info.textContent = items.length ? `识别到 ${items.length} 个视频资源（点击下载提交到应用转写）` : '未发现可下载的视频资源'
  items.forEach((it, idx) => {
    const row = document.createElement('div')
    row.className = 'res-row'
    // 第102轮（prompt-100 §4）：popup 嗅探列表也显示封面缩略图
    if (it.poster) {
      const img = document.createElement('img')
      img.className = 'res-thumb'
      img.alt = ''
      img.src = it.poster
      img.style.cssText = 'width:72px;height:42px;object-fit:cover;border-radius:6px;flex:none;background:#111;border:1px solid rgba(255,255,255,.12)'
      img.addEventListener('error', () => { try { const ph = document.createElement('span'); ph.className = 'res-thumb'; ph.textContent = '无封面'; ph.style.cssText = 'width:72px;height:42px;display:flex;align-items:center;justify-content:center;border-radius:6px;flex:none;background:#111;border:1px solid rgba(255,255,255,.12);font-size:11px;color:#999'; if (img.parentNode) img.parentNode.replaceChild(ph, img) } catch {} })
      row.appendChild(img)
    } else {
      const ph = document.createElement('span')
      ph.className = 'res-thumb'
      ph.textContent = '无封面'
      ph.style.cssText = 'width:72px;height:42px;display:flex;align-items:center;justify-content:center;border-radius:6px;flex:none;background:#111;border:1px solid rgba(255,255,255,.12);font-size:11px;color:#999'
      row.appendChild(ph)
    }
    const box = document.createElement('div')
    box.className = 'res-info'
    const name = document.createElement('div')
    name.className = 'res-name'
    name.textContent = it.title || `视频 ${idx + 1}`
    const meta = document.createElement('div')
    meta.className = 'res-meta'
    meta.textContent = [it.host || '', it.kind || '', it.isStream ? '流媒体' : ''].filter(Boolean).join(' · ')
    box.appendChild(name)
    box.appendChild(meta)
    row.appendChild(box)
    const btn = document.createElement('button')
    btn.className = 'btn primary res-btn'
    btn.type = 'button'
    btn.textContent = '下载'
    btn.addEventListener('click', async () => {
      btn.disabled = true
      btn.textContent = '提交中…'
      $('sniff-status').textContent = '正在提交下载转码任务…'
      const rr = await send({ type: 'sb-capture-lesson', srcs: it.src ? [it.src] : [], title: it.title || '', pageUrl: it.pageUrl || '', pageTitle: it.pageTitle || '', titleSource: it.titleSource || '' })
      btn.disabled = false
      btn.textContent = '下载'
      if (rr && rr.ok) $('sniff-status').textContent = rr.queued ? `已入队（第 ${rr.position || 1} 位）：${it.title || '视频'}` : `已提交下载转码：${it.title || '视频'}`
      else if (rr && rr.error === 'perf-test-required') $('sniff-status').textContent = '请先完成一次性能测试：' + (rr.message || '在应用中开始任意转码即可')
      else $('sniff-status').textContent = '提交失败：' + ((rr && rr.error) || '未知原因')
      refreshState()
    })
    row.appendChild(btn)
    list.appendChild(row)
  })
}

async function refreshTabsVideos() {
  const totalEl = $('tabs-total')
  const list = $('tabs-list')
  if (!totalEl || !list) return
  const r = await send({ type: 'sb-tabs-videos' })
  if (!r || !r.ok) {
    totalEl.textContent = '统计失败：' + ((r && r.error) || '未知原因')
    return
  }
  const tabs = Array.isArray(r.tabs) ? r.tabs : []
  totalEl.textContent = `所有网页共识别到 ${Number(r.total) || 0} 个视频资源（${tabs.length} 个标签页）`
  list.textContent = ''
  for (const t of tabs.slice(0, 5)) {
    const row = document.createElement('div')
    row.className = 'tab-row'
    const title = document.createElement('div')
    title.className = 'tab-row-title'
    title.textContent = t.title || '(无标题)'
    const url = document.createElement('div')
    url.className = 'tab-row-url'
    url.textContent = String(t.url || '').slice(0, 90)
    const cnt = document.createElement('div')
    cnt.className = 'tab-row-count' + (Number(t.count) > 0 ? ' has' : '')
    cnt.textContent = Number(t.count) > 0 ? `识别到 ${t.count} 个视频资源` : '未发现视频资源'
    row.appendChild(title)
    row.appendChild(url)
    row.appendChild(cnt)
    list.appendChild(row)
  }
}

async function refreshWebAccess() {
  const btn = $('btn-web-access')
  const hint = $('weba-hint')
  if (!btn) return
  const r = await send({ type: 'sb-web-access-state' })
  const enabled = !(r && r.ok && r.enabled === false)
  btn.dataset.state = enabled ? 'on' : 'off'
  btn.textContent = enabled ? '其他网站面板已开启（点击关闭）' : '其他网站面板已关闭（点击开启）'
  if (hint) {
    hint.textContent = enabled
      ? '任意网页都会出现「学伴答疑」面板，可截图提问；学习通页面始终常驻，不受此开关影响。'
      : '面板当前只在学习通页面显示；点一下即可让所有网页都显示「学伴答疑」。'
  }
}

async function toggleWebAccess() {
  const btn = $('btn-web-access')
  if (!btn) return
  const next = btn.dataset.state !== 'on'
  btn.disabled = true
  const r = await send({ type: 'sb-web-access-set', enabled: next })
  btn.disabled = false
  if (r && r.ok) await refreshWebAccess()
  else if ($('weba-hint')) $('weba-hint').textContent = '切换失败：' + ((r && r.error) || '未知原因')
}

function getAutoRecog() {
  return new Promise((resolve) => {
    try {
      if (!chrome.storage || !chrome.storage.local) return resolve(false)
      chrome.storage.local.get({ autoRecog: false }, (o) => resolve(Boolean(o && o.autoRecog)))
    } catch { resolve(false) }
  })
}

async function refreshAutoRecog() {
  const btn = $('btn-auto-recog')
  if (!btn) return
  const on = await getAutoRecog()
  btn.dataset.state = on ? 'on' : 'off'
  btn.textContent = on ? '自动识别：已开启（点击关闭）' : '自动识别：已关闭（点击开启）'
  btn.style.background = on ? 'rgba(69,96,232,.18)' : ''
  btn.style.color = on ? '#8ba3ff' : ''
  btn.style.borderColor = on ? 'rgba(69,96,232,.55)' : ''
  const hint = $('auto-hint')
  if (hint) {
    hint.textContent = on
      ? '已开启：面板打开时静默预检当前网页内容（不滚动页面）；每个 URL 只跑一次。'
      : '自动识别默认关闭；关闭时不会自动截图，只有你主动提问且正文抓取不全时才截图兜底。'
  }
}

async function toggleAutoRecog() {
  const btn = $('btn-auto-recog')
  if (!btn) return
  const next = btn.dataset.state !== 'on'
  btn.disabled = true
  try {
    await new Promise((resolve) => {
      try { chrome.storage.local.set({ autoRecog: next }, () => resolve(true)) } catch { resolve(false) }
    })
  } catch {}
  btn.disabled = false
  await refreshAutoRecog()
}

async function checkUpdateBanner() {
  const banner = $('update-banner')
  const textEl = $('update-banner-text')
  if (!banner) return
  const curVersion = (() => { try { return chrome.runtime.getManifest().version } catch { return '' } })()
  const r = await send({ type: 'sb-get-state' })
  const curInstance = r && r.ok && r.state ? String(r.state.instanceId || '') : ''
  const store = await new Promise((resolve) => {
    try { chrome.storage.local.get(['sbLastExtSeen'], (o) => resolve(o || {})) } catch { resolve({}) }
  })
  const last = store && store.sbLastExtSeen && typeof store.sbLastExtSeen === 'object' ? store.sbLastExtSeen : null
  const verChanged = Boolean(last && last.version && curVersion && last.version !== curVersion)
  const instChanged = Boolean(last && last.instanceId && curInstance && last.instanceId !== curInstance)
  if (last && (verChanged || instChanged)) {
    banner.hidden = false
    const verText = verChanged ? `（v${last.version} → v${curVersion}）` : ''
    if (textEl) textEl.textContent = `扩展已更新${verText}，已打开的页面仍是旧内容脚本，请刷新当前页面后生效。`
  } else {
    banner.hidden = true
  }
  try {
    chrome.storage.local.set({ sbLastExtSeen: { version: curVersion, instanceId: curInstance, at: Date.now() } })
  } catch {}
}

async function reloadActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    const tab = tabs && tabs[0]
    if (!tab || !tab.id || !/^https?:/i.test(tab.url || '')) {
      const textEl = $('update-banner-text')
      if (textEl) textEl.textContent = '当前标签页不是网页，无法刷新；请切到需要刷新的学习通/网页标签后再点刷新。'
      return
    }
    await chrome.tabs.reload(tab.id)
    window.close()
  } catch (e) {
    const textEl = $('update-banner-text')
    if (textEl) textEl.textContent = '刷新失败：' + String(e && e.message ? e.message : e)
  }
}

async function doAsk() {
  const q = String($('question').value || '').trim()
  const answer = $('answer')
  if (!q) {
    $('ask-status').textContent = '请先输入问题'
    return
  }
  const btn = $('btn-ask')
  btn.disabled = true
  $('ask-status').textContent = '正在请求本机应用…'
  answer.hidden = true
  answer.classList.remove('err')
  try {
    const r = await send({ type: 'sb-web-ask', question: q })
    answer.hidden = false
    if (r && r.ok && r.ok === true && typeof r.reply === 'string') {
      answer.textContent = r.reply || '（应用返回了空回答）'
      const tags = []
      if (r.webSearch) tags.push('已联网')
      if (r.askPurpose) tags.push('请补充问题')
      if (r.page && r.page.pageTextLen !== undefined) tags.push('正文 ' + r.page.pageTextLen + ' 字')
      if (r.page && r.page.autoCaptured) tags.push('已自动截图')
      $('ask-status').textContent = '已收到回答' + (tags.length ? ' · ' + tags.join(' · ') : '')
    } else {
      answer.classList.add('err')
      answer.textContent = '请求失败：' + ((r && r.error) || '未知原因')
      $('ask-status').textContent = '请求失败'
    }
  } catch (err) {
    answer.hidden = false
    answer.classList.add('err')
    answer.textContent = '请求异常：' + String(err && err.message ? err.message : err)
    $('ask-status').textContent = '请求异常'
  } finally {
    btn.disabled = false
  }
}

$('btn-refresh').addEventListener('click', async () => {
  $('status-detail').textContent = '正在重新连接…'
  const r = await send({ type: 'sb-refresh' })
  if (r && r.ok) renderState(r.state)
  await refreshPage()
  await refreshSniff(true)
})

$('btn-sniff-refresh').addEventListener('click', async () => {
  $('sniff-info').textContent = '正在重新嗅探…'
  await refreshSniff(true)
})

$('btn-save-port').addEventListener('click', async () => {
  const n = Number($('port-input').value)
  if (!Number.isFinite(n) || n < 1 || n > 65535) {
    $('status-detail').textContent = '端口无效'
    return
  }
  $('status-detail').textContent = '正在切换到端口 ' + Math.round(n) + ' …'
  const r = await send({ type: 'sb-set-port', port: Math.round(n) })
  if (r && r.ok) renderState(r.state)
  else $('status-detail').textContent = '保存失败：' + ((r && r.error) || '未知原因')
})

$('btn-ask').addEventListener('click', doAsk)
if ($('btn-web-access')) $('btn-web-access').addEventListener('click', toggleWebAccess)
if ($('btn-auto-recog')) $('btn-auto-recog').addEventListener('click', toggleAutoRecog)
if ($('btn-update-reload')) $('btn-update-reload').addEventListener('click', reloadActiveTab)
if ($('btn-update-dismiss')) $('btn-update-dismiss').addEventListener('click', () => {
  const banner = $('update-banner')
  if (banner) banner.hidden = true
  const curVersion = (() => { try { return chrome.runtime.getManifest().version } catch { return '' } })()
  send({ type: 'sb-get-state' }).then((r) => {
    const curInstance = r && r.ok && r.state ? String(r.state.instanceId || '') : ''
    try { chrome.storage.local.set({ sbLastExtSeen: { version: curVersion, instanceId: curInstance, at: Date.now() } }) } catch {}
  }).catch(() => {})
})
$('question').addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    doAsk()
  }
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'sb-state' && msg.state) renderState(msg.state)
})

try {
  const ver = chrome.runtime.getManifest().version
  const fv = $('foot-ver')
  if (fv) fv.textContent = `扩展 v${ver} · 仅连接 127.0.0.1 本机服务`
} catch {}

refreshState()
refreshPage()
refreshSniff(false)
refreshTabsVideos()
refreshWebAccess()
refreshAutoRecog()
checkUpdateBanner()
setInterval(() => { refreshState(); refreshPage(); refreshSniff(false); refreshAutoRecog() }, 2500)
setInterval(() => { refreshTabsVideos() }, 5000)
