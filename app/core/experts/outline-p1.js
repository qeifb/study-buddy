'use strict'

// 知识导图 P1（计划 2.1）：7 种结构形态 / 节点编辑（增删改/拖拽/合并/拆分/跨分支连线/折叠）
// + 学习属性（掌握度/重点热力/难度考频/笔记图标颜色/筛选）+ 多源缺口对齐 + 两版 diff + OPML
const schema = require('../artifacts/schema')
const provenance = require('../provenance')

const LAYOUTS = schema.OUTLINE_LAYOUTS.slice()
const LAYOUT_LABEL = {
  tree: '树形',
  radial: '放射',
  timeline: '时间轴',
  fishbone: '鱼骨',
  concept: '概念图',
  matrix: '对比矩阵',
  flow: '流程图',
}
const MASTERY_LABEL = { unlearned: '未学', fuzzy: '模糊', mastered: '掌握' }

function clone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function walk(nodes, fn, parent, depth) {
  for (let i = 0; i < (Array.isArray(nodes) ? nodes.length : 0); i++) {
    const n = nodes[i]
    if (!n || typeof n !== 'object') continue
    fn(n, parent, i, depth)
    if (Array.isArray(n.children) && n.children.length) walk(n.children, fn, n, depth + 1)
  }
}

function locate(doc, nodeId) {
  const id = String(nodeId || '')
  if (!id) return null
  let found = null
  const walkArr = (arr, parent, depth) => {
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i]
      if (!n || typeof n !== 'object') continue
      if (n.id === id) { found = { node: n, parent, arr, index: i, depth, parentId: parent ? parent.id : '' }; return true }
      if (Array.isArray(n.children) && walkArr(n.children, n, depth + 1)) return true
    }
    return false
  }
  walkArr(Array.isArray(doc.nodes) ? doc.nodes : [], null, 0)
  return found
}

function isDescendant(node, targetId) {
  let hit = false
  walk(node && node.children, (n) => { if (n.id === targetId) hit = true })
  return hit || (node && node.id === targetId)
}

function subtreeLocked(node) {
  let locked = false
  if (node && node.locked) locked = true
  walk(node && node.children, (n) => { if (n.locked) locked = true })
  return locked
}

function ensureAttrs(node) {
  if (!node.attrs || typeof node.attrs !== 'object') node.attrs = {}
  return node.attrs
}

function cleanLinks(doc) {
  const exists = new Set()
  walk(doc.nodes, (n) => exists.add(n.id))
  doc.links = (Array.isArray(doc.links) ? doc.links : []).filter((l) => l && exists.has(l.from) && exists.has(l.to) && l.from !== l.to)
  return doc.links
}

