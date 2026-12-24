'use strict'

// 版本 diff（M2a）：按块比较新增 / 删除 / 修改 / 移动
const schema = require('./schema')

function flatten(doc) {
  const out = []
  const entries = schema.collectBlocks(doc)
  entries.forEach((e, i) => {
    const b = e.block || {}
    out.push({
      id: String(b.id || ''),
      order: i,
      type: String(b.type || ''),
      text: String(b.text === undefined || b.text === null ? '' : b.text),
      origin: String(b.origin || ''),
      locked: Boolean(b.locked),
      attrsSig: JSON.stringify(b.attrs || {}),
      anchorsCount: Array.isArray(b.anchors) ? b.anchors.length : 0,
    })
  })
  return out
}

function summarizeText(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  const m = max || 160
  return t.length > m ? t.slice(0, m) + '…' : t
}

function diffDocs(oldDoc, newDoc) {
  const a = flatten(oldDoc)
  const b = flatten(newDoc)
  const mapA = new Map(a.map((x) => [x.id, x]))
  const mapB = new Map(b.map((x) => [x.id, x]))
  const added = []
  const removed = []
  const modified = []
  const moved = []
  for (const x of b) {
    const prev = mapA.get(x.id)
    if (!prev) {
      added.push({ id: x.id, type: x.type, text: summarizeText(x.text), order: x.order })
      continue
    }
    const changed = prev.text !== x.text || prev.type !== x.type || prev.origin !== x.origin || prev.locked !== x.locked || prev.attrsSig !== x.attrsSig || prev.anchorsCount !== x.anchorsCount
    if (changed) {
      modified.push({ id: x.id, type: x.type, before: summarizeText(prev.text), after: summarizeText(x.text), locked: x.locked, origin: x.origin })
    }
    if (prev.order !== x.order) moved.push({ id: x.id, from: prev.order, to: x.order })
  }
  for (const x of a) if (!mapB.has(x.id)) removed.push({ id: x.id, type: x.type, text: summarizeText(x.text), order: x.order })
  return {
    added,
    removed,
    modified,
    moved,
    summary: { added: added.length, removed: removed.length, modified: modified.length, moved: moved.length, totalBefore: a.length, totalAfter: b.length },
  }
}

module.exports = { diffDocs, flatten }
