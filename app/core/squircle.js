'use strict'

// iOS 连续曲率圆角（squircle）路径生成器。
// 直边保持水平/垂直，四个角用超椭圆参数方程采样：
//   x = cx + R * sign(cos a) * |cos a|^(2/n)
//   y = cy + R * sign(sin a) * |sin a|^(2/n)
// 输出 SVG path（M ... L ... Z），可直接给 clip-path 使用。

/**
 * @param {number} w 宽
 * @param {number} h 高
 * @param {number} r 角部名义半径
 * @param {number} [n=5] 超椭圆指数（越大越方）
 * @param {number} [steps=12] 每个角的采样点数
 * @returns {string}
 */
function squirclePath(w, h, r, n = 5, steps = 12) {
  const W = Math.max(1, Number(w) || 1)
  const H = Math.max(1, Number(h) || 1)
  const R = Math.max(0, Math.min(Number(r) || 0, Math.min(W, H) / 2))
  if (R <= 0.01) return `M0 0 H${W} V${H} H0 Z`

  const points = []
  const add = (x, y) => points.push([x, y])

  // 顺时针：右上 → 右下 → 左下 → 左上
  const corners = [
    { cx: W - R, cy: R, a0: -Math.PI / 2, a1: 0 },
    { cx: W - R, cy: H - R, a0: 0, a1: Math.PI / 2 },
    { cx: R, cy: H - R, a0: Math.PI / 2, a1: Math.PI },
    { cx: R, cy: R, a0: Math.PI, a1: Math.PI * 1.5 },
  ]

  add(W - R, 0)
  for (const c of corners) {
    for (let i = 1; i <= steps; i++) {
      const a = c.a0 + (c.a1 - c.a0) * (i / steps)
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const px = c.cx + R * Math.sign(ca) * Math.pow(Math.abs(ca), 2 / n)
      const py = c.cy + R * Math.sign(sa) * Math.pow(Math.abs(sa), 2 / n)
      add(px, py)
    }
  }

  const fmt = (v) => String(Math.round(v * 100) / 100)
  let d = `M${fmt(points[0][0])} ${fmt(points[0][1])}`
  for (let i = 1; i < points.length; i++) d += ` L${fmt(points[i][0])} ${fmt(points[i][1])}`
  return d + ' Z'
}

/**
 * 注册 IPC：ui:squirclePath。惰性 require('electron')，便于纯 Node 单测本模块。
 */
function registerSquircleIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  let ipcMain = d.ipcMain
  if (!ipcMain) {
    try { ipcMain = require('electron').ipcMain } catch { ipcMain = null }
  }
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerSquircleIpc 需要 ipcMain')

  const cache = new Map()
  ipcMain.handle('ui:squirclePath', async (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const W = Math.round(Number(p.w) || 0)
      const H = Math.round(Number(p.h) || 0)
      const R = Math.round(Number(p.r) || 0)
      const N = Number(p.n) || 5
      const S = Math.min(24, Math.max(4, Number(p.steps) || 12))
      const key = `${W}|${H}|${R}|${N}|${S}`
      if (cache.has(key)) return { ok: true, d: cache.get(key), cached: true }
      const path = squirclePath(W, H, R, N, S)
      if (cache.size > 500) cache.clear()
      cache.set(key, path)
      return { ok: true, d: path, cached: false }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })
  return { cache }
}

module.exports = { squirclePath, registerSquircleIpc }
