'use strict'

// shell:openPath 的判据：目录先放行；普通文件只接受白名单扩展名，并核对真实路径
const BLOCKED_EXTS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.scr', '.pif', '.msi', '.msp',
  '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.lnk', '.reg', '.hta', '.cpl', '.msc', '.jar', '.py', '.dll',
  '.sys', '.gadget', '.application', '.appref-ms', '.url', '.scf',
])

const ALLOWED_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.txt', '.md', '.log', '.json', '.csv',
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.svg',
  '.mp3', '.wav', '.m4a', '.flac', '.ogg', '.aac',
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.wmv',
])

function fail(error) {
  return { ok: false, error }
}

function checkOpenPath(input, deps = {}) {
  const fs = deps.fs || require('node:fs')
  const path = deps.path || require('node:path')

  if (typeof input !== 'string' || input.trim() === '') return fail('empty')
  if (!path.isAbsolute(input)) return fail('not-absolute')

  let stat
  try {
    stat = fs.statSync(input)
  } catch (err) {
    return fail(err && err.code === 'ENOENT' ? 'not-found' : 'stat-failed')
  }

  // 目录放行先于扩展名判断：名为「素材.exe」的目录也应能打开
  if (stat.isDirectory()) return { ok: true, kind: 'directory' }
  if (!stat.isFile()) return fail('not-regular-file')

  let realPath
  try {
    realPath = fs.realpathSync(input)
  } catch {
    return fail('realpath-failed')
  }

  const rawExt = path.extname(input).toLowerCase()
  const realExt = path.extname(realPath).toLowerCase()
  if (BLOCKED_EXTS.has(rawExt) || BLOCKED_EXTS.has(realExt)) return fail('blocked-extension')
  if (!ALLOWED_EXTS.has(realExt)) return fail('disallowed-extension')

  return { ok: true, kind: 'file', realPath }
}

module.exports = { checkOpenPath, BLOCKED_EXTS, ALLOWED_EXTS }
