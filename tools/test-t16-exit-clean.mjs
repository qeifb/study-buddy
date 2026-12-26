#!/usr/bin/env node
// T16 验证：before-quit 退出清理链（托盘销毁 → destroy 窗口 → 等 1500ms → 清 AI 缓存 → flushPendingClean → app.quit；5s hardExit 未触发）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const APP = path.join(ROOT, 'app')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-t16-'))
fs.mkdirSync(path.join(home, 'data', 'outlines'), { recursive: true })
process.env.STUDY_BUDDY_HOME = home
fs.writeFileSync(
  path.join(home, 'data', 'settings.json'),
  JSON.stringify({ closeAction: 'tray', closeRemember: true, aiCacheClearOnExit: true, autoStartEnabled: false }),
  'utf8',
)
// 预置一份 AI 可再生缓存（data/outlines 下），验证退出清缓存真的删掉它
const cacheFile = path.join(home, 'data', 'outlines', 'demo.standard.v8.json')
fs.writeFileSync(cacheFile, JSON.stringify({ hello: 'cache' }), 'utf8')

const state = {
  windows: [],
  trayDestroyed: false,
  quitCalls: 0,
  exitCalls: 0,
  logFile: path.join(home, 'data', 'app.log'),
}

class MockBrowserWindow extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.webContents = new EventEmitter()
    this.webContents.send = () => {}
    this.webContents.setWindowOpenHandler = () => {}
    state.windows.push(this)
  }
  static getAllWindows() { return state.windows.filter((w) => !w.destroyed) }
  isDestroyed() { return this.destroyed }
  isMinimized() { return false }
  isVisible() { return true }
  show() {}
  hide() {}
  minimize() {}
  restore() {}
  focus() {}
  moveTop() {}
  setSkipTaskbar() {}
  destroy() { this.destroyed = true; this.emit('closed') }
  loadFile() {}
}

class MockTray extends EventEmitter {
  constructor() { super() }
  setToolTip() {}
  setContextMenu() {}
  isDestroyed() { return state.trayDestroyed }
  destroy() { state.trayDestroyed = true }
}

const appEmitter = new EventEmitter()
const app = Object.assign(appEmitter, {
  setPath() {},
  setAppUserModelId() {},
  requestSingleInstanceLock: () => true,
  whenReady: () => Promise.resolve(),
  quit() { state.quitCalls++ },
  exit() { state.exitCalls++ },
  getVersion: () => '1.0.14',
  getLoginItemSettings: () => ({ executableWillLaunchAtLogin: false }),
  setLoginItemSettings() {},
  commandLine: { appendSwitch() {} },
})

const mockElectron = {
  app,
  BrowserWindow: MockBrowserWindow,
  Tray: MockTray,
  Menu: { buildFromTemplate: (t) => ({ t }) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false }), createEmpty: () => ({ isEmpty: () => true }) },
  ipcMain: { handle() {}, on() {}, removeListener() {} },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  shell: { openPath: async () => '', openExternal: async () => {} },
  safeStorage: { isEncryptionAvailable: () => false },
}

// 避免与真实实例抢占 39516：用假 http.Server 让单实例探测与 ext 服务在进程内完成
const mockHttp = {
  createServer() {
    const srv = new EventEmitter()
    srv.listening = false
    srv.listen = () => {
      srv.listening = true
      setTimeout(() => srv.emit('listening'), 0)
      return srv
    }
    srv.close = (cb) => {
      srv.listening = false
      if (typeof cb === 'function') setTimeout(cb, 5)
      return srv
    }
    return srv
  },
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return mockElectron
  if (request === 'node:http') return mockHttp
  return origLoad.apply(this, arguments)
}

require(path.join(APP, 'main.js'))
await new Promise((r) => setTimeout(r, 900))

const results = []
const check = (name, ok, detail) => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const win = state.windows[0]
check('主窗口已创建', !!win)

const t0 = Date.now()
let prevented = false
app.emit('before-quit', { preventDefault() { prevented = true } })
check('before-quit 触发 preventDefault（进入清理链）', prevented === true)
check('托盘已销毁', state.trayDestroyed === true)
await new Promise((r) => setTimeout(r, 300))
check('窗口已先 destroy（1500ms 等待前）', !!win && win.destroyed === true)
check('300ms 时尚未 app.quit（还在等 1500ms）', state.quitCalls === 0, `quitCalls=${state.quitCalls}`)
await new Promise((r) => setTimeout(r, 1600))
const elapsed = Date.now() - t0
check('清理链完成后调用 app.quit', state.quitCalls >= 1, `quitCalls=${state.quitCalls}, elapsed=${elapsed}ms`)
check('5s hardExit 未触发', state.exitCalls === 0, `exitCalls=${state.exitCalls}`)
check('AI 缓存目录已清空（demo 缓存被删）', !fs.existsSync(cacheFile))
const log = fs.existsSync(state.logFile) ? fs.readFileSync(state.logFile, 'utf8') : ''
check('app.log 含「退出清 AI 缓存：1 项」', /退出清 AI 缓存：1 项/.test(log), (log.match(/\[cache\][^\n]*/g) || []).join(' | '))
check('app.log 含「退出前：清理退出待删 0 项」', /退出前：清理退出待删 0 项/.test(log))

const failed = results.filter((x) => !x).length
console.log(`=== T16 test: ${results.length - failed} PASS / ${failed} FAIL ===`)
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)
