'use strict'

// B15 文本归一化（对齐原版 core/textnorm.js 行为规格，独立实现）
// 仅消除与语义无关的书写差异：全半角 / 空白 / 中文数字 / 钛泰→ti / 大小写 / GB→G。
// 用途：proofread 实体回验与检索 query、答疑选篇宽松匹配。不做同义替换（瑞龙→锐龙 不在这里处理）。

const CN_DIGIT = { 零: '0', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' }
const CN_SET = '零一二三四五六七八九十'

function toHalfWidth(input) {
  let out = ''
  const s = String(input == null ? '' : input)
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0)
    else if (code === 0x3000) out += ' '
    else out += s[i]
  }
  return out
}

function isCnDigit(ch) {
  return Object.prototype.hasOwnProperty.call(CN_DIGIT, ch)
}

// 把一段连续中文数字拆成多个数字段（处理连写多组数字，如 五零八零二十四 → ['5080','24']）
function cnRuns(input) {
  const s = String(input == null ? '' : input)
  const out = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '十') {
      let val = 10
      let k = i + 1
      if (k < s.length && isCnDigit(s[k])) { val += Number(CN_DIGIT[s[k]]); k++ }
      out.push(String(val))
      i = k
      continue
    }
    if (isCnDigit(ch)) {
      let j = i
      let digits = ''
      while (j < s.length && isCnDigit(s[j])) { digits += CN_DIGIT[s[j]]; j++ }
      if (j < s.length && s[j] === '十') {
        const tens = Number(digits[digits.length - 1])
        const lead = digits.slice(0, -1)
        let val = tens * 10
        let k = j + 1
        if (k < s.length && isCnDigit(s[k])) { val += Number(CN_DIGIT[s[k]]); k++ }
        if (lead) out.push(lead)
        out.push(String(val))
        i = k
        continue
      }
      out.push(digits)
      i = j
      continue
    }
    i++
  }
  return out
}

// 纯中文数字串 → 阿拉伯数字串（多段直接相连）；含非中文数字字符返回空串
function cnNumberToDigits(input) {
  const s = String(input == null ? '' : input)
  if (!s) return ''
  for (let i = 0; i < s.length; i++) {
    if (CN_SET.indexOf(s[i]) < 0) return ''
  }
  const runs = cnRuns(s)
  return runs.length ? runs.join('') : ''
}

// 归一化成可比较的紧凑串：去空白/全半角、中文数字→阿拉伯、钛泰→ti、小写、gb→g(容量)
function canonicalize(input) {
  const src = toHalfWidth(input)
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '钛' || ch === '泰') { out += 'ti'; i++; continue }
    if (CN_SET.indexOf(ch) >= 0) {
      let j = i
      while (j < src.length && CN_SET.indexOf(src[j]) >= 0) j++
      const num = cnNumberToDigits(src.slice(i, j))
      if (num) { out += num; i = j; continue }
      const d = CN_DIGIT[ch]
      out += d === undefined ? ch : d
      i++
      continue
    }
    if (/[A-Za-z0-9]/.test(ch)) { out += ch.toLowerCase(); i++; continue }
    if (/[\u4e00-\u9fa5]/.test(ch)) { out += ch; i++; continue }
    i++
  }
  return out.replace(/gb/g, 'g')
}

// 按出现顺序抽出所有数字段（中文数字先转阿拉伯）
function numberRuns(input) {
  const src = toHalfWidth(input)
  const runs = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (/[0-9]/.test(ch)) {
      let j = i
      while (j < src.length && /[0-9]/.test(src[j])) j++
      runs.push(src.slice(i, j))
      i = j
      continue
    }
    if (CN_SET.indexOf(ch) >= 0) {
      let j = i
      while (j < src.length && CN_SET.indexOf(src[j]) >= 0) j++
      const sub = cnRuns(src.slice(i, j))
      for (const x of sub) if (x) runs.push(x)
      i = j
      continue
    }
    i++
  }
  return runs
}

// 归一化后是否包含 needle（只能用于放行，不能单独否决）
function containsCanon(haystack, needle) {
  const h = canonicalize(haystack)
  const n = canonicalize(needle)
  return Boolean(h && n && h.indexOf(n) >= 0)
}

function canonEqual(a, b) {
  const ca = canonicalize(a)
  const cb = canonicalize(b)
  return Boolean(ca) && ca === cb
}

// 数字序列是否指向同一对象：
// ① 逐段完全相等 → 相同；② 段数相同且每对满足「短段是长段后缀」且两段长度均 ≤2 → 相同；
// ③ 其余不同（3~4 位型号主数字永远走 ①，防止 9850/9800、5060/5600 被合并）。
function sameNumberRuns(a, b) {
  const ra = numberRuns(a)
  const rb = numberRuns(b)
  if (!ra.length || !rb.length || ra.length !== rb.length) return false
  for (let i = 0; i < ra.length; i++) {
    const x = ra[i]
    const y = rb[i]
    if (x === y) continue
    if (x.length > 2 || y.length > 2) return false
    const short = x.length <= y.length ? x : y
    const long = x.length <= y.length ? y : x
    if (!long.endsWith(short)) return false
  }
  return true
}

// 逐字去空白小写（答疑选篇宽松匹配用）
function squash(input) {
  return toHalfWidth(input).replace(/\s/g, '').toLowerCase()
}

module.exports = {
  toHalfWidth,
  cnRuns,
  cnNumberToDigits,
  canonicalize,
  numberRuns,
  containsCanon,
  canonEqual,
  sameNumberRuns,
  squash,
}
