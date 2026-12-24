'use strict'

// 浏览器调试端口发现（原版 main.js:7843-7856 browsers:list）。
// 核心由 core/browsers.js（B06）提供：只发现用户自己以 --remote-debugging-port 启动的浏览器。
function registerBrowsersIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerBrowsersIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('browsers', text) } catch {}
  }
  ipcMain.handle('browsers:list', async () => {
    try {
      const core = deps.browsers || require('../core/browsers')
      if (!core || typeof core.listBrowsers !== 'function') {
        return { ok: false, error: 'browsers-core-missing', browsers: [] }
      }
      const browsers = await core.listBrowsers()
      return { ok: true, browsers: Array.isArray(browsers) ? browsers : [] }
    } catch (err) {
      const msg = String((err && err.message) || err)
      log(`listBrowsers 失败：${msg}`)
      return { ok: false, error: msg, browsers: [] }
    }
  })
}

module.exports = { registerBrowsersIpc }
