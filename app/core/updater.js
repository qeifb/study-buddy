'use strict'

// v1.17.0：应用自动更新（electron-updater + GitHub Releases）。
// 设计要点：
//  - 仅打包态启用（开发态默认禁用，避免 dev 启动报错/误触发安装）；SB_FORCE_DEV_UPDATE=1 可强制启用。
//  - 自动检查：启动后延迟约 10 秒首次检查，之后每 4 小时一次；失败只写日志不打扰。
//  - 下载：autoDownload=true，带 blockmap 差分；失败自动回退全量（electron-updater 内置）。
//  - 下载完成：主进程弹窗询问「立即重启安装 / 稍后」；同一版本只弹一次。
//    「立即重启安装」→ quitAndInstall(true, true)（静默 + 装完重启）；「稍后」→ autoInstallOnAppQuit 在下次退出时安装。
//  - SB_UPDATE_FEED_URL 可覆盖更新源为 generic（本地测试/镜像用）。

const RELEASE_PAGE_URL = 'https://github.com/qeifb/study-buddy/releases/latest'
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const FIRST_CHECK_DELAY_MS = 10 * 1000

function toNumber(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function friendlyError(err) {
  const raw = String((err && (err.message || err.error || err)) || err || '')
  const msg = raw || '未知错误'
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|fetch failed|network|socket hang up|getaddrinfo/i.test(msg)) {
    return '无法连接更新服务器，请检查网络或代理设置'
  }
  if (/\b404\b|Cannot find latest|not found/i.test(msg)) {
    return '更新源未找到更新清单（可能尚未发布新版本）'
  }
  if (/\b403\b|\b429\b|rate limit|too many requests/i.test(msg)) {
    return '更新服务器暂时限流，请稍后再试'
  }
  if (/sha512|checksum|integrity|signature/i.test(msg)) {
    return '更新包校验失败，已放弃本次更新'
  }
  return '检查更新失败：' + msg
}

