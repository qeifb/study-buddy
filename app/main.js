'use strict'

const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { execFile } = require('node:child_process')
const { app, BrowserWindow, screen, Tray, Menu, nativeImage, ipcMain, shell, dialog, globalShortcut } = require('electron')

const paths = require('./core/paths')
const signature = require('./core/signature')
const settingsCore = require('./core/settings')
const expert = require('./core/expert')
const storeCore = require('./core/store')
const aiCore = require('./core/ai')
const aiChat = require('./core/ai-chat')
const webAskCore = require('./core/web-ask')
const tokenStats = require('./core/token-stats')
const { DEFAULT_PORT, createExtServer } = require('./core/extserver')
const { PipelineManager } = require('./core/pipeline-manager')
const { registerAppIpc } = require('./ipc/app')
const { registerSettingsIpc } = require('./ipc/settings')
const { registerChatIpc } = require('./ipc/chat')
const { registerLessonsIpc, broadcastLogsChanged } = require('./ipc/lessons')
const { registerAiIpc } = require('./ipc/ai')
const { registerReviewIpc, runAiCacheExitClean } = require('./ipc/review')
const { registerExpertIpc } = require('./ipc/expert')
const { registerBooksIpc } = require('./ipc/books')
const { registerProjectsIpc } = require('./ipc/projects')
const { registerSourcesIpc } = require('./ipc/sources')
const { registerArtifactsIpc } = require('./ipc/artifacts')
const { registerTemplatesIpc } = require('./ipc/templates')
const { registerExportsIpc } = require('./ipc/exports')
const { registerProfileIpc } = require('./ipc/profile')
const { registerModulesIpc } = require('./ipc/modules')
const { registerCollabIpc } = require('./ipc/collab')
const { registerM5Ipc } = require('./ipc/m5')
const { registerM5bIpc } = require('./ipc/m5b')
const { registerShortcutsIpc } = require('./ipc/shortcuts')
const { registerDiskIpc } = require('./ipc/disk')
const { registerUpdaterIpc } = require('./ipc/updater')
const toolsPaths = require('./ipc/tools-paths')
const perfRunner = require('./core/perf-runner')
const updaterCore = require('./core/updater')
const { getMachineNames } = require('./ipc/gpu')

const APP_DIR = paths.APP_DIR
const APP_ID = paths.APP_ID
// 端口支持环境变量覆盖（多会话并行真机测试用；不设时仍用默认 39516）
const EXT_PORT = Number(process.env.STUDY_BUDDY_PORT) || DEFAULT_PORT
const APP_LOG_MAX_BYTES = 1024 * 1024
const BOOT_T0 = Date.now()

let win = null
let tray = null
let closeDialog = null
let isQuitting = false
let probeServer = null
let extServerInfo = null
// T16：退出清理闸门（destroy 窗口会触发 window-all-closed，必须先判它）
let _quittingAfterClean = false
let _exitHardTimer = null
// v1.17.0：应用自动更新器实例（打包态在 onReady 里初始化；开发态为 null）
let updater = null
let expertIpc = null
let booksIpc = null
let shortcutsIpc = null
let chatIpc = null
let lessonsIpc = null
let logsWatcher = null
let logsWatchTimer = null
let extPipeline = null
// 扩展「下载」任务回执：jobId/chapterId → 状态（供 /ext/captureStatus 查询与日志）
const extCaptureTasks = new Map()
function pruneExtCaptureTasks() {
  if (extCaptureTasks.size <= 60) return
  const arr = Array.from(extCaptureTasks.values()).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
  while (extCaptureTasks.size > 50 && arr.length) {
    const old = arr.shift()
    if (old) extCaptureTasks.delete(old.jobId)
  }
}
function registerExtCaptureTask(task) {
  const t = { ...task, status: 'queued', stage: 'queued', file: '', segments: 0, error: '', detail: '', reason: '', createdAt: Date.now(), updatedAt: Date.now() }
  extCaptureTasks.set(t.jobId, t)
  pruneExtCaptureTasks()
  return t
}
// 失败简短原因（供 /ext/captureStatus 的 task.reason 与扩展/面板提示消费）
function friendlyCaptureFailure(error, detail) {
  const s = `${error || ''} ${detail || ''}`
  if (/blob:/i.test(s)) return '扩展嗅探到的是浏览器本地视频流（blob:），无法直接下载；将改用视频页面地址重试'
  if (/403|forbidden|protected|drm|encrypted|signature|expired|过期|加密|受保护|版权/i.test(s)) return '资源受保护或链接已失效（已自动带 Referer/UA 重试；仍失败请刷新课程页面后重试）'
  if (/404|not found|no-video|未找到/i.test(s)) return '未找到可下载的视频资源'
  if (/timeout|timed out|超时|ETIMEDOUT/i.test(s)) return '下载超时，请稍后重试'
  if (/network|ENOTFOUND|ECONNRESET|连接/i.test(s)) return '网络异常，无法连接资源地址'
  return detail ? String(detail).slice(0, 120) : (error ? String(error) : '下载失败')
}
function attachPipelineError(job, errCode, detail) {
  if (job && typeof job === 'object') {
    job.errorCode = String(errCode || 'failed')
    job.errorDetail = String(detail || '').slice(0, 600)
  }
}
function findExtCaptureTask(query) {
  const q = query && typeof query === 'object' ? query : {}
  const jobId = String(q.jobId || '')
  const chapterId = String(q.chapterId || '')
  if (jobId && extCaptureTasks.has(jobId)) return extCaptureTasks.get(jobId)
  if (chapterId) {
    for (const t of extCaptureTasks.values()) if (t.chapterId === chapterId) return t
  }
  return null
}
function getExtCaptureTask(query) {
  const t = findExtCaptureTask(query)
  return t ? { ...t } : null
}
function updateExtCaptureTask(key, patch) {
  const k = String(key || '')
  if (!k) return
  let t = extCaptureTasks.get(k)
  if (!t) {
    for (const x of extCaptureTasks.values()) { if (x.chapterId === k) { t = x; break } }
  }
  if (!t) return
  Object.assign(t, patch && typeof patch === 'object' ? patch : {}, { updatedAt: Date.now() })
}

function sinceBoot() {
  return `${Date.now() - BOOT_T0}ms`
}

// 应用日志唯一实现：落盘 <root>/data/app.log，单文件滚动上限 1MB
function appendAppLog(moduleName, text) {
  try {
    const dataDir = paths.getDataDir()
    fs.mkdirSync(dataDir, { recursive: true })
    const file = paths.getAppLogPath()
    const body = text === undefined || text === null ? '' : String(text)
    const line = `[${new Date().toISOString()}] [${moduleName || 'app'}] ${body}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    try {
      const stat = fs.statSync(file)
      if (stat.size + lineBytes > APP_LOG_MAX_BYTES) {
        // 与原版一致：1MB 轮转保留 3 代（app.log → .1 → .2 → .3，最老丢弃）
        try { fs.rmSync(`${file}.3`, { force: true }) } catch {}
        try { fs.renameSync(`${file}.2`, `${file}.3`) } catch {}
        try { fs.renameSync(`${file}.1`, `${file}.2`) } catch {}
        try { fs.renameSync(file, `${file}.1`) } catch {}
      }
    } catch {}
    fs.appendFileSync(file, line, 'utf8')
  } catch {}
}

// 注入必须晚于 appendAppLog 定义，否则 core 模块拿到 undefined
expert.setLogWriter(appendAppLog)
storeCore.setLogWriter(appendAppLog)

// Chromium userData 与用户数据分离，避免锁文件冲突
try {
  fs.mkdirSync(paths.getRuntimeDir(), { recursive: true })
  app.setPath('userData', paths.getRuntimeDir())
} catch {}
try { app.setAppUserModelId(APP_ID) } catch {}

function appIconPath() {
  const icon = path.join(APP_DIR, 'assets', 'app.ico')
  return fs.existsSync(icon) ? icon : undefined
}

function trayIconPath() {
  // 与原版 loadTrayIcon 一致：优先多倍率 tray-icon.png，其次 tray.ico，最后 app.ico
  for (const name of ['tray-icon.png', 'tray.ico', 'app.ico']) {
    const icon = path.join(APP_DIR, 'assets', name)
    if (fs.existsSync(icon)) return icon
  }
  return undefined
}

function showMainWindow() {
  if (!win || win.isDestroyed()) {
    try { createWindow() } catch {}
    return
  }
  try {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.setSkipTaskbar(false)
    win.setAlwaysOnTop(false)
    win.moveTop()
    win.focus()
  } catch {}
}

// T10：logs:changed 真实广播出口。
// 转写/抓取/示例日志等写盘出口落盘后，主进程监听 data/log 下 .md 的写盘/rename 事件，
// 防抖后向所有存活窗口广播 logs:changed（无 payload）；写盘出口也可直接调用 notifyLogsChanged()。
function notifyLogsChanged(reason) {
  try {
    const sent = broadcastLogsChanged(() => BrowserWindow.getAllWindows())
    if (sent > 0) appendAppLog('logs', `logs:changed 已广播（${reason || '写盘'}）→ ${sent} 个窗口`)
    return sent
  } catch {
    return 0
  }
}

function startLogsWatcher() {
  if (logsWatcher) return
  const dir = paths.getLogsDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    logsWatcher = fs.watch(dir, { recursive: true }, (_eventType, filename) => {
      const name = filename ? String(filename) : ''
      if (!name || !/\.md(?:\.|$)/i.test(name)) return
      if (logsWatchTimer) clearTimeout(logsWatchTimer)
      logsWatchTimer = setTimeout(() => {
        logsWatchTimer = null
        notifyLogsChanged('fs-watch')
      }, 150)
    })
    logsWatcher.on('error', (err) => {
      appendAppLog('logs', `日志目录监听异常：${err && err.message ? err.message : err}`)
    })
  } catch (err) {
    appendAppLog('logs', `启动日志目录监听失败：${err && err.message ? err.message : err}`)
  }
}

function stopLogsWatcher() {
  if (logsWatchTimer) {
    clearTimeout(logsWatchTimer)
    logsWatchTimer = null
  }
  if (logsWatcher) {
    try { logsWatcher.close() } catch {}
    logsWatcher = null
  }
}

function normalizeCloseAction(value) {
  if (value === 'tray' || value === 'minimize') return 'tray'
  if (value === 'quit') return 'quit'
  return null
}

// T11：托盘是否真的可用（创建失败 / 已销毁都算不可用）
function isTrayAvailable() {
  if (!tray) return false
  try {
    if (typeof tray.isDestroyed === 'function' && tray.isDestroyed()) return false
  } catch {
    return false
  }
  return true
}

// T11 安全阀：托盘可用才隐藏到托盘；托盘不可用时降级为最小化（绝不隐藏窗口造成隐形进程）
function hideToTrayOrMinimize() {
  if (!win || win.isDestroyed()) return
  if (!isTrayAvailable()) {
    try {
      win.show()
      win.minimize()
      win.setSkipTaskbar(false)
    } catch {}
    appendAppLog('tray', '托盘不可用，关闭动作降级为最小化（不隐藏窗口）')
    return
  }
  try {
    win.setSkipTaskbar(false)
    win.hide()
  } catch {}
  appendAppLog('close', '已最小化到托盘')
}

function fmtBytes(n) {
  const v = Number(n) || 0
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${v} B`
}

// T16：挂起清理清单（data/pending-clean.json，字符串或 {path} 数组；当前无写入方时为空）
function readPendingClean() {
  try {
    const file = path.join(paths.getDataDir(), 'pending-clean.json')
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function flushPendingClean(reason) {
  const file = path.join(paths.getDataDir(), 'pending-clean.json')
  const list = readPendingClean()
  let done = 0
  let remaining = 0
  let freed = 0
  const left = []
  for (const item of list) {
    const p = typeof item === 'string' ? item : item && (item.path || item.file)
    if (!p) {
      remaining++
      continue
    }
    try {
      let size = 0
      try {
        const st = fs.statSync(p)
        size = st.isFile() ? st.size : 0
      } catch {}
      fs.rmSync(p, { recursive: true, force: true })
      done++
      freed += size
    } catch {
      remaining++
      left.push(item)
    }
  }
  try {
    if (remaining === 0) fs.rmSync(file, { force: true })
    else fs.writeFileSync(file, JSON.stringify(left, null, 2), 'utf8')
  } catch {}
  appendAppLog('cache', `${reason}：清理退出待删 ${done + remaining} 项 / ${fmtBytes(freed)}，仍剩 ${remaining} 项`)
  return { done, remaining, freed }
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve('timeout')
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve('error')
      },
    )
  })
}

