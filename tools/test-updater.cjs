#!/usr/bin/env node
// v1.17.0：app/core/updater.js + app/ipc/updater.js 单元测试（注入 fake autoUpdater/app/dialog，不触网、不写盘）
// 用法：node tools/test-updater.cjs
// 退出码：0 = 全部通过；1 = 有失败
'use strict'
const path = require('node:path')
const { EventEmitter } = require('node:events')
const updaterCore = require(path.join(__dirname, '..', 'app', 'core', 'updater.js'))
const { registerUpdaterIpc } = require(path.join(__dirname, '..', 'app', 'ipc', 'updater.js'))

let pass = 0
const fails = []
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✅ ' + name) }
  else { fails.push(name); console.log('  ❌ ' + name) }
}
function section(t) { console.log('\n== ' + t + ' ==') }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class FakeUpdater extends EventEmitter {
  constructor(opts) {
    super()
    this.opts = opts || {}
    this.calls = { checkForUpdates: 0, quitAndInstall: [], setFeedURL: [], downloads: 0 }
    this.autoDownload = null; this.autoInstallOnAppQuit = null; this.allowPrerelease = null; this.allowDowngrade = null; this.logger = null
    this._pending = null
  }
  setFeedURL(o) { this.calls.setFeedURL.push(o) }
  checkForUpdates() {
    this.calls.checkForUpdates++
    this.emit('checking-for-update')
    if (this._pending) return this._pending
    const mode = this.opts.mode || 'not-available'
    if (mode === 'not-available') {
      this.emit('update-not-available', { version: '1.17.0' })
      return Promise.resolve({ updateInfo: { version: '1.17.0' } })
    }
    if (mode === 'available') {
      this.emit('update-available', { version: '1.17.1' })
      const p = Promise.resolve()
      return Promise.resolve({ updateInfo: { version: '1.17.1' }, downloadPromise: p })
    }
    if (mode === 'throw') return Promise.reject(new Error('getaddrinfo ENOTFOUND api.github.com'))
    if (mode === 'manual-resolve') {
      // 模拟 provider 既不 emit not-available 也不 emit available（resolve null 信息）
      return Promise.resolve({ updateInfo: { version: '1.17.1' } })
    }
    return Promise.resolve({ updateInfo: { version: '1.17.0' } })
  }
  quitAndInstall(a, b) { this.calls.quitAndInstall.push([a, b]); return true }
}

function mkEnv(overrides) {
  const o = overrides || {}
  const fake = o.updater || new FakeUpdater({ mode: o.mode || 'not-available' })
  const app = { isPackaged: o.isPackaged !== undefined ? o.isPackaged : true, getVersion: () => '1.17.0' }
  const dialogCalls = []
  let dialogResponse = o.dialogResponse === undefined ? 0 : o.dialogResponse
  const dialog = { showMessageBox: async (parent, opts) => { dialogCalls.push({ parent, opts }); return { response: typeof dialogResponse === 'function' ? dialogResponse(opts) : dialogResponse } } }
  const logs = []
  const states = []
  const env = { SB_UPDATE_FIRST_DELAY_MS: '600000', SB_UPDATE_INTERVAL_MS: '600000', ...(o.env || {}) }
  const u = updaterCore.createUpdater({
    app, dialog, env, autoUpdater: fake,
    getWindow: () => null,
    showMainWindow: () => {},
    beforeInstall: () => { logs.push('beforeInstall') },
    log: (level, text) => logs.push(level + ':' + text),
    onState: (s) => states.push(s),
  })
  return { u, fake, app, dialogCalls, logs, states, setDialogResponse: (v) => { dialogResponse = v } }
}