function applyEdit(doc, payload) {
  const d = doc && typeof doc === 'object' ? doc : {}
  if (!Array.isArray(d.nodes)) d.nodes = []
  if (!Array.isArray(d.links)) d.links = []
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()

  if (action === 'setLayout') {
    const layout = String(p.layout || '')
    if (!LAYOUTS.includes(layout)) return { ok: false, error: 'invalid-layout', message: `不支持的结构形态：${layout || '（空）'}` }
    if (d.layout === layout) return { ok: true, changed: false, layout, doc: d }
    d.layout = layout
    return { ok: true, changed: true, layout, doc: d }
  }

  if (action === 'addNode') {
    const text = String(p.text || '').trim().slice(0, 120) || '新节点'
    const node = schema.normalizeNode({
      text,
      origin: p.origin || 'inference',
      mastery: p.mastery || null,
      note: p.note || '',
      tags: Array.isArray(p.tags) ? p.tags : [],
      attrs: p.attrs && typeof p.attrs === 'object' ? p.attrs : {},
      children: [],
    })
    const parent = p.parentId ? locate(d, p.parentId) : null
    if (p.parentId && !parent) return { ok: false, error: 'parent-not-found', message: '找不到父节点' }
    if (parent) {
      if (parent.node.locked) return { ok: false, error: 'node-locked', message: '父节点已锁定，不能在其下新增' }
      if (!Array.isArray(parent.node.children)) parent.node.children = []
      const after = p.afterId ? parent.node.children.findIndex((c) => c && c.id === p.afterId) : -1
      if (after >= 0) parent.node.children.splice(after + 1, 0, node)
      else parent.node.children.push(node)
    } else {
      const after = p.afterId ? d.nodes.findIndex((c) => c && c.id === p.afterId) : -1
      if (after >= 0) d.nodes.splice(after + 1, 0, node)
      else d.nodes.push(node)
    }
    return { ok: true, changed: true, nodeId: node.id, node, doc: d }
  }

  if (action === 'updateNode') {
    const loc = locate(d, p.nodeId)
    if (!loc) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
    const node = loc.node
    const patch = p.patch && typeof p.patch === 'object' ? p.patch : {}
    const attrs = ensureAttrs(node)
    const wantsUnlock = patch.locked === false && Object.keys(patch).every((k) => k === 'locked')
    if (node.locked && !wantsUnlock) return { ok: false, error: 'node-locked', message: '该节点已锁定，解锁后才能修改' }
    let changed = false
    if (patch.text !== undefined) {
      const t = String(patch.text).trim().slice(0, 300)
      if (t && t !== node.text) { node.text = t; changed = true }
    }
    if (patch.mastery !== undefined) {
      const m = patch.mastery === null || patch.mastery === '' ? null : String(patch.mastery)
      if (m !== null && !schema.MASTERY.includes(m)) return { ok: false, error: 'invalid-mastery', message: '掌握度取值无效' }
      if (node.mastery !== m) { node.mastery = m; changed = true }
    }
    if (patch.note !== undefined) {
      const v = String(patch.note).slice(0, 4000)
      if (node.note !== v) { node.note = v; changed = true }
    }
    if (patch.tags !== undefined && Array.isArray(patch.tags)) {
      node.tags = patch.tags.map((t) => String(t)).slice(0, 20); changed = true
    }
    if (patch.origin !== undefined) {
      const o = provenance.normalizeOrigin(patch.origin)
      if (node.origin !== o) { node.origin = o; changed = true }
    }
    if (patch.locked !== undefined) {
      node.locked = Boolean(patch.locked); changed = true
    }
    for (const k of ['keyPoint', 'difficulty', 'frequency', 'collapsed', 'color', 'icon', 'examTag']) {
      if (patch[k] !== undefined) {
        if (k === 'collapsed') { attrs.collapsed = Boolean(patch[k]); changed = true }
        else if (k === 'keyPoint') { attrs.keyPoint = Boolean(patch[k]); changed = true }
        else if (k === 'color' || k === 'icon') {
          const v = String(patch[k] || '').slice(0, 24)
          if (v && !/^[#A-Za-z0-9_-]+$/.test(v)) return { ok: false, error: 'invalid-attr', message: `${k} 取值无效` }
          attrs[k] = v; changed = true
        } else {
          attrs[k] = String(patch[k] || '').slice(0, 40); changed = true
        }
      }
    }
    return { ok: true, changed, node, doc: d }
  }

  if (action === 'removeNode') {
    const loc = locate(d, p.nodeId)
    if (!loc) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
    if (subtreeLocked(loc.node)) return { ok: false, error: 'node-locked', message: '该节点或其子节点已锁定，解锁后才能删除' }
    loc.arr.splice(loc.index, 1)
    cleanLinks(d)
    return { ok: true, changed: true, removedId: loc.node.id, doc: d }
  }

  if (action === 'moveNode') {
    const loc = locate(d, p.nodeId)
    if (!loc) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
    if (loc.node.locked) return { ok: false, error: 'node-locked', message: '该节点已锁定，解锁后才能移动' }
    if (p.dir === 'up' || p.dir === 'down') {
      const j = p.dir === 'up' ? loc.index - 1 : loc.index + 1
      if (j < 0 || j >= loc.arr.length) return { ok: true, changed: false, doc: d }
      const tmp = loc.arr[loc.index]; loc.arr[loc.index] = loc.arr[j]; loc.arr[j] = tmp
      return { ok: true, changed: true, doc: d }
    }
    const targetId = String(p.targetId || '')
    if (!targetId) return { ok: false, error: 'target-required', message: '请指定移动目标' }
    if (targetId === loc.node.id || isDescendant(loc.node, targetId)) return { ok: false, error: 'move-cycle', message: '不能把节点移动到它自己或它的子节点下' }
    const target = locate(d, targetId)
    if (!target) return { ok: false, error: 'target-not-found', message: '找不到目标节点' }
    if (target.node.locked) return { ok: false, error: 'node-locked', message: '目标节点已锁定' }
    // 先摘除
    loc.arr.splice(loc.index, 1)
    const pos = String(p.position || 'child')
    if (pos === 'before' || pos === 'after') {
      const tloc = locate(d, targetId)
      if (!tloc) { loc.arr.splice(loc.index, 0, loc.node); return { ok: false, error: 'target-not-found', message: '找不到目标节点' } }
      tloc.arr.splice(tloc.index + (pos === 'after' ? 1 : 0), 0, loc.node)
    } else {
      const tloc = locate(d, targetId)
      if (!tloc) { loc.arr.splice(loc.index, 0, loc.node); return { ok: false, error: 'target-not-found', message: '找不到目标节点' } }
      if (!Array.isArray(tloc.node.children)) tloc.node.children = []
      tloc.node.children.push(loc.node)
    }
    return { ok: true, changed: true, nodeId: loc.node.id, doc: d }
  }

  if (action === 'mergeNodes') {
    const src = locate(d, p.sourceId)
    const tgt = locate(d, p.targetId)
    if (!src || !tgt) return { ok: false, error: 'node-not-found', message: '找不到要合并的节点' }
    if (src.node.id === tgt.node.id) return { ok: false, error: 'same-node', message: '不能把节点合并到自身' }
    if (subtreeLocked(src.node) || tgt.node.locked) return { ok: false, error: 'node-locked', message: '锁定节点不能参与合并' }
    if (isDescendant(src.node, tgt.node.id)) return { ok: false, error: 'merge-cycle', message: '不能把父节点合并进它的子节点' }
    const tattrs = ensureAttrs(tgt.node)
    const sattrs = src.node.attrs || {}
    if (!Array.isArray(tgt.node.children)) tgt.node.children = []
    for (const c of Array.isArray(src.node.children) ? src.node.children : []) tgt.node.children.push(c)
    if (src.node.note) tgt.node.note = [tgt.node.note, src.node.note].filter(Boolean).join('\n').slice(0, 4000)
    tgt.node.tags = Array.from(new Set([...(tgt.node.tags || []), ...(src.node.tags || [])])).slice(0, 20)
    if (!tgt.node.mastery && src.node.mastery) tgt.node.mastery = src.node.mastery
    if (!tattrs.keyPoint && sattrs.keyPoint) tattrs.keyPoint = true
    const sid = src.node.id
    const tid = tgt.node.id
    src.arr.splice(src.index, 1)
    for (const l of d.links) {
      if (l.from === sid) l.from = tid
      if (l.to === sid) l.to = tid
    }
    cleanLinks(d)
    return { ok: true, changed: true, mergedInto: tid, removedId: sid, doc: d }
  }

  if (action === 'splitNode') {
    const loc = locate(d, p.nodeId)
    if (!loc) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
    if (loc.node.locked) return { ok: false, error: 'node-locked', message: '该节点已锁定，解锁后才能拆分' }
    const parts = (Array.isArray(p.parts) ? p.parts : []).map((x) => String(x || '').trim().slice(0, 120)).filter(Boolean)
    if (parts.length < 2) return { ok: false, error: 'invalid-parts', message: '拆分至少需要 2 个非空部分' }
    loc.node.text = parts[0]
    const created = []
    let at = loc.index
    for (const t of parts.slice(1)) {
      const nn = schema.normalizeNode({ text: t, origin: loc.node.origin, anchors: clone(loc.node.anchors || []), attrs: { splitFrom: loc.node.id } })
      loc.arr.splice(at + 1, 0, nn)
      at++
      created.push(nn.id)
    }
    return { ok: true, changed: true, nodeId: loc.node.id, created, doc: d }
  }

  if (action === 'addLink') {
    const from = String(p.from || p.fromId || '')
    const to = String(p.to || p.toId || '')
    if (!from || !to) return { ok: false, error: 'link-endpoints-required', message: '连线需要起点和终点节点' }
    if (from === to) return { ok: false, error: 'link-self', message: '不能把节点连到自己' }
    if (!locate(d, from) || !locate(d, to)) return { ok: false, error: 'node-not-found', message: '连线端点节点不存在' }
    if (d.links.some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))) {
      return { ok: true, changed: false, message: '这两个节点之间已有连线', doc: d }
    }
    const link = { id: schema.genId('lk'), from, to, label: String(p.label || '').slice(0, 120) }
    d.links.push(link)
    return { ok: true, changed: true, link, doc: d }
  }

  if (action === 'removeLink') {
    const id = String(p.linkId || p.id || '')
    const before = d.links.length
    d.links = d.links.filter((l) => l.id !== id)
    return { ok: true, changed: d.links.length !== before, doc: d }
  }

  if (action === 'collapse') {
    const loc = locate(d, p.nodeId)
    if (!loc) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
    const attrs = ensureAttrs(loc.node)
    attrs.collapsed = p.collapsed === undefined ? !attrs.collapsed : Boolean(p.collapsed)
    return { ok: true, changed: true, collapsed: attrs.collapsed, doc: d }
  }

  return { ok: false, error: 'unsupported-action', message: `不支持的导图编辑操作：${action || '（空）'}` }
}

