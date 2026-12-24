'use strict'

// 课程日志抓取 IPC（原版 main.js:7866-8020 capture:start/cancel/abort + capture:event）。
// 抓取核心由 core/capture.js（B06）提供；未就绪时返回结构化错误，不伪造抓取成功。
const path = require('node:path')
const paths = require('../core/paths')

function registerCaptureIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerCaptureIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('capture', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('capture:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getCore = () => {
    try { return deps.capture || require('../core/capture') } catch { return null }
  }
  let currentCapture = null

  ipcMain.handle('capture:start', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const core = getCore()
    if (!core || (typeof core.captureLesson !== 'function' && typeof core.captureLessonViaExtension !== 'function')) {
      return { ok: false, error: 'capture-core-missing', detail: 'core/capture.js 未就绪（B06）' }
    }
    if (currentCapture) return { ok: false, error: '已有抓取任务在进行中' }
    const send = (type, extra) => broadcast({ type, ...(extra && typeof extra === 'object' ? extra : {}) })
    let abortCtl = null
    try { abortCtl = typeof core.beginAbortScope === 'function' ? core.beginAbortScope() : null } catch {}
    currentCapture = { chatId: p.chatId || '', browserId: p.browserId || '', tabId: p.tabId || null, via: p.via || '', startedAt: Date.now(), abortCtl }
    log(`start chatId=${currentCapture.chatId} via=${currentCapture.via || '(空)'} browserId=${currentCapture.browserId || '(空)'} tabId=${currentCapture.tabId || '(空)'}`)
    try {
      const useExt = (p.via === 'extension' || p.tabId) && deps.ext
      let result = null
      if (useExt && typeof core.captureLessonViaExtension === 'function') {
        send('stage', { stage: 'connect', text: '正在通过浏览器插件连接当前页面…' })
        result = await core.captureLessonViaExtension({
          ext: deps.ext,
          tabId: p.tabId,
          notesDir: paths.getLogsDir(),
          onStage: (stage, text) => send('stage', { stage, text }),
          reuse: p.reuse !== false,
          signal: abortCtl && abortCtl.signal,
        })
      } else if (typeof core.captureLesson === 'function') {
        send('stage', { stage: 'connect', text: '正在连接你选择的浏览器…' })
        const browsers = require('../core/browsers')
        const conn = await browsers.attachToBrowser(p.browserId)
        result = await core.captureLesson({
          conn,
          notesDir: paths.getLogsDir(),
          onStage: (stage, text) => send('stage', { stage, text }),
          onPartial: (chunk) => send('partial', { text: chunk }),
          signal: abortCtl && abortCtl.signal,
        })
      } else {
        return { ok: false, error: 'capture-extension-rpc-missing', detail: '当前扩展端未提供抓取 RPC（仅 seek），需 B01 协作' }
      }
      send('stage', { stage: 'done', text: `已保存到本地：${result && result.file ? result.file : ''}` })
      try { if (abortCtl && typeof core.endAbortScope === 'function') core.endAbortScope(abortCtl) } catch {}
      currentCapture = null
      return { ok: true, ...(result && typeof result === 'object' ? result : {}) }
    } catch (err) {
      try { if (abortCtl && typeof core.endAbortScope === 'function') core.endAbortScope(abortCtl) } catch {}
      currentCapture = null
      const msg = String((err && err.message) || err)
      const aborted = Boolean((err && (err.name === 'CaptureAborted' || err.aborted === true)) || /abort|cancel|已取消/i.test(msg))
      if (aborted) {
        send('stage', { stage: 'aborted', text: '已取消抓取（页面已切换），临时文件已清理' })
        return { ok: false, aborted: true, error: msg }
      }
      send('stage', { stage: 'error', text: `抓取失败：${msg}` })
      return { ok: false, error: msg }
    }
  })

  ipcMain.handle('capture:abort', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const core = getCore()
    const running = Boolean(currentCapture)
    let did = false
    try { if (core && typeof core.abortCapture === 'function') did = Boolean(core.abortCapture(p.reason || '页面已切换')) } catch {}
    log(`abort reason=${p.reason || '(空)'} running=${running} did=${did}`)
    return { ok: true, aborted: did, wasRunning: running }
  })

  ipcMain.handle('capture:cancel', async () => {
    const core = getCore()
    try { if (core && typeof core.abortCapture === 'function') core.abortCapture('用户点了取消') } catch {}
    try { if (core && typeof core.endAbortScope === 'function') core.endAbortScope() } catch {}
    currentCapture = null
    return { ok: true }
  })

  return { isBusy: () => Boolean(currentCapture) }
}

module.exports = { registerCaptureIpc }
