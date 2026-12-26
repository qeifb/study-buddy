#!/usr/bin/env node
/**
 * 打包配置 / 清单一致性 / 产物预检（050 新增；只读校验，不执行打包）。
 *
 * 对照原版 tools/check-manifest-appsync.mjs（清单完整性 + 双目录一致）与
 * verify-packages.ps1 / verify-release*.mjs（产物读回校验），按新版
 * C:\Study\build\electron-builder.json + C:\Study\extension + C:\Study\app 布局实现：
 *   1. electron-builder.json 合法、关键字段与 app/package.json、core/paths.js 对齐
 *   2. 运行时必需文件（含 vendor/pptx、assets、扩展）存在
 *   3. nsis 选项（oneClick=false / 允许改目录 / 卸载保留数据 / 安装到用户目录 / x64）
 *   4. 图标文件存在且 ICO 结构有效（含 256×256）
 *   5. extraResources：from 路径解析到真实 extension 目录；filter 必须覆盖
 *      manifest / HTML / CSS / JS 引用到的全部扩展运行时文件；filter 无失效条目
 *   6. 若 dist 下已有安装包/win-unpacked（需 --dist 才强制要求），读回校验：
 *      文件名版本、MZ 头、体积、asar、resources/extension 必备文件齐全
 *
 * 用法：
 *   node tools/check-packaging.mjs [--json] [--dist]
 *   --dist：要求安装包产物必须已存在（默认“尚未打包”只提示不失败）
 * 退出码：0 = 配置/清单无阻断问题；1 = 有阻断问题
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const BUILD = path.join(ROOT, 'build')
const EXT = path.join(ROOT, 'extension')
const CONFIG = path.join(BUILD, 'electron-builder.json')
const README = path.join(BUILD, 'README-如何打包.md')

const results = []
const add = (name, ok, detail) => {
  const r = { name, status: ok ? 'pass' : 'fail', detail: detail || '' }
  results.push(r)
  return ok
}
const warn = (name, detail) => results.push({ name, status: 'warn', detail: detail || '' })
const info = (name, detail) => results.push({ name, status: 'info', detail: detail || '' })

const normWin = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p))

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function walkFiles(dir, rel = '', out = []) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const it of ents) {
    const r = rel ? rel + '/' + it.name : it.name
    if (it.isDirectory()) walkFiles(path.join(dir, it.name), r, out)
    else out.push(r)
  }
  return out
}

function globToRegExp(pat) {
  let s = String(pat).replace(/\\/g, '/')
  s = s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp('^' + s + '$')
}

function filterMatches(filter, rel) {
  const r = String(rel).replace(/\\/g, '/')
  for (const item of filter || []) {
    const pat = String(item).replace(/\\/g, '/')
    if (pat === r) return true
    if (/[*?]/.test(pat)) {
      try {
        if (globToRegExp(pat).test(r)) return true
        if (pat.includes('/') === false && globToRegExp(pat).test(path.posix.basename(r))) return true
      } catch {}
    }
  }
  return false
}

/** 读取 ICO 头与条目，校验结构完整且含 256×256 */
function validateIco(file) {
  if (!fs.existsSync(file)) return { ok: false, reason: '文件不存在' }
  const buf = fs.readFileSync(file)
  if (buf.length < 6) return { ok: false, reason: '文件过短' }
  const reserved = buf.readUInt16LE(0)
  const type = buf.readUInt16LE(2)
  const count = buf.readUInt16LE(4)
  if (reserved !== 0 || type !== 1) return { ok: false, reason: `魔数非法（reserved=${reserved} type=${type}）` }
  if (count < 1) return { ok: false, reason: '条目数 0' }
  if (buf.length < 6 + count * 16) return { ok: false, reason: '目录表被截断' }
  let has256 = false
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16
    const w = buf[off] === 0 ? 256 : buf[off]
    const h = buf[off + 1] === 0 ? 256 : buf[off + 1]
    const size = buf.readUInt32LE(off + 8)
    const dataOff = buf.readUInt32LE(off + 12)
    if (size > 0 && dataOff + size > buf.length) return { ok: false, reason: `第 ${i + 1} 个条目越界` }
    if (w >= 256 && h >= 256) has256 = true
  }
  if (!has256) return { ok: false, reason: '缺少 256×256 图标（electron-builder Windows 要求）' }
  return { ok: true, count, bytes: buf.length, has256 }
}

