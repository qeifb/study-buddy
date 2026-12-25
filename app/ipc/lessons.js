'use strict'

// B04 课程日志库与选择器 IPC（024~027 §3.2 / §3.3）：
// - logs:list  ↔ core/lessons.listLogs：{ ok:true, dir, logs:[{chapterId,title,course,duration,segments,time,file}] }
// - media:list ↔ core/media.listMediaLogs：{ ok:true, logs:[{file,name,title,duration,segments,source,kind:'media',mtime}] }
// - logs:changed（推送，不是 handle）↔ broadcastLogsChanged：写盘成功后向存活窗口广播，无 payload
// 失败统一 { ok:false, error:String, logs:[] }；只读磁盘、绝不返回函数字段。
// 错误态边界（026 §3.11 / R4）：目录不存在或空库 → ok:true, logs:[]；
// 目录不可读等 IO 异常 → ok:false, error（渲染层据此区分「空库」与「读取失败」，失败时不得清空已选）。
// 说明：现行设计没有 logs:read / logs:delete / logs:rename，这里不注册。

const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')
const { registerTranscribeIpc } = require('./transcribe')
const { registerEnvIpc } = require('./env')
const { registerMediaIpc } = require('./media')
const { registerAudioIpc } = require('./audio')
const { registerCaptureIpc } = require('./capture')
const { registerUrlIpc } = require('./url')
const { registerBrowsersIpc } = require('./browsers')

const IPC_CHANNELS = Object.freeze({
  logsList: 'logs:list',
  mediaList: 'media:list',
  logsChanged: 'logs:changed',
  // T05/T08：Total.md 日志索引三通道（与 preload.totalNotes 成对）
  totalStatus: 'total:status',
  totalCheck: 'total:check',
  totalRebuild: 'total:rebuild',
  // T24/B04：资源管理器定位日志文件 + 选择笔记目录（与 preload.shell.showItem/pickNotesDir 成对）
  shellShowItem: 'shell:showItem',
  dialogPickNotesDir: 'dialog:pickNotesDir',
})

function tryRequire(id) {
  try { return require(id) } catch { return null }
}

const LOG_LIST_FIELDS = ['chapterId', 'title', 'course', 'duration', 'segments', 'time', 'file']
const MEDIA_LIST_FIELDS = ['file', 'name', 'title', 'duration', 'segments', 'source', 'kind', 'mtime']

function toLogListItem(l) {
  const src = l && typeof l === 'object' ? l : {}
  return {
    chapterId: src.chapterId || '',
    title: src.title || '',
    course: src.course || '',
    duration: src.duration || '',
    segments: Number(src.segments) || 0,
    time: src.time || '',
    file: src.file || '',
  }
}

function toMediaListItem(m) {
  const src = m && typeof m === 'object' ? m : {}
  return {
    file: src.file || '',
    name: src.name || '',
    title: src.title || '',
    duration: src.duration || '',
    segments: Number(src.segments) || 0,
    source: src.source || '',
    kind: 'media',
    mtime: Number(src.mtime) || 0,
  }
}

