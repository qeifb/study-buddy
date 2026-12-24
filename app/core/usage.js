'use strict'

// B15 AI 接入 · 042 · 使用时间线（§3.13.2）
// 目录 <DATA_DIR>/usage/，当前文件 usage-YYYYMMDD.jsonl（本地日期）。
// 这是排查卡点的时间线，不是 token 统计。每次追加一行 JSON；写失败吞掉，不影响业务。

const fs = require('node:fs')
const path = require('node:path')
const paths = require('./paths')

const USAGE_DIR = path.join(paths.getDataDir(), 'usage')
const MAX_BYTES = 8 * 1024 * 1024
const MAX_FILES = 3
const ROTATE_CHECK_EVERY = 200
const MAX_SUMMARY_LINES = 5000

let seq = 0
let writeCount = 0

function dateStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

function currentFile() {
  return path.join(USAGE_DIR, `usage-${dateStamp()}.jsonl`)
}

function appendLine(obj) {
  try {
    fs.mkdirSync(USAGE_DIR, { recursive: true })
    const file = currentFile()
    writeCount++
    if (writeCount % ROTATE_CHECK_EVERY === 0) rotateIfNeeded(file)
    fs.appendFileSync(file, `${JSON.stringify(obj)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function rotateIfNeeded(file) {
  try {
    const stat = fs.statSync(file)
    if (stat.size <= MAX_BYTES) return
    // 保留 current + .1 + .2 共 3 份：删 .2 → .1 改 .2 → current 改 .1
    const oldest = `${file}.${MAX_FILES - 1}`
    try { if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true }) } catch {}
    for (let i = MAX_FILES - 2; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`
      const to = i === 1 ? `${file}.1` : `${file}.${i}`
      try { if (fs.existsSync(from)) fs.renameSync(from, to) } catch {}
    }
  } catch {}
}

function readLines(file) {
  try {
    const text = fs.readFileSync(file, 'utf8')
    if (!text) return []
    return text.split(/\r?\n/).filter(Boolean)
  } catch {
    return []
  }
}

function parseLines(lines) {
  const out = []
  for (const line of lines) {
    try {
      const j = JSON.parse(line)
      if (j && typeof j === 'object') out.push(j)
    } catch {}
  }
  return out
}

function init() {
  const stale = []
  try {
    // 扫描上次运行遗留的 begin（没有对应 end）
    const entries = parseLines(readLines(currentFile()))
    const open = new Map()
    for (const e of entries) {
      if (e.k === 'begin' && e.id) open.set(e.id, { id: e.id, name: e.name || '', ts: Number(e.ts) || 0 })
      else if (e.k === 'end' && e.id) open.delete(e.id)
    }
    for (const v of open.values()) stale.push(v)
  } catch {}
  const appStart = { k: 'app-start', ts: Date.now(), pid: process.pid }
  if (stale.length) appStart.staleFromLastRun = stale
  appendLine(appStart)
  return appStart
}

function event(name, meta) {
  const obj = { k: 'event', ts: Date.now(), name: String(name || 'event') }
  if (meta !== undefined && meta !== null) obj.meta = meta
  appendLine(obj)
  return obj
}

function begin(name, meta) {
  const id = `${Date.now().toString(36)}-${++seq}`
  const obj = { k: 'begin', ts: Date.now(), id, name: String(name || 'task') }
  if (meta !== undefined && meta !== null) obj.meta = meta
  appendLine(obj)
  return id
}

function end(id, ok, meta) {
  const obj = { k: 'end', ts: Date.now(), id: String(id || ''), ok: ok !== false }
  if (meta !== undefined && meta !== null) obj.meta = meta
  appendLine(obj)
  return obj
}

function state(snapshot) {
  const obj = { k: 'state', ts: Date.now(), ...(snapshot && typeof snapshot === 'object' ? snapshot : {}) }
  appendLine(obj)
  return obj
}

function error(where, err) {
  const raw = err && typeof err === 'object' ? (err.stack || err.message || String(err)) : String(err || '')
  const obj = { k: 'error', ts: Date.now(), where: String(where || 'unknown'), msg: raw.slice(0, 600) }
  appendLine(obj)
  return obj
}

function fmtTime(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function fmtEntry(e, names) {
  const t = fmtTime(e.ts)
  if (e.k === 'event') return `${t} 事件 ${e.name || ''}`
  if (e.k === 'begin') return `${t} 开始 ${e.name || ''} (${e.id || ''})`
  if (e.k === 'end') {
    const nm = e.name || (names && names.get(e.id)) || e.id || ''
    return `${t} 结束 ${nm} ${e.ok === false ? '失败' : '成功'}`
  }
  if (e.k === 'state') {
    const rest = Object.assign({}, e)
    delete rest.k; delete rest.ts
    return `${t} 状态 ${JSON.stringify(rest)}`
  }
  if (e.k === 'error') return `${t} 错误 ${e.where || ''}：${String(e.msg || '').slice(0, 200)}`
  if (e.k === 'app-start') return `${t} 应用启动 pid=${e.pid || '?'}`
  return `${t} ${e.k || '未知'}`
}

function summarize(minutes) {
  try {
    const mins = Number(minutes) > 0 ? Number(minutes) : 30
    const file = currentFile()
    const lines = readLines(file).slice(-MAX_SUMMARY_LINES)
    const entries = parseLines(lines)
    const cutoff = Date.now() - mins * 60 * 1000
    const recent = entries.filter((e) => Number(e.ts) >= cutoff)
    const open = new Map()
    for (const e of recent) {
      if (e.k === 'begin' && e.id) open.set(e.id, { name: e.name || '', ts: Number(e.ts) || 0 })
      else if (e.k === 'end' && e.id) open.delete(e.id)
    }
    const now = Date.now()
    const stillRunning = Array.from(open.values()).map((x) => ({
      name: x.name,
      runningSec: Math.max(0, Math.round((now - x.ts) / 1000)),
    }))
    const names = new Map()
    for (const e of recent) {
      if (e.k === 'begin' && e.id) names.set(e.id, e.name || '')
    }
    const timeline = recent.map((e) => fmtEntry(e, names))
    return { ok: true, minutes: mins, eventCount: recent.length, stillRunning, timeline, file }
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) }
  }
}

module.exports = {
  USAGE_DIR,
  MAX_BYTES,
  MAX_FILES,
  currentFile,
  init,
  event,
  begin,
  end,
  state,
  error,
  summarize,
}
