'use strict'

// 块级操作（M2a / 计划 1.4）：编辑 / 增删 / 移动 / 锁定 / 评论 / 局部重写
const schema = require('./schema')
const provenance = require('../provenance')

function cloneBlock(b) {
  return JSON.parse(JSON.stringify(b))
}

function entryOf(doc, blockId) {
  const e = schema.findBlockEntry(doc, blockId)
  if (!e) return { error: 'block-not-found' }
  return { entry: e }
}

function saveBlock(doc, blockId, patch, opts) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  const b = r.entry.block
  const p = patch && typeof patch === 'object' ? patch : {}
  if (b.locked && !(opts && opts.force)) return { ok: false, error: 'block-locked', message: '该块已锁定，解锁后才能修改' }
  if (p.text !== undefined) b.text = String(p.text)
  if (p.attrs !== undefined && p.attrs && typeof p.attrs === 'object') b.attrs = { ...b.attrs, ...p.attrs }
  if (p.origin !== undefined) b.origin = provenance.normalizeOrigin(p.origin)
  if (p.anchors !== undefined && Array.isArray(p.anchors)) b.anchors = p.anchors.map((a) => provenance.createAnchor(a))
  if (p.type !== undefined && schema.BLOCK_TYPES.includes(p.type)) b.type = p.type
  if (p.mastery !== undefined && r.entry.isNode && schema.MASTERY.includes(p.mastery)) b.mastery = p.mastery
  if (p.note !== undefined && r.entry.isNode) b.note = String(p.note)
  if (p.tags !== undefined && r.entry.isNode && Array.isArray(p.tags)) b.tags = p.tags.map((t) => String(t)).slice(0, 20)
  return { ok: true, block: b, path: r.entry.path }
}

function firstBlockContainer(doc) {
  if (!Array.isArray(doc.blocks)) {
    if (!Array.isArray(doc.sections) || !doc.sections.length) {
      if (Array.isArray(doc.pages)) return null
      if (Array.isArray(doc.slides)) return null
      doc.blocks = []
    }
  }
  if (Array.isArray(doc.blocks)) return doc.blocks
  return null
}

function insertAfter(arr, block, afterId) {
  const ai = afterId ? arr.findIndex((b) => b && b.id === afterId) : -1
  if (ai >= 0) arr.splice(ai + 1, 0, block)
  else arr.push(block)
}

function addBlock(doc, input, opts) {
  const p = input && typeof input === 'object' ? input : {}
  const block = schema.normalizeBlock(p.block || p)
  if (!block.id || p.block === undefined) block.id = schema.genId('b')
  const afterId = String(p.afterId || '')
  // 明确容器：pageId / sectionId / slideId / 默认第一个容器
  const target = p.pageId || p.sectionId || p.slideId || ''
  if (target) {
    for (const key of ['pages', 'sections', 'slides']) {
      const arr = Array.isArray(doc[key]) ? doc[key] : []
      const hit = arr.find((x) => x && x.id === target)
      if (hit) {
        if (!Array.isArray(hit.blocks)) hit.blocks = []
        insertAfter(hit.blocks, block, afterId)
        return { ok: true, block, container: key }
      }
    }
  }
  if (!Array.isArray(doc.blocks)) {
    if (Array.isArray(doc.sections) && doc.sections.length) {
      const sec = doc.sections[0]
      if (!Array.isArray(sec.blocks)) sec.blocks = []
      insertAfter(sec.blocks, block, afterId)
      return { ok: true, block, container: 'sections' }
    }
    if (Array.isArray(doc.pages) && doc.pages.length) {
      const page = doc.pages[0]
      if (!Array.isArray(page.blocks)) page.blocks = []
      insertAfter(page.blocks, block, afterId)
      return { ok: true, block, container: 'pages' }
    }
    if (Array.isArray(doc.slides) && doc.slides.length) {
      const sl = doc.slides[0]
      if (!Array.isArray(sl.blocks)) sl.blocks = []
      insertAfter(sl.blocks, block, afterId)
      return { ok: true, block, container: 'slides' }
    }
    if (Array.isArray(doc.nodes)) return { ok: false, error: 'no-block-container', message: '导图节点请使用节点编辑' }
    doc.blocks = []
  }
  insertAfter(doc.blocks, block, afterId)
  return { ok: true, block, container: 'blocks' }
}

function removeBlock(doc, blockId) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  if (r.entry.block.locked) return { ok: false, error: 'block-locked', message: '该块已锁定，解锁后才能删除' }
  r.entry.container.splice(r.entry.index, 1)
  return { ok: true, removedId: String(blockId) }
}

function moveBlock(doc, blockId, dir) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  const arr = r.entry.container
  const i = r.entry.index
  const j = dir === 'up' ? i - 1 : i + 1
  if (j < 0 || j >= arr.length) return { ok: false, error: 'out-of-range', message: '已经到边界' }
  const tmp = arr[i]
  arr[i] = arr[j]
  arr[j] = tmp
  return { ok: true, id: String(blockId), index: j }
}

function lockBlock(doc, blockId, locked) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  r.entry.block.locked = locked === undefined ? true : Boolean(locked)
  return { ok: true, id: String(blockId), locked: r.entry.block.locked }
}

function addComment(doc, blockId, text, author) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  const t = String(text || '').trim()
  if (!t) return { ok: false, error: 'comment-empty', message: '评论内容不能为空' }
  const b = r.entry.block
  if (!b.attrs || typeof b.attrs !== 'object') b.attrs = {}
  if (!Array.isArray(b.attrs.comments)) b.attrs.comments = []
  const c = { id: schema.genId('cmt'), text: t.slice(0, 2000), author: String(author || 'user'), createdAt: Date.now(), resolved: false }
  b.attrs.comments.push(c)
  return { ok: true, comment: c, blockId: String(blockId) }
}

// 局部重写：锁定块拒绝；rewrite 由调用方注入（在线 AI 或测试假实现）
async function rewriteBlock(doc, blockId, opts, rewrite) {
  const r = entryOf(doc, blockId)
  if (r.error) return { ok: false, error: r.error, message: '找不到该内容块' }
  const b = r.entry.block
  if (b.locked) return { ok: false, error: 'block-locked', message: '该块已锁定，不会被重写' }
  const o = opts && typeof opts === 'object' ? opts : {}
  if (typeof rewrite !== 'function') return { ok: false, error: 'rewrite-unavailable', message: '改写服务不可用' }
  const before = String(b.text || '')
  let out
  try {
    out = await rewrite({ text: before, instruction: String(o.instruction || '润色并保持原意'), block: cloneBlock(b) })
  } catch (e) {
    return { ok: false, error: 'rewrite-failed', message: String((e && e.message) || e) }
  }
  const after = String(out && typeof out === 'object' ? (out.text !== undefined ? out.text : '') : (out === undefined || out === null ? '' : out)).trim()
  if (!after) return { ok: false, error: 'rewrite-empty', message: '改写结果为空，已保留原文' }
  if (after === before) return { ok: true, block: b, before, after, changed: false }
  b.text = after
  if (!b.attrs || typeof b.attrs !== 'object') b.attrs = {}
  b.attrs.lastRewrite = { instruction: String(o.instruction || '润色并保持原意'), at: Date.now(), before: before.slice(0, 500) }
  return { ok: true, block: b, before, after, changed: true }
}

module.exports = {
  saveBlock,
  addBlock,
  removeBlock,
  moveBlock,
  lockBlock,
  addComment,
  rewriteBlock,
}
