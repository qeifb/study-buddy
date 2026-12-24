'use strict'

// 录音文件统计 / 清理（原版 main.js:4696-4746 recordings:stat / recordings:clean）。
// 纯 fs 实现：data/recordings 递归统计与按天数清理；跳过 10 分钟内仍在写入的文件。
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')

function walkFiles(dir, out = []) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    try {
      if (ent.isDirectory()) walkFiles(full, out)
      else if (ent.isFile()) {
        const st = fs.statSync(full)
        out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
      }
    } catch {}
  }
  return out
}

function registerRecordingsIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerRecordingsIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('recordings', text) } catch {}
  }
  const dataDir = () => {
    if (typeof deps.dataDir === 'function') return deps.dataDir()
    if (typeof deps.dataDir === 'string' && deps.dataDir) return deps.dataDir
    return paths.getDataDir()
  }

  ipcMain.handle('recordings:stat', async () => {
    const dir = path.join(dataDir(), 'recordings')
    const files = walkFiles(dir)
    const now = Date.now()
    const DAY = 86400000
    const bucket = (days) => files.filter((f) => now - f.mtimeMs > days * DAY)
    const sum = (arr) => arr.reduce((a, f) => a + f.size, 0)
    return {
      ok: true,
      dir,
      count: files.length,
      bytes: sum(files),
      olderThan7: { count: bucket(7).length, bytes: sum(bucket(7)) },
      olderThan30: { count: bucket(30).length, bytes: sum(bucket(30)) },
      olderThan90: { count: bucket(90).length, bytes: sum(bucket(90)) },
    }
  })

  ipcMain.handle('recordings:clean', async (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const days = Number(p.keepDays)
      if (!Number.isFinite(days) || days < 0) return { ok: false, error: 'bad-keepDays' }
      const dir = path.join(dataDir(), 'recordings')
      const cutoff = Date.now() - days * 86400000
      const now = Date.now()
      let freed = 0
      let deleted = 0
      const failed = []
      for (const f of walkFiles(dir)) {
        if (now - f.mtimeMs < 10 * 60 * 1000) continue
        if (days > 0 && f.mtimeMs > cutoff) continue
        try {
          fs.rmSync(f.path, { force: true })
          freed += f.size
          deleted++
        } catch (err) {
          failed.push({ name: path.basename(f.path), error: String((err && err.message) || err) })
        }
      }
      log(`清理 keepDays=${days} 删除${deleted}个 释放${(freed / 1048576).toFixed(1)}MB 失败${failed.length}个`)
      return { ok: true, deleted, freed, failedCount: failed.length, failed: failed.slice(0, 10) }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  })
}

module.exports = { registerRecordingsIpc, walkFiles }
