'use strict'

// 学习者画像 IPC（M2c）：profile:get / profile:set / profile:clear
function registerProfileIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerProfileIpc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('profile', text) } catch {} }
  const getCore = () => { try { return require('../core/profile') } catch { return null } }
  const coreDeps = () => ({ dataDir: deps.dataDir })
  const missing = () => ({ ok: false, error: 'profile-core-missing', message: '画像服务未就绪' })

  ipcMain.handle('profile:get', async () => {
    const core = getCore()
    if (!core) return missing()
    try { return { ok: true, profile: core.getProfile(coreDeps()) } } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
  })

  ipcMain.handle('profile:set', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const r = core.setProfile(p.profile && typeof p.profile === 'object' ? p.profile : p, coreDeps())
      if (r && r.ok) log(`set role=${r.profile.role || ''} stage=${r.profile.stage || ''}`)
      return r
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })

  ipcMain.handle('profile:clear', async () => {
    const core = getCore()
    if (!core) return missing()
    try {
      const r = core.clearProfile(coreDeps())
      if (r && r.ok) log('clear')
      return r
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })
}

module.exports = { registerProfileIpc }
