'use strict'

// B05 专家技能 IPC 层：8 个 handler 通道 + 1 个事件通道（expert:event）
// expert:list / expert:run / expert:abort / expert:open / expert:retheme /
// expert:artifacts / expert:suggestTopic / expert:preview
const path = require('node:path')
const expertCore = require('../core/expert')

const EXPERT_ABORTS = new Map()
const PREVIEW_PARTITION = 'expert-preview'
const MEASURE_PARTITION = 'expert-measure'
// 规格预览 CSP：允许内联脚本（产物自带翻页/键盘交互），但禁止任何外发网络（无 connect-src / https:）
const PREVIEW_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

let previewWin = null
let previewBoundSession = null
let measureBoundSession = null

// 隐藏窗口内执行的逐页量测脚本（返回 { measures, pages }）
const MEASURE_SCRIPT = `(() => {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const pagesEls = Array.from(document.querySelectorAll('[data-page]'))
  const measures = []
  const pages = []
  pagesEls.forEach((el, idx) => {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    const nested = el.querySelectorAll('[data-page]').length
    const hidden = (cs.display === 'none' || cs.visibility === 'hidden' || (el.offsetParent === null && cs.position !== 'fixed')) ? 1 : 0
    const maxRight = (() => {
      let m = r.right
      for (const c of el.querySelectorAll('*')) {
        const cr = c.getBoundingClientRect()
        if (cr.width > 0 && cr.height > 0 && cr.right > m) m = cr.right
      }
      return m
    })()
    const overflowers = []
    for (const c of el.querySelectorAll('*')) {
      const cr = c.getBoundingClientRect()
      if (cr.width <= 0 || cr.height <= 0) continue
      if (cr.right > r.right + 2) overflowers.push({ tag: c.tagName.toLowerCase(), cls: String(c.className || '').slice(0, 40), right: Math.round(cr.right) })
      if (overflowers.length >= 8) break
    }
    // 文字字号采样（正文中位数 / 标题最大字号）
    const bodySizes = []
    const titleSizes = []
    const titleSample = []
    const boxes = []
    const all = Array.from(el.querySelectorAll('p,li,td,th,div,span,h1,h2,h3,h4,h5,h6,blockquote'))
    let bi = 0
    for (const c of all) {
      const cr = c.getBoundingClientRect()
      if (cr.width <= 0 || cr.height <= 0) continue
      const st = getComputedStyle(c)
      if (st.visibility === 'hidden' || st.display === 'none') continue
      const fs = parseFloat(st.fontSize) || 0
      const ownText = Array.from(c.childNodes).some((n) => n.nodeType === 3 && String(n.textContent || '').trim())
      const tag = c.tagName.toLowerCase()
      const isTitle = /^h[1-6]$/.test(tag) || /title|heading/i.test(String(c.className || ''))
      if (ownText && fs > 0) {
        if (isTitle) { titleSizes.push(fs); if (titleSample.length < 3) titleSample.push(Math.round(fs) + 'px') }
        else if (fs >= 8) bodySizes.push(fs)
      }
      // 重叠检查盒：只收文字块与大面板，控制数量
      const hasText = Boolean(String(c.textContent || '').trim())
      const hasBg = st.backgroundColor && st.backgroundColor !== 'rgba(0, 0, 0, 0)' && st.backgroundColor !== 'transparent'
      const hasBorder = (parseFloat(st.borderTopWidth) || 0) > 0 || (parseFloat(st.borderLeftWidth) || 0) > 0
      const isBigPanel = cr.width >= 120 && cr.height >= 80 && (cr.width * cr.height) >= 40000
      if ((ownText && cr.width >= 12 && cr.height >= 12) || isBigPanel) {
        if (boxes.length < 220) {
          boxes.push({
            i: bi++, par: -1, x: Math.round(cr.left), y: Math.round(cr.top), w: Math.round(cr.width), h: Math.round(cr.height),
            tag, cls: String(c.className || '').slice(0, 40), t: hasText ? 1 : 0, b: (hasBg || hasBorder) ? 1 : 0,
            occ: ownText ? -1 : bi,
          })
        }
      }
    }
    bodySizes.sort((a, b) => a - b)
    const bodyMed = bodySizes.length ? bodySizes[Math.floor(bodySizes.length / 2)] : 0
    const titleMax = titleSizes.length ? Math.max.apply(null, titleSizes) : 0
    const p = num(el.getAttribute('data-page')) || (idx + 1)
    measures.push({
      p,
      offH: el.offsetHeight, offW: el.offsetWidth,
      sh: el.scrollHeight, sw: el.scrollWidth,
      rh: Math.round(r.height), rw: Math.round(r.width),
      ch: el.clientHeight, cw: el.clientWidth,
      rectH: Math.round(r.height), rectW: Math.round(r.width),
      hidden, nested, maxRight: Math.round(maxRight), overflowers,
      typo: { bodyN: bodySizes.length, bodyMed, titleN: titleSizes.length, titleMax, titleSample },
    })
    pages.push({ p, hidden, boxes, ty: { bodyN: bodySizes.length, bodyMed, titleN: titleSizes.length, titleMax } })
  })
  return { measures, pages, stage: { w: 1920, h: 1080 } }
})()`

