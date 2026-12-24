'use strict'

// 启动自检：确认数据根下每个目录都能真正 mkdir / write / rename。
// 不写日志文件（写文件本身可能就是故障点），只返回探测记录。

const fs = require('node:fs')
const path = require('node:path')

function resolveCandidates(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const paths = d.paths || require('./paths')
  const root = typeof d.root === 'string' && d.root
    ? d.root
    : (typeof paths.getRoot === 'function' ? paths.getRoot() : '')
  const dataDir = typeof d.dataDir === 'string' && d.dataDir
    ? d.dataDir
    : (typeof paths.getDataDir === 'function' ? paths.getDataDir() : path.join(root, 'data'))
  const logsDir = typeof d.logsDir === 'string' && d.logsDir
    ? d.logsDir
    : (typeof paths.getLogsDir === 'function' ? paths.getLogsDir() : path.join(dataDir, 'log'))
  const runtimeDir = typeof d.runtimeDir === 'string' && d.runtimeDir
    ? d.runtimeDir
    : (typeof paths.getRuntimeDir === 'function' ? paths.getRuntimeDir() : path.join(root, 'runtime'))
  const list = [root, dataDir, logsDir, runtimeDir]
  // 兼容旧布局里的 tools 目录（当前 paths.js 未提供 TOOLS_DIR，有则一并探测）
  const toolsDir = typeof d.toolsDir === 'string' && d.toolsDir
    ? d.toolsDir
    : (paths.TOOLS_DIR || '')
  if (toolsDir) list.push(toolsDir)
  return list.filter((x) => typeof x === 'string' && x)
}

/**
 * @param {object} [deps] 依赖注入（单测用）：{ paths, root, dataDir, logsDir, runtimeDir, toolsDir }
 * @returns {{dir:string, mkdir:string|null, write:string|null, rename:string|null, error:string|null}[]}
 */
function probeDirs(deps) {
  const candidates = resolveCandidates(deps)
  const out = []
  for (const dir of candidates) {
    const rec = { dir, mkdir: null, write: null, rename: null, error: null }
    try {
      fs.mkdirSync(dir, { recursive: true })
      rec.mkdir = 'ok'
    } catch (e) {
      rec.mkdir = 'fail'
      rec.error = String((e && e.code) || e)
    }
    if (rec.mkdir === 'ok') {
      const tmp = path.join(dir, `.probe-${process.pid}.tmp`)
      const fin = path.join(dir, `.probe-${process.pid}.txt`)
      try {
        fs.writeFileSync(tmp, 'x')
        rec.write = 'ok'
      } catch (e) {
        rec.write = 'fail'
        rec.error = String((e && e.code) || e)
      }
      if (rec.write === 'ok') {
        try {
          fs.renameSync(tmp, fin)
          rec.rename = 'ok'
          try { fs.rmSync(fin, { force: true }) } catch {}
        } catch (e) {
          rec.rename = 'fail'
          rec.error = String((e && e.code) || e)
          try { fs.rmSync(tmp, { force: true }) } catch {}
        }
      }
    }
    out.push(rec)
  }
  return out
}

module.exports = { probeDirs }