(async () => {
  section('1. 开发态默认禁用（负控）')
  {
    const e = mkEnv({ isPackaged: false })
    const r = e.u.init()
    ok(r.enabled === false && r.reason === 'dev', '开发态 init 返回 enabled=false reason=dev')
    const c = await e.u.checkForUpdates({ manual: true })
    ok(c.ok === false && c.status === 'disabled', '开发态 checkForUpdates 返回 disabled')
    ok(e.fake.calls.checkForUpdates === 0, '开发态绝不调用 autoUpdater.checkForUpdates（负控）')
    e.u.stop()
  }
  {
    const e = mkEnv({ isPackaged: false, env: { SB_FORCE_DEV_UPDATE: '1' } })
    const r = e.u.init()
    ok(r.enabled === true, 'SB_FORCE_DEV_UPDATE=1 时开发态可强制启用')
    ok(e.fake.forceDevUpdateConfig === true, 'SB_FORCE_DEV_UPDATE=1 时同时设置 forceDevUpdateConfig=true（否则 electron-updater isUpdaterActive 仍返回 false）')
    e.u.stop()
  }

  section('2. 打包态配置项')
  {
    const e = mkEnv({})
    const r = e.u.init()
    ok(r.enabled === true, '打包态 init enabled=true')
    ok(e.fake.autoDownload === true, 'autoDownload=true')
    ok(e.fake.autoInstallOnAppQuit === true, 'autoInstallOnAppQuit=true')
    ok(e.fake.allowPrerelease === false, 'allowPrerelease=false')
    ok(e.fake.allowDowngrade === false, 'allowDowngrade=false')
    ok(e.fake.logger && typeof e.fake.logger.info === 'function', 'logger 已注入')
    ok(e.fake.calls.setFeedURL.length === 0, '未设 SB_UPDATE_FEED_URL 时不调用 setFeedURL（默认 GitHub）')
    ok(e.u.getState().currentVersion === '1.17.0', 'getState.currentVersion=1.17.0')
    e.u.stop()
  }
  {
    const e = mkEnv({ env: { SB_UPDATE_FEED_URL: 'http://127.0.0.1:8123/updates/' } })
    e.u.init()
    ok(e.fake.calls.setFeedURL.length === 1 && e.fake.calls.setFeedURL[0].provider === 'generic' && e.fake.calls.setFeedURL[0].url === 'http://127.0.0.1:8123/updates/', 'SB_UPDATE_FEED_URL 覆盖为 generic 源')
    e.u.stop()
  }

  section('3. 手动检查：已是最新版本')
  {
    const e = mkEnv({ mode: 'not-available' })
    e.u.init()
    const c = await e.u.checkForUpdates({ manual: true })
    ok(c.ok === true && c.status === 'not-available', '手动检查返回 ok=true status=not-available')
    ok(e.u.getState().status === 'not-available', '状态=not-available')
    ok(e.dialogCalls.length === 0, '无弹窗（负控）')
    e.u.stop()
  }

  section('4. 自动检查：发现新版本→下载进度→下载完成→弹窗「立即重启安装」')
  {
    const e = mkEnv({ mode: 'available', dialogResponse: 0 })
    e.u.init()
    const p = e.u.checkForUpdates({ manual: false })
    await sleep(5)
    ok(e.u.getState().status === 'downloading', 'update-available 后状态=downloading')
    const again = await e.u.checkForUpdates({ manual: true })
    ok(again.ok === true && again.status === 'downloading', '下载进行中再次 check 返回 downloading（不是 checking）')
    ok(e.u.getState().availableVersion === '1.17.1', 'availableVersion=1.17.1')
    e.fake.emit('download-progress', { percent: 42.4, transferred: 100, total: 240, bytesPerSecond: 50 })
    ok(e.u.getState().progress && e.u.getState().progress.percent === 42, '下载进度 42.4→42')
    e.fake.emit('download-progress', { percent: 130 })
    ok(e.u.getState().progress.percent === 100, '进度上限夹取到 100')
    ok(e.u.getState().status === 'downloading', '下载阶段状态为 downloading（直到 update-downloaded 事件）')
    e.fake.emit('update-downloaded', { version: '1.17.1' })
    const c = await p
    ok(c.ok === true && (c.status === 'downloading' || c.status === 'downloaded'), 'checkForUpdates 正常解析（downloading/downloaded）')
    await sleep(10)
    ok(e.dialogCalls.length === 1, '弹出一次安装确认框')
    const d = e.dialogCalls[0].opts
    ok(d.buttons[0] === '立即重启安装' && d.buttons[1] === '稍后' && d.defaultId === 0 && d.cancelId === 1, '弹窗按钮文案与默认项正确')
    ok(e.fake.calls.quitAndInstall.length === 1 && e.fake.calls.quitAndInstall[0][0] === true && e.fake.calls.quitAndInstall[0][1] === true, '点立即重启安装 → quitAndInstall(true, true)')
    ok(e.logs.includes('beforeInstall'), '安装前调用 beforeInstall 钩子')
    ok(e.u.getState().status === 'installing' && e.u.isQuittingForInstall() === true, '状态=installing，isQuittingForInstall=true')
    e.u.stop()
  }

  section('5. 弹窗选「稍后」→ 不立即安装，记录 snoozedVersion')
  {
    const e = mkEnv({ mode: 'available', dialogResponse: 1 })
    e.u.init()
    await e.u.checkForUpdates({ manual: false })
    e.fake.emit('update-downloaded', { version: '1.17.1' })
    await sleep(15)
    ok(e.dialogCalls.length === 1, '弹出一次确认框')
    ok(e.fake.calls.quitAndInstall.length === 0, '选稍后不调用 quitAndInstall（负控）')
    ok(e.u.getState().status === 'downloaded' && e.u.getState().snoozedVersion === '1.17.1', '状态仍 downloaded，snoozedVersion=1.17.1')
    ok(e.u.isQuittingForInstall() === false, 'isQuittingForInstall=false')
    // 再次 check 不应重复下载/重复弹窗
    const c2 = await e.u.checkForUpdates({ manual: true })
    ok(c2.ok === true && c2.status === 'downloaded' && e.dialogCalls.length === 1, '已下载后再次 check 直接返回 downloaded，不重复弹窗')
    e.u.stop()
  }

  section('6. 同一版本只弹一次')
  {
    const e = mkEnv({ mode: 'available', dialogResponse: 1 })
    e.u.init()
    await e.u.checkForUpdates({ manual: false })
    e.fake.emit('update-downloaded', { version: '1.17.1' })
    await sleep(15)
    e.fake.emit('update-downloaded', { version: '1.17.1' })
    await sleep(15)
    ok(e.dialogCalls.length === 1, '同版本第二次 update-downloaded 不再弹窗')
    e.u.stop()
  }

  section('7. 错误处理：事件 error / checkForUpdates reject / 错误映射')
  {
    const e = mkEnv({ mode: 'not-available' })
    e.u.init()
    e.fake.emit('error', new Error('getaddrinfo ENOTFOUND api.github.com'))
    ok(e.u.getState().status === 'error' && e.u.getState().error.includes('无法连接更新服务器'), 'error 事件 → 状态 error + 中文网络错误')
    ok(e.dialogCalls.length === 0, '自动检查失败不弹窗（负控）')
    ok(e.logs.some((l) => l.includes('更新错误')), '错误写入日志')
    e.u.stop()
  }
  {
    const e = mkEnv({ mode: 'throw' })
    e.u.init()
    const c = await e.u.checkForUpdates({ manual: true })
    ok(c.ok === false && c.status === 'error' && c.error.includes('无法连接更新服务器'), 'checkForUpdates reject → 返回 ok=false + 中文原因')
    ok(e.u.getState().status === 'error', '状态=error')
    e.u.stop()
  }
  {
    ok(updaterCore.friendlyError(new Error('HttpError: 404 Not Found')).includes('未找到更新清单'), '404 → 未找到更新清单')
    ok(updaterCore.friendlyError(new Error('403 rate limit exceeded')).includes('限流'), '403/rate limit → 限流')
    ok(updaterCore.friendlyError(new Error('sha512 mismatch')).includes('校验失败'), 'sha512 → 校验失败')
    ok(updaterCore.friendlyError(new Error('boom')).startsWith('检查更新失败：'), '未知错误 → 带原始消息前缀')
    ok(updaterCore.friendlyError('').length > 0, '空错误不崩溃返回非空中文')
  }

  section('8. 并发锁：检查进行中再次 check 返回 checking 且只调用一次 autoUpdater')
  {
    const fake = new FakeUpdater({ mode: 'not-available' })
    let resolvePending
    fake._pending = new Promise((r) => { resolvePending = r })
    const e = mkEnv({ updater: fake })
    e.u.init()
    const p1 = e.u.checkForUpdates({ manual: false })
    const c2 = await e.u.checkForUpdates({ manual: true })
    ok(c2.ok === true && c2.status === 'checking', '并发第二次 check 返回 status=checking')
    ok(fake.calls.checkForUpdates === 1, 'autoUpdater.checkForUpdates 只调用 1 次')
    fake.emit('update-not-available', { version: '1.17.0' })
    resolvePending({ updateInfo: { version: '1.17.0' } })
    const r1 = await p1
    ok(r1.ok === true && r1.status === 'not-available', '第一次 check 正常结束')
    e.u.stop()
  }

  section('9. installNow 前置条件')
  {
    const e = mkEnv({ mode: 'not-available' })
    e.u.init()
    const r = e.u.installNow()
    ok(r.ok === false && r.error.includes('没有已下载完成的更新'), '未下载时 installNow 拒绝')
    ok(e.fake.calls.quitAndInstall.length === 0, '未下载时绝不调用 quitAndInstall（负控）')
    e.u.stop()
  }

  section('10. 兜底：provider 未发事件时手动检查返回 not-available')
  {
    const e = mkEnv({ mode: 'manual-resolve' })
    e.u.init()
    const c = await e.u.checkForUpdates({ manual: true })
    ok(c.ok === true && c.status === 'not-available', '未收到事件时兜底为 not-available')
    e.u.stop()
  }

  section('11. 自动调度：首次延迟触发一次自动检查')
  {
    const e = mkEnv({ mode: 'not-available', env: { SB_UPDATE_FIRST_DELAY_MS: '15', SB_UPDATE_INTERVAL_MS: '600000' } })
    e.u.init()
    await sleep(60)
    ok(e.fake.calls.checkForUpdates >= 1, '首次延迟后自动触发 checkForUpdates')
    ok(e.u.getState().status === 'not-available', '自动检查结果 not-available')
    e.u.stop()
  }

  section('12. IPC 通道注册与转发（fake ipcMain）')
  {
    const handlers = new Map()
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) }
    const e = mkEnv({ mode: 'available', dialogResponse: 1 })
    e.u.init()
    registerUpdaterIpc({ ipcMain, getUpdater: () => e.u, openExternal: async () => {} })
    ok(['updater:state', 'updater:check', 'updater:install', 'updater:snooze', 'updater:openReleasePage'].every((c) => handlers.has(c)), '5 个 IPC 通道全部注册')
    const st = await handlers.get('updater:state')()
    ok(st && st.enabled === true && st.currentVersion === '1.17.0', 'updater:state 返回当前状态')
    const chk = await handlers.get('updater:check')()
    ok(chk && chk.ok === true && chk.status === 'downloading', 'updater:check 走手动检查并返回 downloading')
    const inst = handlers.get('updater:install')()
    ok(inst.ok === false && inst.error.includes('没有已下载完成'), '未下载时 updater:install 返回 ok=false')
    e.fake.emit('update-downloaded', { version: '1.17.1' })
    await sleep(15)
    const sn = handlers.get('updater:snooze')()
    ok(sn.ok === true && sn.snoozedVersion === '1.17.1', 'updater:snooze 记录 snoozedVersion')
    const op = await handlers.get('updater:openReleasePage')()
    ok(op.ok === true && op.url.includes('github.com/qeifb/study-buddy/releases'), 'updater:openReleasePage 返回发布页 URL')
    e.u.stop()
    // 无 updater 时（开发态）IPC 返回 disabled
    const handlers2 = new Map()
    registerUpdaterIpc({ ipcMain: { handle: (ch, fn) => handlers2.set(ch, fn) }, getUpdater: () => null })
    const st2 = await handlers2.get('updater:state')()
    ok(st2.enabled === false && st2.status === 'disabled', '无 updater 时 updater:state 返回 disabled')
    const chk2 = await handlers2.get('updater:check')()
    ok(chk2.ok === false && chk2.status === 'disabled', '无 updater 时 updater:check 返回 disabled')
    const inst2 = handlers2.get('updater:install')()
    ok(inst2.ok === false, '无 updater 时 updater:install 返回 ok=false')
  }

  console.log('\n=== test-updater 汇总 ===')
  console.log(`  ${pass} 通过 / ${fails.length} 失败（共 ${pass + fails.length} 项）`)
  if (fails.length) { console.log('❌ 失败项：'); fails.forEach((f) => console.log('  - ' + f)); process.exit(1) }
  process.exit(0)
})().catch((err) => { console.error('测试脚本异常：', err); process.exit(1) })
