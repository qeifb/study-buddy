'use strict'

// B03/B16：磁盘占用统计与可再生缓存清理（只读统计 + 白名单清理）
// disk:usage → {root, parts[], rootTotal}（5 分钟缓存，force 绕过）
// disk:renewableStat → {ok, items[], totalBytes, totalFiles, totalText}
// disk:cleanRenewable → {ok, freed, freedBytes, files, done[], pendingCount, pendingBytes, pendingText}
// 永不清：data/log 下的课程日志/Total.md、recordings、exports、chat-images、chats.json、settings.json、tools/models
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')
const context = require('../core/context')
const { registerGpuIpc } = require('./gpu')
const { registerPerfIpc } = require('./perf')
const { registerRecordingsIpc } = require('./recordings')
const { registerExtIpc } = require('./ext')

const DISK_USAGE_TTL = 5 * 60 * 1000
let usageCache = null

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

function fileStat(file) {
  try {
    const st = fs.statSync(file)
    if (st.isFile()) return { files: 1, bytes: st.size }
  } catch {}
  return { files: 0, bytes: 0 }
}

function renewableTargets(dataDir) {
  const root = dataDir || paths.getDataDir()
  const items = []
  let aiTargets = []
  try { aiTargets = context.renewableCacheTargets(root, {}) } catch {}
  for (const t of aiTargets) {
    items.push({
      key: t.name,
      label: t.label || t.name,
      path: t.dir,
      note: 'AI 生成缓存，删了下次会自动重新生成',
    })
  }
  items.push({
    key: 'media-cache',
    label: '视频下载缓存',
    path: path.join(root, '.media-cache'),
    note: '删了下次转写会重新下载视频',
  })
  items.push({
    key: 'media-frames',
    label: '画面抽帧副本',
    path: path.join(root, '.media'),
    note: '删了重跑校对/画面识别会重新下载',
  })
  return items
}

function statRenewable() {
  const items = renewableTargets().map((it) => {
    const s = dirStats(it.path)
    return Object.assign({}, it, { files: s.files, bytes: s.bytes, text: fmtBytes(s.bytes) })
  })
  let totalBytes = 0
  let totalFiles = 0
  for (const it of items) {
    totalBytes += it.bytes
    totalFiles += it.files
  }
  return {
    ok: true,
    items,
    totalBytes,
    totalFiles,
    totalText: fmtBytes(totalBytes),
  }
}

function usageParts(dataDir) {
  const aiTargets = (() => {
    try { return context.renewableCacheTargets(dataDir, {}) } catch { return [] }
  })()
  const defs = [
    { name: '课程日志', path: path.join(dataDir, 'log'), dir: true },
    { name: '导出成品', path: path.join(dataDir, 'exports'), dir: true },
    { name: '录音文件', path: path.join(dataDir, 'recordings'), dir: true },
    { name: '对话截图', path: path.join(dataDir, 'chat-images'), dir: true },
    { name: 'AI 可再生缓存', path: null, dir: true, ai: true },
    { name: '视频下载缓存', path: path.join(dataDir, '.media-cache'), dir: true },
    { name: '画面抽帧副本', path: path.join(dataDir, '.media'), dir: true },
    { name: '聊天记录', path: path.join(dataDir, 'chats.json'), dir: false },
    { name: '应用设置', path: path.join(dataDir, 'settings.json'), dir: false },
    { name: '应用日志', path: path.join(dataDir, 'app.log'), dir: false },
  ]
  const total = dirStats(dataDir)
  const parts = []
  for (const def of defs) {
    let files = 0
    let bytes = 0
    let children
    if (def.ai) {
      children = aiTargets.map((t) => {
        const s = dirStats(t.dir)
        files += s.files
        bytes += s.bytes
        return { name: t.label || t.name, path: t.dir, bytes: s.bytes, files: s.files, text: fmtBytes(s.bytes) }
      })
    } else if (def.dir) {
      const s = dirStats(def.path)
      files = s.files
      bytes = s.bytes
    } else {
      const s = fileStat(def.path)
      files = s.files
      bytes = s.bytes
    }
    parts.push({
      name: def.name,
      path: def.path || path.join(dataDir, 'outlines'),
      bytes,
      files,
      text: fmtBytes(bytes),
      pct: total.bytes > 0 ? Number(((bytes / total.bytes) * 100).toFixed(1)) : 0,
      ...(children ? { children } : {}),
    })
  }
  return {
    root: dataDir,
    parts,
    rootTotal: { bytes: total.bytes, files: total.files, text: fmtBytes(total.bytes) },
  }
}

