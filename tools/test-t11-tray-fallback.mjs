#!/usr/bin/env node
// T11 验证：模拟托盘创建失败 / 成功，验证 closeAction='tray' 时窗口是否会被隐藏。
// 用法：
//   node tools/test-t11-tray-fallback.mjs          （默认 fail：托盘创建失败，窗口不得隐藏，降级最小化）
//   SB_TRAY_SCENARIO=ok node tools/test-t11-tray-fallback.mjs   （托盘成功，正常隐藏到托盘）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const APP = path.join(ROOT, 'app')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-t11-'))
fs.mkdirSync(path.join(home, 'data'), { recursive: true })
process.env.STUDY_BUDDY_HOME = home

// 记住「最小化到托盘」，触发 win.on('close') 的 remembered tray 分支
fs.writeFileSync(
  path.join(home, 'data', 'settings.json'),
  JSON.stringify({ closeAction: 'tray', closeRemember: true, autoStartEnabled: false }),
  'utf8',
)

const scenario = process.env.SB_TRAY_SCENARIO === 'ok' ? 'ok' : 'fail'
const state = {
  windows: [],
  trayCreateCalls: 0,
  trayFail: scenario === 'fail',
  hideCalls: 0,
  minimizeCalls: 0,
  skipTaskbarCalls: [],
  logFile: path.join(home, 'data', 'app.log'),
}

class MockBrowserWindow extends EventEmitter {
  constructor(opts) {
    super()
    this.opts = opts || {}
    this.destroyed = false
    this.visible = false
    this.minimized = false
    this.webContents = new EventEmitter()
    this.webContents.send = () => {}
    this.webContents.setWindowOpenHandler = () => {}
    state.windows.push(this)
  }
  static getAllWindows() {
    return state.windows.filter((w) => !w.destroyed)
  }
  isDestroyed() { return this.destroyed }
  isMinimized() { return this.minimized }
  isVisible() { return this.visible }
  show() { this.visible = true; this.minimized = false }
  hide() { state.hideCalls++; this.visible = false }
  minimize() { state.minimizeCalls++; this.minimized = true }
  restore() { this.minimized = false }
  focus() {}
  moveTop() {}
  setSkipTaskbar(v) { state.skipTaskbarCalls.push(v) }
  destroy() { this.destroyed = true; this.emit('closed') }
  loadFile() {}
}

class MockTray extends EventEmitter {
  constructor() {
    super()
    state.trayCreateCalls++
    if (state.trayFail) throw new Error('simulated tray creation failure')
  }
  setToolTip() {}
  setContextMenu() {}
  isDestroyed() { return false }
  destroy() {}
}

const appEmitter = new EventEmitter()
const app = Object.assign(appEmitter, {
  setPath() {},
  setAppUserModelId() {},
  requestSingleInstanceLock: () => true,
  whenReady: () => Promise.resolve(),
  quit() {},
  exit() {},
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
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false }),
    createEmpty: () => ({ isEmpty: () => true }),
  },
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

const win = state.windows[0]
const results = []
const check = (name, ok, detail) => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

if (!win) {
  console.log('FAIL  主窗口未创建')
  process.exit(1)
}

win.visible = true
let prevented = false
win.emit('close', { preventDefault() { prevented = true } })
await new Promise((r) => setTimeout(r, 120))

const log = fs.existsSync(state.logFile) ? fs.readFileSync(state.logFile, 'utf8') : ''

if (scenario === 'fail') {
  check('托盘创建被调用且失败已被捕获', state.trayCreateCalls === 1 && state.trayFail === true, `calls=${state.trayCreateCalls}`)
  check('关闭事件被拦截（窗口未销毁）', prevented === true, `prevented=${prevented}`)
  check('窗口没有被隐藏（hideCalls=0）', state.hideCalls === 0, `hideCalls=${state.hideCalls}`)
  check('降级为最小化（minimizeCalls=1）', state.minimizeCalls === 1, `minimizeCalls=${state.minimizeCalls}`)
  check('保留任务栏入口 setSkipTaskbar(false)', state.skipTaskbarCalls.includes(false), JSON.stringify(state.skipTaskbarCalls))
  check('app.log 记录托盘失败与降级原因', /托盘创建失败/.test(log) && /降级为最小化/.test(log), (log.match(/\[tray\][^\n]*/g) || []).slice(-2).join(' | '))
} else {
  check('托盘创建成功', state.trayCreateCalls === 1 && state.trayFail === false, `calls=${state.trayCreateCalls}`)
  check('关闭事件被拦截', prevented === true, `prevented=${prevented}`)
  check('正常隐藏到托盘（hideCalls=1）', state.hideCalls === 1, `hideCalls=${state.hideCalls}`)
  check('未走最小化降级', state.minimizeCalls === 0, `minimizeCalls=${state.minimizeCalls}`)
  check('隐藏前恢复任务栏设置 setSkipTaskbar(false)', state.skipTaskbarCalls.includes(false), JSON.stringify(state.skipTaskbarCalls))
}

const failed = results.filter((x) => !x).length
console.log(`=== T11 (${scenario}) test: ${results.length - failed} PASS / ${failed} FAIL ===`)
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)
