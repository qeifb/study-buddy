'use strict'

// 导出中心 IPC（M2b）：exports:run / list / open / reveal + exports:event
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function registerExportsIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerExportsIpc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('exports', text) } catch {} }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) { try { w.webContents.send('exports:event', payload) } catch {} }
      }
    } catch {}
  }
  const getCore = () => { try { return require('../core/exports') } catch { return null } }
  const getElectron = () => { try { return require('electron') } catch { return {} } }
  const coreDeps = () => ({ dataDir: deps.dataDir, projectsRoot: deps.projectsRoot, exportsDir: deps.exportsDir, logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot })

  async function renderPdf({ html }) {
    const BrowserWindow = deps.BrowserWindow || getElectron().BrowserWindow
    if (!BrowserWindow) throw new Error('BrowserWindow 不可用')
    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 1400,
      backgroundColor: '#ffffff',
      webPreferences: { sandbox: false, contextIsolation: true, nodeIntegration: false },
    })
    const tmp = path.join(os.tmpdir(), `sb-export-pdf-${process.pid}-${Date.now()}.html`)
    try {
      fs.writeFileSync(tmp, html, 'utf8')
      await win.loadFile(tmp)
      await new Promise((r) => setTimeout(r, 120))
      const pdf = await win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
        generateTaggedPDF: true,
        generateDocumentOutline: true,
      })
      return Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf)
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch {}
      try { if (!win.isDestroyed()) win.destroy() } catch {}
    }
  }

  async function renderPng({ svg, width, height }) {
    const BrowserWindow = deps.BrowserWindow || getElectron().BrowserWindow
    if (!BrowserWindow) throw new Error('BrowserWindow 不可用')
    const w = Math.max(200, Math.min(4096, Math.round(Number(width) || 1200)))
    const h = Math.max(160, Math.min(4096, Math.round(Number(height) || 800)))
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;width:${w}px;height:${h}px;overflow:hidden}svg{display:block}</style></head><body>${svg}</body></html>`
    const win = new BrowserWindow({
      show: false,
      width: w,
      height: h,
      useContentSize: true,
      backgroundColor: '#ffffff',
      webPreferences: { sandbox: false, contextIsolation: true, nodeIntegration: false, offscreen: true },
    })
    const tmp = path.join(os.tmpdir(), `sb-export-png-${process.pid}-${Date.now()}.html`)
    try {
      fs.writeFileSync(tmp, html, 'utf8')
      await win.loadFile(tmp)
      await new Promise((r) => setTimeout(r, 250))
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: w, height: h })
      return img.toPNG()
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch {}
      try { if (!win.isDestroyed()) win.destroy() } catch {}
    }
  }

  async function renderLongPng({ html, title }) {
    const BrowserWindow = deps.BrowserWindow || getElectron().BrowserWindow
    if (!BrowserWindow) throw new Error('BrowserWindow 不可用')
    const win = new BrowserWindow({
      show: false,
      width: 900,
      height: 1200,
      useContentSize: true,
      backgroundColor: '#ffffff',
      webPreferences: { sandbox: false, contextIsolation: true, nodeIntegration: false, offscreen: true },
    })
    const tmp = path.join(os.tmpdir(), `sb-export-longpng-${process.pid}-${Date.now()}.html`)
    try {
      fs.writeFileSync(tmp, html, 'utf8')
      await win.loadFile(tmp)
      await new Promise((r) => setTimeout(r, 300))
      let size = { w: 900, h: 1200 }
      try {
        size = await win.webContents.executeJavaScript('({w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0), h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)})')
      } catch {}
      const w = Math.max(600, Math.min(2000, Math.round(Number(size && size.w) || 900)))
      const h = Math.max(400, Math.min(16000, Math.round(Number(size && size.h) || 1200)))
      try { win.setContentSize(w, h) } catch {}
      await new Promise((r) => setTimeout(r, 250))
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: w, height: h })
      return img.toPNG()
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch {}
      try { if (!win.isDestroyed()) win.destroy() } catch {}
    }
  }

  ipcMain.handle('exports:run', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ok: false, error: 'exports-core-missing', message: '导出服务未就绪' }
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const r = await core.runExport(p, { ...coreDeps(), renderPdf, renderPng, renderLongPng })
      if (r && r.ok) {
        log(`run project=${p.projectId} artifact=${p.artifactId} format=${r.format} bytes=${r.bytes} metaVerified=${r.metaVerified}`)
        broadcast({ type: 'exports:done', record: r.record, at: Date.now() })
      } else {
        log(`run failed project=${p.projectId} artifact=${p.artifactId} format=${p.format} error=${(r && (r.error || r.message)) || ''}`)
      }
      return r
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })

  ipcMain.handle('exports:list', async () => {
    const core = getCore()
    if (!core) return { ok: false, error: 'exports-core-missing', records: [] }
    try { return core.listExports(coreDeps()) } catch (e) { return { ok: false, error: String((e && e.message) || e), records: [] } }
  })

  ipcMain.handle('exports:open', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ok: false, error: 'exports-core-missing' }
    const p = payload && typeof payload === 'object' ? payload : {}
    const recs = core.listExports(coreDeps()).records
    const rec = recs.find((r) => r.id === String(p.id || ''))
    if (!rec) return { ok: false, error: 'not-found', message: '导出记录不存在' }
    const root = path.resolve(core.exportsDir(coreDeps()))
    const abs = path.resolve(rec.path || '')
    const rel = path.relative(root, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'path-not-allowed' }
    if (!fs.existsSync(abs)) return { ok: false, error: 'file-missing', message: '导出文件已被移动或删除' }
    const shell = deps.shell || getElectron().shell
    if (shell && typeof shell.openPath === 'function') {
      const err = await shell.openPath(abs)
      return err ? { ok: false, error: String(err) } : { ok: true }
    }
    return { ok: false, error: 'shell-unavailable' }
  })

  ipcMain.handle('exports:reveal', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ok: false, error: 'exports-core-missing' }
    const p = payload && typeof payload === 'object' ? payload : {}
    const recs = core.listExports(coreDeps()).records
    const rec = recs.find((r) => r.id === String(p.id || ''))
    if (!rec) return { ok: false, error: 'not-found' }
    const root = path.resolve(core.exportsDir(coreDeps()))
    const abs = path.resolve(rec.path || '')
    const rel = path.relative(root, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'path-not-allowed' }
    const shell = deps.shell || getElectron().shell
    if (shell && typeof shell.showItemInFolder === 'function') {
      shell.showItemInFolder(abs)
      return { ok: true }
    }
    return { ok: false, error: 'shell-unavailable' }
  })
}

module.exports = { registerExportsIpc }