function closeExtServer() {
  const server = extServerInfo && extServerInfo.server
  if (!server || typeof server.close !== 'function') return Promise.resolve()
  return new Promise((resolve) => {
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

function applyCloseChoice(result) {
  const action = normalizeCloseAction(result && typeof result === 'object' ? result.act : null)
  const remember = !!(result && result.remember)
  if (!action) return

  // 与原版 persistCloseBehavior 对齐：closeAction / closeRemember 始终落盘（remember=false 时下次仍会询问）
  try {
    settingsCore.setMany({ closeAction: action, closeRemember: remember })
    appendAppLog('close', `已保存关闭选择：${action} remember=${remember}`)
  } catch (err) {
    appendAppLog('close', `保存关闭偏好失败: ${err && err.message ? err.message : err}`)
  }

  if (result && typeof result.autostart === 'boolean') {
    try {
      const want = Boolean(result.autostart)
      const wrote = writeAutoStart(want)
      const actual = readAutoStart()
      try { settingsCore.setMany({ autoStartEnabled: want }) } catch {}
      appendAppLog('close', `关闭设置中更新开机自启：期望 ${want} 回读 ${actual}${wrote ? '' : '（写入异常）'}`)
    } catch (err) {
      appendAppLog('close', `保存开机自启失败: ${err && err.message ? err.message : err}`)
    }
  }

  if (action === 'tray') {
    hideToTrayOrMinimize()
    return
  }

  isQuitting = true
  appendAppLog('close', '用户选择直接退出')
  app.quit()
}

function openCloseDialog() {
  if (closeDialog && !closeDialog.isDestroyed()) {
    closeDialog.show()
    closeDialog.focus()
    return
  }

  let autoStartOn = false
  try { autoStartOn = readAutoStart() } catch { autoStartOn = false }

  const parent = win && !win.isDestroyed() ? win : undefined
  const DIALOG_W = 460
  const dlg = new BrowserWindow({
    // 先隐藏加载，按渲染层实测内容高度 setContentSize 后再显示（避免固定 440 留白与闪烁）
    useContentSize: true,
    width: DIALOG_W,
    height: 320,
    parent,
    modal: !!parent,
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    icon: appIconPath(),
    backgroundColor: '#18191d',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'close-dialog.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  closeDialog = dlg
  let showTimer = null
  let loaded = false
  let failed = false
  let fallbackShown = false
  let lastTheme = 'dark'

  let settled = false
  const finish = (result) => {
    if (settled) return
    settled = true
    if (showTimer) { clearTimeout(showTimer); showTimer = null }
    ipcMain.removeListener('close-dialog:result', onResult)
    if (!dlg.isDestroyed()) dlg.close()
    if (closeDialog === dlg) closeDialog = null
    applyCloseChoice(result)
  }
  const onResult = (event, result) => {
    if (event.sender !== dlg.webContents) return
    finish(result)
  }
  ipcMain.on('close-dialog:result', onResult)
  dlg.on('closed', () => {
    if (showTimer) { clearTimeout(showTimer); showTimer = null }
    if (closeDialog === dlg) closeDialog = null
    finish(null)
  })

  const revealMeasured = async () => {
    if (dlg.isDestroyed()) return
    let natural = 0
    try {
      natural = await Promise.race([
        dlg.webContents.executeJavaScript('Math.ceil(document.body.getBoundingClientRect().height)', true),
        new Promise((resolve) => setTimeout(() => resolve(0), 400)),
      ])
    } catch {}
    if (dlg.isDestroyed()) return
    const h = Math.max(120, Math.round(Number(natural) || 0) + 10)
    try { dlg.setContentSize(DIALOG_W, h) } catch {}
    if (showTimer) { clearTimeout(showTimer); showTimer = null }
    try { if (!dlg.isVisible()) dlg.show() } catch {}
  }

  const fallbackErrorPage = (reason) => {
    if (dlg.isDestroyed() || fallbackShown) return
    fallbackShown = true
    if (showTimer) { clearTimeout(showTimer); showTimer = null }
    appendAppLog('close', `关闭设置对话框加载异常，显示静态回退页：${reason || 'unknown'}`)
    const light = lastTheme === 'light'
    const bg = light ? '#f7f8fa' : '#18191d'
    const fg = light ? '#15181c' : '#e8eaed'
    const dim = light ? '#414850' : '#a8aeb6'
    const line = light ? 'rgba(0,0,0,.14)' : 'rgba(255,255,255,.07)'
    const btn = light ? '#ffffff' : '#212328'
    const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>关闭设置</title><style>'
      + `html,body{margin:0;padding:0;background:${bg};color:${fg};font:13.5px/1.5 system-ui,"Microsoft YaHei",sans-serif}body{padding:16px;box-sizing:border-box}`
      + '.lead{margin:0 0 8px;font-size:12.5px;color:' + dim + '}.box{border:1px solid ' + line + ';border-radius:12px;background:' + (light ? '#fff' : '#1c1e22') + ';padding:12px;margin-bottom:10px}'
      + '.btns{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}button{padding:6px 14px;border-radius:10px;border:1px solid ' + line + ';background:' + btn + ';color:' + fg + ';font:inherit;cursor:pointer}button.primary{background:#4560e8;border-color:#4560e8;color:#fff}'
      + '</style></head><body><p class="lead">关闭设置暂时无法加载，可直接关闭窗口或退出程序。</p>'
      + '<div class="box">当前设置未被修改。你可以稍后再次关闭窗口以打开关闭设置。</div>'
      + '<div class="btns"><button type="button" onclick="window.closeDialog&&window.closeDialog.submit(null)">关闭</button>'
      + '<button class="primary" type="button" onclick="window.closeDialog&&window.closeDialog.submit({act:\'quit\',remember:false,autostart:false})">退出程序</button></div></body></html>'
    try {
      dlg.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).then(() => {
        loaded = true
        return revealMeasured()
      }).catch(() => { try { finish(null) } catch {} })
    } catch {
      try { finish(null) } catch {}
    }
  }

  dlg.webContents.on('did-fail-load', (_e, code, desc) => {
    if (fallbackShown) return
    failed = true
    appendAppLog('close', `关闭设置对话框加载失败 code=${code} desc=${desc || ''}`)
    fallbackErrorPage('did-fail-load:' + code)
  })
  dlg.webContents.once('did-finish-load', () => {
    loaded = true
    revealMeasured()
  })
  // 兜底：极端情况下 did-finish-load 未触发时不能把空白窗口直接显示出来
  showTimer = setTimeout(() => {
    showTimer = null
    if (dlg.isDestroyed() || loaded || dlg.isVisible()) return
    failed = true
    fallbackErrorPage('load-timeout')
  }, 3000)

  ;(async () => {
    let theme = 'dark'
    try {
      if (win && !win.isDestroyed()) {
        const t = await Promise.race([
          Promise.resolve(win.webContents.executeJavaScript("localStorage.getItem('sb.theme') || ''", true)).catch(() => ''),
          new Promise((resolve) => setTimeout(() => resolve(''), 180)),
        ])
        if (t === 'light') theme = 'light'
      }
    } catch {}
    lastTheme = theme
    if (dlg.isDestroyed() || failed) return
    try { dlg.setBackgroundColor(theme === 'light' ? '#f7f8fa' : '#18191d') } catch {}
    try {
      await dlg.loadFile(path.join(APP_DIR, 'renderer', 'close-dialog.html'), {
        query: { autostart: autoStartOn ? '1' : '0', theme },
      })
    } catch (err) {
      appendAppLog('close', `关闭设置 loadFile 失败：${err && err.message ? err.message : err}`)
      fallbackErrorPage('load-file-failed')
    }
  })()
}
// 应用署名/版权/数字认证标记校验（未授权副本检测）
function verifyAppSignature() {
  try {
    const pkgText = fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')
    return signature.verifyIntegrity(JSON.parse(pkgText), pkgText)
  } catch (err) {
    return { ok: false, issues: ['read-failed'], brand: signature.getBrand() }
  }
}

function createWindow() {
  if (win && !win.isDestroyed()) {
    showMainWindow()
    return win
  }

  const initWork = screen.getPrimaryDisplay().workAreaSize
  const availW = initWork.width - 48
  const availH = initWork.height - 48
  let vw = Math.max(640, Math.round(availW * 0.75))
  let vh = Math.round((vw * 9) / 16)
  if (vh > availH) {
    vh = availH
    vw = Math.round((vh * 16) / 9)
  }

  const w = new BrowserWindow({
    width: vw,
    height: vh,
    minWidth: Math.min(640, vw),
    minHeight: Math.min(360, vh),
    show: false,
    alwaysOnTop: false,
    fullscreenable: false,
    focusable: true,
    backgroundColor: '#1a1a1a',
    title: '学伴答疑',
    icon: appIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  win = w
  // 署名 / 版权 / 数字认证标记自检（防盗版去署名：标记异常时记录日志并在标题标注「未授权副本」，不阻断使用）
  try {
    const sig = verifyAppSignature()
    if (!sig.ok && !w.isDestroyed()) {
      try { w.setTitle('学伴答疑 · 未授权副本') } catch {}
      appendAppLog('signature', `检测到署名/版权标记异常（${sig.issues.join(',')}），已标记为未授权副本`)
    }
  } catch {}

  let shownOnce = false
  const revealMainWindow = (why) => {
    if (!w || w.isDestroyed()) return
    if (w.isMinimized()) w.restore()
    if (!w.isVisible()) w.show()
    if (!shownOnce) {
      shownOnce = true
      w.moveTop()
      w.focus()
      appendAppLog('boot', `窗口首次显示（${why}）+${sinceBoot()}`)
    }
  }

  w.once('ready-to-show', () => revealMainWindow('ready-to-show'))
  w.webContents.once('did-finish-load', () => revealMainWindow('did-finish-load'))
  setTimeout(() => revealMainWindow('safety-timeout'), 1200)

  // 两条独立通路都要拦：location.href 走 will-navigate，window.open 走 setWindowOpenHandler
  w.webContents.on('will-navigate', (event, url) => {
    if (!/^https?:/i.test(url)) {
      event.preventDefault()
      return
    }
    event.preventDefault()
    shell.openExternal(url).catch((err) => {
      appendAppLog('navigate', `打开外部链接失败: ${err && err.message ? err.message : err}`)
    })
  })
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) {
      shell.openExternal(url).catch((err) => {
        appendAppLog('navigate', `打开外部链接失败: ${err && err.message ? err.message : err}`)
      })
    }
    return { action: 'deny' }
  })

  w.on('close', (event) => {
    if (isQuitting) return
    let current = {}
    try { current = settingsCore.getAll() } catch {}
    const remembered = current.closeRemember ? normalizeCloseAction(current.closeAction) : null
    if (remembered) {
      event.preventDefault()
      applyCloseChoice({ act: remembered, remember: false })
      return
    }
    event.preventDefault()
    openCloseDialog()
  })

  // 最小化完全交给系统默认，不拦截、不 hide
  w.on('minimize', () => {
    if (w && !w.isDestroyed()) w.setSkipTaskbar(false)
  })
  w.on('show', () => {})
  w.on('closed', () => {
    if (win === w) win = null
    // B05：主窗口关闭时一并销毁专家 HTML 预览窗口
    try { if (expertIpc && typeof expertIpc.destroyPreviewWindow === 'function') expertIpc.destroyPreviewWindow() } catch {}
  })

  w.loadFile(path.join(APP_DIR, 'renderer', 'index.html'))
  appendAppLog('boot', `窗口已创建 ${vw}x${vh} +${sinceBoot()}`)
  return w
}

function createTray() {
  if (isTrayAvailable()) return tray
  try {
    let image = nativeImage.createFromPath(trayIconPath() || '')
    if (!image || image.isEmpty()) {
      appendAppLog('tray', '托盘图标加载失败，降级为空图标')
      image = nativeImage.createEmpty()
    }
    tray = new Tray(image)
    tray.setToolTip('学伴答疑 · 运行中（可从右下角托盘区打开）')
    const menu = Menu.buildFromTemplate([
      { label: '学伴答疑 · 运行中', enabled: false },
      { type: 'separator' },
      { label: '打开学伴答疑', click: () => showMainWindow() },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ])
    tray.setContextMenu(menu)
    // 契约/原版：单击与双击都恢复主窗口
    tray.on('click', () => showMainWindow())
    tray.on('double-click', () => showMainWindow())
    return tray
  } catch (err) {
    // T11：托盘创建失败必须显式记录并置空；关闭时安全阀会降级为最小化
    try { if (tray && typeof tray.destroy === 'function') tray.destroy() } catch {}
    tray = null
    appendAppLog('tray', `托盘创建失败，关闭窗口时将降级为最小化：${err && err.message ? err.message : err}`)
    return null
  }
}

// 第二道单实例判据：必须用 http.Server，探测成功的 server 就地交给 createExtServer 复用
function tryClaimPort(port) {
  return new Promise((resolve) => {
    const probe = http.createServer()
    probe.once('error', (err) => resolve({ ok: false, code: err && err.code }))
    probe.once('listening', () => resolve({ ok: true, server: probe }))
    probe.listen(port, '127.0.0.1')
  })
}

const LEGACY_SKIP_DIR_RE = /^(Code Cache|GPUCache|Network|Cache|DawnGraphiteCache|DawnWebGPUCache|ShaderCache|GrShaderCache|Local Storage|Session Storage|IndexedDB|blob_storage|Service Worker|Crashpad|BrowserMetrics)/i

function copyDirSkipExisting(srcDir, dstDir) {
  const result = { copied: 0, skipped: 0, errors: 0 }
  const walk = (from, to) => {
    let entries
    try {
      entries = fs.readdirSync(from, { withFileTypes: true })
    } catch {
      result.errors++
      return
    }
    try {
      fs.mkdirSync(to, { recursive: true })
    } catch {
      result.errors++
      return
    }
    for (const entry of entries) {
      const src = path.join(from, entry.name)
      const dst = path.join(to, entry.name)
      if (entry.isDirectory()) {
        if (LEGACY_SKIP_DIR_RE.test(entry.name)) {
          result.skipped++
          continue
        }
        walk(src, dst)
      } else if (entry.isFile()) {
        if (fs.existsSync(dst)) {
          result.skipped++
          continue
        }
        try {
          fs.copyFileSync(src, dst)
          result.copied++
        } catch {
          result.errors++
        }
      }
    }
  }
  walk(srcDir, dstDir)
  return result
}

function migrateLegacyData() {
  const dataDir = paths.getDataDir()
  const marker = path.join(dataDir, '.legacy-migrated')
  if (fs.existsSync(marker)) return

  const local = process.env.LOCALAPPDATA || ''
  const roaming = process.env.APPDATA || ''
  const candidates = [
    local && path.join(local, 'study-buddy'),
    roaming && path.join(roaming, 'study-buddy'),
    local && path.join(local, 'study-buddy-app'),
    local && path.join(local, 'dsh-study-companion'),
    roaming && path.join(roaming, 'study-buddy', 'study-buddy'),
  ].filter(Boolean)

  const currentRoot = path.resolve(paths.getRoot()).toLowerCase()
  const groups = []
  for (const legacyRoot of candidates) {
    const resolved = path.resolve(legacyRoot)
    if (resolved.toLowerCase() === currentRoot) continue
    if (!fs.existsSync(resolved)) continue
    const legacyData = fs.existsSync(path.join(resolved, 'data')) ? path.join(resolved, 'data') : resolved
    const result = copyDirSkipExisting(legacyData, dataDir)
    groups.push({ from: legacyData, to: dataDir, ...result })
  }

  try {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), groups }, null, 2), 'utf8')
  } catch {}
  appendAppLog('migrate', `旧数据迁移检查完成，来源 ${groups.length} 个`)
}

