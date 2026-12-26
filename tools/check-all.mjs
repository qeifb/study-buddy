#!/usr/bin/env node
// 学伴答疑 · 总门禁（005 固化）
// 汇总：A .cmd / B .ps1 / 静态自检（C/D/E/G/H/I/V）/ J 静态自检可运行性
// 输出「N 通过 / M 失败 / K 不适用」，有失败退出码 1。

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')

const SKIP_DIRS = [
  'node_modules', '.git', 'data', 'runtime', 'browser-profile', 'pyenv', 'models',
  '.dsh-meow', '.dsh-pilot', '.agents', '_lab', '_devtools', 'dist', 'archive',
  'tmp-test', '.drafts', '.trash',
]

function walkFiles(dir, rel = '', out = []) {
  let entries
  try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (SKIP_DIRS.includes(entry.name)) continue
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) walkFiles(dir, next, out)
    else out.push(next)
  }
  return out
}

const results = []
const add = (group, name, ok, detail) => {
  results.push({ group, name, status: ok ? 'pass' : 'fail', detail: detail || '' })
}
const addNa = (group, name, detail) => {
  results.push({ group, name, status: 'na', detail: detail || '' })
}

const files = walkFiles(ROOT)

// A. .cmd 文件：GBK + CRLF（无文件记 N/A）
const cmdFiles = files.filter((f) => f.endsWith('.cmd'))
if (!cmdFiles.length) {
  addNa('A', '.cmd 文件编码/换行', '当前项目无 .cmd 文件')
} else {
  for (const rel of cmdFiles) {
    const buf = fs.readFileSync(path.join(ROOT, rel))
    const text = buf.toString('latin1')
    const crlf = (text.match(/\r\n/g) || []).length
    const loneLF = (text.match(/(?<!\r)\n/g) || []).length
    add('A', `${rel} 换行`, loneLF === 0 && crlf > 0, `CRLF=${crlf} 单独LF=${loneLF}`)
    const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF
    const hasNonAscii = buf.some((b) => b > 0x7F)
    let isUtf8 = true
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { isUtf8 = false }
    add('A', `${rel} 编码`, !hasBom && (!hasNonAscii || !isUtf8), hasBom ? 'UTF-8 BOM' : !hasNonAscii ? '纯 ASCII' : isUtf8 ? 'UTF-8（应为 GBK）' : 'GBK')
  }
}

// B. .ps1 文件：换行（无文件记 N/A）
const ps1Files = files.filter((f) => f.endsWith('.ps1'))
if (!ps1Files.length) {
  addNa('B', '.ps1 文件换行', '当前项目无 .ps1 文件')
} else {
  for (const rel of ps1Files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    const crlf = (text.match(/\r\n/g) || []).length
    const loneLF = (text.match(/(?<!\r)\n/g) || []).length
    add('B', `${rel} 换行`, crlf > 0 || loneLF === 0, `CRLF=${crlf} 单独LF=${loneLF}`)
  }
}

// J. 子进程跑 check-static.mjs
const staticPath = path.join(__dirname, 'check-static.mjs')
const staticRun = spawnSync(process.execPath, [staticPath, '--json'], {
  cwd: ROOT,
  encoding: 'utf8',
  timeout: 120000,
})
let staticData = null
try {
  staticData = JSON.parse(String(staticRun.stdout || '').trim())
} catch {}

if (staticData && Array.isArray(staticData.results)) {
  for (const r of staticData.results) results.push(r)
  add(
    'J',
    `静态自检 check-static.mjs（${staticData.results.filter((r) => r.status === 'pass').length} 项通过）`,
    staticRun.status === 0 && staticData.fail === 0,
    staticRun.status === 0 ? 'exit 0' : `exit ${staticRun.status}，静态自检有 ${staticData.fail} 项失败`,
  )
} else {
  add('J', '静态自检 check-static.mjs', false, `无法取得静态自检结果（exit ${staticRun.status}）：${String(staticRun.stderr || staticRun.stdout || '').trim().slice(0, 200)}`)
}

// 输出
const icon = { pass: '✅', fail: '❌', na: '⏭' }
for (const r of results) {
  console.log(`${icon[r.status] || '•'} [${r.group}] ${r.name}${r.detail ? `  — ${r.detail}` : ''}`)
}
const pass = results.filter((r) => r.status === 'pass').length
const fail = results.filter((r) => r.status === 'fail').length
const na = results.filter((r) => r.status === 'na').length
console.log('')
console.log('=== 总门禁汇总 ===')
console.log(`  ${pass} 通过 / ${fail} 失败 / ${na} 不适用（共 ${results.length} 项）`)
if (fail) {
  console.log('❌ 失败项：')
  for (const r of results.filter((x) => x.status === 'fail')) {
    console.log(`  - [${r.group}] ${r.name}${r.detail ? `：${r.detail}` : ''}`)
  }
}
process.exit(fail ? 1 : 0)