// 按掌握度 / 重点 / 关键词 / 性质筛选（保留匹配节点的祖先路径）
function filterTree(doc, filter) {
  const f = filter && typeof filter === 'object' ? filter : {}
  const masteries = Array.isArray(f.mastery) ? f.mastery.filter((m) => schema.MASTERY.includes(m)) : (schema.MASTERY.includes(f.mastery) ? [f.mastery] : [])
  const q = provenance.normalizeForMatch(String(f.query || ''))
  const wantKey = f.keyPoint === true || f.keyPoint === '1' || f.keyPoint === 'true'
  const origin = f.origin && schema.ORIGINS.includes(f.origin) ? f.origin : ''
  const active = masteries.length > 0 || Boolean(q) || wantKey || Boolean(origin)
  let total = 0
  let matched = 0
  const prune = (nodes) => {
    const out = []
    for (const n of Array.isArray(nodes) ? nodes : []) {
      if (!n || typeof n !== 'object') continue
      total++
      const attrs = n.attrs && typeof n.attrs === 'object' ? n.attrs : {}
      let hit = true
      if (masteries.length) hit = hit && masteries.includes(n.mastery)
      if (wantKey) hit = hit && Boolean(attrs.keyPoint)
      if (origin) hit = hit && n.origin === origin
      if (q) {
        const hay = provenance.normalizeForMatch([n.text, n.note, ...(n.tags || [])].join(' '))
        hit = hit && hay.includes(q)
      }
      const kids = prune(n.children)
      if (hit || kids.length) {
        if (hit) matched++
        out.push({ ...n, children: kids })
      }
    }
    return out
  }
  const nodes = prune(doc && doc.nodes)
  return { ok: true, active, nodes, matched, total, hidden: total - matched }
}