function startCleanupStale() {
  try {
    const dataDir = paths.getDataDir()
    const now = Date.now()
    const maxAge = 24 * 60 * 60 * 1000
    for (const name of fs.readdirSync(dataDir)) {
      if (!name.includes('.tmp-')) continue
      const full = path.join(dataDir, name)
      try {
        const stat = fs.statSync(full)
        if (stat.isFile() && now - stat.mtimeMs > maxAge) fs.unlinkSync(full)
      } catch {}
    }
  } catch {}
}

// 开机自启唯一构造/读写（与原版 buildLoginItem / readAutoStart / setAutoStart 对齐）
function buildLoginItem() {
  if (app.isPackaged) return { path: process.execPath, args: [] }
  return { path: process.execPath, args: [APP_DIR] }
}
function readAutoStart() {
  try {
    const item = buildLoginItem()
    const st = app.getLoginItemSettings({ path: item.path, args: item.args })
    return Boolean(st && st.executableWillLaunchAtLogin)
  } catch {
    return false
  }
}
function writeAutoStart(enabled) {
  try {
    const item = buildLoginItem()
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: item.path, args: item.args })
    return true
  } catch (err) {
    appendAppLog('autostart', `写入登录项失败: ${err && err.message ? err.message : err}`)
    return false
  }
}

function applyAutoStart() {
  try {
    const s = settingsCore.getAll() || {}
    const intent = typeof s.autoStartEnabled === 'boolean' ? s.autoStartEnabled : null
    const want = buildLoginItem()
    const login = app.getLoginItemSettings({ path: want.path, args: want.args })
    const items = login && Array.isArray(login.launchItems) ? login.launchItems : []
    const selfPath = String(process.execPath || '').toLowerCase()
    const mine = items.find((it) => it && it.scope !== 'machine' && String(it.path || '').toLowerCase() === selfPath)
    const pathOk = Boolean(mine)
    const cur = mine && Array.isArray(mine.args) ? mine.args : []
    const argsOk = want.args.every((a) => cur.includes(a))
    const shouldLaunch = Boolean(login && login.executableWillLaunchAtLogin) || pathOk
    const needRestore = intent === true && !pathOk
    if ((shouldLaunch && (!pathOk || !argsOk)) || needRestore) {
      writeAutoStart(true)
      appendAppLog('autostart', `自启项自愈重写：pathOk=${pathOk} argsOk=${argsOk} intent=${intent}`)
    } else {
      appendAppLog('autostart', `willLaunch=${shouldLaunch} pathOk=${pathOk} argsOk=${argsOk} intent=${intent}`)
    }
  } catch (err) {
    appendAppLog('autostart', `应用开机自启检查失败: ${err && err.message ? err.message : err}`)
  }
}

