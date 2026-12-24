'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP_DIR = path.resolve(__dirname, '..')
const APP_ID = 'com.studybuddy.app'

// 真写一个 .wtest-<pid> 再删，避免只靠 existsSync 把不可写目录当成可用
function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `.wtest-${process.pid}`)
    fs.writeFileSync(probe, 'ok')
    fs.unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

// 数据根顺序：STUDY_BUDDY_HOME → 打包态 %LOCALAPPDATA%\study-buddy → 开发态 app 上一级 → APP_DIR
function resolveRoot() {
  const candidates = []
  const envHome = process.env.STUDY_BUDDY_HOME
  if (typeof envHome === 'string' && envHome.trim()) {
    candidates.push({ dir: path.resolve(envHome.trim()), source: 'env' })
  }
  const isPackaged = !!process.versions.electron && !process.defaultApp
  if (isPackaged) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    candidates.push({ dir: path.join(localAppData, 'study-buddy'), source: 'packaged' })
  }
  candidates.push({ dir: path.dirname(APP_DIR), source: 'dev' })
  candidates.push({ dir: APP_DIR, source: 'fallback' })
  for (const candidate of candidates) {
    if (isWritableDir(candidate.dir)) return candidate
  }
  return { dir: APP_DIR, source: 'fallback-unwritable' }
}

let cachedRoot = null

function getRootInfo() {
  if (!cachedRoot) cachedRoot = resolveRoot()
  return cachedRoot
}

function getRoot() {
  return getRootInfo().dir
}

function getDataDir() {
  return path.join(getRoot(), 'data')
}

function getRuntimeDir() {
  return path.join(getRoot(), 'runtime')
}

function getAppLogPath() {
  return path.join(getDataDir(), 'app.log')
}

function getSettingsPath() {
  return path.join(getDataDir(), 'settings.json')
}

function getLogsDir() {
  return path.join(getDataDir(), 'log')
}

function ensureDirs() {
  const data = getDataDir()
  const runtime = getRuntimeDir()
  const logs = getLogsDir()
  for (const dir of [data, runtime, logs]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  return { data, runtime, logs }
}

module.exports = {
  APP_DIR,
  APP_ID,
  resolveRoot,
  getRootInfo,
  getRoot,
  getDataDir,
  getRuntimeDir,
  getAppLogPath,
  getSettingsPath,
  getLogsDir,
  ensureDirs,
  isWritableDir,
}