function errorText(err) {
  return String(err && err.message ? err.message : err)
}

function registerExpertIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ipcMain = d.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerExpertIpc 需要传入 ipcMain')
  }
  const core = d.expert || expertCore
  const appendAppLog = typeof d.appendAppLog === 'function' ? d.appendAppLog : () => {}
  const log = (text) => {
    try { appendAppLog('expert', text) } catch {}
  }
  const getElectron = () => {
    try { return require('electron') } catch { return {} }
  }
  const getShell = () => d.shell || getElectron().shell
  const getBrowserWindow = () => d.BrowserWindow || getElectron().BrowserWindow
  const getSession = () => d.session || getElectron().session

  function destroyPreviewWindow() {
    if (previewWin && typeof previewWin.isDestroyed === 'function' && !previewWin.isDestroyed()) {
      try { previewWin.destroy() } catch {}
    }
    previewWin = null
  }

  function bindCspFor(partition, which) {
    try {
      const ses = typeof getSession === 'function' ? getSession().fromPartition(partition) : null
      if (!ses) return
      if (which === 'preview') {
        if (previewBoundSession === ses) return
        previewBoundSession = ses
      } else {
        if (measureBoundSession === ses) return
        measureBoundSession = ses
      }
      if (ses.webRequest && typeof ses.webRequest.onHeadersReceived === 'function') {
        ses.webRequest.onHeadersReceived((details, callback) => {
          const headers = Object.assign({}, details.responseHeaders || {})
          headers['Content-Security-Policy'] = [PREVIEW_CSP]
          callback({ responseHeaders: headers })
        })
      }
    } catch (err) {
      log(`绑定${which === 'preview' ? '预览' : '量测'} CSP 失败：${errorText(err)}`)
    }
  }

  function bindPreviewCsp() {
    bindCspFor(PREVIEW_PARTITION, 'preview')
  }

  // 规格 17.1：独立内存分区隐藏窗口 1920×1080 量测 HTML 产物逐页几何/重叠/字号
  async function measureArtifact(file, opts) {
    const BrowserWindow = getBrowserWindow()
    if (!BrowserWindow) return { ok: false, error: 'measure-unavailable' }
    const timeoutMs = opts && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000
    bindCspFor(MEASURE_PARTITION, 'measure')
    let win = null
    try {
      win = new BrowserWindow({
        width: 1920,
        height: 1080,
        show: false,
        webPreferences: {
          javascript: true,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          partition: MEASURE_PARTITION,
          offscreen: true,
        },
      })
      try {
        if (win.webContents && typeof win.webContents.setWindowOpenHandler === 'function') {
          win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        }
        if (win.webContents && typeof win.webContents.on === 'function') {
          win.webContents.on('will-navigate', (ev) => { try { ev.preventDefault() } catch {} })
        }
      } catch {}
      const loaded = await Promise.race([
        win.loadFile(file).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
      ])
      if (!loaded) return { ok: false, error: 'measure-timeout' }
      if (win.isDestroyed()) return { ok: false, error: 'measure-closed' }
      const raw = await Promise.race([
        win.webContents.executeJavaScript(MEASURE_SCRIPT, true),
        new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ])
      if (!raw || typeof raw !== 'object') return { ok: false, error: 'measure-timeout' }
      const measures = Array.isArray(raw.measures) ? raw.measures : []
      const pages = Array.isArray(raw.pages) ? raw.pages : []
      const stage = raw.stage || { w: 1920, h: 1080 }
      const geoChecks = typeof core.geometryChecks === 'function' ? core.geometryChecks(measures, stage) : []
      const overlap = typeof core.overlapChecks === 'function' ? core.overlapChecks(pages) : []
      const overflowPages = measures
        .filter((m) => {
          if (Number(m.hidden) === 1) return false
          const h = Math.max(Number(m.offH) || 0, Number(m.rh) || 0)
          const w = Math.max(Number(m.offW) || 0, Number(m.rw) || 0)
          return h > stage.h + 2 || w > stage.w + 2
        })
        .map((m) => m.p)
      return { ok: true, stage, measures, pages, checks: geoChecks.concat(overlap), overflowPages }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    } finally {
      if (win && typeof win.isDestroyed === 'function' && !win.isDestroyed()) {
        try { win.destroy() } catch {}
      }
    }
  }

  // ---------- 专家清单 ----------
  ipcMain.handle('expert:list', () => {
    try {
      const experts = core.listExperts()
      return { ok: true, experts, promptVer: core.EXPERT_PROMPT_VER || 1 }
    } catch (err) {
      return { ok: false, error: errorText(err), experts: [], promptVer: 1 }
    }
  })

  // ---------- 运行（带中止与阶段事件） ----------
  ipcMain.handle('expert:run', async (event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const rawId = p.runId
    const runId = String(rawId === undefined || rawId === null ? '' : rawId).trim() || `expert-${Date.now()}`
    const old = EXPERT_ABORTS.get(runId)
    if (old) {
      try { old.abort() } catch {}
      EXPERT_ABORTS.delete(runId)
    }
    const controller = new AbortController()
    EXPERT_ABORTS.set(runId, controller)
    const sender = event && event.sender
    const sendEvent = (obj) => {
      try {
        if (sender && typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return
        if (sender && typeof sender.send === 'function') sender.send('expert:event', obj)
      } catch {}
    }
    try {
      const r = await core.runExpert({
        expertId: p.expertId,
        values: p.values && typeof p.values === 'object' ? p.values : {},
        signal: controller.signal,
        onStage: (stage, extra) => {
          sendEvent(Object.assign({ type: 'stage', runId, stage }, extra && typeof extra === 'object' ? extra : {}))
        },
      })
      const result = r && typeof r === 'object' ? r : { ok: false, error: 'no-response', checks: [] }
      if (result.ok) {
        // 规格 5.8.3：HTML 产物落盘后隐藏窗口量测，把几何结果附在 geometry 字段
        if ((result.kind === 'html' || result.format === 'html') && result.path) {
          try {
            const geometry = await measureArtifact(result.path)
            result.geometry = geometry
          } catch (e) {
            result.geometry = { ok: false, error: errorText(e), overflowPages: [] }
          }
        }
        sendEvent({ type: 'done', runId, path: result.path || '', bytes: result.bytes || 0 })
      } else {
        sendEvent({ type: 'failed', runId, error: result.error || 'failed', message: result.message || '' })
      }
      return Object.assign({}, result, { runId })
    } catch (err) {
      const aborted = controller.signal.aborted || /abort/i.test(errorText(err))
      const error = aborted ? 'aborted' : errorText(err)
      sendEvent({ type: 'failed', runId, error })
      return { ok: false, error, runId, checks: [] }
    } finally {
      if (EXPERT_ABORTS.get(runId) === controller) EXPERT_ABORTS.delete(runId)
    }
  })

  // ---------- 中止 ----------
  ipcMain.handle('expert:abort', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const rawId = p.runId
    const runId = String(rawId === undefined || rawId === null ? '' : rawId).trim()
    if (!runId) return { ok: false, error: 'no-runid', aborted: 0 }
    const controller = EXPERT_ABORTS.get(runId)
    if (!controller) return { ok: true, aborted: 0 }
    try { controller.abort() } catch {}
    EXPERT_ABORTS.delete(runId)
    return { ok: true, aborted: 1 }
  })

  // ---------- 打开产物（系统默认程序） ----------
  ipcMain.handle('expert:open', async (_event, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const chk = core.resolveExportPath(p.path)
      if (!chk.ok) return { ok: false, error: chk.error }
      if (!chk.kind) return { ok: false, error: 'not-openable' }
      const shell = getShell()
      if (!shell || typeof shell.openPath !== 'function') return { ok: false, error: 'open-failed: shell-unavailable' }
      const msg = await shell.openPath(chk.real)
      if (msg) return { ok: false, error: `open-failed: ${msg}` }
      return { ok: true }
    } catch (err) {
      return { ok: false, error: `open-failed: ${errorText(err)}` }
    }
  })

  // ---------- 应用内预览（仅 HTML；允许内联脚本 + CSP 禁止外发网络） ----------
  ipcMain.handle('expert:preview', async (_event, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const chk = core.resolveExportPath(p.path)
      if (!chk.ok) return { ok: false, error: chk.error }
      if (chk.kind !== 'html') return { ok: false, error: 'not-html' }
      const BrowserWindow = getBrowserWindow()
      if (!BrowserWindow) return { ok: false, error: 'preview-closed' }

      let reused = false
      if (previewWin && !previewWin.isDestroyed()) {
        reused = true
        try {
          previewWin.setTitle(path.basename(chk.real))
          previewWin.show()
          previewWin.focus()
        } catch {}
        await previewWin.loadFile(chk.real)
        if (!previewWin || previewWin.isDestroyed()) return { ok: false, error: 'preview-closed' }
        return { ok: true, reused }
      }

      bindPreviewCsp()
      const mainWin = typeof d.getMainWindow === 'function' ? d.getMainWindow() : null
      const opts = {
        width: 1180,
        height: 820,
        show: false,
        title: path.basename(chk.real),
        autoHideMenuBar: true,
        webPreferences: {
          // 规格 5.8.2：允许产物内联交互脚本，同时保持 sandbox + CSP 禁止外发网络
          javascript: true,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          partition: PREVIEW_PARTITION,
        },
      }
      if (mainWin && typeof mainWin.isDestroyed === 'function' && !mainWin.isDestroyed()) opts.parent = mainWin
      previewWin = new BrowserWindow(opts)
      try {
        if (previewWin.webContents && typeof previewWin.webContents.setWindowOpenHandler === 'function') {
          previewWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
        }
        if (previewWin.webContents && typeof previewWin.webContents.on === 'function') {
          previewWin.webContents.on('will-navigate', (ev) => { try { ev.preventDefault() } catch {} })
        }
      } catch {}
      previewWin.on('closed', () => { previewWin = null })
      await previewWin.loadFile(chk.real)
      if (!previewWin || previewWin.isDestroyed()) return { ok: false, error: 'preview-closed' }
      previewWin.show()
      previewWin.focus()
      return { ok: true, reused: false }
    } catch (err) {
      if (previewWin && typeof previewWin.isDestroyed === 'function' && previewWin.isDestroyed()) {
        previewWin = null
        return { ok: false, error: 'preview-closed' }
      }
      return { ok: false, error: errorText(err) }
    }
  })

  // ---------- PPTX 换配色重排 ----------
  ipcMain.handle('expert:retheme', (_event, payload) => {
    try {
      return core.rethemeDeck(payload && typeof payload === 'object' ? payload : {})
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  })

  // ---------- 产物列表 ----------
  ipcMain.handle('expert:artifacts', () => {
    try {
      return core.listArtifacts()
    } catch (err) {
      return { ok: false, error: errorText(err), items: [] }
    }
  })

  // ---------- 已归档产物删除（逐项移入系统回收站，清理导出索引） ----------
  ipcMain.handle('expert:artifacts:delete', async (_event, payload) => {
    try {
      if (!core || typeof core.deleteArtifacts !== 'function') return { ok: false, error: 'delete-unavailable', message: '删除服务未就绪', deleted: [], missing: [], failed: [] }
      const shell = getShell()
      return await core.deleteArtifacts(payload && typeof payload === 'object' ? payload : {}, { ...d, shell })
    } catch (err) {
      log(`归档删除异常：${errorText(err)}`)
      return { ok: false, error: errorText(err), message: '删除失败：' + errorText(err), deleted: [], missing: [], failed: [] }
    }
  })

  // ---------- 从课程日志抽题 ----------
  ipcMain.handle('expert:suggestTopic', async (_event, payload) => {
    try {
      return await core.suggestTopic(payload && typeof payload === 'object' ? payload : {}, d)
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  })

  return { EXPERT_ABORTS, destroyPreviewWindow, measureArtifact }
}

module.exports = { registerExpertIpc, EXPERT_ABORTS, PREVIEW_CSP }
