#!/usr/bin/env node
// 学伴答疑 · 静态自检（005 固化）
// 检查：JS 语法、JSON 可解析、扩展 manifest（B14 范围外记 N/A）、必需文件、
// 危险文件/目录残留、临时脚本、.log/settings.json 不入库、qa 脚本健康（无 qa 记 N/A）、版本号真源。

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const ROOT = path.resolve(__dirname, '..')

export const SKIP_DIRS = [
  'node_modules', '.git', 'data', 'runtime', 'browser-profile', 'pyenv', 'models',
  '.dsh-meow', '.dsh-pilot', '.agents', '_lab', '_devtools', 'dist', 'archive',
  'tmp-test', '.drafts', '.trash',
]

export function walkFiles(root = ROOT, rel = '', out = []) {
  let entries
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SKIP_DIRS.includes(entry.name)) continue
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) walkFiles(root, next, out)
    else out.push(next)
  }
  return out
}

// 本版本必需文件：原版 H 组 17 项中保留 3 项 + 本版本 8 模块骨架新增 23 项
export const REQUIRED_FILES = [
  'app/main.js',
  'app/preload.js',
  'app/package.json',
  'app/close-dialog.js',
  'app/assets/app.ico',
  'app/assets/tray.ico',
  'app/assets/tray-icon.png',
  'app/core/paths.js',
  'app/core/settings.js',
  'app/core/extserver.js',
  'app/core/expert.js',
  'app/core/safe-open.js',
  'app/core/store.js',
  'app/core/ai.js',
  'app/core/token-stats.js',
  'app/ipc/app.js',
  'app/ipc/settings.js',
  'app/ipc/chat.js',
  'app/renderer/index.html',
  'app/renderer/icons.js',
  'app/renderer/app.js',
  'app/renderer/loading-ui.js',
  'app/renderer/style.css',
  'app/renderer/close-dialog.html',
  'tools/check-static.mjs',
  'tools/check-all.mjs',
]

const DANGER = [
  [/node_modules/, 'node_modules'],
  [/^data\//, 'data/'],
  [/^runtime\//, 'runtime'],
  [/browser-profile/, 'browser-profile'],
  [/pyenv|tools\/models/, 'pyenv/models'],
  [/^(?!tools\/(pyenv|vendor)\/)(.*\/)?_[^/]+\.(mjs|js|txt|cmd)$/, '临时脚本'],
  [/\.log$/, '日志'],
  [/settings\.json/, 'settings.json'],
]

function walkDirFiles(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const abs = path.join(cur, entry.name)
      if (entry.isDirectory()) stack.push(abs)
      else out.push(abs)
    }
  }
  return out
}

