'use strict'

// B02 会话与消息持久化（§3.1）：
// - 唯一会话库 <DATA_DIR>/chats.json，每次变更整份 JSON 写临时文件再 rename
// - 损坏文件保护（D-07）：备份 chats.json.corrupt-<ts>.bak、保留原文件、拒绝写入
// - 原图存储 data/chat-images/<chatId>/<at>.<ext>

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')

const DATA_DIR = paths.getDataDir()
const FILE = path.join(DATA_DIR, 'chats.json')
const IMAGE_DIR = path.join(DATA_DIR, 'chat-images')
const APP_DATA = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming')
const LEGACY_FILE = path.join(APP_DATA, 'study-buddy', 'study-buddy', 'chats.json')

let logWriter = null
let corruptInfo = null

function setLogWriter(fn) {
  logWriter = typeof fn === 'function' ? fn : null
}

function log(moduleName, text) {
  if (!logWriter) return
  try { logWriter(moduleName, text) } catch {}
}

function now() {
  return Date.now()
}

function uid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${now()}-${Math.random().toString(16).slice(2)}`
}

function ensure() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
}

function sleepBusy(ms) {
  const end = Date.now() + Math.max(0, Number(ms) || 0)
  while (Date.now() < end) {}
}

function corruptStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function backupCorrupt() {
  const backup = `${FILE}.corrupt-${corruptStamp()}.bak`
  try {
    if (!fs.existsSync(backup)) fs.copyFileSync(FILE, backup)
  } catch (err) {
    log('chats', `损坏会话文件备份失败：${err && err.message ? err.message : err}`)
  }
  return backup
}

function writeAll(db) {
  ensure()
  const text = JSON.stringify(db, null, 2)
  const tmp = `${FILE}.${process.pid}.tmp`
  let lastErr = null
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(tmp, text, 'utf8')
      fs.renameSync(tmp, FILE)
      return true
    } catch (err) {
      lastErr = err
      try { fs.rmSync(tmp, { force: true }) } catch {}
      sleepBusy(20 * (attempt + 1))
    }
  }
  try {
    fs.writeFileSync(FILE, text, 'utf8')
    return true
  } catch (err) {
    lastErr = err
    throw lastErr || new Error('写入 chats.json 失败')
  }
}

// 读取整库；FILE 存在但损坏时备份原文件、保留原文件并返回 __corrupt 标记（不回落旧位置/空库）
function readAll() {
  let exists = false
  try {
    fs.accessSync(FILE)
    exists = true
  } catch {}

  if (exists) {
    try {
      const raw = fs.readFileSync(FILE, 'utf8')
      const db = JSON.parse(raw)
      if (db && Array.isArray(db.chats)) {
        corruptInfo = null
        return db
      }
    } catch {}
    const backup = backupCorrupt()
    corruptInfo = { backup }
    return { version: 1, chats: [], __corrupt: true, __corruptBackup: backup }
  }

  // 新位置不存在时尝试旧位置迁移
  try {
    const rawLegacy = fs.readFileSync(LEGACY_FILE, 'utf8')
    const legacy = JSON.parse(rawLegacy)
    if (legacy && Array.isArray(legacy.chats)) {
      try { writeAll(legacy) } catch {}
      corruptInfo = null
      return legacy
    }
  } catch {}

  corruptInfo = null
  return { version: 1, chats: [] }
}

function loadForWrite() {
  const db = readAll()
  if (db && db.__corrupt) {
    const err = new Error(`会话文件损坏，已备份为 ${db.__corruptBackup || ''}，已拒绝写入`)
    err.code = 'CHATS_CORRUPT'
    err.backup = db.__corruptBackup || ''
    throw err
  }
  return db
}

function listChats() {
  const db = readAll()
  if (db && db.__corrupt) return []
  const chats = Array.isArray(db.chats) ? db.chats.slice() : []
  chats.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return chats.map((c) => ({
    id: c.id,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
    lesson: c.lesson || null,
    titleAuto: c.titleAuto !== false,
    projectId: c.projectId ? String(c.projectId) : null,
  }))
}

function createChat(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const title = o.title
  const projectId = o.projectId === undefined || o.projectId === null || o.projectId === '' ? null : String(o.projectId)
  const db = loadForWrite()
  const ts = now()
  const chat = {
    id: uid(),
    title: title || '新对话',
    titleAuto: true,
    messages: [],
    lesson: null,
    projectId,
    createdAt: ts,
    updatedAt: ts,
  }
  db.chats.push(chat)
  writeAll(db)
  return chat
}

function setChatProject(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const id = String(o.id || '')
  const projectId = o.projectId === undefined || o.projectId === null || o.projectId === '' ? null : String(o.projectId)
  const db = loadForWrite()
  const c = db.chats.find((x) => x.id === id)
  if (!c) return null
  c.projectId = projectId
  c.updatedAt = now()
  writeAll(db)
  return c
}

function detachProjectChats(projectId) {
  const pid = String(projectId || '')
  if (!pid) return 0
  const db = loadForWrite()
  let n = 0
  for (const c of db.chats) {
    if (c && c.projectId === pid) {
      c.projectId = null
      c.updatedAt = now()
      n++
    }
  }
  if (n > 0) writeAll(db)
  return n
}

function renameChat(opts) {
  const { id, title, manual = true } = opts && typeof opts === 'object' ? opts : {}
  const db = loadForWrite()
  const c = db.chats.find((x) => x.id === id)
  if (!c) return null
  c.title = String(title || '新对话').slice(0, 80)
  if (manual) c.titleAuto = false
  c.updatedAt = now()
  writeAll(db)
  return c
}

function deleteChat(opts) {
  const { id } = opts && typeof opts === 'object' ? opts : {}
  const db = loadForWrite()
  const idx = db.chats.findIndex((x) => x.id === id)
  if (idx < 0) return false
  db.chats.splice(idx, 1)
  writeAll(db)
  return true
}

function appendMessage(opts) {
  const { id, message } = opts && typeof opts === 'object' ? opts : {}
  const db = loadForWrite()
  const c = db.chats.find((x) => x.id === id)
  if (!c) return null
  if (!Array.isArray(c.messages)) c.messages = []
  const msg = message && typeof message === 'object' ? message : {}
  const next = { ...msg, at: msg.at || now() }
  c.messages.push(next)

  const stillDefault = c.titleAuto !== false && (!c.title || c.title === '新对话')
  if (stillDefault && next.role === 'user') {
    const raw = String(next.content || '').replace(/\s+/g, ' ').trim()
    if (raw) c.title = raw.slice(0, 24) + (raw.length > 24 ? '…' : '')
  }
  c.updatedAt = now()
  writeAll(db)
  return c
}

function markCapture(opts) {
  const { id, lesson } = opts && typeof opts === 'object' ? opts : {}
  const db = loadForWrite()
  const c = db.chats.find((x) => x.id === id)
  if (!c) return null
  c.lesson = lesson === undefined ? null : lesson
  const l = lesson && typeof lesson === 'object' ? lesson : {}
  if (c.titleAuto !== false && (!c.title || c.title === '新对话' || c.titleAuto === true)) {
    c.title = String(l.lessonName || l.title || '课程对话').slice(0, 80)
  }
  c.updatedAt = now()
  writeAll(db)
  return c
}

function getChat(id) {
  const db = readAll()
  if (db && db.__corrupt) return null
  const c = db.chats.find((x) => x.id === id) || null
  if (!c) return null
  return { ...c, projectId: c.projectId ? String(c.projectId) : null }
}

function replaceMessages(opts) {
  const { id, messages, touch = false } = opts && typeof opts === 'object' ? opts : {}
  const db = loadForWrite()
  const c = db.chats.find((x) => x.id === id)
  if (!c) return null
  c.messages = Array.isArray(messages) ? messages : []
  if (touch) c.updatedAt = now()
  writeAll(db)
  return c
}

function saveImage(payload) {
  const { chatId, at, dataUrl } = payload && typeof payload === 'object' ? payload : {}
  const cid = String(chatId || '').replace(/[^\w-]/g, '')
  if (!cid) return { ok: false, error: 'no-chat-id' }
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i.exec(String(dataUrl || ''))
  if (!m) return { ok: false, error: 'bad-data-url' }
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()
  let buf
  try {
    buf = Buffer.from(m[2], 'base64')
  } catch {
    return { ok: false, error: 'bad-data-url' }
  }
  if (buf.length > 20 * 1024 * 1024) return { ok: false, error: 'too-large' }
  const name = `${Number(at) || now()}.${ext}`
  try {
    const dir = path.join(IMAGE_DIR, cid)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), buf)
    log('chats', `原图已存 ${cid}/${name} ${Math.round(buf.length / 1024)}KB`)
    return { ok: true, file: `${cid}/${name}`, bytes: buf.length }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
}

function readImage(payload) {
  const { file } = payload && typeof payload === 'object' ? payload : {}
  const rel = String(file || '').replace(/\\/g, '/')
  if (!rel || rel.includes('..')) return { ok: false, error: 'bad-path' }
  try {
    const abs = path.join(IMAGE_DIR, rel)
    if (!fs.existsSync(abs)) return { ok: false, error: 'not-found' }
    const ext = path.extname(abs).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    const b64 = fs.readFileSync(abs).toString('base64')
    return { ok: true, dataUrl: `data:${mime};base64,${b64}` }
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) }
  }
}

function getCorruptInfo() {
  return corruptInfo
}

const store = {
  readAll,
  writeAll,
  listChats,
  createChat,
  setChatProject,
  detachProjectChats,
  renameChat,
  deleteChat,
  appendMessage,
  markCapture,
  getChat,
  replaceMessages,
  saveImage,
  readImage,
  getCorruptInfo,
}

module.exports = { store, DATA_DIR, setLogWriter, readAll, writeAll, getCorruptInfo }
