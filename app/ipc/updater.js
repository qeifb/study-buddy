'use strict'

// v1.17.0：应用自动更新 IPC（通道与 preload.js 的 studyBuddy.updater 成对）
//   updater:state            → 当前更新状态快照
//   updater:check            → 手动检查更新（manual=true）
//   updater:install          → 立即重启并安装已下载的更新
//   updater:snooze           → 稍后安装（下次退出时自动安装）
//   updater:openReleasePage  → 打开发布页手动下载（兜底）
// 事件 updater:status 由 main.js 在 onState 回调里广播给所有窗口。

function disabledState() {
  return {
    enabled: false,
    status: 'disabled',
    currentVersion: '',
    availableVersion: '',
    progress: null,
    error: '',
    manual: false,
    snoozedVersion: '',
    canInstall: false,
    installing: false,
    releasePageUrl: 'https://github.com/qeifb/study-buddy/releases/latest',
    lastCheckedAt: 0,
  }
}

function registerUpdaterIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ipcMain = d.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerUpdaterIpc 需要传入 ipcMain')
  const getUpdater = typeof d.getUpdater === 'function' ? d.getUpdater : () => null
  const openExternal = typeof d.openExternal === 'function' ? d.openExternal : null

  const current = () => {
    const u = getUpdater()
    return u && typeof u.getState === 'function' ? u.getState() : disabledState()
  }

  ipcMain.handle('updater:state', () => current())

  ipcMain.handle('updater:check', async () => {
    const u = getUpdater()
    if (!u) return { ok: false, status: 'disabled', error: '当前环境未启用自动更新' }
    try {
      return await u.checkForUpdates({ manual: true })
    } catch (err) {
      return { ok: false, status: 'error', error: String((err && err.message) || err || '检查更新失败') }
    }
  })

  ipcMain.handle('updater:install', () => {
    const u = getUpdater()
    if (!u) return { ok: false, error: '当前环境未启用自动更新' }
    return u.installNow()
  })

  ipcMain.handle('updater:snooze', () => {
    const u = getUpdater()
    if (!u) return { ok: false, error: '当前环境未启用自动更新' }
    return u.snooze()
  })

  ipcMain.handle('updater:openReleasePage', async () => {
    const url = (current() && current().releasePageUrl) || 'https://github.com/qeifb/study-buddy/releases/latest'
    if (!openExternal) return { ok: false, error: '当前环境不支持打开外部链接' }
    try {
      await openExternal(url)
      return { ok: true, url }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err || '打开失败') }
    }
  })
}

module.exports = { registerUpdaterIpc }
