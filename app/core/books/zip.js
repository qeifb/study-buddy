'use strict'

// 轻量 ZIP 读取器（仅 EPUB 提取所需）：解析中央目录，支持 stored(0) / deflate(8)。
// 不依赖第三方包；加密条目、越界、超大条目一律结构化报错。

const zlib = require('node:zlib')

const EOCD_SIG = 0x06054b50
const CD_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

function openZip(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('invalid-zip')
  const maxEntry = Math.max(1024, Number(opts.maxEntryBytes) || 30 * 1024 * 1024)
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('invalid-zip')
  let count = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('zip64-unsupported')
  if (cdOffset + cdSize > buf.length) throw new Error('invalid-zip')
  const entries = new Map()
  let p = cdOffset
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CD_SIG) throw new Error('invalid-zip')
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    if (p + 46 + nameLen > buf.length) throw new Error('invalid-zip')
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8').replace(/\\/g, '/')
    entries.set(name, { flags, method, compSize, uncompSize, localOffset })
    p += 46 + nameLen + extraLen + commentLen
  }
  function read(name) {
    const key = String(name || '').replace(/\\/g, '/')
    let ent = entries.get(key)
    if (!ent) {
      const lower = key.toLowerCase()
      for (const [k, v] of entries) {
        if (k.toLowerCase() === lower) { ent = v; break }
      }
    }
    if (!ent) return null
    if (ent.flags & 0x1) throw new Error('zip-encrypted')
    if (ent.uncompSize > maxEntry) throw new Error('zip-entry-too-large')
    const off = ent.localOffset
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== LOCAL_SIG) throw new Error('invalid-zip')
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const start = off + 30 + nameLen + extraLen
    const end = start + ent.compSize
    if (start < 0 || end > buf.length) throw new Error('invalid-zip')
    const comp = buf.slice(start, end)
    if (ent.method === 0) return comp
    if (ent.method === 8) {
      const out = zlib.inflateRawSync(comp, { maxOutputLength: maxEntry })
      if (out.length > maxEntry) throw new Error('zip-entry-too-large')
      return out
    }
    throw new Error('zip-method-unsupported')
  }
  return {
    names: () => Array.from(entries.keys()),
    has: (name) => entries.has(String(name || '').replace(/\\/g, '/')),
    read,
  }
}

module.exports = { openZip }
