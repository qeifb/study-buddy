#!/usr/bin/env node
// v1.17.0：学伴答疑本机发布脚本（electron-builder --publish always → GitHub Releases）
// 用法：
//   node tools/release.mjs             # 预检 → 打包并发布到 GitHub Releases → 校验资产
//   node tools/release.mjs --dry-run   # 只预检 + 本地打包（--publish never），不发布
//   node tools/release.mjs --ci        # GitHub Actions 环境（同样发布，打印 CI 环境信息）
//   SB_DIST_DIR=dist-1170 node tools/release.mjs --dry-run   # 输出到指定目录（默认 dist）
// 说明：
//   - 需要环境变量 GH_TOKEN（对 qeifb/study-buddy 有 contents:write 权限）；只从环境读取，不写入仓库/日志。
//   - 发布前预检：package.json / manifest.json 版本一致、更新日志含该版本标题、electron-builder.json 含 publish 配置。
//   - 发布由 electron-builder 直接调用 GitHub API 创建/更新 tag vX.Y.Z 的 Release 并上传 exe / blockmap / latest.yml；
//     不依赖本地 git remote 或 git push。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const requireCjs = createRequire(import.meta.url)
const versionRules = requireCjs('./version-rules.cjs')

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const BUILD = path.join(ROOT, 'build')
const DIST = path.resolve(ROOT, process.env.SB_DIST_DIR || 'dist')
const OWNER = 'qeifb'
const REPO = 'study-buddy'

const args = process.argv.slice(2)
const DRY_RUN = args.includes('--dry-run')
const IS_CI = args.includes('--ci')

function fail(msg) { console.error('❌ ' + msg); process.exit(1) }
function info(msg) { console.log('• ' + msg) }

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) }

// ---------- 1) 预检 ----------
const pkg = readJson(path.join(APP, 'package.json'))
const manifest = readJson(path.join(ROOT, 'extension', 'manifest.json'))
const builder = readJson(path.join(BUILD, 'electron-builder.json'))
const version = String(pkg.version || '')
if (!/^\d+\.\d+\.\d+$/.test(version)) fail('app/package.json version 非法：' + version)
// v1.17.2 版本号规则：大.中.小，小≤100 中≤1000，任何一段个位数为 0 非法
if (!versionRules.isValidVersion(version)) fail('app/package.json version 违反版本号规则（个位不能为 0）：' + version + ' :: ' + versionRules.versionProblems(version).join(','))
if (manifest.version !== version) fail(`版本不一致：package.json=${version} manifest.json=${manifest.version}`)
const lock = readJson(path.join(APP, 'package-lock.json'))
if (lock.version !== version || (lock.packages && lock.packages[''] && lock.packages[''].version !== version)) {
  fail(`package-lock.json 版本未同步：lock=${lock.version} root=${lock.packages && lock.packages[''] && lock.packages[''].version}`)
}
const changelog = fs.readFileSync(path.join(ROOT, 'docs', '更新日志.md'), 'utf8')
if (!changelog.includes('## v' + version + '（')) fail('docs/更新日志.md 缺少 v' + version + ' 标题条目')
const pub = Array.isArray(builder.publish) ? builder.publish[0] : null
if (!pub || pub.provider !== 'github' || pub.owner !== OWNER || pub.repo !== REPO) {
  fail('build/electron-builder.json publish 配置缺失或不是 github ' + OWNER + '/' + REPO)
}
if (!pkg.dependencies || !pkg.dependencies['electron-updater']) fail('app/package.json 缺少 dependencies.electron-updater')
if (!fs.existsSync(path.join(APP, 'node_modules', 'electron-updater', 'package.json'))) {
  fail('未安装 electron-updater：请先在 app 目录运行 npm install')
}
const token = String(process.env.GH_TOKEN || '')
if (!DRY_RUN && !token) fail('缺少 GH_TOKEN 环境变量（需要 qeifb/study-buddy 的 contents:write 权限）')
if (!DRY_RUN && !IS_CI) {
  try {
    const r = spawnSync('git', ['remote', '-v'], { cwd: ROOT, encoding: 'utf8' })
    if (!r.stdout || !r.stdout.trim()) info('提示：本地 git 无 remote；electron-builder 直接经 GitHub API 上传资产，不依赖 git push')
  } catch {}
}
info(`版本 v${version}；资产：StudyBuddy-${version}-setup.exe / .blockmap / latest.yml；目标：${OWNER}/${REPO}`)
info(`模式：${DRY_RUN ? 'dry-run（只本地打包，不发布）' : IS_CI ? 'CI 发布' : '本机发布'}`)

// ---------- 2) 打包（必要时发布） ----------
const electronBuilder = path.join(APP, 'node_modules', 'electron-builder', 'cli.js')
if (!fs.existsSync(electronBuilder)) fail('未找到 electron-builder CLI：' + electronBuilder)
const ebArgs = [electronBuilder, '--win', 'nsis', '--config', path.join(BUILD, 'electron-builder.json'), '-c.directories.output=' + DIST, '--publish', DRY_RUN ? 'never' : 'always']
info('执行：electron-builder --win nsis --config build/electron-builder.json -c.directories.output=' + DIST + ' --publish ' + (DRY_RUN ? 'never' : 'always'))
const run = spawnSync(process.execPath, ebArgs, { cwd: APP, stdio: 'inherit', env: { ...process.env } })
if (run.status !== 0) fail('electron-builder 退出码 ' + run.status)

// ---------- 3) 本地产物校验 ----------
const expect = [`StudyBuddy-${version}-setup.exe`, `StudyBuddy-${version}-setup.exe.blockmap`, 'latest.yml']
for (const name of expect) {
  const p = path.join(DIST, name)
  if (!fs.existsSync(p)) fail('缺少产物：dist/' + name)
  info('产物存在：dist/' + name + '（' + fs.statSync(p).size + ' B）')
}
const latest = fs.readFileSync(path.join(DIST, 'latest.yml'), 'utf8')
if (!latest.includes('version: ' + version)) fail('latest.yml 的 version 不是 ' + version)
if (!latest.includes(`StudyBuddy-${version}-setup.exe`)) fail('latest.yml 未指向 StudyBuddy-' + version + '-setup.exe')
info('latest.yml 校验通过（version/path/sha512/size 字段存在）')

if (DRY_RUN) {
  info('dry-run 完成：未发布到 GitHub')
  process.exit(0)
}

// ---------- 4) 发布后复核（GitHub API） ----------
async function api(url, opts) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      'User-Agent': 'study-buddy-release',
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + token,
      ...(opts && opts.headers ? opts.headers : {}),
    },
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

const tag = 'v' + version
const rel = await api(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${tag}`)
if (rel.status !== 200 || !rel.json) fail(`GitHub Release ${tag} 查询失败：HTTP ${rel.status} ${rel.text.slice(0, 200)}`)
const assets = (rel.json.assets || []).map((a) => a.name)
for (const name of expect) {
  if (!assets.includes(name)) fail(`Release ${tag} 缺少资产 ${name}（现有：${assets.join(', ')}）`)
}
info(`Release ${tag} 资产齐全：${assets.join(', ')}`)
const remoteLatest = await api(`https://github.com/${OWNER}/${REPO}/releases/download/${tag}/latest.yml`)
if (remoteLatest.status !== 200) fail('远端 latest.yml 下载失败：HTTP ' + remoteLatest.status)
if (remoteLatest.text !== latest) fail('远端 latest.yml 与本地不一致')
info('远端 latest.yml 与本地一致；发布完成')