function registerIpc() {
  registerAppIpc({
    ipcMain,
    app,
    screen,
    shell,
    port: EXT_PORT,
    appendAppLog,
    getWindow: () => win,
    createWindow,
    BrowserWindow,
    settings: settingsCore,
    appDir: APP_DIR,
    hasTray: () => isTrayAvailable(),
  })
  registerSettingsIpc({
    ipcMain,
    settings: settingsCore,
    onAutoStartChanged: applyAutoStart,
  })
  chatIpc = registerChatIpc({
    ipcMain,
    store: storeCore.store,
    ai: aiCore,
    tokenStats,
    appendAppLog,
    getWindow: () => win,
  })
  // B04 课程日志 / 媒体日志列表（logs:list / media:list）+ T24（shell:showItem / dialog:pickNotesDir）
  // Total.md 三通道委托真实 core/total-notes.js + core/total-refresh.js（B15 提供），需要注入 chat/readSettings
  lessonsIpc = registerLessonsIpc({
    ipcMain,
    shell,
    dialog,
    getWindow: () => win,
    appendAppLog,
    chat: aiCore.chat,
    readSettings: () => settingsCore.getAll(),
    toolsDir: () => toolsPaths.getToolsDir(),
    broadcastEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('media:event', payload) } catch {}
      }
    },
  })
  // B15 AI 补充通道（ai:route / ai:describe-error / ai:context-fit / ai:retry-plan /
  // ai:web-fallback / ai:chat-with-fallback / settings:model-caps / settings:test /
  // providers:models / providers:probe / model:capacity / usage:summary / usage:event）
  registerAiIpc({
    ipcMain,
    appendAppLog,
    ai: aiCore,
    chat: aiCore.chat,
    settings: settingsCore,
  })
  // B07 复盘三视图（review:build/get/clear、outline:*、summary:build、advice:*、
  // outline:saveCacheImg/loadCacheImg、app:get/setAiCacheClearOnExit）
  // B06/T33：outline:raster / outline:exportPng / outline:saveDataUrl / ext:seekTo
  registerReviewIpc({
    ipcMain,
    appendAppLog,
    chat: aiCore.chat,
    readSettings: () => settingsCore.getAll(),
    setSettings: (patch) => settingsCore.setMany(patch),
    hasKey: () => aiCore.hasKey(settingsCore.getAll()),
    getWindow: () => win,
    // T33/B14：ext:seekTo 原生转交 extserver 扩展任务队列；无扩展连接时返回 no-extension，不误报成功
    // 注：registerIpc() 先于 createExtServer() 执行，这里按调用时读取 extServerInfo，避免捕获 null
    seekVideo: (sec) => {
      if (!extServerInfo || typeof extServerInfo.enqueueSeek !== 'function') {
        return { ok: false, error: 'no-extension' }
      }
      return extServerInfo.enqueueSeek(sec, 'app')
    },
  })
  // B05 专家技能（expert:list / run / abort / open / retheme / artifacts / suggestTopic / preview + expert:event）
  expertIpc = registerExpertIpc({
    ipcMain,
    appendAppLog,
    expert,
    chat: aiCore.chat,
    getMainWindow: () => win,
  })
  // 附录D 书籍检索（books:search / list / download / cancel / current / cover + books:event）
  booksIpc = registerBooksIpc({
    ipcMain,
    appendAppLog,
    chat: aiCore.chat,
    hasKey: () => aiCore.hasKey(settingsCore.getAll()),
    broadcastEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('books:event', payload) } catch {}
      }
    },
  })
  // M1 学习项目 / 统一素材库（projects:* + sources:*）
  registerProjectsIpc({
    ipcMain,
    appendAppLog,
    broadcastEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('projects:event', payload) } catch {}
      }
    },
  })
  registerSourcesIpc({
    ipcMain,
    appendAppLog,
    broadcastEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('sources:event', payload) } catch {}
      }
    },
  })
  // M2a 结构化产物 / 编辑 / 版本（artifacts:*）；091 清理：无订阅者，不广播 artifacts:event
  registerArtifactsIpc({
    ipcMain,
    appendAppLog,
    chat: aiCore.chat,
  })
  // M2b 模板中心（templates:*）与导出中心（exports:*）；091 清理：无订阅者，不广播 exports:event
  registerTemplatesIpc({ ipcMain, appendAppLog })
  registerExportsIpc({
    ipcMain,
    appendAppLog,
  })
  // M2c 学习者画像（profile:get/set/clear）
  registerProfileIpc({ ipcMain, appendAppLog })
  // M3 专家模块（结构化生成 / 分析 / 局部操作 / 诊断测验 / 引文核验 / AI 声明 / 盲审）
  registerModulesIpc({
    ipcMain,
    appendAppLog,
    chat: aiCore.chat,
    hasKey: () => aiCore.hasKey(settingsCore.getAll()),
    readSettings: () => settingsCore.getAll(),
    broadcastEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('modules:event', payload) } catch {}
      }
    },
  })
  // M5a（P2）协作 / LMS 标准包 / LTI 1.3 本地自测 + 单元计划/视觉资产/演示动画/研究分析/论文过程
  registerCollabIpc({ ipcMain, appendAppLog })
  registerM5Ipc({ ipcMain, appendAppLog })
  // M5b（P2）书籍发现/OPDS/剪藏/同步/检索增强/跨书对比/音频概览
  registerM5bIpc({
    ipcMain,
    appendAppLog,
    chat: aiCore.chat,
    hasKey: () => aiCore.hasKey(settingsCore.getAll()),
  })
  // T19 全局快捷键（shortcuts:get / shortcuts:set + 启动注册）
  shortcutsIpc = registerShortcutsIpc({
    ipcMain,
    globalShortcut,
    settings: settingsCore,
    getWindow: () => win,
    showMainWindow,
    appendAppLog,
  })
  shortcutsIpc.init()
  // B03/B16 磁盘统计与可再生缓存清理（disk:usage / renewableStat / cleanRenewable）
  // 同入口挂出 Batch1 系统通道：gpu:status、perf:*、recordings:*、ext:status/tabs/probe/reconnect
  registerDiskIpc({
    ipcMain,
    appendAppLog,
    settings: settingsCore,
    toolsDir: () => toolsPaths.getToolsDir(),
    pickModelDir: () => toolsPaths.pickModelDir(toolsPaths.getToolsDir()),
    isTranscribing: () => Boolean(
      lessonsIpc && (
        (lessonsIpc.mediaIpc && lessonsIpc.mediaIpc.isBusy())
        || (lessonsIpc.captureIpc && lessonsIpc.captureIpc.isBusy())
        || (lessonsIpc.urlIpc && lessonsIpc.urlIpc.isBusy())
      ),
    ),
    dataDir: () => paths.getDataDir(),
    getExtServer: () => extServerInfo,
    getPort: () => EXT_PORT,
    broadcastPerfEvent: (payload) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { w.webContents.send('perf:event', payload) } catch {}
      }
    },
  })
  // v1.17.0：应用自动更新（updater:state / check / install / snooze / openReleasePage）
  registerUpdaterIpc({
    ipcMain,
    getUpdater: () => updater,
    openExternal: (url) => shell.openExternal(url),
  })
}

// 扩展端网页答疑：core/web-ask.js 已实现完整 handler（§3.15），主进程只负责注入真实依赖。
// 说明：core/total-notes.js / core/total-refresh.js 尚未实现（T08 P1），web-ask 内部按可选依赖 try/catch 降级。
function buildWebAskHandler() {
  let browsersCore = null
  let pageShotCore = null
  try { browsersCore = require('./core/browsers') } catch {}
  try { pageShotCore = require('./core/page-shot') } catch {}
  return webAskCore.createWebAskHandler({
    log: (text) => appendAppLog('web-ask', text),
    readSettings: () => settingsCore.getAll(),
    hasKey: () => aiCore.hasKey(settingsCore.getAll()),
    store: storeCore.store,
    tokenStats,
    // 网页答疑依赖注入：分段整页截图（B06 core/page-shot + core/browsers）
    listBrowsers: browsersCore && typeof browsersCore.listBrowsers === 'function' ? () => browsersCore.listBrowsers() : undefined,
    pageShot: pageShotCore || undefined,
    // web-ask 期望 chat 返回字符串；aiCore.chat 返回终态对象，这里做适配（失败抛出错误走 web-ask 重试/500）
    chat: async (opts) => {
      const r = await aiCore.chat(opts)
      if (r && typeof r === 'object') {
        if (r.ok === false) throw new Error(r.error || 'chat-failed')
        if (r.aborted === true) throw new Error('aborted')
        return String(r.reply || '')
      }
      return String(r || '')
    },
    // 写回会话后通知渲染层重拉当前会话（preload.onExternalAppend 已订阅 chats:externalAppend）
    sendExternalAppend: (chatId) => {
      if (!win || win.isDestroyed() || !win.webContents) return
      try { win.webContents.send('chats:externalAppend', { chatId }) } catch {}
    },
    // 扩展未带 chatId 时落到应用当前会话（渲染层 app:setActiveChat 上报；无会话时为空串，web-ask 保持只返回不写回）
    getActiveChat: () => (chatIpc && typeof chatIpc.getActiveChatId === 'function' ? chatIpc.getActiveChatId() : ''),
  })
}

// 扩展请求下载转码：POST /ext/captureLesson（扩展 background.js:757 调用）
// 扩展携带 srcs 直链时：core/urldl（或 m3u8 → core/capture.downloadHls）下载 → core/capture.transcribeAndSave 转写落盘。
function broadcastCaptureEvent(payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('capture:event', payload) } catch {}
  }
}

async function downloadAndTranscribeExt(src, { title, titleIsPage, pageTitle, onStage, signal } = {}) {
  const core = require('./core/capture')
  const urldl = require('./core/urldl')
  const say = (stage, text) => { try { if (typeof onStage === 'function') onStage(stage, text) } catch {} }
  let dl = null
  try {
    if (/\.m3u8(\?|$)/i.test(String(src || '')) && typeof core.downloadHls === 'function') {
      say('download', '发现 HLS 视频源，开始下载…')
      dl = await core.downloadHls(src, '', { signal })
      if (dl && dl.ok) dl = { ...dl, dir: path.dirname(dl.file || '') }
    } else if (urldl && typeof urldl.downloadAudio === 'function') {
      dl = await urldl.downloadAudio(src, { signal, wantVideo: true, onStage: (stage, text) => say(stage, text) })
    } else {
      return { ok: false, error: 'urldl-core-missing' }
    }
    if (!dl || !dl.ok) return { ok: false, error: (dl && dl.error) || 'download-failed', detail: (dl && dl.detail) || '' }
    say('transcribe', '下载完成，开始转写…')
    const realTitle = String((dl && dl.title) || '').trim()
    const finalTitle = realTitle && (titleIsPage || !title) ? realTitle : (realTitle || title)
    const res = await core.transcribeAndSave({
      mediaPath: dl.file,
      title: finalTitle,
      notesDir: paths.getLogsDir(),
      signal,
      onProgress: (stage, text) => say(stage, text),
    })
    return res && typeof res === 'object' ? res : { ok: false, error: 'transcribe-failed' }
  } finally {
    try { if (dl && dl.dir && dl.ownDir !== false && urldl && typeof urldl.cleanup === 'function') urldl.cleanup(dl.dir) } catch {}
  }
}

