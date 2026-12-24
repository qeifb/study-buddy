'use strict'

// T19：全局快捷键（一键录音）
// shortcuts:get → {ok:true, hotkey, active, defaultHotkey}
// shortcuts:set → {ok:true, hotkey, active} / {ok:false, error, hotkey, reason:'register-failed'|'bad-hotkey'}
const fs = require('node:fs')
const paths = require('../core/paths')

const DEFAULT_HOTKEY = 'CommandOrControl+Alt+G'

// 区分「从未保存过 recordHotkey」（→ 用 DEFAULT_HOTKEY 开箱生效）与「用户主动清空」（磁盘 recordHotkey:'' → 保持关闭）
function readSavedHotkeyRaw() {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.getSettingsPath(), 'utf8'))
    if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'recordHotkey')) {
      return typeof raw.recordHotkey === 'string' ? raw.recordHotkey.trim() : ''
    }
    return null
  } catch {
    return null
  }
}

function errorText(err) {
  return String(err && err.message ? err.message : err)
}

// 规范化 Accelerator：大小写别名 → Electron 写法；拒绝无修饰键、拒绝 Super 单修饰键、只允许单个主键
function normalizeHotkey(raw) {
  const input = String(raw === undefined || raw === null ? '' : raw).trim()
  if (!input) return { ok: true, accelerator: '' }
  const parts = input.split('+').map((x) => x.trim()).filter(Boolean)
  if (!parts.length) return { ok: false, error: 'bad-hotkey' }

  const MODS = new Set(['CommandOrControl', 'Command', 'Control', 'Alt', 'Shift', 'Super'])
  const mods = []
  let key = ''
  const alias = {
    ctrl: 'CommandOrControl',
    control: 'CommandOrControl',
    cmdorctrl: 'CommandOrControl',
    commandorcontrol: 'CommandOrControl',
    cmd: 'Command',
    command: 'Command',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
    super: 'Super',
    win: 'Super',
    meta: 'Super',
  }
  for (const part of parts) {
    const low = part.toLowerCase()
    if (alias[low]) {
      const m = alias[low]
      if (!mods.includes(m)) mods.push(m)
      continue
    }
    if (MODS.has(part)) {
      if (!mods.includes(part)) mods.push(part)
      continue
    }
    // 主键：单字符 / F1-F24 / 常见命名键
    if (key) return { ok: false, error: 'bad-hotkey' }
    if (/^[a-z0-9]$/i.test(part)) key = part.toUpperCase()
    else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) key = part.toUpperCase()
    else if (/^(space|tab|enter|return|esc|escape|backspace|delete|insert|home|end|pageup|pagedown|up|down|left|right)$/i.test(part)) {
      key = part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1).toLowerCase()
    } else {
      return { ok: false, error: 'bad-hotkey' }
    }
  }
  if (!key || !mods.length) return { ok: false, error: 'bad-hotkey' }
  // 拒绝 Super 单修饰键（会抢 Win+G / Win+E 等系统热键）
  if (mods.length === 1 && mods[0] === 'Super') return { ok: false, error: 'bad-hotkey' }
  const order = ['CommandOrControl', 'Command', 'Control', 'Alt', 'Shift', 'Super']
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return { ok: true, accelerator: mods.concat([key]).join('+') }
}

function registerShortcutsIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ipcMain = d.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerShortcutsIpc 需要传入 ipcMain')
  const globalShortcut = d.globalShortcut
  const settings = d.settings || require('../core/settings')
  const appendAppLog = typeof d.appendAppLog === 'function' ? d.appendAppLog : () => {}
  const log = (text) => {
    try { appendAppLog('shortcuts', text) } catch {}
  }
  const getWin = () => {
    try { return typeof d.getWindow === 'function' ? d.getWindow() : null } catch { return null }
  }
  const showMain = () => {
    if (typeof d.showMainWindow === 'function') {
      try { d.showMainWindow(); return } catch {}
    }
    const w = getWin()
    if (w && !(typeof w.isDestroyed === 'function' && w.isDestroyed())) {
      try {
        if (typeof w.isRestored === 'function' && w.isMinimized()) w.restore()
        if (typeof w.show === 'function') w.show()
        if (typeof w.focus === 'function') w.focus()
      } catch {}
    }
  }

  let currentHotkey = ''

  const applyHotkey = (rawHotkey, options) => {
    const persist = !(options && typeof options === 'object' && options.persist === false)
    const norm = normalizeHotkey(rawHotkey)
    if (!norm.ok) {
      return { ok: false, error: '快捷键格式无效（需修饰键 + 单个主键，且不能只用 Super）', hotkey: String(rawHotkey || ''), reason: 'bad-hotkey' }
    }
    const acc = norm.accelerator
    if (!acc) {
      // 主动留空 = 关闭，必须真注销
      if (currentHotkey && globalShortcut && typeof globalShortcut.unregister === 'function') {
        try { globalShortcut.unregister(currentHotkey) } catch {}
      }
      currentHotkey = ''
      if (persist) {
        try { settings.setMany({ recordHotkey: '' }) } catch {}
      }
      log('快捷键已关闭')
      return { ok: true, hotkey: '', active: false }
    }
    if (acc === currentHotkey) return { ok: true, hotkey: acc, active: true }
    if (!globalShortcut || typeof globalShortcut.register !== 'function') {
      return { ok: false, error: '全局快捷键不可用', hotkey: acc, reason: 'register-failed' }
    }
    // 先注册新键，成功后再注销旧键（失败不回滚旧键）
    let registered = false
    try {
      registered = globalShortcut.register(acc, () => {
        try {
          showMain()
          const w = getWin()
          if (w && !(typeof w.isDestroyed === 'function' && w.isDestroyed()) && w.webContents) {
            w.webContents.send('app:toggle-record')
          }
        } catch {}
      })
    } catch (err) {
      log(`注册快捷键失败 ${acc}：${errorText(err)}`)
      registered = false
    }
    if (!registered) {
      return { ok: false, error: '快捷键被其它软件占用或注册失败', hotkey: acc, reason: 'register-failed' }
    }
    const old = currentHotkey
    currentHotkey = acc
    if (old && old !== acc) {
      try { globalShortcut.unregister(old) } catch {}
    }
    if (persist) {
      try { settings.setMany({ recordHotkey: acc }) } catch {}
    }
    log(`全局快捷键已注册：${acc}`)
    return { ok: true, hotkey: acc, active: true }
  }

  ipcMain.handle('shortcuts:get', () => {
    try {
      const s = settings.getAll() || {}
      const savedRaw = readSavedHotkeyRaw()
      const saved = savedRaw === null
        ? (typeof s.recordHotkey === 'string' && s.recordHotkey.trim() ? s.recordHotkey.trim() : DEFAULT_HOTKEY)
        : savedRaw
      let active = false
      try {
        active = Boolean(currentHotkey && globalShortcut && typeof globalShortcut.isRegistered === 'function' && globalShortcut.isRegistered(currentHotkey))
      } catch {}
      return { ok: true, hotkey: currentHotkey || saved, active, defaultHotkey: DEFAULT_HOTKEY }
    } catch (err) {
      return { ok: false, error: errorText(err), hotkey: '', active: false, defaultHotkey: DEFAULT_HOTKEY }
    }
  })

  ipcMain.handle('shortcuts:set', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : { hotkey: payload }
    const hotkey = p && p.hotkey !== undefined && p.hotkey !== null ? p.hotkey : ''
    try {
      return applyHotkey(hotkey)
    } catch (err) {
      return { ok: false, error: errorText(err), hotkey: String(hotkey || ''), reason: 'register-failed' }
    }
  })

  const init = () => {
    try {
      const savedRaw = readSavedHotkeyRaw()
      // 无保存值 → 默认 CommandOrControl+Alt+G 开箱生效；磁盘显式 recordHotkey:'' → 保持关闭
      const target = savedRaw === null ? DEFAULT_HOTKEY : savedRaw
      const r = applyHotkey(target, { persist: savedRaw !== null })
      if (!r || !r.ok) log(`启动注册快捷键失败：${r && r.error ? r.error : 'unknown'}`)
    } catch (err) {
      log(`启动注册快捷键失败：${errorText(err)}`)
    }
  }

  return { applyHotkey, init, getCurrentHotkey: () => currentHotkey, DEFAULT_HOTKEY }
}

module.exports = { registerShortcutsIpc, normalizeHotkey, DEFAULT_HOTKEY }
