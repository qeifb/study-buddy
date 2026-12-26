'use strict'

// 交互式知识导图 HTML（M4a / 计划 2.1 P1）：离线单文件、内联脚本零网络、零外链
// 支持 7 种结构形态 / 分支折叠 / 搜索 / 迷你地图 / 快捷键 / 缩放拖拽 / 撤销重做 / 自动保存 / 溯源浮层
const schema = require('../artifacts/schema')

function escHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function appVersion() {
  try {
    const pkg = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch { return '' }
}

function renderOutlineInteractiveHtml(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
  const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
  if (!nodes.length) return { ok: false, error: 'empty-outline', message: '导图为空，无法导出交互 HTML' }
  const manual = Boolean(a.meta && a.meta.aiGenerated === false)
  const label = manual ? '手动创建' : String((a.meta && a.meta.aiLabel) || schema.AI_LABEL)
  const ver = appVersion()
  const nowIso = new Date().toISOString()
  const layout = schema.OUTLINE_LAYOUTS.includes(doc.layout) ? doc.layout : 'tree'
  const payload = {
    title: String(a.title || '知识导图'),
    module: 'outline',
    artifactId: String(a.artifactId || ''),
    version: Number((a.versionMeta && a.versionMeta.version) || 1),
    layout,
    nodes,
    links: Array.isArray(doc.links) ? doc.links : [],
    label,
  }
  const json = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const title = escHtml(payload.title)
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="ai-generated" content="${manual ? 'false' : 'true'}">
${manual ? '' : `<meta name="ai-tool" content="StudyBuddy">
<meta name="ai-version" content="${escHtml(ver)}">
<meta name="ai-generated-at" content="${escHtml(nowIso)}">
<meta name="ai-label" content="${escHtml(label)}">`}
<title>${title} · 交互式知识导图${manual ? '' : '（AI 生成）'}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:system-ui,"Microsoft YaHei","PingFang SC",sans-serif;background:#f6f8fb;color:#1f2328}
#app{display:flex;flex-direction:column;height:100%}
#bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px 10px;background:#fff;border-bottom:1px solid #d9e0ea}
#bar button,#bar select,#bar input{font:inherit;font-size:13px;padding:4px 8px;border:1px solid #cfd6e0;border-radius:6px;background:#fff;color:#1f2328}
#bar button{cursor:pointer}#bar button:hover{background:#eef2ff}
#bar input{width:180px}#bar .sp{flex:1}
#stage{position:relative;flex:1;overflow:hidden}
#canvas{width:100%;height:100%;display:block;cursor:grab;background:#f6f8fb}
#canvas.drag{cursor:grabbing}
#minimap{position:absolute;right:12px;bottom:40px;width:180px;height:120px;background:rgba(255,255,255,.92);border:1px solid #cfd6e0;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.08)}
#minimap svg{width:100%;height:100%;display:block;cursor:pointer}
#foot{padding:6px 12px;font-size:12px;color:#5b6570;background:#fff;border-top:1px solid #d9e0ea;display:flex;justify-content:space-between;gap:12px}
#pop{position:absolute;max-width:360px;background:#fff;border:1px solid #cfd6e0;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.16);padding:10px 12px;font-size:13px;line-height:1.5;display:none;z-index:5}
#pop .t{font-weight:700;margin-bottom:4px}#pop .q{color:#5b6570;background:#f6f8fb;border-radius:6px;padding:4px 6px;margin-top:4px}
#pop .bad{color:#b42318}#pop .ok{color:#067647}#pop .close{float:right;cursor:pointer;border:0;background:none;font-size:15px}
.node{cursor:pointer}.node rect{stroke-width:1.3}.node text{pointer-events:none;user-select:none}
.node.hit rect{stroke:#f59e0b;stroke-width:3}.node.cur rect{stroke:#2563eb;stroke-width:3}
.hidden-branch{opacity:.25;stroke-dasharray:4 3}
#hint{font-size:12px;color:#66707a;padding:0 10px}
</style>
</head>
<body>
<div id="app">
  <div id="bar">
    <strong id="doc-title">${title}</strong>
    <select id="layout-sel" aria-label="结构形态">
      <option value="tree">树形</option><option value="radial">放射</option><option value="timeline">时间轴</option>
      <option value="fishbone">鱼骨</option><option value="concept">概念图</option><option value="matrix">对比矩阵</option><option value="flow">流程图</option>
    </select>
    <input id="search" type="search" placeholder="搜索节点（Ctrl+F）" aria-label="搜索节点">
    <button id="btn-prev" type="button">上一个</button>
    <button id="btn-next" type="button">下一个</button>
    <button id="btn-expand" type="button">全部展开</button>
    <button id="btn-collapse" type="button">全部折叠</button>
    <button id="btn-undo" type="button">撤销</button>
    <button id="btn-redo" type="button">重做</button>
    <button id="btn-zoom-in" type="button">＋</button>
    <button id="btn-zoom-out" type="button">－</button>
    <button id="btn-fit" type="button">适应窗口</button>
    <span class="sp"></span>
    <span id="hint">快捷键：Ctrl+F 搜索 · 方向键平移 · +/- 缩放 · 0 复位 · Ctrl+Z/Y 撤销重做</span>
  </div>
  <div id="stage">
    <svg id="canvas" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${title} 知识导图"><g id="viewport"><g id="link-layer"></g><g id="node-layer"></g></g></svg>
    <div id="minimap" aria-label="迷你地图"><svg id="minimap-svg" viewBox="0 0 180 120" preserveAspectRatio="xMidYMid meet"></svg></div>
    <div id="pop" role="dialog" aria-label="节点详情"></div>
  </div>
  <div id="foot"><span>${manual ? 'StudyBuddy' : escHtml(label)} · StudyBuddy v${escHtml(ver)} · 交互式 HTML（离线单文件）</span><span id="status"></span></div>
</div>
<script>
(function(){
'use strict';
var NS = 'http' + ':' + '//www.w3.org/2000/svg';
var DATA = ${json};
var STORE_KEY = 'sb-outline-' + (DATA.artifactId || 'x');
var canvas = document.getElementById('canvas');
var viewport = document.getElementById('viewport');
var linkLayer = document.getElementById('link-layer');
var nodeLayer = document.getElementById('node-layer');
var pop = document.getElementById('pop');
var statusEl = document.getElementById('status');
var searchIn = document.getElementById('search');
var layoutSel = document.getElementById('layout-sel');
layoutSel.value = DATA.layout || 'tree';
var state = { layout: DATA.layout || 'tree', collapsed: {}, query: '', matches: [], matchIndex: -1, tx: 0, ty: 0, k: 1, focusId: '' };
var history = []; var future = [];
function clone(o){ return JSON.parse(JSON.stringify(o)); }
function snapshot(){ return { collapsed: clone(state.collapsed), layout: state.layout }; }
function pushHistory(){ history.push(snapshot()); if (history.length > 50) history.shift(); future.length = 0; }
function restore(s){ state.collapsed = clone(s.collapsed); state.layout = s.layout; layoutSel.value = state.layout; render(); }
function setStatus(t){ statusEl.textContent = t; }
function textW(t, fs){ var w = 0; for (var i = 0; i < t.length; i++){ w += /[\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFF00-\\uFFEF]/.test(t[i]) ? fs : fs * 0.58; } return w; }
function wrap(t, fs, maxW){ var lines = []; var cur = ''; for (var i = 0; i < t.length; i++){ var ch = t[i]; if (textW(cur + ch, fs) > maxW && cur){ lines.push(cur); cur = ch; } else cur += ch; } if (cur || !lines.length) lines.push(cur); return lines; }
function walk(nodes, fn, parent, depth, hiddenBy){ (nodes || []).forEach(function(n, i){ if (!n) return; var hid = hiddenBy || ''; fn(n, parent, i, depth, hid); if (n.children && n.children.length){ var c = !!(n.attrs && n.attrs.collapsed); walk(n.children, fn, n, depth + 1, c ? n.id : hid); } }); }
function flatten(){ var out = []; walk(DATA.nodes, function(n, p, i, d, hid){ out.push({ node: n, parent: p, index: i, depth: d, hiddenBy: hid }); }); return out; }

// ---- 7 种结构形态布局（返回 id -> {x,y,w,h,lines,depth,parentId}） ----
function layoutTree(){
  var fs = 14, maxW = 190, pad = 12, nodeH = 32, gapX = 210, gapY = 14, row = 0, map = {};
  function measure(n){ var lines = wrap(String(n.text || ''), fs, maxW); var w = Math.min(maxW + pad * 2, Math.max(70, Math.max.apply(null, lines.map(function(l){ return textW(l, fs); })) + pad * 2)); var h = Math.max(nodeH, lines.length * (fs + 6) + 14); return { w: w, h: h, lines: lines }; }
  function place(n, depth, parentId){
    var m = measure(n); var kids = (n.children || []);
    var item = { x: depth * gapX, y: 0, w: m.w, h: m.h, lines: m.lines, depth: depth, parentId: parentId || '' };
    map[n.id] = item;
    if (!kids.length){ item.y = row * (nodeH + gapY); row++; }
    else { var ys = []; kids.forEach(function(k){ var c = place(k, depth + 1, n.id); ys.push(c.y); }); item.y = Math.round((ys[0] + ys[ys.length - 1]) / 2); }
    return item;
  }
  (DATA.nodes || []).forEach(function(n){ place(n, 0, ''); });
  return { map: map, fs: fs };
}
function layoutRadial(){
  var fs = 13, maxW = 130, pad = 10, map = {}; var leaves = 0;
  function count(n){ var k = (n.children || []); if (!k.length){ leaves++; return 1; } var s = 0; k.forEach(function(c){ s += count(c); }); return s; }
  (DATA.nodes || []).forEach(function(n){ count(n); });
  var total = Math.max(1, leaves); var a0 = -Math.PI / 2; var cursor = 0;
  function measure(n){ var lines = wrap(String(n.text || ''), fs, maxW); var w = Math.min(maxW + pad * 2, Math.max(64, Math.max.apply(null, lines.map(function(l){ return textW(l, fs); })) + pad * 2)); return { w: w, h: Math.max(28, lines.length * (fs + 6) + 12), lines: lines }; }
  function place(n, depth, parentId, start, span){
    var m = measure(n); var mid = start + span / 2; var r = depth * 190;
    var x = Math.cos(mid) * r, y = Math.sin(mid) * r;
    map[n.id] = { x: x - m.w / 2, y: y - m.h / 2, w: m.w, h: m.h, lines: m.lines, depth: depth, parentId: parentId || '', cx: x, cy: y };
    var kids = n.children || [];
    if (kids.length){ var per = span / kids.length; kids.forEach(function(k, i){ place(k, depth + 1, n.id, start + i * per, per); }); }
  }
  var roots = DATA.nodes || []; var each = (Math.PI * 2) / Math.max(1, roots.length);
  roots.forEach(function(n, i){ place(n, 0, '', a0 + i * each, each); });
  return { map: map, fs: fs, radial: true };
}
function layoutTimeline(){
  var fs = 13, map = {}; var list = flatten(); var axisY = 0; var stepX = 190;
  list.forEach(function(e, i){
    var lines = wrap(String(e.node.text || ''), fs, 160); var w = Math.min(180, Math.max(64, Math.max.apply(null, lines.map(function(l){ return textW(l, fs); })) + 20)); var h = Math.max(30, lines.length * (fs + 6) + 12);
    var up = i % 2 === 0; var x = i * stepX; var y = up ? -70 - h : 70;
    map[e.node.id] = { x: x, y: y, w: w, h: h, lines: lines, depth: e.depth, parentId: e.parent ? e.parent.id : '', axisY: axisY, timeline: true, anchorX: x + w / 2, order: i };
  });
  return { map: map, fs: fs, timeline: true };
}
function layoutFishbone(){
  var fs = 13, map = {}; var roots = DATA.nodes || []; var spineY = 0; var xCursor = 0;
  roots.forEach(function(root, ri){
    var rl = wrap(String(root.text || ''), fs, 180); var rw = Math.min(200, Math.max(80, Math.max.apply(null, rl.map(function(l){ return textW(l, fs); })) + 20)); var rh = Math.max(32, rl.length * (fs + 6) + 14);
    map[root.id] = { x: xCursor, y: spineY - rh / 2, w: rw, h: rh, lines: rl, depth: 0, parentId: '', fish: true, head: true };
    var baseX = xCursor + rw + 60;
    (root.children || []).forEach(function(c, ci){
      var up = ci % 2 === 0; var cx = baseX + ci * 150; var cy = up ? spineY - 120 : spineY + 120;
      var cl = wrap(String(c.text || ''), fs, 120); var cw = Math.min(140, Math.max(60, Math.max.apply(null, cl.map(function(l){ return textW(l, fs); })) + 18)); var ch = Math.max(28, cl.length * (fs + 6) + 12);
      map[c.id] = { x: cx, y: cy - ch / 2, w: cw, h: ch, lines: cl, depth: 1, parentId: root.id, fish: true };
      (c.children || []).forEach(function(g, gi){
        var gl = wrap(String(g.text || ''), fs, 110); var gw = Math.min(130, Math.max(56, Math.max.apply(null, gl.map(function(l){ return textW(l, fs); })) + 16)); var gh = Math.max(26, gl.length * (fs + 6) + 10);
        var gx = cx + 40; var gy = up ? cy - 64 - gi * 46 : cy + 64 + gi * 46;
        map[g.id] = { x: gx, y: gy - gh / 2, w: gw, h: gh, lines: gl, depth: 2, parentId: c.id, fish: true };
      });
    });
    xCursor = baseX + Math.max(1, (root.children || []).length) * 150 + 80;
  });
  return { map: map, fs: fs, fish: true };
}
function layoutConcept(){
  var fs = 13, map = {}; var roots = DATA.nodes || []; var R = 260;
  roots.forEach(function(r, ri){
    var ang = (ri / Math.max(1, roots.length)) * Math.PI * 2;
    place(r, Math.cos(ang) * 120, Math.sin(ang) * 120, 0);
  });
  function place(n, x, y, depth){
    var lines = wrap(String(n.text || ''), fs, 150); var w = Math.min(170, Math.max(64, Math.max.apply(null, lines.map(function(l){ return textW(l, fs); })) + 20)); var h = Math.max(30, lines.length * (fs + 6) + 12);
    map[n.id] = { x: x - w / 2, y: y - h / 2, w: w, h: h, lines: lines, depth: depth, parentId: '', cx: x, cy: y };
    var kids = n.children || [];
    kids.forEach(function(k, i){
      var a = (i / Math.max(1, kids.length)) * Math.PI * 2 + depth * 0.7 + (x * 0.001);
      place(k, x + Math.cos(a) * R * (0.62 - Math.min(0.25, depth * 0.08)), y + Math.sin(a) * R * (0.62 - Math.min(0.25, depth * 0.08)), depth + 1);
      map[k.id].parentId = n.id;
    });
  }
  // fix parentIds
  walk(DATA.nodes, function(n, p){ if (p && map[n.id]) map[n.id].parentId = p.id; });
  return { map: map, fs: fs, concept: true };
}
function layoutMatrix(){
  var fs = 13, map = {}; var list = flatten(); var cols = Math.max(2, Math.min(5, Math.ceil(Math.sqrt(list.length))));
  var cellW = 210, cellH = 92;
  list.forEach(function(e, i){
    var r = Math.floor(i / cols), c = i % cols;
    var lines = wrap(String(e.node.text || ''), fs, cellW - 28); var w = cellW - 20; var h = Math.max(36, lines.length * (fs + 6) + 16);
    map[e.node.id] = { x: c * cellW + 20, y: r * cellH + 20, w: w, h: h, lines: lines, depth: e.depth, parentId: e.parent ? e.parent.id : '', matrix: true, row: r, col: c };
  });
  return { map: map, fs: fs, matrix: true };
}
function layoutFlow(){
  var fs = 13, map = {}; var layers = {};
  walk(DATA.nodes, function(n, p, i, d){ if (!layers[d]) layers[d] = []; layers[d].push({ node: n, parent: p, index: i }); });
  var maxPer = 1; Object.keys(layers).forEach(function(d){ maxPer = Math.max(maxPer, layers[d].length); });
  var colW = 190, rowH = 78;
  Object.keys(layers).forEach(function(d){
    var arr = layers[Number(d)]; var totalW = arr.length * colW; var startX = -totalW / 2;
    arr.forEach(function(e, i){
      var lines = wrap(String(e.node.text || ''), fs, 150); var w = Math.min(170, Math.max(64, Math.max.apply(null, lines.map(function(l){ return textW(l, fs); })) + 20)); var h = Math.max(32, lines.length * (fs + 6) + 14);
      map[e.node.id] = { x: startX + i * colW + (colW - w) / 2, y: Number(d) * rowH + 40, w: w, h: h, lines: lines, depth: Number(d), parentId: e.parent ? e.parent.id : '', flow: true };
    });
  });
  return { map: map, fs: fs, flow: true };
}
function computeLayout(){
  if (state.layout === 'radial') return layoutRadial();
  if (state.layout === 'timeline') return layoutTimeline();
  if (state.layout === 'fishbone') return layoutFishbone();
  if (state.layout === 'concept') return layoutConcept();
  if (state.layout === 'matrix') return layoutMatrix();
  if (state.layout === 'flow') return layoutFlow();
  return layoutTree();
}

var current = null;
var virtualTimer = 0;
function scheduleVirtual(){ if (!state.virtual) return; clearTimeout(virtualTimer); virtualTimer = setTimeout(function(){ render(); }, 60); }
function svgEl(tag, attrs){ var el = document.createElementNS(NS, tag); for (var k in attrs) el.setAttribute(k, attrs[k]); return el; }
function applyTransform(){ viewport.setAttribute('transform', 'translate(' + state.tx + ',' + state.ty + ') scale(' + state.k + ')'); }
function render(){
  var L = computeLayout(); var map = L.map; var fs = L.fs;
  current = { L: L, map: map };
  linkLayer.textContent = ''; nodeLayer.textContent = '';
  var q = state.query.trim().toLowerCase();
  state.matches = [];
  walk(DATA.nodes, function(n){ if (q && String(n.text || '').toLowerCase().indexOf(q) >= 0) state.matches.push(n.id); });
  if (state.matchIndex >= state.matches.length) state.matchIndex = -1;
  // 连线（父子）
  walk(DATA.nodes, function(n){
    var a = map[n.id]; if (!a) return;
    (n.children || []).forEach(function(c){
      var b = map[c.id]; if (!b) return;
      var x1, y1, x2, y2;
      if (L.timeline){ x1 = a.anchorX; y1 = 0; x2 = b.anchorX; y2 = 0; }
      else if (a.cx !== undefined && b.cx !== undefined){ x1 = a.cx; y1 = a.cy; x2 = b.cx; y2 = b.cy; }
      else if (L.fish){ x1 = a.x + a.w / 2; y1 = a.y + a.h / 2; x2 = b.x + b.w / 2; y2 = b.y + b.h / 2; }
      else if (L.flow || L.matrix){ x1 = a.x + a.w / 2; y1 = a.y + a.h; x2 = b.x + b.w / 2; y2 = b.y; }
      else { x1 = a.x + a.w; y1 = a.y + a.h / 2; x2 = b.x; y2 = b.y + b.h / 2; }
      var path = svgEl('path', { d: 'M' + x1 + ' ' + y1 + ' L' + x2 + ' ' + y2, fill: 'none', stroke: b.hiddenBy ? '#d0d5dd' : '#9aa4b2', 'stroke-width': 1.5 });
      if (b.hiddenBy) path.setAttribute('class', 'hidden-branch');
      linkLayer.appendChild(path);
    });
  });
  // 跨分支连线
  (DATA.links || []).forEach(function(l){
    var a = map[l.from]; var b = map[l.to]; if (!a || !b) return;
    var x1 = (a.cx !== undefined ? a.cx : a.x + a.w / 2), y1 = (a.cy !== undefined ? a.cy : a.y + a.h / 2);
    var x2 = (b.cx !== undefined ? b.cx : b.x + b.w / 2), y2 = (b.cy !== undefined ? b.cy : b.y + b.h / 2);
    var path = svgEl('path', { d: 'M' + x1 + ' ' + y1 + ' Q ' + ((x1 + x2) / 2) + ' ' + (Math.min(y1, y2) - 50) + ' ' + x2 + ' ' + y2, fill: 'none', stroke: '#7c3aed', 'stroke-width': 1.6, 'stroke-dasharray': '5 4' });
    linkLayer.appendChild(path);
  });
  if (L.timeline){ var axis = svgEl('line', { x1: -30, y1: 0, x2: (flatten().length + 1) * 190, y2: 0, stroke: '#94a3b8', 'stroke-width': 2 }); linkLayer.appendChild(axis); }
  if (L.fish){ var spine = svgEl('line', { x1: 0, y1: 0, x2: 2200, y2: 0, stroke: '#94a3b8', 'stroke-width': 3 }); linkLayer.appendChild(spine); }
  // 节点（大图虚拟化：节点总数 > 120 时仅创建视口内节点 DOM）
  var totalAll = flatten().length;
  state.virtual = totalAll > 120;
  state.totalNodes = totalAll;
  var vsw = canvas.clientWidth || 900, vsh = canvas.clientHeight || 600, vpad = 160;
  var vx0 = (-state.tx) / state.k - vpad, vx1 = (vsw - state.tx) / state.k + vpad;
  var vy0 = (-state.ty) / state.k - vpad, vy1 = (vsh - state.ty) / state.k + vpad;
  var renderedCount = 0;
  walk(DATA.nodes, function(n){
    var b = map[n.id]; if (!b) return;
    if (state.virtual && (b.x > vx1 || b.x + b.w < vx0 || b.y > vy1 || b.y + b.h < vy0)) return;
    renderedCount++;
    var attrs = n.attrs || {}; var isRoot = b.depth === 0;
    var fill = isRoot ? '#4d6bfe' : (attrs.color || '#ffffff');
    var color = isRoot && !attrs.color ? '#ffffff' : '#1f2328';
    if (n.mastery === 'unlearned') fill = isRoot ? fill : '#fee4e2';
    else if (n.mastery === 'fuzzy') fill = isRoot ? fill : '#fef0c7';
    else if (n.mastery === 'mastered') fill = isRoot ? fill : '#d1fadf';
    if (attrs.keyPoint && !isRoot) fill = '#eef2ff';
    var g = svgEl('g', { 'class': 'node' + (state.matches.indexOf(n.id) >= 0 ? ' hit' : '') + (state.focusId === n.id ? ' cur' : '') + (b.hiddenBy ? ' hidden-branch' : ''), 'data-node-id': n.id });
    var rect = svgEl('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: 8, fill: fill, stroke: isRoot ? '#3b55d9' : '#cfd6e0' });
    g.appendChild(rect);
    (b.lines || []).forEach(function(line, i){
      var t = svgEl('text', { x: b.x + 10, y: b.y + 20 + i * (fs + 6), 'font-size': fs, 'font-family': 'system-ui, Microsoft YaHei, sans-serif', fill: color });
      t.textContent = line; g.appendChild(t);
    });
    if (attrs.keyPoint){ var star = svgEl('text', { x: b.x + b.w - 16, y: b.y + 15, 'font-size': 12, fill: '#b54708' }); star.textContent = '★'; g.appendChild(star); }
    if ((n.children || []).length){
      var cb = svgEl('circle', { cx: b.x + b.w, cy: b.y + b.h / 2, r: 8, fill: '#fff', stroke: '#4d6bfe', 'stroke-width': 1.5, 'data-toggle': n.id });
      var ct = svgEl('text', { x: b.x + b.w, y: b.y + b.h / 2 + 4, 'font-size': 11, 'text-anchor': 'middle', fill: '#4d6bfe', 'pointer-events': 'none' }); ct.textContent = attrs.collapsed ? '+' : '−';
      g.appendChild(cb); g.appendChild(ct);
    }
    g.addEventListener('click', function(ev){ ev.stopPropagation(); state.focusId = n.id; showPop(n, b, ev); render(); });
    nodeLayer.appendChild(g);
  });
  state.rendered = renderedCount;
  applyTransform();
  renderMinimap();
  var total = state.totalNodes || flatten().length;
  setStatus('布局：' + layoutSel.options[layoutSel.selectedIndex].textContent + ' · 节点 ' + total + ' 个' + (state.virtual ? ' · 虚拟化渲染 可见 ' + (state.rendered || 0) + '/' + total : '') + (q ? ' · 命中 ' + state.matches.length + ' 个' : '') + ' · 缩放 ' + Math.round(state.k * 100) + '%' + (state.focusId ? ' · 当前节点 ' + state.focusId : ''));
  document.getElementById('btn-undo').disabled = !history.length;
  document.getElementById('btn-redo').disabled = !future.length;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(snapshot())); } catch (e) {}
}
function bounds(){ var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity; for (var id in current.map){ var b = current.map[id]; minX = Math.min(minX, b.x); minY = Math.min(minY, b.y); maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h); } if (!isFinite(minX)) return { minX: 0, minY: 0, maxX: 400, maxY: 300, w: 400, h: 300 }; return { minX: minX, minY: minY, maxX: maxX, maxY: maxY, w: maxX - minX, h: maxY - minY }; }
function fit(){
  var bb = bounds(); var sw = canvas.clientWidth || 900; var sh = canvas.clientHeight || 600;
  var k = Math.min(1.4, Math.max(0.15, Math.min((sw - 80) / Math.max(1, bb.w), (sh - 80) / Math.max(1, bb.h))));
  state.k = k; state.tx = sw / 2 - (bb.minX + bb.w / 2) * k; state.ty = sh / 2 - (bb.minY + bb.h / 2) * k; applyTransform(); renderMinimap();
}
function renderMinimap(){
  var svg = document.getElementById('minimap-svg'); svg.textContent = '';
  if (!current) return; var bb = bounds(); var pad = 10; var w = bb.w || 1, h = bb.h || 1;
  var sx = (180 - pad * 2) / w, sy = (120 - pad * 2) / h; var s = Math.min(sx, sy);
  var ox = (180 - w * s) / 2, oy = (120 - h * s) / 2;
  for (var id in current.map){ var b = current.map[id]; var r = svgEl('rect', { x: ox + (b.x - bb.minX) * s, y: oy + (b.y - bb.minY) * s, width: Math.max(2, b.w * s), height: Math.max(2, b.h * s), rx: 1, fill: b.depth === 0 ? '#4d6bfe' : '#98a2b3' }); svg.appendChild(r); }
  var sw = canvas.clientWidth || 900, sh = canvas.clientHeight || 600;
  var vx = (-state.tx / state.k - bb.minX) * s + ox, vy = (-state.ty / state.k - bb.minY) * s + oy, vw = (sw / state.k) * s, vh = (sh / state.k) * s;
  svg.appendChild(svgEl('rect', { x: vx, y: vy, width: vw, height: vh, fill: 'rgba(77,107,254,.12)', stroke: '#4d6bfe', 'stroke-width': 1 }));
  svg.onclick = function(ev){ var rc = svg.getBoundingClientRect(); var mx = (ev.clientX - rc.left) / rc.width * 180; var my = (ev.clientY - rc.top) / rc.height * 120; var wx = (mx - ox) / s + bb.minX; var wy = (my - oy) / s + bb.minY; state.tx = sw / 2 - wx * state.k; state.ty = sh / 2 - wy * state.k; applyTransform(); renderMinimap(); };
}
function showPop(n, b, ev){
  var attrs = n.attrs || {};
  var anchors = Array.isArray(n.anchors) ? n.anchors : [];
  var mastery = { unlearned: '未学', fuzzy: '模糊', mastered: '掌握' }[n.mastery] || '未标';
  var origin = { source: '原文', inference: '推断', external: '外部知识', unstated: '资料未提及' }[n.origin] || n.origin || '';
  var html = '<button class="close" type="button" aria-label="关闭">×</button><div class="t"></div><div>掌握度：' + mastery + ' · 性质：' + origin + (attrs.keyPoint ? ' · 重点/考点' : '') + (attrs.difficulty ? ' · 难度：' + attrs.difficulty : '') + (attrs.frequency ? ' · 考频：' + attrs.frequency : '') + '</div>';
  if (n.note) html += '<div>笔记：' + esc(n.note) + '</div>';
  if (anchors.length){ anchors.forEach(function(a){ html += '<div class="q">' + (a.verified ? '<span class="ok">已在原文核对</span>' : '<span class="bad">未在原文找到（需核对）</span>') + ' “' + esc(a.quote || '') + '”<br>来源：' + esc(a.sourceId || '') + (a.locator && a.locator.timestamp !== undefined ? ' · 时间戳 ' + a.locator.timestamp + 's' : '') + (a.locator && a.locator.page ? ' · 第 ' + a.locator.page + ' 页' : '') + (a.locator && a.locator.chapter ? ' · ' + esc(a.locator.chapter) : '') + '</div>'; }); }
  else html += '<div class="q">该节点未标注原文依据（推断或资料未提及）</div>';
  if (attrs.quiz && attrs.quiz.length) html += '<div class="q">已附自测题 ' + attrs.quiz.length + ' 道</div>';
  if (attrs.flashcards && attrs.flashcards.length) html += '<div class="q">已附闪卡 ' + attrs.flashcards.length + ' 张</div>';
  pop.innerHTML = html; pop.querySelector('.t').textContent = String(n.text || '');
  pop.style.display = 'block';
  var st = document.getElementById('stage').getBoundingClientRect(); var x = (ev ? ev.clientX - st.left + 14 : 20), y = (ev ? ev.clientY - st.top + 10 : 20);
  x = Math.max(8, Math.min(st.width - 370, x)); y = Math.max(8, Math.min(st.height - 160, y)); pop.style.left = x + 'px'; pop.style.top = y + 'px';
  pop.querySelector('.close').onclick = function(){ pop.style.display = 'none'; };
}
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"]/g, function(c){ return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
function focusMatch(dir){
  if (!state.matches.length) return;
  state.matchIndex = (state.matchIndex + dir + state.matches.length) % state.matches.length;
  state.focusId = state.matches[state.matchIndex];
  var b = current.map[state.focusId]; var sw = canvas.clientWidth || 900, sh = canvas.clientHeight || 600;
  if (b){ state.tx = sw / 2 - (b.x + b.w / 2) * state.k; state.ty = sh / 2 - (b.y + b.h / 2) * state.k; }
  render(); setStatus('搜索命中 ' + (state.matchIndex + 1) + '/' + state.matches.length + '：' + state.focusId);
}
function toggleAll(collapsed){
  pushHistory();
  walk(DATA.nodes, function(n){ if ((n.children || []).length) n.attrs = Object.assign({}, n.attrs || {}, { collapsed: collapsed }); });
  render();
}

// 事件绑定
layoutSel.addEventListener('change', function(){ pushHistory(); state.layout = layoutSel.value; render(); fit(); });
searchIn.addEventListener('input', function(){ state.query = searchIn.value || ''; state.matchIndex = -1; render(); });
document.getElementById('btn-next').addEventListener('click', function(){ focusMatch(1); });
document.getElementById('btn-prev').addEventListener('click', function(){ focusMatch(-1); });
document.getElementById('btn-expand').addEventListener('click', function(){ toggleAll(false); });
document.getElementById('btn-collapse').addEventListener('click', function(){ toggleAll(true); });
document.getElementById('btn-undo').addEventListener('click', function(){ if (!history.length) return; future.push(snapshot()); restore(history.pop()); });
document.getElementById('btn-redo').addEventListener('click', function(){ if (!future.length) return; history.push(snapshot()); restore(future.pop()); });
document.getElementById('btn-zoom-in').addEventListener('click', function(){ state.k = Math.min(3, state.k * 1.2); applyTransform(); renderMinimap(); render(); });
document.getElementById('btn-zoom-out').addEventListener('click', function(){ state.k = Math.max(0.15, state.k / 1.2); applyTransform(); renderMinimap(); render(); });
document.getElementById('btn-fit').addEventListener('click', function(){ fit(); render(); });
nodeLayer.addEventListener('click', function(ev){
  var t = ev.target; var tg = t && t.getAttribute ? t.getAttribute('data-toggle') : null;
  if (tg){
    var found = null; walk(DATA.nodes, function(n){ if (n.id === tg) found = n; });
    if (found){ pushHistory(); found.attrs = Object.assign({}, found.attrs || {}, { collapsed: !(found.attrs && found.attrs.collapsed) }); render(); }
  }
});
document.addEventListener('click', function(ev){ if (!pop.contains(ev.target) && ev.target !== canvas) pop.style.display = 'none'; });
var dragging = false, lastX = 0, lastY = 0;
canvas.addEventListener('mousedown', function(ev){ dragging = true; lastX = ev.clientX; lastY = ev.clientY; canvas.classList.add('drag'); });
window.addEventListener('mousemove', function(ev){ if (!dragging) return; state.tx += ev.clientX - lastX; state.ty += ev.clientY - lastY; lastX = ev.clientX; lastY = ev.clientY; applyTransform(); renderMinimap(); scheduleVirtual(); });
window.addEventListener('mouseup', function(){ var was = dragging; dragging = false; canvas.classList.remove('drag'); if (was && state.virtual) render(); });
canvas.addEventListener('wheel', function(ev){ ev.preventDefault(); var f = ev.deltaY < 0 ? 1.1 : 1 / 1.1; var nk = Math.min(3, Math.max(0.15, state.k * f)); var rc = canvas.getBoundingClientRect(); var mx = ev.clientX - rc.left, my = ev.clientY - rc.top; state.tx = mx - (mx - state.tx) * (nk / state.k); state.ty = my - (my - state.ty) * (nk / state.k); state.k = nk; applyTransform(); renderMinimap(); render(); }, { passive: false });
window.addEventListener('keydown', function(ev){
  var tag = (ev.target && ev.target.tagName || '').toLowerCase();
  var ctrl = ev.ctrlKey || ev.metaKey;
  if (ctrl && ev.key.toLowerCase() === 'f'){ ev.preventDefault(); searchIn.focus(); searchIn.select(); return; }
  if (ev.key === 'Escape'){ pop.style.display = 'none'; searchIn.blur(); return; }
  if (tag === 'input' || tag === 'select' || tag === 'textarea'){ if (ev.key === 'Enter'){ ev.preventDefault(); focusMatch(ev.shiftKey ? -1 : 1); } return; }
  if (ctrl && ev.key.toLowerCase() === 'z'){ ev.preventDefault(); document.getElementById(ev.shiftKey ? 'btn-redo' : 'btn-undo').click(); return; }
  if (ctrl && ev.key.toLowerCase() === 'y'){ ev.preventDefault(); document.getElementById('btn-redo').click(); return; }
  if (ev.key === '+' || ev.key === '='){ document.getElementById('btn-zoom-in').click(); return; }
  if (ev.key === '-'){ document.getElementById('btn-zoom-out').click(); return; }
  if (ev.key === '0'){ fit(); render(); return; }
  var step = 60;
  if (ev.key === 'ArrowLeft'){ state.tx += step; applyTransform(); renderMinimap(); ev.preventDefault(); }
  else if (ev.key === 'ArrowRight'){ state.tx -= step; applyTransform(); renderMinimap(); ev.preventDefault(); }
  else if (ev.key === 'ArrowUp'){ state.ty += step; applyTransform(); renderMinimap(); ev.preventDefault(); }
  else if (ev.key === 'ArrowDown'){ state.ty -= step; applyTransform(); renderMinimap(); ev.preventDefault(); }
  else if (ev.key === 'Tab'){ ev.preventDefault(); focusMatch(ev.shiftKey ? -1 : 1); }
});
window.addEventListener('resize', function(){ renderMinimap(); });
// 恢复自动保存的折叠状态
try { var saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); if (saved && saved.layout === DATA.layout && saved.collapsed){ state.collapsed = saved.collapsed || {}; walk(DATA.nodes, function(n){ if ((n.children || []).length && state.collapsed[n.id]) n.attrs = Object.assign({}, n.attrs || {}, { collapsed: true }); }); } } catch (e) {}
render();
fit();
window.__sbOutline = { state: state, render: render, fit: fit, layout: computeLayout, data: DATA, info: function(){ return { virtual: !!state.virtual, rendered: state.rendered || 0, total: state.totalNodes || 0, k: state.k, tx: state.tx, ty: state.ty }; } };
})();
</script>
</body>
</html>`
  return { ok: true, html, layout, nodes: nodes.length }
}

module.exports = { renderOutlineInteractiveHtml }
