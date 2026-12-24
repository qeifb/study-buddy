'use strict'

const fs = require('node:fs')
const path = require('node:path')

// 模板中心 IPC（M2b / 计划 1.5）：templates:* + templates:brand.*
function registerTemplatesIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerTemplatesIpc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('templates', text) } catch {} }
  const getCore = () => { try { return require('../core/templates/store') } catch { return null } }
  const coreDeps = () => ({ dataDir: deps.dataDir })
  const missing = () => ({ ok: false, error: 'templates-core-missing', message: '模板服务未就绪' })

  ipcMain.handle('templates:list', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ...missing(), templates: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    try { return core.listTemplates({ module: p.module, role: p.role }, coreDeps()) } catch (e) { return { ok: false, error: String((e && e.message) || e), templates: [] } }
  })

  ipcMain.handle('templates:get', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.getTemplate(String(p.id || ''), coreDeps())
  })

  ipcMain.handle('templates:save', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.saveTemplate(p.template && typeof p.template === 'object' ? p.template : p, coreDeps())
    if (r && r.ok) log(`save id=${r.template.id} module=${r.template.module} version=${r.template.version}`)
    return r
  })

  ipcMain.handle('templates:remove', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.removeTemplate(String(p.id || ''), coreDeps())
    if (r && r.ok) log(`remove id=${r.id}`)
    return r
  })

  ipcMain.handle('templates:import', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.importTemplates(p.package !== undefined ? p.package : p, coreDeps())
    if (r && r.ok) log(`import count=${(r.imported || []).length} errors=${(r.errors || []).length}`)
    return r
  })

  ipcMain.handle('templates:export', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.exportTemplates(Array.isArray(p.ids) ? p.ids : null, coreDeps())
  })

  ipcMain.handle('templates:resetBuiltin', async () => {
    const core = getCore()
    if (!core) return missing()
    const r = core.resetBuiltin(coreDeps())
    if (r && r.ok) log('resetBuiltin')
    return r
  })

  ipcMain.handle('templates:brand.list', async () => {
    const core = getCore()
    if (!core) return { ...missing(), brands: [] }
    return core.listBrands(coreDeps())
  })

  ipcMain.handle('templates:brand.save', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.saveBrand(p.brand && typeof p.brand === 'object' ? p.brand : p, coreDeps())
  })

  ipcMain.handle('templates:brand.remove', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.removeBrand(String(p.id || ''), coreDeps())
  })

  ipcMain.handle('templates:brand.import', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.importBrands(p.package !== undefined ? p.package : p, coreDeps())
  })

  ipcMain.handle('templates:brand.export', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.exportBrands(Array.isArray(p.ids) ? p.ids : null, coreDeps())
  })

  ipcMain.handle('templates:exportFile', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const kind = p.kind === 'brands' ? 'brands' : 'templates'
      const r = kind === 'brands' ? core.exportBrands(Array.isArray(p.ids) ? p.ids : null, coreDeps()) : core.exportTemplates(Array.isArray(p.ids) ? p.ids : null, coreDeps())
      if (!r || !r.ok) return r || { ok: false, error: 'export-failed' }
      let dataDir = deps.dataDir
      if (!dataDir) { try { dataDir = require('../core/paths').getDataDir() } catch { dataDir = '' } }
      if (!dataDir) return { ok: false, error: 'no-data-dir', message: '数据目录不可用' }
      const dir = path.join(dataDir, 'exports')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${kind}-export-${Date.now()}.json`)
      const content = JSON.stringify(r.package, null, 2)
      fs.writeFileSync(file, content, 'utf8')
      log(`exportFile kind=${kind} file=${path.basename(file)} bytes=${Buffer.byteLength(content)}`)
      return { ok: true, kind, file, bytes: Buffer.byteLength(content), package: r.package }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), message: '导出模板文件失败' }
    }
  })
}

module.exports = { registerTemplatesIpc }
