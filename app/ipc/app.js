'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { checkOpenPath } = require('../core/safe-open')
const paths = require('../core/paths')
const signature = require('../core/signature')

function errorText(err) {
  return String(err && err.message ? err.message : err)
}

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`
  if (v >= 1024) return `${(v / 1024).toFixed(0)} KB`
  return `${v} B`
}

function dirStats(dir) {
  let files = 0
  let bytes = 0
  const walk = (cur) => {
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) {
        files++
        try { bytes += fs.statSync(full).size } catch {}
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

function registerAppIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ipcMain = d.ipcMain
  const app = d.app
  const screen = d.screen
  const shell = d.shell
  const port = d.port
  const appendAppLog = typeof d.appendAppLog === 'function' ? d.appendAppLog : () => {}
  const log = (moduleName, text) => {
    try { appendAppLog(moduleName, text) } catch {}
  }
  const settings = d.settings || require('../core/settings')

  const getWin = () => {
    try { return typeof d.getWindow === 'function' ? d.getWindow() : null } catch { return null }
  }

  // T15：登录自启动唯一构造/读写（开发态带 app 目录，打包态直接 exe）
  const buildLoginItem = () => {
    if (app && app.isPackaged) return { path: process.execPath, args: [] }
    return { path: process.execPath, args: [d.appDir || paths.APP_DIR] }
  }
  const readAutoStart = () => {
    const item = buildLoginItem()
    const st = app.getLoginItemSettings({ path: item.path, args: item.args })
    return Boolean(st && st.executableWillLaunchAtLogin)
  }
  const setAutoStart = (enabled) => {
    try {
      const item = buildLoginItem()
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: item.path, args: item.args })
      return true
    } catch (err) {
      log('autostart', `写入登录项失败：${errorText(err)}`)
      return false
    }
  }

  const mediaCacheDir = () => path.join(paths.getDataDir(), '.media-cache')
  const framesDir = () => path.join(paths.getDataDir(), '.media')
  const statMediaCache = () => {
    const dir = mediaCacheDir()
    const frames = framesDir()
    const a = dirStats(dir)
    const b = dirStats(frames)
    return {
      dir,
      files: a.files,
      bytes: a.bytes,
      ok: true,
      framesDir: frames,
      framesFiles: b.files,
      framesBytes: b.bytes,
      framesOk: true,
    }
  }

  ipcMain.handle('app:info', () => {
    // 署名与数字认证信息：同时校验应用包元数据是否被篡改
    let sig = { ok: false, issues: ['read-failed'] }
    try {
      const pkgText = fs.readFileSync(path.join(paths.APP_DIR, 'package.json'), 'utf8')
      sig = signature.verifyIntegrity(JSON.parse(pkgText), pkgText)
    } catch {}
    return {
      version: app.getVersion(),
      productName: '学伴答疑',
      edition: 'contest',
      port,
      platform: process.platform,
      electron: process.versions.electron,
      // T09 / 047 B04-4：契约目录字段（NOTES_DIR === MEDIA_LOGS_DIR === LOG_DIR = data/log）
      dataDir: paths.getDataDir(),
      notesDir: paths.getLogsDir(),
      logsDir: paths.getLogsDir(),
      mediaLogsDir: paths.getLogsDir(),
      // 署名 / 版权 / 数字认证标记
      author: signature.AUTHOR,
      copyright: signature.COPYRIGHT,
      signature: signature.SIGNATURE,
      signatureOk: Boolean(sig && sig.ok),
      signatureIssues: sig && Array.isArray(sig.issues) ? sig.issues : [],
    }
  })

  // 047 §2.1 #2：可见窗口/屏幕工作区完整形状（渲染层 autoCollapseBySize 读 bounds + screenWork.w/h）
  ipcMain.handle('app:windowState', () => {
    const w = getWin()
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return { exists: false }
    try {
      const bounds = typeof w.getBounds === 'function' ? w.getBounds() : null
      let screenWork = null
      if (bounds && screen && typeof screen.getDisplayMatching === 'function') {
        const display = screen.getDisplayMatching(bounds)
        const wa = display && (display.workAreaSize || display.workArea)
        if (wa) {
          screenWork = {
            w: wa.width,
            h: wa.height,
            scale: display && typeof display.scaleFactor === 'number' ? display.scaleFactor : 1,
          }
        }
      }
      if (!screenWork && screen && typeof screen.getPrimaryDisplay === 'function') {
        const display = screen.getPrimaryDisplay()
        const wa = (display && (display.workAreaSize || display.workArea)) || { width: 0, height: 0 }
        screenWork = {
          w: wa.width,
          h: wa.height,
          scale: display && typeof display.scaleFactor === 'number' ? display.scaleFactor : 1,
        }
      }
      let s = {}
      try { s = settings.getAll() || {} } catch {}
      let hasTray = false
      try { hasTray = typeof d.hasTray === 'function' ? Boolean(d.hasTray()) : false } catch {}
      return {
        exists: true,
        bounds,
        screenWork,
        visible: typeof w.isVisible === 'function' ? w.isVisible() : false,
        minimized: typeof w.isMinimized === 'function' ? w.isMinimized() : false,
        maximized: typeof w.isMaximized === 'function' ? w.isMaximized() : false,
        fullScreen: typeof w.isFullScreen === 'function' ? w.isFullScreen() : false,
        alwaysOnTop: typeof w.isAlwaysOnTop === 'function' ? w.isAlwaysOnTop() : false,
        skipTaskbar: typeof w.isSkipTaskbar === 'function' ? Boolean(w.isSkipTaskbar()) : false,
        focused: typeof w.isFocused === 'function' ? w.isFocused() : false,
        closeAction: s.closeAction || 'tray',
        closeRemember: Boolean(s.closeRemember),
        hasTray,
      }
    } catch (err) {
      return { exists: false, error: errorText(err) }
    }
  })

  ipcMain.handle('app:log', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { text: payload }
    const moduleName = typeof p.module === 'string' && p.module ? p.module : 'renderer'
    const text = p.text !== undefined ? p.text : (p.message !== undefined ? p.message : '')
    appendAppLog(moduleName, String(text == null ? '' : text))
    return { ok: true }
  })

  ipcMain.handle('shell:openPath', async (_event, input) => {
    const checked = checkOpenPath(input)
    if (!checked.ok) {
      appendAppLog('shell:openPath', `拒绝 ${JSON.stringify(input)} 原因=${checked.error}`)
      return { ok: false, error: checked.error }
    }

    let message
    try {
      message = await shell.openPath(input)
    } catch (err) {
      message = errorText(err)
    }
    // shell.openPath 返回空串才算成功
    if (message === '') {
      if (checked.kind === 'directory') {
        let fg = null
        try {
          const fo = require('../core/folder-open')
          fg = await fo.ensureExplorerForeground(input, d.folderOpenOptions || undefined)
        } catch (err) {
          fg = { ok: false, error: errorText(err) }
        }
        if (fg && fg.ok && fg.foreground) {
          appendAppLog('shell:openPath', `打开目录并前置 ${input}`)
          return { ok: true, kind: 'directory', foreground: true, activated: true, dir: input }
        }
        // 第104轮补充：shell.openPath 已成功打开目录（Explorer 窗口已出现），Windows 前台锁/焦点确认失败不应误报「无法打开」；
        // 仍返回 foreground:false 供诊断，但整体按打开成功处理（不再弹出「无法打开日志文件夹」错误 toast）。
        appendAppLog('shell:openPath', `已打开目录（未能确认前置）${input}: ${(fg && fg.error) || 'foreground-failed'}`)
        return {
          ok: true, kind: 'directory', foreground: false, activated: Boolean(fg && fg.activated), dir: input,
          note: 'foreground-unconfirmed',
        }
      }
      return { ok: true }
    }
    appendAppLog('shell:openPath', `打开失败 ${input}: ${message}`)
    return { ok: false, error: message || 'open-failed' }
  })

  // ---------- T23：窗口/退出四通道 ----------
  ipcMain.handle('app:quit', () => {
    // 延后 200ms 让 IPC 回包先返回（渲染层/探测都能拿到 {ok:true}）
    setTimeout(() => {
      try { app.quit() } catch {}
    }, 200)
    return { ok: true }
  })

  ipcMain.handle('app:hideToTray', () => {
    const w = getWin()
    if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) return { ok: false, error: 'no-window' }
    try { w.hide() } catch (err) { return { ok: false, error: errorText(err) } }
    return { ok: true }
  })

  ipcMain.handle('app:forceShow', () => {
    try {
      const w = getWin()
      if (w && !(typeof w.isDestroyed === 'function' && w.isDestroyed())) {
        try {
          if (typeof w.isMinimized === 'function' && w.isMinimized()) w.restore()
          w.show()
          if (typeof w.setSkipTaskbar === 'function') w.setSkipTaskbar(false)
          if (typeof w.moveTop === 'function') w.moveTop()
          if (typeof w.focus === 'function') w.focus()
        } catch {}
        const visible = typeof w.isVisible === 'function' ? w.isVisible() : true
        return { ok: true, visible }
      }
      if (typeof d.createWindow === 'function') {
        d.createWindow()
        return { ok: true, created: true }
      }
      return { ok: false, error: 'no-window' }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  })

  ipcMain.handle('app:resetTopMost', () => {
    const fixed = []
    try {
      const main = getWin()
      const BW = d.BrowserWindow
      let all = []
      if (BW && typeof BW.getAllWindows === 'function') all = BW.getAllWindows()
      else if (main) all = [main]
      for (const w of all) {
        if (!w || (typeof w.isDestroyed === 'function' && w.isDestroyed())) continue
        try { w.setAlwaysOnTop(false) } catch {}
        if (w === main) fixed.push('main')
        else {
          let label = 'window'
          try { label = w.getTitle() || `window-${w.id || fixed.length}` } catch {}
          fixed.push(label)
        }
      }
    } catch (err) {
      return { ok: false, error: errorText(err), fixed }
    }
    return { ok: true, fixed }
  })

  // ---------- T15：开机自启 ----------
  ipcMain.handle('app:getAutoStart', () => {
    try {
      return { ok: true, enabled: readAutoStart() }
    } catch (err) {
      return { ok: false, error: errorText(err) }
    }
  })

  ipcMain.handle('app:setAutoStart', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : null
    if (!p || !Object.prototype.hasOwnProperty.call(p, 'enabled')) return { ok: false, error: 'bad-payload' }
    const want = Boolean(p.enabled)
    try {
      const wrote = setAutoStart(want)
      const actual = readAutoStart()
      if (!wrote || actual !== want) {
        log('autostart', `设置未生效：期望 ${want}、回读 ${actual}`)
        return { ok: false, enabled: actual, error: 'verify-failed' }
      }
      try { if (settings && typeof settings.setMany === 'function') settings.setMany({ autoStartEnabled: want }) } catch {}
      return { ok: true, enabled: actual }
    } catch (err) {
      let actual = false
      try { actual = readAutoStart() } catch {}
      return { ok: false, enabled: actual, error: errorText(err) }
    }
  })

  // ---------- T23：视频缓存自动清除 / 统计 / 打开目录 ----------
  ipcMain.handle('app:getCacheAutoClear', () => {
    try {
      const s = settings.getAll() || {}
      return Object.assign({ ok: true, enabled: Boolean(s.mediaCacheAutoClear) }, statMediaCache())
    } catch (err) {
      return { ok: false, error: errorText(err), enabled: false }
    }
  })

  ipcMain.handle('app:setCacheAutoClear', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : null
    if (!p || !Object.prototype.hasOwnProperty.call(p, 'enabled')) return { ok: false, error: 'bad-payload' }
    const want = Boolean(p.enabled)
    try {
      settings.setMany({ mediaCacheAutoClear: want })
      const actual = Boolean((settings.getAll() || {}).mediaCacheAutoClear)
      if (actual !== want) {
        log('cache', `自动清除设置未生效：期望 ${want}、回读 ${actual}`)
        return { ok: false, enabled: actual, error: 'verify-failed' }
      }
      log('cache', `视频缓存自动清除 = ${want ? '开启' : '关闭'}`)
      return Object.assign({ ok: true, enabled: actual }, statMediaCache())
    } catch (err) {
      return { ok: false, enabled: false, error: errorText(err) }
    }
  })

  ipcMain.handle('app:openCacheDir', async () => {
    const dir = mediaCacheDir()
    try {
      if (!fs.existsSync(dir)) {
        return { ok: false, missing: true, dir, error: '缓存目录还不存在（还没有下载过视频）' }
      }
      let msg = ''
      try {
        msg = await shell.openPath(dir)
      } catch (err) {
        msg = errorText(err)
      }
      if (msg) return { ok: false, error: `open-failed: ${msg}`, dir }
      return { ok: true, dir }
    } catch (err) {
      return { ok: false, error: errorText(err), dir }
    }
  })

  // Batch4：iOS 连续曲率圆角路径（core/squircle.js 提供 registerSquircleIpc）
  try {
    const sq = require('../core/squircle')
    if (sq && typeof sq.registerSquircleIpc === 'function') sq.registerSquircleIpc({ ipcMain })
  } catch (err) {
    log('ui', `squircle IPC 注册失败：${errorText(err)}`)
  }
}

module.exports = { registerAppIpc }