// 隐藏折叠分支后的可见节点（用于渲染/交互）
function visibleNodes(doc) {
  const out = []
  const walkVisible = (nodes, depth, hiddenBy) => {
    for (const n of Array.isArray(nodes) ? nodes : []) {
      if (!n || typeof n !== 'object') continue
      out.push({ node: n, depth, hiddenBy })
      const collapsed = Boolean(n.attrs && n.attrs.collapsed)
      if (Array.isArray(n.children) && n.children.length) {
        if (collapsed) {
          for (const c of n.children) out.push({ node: c, depth: depth + 1, hiddenBy: n.id })
        } else walkVisible(n.children, depth + 1, hiddenBy)
      }
    }
  }
  walkVisible(doc && doc.nodes, 0, '')
  return out
}

// 学习属性热力：重点 / 考频 / 难度 / 测验次数 / 掌握度综合
function computeHeat(doc) {
  const nodes = []
  let keyPoints = 0
  const masteryCounts = { unlearned: 0, fuzzy: 0, mastered: 0, none: 0 }
  const difficultyCounts = { easy: 0, medium: 0, hard: 0, none: 0 }
  walk(doc && doc.nodes, (n) => {
    const attrs = n.attrs && typeof n.attrs === 'object' ? n.attrs : {}
    const quizCount = Array.isArray(attrs.quiz) ? attrs.quiz.length : 0
    const keyPoint = Boolean(attrs.keyPoint)
    if (keyPoint) keyPoints++
    const freq = String(attrs.frequency || '').toLowerCase()
    const diff = String(attrs.difficulty || '').toLowerCase()
    if (n.mastery && masteryCounts[n.mastery] !== undefined) masteryCounts[n.mastery]++
    else masteryCounts.none++
    if (['easy', 'medium', 'hard'].includes(diff)) difficultyCounts[diff]++
    else difficultyCounts.none++
    let score = 0
    if (keyPoint) score += 3
    if (freq === 'high' || freq === '高') score += 3
    else if (freq === 'medium' || freq === '中') score += 2
    else if (freq === 'low' || freq === '低') score += 1
    if (quizCount > 0) score += Math.min(3, quizCount + 1)
    if (n.mastery === 'unlearned') score += 2
    else if (n.mastery === 'fuzzy') score += 1
    const level = score >= 6 ? 'high' : (score >= 3 ? 'medium' : 'low')
    nodes.push({ id: n.id, text: n.text, score, level, keyPoint, mastery: n.mastery || null, difficulty: diff || '', frequency: freq || '', quizCount })
  })
  const levelCounts = { high: 0, medium: 0, low: 0 }
  for (const x of nodes) levelCounts[x.level]++
  return {
    ok: true,
    total: nodes.length,
    keyPoints,
    masteryCounts,
    difficultyCounts,
    levelCounts,
    nodes,
    hot: nodes.filter((x) => x.level === 'high').sort((a, b) => b.score - a.score).slice(0, 20),
  }
}