// 6.12 三级并行流水线：下载（单并发）→ 转码落盘（串行）→ AI 校对（串行，带超时保护与取消）
function buildExtPipeline() {
  const core = require('./core/capture')
  const urldl = require('./core/urldl')
  let proofread = null
  try { proofread = require('./core/proofread') } catch {}
  const emit = (ev) => {
    let currentFailDetail = ''
    let currentFailReason = ''
    try {
      const type = ev && ev.type ? String(ev.type) : 'pipeline'
      const job = ev && ev.job ? ev.job : null
      // 更新扩展下载任务状态（/ext/captureStatus 可查）
      if (job) {
        const key = job.jobId || job.chapterId
        const tr = job.transcribed && typeof job.transcribed === 'object' ? job.transcribed : {}
        const base = { stage: type, source: String(job.source || 'ext'), videoTitle: String(job.videoTitle || job.title || '').slice(0, 160), ...(tr.file ? { file: tr.file } : {}), ...(tr.title || job.title ? { title: tr.title || job.title } : {}), ...(tr.segments !== undefined ? { segments: Number(tr.segments) || 0 } : {}) }
        // v1.17.1：离线模式只有纯引擎转码（无 AI 修正）——verify 已短路跳过，这里让界面不出现「扩展 AI 修正｜开始/完成」的误导行
        const offlineNow = (() => { try { return String((require('./core/settings').getAll() || {}).aiMode || '') === 'offline' } catch { return false } })()
        if (type === 'ai-start' && offlineNow) {
          // 离线：直接进入终态（转码+落盘已完成，跳过 AI 修正）
          updateExtCaptureTask(key, { ...base, status: 'done', error: '', detail: '', reason: '', finishedAt: Date.now() })
          broadcastCaptureEvent({ type: 'stage', stage: 'pipeline-offline-done', text: `扩展转码｜完成（离线模式，跳过 AI 修正）：${String(job.videoTitle || job.title || '').slice(0, 80)}`, fromExt: true, title: String(job.videoTitle || job.title || '').slice(0, 160), videoTitle: String(job.videoTitle || job.title || '').slice(0, 160), source: String(job.source || 'ext'), file: String(tr.file || '').slice(0, 500), segments: Number(tr.segments) || 0, pipeline: { type: 'offline-done', jobId: job.jobId || '', chapterId: job.chapterId || '' } })
          return
        }
        if (type === 'ai-done' && offlineNow) return
        if (type === 'download-start' || type === 'transcode-start' || type === 'ai-start') {
          updateExtCaptureTask(key, { ...base, status: 'running', error: '', detail: '', reason: '' })
        } else if (type === 'transcode-done') {
          updateExtCaptureTask(key, { ...base, status: 'running' })
        } else if (type === 'ai-done') {
          updateExtCaptureTask(key, { ...base, status: 'done', error: '', detail: '', reason: '', finishedAt: Date.now() })
        } else if (type === 'job-failed') {
          const rawErr = String(ev.error || 'failed')
          let errCode = String((job && job.errorCode) || '')
          let detail = String((job && job.errorDetail) || ev.detail || ev.message || '')
          if (!errCode || (!detail && rawErr.includes(':'))) {
            const idx = rawErr.indexOf(': ')
            if (idx > 0) {
              if (!errCode) errCode = rawErr.slice(0, idx)
              if (!detail) detail = rawErr.slice(idx + 2)
            }
          }
          if (!errCode) errCode = rawErr
          if (!detail && rawErr !== errCode) detail = rawErr.slice(errCode.length).replace(/^[:\s]+/, '')
          detail = detail.slice(0, 600)
          const reason = friendlyCaptureFailure(errCode, detail)
          currentFailDetail = detail
          currentFailReason = reason
          const jobId = (job && job.jobId) || ''
          const chapterId = (job && job.chapterId) || ''
          updateExtCaptureTask(key, {
            ...base,
            status: 'failed',
            error: errCode,
            detail,
            reason,
            stage: `failed:${errCode}${detail ? ' · ' + detail.slice(0, 80) : ''}`,
            finishedAt: Date.now(),
          })
          appendAppLog('capture', `[ext:capture] 任务失败 jobId=${jobId} chapterId=${chapterId} error=${errCode} detail=${detail.slice(0, 300)}`)
        } else if (type === 'job-canceled') {
          updateExtCaptureTask(key, { ...base, status: 'canceled', error: 'canceled', detail: String(ev.error || '用户取消').slice(0, 300), reason: '用户取消', finishedAt: Date.now() })
        }
      } else if (type === 'canceled') {
        for (const t of extCaptureTasks.values()) {
          if (t.status === 'queued' || t.status === 'running') Object.assign(t, { status: 'canceled', error: 'canceled', finishedAt: Date.now(), updatedAt: Date.now() })
        }
      }
      // 关键阶段写 app.log，便于事后追溯：此前 emit 只广播内存事件，真实 app.log 只有入队与 logs:changed
      if (job && ['download-start', 'download-done', 'transcode-start', 'transcode-done', 'ai-start', 'ai-done', 'job-failed', 'job-canceled'].includes(type)) {
        try {
          const trNow = job.transcribed && typeof job.transcribed === 'object' ? job.transcribed : {}
          appendAppLog('capture', `[ext:capture] pipeline ${type} jobId=${job.jobId || ''} title=${String(job.videoTitle || trNow.title || job.title || '').slice(0, 60)}${(ev && ev.error) ? ' error=' + String(ev.error).slice(0, 160) : ''}${trNow.file ? ' file=' + String(trNow.file).slice(0, 220) : ''}`)
        } catch {}
      }
      let text = type
      if (type === 'skip-duplicate') text = `跳过重复任务 ${ev.chapterId || ''}`.trim()
      else if (job) text = `${type}：${job.title || job.src || job.chapterId || ''}`.slice(0, 160)
      const trInfo = job && job.transcribed && typeof job.transcribed === 'object' ? job.transcribed : {}
      let failDetail = String((job && job.errorDetail) || currentFailDetail || '').slice(0, 600)
      let failReason = String(currentFailReason || '').slice(0, 240)
      broadcastCaptureEvent({
        type: 'stage',
        stage: `pipeline-${type}`,
        text,
        fromExt: true,
        title: String(trInfo.title || (job && (job.videoTitle || job.title)) || '').slice(0, 160),
        videoTitle: String((job && job.videoTitle) || trInfo.title || (job && job.title) || '').slice(0, 160),
        source: String((job && job.source) || 'ext').slice(0, 40),
        pageTitle: String((job && job.pageTitle) || '').slice(0, 160),
        file: String(trInfo.file || '').slice(0, 500),
        segments: Number(trInfo.segments) || 0,
        error: String((ev && ev.error) || '').slice(0, 300),
        detail: failDetail,
        reason: failReason,
        pipeline: { type, jobId: (job && job.jobId) || '', chapterId: (job && job.chapterId) || (ev && ev.chapterId) || '' },
      })
    } catch {}
  }
  return new PipelineManager({
    download: async (job, { signal }) => {
      const failWith = (r) => {
        const code = String((r && r.error) || 'download-failed')
        const detail = String((r && (r.detail || r.message)) || '').slice(0, 600)
        attachPipelineError(job, code, detail)
        const e = new Error(detail ? `${code}: ${detail}` : code)
        e.code = code
        e.detail = detail
        return e
      }
      try {
        const src = job.src || (Array.isArray(job.preferSrcs) && job.preferSrcs[0]) || job.url || ''
        if (!src) {
          attachPipelineError(job, 'no-src', '未提供可下载的视频源')
          throw new Error('no-src: 未提供可下载的视频源')
        }
        let r = null
        if (/\.m3u8(\?|$)/i.test(src) && typeof core.downloadHls === 'function') {
          r = await core.downloadHls(src, '', { signal })
          if (r && r.ok) return { ...r, dir: path.dirname(r.file || '') }
        } else {
          r = await urldl.downloadAudio(src, {
            signal,
            wantVideo: true,
            referer: String(job.url || job.pageUrl || '').trim(),
            headers: job.headers && typeof job.headers === 'object' ? job.headers : undefined,
            title: job.title || '',
            onStage: (stage, text) => broadcastCaptureEvent({ type: 'stage', stage: String(stage || 'download'), text: String(text || ''), fromExt: true }),
          })
        }
        if (!r || r.ok === false) throw failWith(r)
        // 真实视频名以解析结果为准（抖音 desc / yt-dlp title.txt / 直链 title）：此前 r.title 被丢弃，
        // 日志与卡片一直沿用扩展传进来的页面标题（如用户主页标题「就你会玩」）。
        const realTitle = String((r && r.title) || '').trim()
        if (realTitle) {
          job.videoTitle = realTitle
          if (job.titleIsPage || !job.title) job.title = realTitle
        }
        return r
      } catch (e) {
        if (e && (e.name === 'AbortError' || e.name === 'CaptureAborted' || e.aborted === true || (signal && signal.aborted))) throw e
        if (!(job && job.errorDetail)) {
          const code = String((e && e.code) || 'download-failed')
          const detail = String((e && e.detail) || (e && e.message) || e || '').slice(0, 600)
          attachPipelineError(job, code, detail)
          if (e && typeof e === 'object' && !e.detail) e.detail = detail
        }
        throw e
      }
    },
    transcribe: async (job, { signal, download }) => {
      try {
        const r = await core.transcribeAndSave({
          mediaPath: download.file,
          title: job.videoTitle || job.title || '网页视频',
          notesDir: paths.getLogsDir(),
          signal,
          onProgress: (stage, text) => {
            broadcastCaptureEvent({ type: 'stage', stage: String(stage || 'transcribe'), text: String(text || ''), fromExt: true, title: String(job.videoTitle || job.title || '').slice(0, 160), videoTitle: String(job.videoTitle || job.title || '').slice(0, 160), source: String(job.source || 'ext') })
            try { appendAppLog('capture', `[ext:capture] stage ${String(stage || 'transcribe')} jobId=${job.jobId || ''} ${String(text || '').slice(0, 160)}`) } catch {}
          },
        })
        if (!r || r.ok === false) {
          const code = String((r && r.error) || 'transcribe-failed')
          const detail = String((r && (r.detail || r.message)) || '').slice(0, 600)
          attachPipelineError(job, code, detail)
          throw new Error(detail ? `${code}: ${detail}` : code)
        }
        // 画面证据文件：独立视频轨优先，其次合并后的视频容器（mp4/mkv）；临时目录保留到 AI 修正抽帧完成后再清理
        return { ...r, mediaPath: download.file, frameMediaPath: String(download.videoFile || download.file || '') }
      } catch (e) {
        try { if (download && download.dir && download.ownDir !== false && typeof urldl.cleanup === 'function') urldl.cleanup(download.dir) } catch {}
        throw e
      }
    },
    verify: async (job, { signal, transcribed }) => {
      try {
        if (!proofread || typeof proofread.verifyAndRepairLog !== 'function') return { ok: true, proofread: null }
        const logPath = transcribed && transcribed.file ? transcribed.file : ''
        if (!logPath) return { ok: true, proofread: null }
        // 与 B15/B06 对齐：视频文件把 vframe.frameDescFn 传给 verifyAndRepairLog（零参调用 + chat 逐帧描述）
        let frameDescFn = undefined
        try {
          const mediaCore = require('./core/media')
          const videoPath = (transcribed && (transcribed.frameMediaPath || transcribed.mediaPath)) || (job && job.src) || ''
          const isVideo = mediaCore && typeof mediaCore.isVideoFile === 'function' ? Boolean(mediaCore.isVideoFile(videoPath)) : Boolean(videoPath)
          if (isVideo && videoPath) {
            const vf = require('./core/vframe')
            if (vf && typeof vf.makeFrameDescFn === 'function') frameDescFn = vf.makeFrameDescFn({ videoPath, chat: aiCore.chat })
          }
        } catch {}
        const r = await proofread.verifyAndRepairLog({
          chat: aiCore.chat,
          segments: Array.isArray(transcribed.segmentList) ? transcribed.segmentList : [],
          title: (transcribed && transcribed.title) || job.title || '',
          logPath,
          frameDescFn,
          onStage: (stage, text) => {
            try { appendAppLog('capture', `[ext:capture] proofread ${String(stage || 'proofread')} jobId=${job.jobId || ''} ${String(text || '').slice(0, 160)}`) } catch {}
            // 离线模式：AI 修正被跳过，不再往日志卡追加「离线模式…」提示（避免在已结束的卡片后新建空卡）
            if (String(stage || '') === 'proofread-skip' && /^离线模式/.test(String(text || ''))) return
            broadcastCaptureEvent({ type: 'stage', stage: String(stage || 'proofread'), text: String(text || ''), fromExt: true, title: String((transcribed && transcribed.title) || job.videoTitle || job.title || '').slice(0, 160), videoTitle: String((transcribed && transcribed.title) || job.videoTitle || job.title || '').slice(0, 160), source: String(job.source || 'ext') })
          },
          signal,
        })
        if (r && r.ok === false) {
          const code = String(r.error || 'proofread-failed')
          const detail = String(r.detail || r.message || r.note || '').slice(0, 600)
          attachPipelineError(job, code, detail)
        }
        // 校对成功若已由 AI 重命名日志，把最终 file/title 回写 job，让 ai-done 与 /ext/captureStatus 拿到新名
        if (r && r.ok && job && job.transcribed && typeof job.transcribed === 'object') {
          if (r.file) job.transcribed.file = String(r.file)
          if (r.title) job.transcribed.title = String(r.title)
          if (r.oldFile) job.transcribed.oldFile = String(r.oldFile)
        }
        return r
      } finally {
        // 抽帧/逐帧识图结束后再清理下载临时目录（此前在 transcribe 结束就删，导致 AI 修正拿不到视频）
        try {
          const dl = job && job.download
          const dir = dl && dl.dir
          // ownDir=false（下载结果 dir 指向调用方共享 cacheDir）时不得整体删除缓存目录
          if (dir && dl.ownDir !== false && typeof urldl.cleanup === 'function') urldl.cleanup(dir)
        } catch {}
      }
    },
    onEvent: emit,
    aiTimeoutMs: Number(process.env.STUDY_BUDDY_PIPELINE_AI_TIMEOUT_MS) || 15 * 60 * 1000,
  })
}