function registerLessonsIpc(deps = {}) {
  const {
    ipcMain,
    lessons,
    media,
    getDir,
    notesDir,
    shell,
    dialog,
    getWindow,
    appendAppLog,
    chat,
    readSettings,
  } = deps
  const core = lessons || require('../core/lessons')
  const mediaCore = media || require('../core/media')
  const log = (moduleName, text) => {
    if (typeof appendAppLog !== 'function') return
    try { appendAppLog(moduleName, text) } catch {}
  }
  const errText = (err) => (err && err.message ? err.message : String(err))
  const resolveDir = () => {
    if (typeof getDir === 'function') return getDir()
    if (typeof notesDir === 'string' && notesDir) return notesDir
    return paths.getLogsDir()
  }

  ipcMain.handle(IPC_CHANNELS.logsList, () => {
    const dir = resolveDir()
    try {
      const logs = core.listLogs(dir).map(toLogListItem)
      return { ok: true, dir, logs }
    } catch (err) {
      log('logs', `读取课程日志列表失败：${errText(err)}`)
      return { ok: false, error: errText(err), logs: [] }
    }
  })

  ipcMain.handle(IPC_CHANNELS.mediaList, () => {
    const dir = resolveDir()
    try {
      const logs = mediaCore.listMediaLogs(dir).map(toMediaListItem)
      return { ok: true, logs }
    } catch (err) {
      log('media', `读取媒体日志列表失败：${errText(err)}`)
      return { ok: false, error: errText(err), logs: [] }
    }
  })

  // ---------- T05/T08：Total.md 日志索引（委托真实 core/total-notes.js + core/total-refresh.js） ----------
  // core 模块由 B15 负责新增；这里动态加载并真实调用，不再返回「尚未实现」桩。
  const loadTotalModules = () => ({
    notes: tryRequire('../core/total-notes'),
    refresh: tryRequire('../core/total-refresh'),
  })
  const totalSay = (stage, text) => {
    try { log('total', `${stage || ''} ${text || ''}`.trim()) } catch {}
  }
  const totalDeps = () => {
    const out = { say: totalSay }
    if (typeof chat === 'function') out.chat = chat
    if (typeof readSettings === 'function') out.readSettings = readSettings
    return out
  }

  ipcMain.handle(IPC_CHANNELS.totalStatus, () => {
    const { notes } = loadTotalModules()
    if (!notes || typeof notes.checkIntegrity !== 'function') {
      return { ok: false, error: 'total-notes 模块不可用（core/total-notes.js 缺失）', exists: false, clean: false, every: 0 }
    }
    try {
      const integrity = notes.checkIntegrity()
      let state = {}
      try { state = typeof notes.readCheckState === 'function' ? notes.readCheckState() : {} } catch {}
      // 第106轮：检查频率以设置为准（默认每次对话前 = 1），不再误报成 .total-check.json 里的旧值 0
      let every = 1
      try {
        const s = typeof readSettings === 'function' ? readSettings() : null
        const v = Number(s && s.totalCheckEvery)
        if ([0, 1, 3, 5, 10].includes(v)) every = v
      } catch {}
      return {
        ok: true,
        ...(integrity && typeof integrity === 'object' ? integrity : {}),
        every,
        checkState: state,
      }
    } catch (err) {
      log('total', `读取日志索引状态失败：${errText(err)}`)
      return { ok: false, error: errText(err), exists: false, clean: false, every: 0 }
    }
  })

  ipcMain.handle(IPC_CHANNELS.totalCheck, async () => {
    const { refresh } = loadTotalModules()
    if (!refresh || typeof refresh.checkNowManual !== 'function') {
      return { ok: false, error: 'total-refresh 模块不可用（core/total-refresh.js 缺失）', integrity: null, repaired: null }
    }
    try {
      const r = await refresh.checkNowManual(totalDeps())
      try {
        const integrity = r && r.integrity
        log('total:check', `ok=${r && r.ok} clean=${Boolean(integrity && integrity.clean)} 缺失=${(integrity && Array.isArray(integrity.missing) && integrity.missing.length) || 0}`)
      } catch {}
      return r && typeof r === 'object' ? r : { ok: true }
    } catch (err) {
      log('total', `检查日志完整性失败：${errText(err)}`)
      return { ok: false, error: errText(err), integrity: null, repaired: null }
    }
  })

  ipcMain.handle(IPC_CHANNELS.totalRebuild, async () => {
    const { refresh } = loadTotalModules()
    if (!refresh || typeof refresh.rebuildAll !== 'function') {
      return { ok: false, error: 'total-refresh 模块不可用（core/total-refresh.js 缺失）', total: 0, done: 0, failed: 0 }
    }
    try {
      const r = await refresh.rebuildAll(totalDeps())
      return r && typeof r === 'object' ? r : { ok: true }
    } catch (err) {
      log('total', `重建日志索引失败：${errText(err)}`)
      return { ok: false, error: errText(err), total: 0, done: 0, failed: 0 }
    }
  })

  // ---------- T24/B04：shell:showItem / dialog:pickNotesDir ----------
  // shell:showItem（047 §2.14 #88 / §3.8）：在资源管理器中定位并选中文件
  // - 只接受绝对路径；额外要求是普通文件（目录走 shell:openPath）；不检查扩展名（showItemInFolder 不执行文件）
  // - 返回 { ok:true } / { ok:false, error:'bad-path'|'not-absolute'|'not-found'|'not-a-file' }
  ipcMain.handle(IPC_CHANNELS.shellShowItem, (_event, input) => {
    if (typeof input !== 'string' || input.trim() === '' || input.indexOf('\0') !== -1) {
      log('showItem', `拒绝 ${JSON.stringify(input)} 原因=bad-path`)
      return { ok: false, error: 'bad-path' }
    }
    if (!path.isAbsolute(input)) {
      log('showItem', `拒绝 ${JSON.stringify(input)} 原因=not-absolute`)
      return { ok: false, error: 'not-absolute' }
    }
    let stat
    try {
      stat = fs.statSync(input)
    } catch {
      log('showItem', `拒绝 ${JSON.stringify(input)} 原因=not-found`)
      return { ok: false, error: 'not-found' }
    }
    if (!stat.isFile()) {
      log('showItem', `拒绝 ${JSON.stringify(input)} 原因=not-a-file`)
      return { ok: false, error: 'not-a-file' }
    }
    if (!shell || typeof shell.showItemInFolder !== 'function') {
      log('showItem', `失败 ${JSON.stringify(input)}: showItemInFolder 不可用`)
      return { ok: false, error: 'show-failed' }
    }
    try {
      shell.showItemInFolder(input)
    } catch (err) {
      log('showItem', `在资源管理器中定位失败 ${JSON.stringify(input)}: ${errText(err)}`)
      return { ok: false, error: 'show-failed' }
    }
    log('showItem', `在资源管理器中定位 ${input}`)
    return { ok: true }
  })

  // dialog:pickNotesDir（047 §2.14 #89）：无入参，返回选中的目录字符串；取消返回 null
  ipcMain.handle(IPC_CHANNELS.dialogPickNotesDir, async () => {
    try {
      if (!dialog || typeof dialog.showOpenDialog !== 'function') {
        log('dialog', '选择笔记目录失败：dialog 不可用')
        return null
      }
      const options = { title: '选择笔记目录', properties: ['openDirectory', 'createDirectory'] }
      const owner = typeof getWindow === 'function' ? getWindow() : null
      const canParent = owner && !(typeof owner.isDestroyed === 'function' && owner.isDestroyed())
      const result = canParent ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options)
      if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        log('dialog', '选择笔记目录：已取消')
        return null
      }
      const picked = result.filePaths[0] || null
      log('dialog', `选择笔记目录：${picked || '（空）'}`)
      return picked || null
    } catch (err) {
      log('dialog', `选择笔记目录失败：${errText(err)}`)
      return null
    }
  })

  // Batch2/3：转写 / 媒体 / 录音 / 抓取 / 网址转写 / 浏览器发现 IPC 随课程日志模块一并注册（check-ipc-preload 固定扫描清单）
  const mediaIpc = registerMediaIpc({ ...deps, ipcMain, appendAppLog, media, dialog, getWindow })
  const captureIpc = registerCaptureIpc({ ...deps, ipcMain, appendAppLog })
  const urlIpc = registerUrlIpc({ ...deps, ipcMain, appendAppLog, media, mediaIpc })
  registerTranscribeIpc({ ...deps, ipcMain, appendAppLog, isTranscribing: () => mediaIpc.isBusy() || captureIpc.isBusy() || urlIpc.isBusy() })
  registerEnvIpc({
    ...deps,
    ipcMain,
    appendAppLog,
    settings: deps.settings || { getAll: () => (typeof readSettings === 'function' ? (readSettings() || {}) : {}) },
  })
  registerAudioIpc({ ...deps, ipcMain, appendAppLog })
  registerBrowsersIpc({ ...deps, ipcMain, appendAppLog })
  return { mediaIpc, captureIpc, urlIpc }
}

// targets 可为 BrowserWindow 数组、单窗口或返回窗口数组的函数
function broadcastLogsChanged(targets) {
  let wins = []
  if (typeof targets === 'function') {
    try { wins = targets() || [] } catch { wins = [] }
  } else if (Array.isArray(targets)) {
    wins = targets
  } else if (targets) {
    wins = [targets]
  }
  let sent = 0
  for (const w of wins) {
    if (!w) continue
    try {
      if (typeof w.isDestroyed === 'function' && w.isDestroyed()) continue
      if (!w.webContents || typeof w.webContents.send !== 'function') continue
      w.webContents.send(IPC_CHANNELS.logsChanged)
      sent++
    } catch {}
  }
  return sent
}

module.exports = {
  registerLessonsIpc,
  broadcastLogsChanged,
  IPC_CHANNELS,
  LOG_LIST_FIELDS,
  MEDIA_LIST_FIELDS,
  toLogListItem,
  toMediaListItem,
}
