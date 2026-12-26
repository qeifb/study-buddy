#!/usr/bin/env node
/**
 * 危险文件与敏感信息扫描（050 新增，适配新版布局；只读检查，不打印密钥内容）。
 *
 * 对照原版 tools/check-secrets.mjs，但只扫描「交付范围」：
 *   · app/（排除 node_modules、vendor 第三方发行文件、data、runtime）
 *   · extension/
 *   · build/
 *   · tools/ 下的文本脚本（排除本脚本自身与二进制/音视频/大文件）
 * 不扫描仓库根目录的测试产物、evidence、data、session-logs，避免把真实运行数据当交付内容。
 *
 * 规则：API Key 形态、硬编码密钥赋值、GitHub/AWS Token、私钥头、
 *       本机用户绝对路径、交付范围内混入 settings.json/chats.json/日志/API key 文件。
 *
 * 用法：node tools/check-secrets.mjs [--json]
 * 退出码：0 = 未发现可疑内容；1 = 有命中
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const SELF_REL = 'tools/check-secrets.mjs'

const SKIP_DIRS_ROOT = new Set(['node_modules', 'data', 'runtime', 'dist', 'evidence', 'session-logs', 'screenshots', '.screenshots', '.git', 'browser-profile', 'pyenv', 'models', '__pycache__'])
const APP_SKIP = new Set(['node_modules', 'vendor', 'data', 'runtime', 'dist', 'dist-out'])
const TEXT_EXT = /\.(?:js|mjs|cjs|json|md|cmd|ps1|py|html|css|txt|yml|yaml|cs)$/i
const MAX_SCAN_BYTES = 1024 * 1024

function walk(dir, rel = '', out = [], skipSet = SKIP_DIRS_ROOT) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const it of ents) {
    if (it.isDirectory() && skipSet.has(it.name)) continue
    if (it.isDirectory() && it.name.startsWith('.') && rel === '') continue
    const r = rel ? rel + '/' + it.name : it.name
    if (it.isDirectory()) walk(path.join(dir, it.name), r, out, skipSet)
    else out.push(r)
  }
  return out
}

function collectDeliveryFiles() {
  const files = []
  // app/（排除第三方 vendor 发行文件与运行环境；vendor 完整性由 check-packaging 检查）
  for (const f of walk(path.join(ROOT, 'app'), '', [], APP_SKIP)) files.push('app/' + f)
  // extension
  for (const f of walk(path.join(ROOT, 'extension'), '', [], new Set(['node_modules', '.git']))) files.push('extension/' + f)
  // build
  for (const f of walk(path.join(ROOT, 'build'), '', [], new Set(['node_modules', '.git']))) files.push('build/' + f)
  // tools：仅文本脚本，排除本脚本
  for (const f of walk(path.join(ROOT, 'tools'), '', [], new Set(['node_modules', 'pyenv', 'models', '__pycache__', '.git']))) {
    const rel = 'tools/' + f
    if (rel === SELF_REL) continue
    if (!TEXT_EXT.test(f)) continue
    files.push(rel)
  }
  return files
}

function main() {
  const files = collectDeliveryFiles()
  const username = String(process.env.USERNAME || process.env.USER || '').trim()
  const rules = [
    { id: 'api-key-like', desc: 'API Key 形态（sk-…）', re: /sk-[A-Za-z0-9]{16,}/ },
    { id: 'hardcoded-secret', desc: '硬编码密钥/密码/Token 赋值', re: /(?:api[_-]?key|apikey|secret|password|passwd|auth[_-]?token|access[_-]?token)\s*[:=]\s*['"](?!(?:[^'"]*(?:example|test|fake|dummy|placeholder|redacted|old-key|keep-me|your[_-]?key|xxx))[^'"]*['"])[^'"]{16,}['"]/i },
    { id: 'github-token', desc: 'GitHub Token 形态', re: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
    { id: 'aws-key', desc: 'AWS AccessKey 形态', re: /AKIA[0-9A-Z]{16}/ },
    { id: 'private-key', desc: '私钥文件头', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  ]
  if (username) {
    const esc = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    rules.push({ id: 'local-user-path', desc: '本机用户绝对路径（泄露用户名）', re: new RegExp(`[A-Za-z]:[\\\\/]+Users[\\\\/]+${esc}(?:[\\\\/]|$)`, 'i') })
  }

  const violations = []
  const forbiddenFiles = []
  let scanned = 0

  for (const rel of files) {
    const abs = path.join(ROOT, rel)
    let st = null
    try { st = fs.statSync(abs) } catch { continue }
    if (!st.isFile()) continue
    const base = path.basename(rel)
    if (/^(?:settings|chats|token-stats)\.json$/i.test(base) || /^API key/i.test(base)) {
      forbiddenFiles.push(rel)
      continue
    }
    if (/\.log$/i.test(base) || /\.tmp$/i.test(base)) {
      forbiddenFiles.push(rel)
      continue
    }
    if (!TEXT_EXT.test(rel)) continue
    if (st.size > MAX_SCAN_BYTES) continue
    let text = ''
    try { text = fs.readFileSync(abs, 'utf8') } catch { continue }
    scanned++
    for (const rule of rules) {
      if (rule.re.test(text)) {
        const idx = text.search(rule.re)
        const line = text.slice(0, idx).split('\n').length
        violations.push({ file: rel, rule: rule.id, desc: rule.desc, line })
      }
    }
  }

  const results = []
  results.push({ name: `扫描交付范围 ${files.length} 个文件（文本 ${scanned} 个）`, status: 'pass', detail: 'app(不含 vendor) + extension + build + tools 文本' })
  for (const f of forbiddenFiles) results.push({ name: '交付范围混入用户数据/日志文件', status: 'fail', detail: f })
  if (!forbiddenFiles.length) results.push({ name: '交付范围无 settings.json / chats.json / 日志 / API key 文件', status: 'pass', detail: '' })
  for (const v of violations) results.push({ name: `疑似敏感内容 [${v.desc}]`, status: 'fail', detail: `${v.file}:${v.line}（内容已脱敏不展示）` })
  if (!violations.length) results.push({ name: '未发现 API Key / 硬编码密钥 / 本机用户路径', status: 'pass', detail: '' })

  const pass = results.filter((r) => r.status === 'pass').length
  const fail = results.filter((r) => r.status === 'fail').length
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ results, pass, fail, violations, forbiddenFiles }, null, 2))
  } else {
    for (const r of results) console.log(`${r.status === 'pass' ? '✅' : '❌'} ${r.name}${r.detail ? `  — ${r.detail}` : ''}`)
    console.log('')
    console.log('=== check-secrets 汇总 ===')
    console.log(`  ${pass} 通过 / ${fail} 失败（共 ${results.length} 项）`)
  }
  process.exit(fail ? 1 : 0)
}

main()
