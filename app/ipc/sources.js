'use strict'

// 统一素材库 IPC（M1 / 计划 1.2）：sources:* + sources:event
function registerSourcesIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerSourcesIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('sources', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('sources:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getCore = () => {
    try { return deps.sources || require('../core/sources') } catch { return null }
  }
  const coreDeps = () => ({
    dataDir: deps.dataDir,
    logsDir: deps.logsDir,
    sourcesRoot: deps.sourcesRoot,
    projectsRoot: deps.projectsRoot,
    exportsDir: deps.exportsDir,
    courseNamesFile: deps.courseNamesFile,
    booksDeps: deps.booksDeps,
  })
  const emit = (action, id) => broadcast({ type: 'sources:changed', action, id: id || '', at: Date.now() })
  const missing = () => ({ ok: false, error: 'sources-core-missing', message: '素材库服务未就绪' })

  ipcMain.handle('sources:list', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ...missing(), sources: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      return core.listSources({ kinds: Array.isArray(p.kinds) ? p.kinds : undefined }, coreDeps())
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), sources: [] }
    }
  })

  ipcMain.handle('sources:get', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const id = String(p.id || '').trim()
    if (!id) return { ok: false, error: 'id-required' }
    const r = core.readSource(id, { maxChars: p.maxChars }, coreDeps())
    return r && r.ok ? { ok: true, source: r } : r
  })

  ipcMain.handle('sources:read', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const id = String(p.id || p.sourceId || '').trim()
    if (!id) return { ok: false, error: 'id-required' }
    return core.readSource(id, { maxChars: p.maxChars }, coreDeps())
  })

  ipcMain.handle('sources:import', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = await core.importFiles([p.path || p.file].filter(Boolean), { kind: p.kind }, coreDeps())
    if (r && r.items && r.items.length) {
      log(`import count=${r.items.length} kind=${p.kind || 'auto'}`)
      emit('import', r.items.map((x) => x.id).join(','))
    }
    return r
  })

  ipcMain.handle('sources:importFiles', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const paths = Array.isArray(p.paths) ? p.paths : (Array.isArray(p.files) ? p.files : [])
    const r = await core.importFiles(paths, { kind: p.kind }, coreDeps())
    if (r && r.items && r.items.length) {
      log(`importFiles count=${r.items.length} errors=${r.errors ? r.errors.length : 0}`)
      emit('import', r.items.map((x) => x.id).join(','))
    }
    return r
  })

  ipcMain.handle('sources:remove', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.removeSource(String(p.id || ''), coreDeps())
    if (r && r.ok) {
      log(`remove id=${r.id}`)
      emit('remove', r.id)
    }
    return r
  })

  ipcMain.handle('sources:health', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      return core.healthCheck(String(p.id || ''), coreDeps())
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), exists: false, readable: false, stale: false }
    }
  })

  ipcMain.handle('sources:snapshot', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const projectId = String(p.projectId || '').trim()
    const sourceId = String(p.sourceId || p.id || '').trim()
    if (!projectId || !sourceId) return { ok: false, error: 'project-and-source-required' }
    const r = await core.snapshotSource(projectId, sourceId, {}, coreDeps())
    if (r && r.ok) emit('snapshot', sourceId)
    return r
  })
}

module.exports = { registerSourcesIpc }