function normTitle(s) {
  return provenance.normalizeForMatch(String(s || '').replace(/^[\d一二三四五六七八九十]+[.、．)）\s]+/, '').replace(/^第[一二三四五六七八九十百\d]+[章节部分讲]\s*/, ''))
}

function bigrams(s) {
  const out = new Set()
  const t = String(s || '')
  for (let i = 0; i + 2 <= t.length; i++) out.add(t.slice(i, i + 2))
  return out
}

function similarity(a, b) {
  const na = normTitle(a)
  const nb = normTitle(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.includes(nb) || nb.includes(na)) return Math.min(1, 0.75 + Math.min(na.length, nb.length) / Math.max(na.length, nb.length) * 0.25)
  const A = bigrams(na)
  const B = bigrams(nb)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return (2 * inter) / (A.size + B.size)
}

// 解析教材目录 / 考试大纲文本为层级条目
function parseOutlineEntries(text) {
  const lines = String(text || '').split(/\r?\n/)
  const entries = []
  let lastLevel = 0
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    if (!rawLine || !rawLine.trim()) continue
    const indent = (rawLine.match(/^[\t ]*/) || [''])[0].replace(/\t/g, '  ').length
    let line = rawLine.trim()
    let level = 0
    const h = /^(#{1,6})\s+(.+)$/.exec(line)
    if (h) {
      level = h[1].length
      line = h[2].trim()
    } else {
      const num = /^(\d+(?:\.\d+)*)[.、．)）]?\s+(.+)$/.exec(line)
      if (num) {
        level = num[1].split('.').length
        line = num[2].trim()
      } else if (/^[一二三四五六七八九十]+[、.．]\s*/.test(line)) {
        level = 1
        line = line.replace(/^[一二三四五六七八九十]+[、.．]\s*/, '').trim()
      } else if (/^[（(][一二三四五六七八九十\d]+[）)]\s*/.test(line)) {
        level = 2
        line = line.replace(/^[（(][一二三四五六七八九十\d]+[）)]\s*/, '').trim()
      } else {
        level = lastLevel || 1
      }
      if (indent >= 2) level = Math.max(level, Math.floor(indent / 2) + 1)
      level = Math.min(6, Math.max(1, level))
    }
    line = line.replace(/^[-*•·]\s*/, '').trim()
    if (!line || line.length < 2) continue
    if (/^[-=]{3,}$/.test(line)) continue
    entries.push({ index: entries.length, title: line.slice(0, 120), level, raw: rawLine.trim().slice(0, 160) })
    lastLevel = level
  }
  return entries
}

