#!/usr/bin/env node
// 学伴答疑 · Windows 代码签名验签脚本（只读，不修改任何文件）
// 用法：
//   node tools/verify-signature.mjs <exe 或安装包路径> [更多路径...]
//   node tools/verify-signature.mjs --self-test      # 自测：未签名负控 + 系统已签名正控 + 不存在路径错误
// 说明：
//   - 通过 PowerShell Get-AuthenticodeSignature 读取 PE 的 Authenticode 签名状态；
//   - 退出码：0=全部 Valid（已签名且证书链/时间戳有效）；1=存在未签名或签名无效；2=用法错误或文件不存在；3=环境异常。
//   - 本脚本仅用于验收/发布前自检；它不负责签名。签名由 electron-builder 在配置了证书环境变量时自动完成。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'

const args = process.argv.slice(2)
const isSelfTest = args.includes('--self-test')

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'" }

function probeSignature(file) {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$p=" + psQuote(file),
    "$sig = Get-AuthenticodeSignature -LiteralPath $p",
    "$out = [ordered]@{ status = [string]$sig.Status; statusMessage = [string]$sig.StatusMessage; signerSubject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; signerThumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' }; timeStamper = if ($sig.TimeStamperCertificate) { [string]$sig.TimeStamperCertificate.Subject } else { '' } }",
    "$out | ConvertTo-Json -Compress",
  ].join('; ')
  // 优先用 PowerShell 7（pwsh）：Windows PowerShell 5.1 在从 pwsh 7 继承的 PSModulePath 下可能无法自动加载 Security 模块。
  // 没有 pwsh 的机器回退到 powershell.exe（需清理继承的 PSModulePath，避免模块自动加载失败）。
  const shells = [
    { exe: 'pwsh', env: process.env },
    { exe: 'powershell.exe', env: { ...process.env, PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules' } },
  ]
  let r = null
  for (const sh of shells) {
    r = spawnSync(sh.exe, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: sh.env })
    if (!r.error && r.status === 0 && String(r.stdout || '').trim()) break
  }
  if (!r) return { ok: false, error: '未找到 pwsh 或 powershell.exe' }
  if (r.error) return { ok: false, error: String(r.error && r.error.message || r.error) }
  const text = String(r.stdout || '').trim()
  if (r.status !== 0 || !text) return { ok: false, error: (String(r.stderr || '').trim() || ('powershell exit ' + r.status)).slice(0, 300) }
  try { const j = JSON.parse(text); return { ok: true, ...j } } catch (e) { return { ok: false, error: '无法解析 PowerShell 输出：' + text.slice(0, 200) } }
}

function checkFile(file) {
  const res = { file, exists: false, signed: false, valid: false, status: '', signer: '', thumbprint: '', error: '' }
  if (!fs.existsSync(file)) { res.error = '文件不存在'; return res }
  res.exists = true
  const p = probeSignature(file)
  if (!p.ok) { res.error = p.error; return res }
  res.status = p.status || ''
  res.signer = p.signerSubject || ''
  res.thumbprint = p.signerThumbprint || ''
  res.signed = Boolean(p.signerSubject)
  res.valid = p.status === 'Valid'
  return res
}

function fmt(r) {
  if (!r.exists) return '✗ ' + r.file + ' → 文件不存在'
  if (r.error) return '✗ ' + r.file + ' → 无法验签：' + r.error
  if (r.valid) return '✅ ' + r.file + ' → 已签名且有效（Valid）｜签名者：' + r.signer + '｜指纹：' + (r.thumbprint || '').slice(0, 16) + '…'
  if (!r.signed) return '⚠ ' + r.file + ' → 未签名（' + r.status + '）：当前构建未配置代码签名证书'
  return '✗ ' + r.file + ' → 有签名但无效（' + r.status + '）：' + r.signer
}

if (isSelfTest) {
  let failed = 0
  const expect = (name, cond, detail) => { console.log((cond ? '  ✓ ' : '  ✗ ') + name + (detail ? ' :: ' + detail : '')); if (!cond) failed++ }
  console.log('=== verify-signature 自测 ===')
  // 负控 1：未签名的 exe（工作区安装版 v1.16.5，长期存在的已知未签名样本）
  const unsignedSample = 'E:/StudyBuddy-Contest/StudyBuddy.exe'
  if (fs.existsSync(unsignedSample)) { const r = checkFile(unsignedSample); expect('未签名样本 → status=NotSigned 且 valid=false', r.exists && !r.valid && r.status === 'NotSigned', fmt(r)) } else { console.log('  (跳过未签名样本：' + unsignedSample + ' 不存在)') }
  // 负控 2：不存在的文件 → 必须报错而不是通过
  const missing = checkFile('E:/StudyBuddy-Contest/__no_such_file__.exe'); expect('不存在的文件 → exists=false 且 valid=false', !missing.exists && !missing.valid, fmt(missing))
  // 正控：系统自带已签名 PE → 必须识别为 Valid 且有签名者
  const signedSample = 'C:/Windows/System32/notepad.exe'
  if (fs.existsSync(signedSample)) { const r = checkFile(signedSample); expect('系统已签名样本 → status=Valid 且 signer 非空', r.valid && r.signed && /Microsoft/i.test(r.signer), fmt(r)) } else { expect('系统已签名样本存在', false, signedSample) }
  console.log(failed ? '自测失败 ' + failed + ' 项' : '自测全部通过')
  process.exit(failed ? 1 : 0)
}

if (!args.length) { console.error('用法：node tools/verify-signature.mjs <exe 或安装包路径> [更多路径...] | --self-test'); process.exit(2) }
let anyBad = false; let anyEnvErr = false
for (const f of args) { const r = checkFile(f); console.log(fmt(r)); if (!r.exists) { anyBad = true } else if (r.error) { anyEnvErr = true; anyBad = true } else if (!r.valid) { anyBad = true } }
process.exit(anyEnvErr ? 3 : (anyBad ? 1 : 0))