function isMZ(file) {
  try {
    const fd = fs.openSync(file, 'r')
    const b = Buffer.alloc(2)
    fs.readSync(fd, b, 0, 2, 0)
    fs.closeSync(fd)
    return b.length === 2 && b[0] === 0x4d && b[1] === 0x5a
  } catch { return false }
}

/** 扩展运行时必需文件：manifest 引用 + HTML 资源 + CSS url + JS 动态引用 */
function requiredExtensionFiles(extDir) {
  const required = new Set(['manifest.json'])
  let mf = null
  try { mf = readJson(path.join(extDir, 'manifest.json')) } catch { return required }
  const push = (rel) => {
    if (typeof rel !== 'string' || !rel.trim()) return
    const clean = rel.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (clean.includes('*')) return
    required.add(clean)
  }
  if (mf.background) {
    push(mf.background.service_worker)
    for (const s of mf.background.scripts || []) push(s)
  }
  for (const cs of mf.content_scripts || []) {
    for (const j of cs.js || []) push(j)
    for (const c of cs.css || []) push(c)
  }
  if (mf.action) {
    push(mf.action.default_popup)
    const pickIcon = (icon) => {
      if (!icon) return
      if (typeof icon === 'string') push(icon)
      else if (typeof icon === 'object') for (const k of Object.keys(icon)) push(icon[k])
    }
    pickIcon(mf.action.default_icon)
  }
  const pickIcons = (icon) => {
    if (!icon) return
    if (typeof icon === 'string') push(icon)
    else if (typeof icon === 'object') for (const k of Object.keys(icon)) push(icon[k])
  }
  pickIcons(mf.icons)
  if (mf.options_page) push(mf.options_page)
  if (mf.options_ui && mf.options_ui.page) push(mf.options_ui.page)
  for (const war of mf.web_accessible_resources || []) {
    for (const r of war.resources || []) push(r)
  }

  const files = walkFiles(extDir)
  for (const rel of files) {
    const abs = path.join(extDir, rel)
    const text = (() => { try { return fs.readFileSync(abs, 'utf8') } catch { return '' } })()
    if (/\.html?$/i.test(rel)) {
      const dir = path.dirname(abs)
      for (const m of text.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
        const raw = m[1].trim()
        if (!raw || /^(?:[a-z]+:|\/\/|#)/i.test(raw)) continue
        const clean = raw.split(/[?#]/)[0]
        if (!clean) continue
        const target = path.resolve(dir, clean)
        if (normWin(target).startsWith(normWin(extDir) + path.sep) && fs.existsSync(target)) {
          required.add(path.relative(extDir, target).replace(/\\/g, '/'))
        }
      }
    } else if (/\.css$/i.test(rel)) {
      const dir = path.dirname(abs)
      for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
        const raw = m[1].trim()
        if (!raw || /^(?:data:|https?:|\/\/|#|blob:)/i.test(raw)) continue
        const clean = raw.split(/[?#]/)[0]
        const target = path.resolve(dir, clean)
        if (fs.existsSync(target)) required.add(path.relative(extDir, target).replace(/\\/g, '/'))
      }
    } else if (rel.endsWith('.js')) {
      for (const m of text.matchAll(/files\s*:\s*\[([^\]]*)\]/g)) {
        for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
          if (/\.(?:js|css|html?)$/i.test(s[1])) required.add(s[1].replace(/^\.\//, ''))
        }
      }
      for (const m of text.matchAll(/getURL\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!m[1].includes('*')) required.add(m[1].split(/[?#]/)[0].replace(/^\.\//, ''))
      }
    }
  }
  return required
}

function main() {
  const requireDist = process.argv.includes('--dist')

  // ── 1. 配置解析 ──
  if (!fs.existsSync(CONFIG)) {
    add('build/electron-builder.json 存在', false, CONFIG)
    return finish()
  }
  let cfg = null
  try {
    cfg = readJson(CONFIG)
    add('electron-builder.json 是合法 JSON 对象', Boolean(cfg) && typeof cfg === 'object' && !Array.isArray(cfg), '')
  } catch (e) {
    add('electron-builder.json 是合法 JSON 对象', false, e && e.message ? e.message : String(e))
    return finish()
  }

  let pkg = null
  let lock = null
  try { pkg = readJson(path.join(APP, 'package.json')) } catch {}
  try { lock = readJson(path.join(APP, 'package-lock.json')) } catch {}
  add('app/package.json 可解析', Boolean(pkg), pkg ? `version=${pkg.version}` : '')
  const version = pkg && pkg.version

  const pathsSrc = (() => { try { return fs.readFileSync(path.join(APP, 'core', 'paths.js'), 'utf8') } catch { return '' } })()
  const appIdMatch = pathsSrc.match(/APP_ID\s*=\s*['"]([^'"]+)['"]/)
  add('appId 与 core/paths.js 的 APP_ID 一致', Boolean(appIdMatch) && cfg.appId === appIdMatch[1], `config=${cfg.appId} paths=${appIdMatch ? appIdMatch[1] : '?'}`)
  add('productName 存在（app/package.json）', Boolean(pkg && pkg.productName), pkg ? pkg.productName : '')
  add('版本号与 package-lock 顶层一致', Boolean(version) && lock && version === lock.version, `${version || '?'} / ${lock ? lock.version : '?'}`)

  // 路径解析：electron-builder 的相对路径基准是 projectDir（app/）
  const outDir = path.isAbsolute(String(cfg.directories && cfg.directories.output || ''))
    ? cfg.directories.output
    : path.resolve(APP, String(cfg.directories && cfg.directories.output || 'dist'))
  const buildRes = cfg.directories && cfg.directories.buildResources
  const buildResAbs = buildRes ? (path.isAbsolute(buildRes) ? buildRes : path.resolve(APP, buildRes)) : ''
  add('directories.output 已配置', Boolean(cfg.directories && cfg.directories.output), outDir)
  add('directories.buildResources 指向真实目录', Boolean(buildResAbs) && fs.existsSync(buildResAbs) && normWin(buildResAbs) === normWin(BUILD), buildResAbs || '(缺失)')

  // files 规则
  const filesRules = Array.isArray(cfg.files) ? cfg.files : []
  add('files 包含 **/*', filesRules.includes('**/*'), JSON.stringify(filesRules.slice(0, 4)))
  const runtimeDeps = Object.keys(pkg && pkg.dependencies || {})
  const hasRuntimeDeps = runtimeDeps.length > 0
  // v1.17.0：有运行时依赖（electron-updater）时，files 不得排除 node_modules（否则 asar 内缺 electron-updater，自动更新失效）
  add('files 与运行时依赖匹配（有依赖则不排除 node_modules）', hasRuntimeDeps ? !filesRules.includes('!**/node_modules/**') : filesRules.includes('!**/node_modules/**'),
    `deps=${JSON.stringify(pkg && pkg.dependencies || {})} excludeNodeModules=${filesRules.includes('!**/node_modules/**')}`)

  // 运行时必需文件
  const MUST = [
    ['app/main.js', '主进程入口'],
    ['app/preload.js', '预加载桥接'],
    ['app/package.json', '应用清单'],
    ['app/renderer/index.html', '渲染层页面'],
    ['app/renderer/app.js', '渲染层逻辑'],
    ['app/renderer/style.css', '渲染层样式'],
    ['app/core/paths.js', '路径模块'],
    ['app/core/expert.js', '专家生成'],
    ['app/core/pptx.js', 'PPTX 引擎封装'],
    ['app/core/office-render.js', 'DOCX/XLSX 渲染'],
    ['app/core/format-preflight.js', '格式预检'],
    ['app/vendor/pptx/pptxgen.cjs.js', 'vendor pptxgenjs'],
    ['app/vendor/pptx/jszip.js', 'vendor jszip'],
    ['app/assets/app.ico', '应用图标'],
    ['app/assets/tray.ico', '托盘图标'],
    ['app/assets/tray-icon.png', '托盘多倍率图标'],
    ['extension/manifest.json', '扩展清单'],
  ]
  const missingMust = MUST.filter(([rel]) => !fs.existsSync(path.join(ROOT, rel))).map(([rel]) => rel)
  add(`运行时必需文件 ${MUST.length} 项全部存在`, missingMust.length === 0, missingMust.join(', '))

  // ── 2. win / nsis 选项 ──
  const winTargets = (cfg.win && Array.isArray(cfg.win.target) ? cfg.win.target : []).map((t) => `${t.target}/${(t.arch || []).join(',')}`)
  add('win.target 含 nsis/x64', winTargets.includes('nsis/x64'), winTargets.join(', '))
  const nsis = cfg.nsis || {}
  add('nsis.oneClick=false（标准向导）', nsis.oneClick === false, String(nsis.oneClick))
  add('nsis.allowToChangeInstallationDirectory=true', nsis.allowToChangeInstallationDirectory === true, String(nsis.allowToChangeInstallationDirectory))
  add('nsis.deleteAppDataOnUninstall=false（卸载保留用户数据）', nsis.deleteAppDataOnUninstall === false, String(nsis.deleteAppDataOnUninstall))
  add('nsis.perMachine=false（用户级安装）', nsis.perMachine === false, String(nsis.perMachine))
  const artifactName = String(nsis.artifactName || '')
  add('artifactName 含版本与扩展名占位符', artifactName.includes('${version}') && artifactName.includes('${ext}'), artifactName)

  // ── 3. 图标 ──
  const icos = [
    ['win.icon', cfg.win && cfg.win.icon],
    ['nsis.installerIcon', nsis.installerIcon],
    ['nsis.uninstallerIcon', nsis.uninstallerIcon],
  ]
  for (const [label, p] of icos) {
    if (!p) { add(`${label} 已配置`, false, '(缺失)'); continue }
    const abs = path.isAbsolute(p) ? p : path.resolve(APP, p)
    const r = validateIco(abs)
    add(`${label} 是有效 ICO（含 256×256）`, r.ok, r.ok ? `${r.bytes}B / ${r.count} 条` : r.reason)
  }

  // ── 4. extraResources 与扩展清单一致性 ──
  const extras = Array.isArray(cfg.extraResources) ? cfg.extraResources : []
  add('extraResources 已配置', extras.length > 0, `${extras.length} 项`)
  let extEntry = null
  for (const item of extras) {
    if (!item || typeof item !== 'object') continue
    const fromAbs = path.isAbsolute(String(item.from || '')) ? item.from : path.resolve(APP, String(item.from || ''))
    add(`extraResources ${item.from} → ${item.to} 源目录存在`, Boolean(item.from) && fs.existsSync(fromAbs), fromAbs)
    if (String(item.to || '').replace(/\\/g, '/') === 'extension') extEntry = { item, fromAbs }
  }
  if (!extEntry) {
    add('extraResources 含扩展映射（from ../extension → to extension）', false, '未找到 to="extension" 的条目')
  } else {
    add('扩展映射 from 解析到真实 extension 目录', normWin(extEntry.fromAbs) === normWin(EXT), `${extEntry.fromAbs}`)
    const filter = Array.isArray(extEntry.item.filter) ? extEntry.item.filter : []
    add('扩展 mapping 配置了 filter', filter.length > 0, `${filter.length} 项`)
    const required = requiredExtensionFiles(EXT)
    const missingInFilter = [...required].filter((rel) => !filterMatches(filter, rel))
    add(`extraResources.filter 覆盖扩展必需文件（${required.size} 个）`, missingInFilter.length === 0,
      missingInFilter.length ? `漏打包: ${missingInFilter.join(', ')}` : [...required].sort().join(', '))
    const staleFilter = filter.filter((pat) => !String(pat).includes('*') && !fs.existsSync(path.join(EXT, String(pat))))
    add('extraResources.filter 无失效条目', staleFilter.length === 0, staleFilter.join(', '))
    const extFiles = walkFiles(EXT).map((f) => f.replace(/\\/g, '/'))
    const notShipped = extFiles.filter((f) => !filterMatches(filter, f))
    if (notShipped.length) warn('extension 目录中存在未纳入打包 filter 的文件', notShipped.join(', '))
  }

  // ── 5. 打包说明一致性（非阻断提醒） ──
  if (fs.existsSync(README)) {
    const text = fs.readFileSync(README, 'utf8')
    add('build/README-如何打包.md 提到 electron-builder.json 与版本号', text.includes('electron-builder.json') && text.includes(String(version || '__none__')), `version=${version}`)
    const stale = text.match(/(\d[\d,]*) 字节 \/ (\d+) 行/)
    if (stale) {
      const actualBytes = fs.statSync(CONFIG).size
      const actualLines = fs.readFileSync(CONFIG, 'utf8').split(/\r?\n/).length
      const claimedBytes = Number(stale[1].replace(/,/g, ''))
      if (claimedBytes !== actualBytes || Number(stale[2]) !== actualLines) {
        warn('README 记录的配置字节/行数已过期（不阻断）', `README=${stale[0]}，实际=${actualBytes} 字节 / ${actualLines} 行`)
      }
    }
  } else {
    warn('缺少 build/README-如何打包.md', README)
  }

  // ── 6. 产物读回（仅在已打包时校验；--dist 强制要求存在） ──
  const setupName = `StudyBuddy-${version}-setup.exe`
  const setupPath = path.join(outDir, setupName)
  if (!fs.existsSync(setupPath)) {
    if (requireDist) add('安装包产物存在', false, setupPath)
    else info('安装包产物检查（未打包，按指令不执行打包）', `未发现 ${setupPath}`)
  } else {
    const st = fs.statSync(setupPath)
    add('安装包文件名含当前版本', path.basename(setupPath).includes(String(version)), path.basename(setupPath))
    add('安装包非空且以 MZ 开头', st.size > 0 && isMZ(setupPath), `${st.size}B MZ=${isMZ(setupPath)}`)
    if (st.size < 1024 * 1024) warn('安装包体积异常偏小（<1MB）', `${(st.size / 1024).toFixed(1)}KB`)
    const unpacked = path.join(outDir, 'win-unpacked')
    if (fs.existsSync(unpacked)) {
      const exe = path.join(unpacked, `${pkg.productName || 'StudyBuddy'}.exe`)
      add('win-unpacked 主程序存在且为 PE', fs.existsSync(exe) && isMZ(exe), exe)
      const asar = path.join(unpacked, 'resources', 'app.asar')
      add('win-unpacked/resources/app.asar 存在', fs.existsSync(asar), asar)
      const extOut = path.join(unpacked, 'resources', 'extension')
      const required = requiredExtensionFiles(EXT)
      const missingOut = [...required].filter((rel) => !fs.existsSync(path.join(extOut, rel)))
      const extDetail = missingOut.length ? `缺少: ${missingOut.join(', ')}` : extOut
      if (requireDist) {
        add(`win-unpacked/resources/extension 含全部必需文件（${required.size} 个）`, fs.existsSync(extOut) && missingOut.length === 0, extDetail)
      } else if (missingOut.length) {
        warn('现有 dist 的 resources/extension 不完整（产物早于配置/扩展变更；按指令未重新打包，打包后需复验）', extDetail)
      } else {
        add(`win-unpacked/resources/extension 含全部必需文件（${required.size} 个）`, true, extDetail)
      }
    } else {
      info('win-unpacked 不存在（跳过解包目录校验）', unpacked)
    }
  }

  return finish()
}

function finish() {
  const pass = results.filter((r) => r.status === 'pass').length
  const fail = results.filter((r) => r.status === 'fail').length
  const warnCount = results.filter((r) => r.status === 'warn').length
  const infoCount = results.filter((r) => r.status === 'info').length
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ results, pass, fail, warn: warnCount, info: infoCount }, null, 2))
  } else {
    const icon = { pass: '✅', fail: '❌', warn: '⚠️', info: 'ℹ️' }
    for (const r of results) console.log(`${icon[r.status] || '•'} ${r.name}${r.detail ? `  — ${r.detail}` : ''}`)
    console.log('')
    console.log('=== check-packaging 汇总 ===')
    console.log(`  ${pass} 通过 / ${fail} 失败 / ${warnCount} 提醒 / ${infoCount} 信息（共 ${results.length} 项）`)
    if (fail) {
      console.log('❌ 失败项：')
      for (const r of results.filter((x) => x.status === 'fail')) console.log(`  - ${r.name}${r.detail ? `：${r.detail}` : ''}`)
    }
  }
  process.exit(fail ? 1 : 0)
}

main()