export function runStaticChecks() {
  const results = []
  const add = (group, name, ok, detail) => {
    results.push({ group, name, status: ok ? 'pass' : 'fail', detail: detail || '' })
  }
  const addNa = (group, name, detail) => {
    results.push({ group, name, status: 'na', detail: detail || '' })
  }

  const files = walkFiles(ROOT)

  // C. JS/MJS 语法
  const jsFiles = files.filter((f) => /\.(js|mjs)$/.test(f))
  if (!jsFiles.length) {
    addNa('C', 'JS/MJS 语法', '未发现 JS/MJS 文件')
  } else {
    const failed = []
    for (const rel of jsFiles) {
      const abs = path.join(ROOT, rel)
      const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 30000 })
      if (r.status !== 0) {
        const errLine = `${r.stderr || ''}\n${r.stdout || ''}`
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l && !/^Node\.js v/.test(l)) || 'node --check 失败'
        failed.push(`${rel}: ${errLine}`)
      }
    }
    add('C', `全部 ${jsFiles.length} 个 JS/MJS 语法`, failed.length === 0, failed.length ? failed.slice(0, 3).join('；') : 'node --check 全部 exit 0')
  }

  // D. JSON 可解析（package-lock 单独在版本号检查中解析）
  const jsonFiles = files.filter((f) => f.endsWith('.json') && !f.endsWith('package-lock.json'))
  if (!jsonFiles.length) {
    addNa('D', 'JSON 可解析', '未发现 JSON 文件')
  } else {
    const failed = []
    for (const rel of jsonFiles) {
      try {
        JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
      } catch (err) {
        failed.push(`${rel}: ${err && err.message ? err.message : err}`)
      }
    }
    add('D', `全部 ${jsonFiles.length} 个 JSON 可解析`, failed.length === 0, failed.length ? failed.slice(0, 3).join('；') : jsonFiles.join(', '))
  }

  // E. 扩展 manifest（B14 范围外：不存在记 N/A，不记失败）
  const manifestRel = 'app/extension/manifest.json'
  const manifestAbs = path.join(ROOT, manifestRel)
  if (!fs.existsSync(manifestAbs)) {
    const why = 'manifest 不存在（B14 范围外）；本版本版本号只有两处：package.json + 界面（运行时 app.getVersion()）'
    for (const name of ['manifest.name', 'manifest.version', 'manifest 引用文件全部存在', '无下划线开头文件名']) {
      addNa('E', name, why)
    }
  } else {
    let mf = null
    try {
      mf = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'))
    } catch (err) {
      add('E', 'manifest 可解析', false, err && err.message ? err.message : String(err))
    }
    if (mf) {
      add('E', 'manifest.name', Boolean(mf.name), mf.name || '')
      add('E', 'manifest.version', Boolean(mf.version), mf.version || '')
      const refs = []
      if (mf.background && mf.background.service_worker) refs.push(mf.background.service_worker)
      for (const cs of mf.content_scripts || []) {
        for (const js of cs.js || []) refs.push(js)
      }
      if (mf.action && mf.action.default_popup) refs.push(mf.action.default_popup)
      const extDir = path.join(ROOT, 'app/extension')
      const missingRefs = refs.filter((r) => !fs.existsSync(path.join(extDir, r)))
      add('E', `manifest 引用的 ${refs.length} 个文件全部存在`, missingRefs.length === 0, missingRefs.slice(0, 3).join(', '))
      const badNames = walkDirFiles(extDir).filter((abs) => path.basename(abs).startsWith('_')).map((abs) => path.relative(extDir, abs))
      add('E', '无下划线开头的文件名（Edge 会拒绝整包）', badNames.length === 0, badNames.slice(0, 3).join(', '))
      let pkgVersion = ''
      try { pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package.json'), 'utf8')).version || '' } catch {}
      add('E', 'package.version === manifest.version', Boolean(pkgVersion) && pkgVersion === mf.version, `${pkgVersion || '?'} vs ${mf.version || '?'}`)
    }
  }

  // H. 必需文件
  const missingRequired = REQUIRED_FILES.filter((rel) => !fs.existsSync(path.join(ROOT, rel)))
  add(
    'H',
    `必需文件 ${REQUIRED_FILES.length} 项全部存在`,
    missingRequired.length === 0,
    missingRequired.length ? `缺少 ${missingRequired.length} 项：${missingRequired.slice(0, 5).join(', ')}${missingRequired.length > 5 ? ' …' : ''}` : `${REQUIRED_FILES.length} 项全部存在`,
  )

  // G. 危险文件 / 目录残留
  // ★ 豁免：evidence/ 是「测试取证目录」，日志/截图本身就是它要保留的证据。
  //   门禁「.log 不入库」的本意是防止 app.log 这类运行时日志污染源码树，
  //   而不是禁止测试把取证日志放进 evidence/。这里按目录豁免，不放宽其它规则。
  const EVIDENCE_EXEMPT = /^evidence\//
  for (const [re, name] of DANGER) {
    const hit = files.filter((f) => {
      if (!re.test(f)) return false
      // 只对「日志」这一类豁免 evidence/；临时脚本、settings.json 等仍然全盘检查
      if (name === '日志' && EVIDENCE_EXEMPT.test(f)) return false
      return true
    })
    add('G', `无 ${name}`, hit.length === 0, hit.length ? hit.slice(0, 3).join(', ') : '')
  }

  // I. qa 脚本健康（无 qa 目录记 N/A，不记为通过）
  const qaDir = path.join(ROOT, 'qa')
  const qaFiles = files.filter((f) => f.startsWith('qa/') && /\.(mjs|js|cjs)$/.test(f))
  if (!fs.existsSync(qaDir) || qaFiles.length === 0) {
    addNa('I', 'qa 脚本引用文件检查', 'qa/ 目录不存在或其中没有脚本 → 尚无 qa 脚本，不记为通过')
  } else {
    const missing = []
    for (const rel of qaFiles) {
      let text = ''
      try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8') } catch { continue }
      const refs = text.match(/app\/[A-Za-z0-9_./-]+\.(?:js|mjs|html|css|json|ico)/g) || []
      for (const ref of refs) {
        if (!fs.existsSync(path.join(ROOT, ref))) missing.push(`${rel} -> ${ref}`)
      }
    }
    add('I', `qa 脚本引用的 app 文件都存在（检查 ${qaFiles.length} 个）`, missing.length === 0, missing.slice(0, 3).join('；'))
  }

  // V. 版本号真源（package.json 单真源 + 界面运行时派生）
  let pkg = null
  let lock = null
  try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package.json'), 'utf8')) } catch {}
  try { lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package-lock.json'), 'utf8')) } catch {}
  const pkgVer = pkg && pkg.version
  const lockTopVer = lock && lock.version
  const lockRootVer = lock && lock.packages && lock.packages[''] && lock.packages[''].version
  add(
    'V',
    '版本号同步：package.json === package-lock.json',
    Boolean(pkgVer) && pkgVer === lockTopVer && pkgVer === lockRootVer,
    `${pkgVer || '?'} / ${lockTopVer || '?'} / ${lockRootVer || '?'}`,
  )

  const rendererApp = (() => {
    try { return fs.readFileSync(path.join(ROOT, 'app/renderer/app.js'), 'utf8') } catch { return '' }
  })()
  const ipcApp = (() => {
    try { return fs.readFileSync(path.join(ROOT, 'app/ipc/app.js'), 'utf8') } catch { return '' }
  })()
  const versionChainOk = /api\.info\s*\(/.test(rendererApp) &&
    /info\.version/.test(rendererApp) &&
    /app\.getVersion\s*\(/.test(ipcApp) &&
    !/['"`]v?\d+\.\d+\.\d+['"`]/.test(rendererApp)
  add(
    'V',
    '版本号链路：界面取 api.info()，主进程取 app.getVersion()，界面不硬编码',
    versionChainOk,
    versionChainOk ? 'renderer/app.js → api.info() → ipc/app.js app.getVersion()' : '链路缺失或界面出现硬编码版本号',
  )

  return results
}

function printResults(results) {
  const icon = { pass: '✅', fail: '❌', na: '⏭' }
  for (const r of results) {
    console.log(`${icon[r.status] || '•'} [${r.group}] ${r.name}${r.detail ? `  — ${r.detail}` : ''}`)
  }
  const pass = results.filter((r) => r.status === 'pass').length
  const fail = results.filter((r) => r.status === 'fail').length
  const na = results.filter((r) => r.status === 'na').length
  console.log('')
  console.log('=== check-static 汇总 ===')
  console.log(`  ${pass} 通过 / ${fail} 失败 / ${na} 不适用（共 ${results.length} 项）`)
  if (fail) {
    console.log('❌ 失败项：')
    for (const r of results.filter((x) => x.status === 'fail')) console.log(`  - [${r.group}] ${r.name}${r.detail ? `：${r.detail}` : ''}`)
  }
  return { pass, fail, na, total: results.length }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
if (isMain) {
  const results = runStaticChecks()
  if (process.argv.includes('--json')) {
    const pass = results.filter((r) => r.status === 'pass').length
    const fail = results.filter((r) => r.status === 'fail').length
    const na = results.filter((r) => r.status === 'na').length
    process.stdout.write(JSON.stringify({ results, pass, fail, na, total: results.length }))
    process.exit(fail ? 1 : 0)
  }
  const summary = printResults(results)
  process.exit(summary.fail ? 1 : 0)
}