// 多源缺口对齐：教材目录 / 大纲 / 电子书章节 vs 导图
function alignGaps(doc, outlineText, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const threshold = Math.max(0.2, Math.min(0.95, Number(o.threshold) || 0.5))
  const entries = parseOutlineEntries(outlineText)
  const nodes = []
  walk(doc && doc.nodes, (n, parent, i, depth) => {
    nodes.push({ id: n.id, text: n.text, depth, parentId: parent ? parent.id : '', childCount: Array.isArray(n.children) ? n.children.length : 0, hasNote: Boolean(String(n.note || '').trim()), mastery: n.mastery || null, node: n })
  })
  if (!entries.length) return { ok: false, error: 'outline-empty', message: '请先粘贴教材目录 / 考试大纲 / 电子书章节（每行一条）' }
  if (!nodes.length) return { ok: false, error: 'outline-nodes-empty', message: '导图为空，无法对齐' }
  // 每个条目找最佳节点
  const entryToNode = new Map()
  const nodeMatchedBy = new Map()
  for (const e of entries) {
    let best = null
    let bestSim = 0
    for (const n of nodes) {
      const s = similarity(e.title, n.text)
      if (s > bestSim) { bestSim = s; best = n }
    }
    if (best && bestSim >= threshold) {
      entryToNode.set(e.index, { nodeId: best.id, sim: Math.round(bestSim * 100) / 100 })
      if (!nodeMatchedBy.has(best.id)) nodeMatchedBy.set(best.id, [])
      nodeMatchedBy.get(best.id).push(e)
    }
  }
  const notExpanded = []
  const missingInMap = []
  const possibleOmission = []
  for (const e of entries) {
    const hit = entryToNode.get(e.index)
    if (!hit) {
      missingInMap.push({ category: '书里有课没讲', entry: e.title, level: e.level, index: e.index })
      continue
    }
    const n = nodes.find((x) => x.id === hit.nodeId)
    const hasChildEntry = entries.some((x) => x.index > e.index && x.level > e.level && !entries.slice(e.index + 1, x.index).some((m) => m.level <= e.level))
    if (n && n.childCount === 0 && !n.hasNote && (hasChildEntry || n.text.length <= 6)) {
      notExpanded.push({ category: '讲了没展开', nodeId: n.id, node: n.text, entry: e.title, sim: hit.sim })
    }
  }
  for (const n of nodes) {
    if (!nodeMatchedBy.has(n.id)) possibleOmission.push({ category: '疑似遗漏', nodeId: n.id, node: n.text, depth: n.depth })
  }
  const matchedNodes = nodeMatchedBy.size
  return {
    ok: true,
    totalEntries: entries.length,
    totalNodes: nodes.length,
    matchedEntries: entries.length - missingInMap.length,
    matchedNodes,
    coverage: Math.round(((entries.length - missingInMap.length) / entries.length) * 100) / 100,
    nodeCoverage: Math.round((matchedNodes / nodes.length) * 100) / 100,
    notExpanded,
    missingInMap,
    possibleOmission,
    categories: [
      { key: 'notExpanded', label: '讲了没展开', count: notExpanded.length },
      { key: 'missingInMap', label: '书里有课没讲', count: missingInMap.length },
      { key: 'possibleOmission', label: '疑似遗漏', count: possibleOmission.length },
    ],
    entries,
  }
}

// 两版导图 diff（节点新增/删除/修改/移动 + 连线 + 结构形态）
function flattenOutline(doc) {
  const out = []
  walk(doc && doc.nodes, (n, parent, i, depth) => {
    out.push({
      id: n.id,
      text: String(n.text || ''),
      origin: n.origin || '',
      mastery: n.mastery || null,
      note: String(n.note || ''),
      attrs: JSON.stringify(n.attrs || {}),
      parentId: parent ? parent.id : '',
      depth,
      index: i,
    })
  })
  return out
}

