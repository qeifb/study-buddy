'use strict'

// 应用署名与数字认证模块
// 说明：作者签名以编码形式内嵌在代码中（不在界面与文档中展示），用于应用元数据校验与防盗版去署名。

const AUTHOR = 'qeifb'
const COPYRIGHT = 'Copyright © 2026 qeifb. All rights reserved.'
// 数字签名标记：与 app/package.json 的 signature 字段配套；被改动即视为未授权副本
const SIGNATURE = 'SB-SIG-2026-QEIFB-4C9E7A1D'

// 内置数字签名（十六进制编码存放，避免被直接检索：对应 hiddenSign() 解码结果）
const _SIG_HEX = '71696e6368656e626569'

function hiddenSign() {
  try { return Buffer.from(_SIG_HEX, 'hex').toString('utf8') } catch { return '' }
}

function getBrand() {
  return { author: AUTHOR, copyright: COPYRIGHT, signature: SIGNATURE }
}

// 校验 package.json 对象与原始文本中的署名/版权/签名标记 + 内置签名完整性
function verifyIntegrity(pkg, packageJsonText) {
  const issues = []
  const p = pkg && typeof pkg === 'object' ? pkg : {}
  const authorName = p.author && typeof p.author === 'object' ? String(p.author.name || '') : String(p.author || '')
  if (!authorName.includes(AUTHOR)) issues.push('author')
  if (p.signature !== SIGNATURE) issues.push('signature-field')
  if (typeof packageJsonText === 'string' && packageJsonText && !packageJsonText.includes(SIGNATURE)) issues.push('signature-marker')
  if (!hiddenSign()) issues.push('signature-integrity')
  return { ok: issues.length === 0, issues, brand: getBrand() }
}

module.exports = { AUTHOR, COPYRIGHT, SIGNATURE, getBrand, hiddenSign, verifyIntegrity }
