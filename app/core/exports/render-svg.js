'use strict'

// 知识导图 ArtifactDoc → SVG（M2b 导出 P0 + M4a 7 种结构形态）：纯矢量、零外部资源，含 AI 显式标识
const schema = require('../artifacts/schema')

function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function textWidth(text, fontSize) {
  let w = 0
  for (const ch of String(text || '')) w += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? fontSize : fontSize * 0.58
  return w
}

function wrapText(text, fontSize, maxWidth) {
  const lines = []
  for (const para of String(text || '').split(/\r?\n/)) {
    let cur = ''
    for (const ch of para) {
      if (textWidth(cur + ch, fontSize) > maxWidth && cur) { lines.push(cur); cur = ch } else cur += ch
    }
    if (cur) lines.push(cur)
  }
  return lines.length ? lines : ['']
}

function measure(node, fontSize, maxTextW, padX, minH) {
  const wrapped = wrapText(String(node.text || ''), fontSize, maxTextW)
  const w = Math.min(maxTextW + padX * 2, Math.max(70, Math.max(...wrapped.map((l) => textWidth(l, fontSize))) + padX * 2))
  const h = Math.max(minH || 34, wrapped.length * (fontSize + 6) + 14)
  return { w, h, wrapped }
}

function flattenNodes(nodes, parent, depth, out) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!n || typeof n !== 'object') continue
    out.push({ node: n, parent: parent || null, depth })
    flattenNodes(n.children, n, depth + 1, out)
  }
}

function layoutTree(nodes, fontSize, padX, nodeH, levelGap, rowGap, maxTextW) {
  let row = 0
  const placed = []
  const walk = (n, depth, parent) => {
    const kids = Array.isArray(n.children) ? n.children : []
    const m = measure(n, fontSize, maxTextW, padX, nodeH)
    const item = { node: n, depth, parent, y: 0, children: [], w: m.w, h: m.h, wrapped: m.wrapped }
    if (!kids.length) { item.y = row * (nodeH + rowGap); row++ }
    else {
      for (const k of kids) item.children.push(walk(k, depth + 1, n))
      const first = item.children[0].y
      const last = item.children[item.children.length - 1].y
      item.y = Math.round((first + last) / 2)
    }
    placed.push(item)
    return item
  }
  const roots = nodes.map((n) => walk(n, 0, null))
  for (const item of placed) {
    item.x = 40 + item.depth * levelGap
    item.y = 40 + item.y
  }
  return { placed, roots }
}

function layoutRadial(nodes, fontSize, padX, nodeH, maxTextW) {
  const placed = []
  let leaves = 0
  const count = (n) => {
    const k = Array.isArray(n.children) ? n.children : []
    if (!k.length) { leaves++; return 1 }
    let s = 0
    for (const c of k) s += count(c)
    return s
  }
  nodes.forEach(count)
  const total = Math.max(1, leaves)
  const cx0 = 0
  const cy0 = 0
  const place = (n, depth, parent, start, span) => {
    const m = measure(n, fontSize, maxTextW, padX, nodeH)
    const mid = start + span / 2
    const r = depth * 210
    const cx = cx0 + Math.cos(mid) * r
    const cy = cy0 + Math.sin(mid) * r
    const item = { node: n, depth, parent, x: cx - m.w / 2, y: cy - m.h / 2, w: m.w, h: m.h, wrapped: m.wrapped, cx, cy }
    placed.push(item)
    const kids = Array.isArray(n.children) ? n.children : []
    if (kids.length) {
      const per = span / kids.length
      kids.forEach((k, i) => place(k, depth + 1, n, start + i * per, per))
    }
    return item
  }
  const each = (Math.PI * 2) / Math.max(1, nodes.length)
  nodes.forEach((n, i) => place(n, 0, null, -Math.PI / 2 + i * each, each))
  return { placed, center: { cx: cx0, cy: cy0 } }
}

function layoutTimeline(nodes, fontSize, padX, nodeH, maxTextW) {
  const flat = []
  flattenNodes(nodes, null, 0, flat)
  const placed = []
  const byNode = new Map()
  const stepX = 190
  flat.forEach((e, i) => {
    const m = measure(e.node, fontSize, maxTextW, padX, nodeH)
    const up = i % 2 === 0
    const x = i * stepX
    const y = up ? -60 - m.h : 60
    const item = { node: e.node, depth: e.depth, parent: e.parent, x, y, w: m.w, h: m.h, wrapped: m.wrapped, axisX: x + m.w / 2 }
    placed.push(item)
    byNode.set(e.node, item)
  })
  const minX = 0
  const minY = Math.min(0, ...placed.map((p) => p.y)) - 40
  for (const p of placed) { p.x += 60 - minX; p.y += 40 - minY; p.axisX += 60 - minX }
  return { placed, byNode, axisY: 40 - minY, axisX1: 20, axisX2: 60 + flat.length * stepX + 40 }
}

