'use strict'

// 扩展通道 IPC（原版 main.js:9729-9782 ext:status/tabs/probe/reconnect）。
// 新版扩展服务 core/extserver.js 提供 getStatus()；ext:probe 依赖扩展端通用任务，当前扩展仅处理 seek，
// 未实现时如实返回 probe-unsupported，不伪造成功。
function registerExtIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerExtIpc 需要传入 ipcMain')
  const getExtServer = typeof deps.getExtServer === 'function' ? deps.getExtServer : () => null
  const getPort = typeof deps.getPort === 'function' ? deps.getPort : () => 0
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('ext', text) } catch {}
  }

  const snapshot = () => {
    const info = getExtServer()
    const st = info && typeof info.getStatus === 'function' ? info.getStatus() : null
    const last = st && st.lastHello ? st.lastHello : null
    return {
      info,
      connected: Boolean(st && st.connected),
      hello: last ? { ...last, at: last.lastSeen || last.at || 0, tabs: Array.isArray(last.tabs) ? last.tabs : [] } : null,
      tabs: last && Array.isArray(last.tabs) ? last.tabs : [],
      pendingJobs: st ? Number(st.pendingJobs) || 0 : 0,
    }
  }

  ipcMain.handle('ext:status', async () => {
    const s = snapshot()
    return {
      ok: true,
      port: getPort(),
      listening: Boolean(s.info),
      connected: s.connected,
      hello: s.hello,
      tabs: s.tabs,
      pendingJobs: s.pendingJobs,
    }
  })

  ipcMain.handle('ext:reconnect', async () => {
    const s = snapshot()
    log(`reconnect port=${getPort()} connected=${s.connected}`)
    return { ok: true, port: getPort(), connected: s.connected }
  })

  ipcMain.handle('ext:tabs', async () => {
    const s = snapshot()
    return { ok: true, tabs: s.tabs, connected: s.connected }
  })

  ipcMain.handle('ext:probe', async (_e, payload) => {
    const info = snapshot().info
    if (!info) return { ok: false, error: '扩展服务未启动' }
    if (typeof info.probe === 'function') {
      try { return await info.probe(payload || {}) } catch (err) {
        return { ok: false, error: String((err && err.message) || err) }
      }
    }
    return {
      ok: false,
      error: 'probe-unsupported',
      detail: '当前扩展端未实现 probe 任务（仅处理 seek 任务），待 B01 扩展补充',
    }
  })
}

module.exports = { registerExtIpc }
