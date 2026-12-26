#!/usr/bin/env node
// 核对工具：对比 app/ipc/*.js 实际注册的 IPC 通道 vs app/preload.js 暴露的方法
// 输出「成对」「缺失」两张表（外加反向缺失与事件订阅表）；有缺失时 exit 1。
// 用法：node tools/check-ipc-preload.mjs
import fs from 'node:fs'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const require = createRequire(import.meta.url)

// ---------- 1) 用假 ipcMain 调各 ipc 模块的 register 函数，收集真实注册的 handle 通道 ----------

function collectHandlers() {
  const registered = new Map() // channel -> module
  let currentModule = ''
  const ipcMain = {
    handle(channel, handler) {
      if (typeof handler !== 'function') throw new Error(`handler 不是函数：${channel}`)
      if (registered.has(channel)) {
        throw new Error(`通道重复注册：${channel}（${registered.get(channel)} 与 ${currentModule}）`)
      }
      registered.set(channel, currentModule)
    },
  }
  const noopLog = () => {}
  const steps = [
    [
      'ipc/app.js',
      () => {
        const { registerAppIpc } = require(path.join(APP, 'ipc', 'app.js'))
        registerAppIpc({
          ipcMain,
          app: { getVersion: () => '0.0.0' },
          screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
          shell: { openPath: async () => '' },
          port: 0,
          appendAppLog: noopLog,
        })
      },
    ],
    [
      'ipc/settings.js',
      () => {
        const { registerSettingsIpc } = require(path.join(APP, 'ipc', 'settings.js'))
        registerSettingsIpc({
          ipcMain,
          settings: { getDefaults: () => ({}), getAll: () => ({}), setMany: () => ({}) },
          onAutoStartChanged: () => {},
        })
      },
    ],
    [
      'ipc/chat.js',
      () => {
        const { registerChatIpc } = require(path.join(APP, 'ipc', 'chat.js'))
        registerChatIpc({
          ipcMain,
          store: {},
          ai: {},
          tokenStats: {},
          appendAppLog: noopLog,
          getWindow: () => null,
        })
      },
    ],
    [
      'ipc/lessons.js',
      () => {
        const { registerLessonsIpc } = require(path.join(APP, 'ipc', 'lessons.js'))
        registerLessonsIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/ai.js',
      () => {
        const { registerAiIpc } = require(path.join(APP, 'ipc', 'ai.js'))
        registerAiIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/review.js',
      () => {
        const { registerReviewIpc } = require(path.join(APP, 'ipc', 'review.js'))
        registerReviewIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/expert.js',
      () => {
        const { registerExpertIpc } = require(path.join(APP, 'ipc', 'expert.js'))
        registerExpertIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/books.js',
      () => {
        const { registerBooksIpc } = require(path.join(APP, 'ipc', 'books.js'))
        registerBooksIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/projects.js',
      () => {
        const { registerProjectsIpc } = require(path.join(APP, 'ipc', 'projects.js'))
        registerProjectsIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/sources.js',
      () => {
        const { registerSourcesIpc } = require(path.join(APP, 'ipc', 'sources.js'))
        registerSourcesIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/artifacts.js',
      () => {
        const { registerArtifactsIpc } = require(path.join(APP, 'ipc', 'artifacts.js'))
        registerArtifactsIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/templates.js',
      () => {
        const { registerTemplatesIpc } = require(path.join(APP, 'ipc', 'templates.js'))
        registerTemplatesIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/exports.js',
      () => {
        const { registerExportsIpc } = require(path.join(APP, 'ipc', 'exports.js'))
        registerExportsIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/profile.js',
      () => {
        const { registerProfileIpc } = require(path.join(APP, 'ipc', 'profile.js'))
        registerProfileIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/modules.js',
      () => {
        const { registerModulesIpc } = require(path.join(APP, 'ipc', 'modules.js'))
        registerModulesIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/collab.js',
      () => {
        const { registerCollabIpc } = require(path.join(APP, 'ipc', 'collab.js'))
        registerCollabIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/m5.js',
      () => {
        const { registerM5Ipc } = require(path.join(APP, 'ipc', 'm5.js'))
        registerM5Ipc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/m5b.js',
      () => {
        const { registerM5bIpc } = require(path.join(APP, 'ipc', 'm5b.js'))
        registerM5bIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/shortcuts.js',
      () => {
        const { registerShortcutsIpc } = require(path.join(APP, 'ipc', 'shortcuts.js'))
        registerShortcutsIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/disk.js',
      () => {
        const { registerDiskIpc } = require(path.join(APP, 'ipc', 'disk.js'))
        registerDiskIpc({ ipcMain, appendAppLog: noopLog })
      },
    ],
    [
      'ipc/updater.js',
      () => {
        const { registerUpdaterIpc } = require(path.join(APP, 'ipc', 'updater.js'))
        registerUpdaterIpc({ ipcMain, getUpdater: () => null })
      },
    ],
  ]
  for (const [mod, fn] of steps) {
    currentModule = mod
    fn()
  }
  return registered
}

// ---------- 2) 用假 electron 加载 preload.js，调用每个暴露方法，记录它实际走的通道 ----------

function collectPreload() {
  const calls = [] // { path, kind: 'invoke' | 'event', channel }
  let exposed = {}
  let currentPath = ''
  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        if (name !== 'studyBuddy') throw new Error(`preload 暴露了意外命名空间：${name}`)
        exposed = api
      },
    },
    ipcRenderer: {
      invoke(channel) {
        if (currentPath) calls.push({ path: currentPath, kind: 'invoke', channel })
        return Promise.resolve(undefined)
      },
      on(channel) {
        if (currentPath) calls.push({ path: currentPath, kind: 'event', channel })
      },
      removeListener() {},
      send() {},
    },
  }
  const origLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return mockElectron
    return origLoad.apply(this, arguments)
  }
  try {
    const preloadPath = path.join(APP, 'preload.js')
    try { delete require.cache[require.resolve(preloadPath)] } catch {}
    require(preloadPath)

    const dummy = () => {}
    const walk = (obj, prefix) => {
      for (const [key, val] of Object.entries(obj || {})) {
        const p = prefix ? `${prefix}.${key}` : key
        if (typeof val === 'function') {
          currentPath = p
          try { val(dummy) } catch {}
          currentPath = ''
        } else if (val && typeof val === 'object') {
          walk(val, p)
        }
      }
    }
    walk(exposed, '')
  } finally {
    Module._load = origLoad
  }
  return { calls, exposed }
}

// ---------- 3) 扫描主进程源码里的事件发送点（用于事件订阅表） ----------

function collectSenders(channel) {
  const files = [path.join(APP, 'main.js')]
  const ipcDir = path.join(APP, 'ipc')
  for (const name of fs.readdirSync(ipcDir)) {
    if (name.endsWith('.js')) files.push(path.join(ipcDir, name))
  }
  const hits = []
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    if (text.includes(channel)) hits.push(path.relative(ROOT, file).replace(/\\/g, '/'))
  }
  return hits
}

function pad(text, width) {
  const s = String(text)
  // 粗略按中文宽度补齐
  let w = 0
  for (const ch of s) w += /[\u4e00-\u9fff]/.test(ch) ? 2 : 1
  return s + ' '.repeat(Math.max(0, width - w))
}

function printTable(title, rows, cols) {
  console.log('')
  console.log(title)
  if (!rows.length) {
    console.log('  （无）')
    return
  }
  const widths = cols.map((c, i) => Math.max(cols[i].label.length + 2, ...rows.map((r) => pad(r[i], 0).length)) + 2)
  console.log('  ' + cols.map((c, i) => pad(c.label, widths[i])).join(''))
  console.log('  ' + widths.map((w) => '-'.repeat(Math.max(4, w - 2))).join('  '))
  for (const r of rows) {
    console.log('  ' + cols.map((c, i) => pad(r[i], widths[i])).join(''))
  }
}

function main() {
  const handlers = collectHandlers()
  const { calls } = collectPreload()

  const invokeByChannel = new Map()
  const eventByChannel = new Map()
  for (const c of calls) {
    const map = c.kind === 'invoke' ? invokeByChannel : eventByChannel
    if (!map.has(c.channel)) map.set(c.channel, [])
    if (!map.get(c.channel).includes(c.path)) map.get(c.channel).push(c.path)
  }

  const paired = []
  const missing = []
  for (const [channel, mod] of [...handlers.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const methods = invokeByChannel.get(channel) || []
    if (methods.length) paired.push([channel, mod, methods.join(' / ')])
    else missing.push([channel, mod, '（无）'])
  }

  const orphan = []
  for (const [channel, methods] of [...invokeByChannel.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!handlers.has(channel)) orphan.push([channel, methods.join(' / ')])
  }

  const eventRows = []
  for (const [channel, methods] of [...eventByChannel.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const senders = collectSenders(channel)
    eventRows.push([
      channel,
      methods.join(' / '),
      senders.length ? senders.join(', ') : '（暂无发送点）',
    ])
  }

  console.log('=== IPC 通道 × preload 方法 核对 ===')
  console.log(`main 侧注册 handler：${handlers.size} 个通道；preload 侧 invoke 方法映射：${invokeByChannel.size} 个通道；事件订阅：${eventByChannel.size} 个通道`)

  printTable(`【成对】handler 已注册且 preload 有对应方法（${paired.length}）`, paired, [
    { label: '通道' },
    { label: '注册模块' },
    { label: 'preload 方法' },
  ])

  printTable(`【缺失】handler 已注册但 preload 无对应方法（${missing.length}）`, missing, [
    { label: '通道' },
    { label: '注册模块' },
    { label: 'preload 方法' },
  ])

  printTable(`【反向缺失】preload 暴露但 main 未注册 handler（${orphan.length}）`, orphan, [
    { label: '通道' },
    { label: 'preload 方法' },
  ])

  printTable(`【事件订阅】preload 已订阅（${eventRows.length}）`, eventRows, [
    { label: '事件通道' },
    { label: 'preload 方法' },
    { label: 'main 侧发送点' },
  ])

  console.log('')
  const ok = missing.length === 0 && orphan.length === 0
  console.log(`=== 结论：${ok ? '成对 100%' : '存在缺失'}（成对 ${paired.length} / 缺失 ${missing.length} / 反向缺失 ${orphan.length}）===`)
  process.exit(ok ? 0 : 1)
}

main()