function layoutFishbone(nodes, fontSize, padX, nodeH, maxTextW) {
  const placed = []
  let xCursor = 40
  const spineY = 0
  for (const root of nodes) {
    const rm = measure(root, fontSize, maxTextW, padX, nodeH)
    placed.push({ node: root, depth: 0, parent: null, x: xCursor, y: spineY - rm.h / 2, w: rm.w, h: rm.h, wrapped: rm.wrapped, head: true })
    const baseX = xCursor + rm.w + 50
    const kids = Array.isArray(root.children) ? root.children : []
    kids.forEach((c, ci) => {
      const up = ci % 2 === 0
      const cm = measure(c, fontSize, Math.min(maxTextW, 140), padX, nodeH)
      const cx = baseX + ci * 160
      const cy = up ? spineY - 120 : spineY + 120
      placed.push({ node: c, depth: 1, parent: root, x: cx, y: cy - cm.h / 2, w: cm.w, h: cm.h, wrapped: cm.wrapped, fish: true })
      const grands = Array.isArray(c.children) ? c.children : []
      grands.forEach((g, gi) => {
        const gm = measure(g, fontSize, Math.min(maxTextW, 120), padX, nodeH - 4)
        const gx = cx + 30
        const gy = up ? cy - 70 - gi * 48 : cy + 70 + gi * 48
        placed.push({ node: g, depth: 2, parent: c, x: gx, y: gy - gm.h / 2, w: gm.w, h: gm.h, wrapped: gm.wrapped, fish: true })
      })
    })
    xCursor = baseX + Math.max(1, kids.length) * 160 + 70
  }
  return { placed, spineY, spineX1: 20, spineX2: xCursor }
}

function layoutConcept(nodes, fontSize, padX, nodeH, maxTextW) {
  const placed = []
  const R = 270
  const place = (n, parent, depth, x, y) => {
    const m = measure(n, fontSize, maxTextW, padX, nodeH)
    placed.push({ node: n, depth, parent, x: x - m.w / 2, y: y - m.h / 2, w: m.w, h: m.h, wrapped: m.wrapped, cx: x, cy: y })
    const kids = Array.isArray(n.children) ? n.children : []
    kids.forEach((k, i) => {
      const a = (i / Math.max(1, kids.length)) * Math.PI * 2 + depth * 0.7 + x * 0.001
      const rr = R * Math.max(0.35, 0.62 - Math.min(0.25, depth * 0.08))
      place(k, n, depth + 1, x + Math.cos(a) * rr, y + Math.sin(a) * rr)
    })
  }
  nodes.forEach((r, ri) => {
    const ang = (ri / Math.max(1, nodes.length)) * Math.PI * 2
    place(r, null, 0, Math.cos(ang) * 120, Math.sin(ang) * 120)
  })
  return { placed }
}

function layoutMatrix(nodes, fontSize, padX, nodeH, maxTextW) {
  const flat = []
  flattenNodes(nodes, null, 0, flat)
  const cols = Math.max(2, Math.min(5, Math.ceil(Math.sqrt(flat.length))))
  const cellW = 220
  const cellH = 96
  const placed = flat.map((e, i) => {
    const m = measure(e.node, fontSize, cellW - 28, padX, nodeH)
    return { node: e.node, depth: e.depth, parent: e.parent, x: (i % cols) * cellW + 20, y: Math.floor(i / cols) * cellH + 20, w: cellW - 24, h: m.h, wrapped: m.wrapped }
  })
  return { placed, cols, cellW, cellH }
}

function layoutFlow(nodes, fontSize, padX, nodeH, maxTextW) {
  const flat = []
  flattenNodes(nodes, null, 0, flat)
  const layers = new Map()
  for (const e of flat) {
    if (!layers.has(e.depth)) layers.set(e.depth, [])
    layers.get(e.depth).push(e)
  }
  const colW = 200
  const rowH = 88
  const placed = []
  for (const [depth, arr] of layers) {
    const totalW = arr.length * colW
    const startX = -totalW / 2
    arr.forEach((e, i) => {
      const m = measure(e.node, fontSize, maxTextW, padX, nodeH)
      placed.push({ node: e.node, depth, parent: e.parent, x: startX + i * colW + (colW - m.w) / 2, y: depth * rowH + 40, w: m.w, h: m.h, wrapped: m.wrapped })
    })
  }
  const minX = Math.min(...placed.map((p) => p.x))
  for (const p of placed) p.x += 60 - minX
  return { placed }
}