function makeExtCaptureAdapter(ctx) {
  return {
    async captureLesson({ tabId } = {}) {
      const pageUrl = /^https?:\/\//i.test(String(ctx.pageUrl || '')) ? String(ctx.pageUrl).trim() : ''
      const pageTitle = String(ctx.pageTitle || '').trim()
      const ctxTitle = String(ctx.title || '').trim()
      // 标题来源判定：扩展标记 titleSource=page，或传进来的标题就是页面标题（如抖音用户主页标题「就你会玩」）
      const titleIsPage = Boolean(ctx.titleIsPage) || ctx.titleSource === 'page' || Boolean(pageTitle && ctxTitle && ctxTitle === pageTitle)
      let srcs = (Array.isArray(ctx.srcs) ? ctx.srcs : []).filter((x) => typeof x === 'string' && /^https?:\/\//i.test(x))
      // blob: 地址只存在于浏览器内存，yt-dlp 无法直接下载：改用视频页面地址（如 B 站 BV 页）
      if (!srcs.length && pageUrl) srcs.push(pageUrl)
      if (!srcs.length) {
        const info = extServerInfo && typeof extServerInfo.probe === 'function'
          ? await extServerInfo.probe({ tabId, timeoutMs: 20000 })
          : { ok: false, error: 'ext-queue-unavailable' }
        if (info && info.ok) {
          const r = info.result && typeof info.result === 'object' ? info.result : {}
          const fromList = Array.isArray(r.videoResources) ? (r.videoResources.find((x) => x && x.src) || {}).src : ''
          const raw = (r.video && r.video.src) || (r.streamVideo && r.streamVideo.src) || fromList || ''
          const v = /^https?:\/\//i.test(String(raw || '')) ? raw : pageUrl
          if (v) srcs.push(v)
          if (!ctx.title && r.title) ctx.title = String(r.title).slice(0, 80)
        } else if (pageUrl) {
          srcs.push(pageUrl)
        } else {
          return { ok: false, error: (info && info.error) || 'find-video-failed' }
        }
      }
      if (!srcs.length) return { ok: false, error: 'no-video', detail: '扩展探测未返回可下载视频源' }
      // downloadOnly=true（扩展[下载]路径）进入三级并行流水线；去重、取消、AI 超时由 PipelineManager 负责
      if (ctx.downloadOnly && extPipeline && typeof extPipeline.enqueue === 'function') {
        const chapterId = `ext:${tabId}:${srcs[0]}`
        const existing = findExtCaptureTask({ chapterId })
        if (existing && (existing.status === 'queued' || existing.status === 'running')) {
          return {
            ok: true, queued: false, duplicate: true, pipeline: true,
            jobId: existing.jobId, chapterId, title: ctx.title || existing.title,
            status: existing.status, statusUrl: `/ext/captureStatus?jobId=${encodeURIComponent(existing.jobId)}`, pollAfterMs: 2000,
          }
        }
        const jobId = `cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
        const added = extPipeline.enqueue({
          jobId,
          chapterId,
          tabId,
          src: srcs[0],
          preferSrcs: srcs.slice(),
          title: ctx.title,
          titleIsPage,
          pageTitle,
          source: 'ext',
          url: ctx.pageUrl || '',
          fromExt: true,
        })
        if (!added || !added.length) {
          const old = findExtCaptureTask({ chapterId })
          return {
            ok: true, queued: false, duplicate: true, pipeline: true,
            jobId: old ? old.jobId : '', chapterId, title: ctx.title,
            status: old ? old.status : 'duplicate',
            statusUrl: old ? `/ext/captureStatus?jobId=${encodeURIComponent(old.jobId)}` : '',
          }
        }
        const realJobId = (added[0] && added[0].jobId) || jobId
        registerExtCaptureTask({ jobId: realJobId, chapterId, tabId, title: ctx.title, videoTitle: '', titleIsPage, pageTitle, source: 'ext', src: srcs[0], pageUrl: ctx.pageUrl || '' })
        broadcastCaptureEvent({ type: 'stage', stage: 'pipeline-queued', text: `已入队三级流水线：${ctx.title || chapterId}`, fromExt: true, title: ctx.title || '', videoTitle: ctx.title || '', source: 'ext', pageTitle })
        return {
          ok: true, queued: true, pipeline: true,
          jobId: realJobId, chapterId, title: ctx.title, status: 'queued',
          statusUrl: `/ext/captureStatus?jobId=${encodeURIComponent(realJobId)}`, pollAfterMs: 2000,
        }
      }
      const res = await downloadAndTranscribeExt(srcs[0], { title: ctx.title, titleIsPage, pageTitle, onStage: ctx.onStage, signal: ctx.signal })
      if (res && res.ok) return { ...res, url: ctx.pageUrl || '', title: res.title || ctx.title }
      return res
    },
  }
}

async function handleExtCapture({ body } = {}) {
  const b = body && typeof body === 'object' ? body : {}
  const tabRaw = b.tabId
  const tabNum = Number(tabRaw)
  const tabId = (Number.isInteger(tabNum) && tabNum >= 0 && tabRaw !== '' && tabRaw !== null && tabRaw !== undefined) ? tabNum : null
  if (tabId === null) return { status: 400, payload: { ok: false, error: 'bad-request', message: '缺少 tabId' } }
  const pageUrlRaw = String(b.pageUrl || '').trim()
  const pageUrlValid = /^https?:\/\//i.test(pageUrlRaw) ? pageUrlRaw : ''
  const rawSrcs = Array.isArray(b.srcs) ? b.srcs.filter((x) => typeof x === 'string' && x) : []
  const httpSrcs = rawSrcs.filter((x) => /^https?:\/\//i.test(x))
  // 扩展嗅探到的 blob: 本地流不能交给下载器；改用页面地址（http/https）下载
  const srcs = httpSrcs.length ? httpSrcs : (pageUrlValid ? [pageUrlValid] : [])
  const mode = String(b.mode || '')
  const downloadOnly = Boolean(b.downloadOnly)
  const title = String(b.title || b.pageTitle || '网页视频').trim() || '网页视频'
  let core = null
  try { core = require('./core/capture') } catch {}
  if (!core || typeof core.captureLessonViaExtension !== 'function' || typeof core.transcribeAndSave !== 'function') {
    appendAppLog('capture', `[ext:capture] 扩展请求抓取 tabId=${tabId} mode=${mode || '(普通)'} 失败：core/capture.js 未就绪（B06）`)
    return {
      status: 503,
      payload: { ok: false, error: 'capture-core-missing', message: '抓取核心 core/capture.js 未就绪（B06）', tabId, srcs: srcs.length },
    }
  }
  appendAppLog('capture', `[ext:capture] 扩展请求抓取 tabId=${tabId} mode=${mode || '(普通)'} downloadOnly=${downloadOnly} srcs=${srcs.length} title=${title.slice(0, 60)}`)
  broadcastCaptureEvent({ type: 'stage', stage: 'connect', text: '扩展请求抓取 · 正在准备…', fromExt: true })
  const abortCtl = typeof core.beginAbortScope === 'function' ? core.beginAbortScope() : null
  const titleIsPage = Boolean(b.titleIsPage) || String(b.titleSource || '') === 'page' || Boolean(String(b.pageTitle || '').trim() && title === String(b.pageTitle || '').trim())
  const onStage = (stage, text) => broadcastCaptureEvent({ type: 'stage', stage: String(stage || ''), text: String(text || ''), fromExt: true, title: String(title || '').slice(0, 160), videoTitle: String(title || '').slice(0, 160), source: downloadOnly ? 'ext' : 'ext-page', pageTitle: String(b.pageTitle || '').slice(0, 160) })
  try {
    const adapter = makeExtCaptureAdapter({
      srcs,
      title,
      titleIsPage,
      pageTitle: String(b.pageTitle || '').trim(),
      pageUrl: pageUrlValid,
      downloadOnly,
      onStage,
      signal: abortCtl && abortCtl.signal,
    })
    const res = await core.captureLessonViaExtension({
      ext: adapter,
      tabId,
      reuse: !downloadOnly,
      downloadOnly,
      preferSrcs: srcs,
      notesDir: paths.getLogsDir(),
      onStage,
      signal: abortCtl && abortCtl.signal,
    })
    if (res && res.ok && res.queued) {
      // 异步流水线：只表示已入队，真实完成由 /ext/captureStatus 与 capture:event 回报
      appendAppLog('capture', `[ext:capture] 已入队 jobId=${res.jobId || ''} chapterId=${res.chapterId || ''} title=${(res.title || '').slice(0, 60)}`)
    } else if (res && res.ok && res.duplicate) {
      appendAppLog('capture', `[ext:capture] 重复任务已跳过 jobId=${res.jobId || ''} chapterId=${res.chapterId || ''} status=${res.status || ''}`)
    } else if (res && res.ok) {
      appendAppLog('capture', `[ext:capture] 完成 ${res.file || ''} 段数=${res.segments || 0}`)
      broadcastCaptureEvent({ type: 'stage', stage: 'done', text: `已保存到本地：${res.file || ''}`, fromExt: true, title: String(res.title || title || '').slice(0, 160), videoTitle: String(res.title || title || '').slice(0, 160), source: downloadOnly ? 'ext' : 'ext-page', pageTitle: String(b.pageTitle || '').slice(0, 160), file: String(res.file || '').slice(0, 500), segments: Number(res.segments) || 0 })
    } else {
      appendAppLog('capture', `[ext:capture] 失败 ${(res && res.error) || 'unknown'} ${String((res && res.detail) || '').slice(0, 160)}`)
      const failReason = friendlyCaptureFailure((res && res.error) || 'unknown', (res && res.detail) || '')
      broadcastCaptureEvent({ type: 'stage', stage: 'error', text: `抓取失败：${(res && res.error) || 'unknown'}`, fromExt: true, title: String(title || '').slice(0, 160), error: String((res && res.error) || 'unknown'), detail: String((res && res.detail) || '').slice(0, 500), reason: failReason })
    }
    const status = res && res.ok ? 200 : (res && res.error === 'no-extension' ? 503 : 200)
    return { status, payload: { ...(res && typeof res === 'object' ? res : { ok: false, error: 'capture-failed' }), tabId } }
  } catch (err) {
    const msg = String((err && err.message) || err)
    const aborted = Boolean((err && (err.name === 'CaptureAborted' || err.aborted === true)) || /abort|cancel|已取消/i.test(msg))
    appendAppLog('capture', `[ext:capture] ${aborted ? '已取消' : '异常'} ${msg.slice(0, 160)}`)
    return { status: aborted ? 200 : 500, payload: aborted ? { ok: false, aborted: true, error: 'canceled', tabId } : { ok: false, error: 'capture-exception', message: msg, tabId } }
  } finally {
    try { if (abortCtl && typeof core.endAbortScope === 'function') core.endAbortScope(abortCtl) } catch {}
  }
}

// 启动目录自检（core/probe-dirs.js，B07 交付）：逐目录 mkdir/write/rename 探测，不写日志文件
function runStartupDirProbe() {
  try {
    const mod = require('./core/probe-dirs')
    if (!mod || typeof mod.probeDirs !== 'function') return
    const list = mod.probeDirs()
    const bad = (Array.isArray(list) ? list : []).filter((r) => r && (r.mkdir !== 'ok' || r.write !== 'ok' || r.rename !== 'ok'))
    if (bad.length) {
      appendAppLog('boot', `目录自检 ${list.length} 项，异常 ${bad.length}：` + bad.map((b) => `${b.dir}(${b.error || 'fail'})`).join('，').slice(0, 300))
    } else {
      appendAppLog('boot', `目录自检 ${Array.isArray(list) ? list.length : 0} 项全部可写`)
    }
  } catch (err) {
    appendAppLog('boot', `目录自检异常: ${err && err.message ? err.message : err}`)
  }
}

// 8.9 首次运行示例日志种子：仅在无任何日志时写入，诚实标注示例；幂等（data/.demo-seeded），可关闭（settings.demoLogsEnabled=false 或 STUDY_BUDDY_NO_DEMO_LOGS=1）
const DEMO_LOG_SEEDS = [
  {
    course: '机器学习入门（示例课）',
    name: '示例-监督学习与无监督学习.md',
    content: [
      '# 监督学习与无监督学习（示例课）',
      '',
      '- 类型：示例课程日志',
      '- 课程：机器学习入门（示例课）',
      '- 来源页面：demo://example/supervised-learning',
      '- 抓取方式：内置示例日志（首次运行自动放入，演示用，非真实课程抓取）',
      '- 抓取时间：2026-01-01 09:00',
      '- 时长：06:30',
      '- 转写段数：8',
      '- 说明：这是示例内容，仅用于展示课程日志与提问界面；可在设置中关闭示例日志或直接删除本文件。',
      '',
      '---',
      '',
      '[00:00] 【示例日志】这是一篇随应用附带的示例课程日志，不是真实课程抓取内容。',
      '[00:22] 今天我们介绍机器学习里最基础的两种范式：监督学习和无监督学习。',
      '[00:58] 监督学习使用带标签的数据训练模型，模型根据输入预测输出，再用预测与真实标签的差距调整参数。',
      '[01:35] 常见任务包括分类和回归，比如判断邮件是否为垃圾邮件，或者预测房屋价格。',
      '[02:10] 典型算法有线性回归、逻辑回归、决策树、支持向量机和神经网络。',
      '[02:48] 无监督学习不使用标签，它关注数据本身的结构，例如聚类和降维。',
      '[03:26] 聚类会把相似的样本分到同一组，常见算法有 K-Means 和层次聚类。',
      '[04:05] 降维用于在保留主要信息的前提下减少特征数量，例如主成分分析 PCA。',
      '[04:42] 总结一下：有标签用监督学习，没标签看结构用无监督学习；实际项目中两者也常结合使用。',
      '',
      '<!-- @@TRANSCRIPT-END@@ -->',
      '',
    ].join('\n'),
  },
  {
    course: '机器学习入门（示例课）',
    name: '示例-模型评估与过拟合.md',
    content: [
      '# 模型评估与过拟合（示例课）',
      '',
      '- 类型：示例课程日志',
      '- 课程：机器学习入门（示例课）',
      '- 来源页面：demo://example/model-evaluation',
      '- 抓取方式：内置示例日志（首次运行自动放入，演示用，非真实课程抓取）',
      '- 抓取时间：2026-01-01 09:10',
      '- 时长：05:12',
      '- 转写段数：7',
      '- 说明：这是示例内容，仅用于展示课程日志与提问界面；可在设置中关闭示例日志或直接删除本文件。',
      '',
      '---',
      '',
      '[00:00] 【示例日志】这是一篇随应用附带的示例课程日志，不是真实课程抓取内容。',
      '[00:20] 训练好模型之后，我们需要判断它在没见过的数据上表现如何，这就是模型评估。',
      '[00:55] 常见做法是把数据划分为训练集、验证集和测试集，训练集用于学习参数，验证集用于调参，测试集用于最终评估。',
      '[01:32] 准确率是最直观的指标，但在类别不平衡时会产生误导，这时可以看精确率、召回率和 F1 值。',
      '[02:08] 如果模型在训练集上表现很好，在验证集上明显变差，就说明出现了过拟合。',
      '[02:45] 缓解过拟合的方法包括增加数据、正则化、简化模型、早停和交叉验证。',
      '[03:20] 相反，如果训练集和验证集都表现很差，可能是欠拟合，需要增强模型表达能力或改进特征。',
      '[03:58] 记住：评估指标要结合业务场景选择，不能只看单一数字。',
      '',
      '<!-- @@TRANSCRIPT-END@@ -->',
      '',
    ].join('\n'),
  },
]

function hasAnyLogMarkdown(dir) {
  let found = false
  const walk = (d, depth) => {
    if (found || depth > 3) return
    let items = []
    try { items = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const it of items) {
      if (found) return
      const full = path.join(d, it.name)
      if (it.isDirectory()) {
        if (String(it.name).startsWith('.')) continue
        walk(full, depth + 1)
      } else if (/\.md$/i.test(it.name)) {
        if (it.name === 'Total.md' || /\.raw\.md$/i.test(it.name) || /\.bak[-\dT:.]*\.md$/i.test(it.name)) continue
        found = true
      }
    }
  }
  walk(dir, 0)
  return found
}

function seedDemoLogs() {
  try {
    const dataDir = paths.getDataDir()
    const logsDir = paths.getLogsDir()
    const mark = path.join(dataDir, '.demo-seeded')
    if (fs.existsSync(mark)) return
    const s = settingsCore.getAll() || {}
    if (process.env.STUDY_BUDDY_NO_DEMO_LOGS === '1' || s.demoLogsEnabled === false) {
      appendAppLog('seed', '示例日志已关闭（demoLogsEnabled=false / STUDY_BUDDY_NO_DEMO_LOGS=1），跳过')
      return
    }
    if (hasAnyLogMarkdown(logsDir)) {
      appendAppLog('seed', '已有日志，跳过示例日志种子')
      try { fs.writeFileSync(mark, 'skipped-existing ' + new Date().toISOString(), 'utf8') } catch {}
      return
    }
    let written = 0
    for (const item of DEMO_LOG_SEEDS) {
      try {
        const dir = path.join(logsDir, item.course)
        fs.mkdirSync(dir, { recursive: true })
        const dest = path.join(dir, item.name)
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, item.content, 'utf8')
          written++
        }
      } catch {}
    }
    try { fs.writeFileSync(mark, new Date().toISOString(), 'utf8') } catch {}
    appendAppLog('seed', `已放入示例课程日志 ${written} 篇（诚实标注示例，非真实课程；marker=data/.demo-seeded）`)
  } catch (err) {
    appendAppLog('seed', `示例日志种子异常: ${err && err.message ? err.message : err}`)
  }
}

async function onReady() {
  try {
    app.setAppUserModelId(APP_ID)
    appendAppLog('boot', `whenReady +${sinceBoot()}`)
    paths.ensureDirs()
    migrateLegacyData()
    runStartupDirProbe()
    seedDemoLogs()

    const startupSettings = settingsCore.getAll()
    appendAppLog('boot', `关闭偏好 closeAction=${startupSettings.closeAction} closeRemember=${startupSettings.closeRemember}`)
    applyAutoStart()

    const claimed = await tryClaimPort(EXT_PORT)
    if (!claimed.ok) {
      appendAppLog('single-instance', `端口 ${EXT_PORT} 被占用（${claimed.code || 'unknown'}），判定已有实例`)
      let woke = false
      try {
        const res = await fetch(`http://127.0.0.1:${EXT_PORT}/app/show`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(3000),
        })
        woke = res.ok
      } catch {}
      if (!woke) {
        try {
          dialog.showMessageBoxSync({
            type: 'warning',
            title: '学伴答疑已在运行',
            message: '已经有一个「学伴答疑」在运行，但没能把它的窗口叫出来。',
            detail: '可能是它以隐藏状态留在后台。\n\n请用任务管理器结束所有「electron」进程，然后重新双击桌面快捷方式。',
            buttons: ['好'],
          })
        } catch {}
      }
      try { app.quit() } catch {}
      return
    }
    probeServer = claimed.server

    registerIpc()
    createWindow()
    createTray()
    startCleanupStale()
    startLogsWatcher()
    extPipeline = buildExtPipeline()

    extServerInfo = createExtServer({
      port: EXT_PORT,
      onLog: (moduleName, text) => appendAppLog(moduleName, text),
      existingServer: probeServer,
      product: '学伴答疑',
      edition: 'contest',
      appVersion: app.getVersion(),
      webAsk: buildWebAskHandler(),
      captureLesson: handleExtCapture,
      currentChat: () => (chatIpc && typeof chatIpc.getActiveChatId === 'function' ? chatIpc.getActiveChatId() : ''),
      showWindow: () => showMainWindow(),
      captureStatus: (query) => getExtCaptureTask(query),
      captureTasks: () => Array.from(extCaptureTasks.values()).slice(-20),
      pipeline: {
        state: () => (extPipeline ? extPipeline.state() : null),
        cancel: (reason) => (extPipeline ? extPipeline.cancel(reason) : { ok: true, canceled: 0 }),
        tasks: () => Array.from(extCaptureTasks.values()).slice(-20),
      },
      captureAbort: (payload) => {
        const b = payload && typeof payload === 'object' ? payload : {}
        let aborted = 0
        try {
          const cap = require('./core/capture')
          if (cap && typeof cap.abortCapture === 'function' && cap.abortCapture(String(b.reason || 'ext-capture-abort'))) aborted++
        } catch {}
        try {
          if (extPipeline && typeof extPipeline.cancel === 'function') {
            const out = extPipeline.cancel(String(b.reason || 'ext-capture-abort'))
            if (out && Number(out.canceled) > 0) aborted += Number(out.canceled)
          }
        } catch {}
        return { ok: true, canceled: aborted, jobId: b.jobId || '', chapterId: b.chapterId || '' }
      },
    })
    // 第102轮（§4）：扩展侧性能测试状态/强制测试与新版本同一规则（原版 perfRunnerImpl / perf:needTest 口径）
    try {
      const extPerfBusy = () => {
        try {
          return Boolean(
            (lessonsIpc && lessonsIpc.mediaIpc && lessonsIpc.mediaIpc.isBusy && lessonsIpc.mediaIpc.isBusy())
            || (lessonsIpc && lessonsIpc.captureIpc && lessonsIpc.captureIpc.isBusy && lessonsIpc.captureIpc.isBusy())
            || (lessonsIpc && lessonsIpc.urlIpc && lessonsIpc.urlIpc.isBusy && lessonsIpc.urlIpc.isBusy()),
          )
        } catch { return false }
      }
      const extPerfState = async () => {
        const s = settingsCore.getAll() || {}
        const ev = perfRunner.evaluateNeedTest(s)
        let names = {}
        try { names = (await getMachineNames(execFile)) || {} } catch {}
        return {
          needTest: ev.needTest,
          testedAt: ev.testedAt,
          accelMode: ev.accelMode,
          result: ev.result,
          cpuName: names.cpuName || '',
          gpuName: names.gpuName || '',
        }
      }
      const extPerfRun = async (body) => {
        const b = body && typeof body === 'object' ? body : {}
        const tools = toolsPaths.getToolsDir()
        let names = {}
        try { names = (await getMachineNames(execFile)) || {} } catch {}
        const res = await perfRunner.runBench({
          toolsDir: tools,
          execFile,
          isBusy: extPerfBusy,
          pickModelDir: () => toolsPaths.pickModelDir(tools),
          speed: String(b.speed || 'balanced'),
          log: (t) => { try { appendAppLog('perf', String(t)) } catch {} },
          onStage: (t) => { try { appendAppLog('perf', '扩展请求性能测试：' + String(t)) } catch {} },
        })
        if (!res || res.ok === false) {
          return { ran: true, ok: false, error: (res && (res.err || res.error)) || 'perf-failed', needTest: true }
        }
        const mode = perfRunner.pickRecommendedMode(res)
        const patch = perfRunner.buildSavedPatch(res, names, mode)
        try { settingsCore.setMany(patch) } catch {}
        return { ran: true, ok: true, accelMode: mode, testedAt: patch.perfTestedAt, result: patch.perfResult, needTest: false }
      }
      extServerInfo.setPerfRunner(extPerfRun, extPerfState)
    } catch (err) {
      appendAppLog('perf', '扩展性能测试接入失败：' + String((err && err.message) || err))
    }

    appendAppLog('boot', `主进程就绪 +${sinceBoot()}，本地服务 127.0.0.1:${extServerInfo.port}（web-ask 已注入=${extServerInfo.hasWebAskHandler()}）`)
    // v1.17.0：自动更新器（仅打包态启用；开发态默认禁用，不阻塞启动）
    try {
      updater = updaterCore.createUpdater({
        app,
        dialog,
        env: process.env,
        getWindow: () => win,
        showMainWindow,
        beforeInstall: () => {
          // 立即重启安装前：把退出标志置位，避免主窗口 close 拦截/询问关闭方式
          try { isQuitting = true } catch {}
          try { if (tray) { tray.destroy(); tray = null } } catch {}
        },
        log: (level, text) => appendAppLog('updater', `[${level}] ${text}`),
        onState: (state) => {
          for (const w of BrowserWindow.getAllWindows()) {
            try { w.webContents.send('updater:status', state) } catch {}
          }
        },
      })
      updater.init()
    } catch (err) {
      appendAppLog('updater', `初始化失败（不影响启动）：${err && err.message ? err.message : err}`)
    }
  } catch (err) {
    appendAppLog('boot', `启动失败: ${err && err.stack ? err.stack : err}`)
    app.quit()
  }
}