function diffOutline(docA, docB) {
  const a = flattenOutline(docA)
  const b = flattenOutline(docB)
  const mapA = new Map(a.map((x) => [x.id, x]))
  const mapB = new Map(b.map((x) => [x.id, x]))
  const added = []
  const removed = []
  const modified = []
  const moved = []
  for (const x of b) {
    const prev = mapA.get(x.id)
    if (!prev) { added.push({ id: x.id, text: x.text, depth: x.depth }); continue }
    const fields = []
    if (prev.text !== x.text) fields.push({ field: 'text', before: prev.text, after: x.text })
    if (prev.origin !== x.origin) fields.push({ field: 'origin', before: prev.origin, after: x.origin })
    if (prev.mastery !== x.mastery) fields.push({ field: 'mastery', before: prev.mastery, after: x.mastery })
    if (prev.note !== x.note) fields.push({ field: 'note', before: prev.note.slice(0, 80), after: x.note.slice(0, 80) })
    if (prev.attrs !== x.attrs) fields.push({ field: 'attrs', before: '…', after: '…' })
    if (fields.length) modified.push({ id: x.id, text: x.text, fields })
    if (prev.parentId !== x.parentId) moved.push({ id: x.id, text: x.text, kind: 'reparent', from: prev.parentId, to: x.parentId })
    else if (prev.index !== x.index) moved.push({ id: x.id, text: x.text, kind: 'reorder', from: prev.index, to: x.index })
  }
  for (const x of a) if (!mapB.has(x.id)) removed.push({ id: x.id, text: x.text, depth: x.depth })
  const linksA = Array.isArray(docA && docA.links) ? docA.links : []
  const linksB = Array.isArray(docB && docB.links) ? docB.links : []
  const linkKey = (l) => `${l.from}->${l.to}`
  const setA = new Set(linksA.map(linkKey))
  const setB = new Set(linksB.map(linkKey))
  const linksAdded = linksB.filter((l) => !setA.has(linkKey(l))).map((l) => ({ from: l.from, to: l.to, label: l.label || '' }))
  const linksRemoved = linksA.filter((l) => !setB.has(linkKey(l))).map((l) => ({ from: l.from, to: l.to, label: l.label || '' }))
  const layoutChanged = String((docA && docA.layout) || 'tree') !== String((docB && docB.layout) || 'tree')
  return {
    ok: true,
    added,
    removed,
    modified,
    moved,
    linksAdded,
    linksRemoved,
    layoutChanged,
    layoutBefore: String((docA && docA.layout) || 'tree'),
    layoutAfter: String((docB && docB.layout) || 'tree'),
    summary: {
      added: added.length,
      removed: removed.length,
      modified: modified.length,
      moved: moved.length,
      linksAdded: linksAdded.length,
      linksRemoved: linksRemoved.length,
      layoutChanged,
      totalBefore: a.length,
      totalAfter: b.length,
    },
  }
}

function xmlEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// OPML 2.0 导出（可导入 XMind / MindNode / Workflowy 等）
function renderOutlineOpml(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
  if (!nodes.length) return { ok: false, error: 'empty-outline', message: '导图为空，无法导出 OPML' }
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const lines = []
  lines.push('<?xml version="1.0" encoding="UTF-8"?>')
  if (!manual) lines.push(`<!-- AI-Generated: true; AI-Tool: StudyBuddy; AI-Label: ${xmlEsc(label)} -->`)
  lines.push('<opml version="2.0">')
  lines.push('  <head>')
  lines.push(`    <title>${xmlEsc(a.title || '知识导图')}</title>`)
  lines.push(`    <dateCreated>${new Date().toUTCString()}</dateCreated>`)
  lines.push(`    <ownerName>StudyBuddy</ownerName>`)
  lines.push('  </head>')
  lines.push('  <body>')
  const emit = (n, indent) => {
    const pad = '  '.repeat(indent)
    const attrs = n.attrs && typeof n.attrs === 'object' ? n.attrs : {}
    const extras = []
    if (n.mastery) extras.push(`_mastery="${xmlEsc(MASTERY_LABEL[n.mastery] || n.mastery)}"`)
    if (n.note) extras.push(`_note="${xmlEsc(String(n.note).slice(0, 500))}"`)
    if (attrs.keyPoint) extras.push('_keyPoint="true"')
    lines.push(`${pad}<outline text="${xmlEsc(n.text || '')}"${extras.length ? ' ' + extras.join(' ') : ''}>`)
    for (const c of Array.isArray(n.children) ? n.children : []) emit(c, indent + 1)
    lines.push(`${pad}</outline>`)
  }
  for (const n of nodes) emit(n, 2)
  lines.push('  </body>')
  lines.push('</opml>')
  return { ok: true, content: lines.join('\n') }
}

module.exports = {
  LAYOUTS,
  LAYOUT_LABEL,
  MASTERY_LABEL,
  clone,
  walk,
  locate,
  isDescendant,
  applyEdit,
  filterTree,
  visibleNodes,
  computeHeat,
  parseOutlineEntries,
  similarity,
  alignGaps,
  flattenOutline,
  diffOutline,
  renderOutlineOpml,
  xmlEsc,
}
