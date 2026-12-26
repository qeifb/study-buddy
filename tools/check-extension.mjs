#!/usr/bin/env node
/**
 * 扩展合规自检（050 新增，适配新版 C:\Study\extension，不修改任何文件）。
 *
 * 对照原版 tools/check-extension.mjs 与 check-manifest-appsync.mjs 的检查项，
 * 按新版目录布局（根级 extension/）重写：
 *   1. manifest.json 存在、合法 JSON、MV3、name/version 基本合法
 *   2. Node 语法检查（node --check）与空文件检查
 *   3. 文件名不以 _ 开头（Edge/Chrome 保留）
 *   4. manifest 引用的全部资源存在（background / content_scripts / popup / icons / WAR 等）
 *   5. popup HTML 的本地 src/href 资源、CSS 的本地 url() 资源存在
 *   6. JS 动态注入/取资源引用存在（executeScript files、runtime.getURL）
 *   7. 未被任何入口引用的扩展文件（仅提醒）
 *   8. 版本信息（与 app/package.json 不同时仅提示，不阻断：扩展可独立发版）
 *
 * 用法：
 *   node tools/check-extension.mjs [--json]
 *   STUDY_BUDDY_EXT_DIR=<目录> node tools/check-extension.mjs
 * 退出码：0 = 无阻断问题；1 = 有阻断问题
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const EXT = process.env.STUDY_BUDDY_EXT_DIR
  ? path.resolve(process.env.STUDY_BUDDY_EXT_DIR)
  : path.join(ROOT, 'extension')

const results = []
const add = (name, ok, detail) => {
  const r = { name, status: ok ? 'pass' : 'fail', detail: detail || '' }
  results.push(r)
  return ok
}
const warn = (name, detail) => results.push({ name, status: 'warn', detail: detail || '' })
const info = (name, detail) => results.push({ name, status: 'info', detail: detail || '' })

function safeRel(base, rel) {
  const p = path.resolve(base, String(rel))
  const b = path.resolve(base)
  const norm = process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x
  return norm(p).startsWith(norm(b) + path.sep) ? p : null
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

function main() {
  const extExists = fs.existsSync(EXT) && fs.statSync(EXT).isDirectory()
  add('扩展目录存在', extExists, EXT)
  if (!extExists) return finish()

  const manifestPath = path.join(EXT, 'manifest.json')
  if (!fs.existsSync(manifestPath)) {
    add('manifest.json 存在', false, manifestPath)
    return finish()
  }
  let mf = null
  try {
    mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''))
    add('manifest.json 是合法 JSON', true, '')
  } catch (e) {
    add('manifest.json 是合法 JSON', false, e && e.message ? e.message : String(e))
    return finish()
  }

  add('manifest_version 为 3', mf.manifest_version === 3, String(mf.manifest_version))
  add('name 存在', typeof mf.name === 'string' && mf.name.trim().length > 0, mf.name || '')
  add('version 格式合法（x.y.z）', /^\d+\.\d+\.\d+$/.test(String(mf.version || '')), String(mf.version || ''))

  const allFiles = walkFiles(EXT)
  const fileSet = new Set(allFiles.map((f) => f.replace(/\\/g, '/')))

  // 文件名 / 空文件
  const badNames = allFiles.filter((f) => path.basename(f).startsWith('_'))
  add('无下划线开头的文件名（Edge 会拒绝整包）', badNames.length === 0, badNames.slice(0, 5).join(', '))
  const emptyFiles = allFiles.filter((f) => {
    try { return fs.statSync(path.join(EXT, f)).size === 0 } catch { return false }
  })
  add('无空文件', emptyFiles.length === 0, emptyFiles.slice(0, 5).join(', '))

  // 收集 manifest 引用
  const refs = []
  const pushRef = (where, rel) => {
    if (typeof rel === 'string' && rel.trim()) refs.push({ where, rel: rel.trim() })
  }
  if (mf.background && mf.background.service_worker) pushRef('background.service_worker', mf.background.service_worker)
  for (const s of (mf.background && mf.background.scripts) || []) pushRef('background.scripts', s)
  for (const cs of mf.content_scripts || []) {
    for (const j of cs.js || []) pushRef('content_scripts.js', j)
    for (const c of cs.css || []) pushRef('content_scripts.css', c)
  }
  if (mf.action && mf.action.default_popup) pushRef('action.default_popup', mf.action.default_popup)
  const pushIcon = (where, icon) => {
    if (!icon) return
    if (typeof icon === 'string') pushRef(where, icon)
    else if (typeof icon === 'object') {
      for (const k of Object.keys(icon)) pushRef(where + '.' + k, icon[k])
    }
  }
  pushIcon('icons', mf.icons)
  if (mf.action) pushIcon('action.default_icon', mf.action.default_icon)
  if (mf.options_page) pushRef('options_page', mf.options_page)
  if (mf.options_ui && mf.options_ui.page) pushRef('options_ui.page', mf.options_ui.page)
  if (mf.side_panel && mf.side_panel.default_path) pushRef('side_panel.default_path', mf.side_panel.default_path)
  for (const war of mf.web_accessible_resources || []) {
    for (const r of war.resources || []) {
      if (String(r).includes('*')) continue
      pushRef('web_accessible_resources', r)
    }
  }

  const missingRefs = []
  const referenced = new Set(['manifest.json'])
  for (const { where, rel } of refs) {
    const abs = safeRel(EXT, rel)
    if (!abs || !fs.existsSync(abs)) missingRefs.push(`${where}: ${rel}`)
    else referenced.add(rel.replace(/\\/g, '/').replace(/^\.\//, ''))
  }
  add(`manifest 引用的 ${refs.length} 个文件全部存在`, missingRefs.length === 0, missingRefs.slice(0, 5).join('；'))

  // 内容脚本加载顺序（仅记录；新版 manifest 为 content.js + focus-mode.js）
  for (const cs of mf.content_scripts || []) {
    if (Array.isArray(cs.js) && cs.js.length) {
      info('content_scripts 加载顺序', `${JSON.stringify(cs.js)} all_frames=${cs.all_frames}`)
    }
  }

  // HTML / CSS 本地资源引用
  const htmlCssMissing = []
  for (const rel of allFiles.map((f) => f.replace(/\\/g, '/'))) {
    const abs = path.join(EXT, rel)
    const dir = path.dirname(abs)
    if (/\.html?$/i.test(rel)) {
      const text = fs.readFileSync(abs, 'utf8')
      const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi
      let m
      while ((m = re.exec(text))) {
        const raw = m[1].trim()
        if (!raw || /^(?:[a-z]+:|\/\/|#)/i.test(raw)) continue
        if (/^(?:data|javascript|mailto|chrome-extension):/i.test(raw)) continue
        const clean = raw.split(/[?#]/)[0]
        if (!clean) continue
        const target = path.resolve(dir, clean)
        const norm = process.platform === 'win32' ? (x) => x.toLowerCase() : (x) => x
        if (!norm(target).startsWith(norm(EXT) + path.sep) || !fs.existsSync(target)) {
          htmlCssMissing.push(`${rel} -> ${clean}`)
        } else {
          referenced.add(path.relative(EXT, target).replace(/\\/g, '/'))
        }
      }
    } else if (/\.css$/i.test(rel)) {
      const text = fs.readFileSync(abs, 'utf8')
      const re = /url\(\s*["']?([^"')]+)["']?\s*\)/gi
      let m
      while ((m = re.exec(text))) {
        const raw = m[1].trim()
        if (!raw || /^(?:data:|https?:|\/\/|#|blob:)/i.test(raw)) continue
        const clean = raw.split(/[?#]/)[0]
        const target = path.resolve(dir, clean)
        if (!fs.existsSync(target)) htmlCssMissing.push(`${rel} -> ${clean}`)
        else referenced.add(path.relative(EXT, target).replace(/\\/g, '/'))
      }
    }
  }
  add('HTML/CSS 引用的本地资源存在', htmlCssMissing.length === 0, htmlCssMissing.slice(0, 5).join('；'))

  // JS 动态引用（executeScript files / runtime.getURL）
  const dyn = []
  for (const rel of allFiles.filter((f) => f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(EXT, rel), 'utf8')
    const filesRe = /files\s*:\s*\[([^\]]*)\]/g
    let m
    while ((m = filesRe.exec(text))) {
      for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) {
        const v = s[1]
        if (/\.(?:js|css|html?)$/i.test(v)) dyn.push(v)
      }
    }
    const urlRe = /getURL\(\s*['"]([^'"]+)['"]\s*\)/g
    while ((m = urlRe.exec(text))) dyn.push(m[1])
  }
  const missingDyn = []
  for (const v of dyn) {
    const clean = String(v).split(/[?#]/)[0]
    if (!clean) continue
    const abs = safeRel(EXT, clean)
    if (!abs || !fs.existsSync(abs)) missingDyn.push(clean)
    else if (fileSet.has(clean.replace(/^\.\//, ''))) referenced.add(clean.replace(/^\.\//, ''))
  }
  add(`JS 动态引用的 ${dyn.length} 个资源存在`, missingDyn.length === 0, missingDyn.slice(0, 5).join('；'))

  // JS 语法
  const jsFiles = allFiles.filter((f) => f.endsWith('.js'))
  const badSyntax = []
  for (const rel of jsFiles) {
    const r = spawnSync(process.execPath, ['--check', path.join(EXT, rel)], { encoding: 'utf8', timeout: 30000 })
    if (r.status !== 0) {
      const line = `${r.stderr || ''}\n${r.stdout || ''}`.split(/\r?\n/).map((x) => x.trim()).find((x) => x && !/^Node\.js v/.test(x)) || 'node --check 失败'
      badSyntax.push(`${rel}: ${line}`)
    }
  }
  add(`扩展内 ${jsFiles.length} 个 JS 语法合法`, badSyntax.length === 0, badSyntax.slice(0, 3).join('；'))

  // 未被引用的文件（仅提醒）
  const unreferenced = allFiles.map((f) => f.replace(/\\/g, '/')).filter((f) => !referenced.has(f))
  if (unreferenced.length) warn('存在未被 manifest/HTML/CSS/JS 引用的扩展文件', unreferenced.join(', '))

  // 版本对照（仅提示）
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'app', 'package.json'), 'utf8'))
    if (pkg.version && String(pkg.version) !== String(mf.version)) {
      info('扩展版本与 app 版本不同（扩展独立版本号，不阻断）', `extension=${mf.version} app=${pkg.version}`)
    } else {
      info('扩展版本与 app 版本一致', String(mf.version || ''))
    }
  } catch {}

  info('扩展目录', `${EXT}（${allFiles.length} 个文件）`)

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
    console.log('=== check-extension 汇总 ===')
    console.log(`  ${pass} 通过 / ${fail} 失败 / ${warnCount} 提醒 / ${infoCount} 信息（共 ${results.length} 项）`)
    if (fail) {
      console.log('❌ 失败项：')
      for (const r of results.filter((x) => x.status === 'fail')) console.log(`  - ${r.name}${r.detail ? `：${r.detail}` : ''}`)
    }
  }
  process.exit(fail ? 1 : 0)
}

main()