// T16：退出清理链（顺序不可调换：destroy 窗口 → 等 1500ms → 清 AI 缓存 / flushPendingClean → app.quit）
function onBeforeQuit(event) {
  isQuitting = true
  // v1.17.0：自动更新退出安装时，必须让退出走通（不 preventDefault 延迟），否则 NSIS 安装器会被拖慢/打断
  const updateInstalling = Boolean(updater && typeof updater.isQuittingForInstall === 'function' && updater.isQuittingForInstall())
  if (updateInstalling) {
    try { updater.stop() } catch {}
    try { if (extPipeline && typeof extPipeline.stop === 'function') extPipeline.stop() } catch {}
    return
  }
  // 退出时强制收尾正在进行的录音（不受最短 30 秒限制），尽量保留已录 WAV 且不挂起退出
  try {
    const audioCore = require('./core/audio')
    if (audioCore && typeof audioCore.isRecording === 'function' && audioCore.isRecording()) {
      Promise.resolve(audioCore.stopCapture({ force: true })).catch(() => {})
    }
  } catch {}
  stopLogsWatcher()
  try { if (extPipeline && typeof extPipeline.stop === 'function') extPipeline.stop() } catch {}
  if (tray) {
    try { tray.destroy() } catch {}
    tray = null
  }
  if (_quittingAfterClean) return

  let pending = []
  try { pending = readPendingClean() } catch {}
  let aiClearOnExit = false
  try { aiClearOnExit = Boolean((settingsCore.getAll() || {}).aiCacheClearOnExit) } catch {}
  // 快速路径：没有待删项且没开「退出清 AI 缓存」→ 不拦退出、不白等 1.5 秒
  if (!pending.length && !aiClearOnExit) return

  _quittingAfterClean = true
  event.preventDefault()

  if (_exitHardTimer) clearTimeout(_exitHardTimer)
  _exitHardTimer = setTimeout(() => {
    try { flushPendingClean('退出超时兜底') } catch {}
    try { app.exit(0) } catch {}
  }, 5000)

  withTimeout(closeExtServer(), 1000).then(() => {
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.destroy() } catch {}
    }
    setTimeout(() => {
      if (_exitHardTimer) {
        clearTimeout(_exitHardTimer)
        _exitHardTimer = null
      }
      if (aiClearOnExit) {
        try { runAiCacheExitClean({ appendAppLog }) } catch (err) {
          appendAppLog('cache', `退出清 AI 缓存异常：${err && err.message ? err.message : err}`)
        }
      }
      try { flushPendingClean('退出前') } catch {}
      try { app.quit() } catch {}
    }, 1500)
  })
}

