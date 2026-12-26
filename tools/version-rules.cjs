'use strict'
// v1.17.2 版本号规则（用户 2026-12-27 定案）
// 版本号 = 大.中.小 三段正整数；小阶段 ≤100，中阶段 ≤1000；任何一段个位数为 0（10/20/…/100）非法，进位时跳过。
function parseVersion(v) {
  const s = String(v === undefined || v === null ? '' : v).trim()
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(s)
  if (!m) return null
  const major = Number(m[1]), minor = Number(m[2]), small = Number(m[3])
  if (![major, minor, small].every((n) => Number.isSafeInteger(n) && n > 0)) return null
  return { major, minor, small, raw: s }
}
function formatVersion(p) { return `${p.major}.${p.minor}.${p.small}` }
function versionProblems(v) {
  const p = parseVersion(v)
  if (!p) return ['format']
  const out = []
  if (p.small > 100) out.push('small>100')
  if (p.minor > 1000) out.push('minor>1000')
  if (p.small % 10 === 0) out.push('small-multiple-of-10')
  if (p.minor % 10 === 0) out.push('minor-multiple-of-10')
  if (p.major % 10 === 0) out.push('major-multiple-of-10')
  return out
}
function isValidVersion(v) { return versionProblems(v).length === 0 }
function assertVersion(v) {
  const bad = versionProblems(v)
  if (bad.length) throw new Error(`版本号非法：${v}（${bad.join(',')}）`)
  return parseVersion(v)
}
function nextVersion(v) {
  const p = assertVersion(v)
  let major = p.major, minor = p.minor, small = p.small + 1
  // 归一化直到稳定：小阶段进位到中、中阶段进位到大，并跳过所有个位数为 0 的段值
  for (let guard = 0; guard < 10000; guard++) {
    let changed = false
    if (small > 100) { minor += 1; small = 1; changed = true }
    if (small % 10 === 0) { small += 1; changed = true }
    if (minor > 1000) { major += 1; minor = 1; small = 1; changed = true }
    if (minor % 10 === 0) { minor += 1; changed = true }
    if (major % 10 === 0) { major += 1; changed = true }
    if (!changed) break
  }
  const out = formatVersion({ major, minor, small })
  if (!isValidVersion(out)) throw new Error('nextVersion 未能归一到合法版本：' + out)
  return out
}
module.exports = { parseVersion, formatVersion, versionProblems, isValidVersion, assertVersion, nextVersion }
if (require.main === module) {
  const a = process.argv.slice(2)
  try {
    if (a[0] === 'next') { console.log(nextVersion(a[1] || '')); process.exit(0) }
    if (a[0] === 'check') { assertVersion(a[1] || ''); console.log('ok ' + a[1]); process.exit(0) }
    if (a[0] === 'is-valid') { console.log(isValidVersion(a[1] || '') ? 'true' : 'false'); process.exit(isValidVersion(a[1] || '') ? 0 : 1) }
    console.log('usage: version-rules.cjs next <v> | check <v> | is-valid <v>')
  } catch (e) { console.error(String(e && e.message || e)); process.exit(2) }
}
