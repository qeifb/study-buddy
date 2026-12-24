'use strict'

// 系统音频录制 IPC（原版 main.js:7498-7581 audio:capabilities/startRecord/stopRecord）。
// 核心实现由 core/audio.js（B06）提供；未就绪时如实返回 audio-core-missing，不伪造成功。
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')

function registerAudioIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerAudioIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('audio', text) } catch {}
  }
  const broadcastEvent = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
    } catch {}
  }
  const getCore = () => {
    try { return deps.audio || require('../core/audio') } catch { return null }
  }

  ipcMain.handle('audio:current', async () => {
    try {
      const core = getCore()
      if (!core || typeof core.isRecording !== 'function') return { ok: true, recording: null }
      if (!core.isRecording()) return { ok: true, recording: null }
      const info = typeof core.getRecordingInfo === 'function' ? core.getRecordingInfo() : { startedAt: Date.now(), minSeconds: 30 }
      return { ok: true, recording: info }
    } catch {
      return { ok: true, recording: null }
    }
  })

  ipcMain.handle('audio:capabilities', async () => {
    const core = getCore()
    if (!core || typeof core.probeCapabilities !== 'function') {
      return { ok: false, error: 'audio-core-missing', detail: 'core/audio.js 未就绪（B06）' }
    }
    try {
      return { ok: true, ...(core.probeCapabilities() || {}) }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('audio:startRecord', async (_e, payload) => {
    const core = getCore()
    if (!core || typeof core.startCapture !== 'function') {
      return { ok: false, error: 'audio-core-missing', detail: 'core/audio.js 未就绪（B06）' }
    }
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const dd = new Date()
      const p2 = (n) => String(n).padStart(2, '0')
      const stamp = `${p2(dd.getMonth() + 1)}-${p2(dd.getDate())} ${p2(dd.getHours())}${p2(dd.getMinutes())}${p2(dd.getSeconds())}`
      const safe = String(p.name || '系统音频').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)
      const outDir = path.join(paths.getDataDir(), 'recordings')
      try { fs.mkdirSync(outDir, { recursive: true }) } catch {}
      const outPath = path.join(outDir, `${safe} ${stamp}.wav`)
      const r = await core.startCapture({
        seconds: Number(p.seconds) || 0,
        outPath,
        onLog: (t) => broadcastEvent({ type: 'stage', stage: 'record', text: String(t || '') }),
      })
      log(r && r.ok ? `录音已启动（后台录制中，最短 ${r.minSeconds || core.MIN_RECORD_SECONDS || 30}s）${r.path || outPath}` : `录音启动失败 ${(r && r.message) || (r && r.error) || ''}`)
      return { ...(r && typeof r === 'object' ? r : { ok: Boolean(r) }), systemMixdown: true }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('audio:stopRecord', async (_e, payload) => {
    const core = getCore()
    if (!core || typeof core.stopCapture !== 'function') {
      return { ok: false, error: 'audio-core-missing', detail: 'core/audio.js 未就绪（B06）' }
    }
    try {
      const force = Boolean(payload && payload.force)
      const discard = Boolean(payload && payload.discard)
      const r = await core.stopCapture({ force, discard })
      if (discard) {
        log(`强制停止录音并丢弃：discarded=${Boolean(r && r.discarded)}`)
        return r && typeof r === 'object' ? r : { ok: true, discarded: true, path: '', file: '' }
      }
      if (r && r.error === 'record-too-short') {
        log(`拒绝停止：录音过短 elapsed=${r.elapsed}s / 最短 ${r.minSeconds || 30}s`)
        return r
      }
      log('停止录音 → ok=' + Boolean(r && r.ok)
        + ' error=' + String((r && r.error) || '-')
        + ' path=' + String((r && (r.path || r.file || '')) || '-')
        + ' bytes=' + String((r && r.bytes) || 0)
        + ' seconds=' + String((r && r.seconds) || 0))
      return r && typeof r === 'object' ? r : { ok: Boolean(r) }
    } catch (err) {
      const msg = String((err && err.message) || err)
      log('停止录音异常 ' + msg)
      return { ok: false, error: msg }
    }
  })
}

module.exports = { registerAudioIpc }