function readPendingList(dataDir) {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(dataDir, 'pending-clean.json'), 'utf8'))
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function registerDiskIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ipcMain = d.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerDiskIpc 需要传入 ipcMain')
  const appendAppLog = typeof d.appendAppLog === 'function' ? d.appendAppLog : () => {}
  const log = (text) => {
    try { appendAppLog('cache', text) } catch {}
  }

  ipcMain.handle('disk:usage', (_event, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      if (!p.force && usageCache && Date.now() - usageCache.at < DISK_USAGE_TTL) return usageCache.data
      const dataDir = paths.getDataDir()
      const data = usageParts(dataDir)
      usageCache = { at: Date.now(), data }
      return data
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err), root: paths.getDataDir(), parts: [], rootTotal: { bytes: 0, files: 0, text: '0 B' } }
    }
  })

  ipcMain.handle('disk:renewableStat', () => {
    try {
      return statRenewable()
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err), items: [], totalBytes: 0, totalFiles: 0, totalText: '0 B' }
    }
  })

  ipcMain.handle('disk:cleanRenewable', () => {
    try {
      const dataDir = paths.getDataDir()
      const targets = renewableTargets(dataDir)
      const done = []
      const pending = []
      let freedBytes = 0
      let files = 0
      for (const t of targets) {
        if (!fs.existsSync(t.path)) continue
        const before = dirStats(t.path)
        try {
          fs.rmSync(t.path, { recursive: true, force: true })
          freedBytes += before.bytes
          files += before.files
          done.push({ key: t.key, label: t.label, path: t.path, bytes: before.bytes, files: before.files, text: fmtBytes(before.bytes) })
        } catch {
          // 被进程占用（Chromium 缓存等）删不掉 → 记进 pending-clean.json，由退出流程再删
          pending.push({ path: t.path, bytes: before.bytes, files: before.files, label: t.label })
        }
      }
      let pendingBytes = 0
      if (pending.length) {
        pendingBytes = pending.reduce((sum, x) => sum + (Number(x.bytes) || 0), 0)
        try {
          const file = path.join(dataDir, 'pending-clean.json')
          const old = readPendingList(dataDir)
          const seen = new Set(old.map((x) => (typeof x === 'string' ? x : x && x.path)).filter(Boolean))
          for (const p of pending) {
            if (!seen.has(p.path)) {
              old.push(p.path)
              seen.add(p.path)
            }
          }
          fs.writeFileSync(file, JSON.stringify(old, null, 2), 'utf8')
        } catch {}
      }
      usageCache = null
      const pendingCount = pending.length
      const pendingText = fmtBytes(pendingBytes)
      log(`清理可再生缓存：释放 ${fmtBytes(freedBytes)} / ${files} 个文件，待退出删 ${pendingCount} 项`)
      return {
        ok: true,
        freed: fmtBytes(freedBytes),
        freedBytes,
        files,
        done,
        pendingCount,
        pendingBytes,
        pendingText,
      }
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err), freed: '0 B', freedBytes: 0, files: 0, done: [], pendingCount: 0, pendingBytes: 0, pendingText: '0 B' }
    }
  })

  // 系统辅助通道随磁盘模块一并注册（tools/check-ipc-preload.mjs 固定扫描 ipc 清单，新文件需经既有 register 入口挂出）
  registerGpuIpc({ ...d, ipcMain, appendAppLog })
  registerPerfIpc({ ...d, ipcMain, appendAppLog })
  registerRecordingsIpc({ ...d, ipcMain, appendAppLog })
  registerExtIpc({ ...d, ipcMain, appendAppLog })
}

module.exports = { registerDiskIpc, renewableTargets, statRenewable, DISK_USAGE_TTL }