// 可注入依赖的更新器工厂（便于单测：注入 fake autoUpdater/app/dialog）。
function createUpdater(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const app = d.app
  const dialog = d.dialog
  const env = d.env || process.env
  const getWindow = typeof d.getWindow === 'function' ? d.getWindow : () => null
  const showMainWindow = typeof d.showMainWindow === 'function' ? d.showMainWindow : () => {}
  const beforeInstall = typeof d.beforeInstall === 'function' ? d.beforeInstall : () => {}
  const log = typeof d.log === 'function' ? d.log : () => {}
  const onState = typeof d.onState === 'function' ? d.onState : () => {}
  const logLine = (level, text) => { try { log(level, text) } catch {} }

  let updater = d.autoUpdater || null
  let enabled = false
  let stopped = false
  let firstTimer = null
  let intervalTimer = null
  let checking = false
  let manual = false
  let status = 'idle'
  let availableVersion = ''
  let progress = null
  let lastError = ''
  let promptedVersions = new Set()
  let prompting = false
  let installing = false
  let snoozedVersion = ''
  let currentVersion = ''
  let lastCheckedAt = 0

  const readVersion = () => {
    try { return String((app && typeof app.getVersion === 'function' && app.getVersion()) || '') } catch { return '' }
  }

  function getState() {
    return {
      enabled,
      status,
      currentVersion,
      availableVersion,
      progress,
      error: lastError,
      manual,
      snoozedVersion,
      canInstall: status === 'downloaded' || status === 'installing',
      installing,
      releasePageUrl: RELEASE_PAGE_URL,
      lastCheckedAt,
    }
  }

  function emit() {
    try { onState(getState()) } catch {}
  }

  function setStatus(next) {
    if (status === next) return
    status = next
    emit()
  }

  function loggerAdapter() {
    return {
      info: (...args) => logLine('info', args.map(String).join(' ')),
      warn: (...args) => logLine('warn', args.map(String).join(' ')),
      error: (...args) => logLine('error', args.map(String).join(' ')),
      debug: (...args) => { try { log('debug', args.map(String).join(' ')) } catch {} },
    }
  }

  function configure() {
    try { updater.autoDownload = true } catch {}
    try { updater.autoInstallOnAppQuit = true } catch {}
    try { updater.allowPrerelease = false } catch {}
    try { updater.allowDowngrade = false } catch {}
    try { updater.logger = loggerAdapter() } catch {}
    // 开发态强制启用（SB_FORCE_DEV_UPDATE=1）时，必须同时打开 forceDevUpdateConfig，否则 electron-updater 的 isUpdaterActive() 仍返回 false
    if (app && !app.isPackaged) { try { updater.forceDevUpdateConfig = true } catch {} }
    const feed = String(env.SB_UPDATE_FEED_URL || '').trim()
    if (feed && typeof updater.setFeedURL === 'function') {
      try {
        updater.setFeedURL({ provider: 'generic', url: feed })
        logLine('info', '更新源已覆盖为 generic: ' + feed)
      } catch (err) {
        logLine('warn', 'setFeedURL 失败: ' + friendlyError(err))
      }
    }
  }

  function bindEvents() {
    const on = (name, fn) => { try { updater.on(name, fn) } catch {} }
    on('checking-for-update', () => {
      if (status !== 'checking') { status = 'checking'; emit() }
    })
    on('update-available', (info) => {
      const v = String((info && info.version) || '')
      availableVersion = v
      lastError = ''
      progress = { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 }
      status = 'downloading'
      logLine('info', '发现新版本 v' + (v || '?') + '（当前 v' + currentVersion + '），开始下载')
      emit()
    })
    on('update-not-available', (info) => {
      const wasManual = manual
      manual = false
      progress = null
      lastError = ''
      lastCheckedAt = Date.now()
      status = 'not-available'
      logLine('info', '已是最新版本 v' + currentVersion + (info && info.version ? '（远端 v' + info.version + '）' : ''))
      emit()
      if (wasManual) logLine('info', '手动检查：已是最新版本')
    })
    on('download-progress', (p) => {
      const info = p || {}
      progress = {
        percent: Math.max(0, Math.min(100, Math.round(Number(info.percent) || 0))),
        transferred: Number(info.transferred) || 0,
        total: Number(info.total) || 0,
        bytesPerSecond: Number(info.bytesPerSecond) || 0,
      }
      status = 'downloading'
      emit()
    })
    on('update-downloaded', (info) => {
      const v = String((info && info.version) || availableVersion || '')
      availableVersion = v
      lastError = ''
      status = 'downloaded'
      logLine('info', '更新 v' + (v || '?') + ' 下载完成，等待用户确认安装')
      emit()
      void promptInstall(v)
    })
    on('error', (err) => {
      const msg = friendlyError(err)
      lastError = msg
      checking = false
      progress = null
      status = 'error'
      logLine('error', '更新错误: ' + msg)
      emit()
    })
  }

  async function promptInstall(version) {
    if (prompting || !version || promptedVersions.has(version)) return
    if (installing) return
    promptedVersions.add(version)
    prompting = true
    try {
      try { showMainWindow() } catch {}
      const win = getWindow()
      const parent = win && typeof win.isDestroyed === 'function' && !win.isDestroyed() ? win : null
      if (!dialog || typeof dialog.showMessageBox !== 'function') return
      const res = await dialog.showMessageBox(parent, {
        type: 'info',
        title: '发现新版本',
        message: '学伴答疑 v' + version + ' 已下载完成',
        detail: '是否立即重启并安装更新？\n选择「稍后」则会在下次退出应用时自动安装。',
        buttons: ['立即重启安装', '稍后'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      if (res && res.response === 0) {
        installNow()
      } else {
        snooze(version)
      }
    } catch (err) {
      logLine('warn', '安装确认弹窗失败: ' + friendlyError(err))
    } finally {
      prompting = false
    }
  }

  function snooze(version) {
    snoozedVersion = String(version || availableVersion || '')
    logLine('info', '用户选择稍后安装 v' + (snoozedVersion || '?') + '（下次退出时自动安装）')
    emit()
    return { ok: true, status, snoozedVersion }
  }

  function installNow() {
    if (!enabled || !updater) return { ok: false, error: '当前环境未启用自动更新' }
    if (installing) return { ok: true, status: 'installing' }
    if (status !== 'downloaded') return { ok: false, error: '没有已下载完成的更新' }
    installing = true
    status = 'installing'
    emit()
    try { beforeInstall() } catch {}
    let ok = false
    try {
      ok = updater.quitAndInstall(true, true) !== false
    } catch (err) {
      lastError = friendlyError(err)
      ok = false
    }
    if (!ok) {
      installing = false
      status = 'downloaded'
      logLine('error', '启动安装器失败: ' + (lastError || '未知错误'))
      emit()
      return { ok: false, error: lastError || '启动安装器失败' }
    }
    logLine('info', '已调用 quitAndInstall(true, true)，静默安装并重启')
    return { ok: true, status: 'installing' }
  }

  async function checkForUpdates(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const isManual = Boolean(o.manual)
    if (!enabled || !updater) {
      return { ok: false, status: 'disabled', error: '当前环境未启用自动更新' }
    }
    if (installing) return { ok: true, status: 'installing' }
    if (status === 'downloading') return { ok: true, status: 'downloading', version: availableVersion }
    if (status === 'downloaded') {
      return { ok: true, status: 'downloaded', version: availableVersion, canInstall: true }
    }
    if (checking) {
      if (isManual) manual = true
      return { ok: true, status: 'checking' }
    }
    checking = true
    manual = isManual
    lastError = ''
    status = 'checking'
    emit()
    try {
      const result = await updater.checkForUpdates()
      checking = false
      if (!result) {
        status = 'idle'
        emit()
        return { ok: false, status: 'disabled', error: '当前环境未启用自动更新' }
      }
      if (result.downloadPromise && typeof result.downloadPromise.catch === 'function') {
        result.downloadPromise.catch((err) => {
          // 下载失败由 error 事件统一处理；这里只吞掉 promise rejection，防 unhandledRejection
          try { logLine('warn', 'downloadPromise rejected: ' + friendlyError(err)) } catch {}
        })
      }
      if (status === 'checking') {
        // 兜底：某些 provider 未触发 update-not-available 事件
        manual = false
        lastCheckedAt = Date.now()
        status = 'not-available'
        emit()
      }
      return { ok: status !== 'error', status, error: lastError || undefined, version: availableVersion || undefined }
    } catch (err) {
      checking = false
      lastError = friendlyError(err)
      status = 'error'
      logLine('error', '检查更新失败: ' + lastError)
      emit()
      return { ok: false, status: 'error', error: lastError }
    }
  }

  function startSchedule() {
    const firstDelay = toNumber(env.SB_UPDATE_FIRST_DELAY_MS, FIRST_CHECK_DELAY_MS)
    const interval = toNumber(env.SB_UPDATE_INTERVAL_MS, CHECK_INTERVAL_MS)
    firstTimer = setTimeout(() => {
      if (stopped) return
      void checkForUpdates({ manual: false })
    }, Math.max(0, firstDelay))
    intervalTimer = setInterval(() => {
      if (stopped) return
      if (status === 'downloaded' || status === 'installing' || checking) return
      void checkForUpdates({ manual: false })
    }, Math.max(1000, interval))
    if (typeof firstTimer.unref === 'function') firstTimer.unref()
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref()
  }

  function init() {
    currentVersion = readVersion()
    const isPackaged = !!(app && app.isPackaged)
    const forceDev = String(env.SB_FORCE_DEV_UPDATE || '') === '1'
    if (!isPackaged && !forceDev) {
      enabled = false
      status = 'disabled'
      logLine('info', '开发态跳过自动更新（打包态才启用）')
      return { enabled: false, reason: 'dev' }
    }
    if (!updater) {
      try {
        const mod = require('electron-updater')
        updater = mod && mod.autoUpdater
      } catch (err) {
        enabled = false
        status = 'error'
        lastError = '更新模块不可用：' + friendlyError(err)
        logLine('error', lastError)
        return { enabled: false, reason: 'module-missing' }
      }
    }
    if (!updater) {
      enabled = false
      status = 'error'
      lastError = '更新模块不可用'
      return { enabled: false, reason: 'module-missing' }
    }
    enabled = true
    stopped = false
    configure()
    bindEvents()
    startSchedule()
    logLine('info', '更新器已启用 currentVersion=v' + currentVersion + (String(env.SB_UPDATE_FEED_URL || '').trim() ? ' feed=generic' : ' feed=github'))
    emit()
    return { enabled: true }
  }

  function stop() {
    stopped = true
    try { if (firstTimer) clearTimeout(firstTimer) } catch {}
    try { if (intervalTimer) clearInterval(intervalTimer) } catch {}
    firstTimer = null
    intervalTimer = null
  }

  return {
    init,
    stop,
    checkForUpdates,
    installNow,
    snooze,
    getState,
    isQuittingForInstall: () => installing,
    _promptInstall: promptInstall,
  }
}

// 模块级单例（main.js 使用）
let singleton = null

function initUpdater(opts) {
  if (!singleton) singleton = createUpdater(opts)
  return singleton.init()
}

function getUpdater() {
  return singleton
}

module.exports = {
  RELEASE_PAGE_URL,
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  friendlyError,
  createUpdater,
  initUpdater,
  getUpdater,
}
