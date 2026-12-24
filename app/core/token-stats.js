'use strict'

// 今日 Token 统计（对齐原版 core/token-stats.js）：<DATA_DIR>/token-stats.json
// read() 遇到不存在/解析失败/跨日返回当天全 0；add() 永不抛错
// byKind 支持原版动态分桶（ask/outline/summary/advice/web-ask/ocr/proofread/expert…），
// 同时保留旧文件 course/web 字段并兼容读入。
// 写入采用「锁文件串行 + 临时文件 + rename 原子替换，失败回退直接写」，避免并发后写覆盖/半截文件。

const fs = require('node:fs')
const path = require('node:path')
const paths = require('./paths')

const DATA_DIR = paths.getDataDir()
const FILE = path.join(DATA_DIR, 'token-stats.json')
const LOCK_FILE = `${FILE}.lock`
const LOCK_STALE_MS = 5000
const LOCK_TIMEOUT_MS = 8000
const KNOWN_KINDS = Object.freeze([
  'course', 'web', 'ask', 'outline', 'summary', 'advice', 'web-ask', 'ocr', 'proofread', 'expert',
])

function todayStr(date) {
  const d = date instanceof Date ? date : new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function normalizeKind(kind) {
  const k = String(kind === undefined || kind === null ? '' : kind).trim().toLowerCase()
  return k || 'other'
}

function normalizeByKind(raw) {
  const out = {}
  for (const k of KNOWN_KINDS) out[k] = 0
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      const k = normalizeKind(key)
      const n = Number(raw[key])
      out[k] = Number.isFinite(n) && n > 0 ? n : 0
    }
  }
  return out
}

function emptyStats() {
  return { date: todayStr(), totalTokens: 0, byKind: normalizeByKind({}), calls: 0, updatedAt: 0 }
}

function read() {
  try {
    const raw = fs.readFileSync(FILE, 'utf8')
    const j = JSON.parse(raw)
    if (!j || j.date !== todayStr()) return emptyStats()
    return {
      date: j.date,
      totalTokens: Number(j.totalTokens) || 0,
      byKind: normalizeByKind(j.byKind),
      calls: Number(j.calls) || 0,
      updatedAt: Number(j.updatedAt) || 0,
    }
  } catch {
    return emptyStats()
  }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {}
  }
}

function acquireLock() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  while (true) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx')
      try { fs.writeSync(fd, `${process.pid}:${Date.now()}\n`) } catch {}
      return { fd, locked: true }
    } catch (e) {
      const code = e && e.code
      // Windows 上并发删除/打开锁文件可能瞬时出现 EPERM/EACCES/EBUSY，同样按占锁重试
      const retryable = code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!retryable) return { fd: null, locked: false }
      try {
        const st = fs.statSync(LOCK_FILE)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { fs.unlinkSync(LOCK_FILE) } catch {}
          continue
        }
      } catch {}
      if (Date.now() >= deadline) return { fd: null, locked: false }
      sleepSync(5)
    }
  }
}

function releaseLock(lock) {
  if (!lock || !lock.locked) return
  try { if (lock.fd !== null && lock.fd !== undefined) fs.closeSync(lock.fd) } catch {}
  try { fs.unlinkSync(LOCK_FILE) } catch {}
}

// 原子写：同目录临时文件写完再 rename 覆盖；rename 失败清理临时文件并回退直接写，保证函数仍不抛错
function writeAtomic(text) {
  let tmp = ''
  let wroteTmp = false
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const base = path.basename(FILE)
    tmp = path.join(DATA_DIR, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
    fs.writeFileSync(tmp, text, 'utf8')
    wroteTmp = true
    try { fs.renameSync(tmp, FILE); return true } catch {
      // Windows 偶发 rename 覆盖失败（目标被杀软/读句柄短暂占用）：重试一次再回退直接写
      try { fs.renameSync(tmp, FILE); return true } catch {}
    }
  } catch {}
  try { if (wroteTmp && tmp) fs.unlinkSync(tmp) } catch {}
  try { fs.writeFileSync(FILE, text, 'utf8'); return true } catch { return false }
}

function add(kind, tokens) {
  let lock = null
  try {
    const n = Math.max(0, Math.round(Number(tokens) || 0))
    if (n === 0) return read()
    lock = acquireLock()
    const cur = read()
    const key = normalizeKind(kind)
    cur.totalTokens += n
    cur.calls += 1
    cur.byKind[key] = (Number(cur.byKind[key]) || 0) + n
    cur.updatedAt = Date.now()
    if (!writeAtomic(JSON.stringify(cur, null, 1))) return read()
    return read()
  } catch {
    return read()
  } finally {
    releaseLock(lock)
  }
}

module.exports = { read, add, todayStr, emptyStats, normalizeKind, writeAtomic, KNOWN_KINDS, FILE, LOCK_FILE, DATA_DIR }