function renderOutlineSvg(artifact, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
  if (!nodes.length) return { ok: false, error: 'empty-outline', message: '导图为空，无法导出 SVG' }
  const o = opts && typeof opts === 'object' ? opts : {}
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const fontSize = 14
  const padX = 12
  const nodeH = 34
  const levelGap = 220
  const rowGap = 14
  const maxTextW = 190
  const layout = schema.OUTLINE_LAYOUTS.includes(o.layout || doc.layout) ? (o.layout || doc.layout) : 'tree'
  const layoutLabel = { tree: '树形', radial: '放射', timeline: '时间轴', fishbone: '鱼骨', concept: '概念图', matrix: '对比矩阵', flow: '流程图' }[layout]

  let L
  if (layout === 'radial') L = layoutRadial(nodes, fontSize, padX, nodeH, maxTextW)
  else if (layout === 'timeline') L = layoutTimeline(nodes, fontSize, padX, nodeH, maxTextW)
  else if (layout === 'fishbone') L = layoutFishbone(nodes, fontSize, padX, nodeH, maxTextW)
  else if (layout === 'concept') L = layoutConcept(nodes, fontSize, padX, nodeH, maxTextW)
  else if (layout === 'matrix') L = layoutMatrix(nodes, fontSize, padX, nodeH, maxTextW)
  else if (layout === 'flow') L = layoutFlow(nodes, fontSize, padX, nodeH, maxTextW)
  else L = layoutTree(nodes, fontSize, padX, nodeH, levelGap, rowGap, maxTextW)
  const boxes = L.placed

  // 统一平移，保证最小边距
  const rawMinX = Math.min(...boxes.map((b) => b.x))
  const rawMinY = Math.min(...boxes.map((b) => b.y))
  const shiftX = 40 - rawMinX
  const shiftY = 40 - rawMinY
  for (const b of boxes) {
    b.x = Math.round(b.x + shiftX)
    b.y = Math.round(b.y + shiftY)
    if (b.cx !== undefined) { b.cx = Math.round(b.cx + shiftX); b.cy = Math.round(b.cy + shiftY) }
    if (b.axisX !== undefined) b.axisX = Math.round(b.axisX + shiftX)
    if (L.spineY !== undefined) { /* handled below */ }
  }
  if (L.spineY !== undefined) L.spineY = Math.round(L.spineY + shiftY)
  if (L.axisY !== undefined) { L.axisY = Math.round(L.axisY + shiftY); L.axisX1 += shiftX; L.axisX2 += shiftX }
  if (L.center) { L.center.cx += shiftX; L.center.cy += shiftY }

  const byNode = new Map(boxes.map((b) => [b.node, b]))
  const maxRight = boxes.reduce((m, b) => Math.max(m, b.x + b.w), 0)
  const maxBottom = boxes.reduce((m, b) => Math.max(m, b.y + b.h), 0)
  const W = Math.max(640, maxRight + 60)
  const H = Math.max(360, maxBottom + 90)
  const parts = []
  parts.push(`<?xml version="1.0" encoding="UTF-8"?>`)
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" data-layout="${esc(layout)}" role="img" aria-label="${esc(a.title || '知识导图')}">`)
  parts.push(`<title>${esc(a.title || '知识导图')}${manual ? '' : ' · AI 生成'}</title>`)
  parts.push(`<desc>${esc(label)} · StudyBuddy</desc>`)
  parts.push(manual ? `<metadata>ai-generated=false; generator=StudyBuddy; layout=${esc(layout)}</metadata>` : `<metadata>ai-generated=true; ai-tool=StudyBuddy; ai-label=${esc(label)}; layout=${esc(layout)}</metadata>`)
  parts.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`)
  // 背景轴（时间轴 / 鱼骨）
  if (layout === 'timeline' && L.axisY !== undefined) parts.push(`<line x1="${L.axisX1}" y1="${L.axisY}" x2="${L.axisX2}" y2="${L.axisY}" stroke="#94a3b8" stroke-width="2"/>`)
  if (layout === 'fishbone' && L.spineY !== undefined) parts.push(`<line x1="20" y1="${L.spineY}" x2="${Math.round((L.spineX2 || maxRight) + shiftX)}" y2="${L.spineY}" stroke="#94a3b8" stroke-width="3"/>`)
  // 父子连线
  for (const b of boxes) {
    const parent = b.parent
    if (!parent) continue
    const pb = byNode.get(parent)
    if (!pb) continue
    if (layout === 'radial' || layout === 'concept') {
      parts.push(`<path d="M${pb.cx} ${pb.cy} L${b.cx} ${b.cy}" fill="none" stroke="#9aa4b2" stroke-width="1.6"/>`)
    } else if (layout === 'timeline') {
      parts.push(`<path d="M${pb.axisX} ${L.axisY} L${b.axisX} ${L.axisY} L${b.axisX} ${b.y < L.axisY ? b.y + b.h : b.y}" fill="none" stroke="#9aa4b2" stroke-width="1.6"/>`)
    } else if (layout === 'fishbone') {
      const px = pb.x + pb.w / 2
      const py = pb.y + pb.h / 2
      const bx = b.x + b.w / 2
      const by = b.y + b.h / 2
      const sx = pb.head ? pb.x + pb.w : px
      const sy = pb.head ? pb.y + pb.h / 2 : py
      parts.push(`<path d="M${sx} ${sy} L${bx} ${by}" fill="none" stroke="#9aa4b2" stroke-width="1.6"/>`)
    } else if (layout === 'flow' || layout === 'matrix') {
      const x1 = pb.x + pb.w / 2
      const y1 = pb.y + pb.h
      const x2 = b.x + b.w / 2
      const y2 = b.y
      parts.push(`<path d="M${x1} ${y1} L${x2} ${y2}" fill="none" stroke="#9aa4b2" stroke-width="1.6"/>`)
    } else {
      const mx = Math.round((pb.x + pb.w + b.x) / 2)
      parts.push(`<path d="M${pb.x + pb.w} ${pb.y + pb.h / 2} C${mx} ${pb.y + pb.h / 2} ${mx} ${b.y + b.h / 2} ${b.x} ${b.y + b.h / 2}" fill="none" stroke="#9aa4b2" stroke-width="1.6"/>`)
    }
  }
  // 跨分支连线
  const links = Array.isArray(doc.links) ? doc.links : []
  const nodeById = new Map()
  const indexNodes = (arr) => { for (const n of Array.isArray(arr) ? arr : []) { if (!n) continue; nodeById.set(n.id, n); indexNodes(n.children) } }
  indexNodes(nodes)
  for (const l of links) {
    const na = nodeById.get(l.from)
    const nb = nodeById.get(l.to)
    if (!na || !nb) continue
    const a1 = byNode.get(na)
    const b1 = byNode.get(nb)
    if (!a1 || !b1) continue
    const x1 = a1.cx !== undefined ? a1.cx : a1.x + a1.w / 2
    const y1 = a1.cy !== undefined ? a1.cy : a1.y + a1.h / 2
    const x2 = b1.cx !== undefined ? b1.cx : b1.x + b1.w / 2
    const y2 = b1.cy !== undefined ? b1.cy : b1.y + b1.h / 2
    parts.push(`<path d="M${x1} ${y1} Q${Math.round((x1 + x2) / 2)} ${Math.round(Math.min(y1, y2) - 50)} ${x2} ${y2}" fill="none" stroke="#7c3aed" stroke-width="1.6" stroke-dasharray="5 4"/>`)
  }
  // 节点
  for (const b of boxes) {
    const isRoot = b.depth === 0
    const attrs = b.node.attrs && typeof b.node.attrs === 'object' ? b.node.attrs : {}
    const fill = isRoot ? '#4d6bfe' : (attrs.color || '#f3f5f8')
    const stroke = isRoot ? '#3b55d9' : '#cfd6e0'
    const color = isRoot && !attrs.color ? '#ffffff' : '#1f2328'
    parts.push(`<g data-node-id="${esc(b.node.id || '')}" data-origin="${esc(b.node.origin || 'source')}">`)
    parts.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="8" fill="${esc(fill)}" stroke="${stroke}" stroke-width="1.2"/>`)
    b.wrapped.forEach((line, i) => {
      const ty = b.y + 20 + i * (fontSize + 6)
      parts.push(`<text x="${b.x + 12}" y="${ty}" font-family="system-ui, 'Microsoft YaHei', sans-serif" font-size="${fontSize}" fill="${color}">${esc(line)}</text>`)
    })
    if (attrs.keyPoint) parts.push(`<text x="${b.x + b.w - 14}" y="${b.y + 14}" font-family="system-ui, sans-serif" font-size="11" fill="#b54708">★</text>`)
    parts.push('</g>')
  }
  parts.push(`<text x="40" y="${H - 22}" font-family="system-ui, 'Microsoft YaHei', sans-serif" font-size="11" fill="#66707a">${manual ? 'StudyBuddy' : esc(label)} · StudyBuddy · 结构形态：${esc(layoutLabel)}</text>`)
  parts.push('</svg>')
  return { ok: true, svg: parts.join('\n'), width: W, height: H, layout, layoutLabel }
}

module.exports = { renderOutlineSvg, esc }