function bootstrap() {
  app.on('before-quit', onBeforeQuit)
  app.on('window-all-closed', () => {
    if (_quittingAfterClean) return
    let rememberedTray = false
    try {
      const s = settingsCore.getAll()
      rememberedTray = !!s.closeRemember && normalizeCloseAction(s.closeAction) === 'tray'
    } catch {}
    // 有托盘且用户明确选了「托盘常驻」才常驻；托盘不可用一律正常退出（防僵尸进程）
    if (isTrayAvailable() && rememberedTray) return
    try { app.quit() } catch {}
  })
  // T18：窗口全关时再次激活可重建窗口（macOS Dock 点击等场景）
  app.on('activate', () => {
    try {
      if (!win || win.isDestroyed()) createWindow()
      showMainWindow()
    } catch {}
  })
  app.whenReady().then(onReady).catch((err) => {
    appendAppLog('boot', `whenReady 异常: ${err && err.stack ? err.stack : err}`)
    app.quit()
  })
}

// 第一道单实例：必须在 app.whenReady() 之前调用
const gotSingleLock = (() => {
  try {
    return app.requestSingleInstanceLock()
  } catch {
    return true
  }
})()

if (!gotSingleLock) {
  try { app.quit() } catch {}
} else {
  appendAppLog('boot', `主进程启动 pid=${process.pid} electron=${process.versions.electron}`)
  app.on('second-instance', () => {
    showMainWindow()
    appendAppLog('single-instance', '检测到重复启动，已唤醒已有窗口')
  })
  bootstrap()
}
