'use strict'

// B15 转写日志联网核对与修正（对齐原版 core/proofread.js 行为规格，独立实现）
// 流程：语气词精炼（可选）→ 画面证据/视频理解 → 摘要抽实体 → 联网/知识查证 → AI 逐条裁定确认 → 精确替换并写修订记录。
// 安全阀：只替换被实体列表覆盖且能定位到原文的写法；型号/数字类候选必须经 AI 裁定确认，且保留后缀、禁止高档误降；
// 不再把任何候选写成「待人工核对」区块：最终只落盘 AI 确认接受的修正，拒绝项仅记内部结果/日志。
// 写前备份、成功落盘后删备份。

const fs = require('node:fs')
const tn = require('./textnorm')
const vision = require('./vision-understanding')

const END_MARK = '<!-- @@TRANSCRIPT-END@@ -->'
// 第104轮（v1.15.6 §16）：思考预算整体 ×2
const MAX_OUTPUT_TOKENS = 94372

// 统一适配 chat 返回：字符串 / {text} / {content} / {reply} / {ok:false,error}
function chatReplyText(res, acc) {
  if (typeof res === 'string') return res
  if (res && typeof res === 'object') {
    if (res.ok === false) throw new Error(String(res.error || 'chat-failed'))
    if (typeof res.text === 'string') return res.text
    if (typeof res.content === 'string') return res.content
    if (typeof res.reply === 'string') return res.reply
  }
  return acc || ''
}

function segmentsToText(segments, limitChars = 40000) {
  const lines = []
  let used = 0
  const list = Array.isArray(segments) ? segments : []
  for (const s of list) {
    const t = String((s && s.text) || '').trim()
    if (!t) continue
    const line = `[${fmtTs(s.start)}] ${t}`
    if (used + line.length > limitChars) {
      lines.push(`…（已截断，共 ${list.length} 段）`)
      break
    }
    lines.push(line)
    used += line.length
  }
  return lines.join('\n')
}

function fmtTs(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  const m = Math.floor(n / 60)
  const s = n % 60
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
}

// 兼容 B06 vframe 新版返回对象：{ok, text, observations:[{ts,text}]} / {text} / 字符串
function frameEvidenceText(raw) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw === 'string') return raw.trim()
  if (typeof raw === 'object') {
    if (Array.isArray(raw.observations) && raw.observations.length) {
      const lines = []
      for (const o of raw.observations) {
        if (!o) continue
        const t = String(typeof o === 'string' ? o : (o.text || o.description || '')).trim()
        if (!t) continue
        const sec = Number(o.ts) || 0
        lines.push(`【${fmtTs(sec)}】画面：${t}`)
      }
      if (lines.length) return lines.join('\n')
    }
    if (typeof raw.text === 'string') return raw.text.trim()
  }
  return ''
}

// 宽松 JSON 提取：直接 parse → 去代码围栏 → 取首 { 到末 }
function extractJsonLoose(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const v = JSON.parse(text)
    if (typeof v === 'object' && v) return v
  } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) {
    try {
      const v = JSON.parse(fence[1].trim())
      if (typeof v === 'object' && v) return v
    } catch {}
  }
  const a = text.indexOf('{')
  const b = text.lastIndexOf('}')
  if (a >= 0 && b > a) {
    try {
      const v = JSON.parse(text.slice(a, b + 1))
      if (typeof v === 'object' && v) return v
    } catch {}
  }
  return null
}

/* ───────────── AI 裁定/确认：把候选写法收敛成确定结论 ───────────── */

const ADJUDICATE_MAX_ROUNDS = 2
const FORBIDDEN_LOG_RE = /仅供核对|未自动修改|需人工确认|可能应为|待核对|仅供参考|供人工判断/

// 旧日志/模型理由里若出现待人工措辞，写入用户日志前统一净化
function sanitizeLogText(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/仅供核对/g, '核对记录')
    .replace(/未自动修改/g, '已由 AI 裁定')
    .replace(/需人工确认/g, '已由 AI 确认')
    .replace(/可能应为/g, '应为')
    .replace(/待核对/g, '已核对')
    .replace(/仅供参考/g, '供参考')
    .replace(/供人工判断/g, '供查阅')
}

function isAsciiAlnumChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_]/.test(ch)
}

// 统计 whole-token 命中次数：英文/数字 token 不能替换到更大的型号 token 内部（如 9700 不能命中 9700X3D）
function countWholeTokenOccurrences(text, wrong) {
  const src = String(text === undefined || text === null ? '' : text)
  const w = String(wrong === undefined || wrong === null ? '' : wrong)
  if (!src || !w) return 0
  const startsAlnum = isAsciiAlnumChar(w[0])
  const endsAlnum = isAsciiAlnumChar(w[w.length - 1])
  let count = 0
  let from = 0
  while (from <= src.length - w.length) {
    const idx = src.indexOf(w, from)
    if (idx < 0) break
    const before = idx > 0 ? src[idx - 1] : ''
    const after = idx + w.length < src.length ? src[idx + w.length] : ''
    const blockedStart = startsAlnum && isAsciiAlnumChar(before)
    const blockedEnd = endsAlnum && isAsciiAlnumChar(after)
    if (!blockedStart && !blockedEnd) count++
    from = idx + Math.max(1, w.length)
  }
  return count
}

function replaceWholeToken(text, wrong, right) {
  const src = String(text === undefined || text === null ? '' : text)
  const w = String(wrong === undefined || wrong === null ? '' : wrong)
  const r = String(right === undefined || right === null ? '' : right)
  if (!src || !w) return { text: src, count: 0 }
  const startsAlnum = isAsciiAlnumChar(w[0])
  const endsAlnum = isAsciiAlnumChar(w[w.length - 1])
  let out = ''
  let from = 0
  let count = 0
  while (from <= src.length - w.length) {
    const idx = src.indexOf(w, from)
    if (idx < 0) break
    const before = idx > 0 ? src[idx - 1] : ''
    const after = idx + w.length < src.length ? src[idx + w.length] : ''
    const blockedStart = startsAlnum && isAsciiAlnumChar(before)
    const blockedEnd = endsAlnum && isAsciiAlnumChar(after)
    out += src.slice(from, idx)
    if (blockedStart || blockedEnd) {
      out += w
    } else {
      out += r
      count++
    }
    from = idx + w.length
  }
  out += src.slice(from)
  return { text: out, count }
}

const KNOWN_MODEL_SUFFIX_RE = /^(x3d|xtx|xt|ti|super|pro|max|plus|ultra|x|s|k|f|e|g|h|u|v|i|se|mini|lite|air|neo|oled|wifi|5g|4g)$/i

// 抽取型号后缀 token（X3D/XT/Ti/K/i 等），用于校验修正后没有把后缀丢掉
function extractModelSuffixTokens(s) {
  const str = tn.toHalfWidth(String(s === undefined || s === null ? '' : s))
  const out = new Set()
  let m
  const adjRe = /[0-9]([A-Za-z][A-Za-z0-9]*)/g
  while ((m = adjRe.exec(str)) !== null) {
    const tok = m[1]
    if (tok && tok.length <= 6) out.add(tok.toLowerCase())
  }
  const spacedRe = /[0-9]\s+([A-Za-z][A-Za-z0-9]*)/g
  while ((m = spacedRe.exec(str)) !== null) {
    const tok = m[1]
    if (tok && KNOWN_MODEL_SUFFIX_RE.test(tok)) out.add(tok.toLowerCase())
  }
  const tail = str.match(/(?:^|\s)([A-Za-z][A-Za-z0-9]{0,5})\s*$/)
  if (tail) {
    const tok = tail[1]
    if (tok.length <= 6 && (KNOWN_MODEL_SUFFIX_RE.test(tok) || /^[A-Za-z]$/.test(tok))) out.add(tok.toLowerCase())
  }
  if (/(^|[^A-Za-z])i(?=[0-9])/i.test(str)) out.add('i')
  return [...out]
}

// 型号/数字类修正的硬安全校验：保留后缀、不丢数字、禁止高档误降（9850X3D→9800X3D 必须拒绝）
function checkModelFixSafety(wrong, right) {
  const w = String(wrong === undefined || wrong === null ? '' : wrong).trim()
  const r = String(right === undefined || right === null ? '' : right).trim()
  if (!w || !r) return { ok: false, reason: '修正写法为空' }
  if (w === r) return { ok: false, reason: '修正写法与原写法相同' }
  const wsuf = extractModelSuffixTokens(w)
  const rl = r.toLowerCase()
  for (const tok of wsuf) {
    if (!rl.includes(tok)) return { ok: false, reason: `型号后缀「${tok}」未保留` }
  }
  const wNums = tn.toHalfWidth(w).match(/[0-9]+/g) || []
  const rNums = tn.toHalfWidth(r).match(/[0-9]+/g) || []
  if (wNums.length && !rNums.length) return { ok: false, reason: '修正后丢失型号数字' }
  if (wNums.length && rNums.length) {
    const wLong = wNums.filter((x) => x.length >= 3).map((x) => Number(x))
    const rLong = rNums.filter((x) => x.length >= 3).map((x) => Number(x))
    if (wLong.length && rLong.length) {
      const wMax = Math.max(...wLong)
      const rMax = Math.max(...rLong)
      if (rMax < wMax) {
        const sharedSuffix = wsuf.length > 0 && wsuf.every((t) => rl.includes(t))
        if (sharedSuffix || !wNums.some((x) => rNums.includes(x))) {
          return { ok: false, reason: `疑似高档型号误降（${wMax} → ${rMax}）` }
        }
      }
    }
  }
  return { ok: true, reason: '' }
}

function normalizeConfidence(v) {
  if (v === undefined || v === null || v === '') return null
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1 ? Math.min(1, v / 100) : Math.max(0, v)
  const s = String(v).trim().toLowerCase()
  if (/^(high|very high|高|很高)$/.test(s)) return 0.9
  if (/^(medium|mid|中|中等)$/.test(s)) return 0.7
  if (/^(low|低|较低)$/.test(s)) return 0.4
  const n = Number(s.replace(/%$/, ''))
  if (Number.isFinite(n)) return n > 1 ? Math.min(1, n / 100) : Math.max(0, n)
  return null
}

// 解析并规范化单条裁定；uncertain/pending/需人工 等非终态一律返回 null 触发下一轮复核
function normalizeAdjudication(p, candidate) {
  if (!p || typeof p !== 'object') return null
  let rawD = p.decision !== undefined ? p.decision
    : (p.verdict !== undefined ? p.verdict
      : (p.result !== undefined ? p.result : p.action))
  if (typeof rawD === 'boolean') rawD = rawD ? 'accept' : 'reject'
  let d = String(rawD === undefined || rawD === null ? '' : rawD).trim().toLowerCase()
  if (!d && typeof p.accept === 'boolean') d = p.accept ? 'accept' : 'reject'
  if (!d) return null
  if (/uncertain|pending|manual|unsure|maybe|tbd|不确定|待定|待核对|存疑|需人工|人工复核|可能/.test(d)) return null
  let decision = ''
  if (/(^|[^a-z])(accept|accepted|approve|approved|apply|yes|true|confirm|confirmed)([^a-z]|$)/i.test(d)
    || /接受|采纳|确认修改|同意修改|同意/.test(d)) decision = 'accept'
  else if (/(^|[^a-z])(reject|rejected|deny|denied|keep|no|false|refuse)([^a-z]|$)/i.test(d)
    || /拒绝|保留原文|保留|不改|驳回|否定/.test(d)) decision = 'reject'
  if (!decision) return null
  const reason = String(p.reason || p.why || p.explanation || p.note || '').trim().slice(0, 140)
  const source = String(p.source || p.basis || p.evidence || p.reference || '').trim().slice(0, 140)
  const confidence = normalizeConfidence(p.confidence)
  if (decision === 'accept') {
    let right = String(p.right || p.correct || p.final || p.finalRight || p.replacement || '').trim()
    if (!right) right = candidate.right
    if (!right || right === candidate.wrong) {
      return {
        decision: 'reject',
        right: candidate.wrong,
        reason: reason || '修正写法与原写法相同',
        source: source || candidate.source || 'AI 复核确认',
        confidence,
      }
    }
    return {
      decision: 'accept',
      right: right.slice(0, 120),
      reason: reason || candidate.reason || 'AI 复核确认',
      source: source || candidate.source || 'AI 复核确认',
      confidence,
    }
  }
  return {
    decision: 'reject',
    right: candidate.wrong,
    reason: reason || candidate.reason || 'AI 复核确认保留原文',
    source: source || candidate.source || 'AI 复核确认',
    confidence,
  }
}

function snippetAround(text, needle, radius = 180) {
  const src = String(text || '')
  const w = String(needle || '')
  if (!src || !w) return ''
  const idx = src.indexOf(w)
  if (idx < 0) return ''
  const start = Math.max(0, idx - radius)
  const end = Math.min(src.length, idx + w.length + radius)
  return (start > 0 ? '…' : '') + src.slice(start, end).replace(/\s+/g, ' ') + (end < src.length ? '…' : '')
}

function buildAdjudicationMessages({ candidate, title, summary, domain, transcriptText, frameEvidence, webEvidence, round, previousRaw }) {
  const wrong = String(candidate.originalWrong || candidate.wrong || '').trim()
  const right = String(candidate.right || '').trim()
  const snippet = snippetAround(transcriptText, candidate.wrong, 220) || snippetAround(transcriptText, wrong, 220)
  const sys = [
    '你是课程视频转写稿的最终校对裁定员。你的任务是对一条候选修正逐条给出**确定结论**：接受修正（accept）或保留原文（reject）。',
    '',
    '硬性规则：',
    '1. 只能输出 accept 或 reject，绝不允许输出 uncertain / pending / 需人工 / 待核对 / 可能 等中间状态。',
    '2. 只有权威来源（官网/官方命名/规范术语）、画面可见文字、或明显的同音错别字能支持时，才 accept；证据不足时 reject 并保留原文，这也是一条已确认的最终结论。',
    '3. 型号/数字类必须整体核验：替换要整 token 替换，不能只改一半；必须保留 X3D / XT / Ti / i / K 等后缀；禁止把高档型号误降为低档（例如 9850X3D → 9800X3D 必须 reject）。',
    '4. 若 accept，可给出最终 right（若候选 right 不对可纠正，但同样要遵守第 3 条）；reason 说明依据，source 写来源，confidence 给 0~1 或 high/medium/low。',
    '5. 若 reject，right 可留空或写原写法，reason 说明为什么保留原文，source 写依据来源。',
    '6. 只输出 JSON，第一个字符必须是 {，不要解释、不要 Markdown 代码围栏：',
    '{"decision":"accept|reject","wrong":"原写法","right":"最终正确写法或原写法","reason":"原因","source":"依据来源","confidence":0.9}',
  ].join('\n')
  const user = [
    `标题：${title || '未命名'}`,
    summary ? `内容摘要：${summary}` : '',
    domain ? `所属领域：${domain}` : '',
    '',
    `【候选修正】原写法：${wrong}`,
    `候选正确写法：${right}`,
    candidate.reason ? `候选原因：${candidate.reason}` : '',
    candidate.source ? `候选依据：${candidate.source}` : '',
    '',
    `【转写稿上下文】\n${snippet || '（未找到更宽上下文，仅按候选写法与证据判断）'}`,
    '',
    frameEvidence ? `【视频画面观察（可见文字，可作为硬证据）】\n${String(frameEvidence).slice(0, 3500)}` : '',
    webEvidence ? `【应用联网检索结果（真实来源，优先以此为准）】\n${String(webEvidence).slice(0, 4500)}` : '（本轮未取到外部检索结果，只能依据你的知识与画面证据判断；仍拿不准就 reject 保留原文，不要给中间状态。）',
    '',
    round > 1 ? '这是第 2 轮复核：上一轮没有得到可用的 accept/reject 结论。本轮必须严格只输出一个合法 JSON 对象，decision 只能是 accept 或 reject，不允许 uncertain/pending/需人工。' : '',
    previousRaw ? `上一轮输出（供参考，不要照抄错误格式）：\n${String(previousRaw).slice(0, 600)}` : '',
  ].filter((x) => x !== '').join('\n')
  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ]
}

async function adjudicateOne({ chat, candidate, title, summary, domain, transcriptText, frameEvidence, webEvidence, signal }) {
  const canceled = () => Boolean(signal && signal.aborted)
  let previousRaw = ''
  let lastErr = ''
  for (let round = 1; round <= ADJUDICATE_MAX_ROUNDS; round++) {
    if (canceled()) return { canceled: true, decision: 'reject', wrong: candidate.wrong, right: candidate.right }
    let raw = ''
    try {
      const res = await chat({
        skipPersona: true,
        enableThinking: false,
        enableSearch: false,
        maxTokens: 4000,
        messages: buildAdjudicationMessages({
          candidate, title, summary, domain, transcriptText, frameEvidence, webEvidence, round, previousRaw,
        }),
      })
      raw = chatReplyText(res, '')
    } catch (e) {
      if (canceled()) return { canceled: true, decision: 'reject', wrong: candidate.wrong, right: candidate.right }
      lastErr = String((e && e.message) || e).slice(0, 160)
      continue
    }
    previousRaw = String(raw || '')
    const parsed = extractJsonLoose(previousRaw)
    const norm = normalizeAdjudication(parsed, candidate)
    if (!norm) {
      lastErr = parsed ? 'decision-invalid' : 'parse-failed'
      continue
    }
    if (norm.decision === 'accept') {
      const safety = checkModelFixSafety(candidate.wrong, norm.right)
      if (!safety.ok) {
        return {
          decision: 'reject',
          wrong: candidate.wrong,
          originalRight: candidate.right,
          right: candidate.wrong,
          reason: sanitizeLogText(`安全校验拒绝：${safety.reason}`),
          source: '型号/数字安全校验',
          confidence: norm.confidence,
          rounds: round,
        }
      }
      return {
        decision: 'accept',
        wrong: candidate.wrong,
        originalWrong: candidate.originalWrong || candidate.wrong,
        originalRight: candidate.right,
        right: norm.right,
        reason: sanitizeLogText(norm.reason),
        source: sanitizeLogText(norm.source),
        confidence: norm.confidence,
        rounds: round,
      }
    }
    return {
      decision: 'reject',
      wrong: candidate.wrong,
      originalWrong: candidate.originalWrong || candidate.wrong,
      originalRight: candidate.right,
      right: candidate.wrong,
      reason: sanitizeLogText(norm.reason),
      source: sanitizeLogText(norm.source),
      confidence: norm.confidence,
      rounds: round,
    }
  }
  return {
    decision: 'reject',
    wrong: candidate.wrong,
    originalWrong: candidate.originalWrong || candidate.wrong,
    originalRight: candidate.right,
    right: candidate.wrong,
    reason: sanitizeLogText(`AI 复核未能给出有效结论，已确认保留原文${lastErr ? '（' + lastErr + '）' : ''}`),
    source: 'AI 复核降级（保留原文）',
    confidence: null,
    rounds: ADJUDICATE_MAX_ROUNDS,
  }
}

async function adjudicateCandidates({ chat, candidates, title, summary, domain, transcriptText, frameEvidence, webEvidence, signal, say }) {
  const accepted = []
  const rejected = []
  const items = []
  const list = Array.isArray(candidates) ? candidates : []
  if (typeof chat !== 'function') {
    for (const c of list) {
      const item = {
        decision: 'reject',
        wrong: c.wrong,
        originalWrong: c.originalWrong || c.wrong,
        originalRight: c.right,
        right: c.wrong,
        reason: '模型调用不可用，已确认保留原文',
        source: 'AI 复核降级（保留原文）',
        confidence: null,
        rounds: 0,
      }
      rejected.push(item)
      items.push(item)
    }
    return { ok: true, accepted, rejected, items }
  }
  for (let i = 0; i < list.length; i++) {
    if (signal && signal.aborted) return { ok: false, error: 'canceled', accepted, rejected, items }
    const c = list[i]
    const r = await adjudicateOne({
      chat, candidate: c, title, summary, domain, transcriptText, frameEvidence, webEvidence, signal,
    })
    if (r.canceled || (signal && signal.aborted)) {
      return { ok: false, error: 'canceled', accepted, rejected, items }
    }
    items.push(r)
    if (r.decision === 'accept') {
      accepted.push({
        wrong: r.wrong,
        right: r.right,
        reason: r.reason,
        source: `${r.source}（AI 确认第${r.rounds}轮）`,
        confidence: r.confidence,
        rounds: r.rounds,
      })
    } else {
      rejected.push(r)
    }
    if (list.length > 1 && typeof say === 'function') {
      try { say('adjudicate-progress', `AI 裁定 ${i + 1}/${list.length}：接受 ${accepted.length} 处 / 保留原文 ${rejected.length} 处`) } catch {}
    }
  }
  return { ok: true, accepted, rejected, items }
}

// 收集候选：来自 finishParsed guardModel、verifyAndFix/visionFixes、mergeVisionFixSets 降级项、画面 corrections
// 按 wrong+right 去重；必须能在当前转写正文里整 token 定位到
function collectCandidatePool(lists, text) {
  const src = String(text || '')
  const seen = new Set()
  const out = []
  for (const list of (Array.isArray(lists) ? lists : [])) {
    for (const c of (Array.isArray(list) ? list : [])) {
      if (!c || typeof c !== 'object') continue
      const originalWrong = String(c.wrong || '').trim()
      const right = String(c.right || '').trim()
      if (!originalWrong || !right || originalWrong === right) continue
      const wrongRaw = src.includes(originalWrong) ? originalWrong : _locateRaw(src, originalWrong)
      if (!wrongRaw) continue
      if (!countWholeTokenOccurrences(src, wrongRaw)) continue
      const key = `${wrongRaw}\u0000${right}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        wrong: wrongRaw,
        originalWrong,
        right,
        reason: String(c.reason || '').trim().slice(0, 120),
        source: String(c.source || '').trim().slice(0, 120),
      })
    }
  }
  return out
}

async function buildAdjudicationEvidence({ existingEvidence, frameEvidence, candidates, signal, enableSearch }) {
  let ev = String(existingEvidence || '').trim()
  if (enableSearch === false) return ev
  const missing = (Array.isArray(candidates) ? candidates : []).filter((c) => {
    const w = c.originalWrong || c.wrong
    const inEv = ev && (ev.includes(w) || tn.containsCanon(ev, w))
    const inFrame = frameEvidence && (frameEvidence.includes(w) || tn.containsCanon(frameEvidence, w))
    return !inEv && !inFrame
  })
  if (!missing.length) return ev
  try {
    const extra = await searchEntitiesForPrompt(
      missing.map((c) => ({ text: c.originalWrong || c.wrong })),
      Math.min(missing.length, 10),
      6000,
      signal,
    )
    if (extra) ev = [ev, extra].filter(Boolean).join('\n')
  } catch {}
  return ev
}

/* ───────────── 阶段 ①：摘要 + 实体抽取 ───────────── */

async function summarizeAndExtract({ chat, segments, title, frameEvidence, signal }) {
  const text = segmentsToText(segments)
  const canceled = () => Boolean(signal && signal.aborted)
  if (canceled()) return { ok: false, error: 'canceled' }
  if (!text.trim()) return { ok: false, error: 'empty' }
  if (typeof chat !== 'function') return { ok: false, error: 'no-chat' }

  // 超过 12000 字按行分片，避免长输出超时，也保证单段失败不拖垮全部
  const CHUNK = 12000
  const chunks = []
  if (text.length <= CHUNK) chunks.push(text)
  else {
    let cur = ''
    for (const ln of text.split('\n')) {
      if (cur && cur.length + ln.length + 1 > CHUNK) { chunks.push(cur); cur = '' }
      cur += (cur ? '\n' : '') + ln
    }
    if (cur) chunks.push(cur)
  }

  const frameBlock = String(frameEvidence || '').trim()
  const PROMPT = [
    '你在读一份课程视频的语音转写稿（可能是节选片段）。请做两件事：',
    '1. 用 1~2 句话说明这段内容讲了什么（主题、涉及领域）。',
    '2. 抽出这段里出现的**所有专有名词实体**，分类为：产品型号(型号)、人名(人名)、机构/作品(机构)、专业术语(术语)。每个实体给出它在稿子里的**原样写法**。',
    '',
    '★ 抽实体时的硬性要求：',
    '   · 这些实体来自语音识别，**写法可能有误**，你只管如实抽出，**不要替它解释**。',
    '   · **尤其不要把一串纯数字当成某个产品的"代称/简称"而放过它**。',
    '     语音识别常把型号读成纯数字（如把「8 Elite」听成「8116」），',
    '     然后稿子里通篇沿用。这类纯数字串必须原样抽出、标为「型号」，',
    '     不要给它编造"文中对 XX 的代称"这种解释 —— 那会掩盖真正的错误。',
    '   · hint 只写**上下文线索**（它出现了几次、周围在说什么），不要写你的判断。',
    '   · 实体**宁多勿漏**，最多 25 个。',
    '',
    ...(frameBlock ? [
      '',
      '【视频画面观察（识图模型逐帧观察：画面文字 + 画面内容，只写可见事实，不是推测）】',
      frameBlock.slice(0, 9000),
      '',
      '★ 使用规则：',
      '  · 画面观察用来**补全你对这段内容的理解**：画面文字（标题/要点/字幕/界面文案）和画面内容',
      '    （界面结构/组件/示例/操作/前后对比/动效与样式特征）都是判断视频真正讲什么的依据。',
      '  · 转写稿里听错/漏掉的标题、要点条目、编号结构，以画面文字为准；',
      '    画面有展示而转写没有讲到的视觉信息，也要体现在摘要/实体/理解里，不要当成没发生。',
      '  · 画面里出现的**产品型号 / 品牌 / 机构名**，同样要作为实体抽出来（它们是最硬的证据）。',
      '  · 画面与转写稿冲突时，**型号/品牌/可见文字以画面为准**；画面也没显示的不要编。',
      '',
    ] : []),
    '只输出 JSON，第一个字符必须是 {：',
    '{"summary":"…","domain":"这份内容属于什么领域（如：手机芯片评测）",',
    ' "entities":[{"text":"稿子里的原样写法","type":"型号|人名|机构|术语","hint":"上下文线索，≤30字"}]}',
  ].join('\n')

  const summaries = []
  let domain = ''
  const chunkErrs = []
  const entMap = new Map()

  for (let ci = 0; ci < chunks.length; ci++) {
    if (canceled()) return { ok: false, error: 'canceled' }
    const partNote = chunks.length > 1 ? `（第 ${ci + 1}/${chunks.length} 段）` : ''
    let raw = ''
    try {
      const res = await chat({
        skipPersona: true,
        enableThinking: false,
        enableSearch: false,
        maxTokens: MAX_OUTPUT_TOKENS,
        messages: [
          { role: 'system', content: PROMPT },
          { role: 'user', content: `标题：${title || '未命名'}${partNote}\n\n转写稿：\n${chunks[ci]}` },
        ],
      })
      raw = chatReplyText(res, '')
    } catch (e) {
      if (canceled()) return { ok: false, error: 'canceled' }
      chunkErrs.push('chunk' + (ci + 1) + '/chat异常:' + String((e && e.message) || e).slice(0, 120))
      continue
    }
    const p = extractJsonLoose(raw)
    if (!p) {
      chunkErrs.push('chunk' + (ci + 1) + '/JSON解析失败:len=' + String(raw || '').length
        + ' 首80=' + String(raw || '').slice(0, 80).replace(/\s+/g, ' '))
      continue
    }
    if (p.summary) summaries.push(String(p.summary).slice(0, 200))
    if (p.domain && !domain) domain = String(p.domain).slice(0, 60)
    for (const it of (Array.isArray(p.entities) ? p.entities : [])) {
      const t = String((it && it.text) || '').trim()
      if (!t) continue
      // 字面命中或归一化命中，任一成立即保留（放行 ASR 口语形态与规范写法的书写差异）
      if (!chunks[ci].includes(t) && !tn.containsCanon(chunks[ci], t)) continue
      if (entMap.has(t)) continue
      entMap.set(t, { text: t, type: String(it.type || '术语'), hint: String(it.hint || '').slice(0, 40) })
    }
    if (canceled()) return { ok: false, error: 'canceled' }
  }

  if (!summaries.length && !entMap.size) {
    return {
      ok: false,
      error: 'summary-failed-all-chunks',
      detail: 'chunks=' + chunks.length + ' | ' + (chunkErrs.join(' ; ') || '无异常但无产出'),
    }
  }
  return {
    ok: true,
    summary: summaries.join(' ').slice(0, 300),
    domain: domain.slice(0, 60),
    entities: [...entMap.values()].slice(0, 60),
    chunks: chunks.length,
  }
}

/* ───────────── 阶段 ②+③：检索查证 + 精确修正 ───────────── */

// 应用侧检索（并发 5，按索引回填保持顺序）；字面查询 0 结果时用归一化可读形态重试一次
async function searchEntitiesForPrompt(entities, maxEntities = 20, cap = 12000, signal = null) {
  try {
    const canceled = () => Boolean(signal && signal.aborted)
    if (canceled()) return ''
    const ws = require('./websearch')
    const queries = (Array.isArray(entities) ? entities : [])
      .map((e) => String((e && e.text) || '').trim())
      .filter(Boolean)
      .slice(0, maxEntities)
    if (!queries.length || typeof ws.webSearchKeyless !== 'function') return ''
    const parts = new Array(queries.length).fill('')
    const groups = []
    for (let i = 0; i < queries.length; i += 5) groups.push(queries.slice(i, i + 5))

    const work = async (group) => {
      for (const q of group) {
        if (canceled()) return
        const qi = queries.indexOf(q)
        try {
          let r0 = await ws.webSearchKeyless(q, { max: 3, timeoutMs: 8000, signal })
          if (canceled()) return
          let items = (r0 && r0.ok && r0.items) || []
          if (!items.length) {
            const compact = tn.canonicalize(q)
            const readable = compact
              ? compact.replace(/([a-z])([0-9])/g, '$1 $2').replace(/([0-9])([a-z])/g, '$1 $2').trim()
              : ''
            const retryQ = readable && readable !== compact ? readable : compact
            if (retryQ && retryQ !== q) {
              r0 = await ws.webSearchKeyless(retryQ, { max: 3, timeoutMs: 8000, signal })
              if (canceled()) return
              items = (r0 && r0.ok && r0.items) || []
            }
          }
          if (!items.length) { parts[qi] = '·【' + q + '】未检索到结果'; continue }
          const seg = ['·【' + q + '】']
          for (const it of items.slice(0, 3)) {
            const host = String(it.url || '').replace(/^https?:\/\//, '').split('/')[0].slice(0, 30)
            seg.push('  - ' + String(it.title || '').slice(0, 50)
              + (it.snippet ? '｜' + String(it.snippet).replace(/\s+/g, ' ').slice(0, 70) : '')
              + (host ? '｜' + host : ''))
          }
          parts[qi] = seg.join('\n')
        } catch {
          parts[qi] = '·【' + q + '】检索异常'
        }
      }
    }
    await Promise.all(groups.map((g) => work(g)))
    return parts.filter(Boolean).join('\n').slice(0, cap)
  } catch {
    return ''
  }
}

// 在正文里回定位 needle 的原文形态（归一化后命中的真实片段），用于纯字符串替换
function _locateRaw(text, needle) {
  const src = String(text || '')
  const want = tn.canonicalize(needle)
  if (!src || !want) return ''
  const chars = []
  const map = []
  const push = (c, i) => { for (let k = 0; k < c.length; k++) { chars.push(c[k]); map.push(i) } }
  const half = tn.toHalfWidth(src) // 逐字符替换，长度不变
  const CN = '零一二三四五六七八九十'
  for (let i = 0; i < half.length; i++) {
    const ch = half[i]
    if (/\s/.test(ch)) continue
    if (ch === '钛' || ch === '泰') { push('ti', i); continue }
    if (CN.indexOf(ch) >= 0) {
      let j = i
      while (j < half.length && CN.indexOf(half[j]) >= 0) j++
      const n = tn.cnNumberToDigits(half.slice(i, j))
      if (n) { push(n, i); i = j - 1; continue }
      const d = '零一二三四五六七八九'.indexOf(ch)
      push(d >= 0 ? String(d) : ch, i)
      continue
    }
    if (/[A-Za-z0-9]/.test(ch)) {
      const lc = ch.toLowerCase()
      // gb→g 在扫描阶段折叠，保持 map 与 canon 对齐
      if (lc === 'g' && /[Bb]/.test(half[i + 1] || '')) { push('g', i); i += 1; continue }
      push(lc, i)
      continue
    }
    if (/[\u4e00-\u9fa5]/.test(ch)) push(ch, i)
  }
  const canon = chars.join('')
  const idx = canon.indexOf(want)
  if (idx < 0) return ''
  const s = map[idx]
  const e = map[idx + want.length - 1]
  if (s === undefined || e === undefined) return ''
  return src.slice(s, e + 1)
}

// 把解析结果收敛成安全 fixes / suggestions（实体覆盖 + 型号/数字保护）
function finishParsed(p, text, entities) {
  const fixes = []
  const suggestions = []
  const seen = new Set()
  const MODEL_LIKE = /^[\u4e00-\u9fa5A-Za-z0-9][\u4e00-\u9fa5A-Za-z0-9\s\-\.]*$/
  const hasAsciiOrDigit = (s) => /[0-9A-Za-z]/.test(String(s || ''))
  const isModelLike = (s) => MODEL_LIKE.test(String(s || '')) && hasAsciiOrDigit(s)

  for (const it of (Array.isArray(p && p.fixes) ? p.fixes : [])) {
    const wrong = String((it && it.wrong) || '').trim()
    const right = String((it && it.right) || '').trim()
    if (!wrong || !right || wrong === right) continue
    // 阀 1：错写法必须在正文里出现（字面或归一化命中）；实际替换使用原文形态
    const wrongRaw = text.includes(wrong) ? wrong : _locateRaw(text, wrong)
    if (!wrongRaw) continue
    // 阀 2：该实体必须在阶段①抽出的实体列表里
    const inList = (Array.isArray(entities) ? entities : []).some((e) => {
      const et = String((e && e.text) || '')
      return et === wrong || wrong.includes(et) || et.includes(wrong)
        || tn.canonEqual(et, wrong) || tn.containsCanon(wrong, et) || tn.containsCanon(et, wrong)
    })
    if (!inList) continue
    if (seen.has(wrong)) continue
    seen.add(wrong)

    // 阀 3：数字核心一致 / 仅书写差异 → 自动改；数字不同 → 只建议；无数字且像型号 → 只建议
    const sameCore = tn.sameNumberRuns(wrong, right)
    const spellingOnly = tn.canonEqual(wrong, right)
    const noDigits = !tn.numberRuns(wrong).length && !tn.numberRuns(right).length
    const guardModel = (sameCore || spellingOnly) ? false : (noDigits ? isModelLike(wrong) : true)
    if (guardModel) {
      suggestions.push({
        wrong,
        right,
        reason: String((it && it.reason) || '').slice(0, 80),
        source: String((it && it.source) || '').slice(0, 80),
      })
      continue
    }
    fixes.push({
      wrong: wrongRaw,
      right,
      reason: String((it && it.reason) || '').slice(0, 80),
      source: String((it && it.source) || '').slice(0, 80),
    })
    if (fixes.length >= 20) break
  }
  return {
    ok: true,
    fixes,
    suggestions,
    note: String((p && p.note) || '').slice(0, 200),
    searched: false,
  }
}

async function verifyAndFixOnce({
  chat, segments, title, summary, domain, entities, frameEvidence,
  enableSearch, effort, precomputedEvidence, signal,
}) {
  const useSearch = enableSearch === false ? false : true
  const canceled = () => Boolean(signal && signal.aborted)
  const text = segmentsToText(segments, 30000)
  const all = Array.isArray(entities) ? entities : []
  const isPureDigit = (s) => /^[0-9]{3,6}$/.test(String(s || '').trim())
  const scoreOf = (e) => {
    let n = 0
    if (e && e.type === '型号') n += 10
    if (e && isPureDigit(e.text)) n += 20
    return n
  }
  const picked = all.slice().sort((a, b) => scoreOf(b) - scoreOf(a)).slice(0, 20)
  const list = picked
    .map((e) => `- ${e.text}（${e.type}）${e.hint ? '｜线索：' + e.hint : ''}`)
    .join('\n')
  if (!list) return { ok: true, fixes: [], note: '没有可核对的实体', searched: false }

  let webEvidence = String(precomputedEvidence || '')
  if (!webEvidence && useSearch) {
    webEvidence = await searchEntitiesForPrompt(picked, 20, 12000, signal)
    if (canceled()) return { ok: false, error: 'canceled', fixes: [] }
  }

  const PROMPT = [
    '你在帮用户校对一份课程视频的转写稿。请**依据下面提供的检索结果**核实专有名词。',
    '',
    `这份稿子的内容是：${summary || '（未知）'}`,
    `所属领域：${domain || '（未知）'}`,
    '',
    '【待核实的实体】',
    list,
    '',
    ...(webEvidence ? [
      '【应用联网检索结果（真实来源，优先以此为准）】',
      webEvidence,
      '',
      '使用规则：',
      '1. 每条「来源：URL」都是真实检索到的页面，可引用作为依据。',
      '2. 检索结果与转写稿写法不一致时，以检索结果为准。',
      '3. 若检索结果里**明确出现了正确写法**，就按它改。',
      '4. 若某实体标注「未检索到结果」，仅当你有**把握**它是明显错别字（同音字/明显型号差一位）才改；',
      '   拿不准就不要输出。',
      '',
    ] : [
      '（本轮未取到外部检索结果，只能依据你自身知识判断；不确定的一律不要改。）',
      '',
    ]),
    ...(frameEvidence ? [
      '【视频画面观察（识图模型逐帧观察：画面文字 + 画面内容，只写可见事实，可作为硬证据）】',
      String(frameEvidence).slice(0, 9000),
      '',
      '**关于上面这段画面观察的使用规则（很重要）**：',
      '1. 型号/品牌/公司名：**优先以画面里可读的文字为准**（画面内容描述只辅助理解，不要拿它编不存在的字）。',
      '2. 若转写稿里的写法明显对应画面里的某个型号，要**整体替换成画面上的完整型号**，',
      '   而不是只改其中一两个字母。例如画面写「RTX 9070 GRE」、转写稿写「九零七零 g r一」，',
      '   正确修法是把整段换成「RTX 9070 GRE」。',
      '3. 画面里没有的实体，才靠你自己的知识判断。',
      '',
    ] : []),
    '【任务】',
    '1. **检索已经由应用完成**（见上面「应用联网检索结果」），你不需要、也无法自己再联网。',
    '2. 逐个判断转写稿里的写法是否正确，依据只来自：上面的检索结果 或 画面观察（画面文字/画面内容）。',
    '3. 只有当你**从权威来源确认**原写法是错的，才给出修正：',
    '   · wrong：稿子里的错误写法（必须与上面列出的完全一致）',
    '   · right：权威来源的正确写法',
    '   · reason：为什么（≤40 字，说明依据）',
    '   · source：你的依据来源（官网/媒体名，或"联网检索结果"）',
    '4. 不确定的、查不到的、或者原写法本来就正确的，**一律不要输出**。',
    '   宁可漏改，也不能把对的改错 —— 这是硬要求。',
    '',
    '【额外重点：别被"代称"骗过去】',
    '语音识别最常见的一种错法，是把型号读成一串**纯数字**，然后稿子里就一直用它，',
    '看起来像是给这个产品起了个"代称/简称"。例如真机型号是「8 Elite」或「8E6」，',
    '却被识别成「8116」，后续所有地方都跟着写 8116。',
    '所以：**如果某个实体是一串纯数字（3~6 位），但它明显在指代某个芯片/产品**，',
    '即使它能"自圆其说"地当成代称，也要联网查证这个产品在该厂商的**官方型号命名**',
    '是否真的长这样。数码产品的官方型号极少是纯数字串（骁龙是 8xx/8 Gen/8 Elite 这类），',
    '若官方命名规律明显不符，就应当报出来。',
    '',
    '只输出 JSON，第一个字符必须是 {：',
    '{"fixes":[{"wrong":"…","right":"…","reason":"…","source":"…"}],"note":"检索过程中的其它发现，没有就空串"}',
  ].join('\n')

  try {
    const res = await chat({
      skipPersona: true,
      enableSearch: useSearch,
      reasoningEffort: String(effort || 'low').toLowerCase(),
      maxTokens: MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: PROMPT },
        { role: 'user', content: `转写稿（供你定位上下文）：\n${text}` },
      ],
    })
    const raw = chatReplyText(res, '')
    const p = extractJsonLoose(raw)
    if (!p) {
      // 兜底：模型返回长篇分析时，再调一次只做 JSON 转换（不联网、关思考）
      try {
        const res2 = await chat({
          skipPersona: true,
          enableThinking: false,
          enableSearch: false,
          maxTokens: MAX_OUTPUT_TOKENS,
          messages: [
            { role: 'system', content: '你是一个严格只输出 JSON 的转换器。第一个字符必须是 {，不要任何解释。' },
            {
              role: 'user',
              content: '下面这段文字里包含了若干条"转写错误修正"结论。'
                + '请把它整理成 JSON，格式：\n'
                + '{"fixes":[{"wrong":"稿子里的错误写法","right":"正确写法","reason":"原因","source":"依据"}],"note":""}\n'
                + 'only输出 JSON。如果里面没有任何修正结论，就输出 {"fixes":[],"note":""}。\n\n'
                + '原文：\n' + String(raw).slice(0, 8000),
            },
          ],
        })
        const p2 = extractJsonLoose(chatReplyText(res2, ''))
        if (p2) {
          const done = finishParsed(p2, text, entities)
          done.searched = Boolean(webEvidence && webEvidence.trim())
          done.evidence = String(webEvidence || '')
          return done
        }
      } catch {}
      const s = String(raw || '')
      return {
        ok: false,
        error: 'parse-failed',
        rawHead: s.slice(0, 400),
        rawTail: s.slice(-400),
        rawLen: s.length,
        fixes: [],
      }
    }
    const done = finishParsed(p, text, entities)
    done.searched = Boolean(webEvidence && webEvidence.trim())
    done.evidence = String(webEvidence || '')
    return done
  } catch (e) {
    if (canceled()) return { ok: false, error: 'canceled', fixes: [] }
    return { ok: false, error: String((e && e.message) || e).slice(0, 200), fixes: [] }
  }
}

async function verifyAndFix(opts) {
  const all = Array.isArray(opts && opts.entities) ? opts.entities : []
  const signal = opts && opts.signal
  const canceled = () => Boolean(signal && signal.aborted)
  if (canceled()) return { ok: false, error: 'canceled', fixes: [], suggestions: [] }
  const BATCH = 8
  if (all.length <= BATCH) return await verifyAndFixOnce(opts)

  // 多批：应用侧检索只做一次，结果共享给每一批（每批并行跑，互不依赖）
  const useSearch = opts.enableSearch === false ? false : true
  const sharedEvidence = useSearch ? await searchEntitiesForPrompt(all, 60, 12000, signal) : ''
  if (canceled()) return { ok: false, error: 'canceled', fixes: [], suggestions: [] }

  const totalBatches = Math.ceil(all.length / BATCH)
  let doneBatches = 0
  const onProgress = typeof opts.onBatchProgress === 'function' ? opts.onBatchProgress : null
  const jobs = []
  for (let i = 0; i < all.length; i += BATCH) {
    const part = all.slice(i, i + BATCH)
    const bi = Math.floor(i / BATCH) + 1
    jobs.push(
      verifyAndFixOnce(Object.assign({}, opts, { entities: part, precomputedEvidence: sharedEvidence }))
        .then((r1) => {
          doneBatches++
          try { if (onProgress) onProgress(doneBatches, totalBatches) } catch {}
          return { bi, r1 }
        })
        .catch((e) => {
          doneBatches++
          try { if (onProgress) onProgress(doneBatches, totalBatches) } catch {}
          return { bi, err: String((e && e.message) || e).slice(0, 60) }
        }),
    )
  }
  const settled = await Promise.all(jobs)
  if (canceled()) return { ok: false, error: 'canceled', fixes: [], suggestions: [] }

  const fixes = []
  const suggestions = []
  const notes = []
  for (const one of settled) {
    if (one.err) { notes.push('第' + one.bi + '批失败：' + one.err); continue }
    const r1 = one.r1
    if (!r1) continue
    if (r1.ok === false) {
      notes.push('第' + one.bi + '批失败：' + String(r1.error || 'unknown').slice(0, 60))
      continue
    }
    for (const f of (r1.fixes || [])) {
      if (!fixes.some((x) => x.wrong === f.wrong)) fixes.push(f)
    }
    for (const s of (r1.suggestions || [])) {
      if (fixes.some((x) => x.wrong === s.wrong)) continue
      if (!suggestions.some((x) => x.wrong === s.wrong)) suggestions.push(s)
    }
    if (r1.note) notes.push(String(r1.note).slice(0, 120))
  }
  const failedBatches = notes.filter((n) => /^第\d+批失败/.test(String(n))).length
  if (failedBatches > 0 && failedBatches >= totalBatches) {
    return {
      ok: false,
      error: 'all-batches-failed',
      fixes: [],
      suggestions: [],
      note: notes.join(' ｜ ').slice(0, 300),
      searched: Boolean(sharedEvidence),
      evidence: String(sharedEvidence || ''),
      batches: totalBatches,
      failedBatches,
    }
  }
  return {
    ok: true,
    fixes,
    suggestions,
    note: notes.join(' ｜ ').slice(0, 300),
    searched: Boolean(sharedEvidence),
    evidence: String(sharedEvidence || ''),
    batches: totalBatches,
    failedBatches,
  }
}

/* ───────────── 应用修正到日志文件 + 备份/修订记录 ───────────── */

const REVISION_HDR = '## 转写自动修订记录（AI 核对确认后自动修正）'

function stripLegacyTailSections(tail) {
  let s = String(tail || '')
  // 1) 移除旧/新修订记录整块（到下一个二级标题或结尾），稍后按已确认条目重建
  const revRe = /^##[ \t]+转写自动修订记录[^\n]*$/m
  const rm = revRe.exec(s)
  if (rm) {
    const start = rm.index
    const rest = s.slice(start + rm[0].length)
    const next = rest.search(/^##[ \t]+/m)
    s = s.slice(0, start) + (next >= 0 ? rest.slice(next) : '')
  }
  // 2) 移除旧版「### 仅供核对...」待人工区块（到下一个二/三级标题或结尾）
  let guard = 0
  while (guard++ < 5) {
    const ui = s.search(/^###[ \t]+仅供核对[^\n]*$/m)
    if (ui < 0) break
    const rest = s.slice(ui)
    const nl = rest.indexOf('\n')
    const afterHead = nl >= 0 ? rest.slice(nl + 1) : ''
    const next = afterHead.search(/^#{2,3}[ \t]+/m)
    s = s.slice(0, ui) + (next >= 0 ? afterHead.slice(next) : '')
  }
  // 3) 移除含待人工措辞的旧引用/旧说明行
  s = s.split('\n').filter((line) => {
    if (FORBIDDEN_LOG_RE.test(line)) return false
    if (/「转写稿需修正」仅作核对建议/.test(line)) return false
    return true
  }).join('\n')
  // 4) 去掉尾部多余分隔线/空白
  s = s.replace(/(?:\n+---+\s*)+$/g, '').replace(/\s+$/, '')
  return s
}

function parseRevisionEntries(block) {
  const out = []
  const seen = new Set()
  for (const line of String(block || '').split('\n')) {
    const m = line.match(/^- `([^`]+)` → `([^`]+)`(.*)$/)
    if (!m) continue
    const wrong = m[1]
    const right = m[2]
    const key = `${wrong}\u0000${right}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ wrong, right, rest: sanitizeLogText(m[3] || '') })
  }
  return out
}

// 只应用最终 accepted fixes；第三参数（旧 suggestions）已废弃并忽略，绝不写入待人工核对区块。
function applyFixes(logPath, fixes, _legacySuggestions) {
  try {
    const fixList = (Array.isArray(fixes) ? fixes : []).filter((f) => f && f.wrong && typeof f.right === 'string')
    let content = ''
    try { content = fs.readFileSync(logPath, 'utf8') } catch { return { ok: false, applied: 0, backup: '', error: 'log-not-found' } }

    // 只替换转写正文区：不碰元数据、画面观察/视频内容理解区块
    const endIdx = content.indexOf(END_MARK)
    const rawHead = endIdx >= 0 ? content.slice(0, endIdx) : content
    let cutAt = -1
    for (const mk of ['\n## 视频内容理解', '\n## 画面观察', '\n## 画面文字']) {
      const i = rawHead.indexOf(mk)
      if (i >= 0 && (cutAt < 0 || i < cutAt)) cutAt = i
    }
    const head = cutAt >= 0 ? rawHead.slice(0, cutAt) : rawHead
    const keptSections = cutAt >= 0 ? rawHead.slice(cutAt) : ''
    const tailRaw = endIdx >= 0 ? content.slice(endIdx + END_MARK.length) : ''

    // 既有修订记录条目（重建时保留，避免重复追加）
    let existingEntries = []
    const revRe = /^##[ \t]+转写自动修订记录[^\n]*$/m
    const revMatch = revRe.exec(tailRaw)
    if (revMatch) {
      const start = revMatch.index
      const rest = tailRaw.slice(start + revMatch[0].length)
      const next = rest.search(/^##[ \t]+/m)
      const block = next >= 0 ? rest.slice(0, next) : rest
      existingEntries = parseRevisionEntries(block)
    }
    const tailClean = stripLegacyTailSections(tailRaw)
    const headingIsNew = new RegExp(`^${REVISION_HDR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(tailRaw)
    const hadLegacy = /^###[ \t]+仅供核对/m.test(tailRaw)
      || FORBIDDEN_LOG_RE.test(tailRaw)
      || /「转写稿需修正」仅作核对建议/.test(tailRaw)
      || (Boolean(revMatch) && !headingIsNew)

    const applied = []
    const alreadyApplied = []
    let headNew = head
    const ordered = fixList.slice().sort((a, b) => String(b.wrong).length - String(a.wrong).length)
    for (const f of ordered) {
      const safety = checkModelFixSafety(f.wrong, f.right)
      if (!safety.ok) continue
      const res = replaceWholeToken(headNew, f.wrong, f.right)
      if (res.count > 0 && res.text !== headNew) {
        headNew = res.text
        applied.push({ ...f, count: res.count })
      } else if (headNew.includes(f.right) && !headNew.includes(f.wrong)) {
        alreadyApplied.push(f)
      }
    }

    const entries = []
    const seenEntry = new Set()
    for (const e of existingEntries) {
      const key = `${e.wrong}\u0000${e.right}`
      if (seenEntry.has(key)) continue
      seenEntry.add(key)
      entries.push(e)
    }
    for (const a of applied) {
      const key = `${a.wrong}\u0000${a.right}`
      if (seenEntry.has(key)) continue
      seenEntry.add(key)
      const rest = `（${a.count} 处）`
        + (a.reason ? `｜原因：${sanitizeLogText(a.reason)}` : '')
        + (a.source ? `｜依据：${sanitizeLogText(a.source)}` : '')
      entries.push({ wrong: a.wrong, right: a.right, rest })
    }

    const changedBody = headNew !== head
    const needRewrite = changedBody || applied.length > 0 || hadLegacy || (entries.length > 0 && !headingIsNew)
    if (!needRewrite) {
      return {
        ok: applied.length > 0 || alreadyApplied.length > 0,
        applied: applied.length,
        alreadyApplied: alreadyApplied.length,
        backup: '',
      }
    }

    // 同目录 .bak-<时间戳>.md 备份：仅写入过程存在，成功后删除
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const backup = logPath.replace(/\.md$/, `.bak-${stamp}.md`)
    fs.writeFileSync(backup, content, 'utf8')

    let newContent = headNew + keptSections + (endIdx >= 0 ? END_MARK : '') + tailClean
    if (entries.length) {
      const lines = ['', '---', '', REVISION_HDR, '',
        `修订时间：${new Date().toLocaleString('zh-CN')}`, '']
      for (const e of entries) {
        lines.push(`- \`${e.wrong}\` → \`${e.right}\`${e.rest}`)
      }
      lines.push('', '> 以上替换均由 AI 逐条裁定确认后自动完成（逐条依据见上），列在此处可回查。')
      lines.push('> 本区块不会被当作课程正文送进 AI（它在正文结束标记之后）。')
      newContent += '\n' + lines.join('\n')
    }
    newContent = newContent.replace(/\s+$/, '') + '\n'
    fs.writeFileSync(logPath, newContent, 'utf8')
    try { fs.unlinkSync(backup) } catch {}
    return {
      ok: true,
      applied: applied.length,
      alreadyApplied: alreadyApplied.length,
      backup: '',
      cleaned: Boolean(hadLegacy && !applied.length),
    }
  } catch (e) {
    return { ok: false, applied: 0, backup: '', error: String((e && e.message) || e).slice(0, 200) }
  }
}

// 合并联网核对结果与画面对照候选：全部汇入同一裁定队列，不再把待定项永久留在 suggestions 或降级丢修正。
// 保留 fixes/suggestions 形状兼容旧调用；新增 candidates（按 wrong+right 去重）供 AI 裁定消费。
function mergeVisionFixSets(s2, visionFixes) {
  const base = s2 || {}
  const extra = visionFixes || {}
  const seenKey = new Set()
  const candidates = []
  const addCandidate = (x) => {
    const w = String((x && x.wrong) || '').trim()
    const r = String((x && x.right) || '').trim()
    if (!w || !r || w === r) return
    const k = `${w}\u0000${r}`
    if (seenKey.has(k)) return
    seenKey.add(k)
    candidates.push(x)
  }
  for (const list of [base.fixes, extra.fixes, base.suggestions, extra.suggestions]) {
    for (const x of (Array.isArray(list) ? list : [])) addCandidate(x)
  }

  const seenWrong = new Set()
  const fixes = []
  for (const x of [...(Array.isArray(base.fixes) ? base.fixes : []), ...(Array.isArray(extra.fixes) ? extra.fixes : [])]) {
    const w = String((x && x.wrong) || '').trim()
    if (!w || seenWrong.has(w)) continue
    seenWrong.add(w)
    fixes.push(x)
  }
  const fixKeys = new Set(fixes.map((x) => `${String((x && x.wrong) || '')}\u0000${String((x && x.right) || '')}`))
  const suggestions = []
  const seenSug = new Set()
  for (const x of [...(Array.isArray(base.suggestions) ? base.suggestions : []), ...(Array.isArray(extra.suggestions) ? extra.suggestions : [])]) {
    const w = String((x && x.wrong) || '').trim()
    const r = String((x && x.right) || '').trim()
    if (!w || !r || w === r) continue
    const k = `${w}\u0000${r}`
    if (fixKeys.has(k) || seenSug.has(k)) continue
    seenSug.add(k)
    suggestions.push(x)
  }
  return { fixes, suggestions, candidates }
}

function frameDiagnosticsOf(raw) {
  if (!raw || typeof raw !== 'object') {
    return { structured: false, ok: true, error: '', total: 0, okCount: 0, errors: [], skipped: '', fatal: false, localOcrOnly: false, notice: '', message: '', framesTried: 0 }
  }
  const obs = Array.isArray(raw.observations) ? raw.observations : []
  const errs = Array.isArray(raw.errors) ? raw.errors : []
  const frames = Array.isArray(raw.frames) ? raw.frames : []
  const errors = errs.map((e) => {
    if (!e) return ''
    if (typeof e === 'string') return e
    return String(e.error || e.message || e.reason || 'describe-failed')
  }).filter(Boolean)
  return {
    structured: true,
    ok: raw.ok !== false,
    error: String(raw.error || ''),
    message: String(raw.message || ''),
    total: Number(raw.total) || frames.length || (obs.length + errors.length),
    okCount: obs.length,
    errors,
    skipped: String(raw.skipped || ''),
    fatal: raw.fatal === true,
    localOcrOnly: raw.localOcrOnly === true,
    notice: String(raw.notice || ''),
    framesTried: Number(raw.framesTried) || 0,
  }
}

/* ───────────── 编排：跑完整流程 ───────────── */

async function verifyAndRepairLog({
  chat, segments, title, logPath, onStage, frameDescFn, onAfterCondense, signal, settings, enableSearch,
}) {
  const say = (stage, text) => { try { if (typeof onStage === 'function') onStage(stage, text) } catch {} }
  // v1.17.1：AI 日志命名需要读当前 aiMode（offline / standard / creative）与 Key 配置；调用方未传 settings 时读设置真源
  const logNamer = require('./log-namer')
  let effSettings = settings && typeof settings === 'object' ? settings : null
  if (!effSettings) {
    try {
      const sm = require('./settings')
      if (sm && typeof sm.getAll === 'function') effSettings = sm.getAll() || {}
    } catch { effSettings = {} }
  }
  const aiModeNow = logNamer.normalizeMode(effSettings && effSettings.aiMode)
  const out = {
    ok: true,
    summary: '',
    entities: 0,
    fixes: [],
    applied: 0,
    note: '',
    vision: null,
    adjudicated: 0,
    accepted: 0,
    rejected: 0,
    adjudication: { total: 0, accepted: 0, rejected: 0, items: [] },
  }
  const canceled = () => Boolean(signal && signal.aborted)
  const canceledOut = () => {
    out.ok = false
    out.error = 'canceled'
    out.stage = 'canceled'
    out.canceled = true
    return out
  }
  const writeIdx = (opts = {}) => canceled() ? Promise.resolve() : writeTotalIndex({ ...opts, signal })
  // v1.17.1：AI 校对成功后，标准/创造模式让 AI 总结日志内容生成文件名（≤15 字），返回最终路径/标题；
  // 离线/无 Key/取消/AI 失败时保留原文件名，不影响校对成功结果。
  const finishWithAiName = async (chatForName, finalTitle, summaryText) => {
    if (canceled()) return { file: logPath, title: finalTitle, renamed: false }
    let res = null
    try {
      res = await logNamer.maybeRenameLog({
        chat: chatForName || chat,
        logPath,
        title: finalTitle,
        summary: summaryText || out.summary || '',
        settings: effSettings,
        onStage: say,
        signal,
      })
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e).slice(0, 160), file: logPath, title: finalTitle }
      say('rename-skip', 'AI 命名失败，保留原文件名')
    }
    if (res && res.renamed && res.file) {
      out.renamed = true
      out.oldFile = res.oldFile || logPath
      out.file = res.file
      out.title = res.title || finalTitle
      return { file: res.file, title: res.title || finalTitle, renamed: true }
    }
    if (res && !res.ok && res.skipped !== 'offline') {
      out.renameSkipped = true
      out.renameError = String(res.error || 'ai-name-failed')
    }
    return { file: logPath, title: finalTitle, renamed: false }
  }
  const checkVisionAvailability = () => {
    try {
      const providers = require('./providers')
      let s = settings && typeof settings === 'object' ? settings : null
      if (!s) {
        try {
          const sm = require('./settings')
          if (sm && typeof sm.readSettings === 'function') s = sm.readSettings() || {}
        } catch {}
      }
      return providers.getVisionAvailability(s || undefined, {})
    } catch {
      return null
    }
  }
  if (canceled()) return canceledOut()

  // v1.17.1：离线模式只有纯引擎转码（无 AI 校正）——不做语气词精炼/抽帧识图/AI 修正/Total 摘要/命名，直接视为完成
  if (aiModeNow === 'offline') {
    out.offline = true
    out.proofreadSkipped = true
    out.skipped = 'offline-mode'
    out.note = '离线模式：仅纯引擎转写，跳过 AI 修正与命名'
    say('proofread-skip', out.note)
    // 离线不调 AI，但把条目登记进 Total.md（占位摘要），避免日志文件存在却不在索引里 → 下次提问被索引检查当成缺失、再调 AI 去补摘要
    try {
      const tot = require('./total-notes')
      const rel = tot.absToRel(logPath)
      if (rel) {
        let meta = null
        try { meta = require('./lessons').readLogMeta(logPath) } catch { meta = null }
        if (meta) {
          tot.upsertEntry({ rel, title: title || meta.title, chapterId: meta.chapterId, duration: meta.duration, segments: meta.segments, time: meta.time, kind: meta.kind })
        }
      }
    } catch {}
    return out
  }

  // 空转写/空语音：没有任何有效内容时 AI 修正必然失败，直接降级跳过，不调用模型、不报错
  if (!segmentsToText(segments).trim()) {
    out.proofreadSkipped = true
    out.skipped = 'empty-transcript'
    out.note = '未检测到有效语音内容，已自动跳过 AI 修正'
    say('proofread-skip', '未检测到有效语音内容，已自动跳过 AI 修正')
    return out
  }

  // 第一步：语气词精炼（失败不阻塞；原稿始终保留在 .raw.md）
  let segsForVerify = segments
  if (segmentsToText(segments).trim()) {
    try {
      const srcText = segmentsToText(segments, 40000)
      const fl = detectFillers(srcText)
      if (fl.tooMany) {
        say('condense-start', `[transcribe] 语气词偏多（每千字 ${fl.perKilo} 个）· 正在精炼成书面语…`)
        const cd = await condenseLog({ chat, segments, title })
        if (cd.ok) {
          const w = writeCondensedLog(logPath, cd.text)
          if (w.ok) {
            out.condensed = true
            out.condenseSaved = w.file
            say('condense-done', `已精炼：语气词 ${fl.totalFiller} 个 → 保留知识点不变（原稿备份 ${w.backupName || '.raw.md'}）`)
            segsForVerify = parseCondensedToSegments(cd.text) || segments
          } else {
            say('condense-skip', '精炼稿写入失败：' + (w.error || '未知'))
          }
        } else {
          say('condense-skip', '精炼未完成（' + (cd.error || '未知') + '），继续核对专有名词')
        }
      } else if (fl.totalFiller > 0) {
        say('condense-skip', '语气词密度在正常范围，跳过精炼')
      } else {
        say('condense-skip', '[transcribe] 语气词密度正常，无需精炼')
      }
    } catch (e) {
      say('condense-skip', '精炼异常（不影响校对）：' + String((e && e.message) || e).slice(0, 120))
    }
  }

  if (typeof onAfterCondense === 'function') {
    try { await onAfterCondense() } catch (e) {
      say('verify-skip', '后置阶段异常（不影响核对）：' + String((e && e.message) || e).slice(0, 120))
    }
  }
  if (canceled()) return canceledOut()

  // 第二步：先取画面证据（通读之前），再产出视频内容理解
  let frameEvidence = ''
  let frameDiag = { structured: false, ok: true, error: '', total: 0, okCount: 0, errors: [], skipped: '' }
  try {
    if (typeof frameDescFn === 'function') {
      say('frame-extract', '正在从视频画面提取文字证据…')
      let raw = ''
      try {
        // vframe.makeFrameDescFn 支持第二个参数覆盖 opts：请求结构化结果以拿到 errors/skipped 诊断；透传取消信号给逐帧识图/OCR
        raw = await frameDescFn(undefined, { returnObject: true, signal })
      } catch (e) {
        if (canceled()) return canceledOut()
        raw = ''
        frameDiag = { ...frameDiag, error: String((e && e.message) || e).slice(0, 160) }
      }
      if (canceled()) return canceledOut()
      frameDiag = frameDiagnosticsOf(raw)
      // 第104轮（v1.15.6 §16.2）：逐帧识图遇到「只输出思考过程/预算耗尽」→ 立即 fatal 停止，不重试后续帧、不继续后续阶段，任务标记失败/已暂停并释放锁
      if (frameDiag.fatal || frameDiag.error === 'vision-thinking-budget-exhausted') {
        const tried = frameDiag.framesTried || frameDiag.total || 0
        const totalN = frameDiag.total || tried
        const msg = frameDiag.message || `画面识别思考预算耗尽，已暂停任务（已尝试 ${tried}/${totalN} 帧）。请提高预算或更换识图模型后重试`
        say('frame-fatal', msg)
        out.ok = false
        out.fatal = true
        out.paused = true
        out.error = 'vision-thinking-budget-exhausted'
        out.errorMessage = msg
        out.stage = 'frame'
        out.frame = { ...frameDiag, reason: 'vision-thinking-budget-exhausted', evidenceChars: 0 }
        out.frameErrors = Array.isArray(frameDiag.errors) ? frameDiag.errors.slice(0, 20) : []
        try { if (typeof onStage === 'function') onStage('frame-fatal', msg) } catch {}
        return out
      }
      frameEvidence = frameEvidenceText(raw)
      // 第104轮（§19.2）：纯文本主模型退回本地 OCR —— 明确标注「无画面语义理解，仅本地 OCR 文字」；未配置本地 OCR 时给明确中文提示
      const localOcrUnavailable = frameDiag.localOcrOnly && !frameDiag.ok && /local-ocr|vision-unavailable/i.test(String(frameDiag.error || frameDiag.errors[0] || ''))
      if (localOcrUnavailable) {
        frameEvidence = ''
        const msg = frameDiag.message || frameDiag.notice || 'vision-unavailable（当前主模型不支持识图，且未配置本地 OCR 引擎；本次仅按转写文本核对。可在设置配置本地 OCR 或更换支持视觉的主模型）'
        say('frame-skip', msg)
        out.frame = { ...frameDiag, reason: 'local-ocr-unavailable', evidenceChars: 0 }
      } else if (frameDiag.localOcrOnly && frameEvidence) {
        const notice = frameDiag.notice || '当前主模型为纯文本模型，未进行画面语义理解；以下仅为本地 OCR 提取的画面文字，用于术语/文字校对'
        frameEvidence = `（${notice}）\n${frameEvidence}`
        say('frame-extract', notice)
        out.frame = { ...frameDiag, reason: '', localOcrOnly: true, notice, evidenceChars: frameEvidence.length }
      }
      // 第102轮（prompt-100 §2）：防幻觉守卫——若所谓逐帧观察全部是同一句「识图未配置」配置引导，判为无证据
      if (frameEvidence && (() => {
        const lines = String(frameEvidence).split(/\r?\n/).map((l) => l.replace(/^【[^】]*】\s*/, '').replace(/^画面[：:]\s*/, '').trim()).filter(Boolean)
        if (!lines.length) return false
        const guideRe = /识图模型未配置|未确认支持识图|未配置.{0,8}(识图|视觉)|请打开「设置|vision-unavailable|已跳过模型调用/
        return lines.every((l) => guideRe.test(l))
      })()) {
        frameEvidence = ''
        frameDiag = { ...frameDiag, ok: false, error: 'vision-unavailable' }
        say('frame-skip', '画面识别不可用（reason=vision-unavailable，逐帧结果仅为配置引导，已忽略）；未取得画面文字证据；仅按转写文本核对')
        out.frame = { ...frameDiag, reason: 'vision-unavailable', evidenceChars: 0 }
      }
      if (frameEvidence) {
        if (frameDiag.structured && frameDiag.errors.length) {
          const total = Math.max(frameDiag.total, frameDiag.okCount + frameDiag.errors.length)
          say('frame-extract', `画面识别完成：成功 ${frameDiag.okCount}/${total} 帧，失败 ${frameDiag.errors.length} 帧（${frameDiag.errors[0]}）`)
        }
      } else {
        let reason = ''
        if (frameDiag.structured && frameDiag.error) reason = frameDiag.error
        else if (frameDiag.structured && frameDiag.errors.length) reason = frameDiag.errors[0]
        let avail = null
        if (/vision-unavailable/i.test(reason)) avail = checkVisionAvailability()
        if (reason && /vision-unavailable/i.test(reason)) {
          const availReason = avail && !avail.ok ? (avail.reason || 'no-vision-model') : 'vision-unavailable'
          const hint = /^(no-vision-model|vision-same-as-chat)$/.test(availReason)
            ? '；请在「设置 → API 设置」把主模型更换为支持视觉的模型'
            : ''
          say('frame-skip', `画面识别不可用（reason=${availReason}${avail && avail.chatPrimary ? '，当前模型=' + avail.chatPrimary : ''}），未取得画面文字证据；仅按转写文本核对${hint}`)
          out.frame = { ...frameDiag, reason: availReason, evidenceChars: 0 }
        } else if (frameDiag.structured && !frameDiag.ok) {
          if (!frameDiag.localOcrOnly) say('frame-skip', `画面识别未完成（${frameDiag.error || 'vframe-failed'}），未取得画面文字证据；仅按转写文本核对`)
          out.frame = { ...frameDiag, reason: frameDiag.error || 'vframe-failed', evidenceChars: 0 }
        } else if (frameDiag.structured && frameDiag.errors.length) {
          say('frame-skip', `画面识别失败（成功 0 帧 / 失败 ${frameDiag.errors.length} 帧，原因：${reason || 'unknown'}），未取得画面文字证据；仅按转写文本核对`)
          out.frame = { ...frameDiag, reason: reason || 'vision-failed', evidenceChars: 0 }
        } else if (frameDiag.structured && frameDiag.skipped) {
          say('frame-skip', `画面识别跳过（${frameDiag.skipped}），仅按转写文本核对`)
          out.frame = { ...frameDiag, reason: frameDiag.skipped, evidenceChars: 0 }
        } else if (frameDiag.structured && frameDiag.ok) {
          say('frame-skip', '画面无可用文字证据，仅按转写文本核对')
          out.frame = { ...frameDiag, reason: 'no-frame-text', evidenceChars: 0 }
        } else {
          // 字符串返回且为空：先看能力门禁是否拦截，避免把门禁失败伪装成视频无文字
          if (!avail) avail = checkVisionAvailability()
          if (avail && !avail.ok) {
            const r = avail.reason || 'no-vision-model'
            const hint = /^(no-vision-model|vision-same-as-chat)$/.test(r)
              ? '；请在「设置 → API 设置」把主模型更换为支持视觉的模型'
              : ''
            say('frame-skip', `画面识别不可用（reason=${r}${avail.chatPrimary ? '，当前模型=' + avail.chatPrimary : ''}），未取得画面文字证据；仅按转写文本核对${hint}`)
            out.frame = { ...frameDiag, reason: r, evidenceChars: 0 }
          } else {
            say('frame-skip', '画面识别未取得文字证据（可能识图调用失败或画面本身无可读文字），仅按转写文本核对')
            out.frame = { ...frameDiag, reason: 'empty-evidence', evidenceChars: 0 }
          }
        }
      }
      if (frameEvidence) out.frame = { ...frameDiag, reason: '', evidenceChars: frameEvidence.length, ...(frameDiag.localOcrOnly ? { localOcrOnly: true, notice: frameDiag.notice } : {}) }
    }
  } catch (e) {
    if (canceled()) return canceledOut()
    frameEvidence = ''
    say('frame-skip', '画面证据不可用（' + String((e && e.message) || e).slice(0, 100) + '），仅按转写文本核对')
    out.frame = { ...frameDiag, reason: 'frame-exception', error: String((e && e.message) || e).slice(0, 160), evidenceChars: 0 }
  }
  if (out.frame) {
    out.frameErrors = Array.isArray(out.frame.errors) ? out.frame.errors.slice(0, 20) : []
    out.frameSkipped = out.frame.skipped || ''
  }
  if (canceled()) return canceledOut()
  try { if (frameEvidence && logPath) vision.upsertFrameObservation(logPath, frameEvidence) } catch {}

  const transcriptForVerify = segmentsToText(segsForVerify, 30000)
  const isSilent = !transcriptForVerify.trim()
  const frameOcrOnly = Boolean(frameDiag && frameDiag.localOcrOnly && frameEvidence)
  let visionResult = null
  let visionFixes = { fixes: [], suggestions: [] }
  if (frameEvidence) {
    say('vision-understand', frameOcrOnly ? '正在对照本地 OCR 文字与转写稿，整理文字校对建议（无画面语义理解）…' : '正在对照逐帧画面与转写稿，整理视频内容理解…')
    try {
      visionResult = await vision.analyzeVideoVision({
        chat,
        title,
        segments: isSilent ? [] : segsForVerify,
        frameEvidence,
        ocrOnly: frameOcrOnly,
        log: (m) => { try { say('vision-understand', String(m)) } catch {} },
      })
      if (visionResult && visionResult.ok) {
        const wrote = vision.upsertVisionUnderstanding(logPath, vision.formatVisionUnderstanding(visionResult, { ocrOnly: frameOcrOnly }))
        if (!wrote) {
          say('vision-skip', '画面理解写入日志失败（找不到正文结束标记），保留逐帧画面观察')
          visionResult = { ok: false, error: 'write-failed' }
          throw new Error('vision-section-write-failed')
        }
        visionFixes = vision.collectVisionFixes(visionResult, transcriptForVerify)
        out.vision = {
          thesis: visionResult.thesis,
          relations: visionResult.relations.length,
          corrections: visionResult.corrections.length,
          supplements: visionResult.supplements.length,
          takeaways: visionResult.takeaways.length,
          appliedFixes: 0,
        }
        say('vision-done', `已整理画面理解：补充 ${visionResult.supplements.length} 条 · 画面修正候选 ${visionResult.corrections.length} 条`)
      } else {
        say('vision-skip', '画面理解未完成（' + String((visionResult && visionResult.error) || '未知原因') + '），保留逐帧画面观察')
      }
    } catch (e) {
      if (!(visionResult && visionResult.ok === false)) {
        visionResult = null
        say('vision-skip', '画面理解异常（不影响转写）：' + String((e && e.message) || e).slice(0, 100))
      }
    }
  }

  // 逐条 AI 裁定：候选来自 verifyAndFix/visionFixes/merge 降级项/画面 corrections，按 wrong+right 去重
  const runAdjudication = async (candidateLists, meta = {}) => {
    const candidates = collectCandidatePool(candidateLists, transcriptForVerify)
    if (!candidates.length) return { candidates: [], accepted: [], rejected: [], items: [], apply: null }
    say('adjudicate-start', `AI 正在核验 ${candidates.length} 处候选写法（逐条确认修正或保留原文）…`)
    const ev = await buildAdjudicationEvidence({
      existingEvidence: meta.evidence || '',
      frameEvidence,
      candidates,
      signal,
      enableSearch,
    })
    if (canceled()) return { canceled: true, candidates, accepted: [], rejected: [], items: [], apply: null }
    const adj = await adjudicateCandidates({
      chat,
      candidates,
      title,
      summary: meta.summary || out.summary || '',
      domain: meta.domain || '',
      transcriptText: transcriptForVerify,
      frameEvidence,
      webEvidence: ev,
      signal,
      say,
    })
    if (canceled() || (adj && adj.error === 'canceled')) {
      return {
        canceled: true,
        candidates,
        accepted: (adj && adj.accepted) || [],
        rejected: (adj && adj.rejected) || [],
        items: (adj && adj.items) || [],
        apply: null,
      }
    }
    out.adjudicated += candidates.length
    out.accepted += adj.accepted.length
    out.rejected += adj.rejected.length
    out.adjudication = {
      total: out.adjudicated,
      accepted: out.accepted,
      rejected: out.rejected,
      items: [...(out.adjudication.items || []), ...(adj.items || [])],
    }
    say('adjudicate-done', `AI 已确认修正 ${adj.accepted.length} 处 / 已确认保留原文 ${adj.rejected.length} 处`)
    let apply = null
    if (adj.accepted.length) {
      say('verify-fix', `AI 已确认修正 ${adj.accepted.length} 处，正在更新日志…`)
      apply = applyFixes(logPath, adj.accepted)
      out.fixes = [...(out.fixes || []), ...adj.accepted]
      if (apply && apply.ok) {
        out.applied = (out.applied || 0) + (apply.applied || 0)
        if (out.vision) out.vision.appliedFixes = (out.vision.appliedFixes || 0) + (apply.applied || 0)
      }
    } else {
      // 全部 reject 时也清理旧日志遗留的待人工区块，但不改动正文
      try { apply = applyFixes(logPath, []) } catch { apply = null }
    }
    return { candidates, ...adj, apply }
  }

  const reportAdjudicationApply = (res) => {
    if (!res || !res.candidates || !res.candidates.length) return
    if (res.apply && res.apply.ok) {
      if (res.apply.applied > 0) {
        say('verify-done', `已自动修正 ${res.apply.applied} 处，正在保存日志...`)
      } else if (res.apply.alreadyApplied > 0) {
        say('verify-done', 'AI 确认的修正已存在于日志中（无需重复写入）')
      } else {
        say('verify-done', '日志内容已是最新')
      }
    } else if (res.accepted.length && res.apply) {
      say('verify-skip', '修正未能应用：' + (res.apply.error || '目标写法在正文中未找到'))
    } else if (res.rejected && res.rejected.length) {
      say('verify-done', `AI 核对完成：未发现需要修正的写法（已确认保留原文 ${res.rejected.length} 处）`)
    } else {
      say('verify-done', 'AI 核对完成：未发现需要修正的写法')
    }
  }

  // 失败提前返回时仍要保住画面对照给出的候选修正（先 AI 裁定，再只应用 accepted）
  const applyVisionOnlyOnFailure = async () => {
    if (!visionFixes.fixes.length && !visionFixes.suggestions.length) {
      try { applyFixes(logPath, []) } catch {}
      return null
    }
    const res = await runAdjudication([visionFixes.fixes, visionFixes.suggestions], {
      summary: out.summary || '',
      domain: '',
      evidence: '',
    })
    if (res.canceled) return res
    reportAdjudicationApply(res)
    return res
  }

  // 纯画面/静音视频：有画面证据即可成日志
  if (isSilent) {
    out.silent = true
    if (visionResult && visionResult.ok) {
      out.summary = visionResult.thesis || ''
      out.note = out.note || '无语音转写；已按逐帧画面观察整理视频内容理解'
      const fin = await finishWithAiName(chat, title, out.summary)
      say('verify-done', '日志已保存到 ' + fin.file)
      await writeIdx({ chat, logPath: fin.file, title: fin.title, say })
      return out
    }
    out.ok = false
    out.error = 'empty'
    out.stage = 'summary'
    if (String(frameEvidence || '').trim()) await writeIdx({ chat, logPath, title, say, skipAI: true })
    return out
  }

  // 第三步：通读 + 专有名词核对
  say('verify-summary', '正在通读日志，识别涉及的内容与专有名词…')
  const s1 = await summarizeAndExtract({ chat, segments: segsForVerify, title, frameEvidence, signal })
  if (canceled()) return canceledOut()
  if (!s1.ok) {
    out.ok = false
    out.error = s1.error
    out.stage = 'summary'
    const vr = await applyVisionOnlyOnFailure()
    if (vr && vr.canceled) return canceledOut()
    await writeIdx({ chat, logPath, title, say, skipAI: true })
    return out
  }
  out.summary = s1.summary
  say('verify-summary-done', `已识别到 ${s1.entities.length} 个专有名词`)

  if (!s1.entities.length) {
    out.note = '没有需要核对的专有名词'
    say('verify-done', '检查日志全文内容合规性...')
    if (visionFixes.fixes.length || visionFixes.suggestions.length) {
      const vr = await runAdjudication([visionFixes.fixes, visionFixes.suggestions], {
        summary: s1.summary,
        domain: s1.domain,
        evidence: '',
      })
      if (vr.canceled) return canceledOut()
      reportAdjudicationApply(vr)
    } else {
      try { applyFixes(logPath, []) } catch {}
      say('verify-done', 'AI 核对完成：未发现需要修正的写法')
    }
    const fin = await finishWithAiName(chat, title, out.summary || s1.summary || '')
    say('verify-done', '日志已保存到 ' + fin.file)
    await writeIdx({ chat, logPath: fin.file, title: fin.title, say })
    return out
  }

  say('verify-search', `正在联网查证这 ${s1.entities.length} 个专有名词的权威写法…`)
  const s2 = await verifyAndFix({
    chat,
    segments: segsForVerify,
    title,
    summary: s1.summary,
    domain: s1.domain,
    entities: s1.entities,
    frameEvidence,
    enableSearch: enableSearch === false ? false : undefined,
    signal,
    onBatchProgress: (done, total) => {
      try { if (total > 1) say('verify-search', `已核对 ${done}/${total} 批…`) } catch {}
    },
  })
  if (canceled()) return canceledOut()
  if (!s2.ok) {
    out.ok = false
    out.error = s2.error
    out.stage = 'verify'
    const vr = await applyVisionOnlyOnFailure()
    if (vr && vr.canceled) return canceledOut()
    await writeIdx({ chat, logPath, title, say, skipAI: true })
    return out
  }
  let merged = { fixes: s2.fixes || [], suggestions: s2.suggestions || [], candidates: [] }
  if (visionFixes.fixes.length || visionFixes.suggestions.length) {
    merged = mergeVisionFixSets(s2, visionFixes)
    s2.fixes = merged.fixes
    s2.suggestions = merged.suggestions
  }
  out.entities = s1.entities.length
  say('verify-done', '检查日志全文内容合规性...')

  const candidateLists = [s2.fixes, s2.suggestions, visionFixes.fixes, visionFixes.suggestions, merged.candidates]
  const res = await runAdjudication(candidateLists, {
    summary: s1.summary,
    domain: s1.domain,
    evidence: s2.evidence || '',
  })
  if (res.canceled) return canceledOut()
  out.note = s2.note || ''
  if (!res.candidates.length) {
    say('verify-done', 'AI 核对完成：未发现需要修正的写法')
    try { applyFixes(logPath, []) } catch {}
    const fin = await finishWithAiName(chat, title, out.summary || s1.summary || '')
    say('verify-done', '日志已保存到 ' + fin.file)
    await writeIdx({ chat, logPath: fin.file, title: fin.title, say })
    return out
  }
  if (res.apply && res.apply.ok) {
    reportAdjudicationApply(res)
    out.backup = res.apply.backup || ''
  } else if (res.accepted.length && res.apply) {
    reportAdjudicationApply(res)
    out.ok = false
    out.error = String(res.apply.error || 'apply-failed')
    out.stage = 'apply'
    out.backup = res.apply.backup || ''
  } else {
    reportAdjudicationApply(res)
  }
  const finFinal = out.ok ? await finishWithAiName(chat, title, out.summary || s1.summary || '') : { file: logPath, title, renamed: false }
  say('verify-done', '日志已保存到 ' + finFinal.file)
  await writeIdx({ chat, logPath: finFinal.file, title: finFinal.title, say })
  return out
}

/* ───────────── Total.md 索引写入（失败绝不阻塞正文） ───────────── */

async function writeTotalIndex({ chat, logPath, title, say, skipAI, signal }) {
  if (!logPath) return
  if (signal && signal.aborted) return
  const sayIt = (stage, text) => { try { if (typeof say === 'function') say(stage, text) } catch {} }
  try {
    const tot = require('./total-notes')
    const rel = tot.absToRel(logPath)
    if (!rel) return
    let meta = null
    try { meta = require('./lessons').readLogMeta(logPath) } catch { meta = null }
    if (!meta) return
    let log = null
    try { log = require('./lessons').readLog(logPath) } catch { log = null }
    const body = String((log && log.transcript) || '')
    let summary = ''
    if (!skipAI && body.trim() && typeof chat === 'function') {
      sayIt('total-refine', '正在生成 Total.md 索引摘要…')
      const r = await tot.refineForTotal({ chat, transcript: body, title: title || meta.title })
      if (signal && signal.aborted) return
      if (r.ok) summary = r.summary
      else sayIt('total-refine-skip', '索引摘要未生成（' + (r.error || '未知') + '），已留占位条目')
    }
    if (signal && signal.aborted) return
    tot.upsertEntry({
      rel,
      title: title || meta.title,
      chapterId: meta.chapterId,
      duration: meta.duration,
      segments: meta.segments,
      time: meta.time,
      kind: meta.kind,
      summary,
    })
    if (summary) sayIt('total-refine-done', '已写入 Total.md：《' + (title || meta.title) + '》')
  } catch (e) {
    sayIt('total-refine-skip', 'Total.md 索引写入失败（不影响正文）：' + String((e && e.message) || e).slice(0, 120))
  }
}

/* 精炼稿写回日志：原稿备份 xxx.raw.md（幂等），元信息头保留，正文替换为精炼稿 + END 标记 */
function writeCondensedLog(logPath, condensedText) {
  try {
    if (!fs.existsSync(logPath)) return { ok: false, error: 'not-found' }
    const raw = fs.readFileSync(logPath, 'utf8')
    const idx = raw.indexOf('\n---\n')
    if (idx < 0) return { ok: false, error: 'no-body-separator' }
    const header = raw.slice(0, idx)
    const bak = logPath.replace(/\.md$/, '.raw.md')
    if (!fs.existsSync(bak)) fs.writeFileSync(bak, raw, 'utf8')
    const footer = [
      '',
      END_MARK,
      '',
      '---',
      '<!-- @@CONDENSED@@ 以下为 AI 精炼稿，原稿见同名 .raw.md -->',
    ].join('\n')
    fs.writeFileSync(logPath, header + '\n---\n\n' + String(condensedText).trim() + '\n' + footer, 'utf8')
    return { ok: true, file: logPath, backupName: require('node:path').basename(bak) }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) }
  }
}

// 精炼稿（[mm:ss] 内容）还原成 segments
function parseCondensedToSegments(text) {
  try {
    const rows = []
    const re = /^\[(\d+):(\d\d)\]\s*(.+)$/gm
    let m
    while ((m = re.exec(String(text || ''))) !== null) {
      const start = Number(m[1]) * 60 + Number(m[2])
      rows.push({ start, end: start, text: m[3].trim() })
    }
    return rows.length ? rows : null
  } catch {
    return null
  }
}

/* ───────────── 本地确定性检测 + 轻量 AI 复核 ───────────── */

// 确定性「型号误听」检测：字母被听成数字（8E16 vs 8116）且映射后与纯数字 token 相等
function detectVariantTokens(text, limit = 20) {
  const src = String(text || '')
  const cands = new Map()
  const re = /([A-Za-z0-9]{3,8})(Pro|Max|Plus|Ultra|Ti|X|S)?/g
  let m
  while ((m = re.exec(src)) !== null) {
    const tok = m[1]
    if (!/[0-9]/.test(tok) || tok.length < 3) continue
    cands.set(tok, (cands.get(tok) || 0) + 1)
  }
  const merged = new Map()
  for (const [tok, n] of cands) {
    const k = tok.toLowerCase()
    const prev = merged.get(k)
    if (prev) prev.n += n
    else merged.set(k, { tok, n })
  }
  const list = [...merged.values()].map((v) => [v.tok, v.n])
  const LETTER_TO_DIGIT = {
    E: '1', e: '1', O: '0', o: '0', I: '1', i: '1', l: '1',
    S: '5', s: '5', B: '8', b: '8', G: '6', g: '6', T: '7', t: '7', Z: '2', z: '2',
  }
  const normalize = (s) => s.split('').map((c) => LETTER_TO_DIGIT[c] || c).join('')
  const isAllDigits = (s) => /^[0-9]+$/.test(s)
  const hasLetter = (s) => /[A-Za-z]/.test(s)
  const out = []
  const seen = new Set()
  for (let i = 0; i < list.length; i++) {
    const [a, ca] = list[i]
    for (let j = 0; j < list.length; j++) {
      if (i === j) continue
      const [b, cb] = list[j]
      if (a === b) continue
      if (!(isAllDigits(a) && hasLetter(b))) continue
      if (a.length !== b.length) continue
      if (normalize(b) !== a) continue
      const key = [a, b].sort().join('|')
      if (seen.has(key)) continue
      seen.add(key)
      const minor = ca <= cb ? a : b
      const idx = src.indexOf(minor)
      const evidence = idx >= 0 ? src.slice(Math.max(0, idx - 20), idx + 30).replace(/\n/g, ' ') : ''
      out.push({ a, b, countA: ca, countB: cb, evidence })
      if (out.length >= limit) return out
    }
  }
  return out
}

const FILLER_WORDS = ['啊', '呢', '呃', '嗯', '哦', '那个', '就是说', '然后呢']

function detectFillers(text) {
  const s = String(text || '')
  const total = s.replace(/\s/g, '').length || 1
  const rows = []
  for (const w of FILLER_WORDS) {
    const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')
    const count = (s.match(re) || []).length
    if (!count) continue
    rows.push({ word: w, count, perKilo: Math.round((count / total) * 1000 * 10) / 10 })
  }
  rows.sort((a, b) => b.count - a.count)
  const totalFiller = rows.reduce((n, r) => n + r.count, 0)
  const perKilo = Math.round((totalFiller / total) * 1000 * 10) / 10
  return { total, totalFiller, perKilo, tooMany: perKilo > 25, rows: rows.slice(0, 6) }
}

async function condenseLog({ chat, segments, title }) {
  if (typeof chat !== 'function') return { ok: false, error: 'no-chat' }
  const src = segmentsToText(segments, 30000)
  const prompt = [
    '你是课程笔记编辑。下面是一段课堂语音的逐字转写稿，口语化严重、语气词很多。',
    '',
    '请把它整理成通顺的书面语，要求：',
    '1. 保留全部知识点，一个都不能丢；不确定的地方按原意改写，不要删减信息；',
    '2. 去掉口头禅与语病：「啊」「呢」「呃」「嗯」「那」「然后」「就是说」「这个」等；',
    '3. 把重复表述合并、把长句拆成易读的短句；',
    '4. 保持每段的时间戳不变，格式严格为 [mm:ss] 内容，一段一行；',
    '5. 不要加任何前言、结语、解释、Markdown 标题；只输出整理后的正文；',
    '6. 不要编造原文没有的内容。',
    '',
    '原转写稿：',
    src,
  ].join('\n')
  let acc = ''
  const res = await chat({
    skipPersona: true,
    enableThinking: false,
    enableSearch: false,
    maxTokens: MAX_OUTPUT_TOKENS,
    messages: [{ role: 'user', content: prompt }],
    onDelta: (d) => { try { acc += String((d && (d.text || d)) || '') } catch {} },
  })
  let text = ''
  if (typeof res === 'string') text = res
  else if (res && res.ok === false) return { ok: false, error: String(res.error || 'chat-failed') }
  else if (res && typeof res === 'object') text = String(res.text || res.content || res.reply || acc || '')
  else text = acc
  text = text.trim()
  if (!text) return { ok: false, error: '模型返回空内容' }
  const srcTs = (src.match(/^\[\d+:\d\d\]/gm) || []).length
  const outTs = (text.match(/^\[\d+:\d\d\]/gm) || []).length
  if (srcTs > 0 && outTs < Math.floor(srcTs * 0.8)) {
    return { ok: false, error: '输出时间戳不完整（原文 ' + srcTs + ' 段，输出 ' + outTs + ' 段）' }
  }
  return { ok: true, text, srcTs, outTs }
}

/* ASR 幻觉检测：重复度 + 空洞度两条独立证据，宁可漏报不可误杀 */
const CN_STOPWORDS = /^(了|的|是|在|有|和|就|都|而|及|与|着|或|一个|我们|你们|他们|这个|那个|然后|所以|但是|因为|如果|可以|时候|这样|那样|什么|怎么|现在|还是|就是|可能|应该|需要|进行|通过|对于|关于)$/

function detectAsrHallucination(segments) {
  const list = Array.isArray(segments) ? segments.filter((s) => s && String(s.text || '').trim()) : []
  if (!list.length) return { suspicious: false, reason: 'empty', score: 0, evidence: {} }
  const norm = (t) => String(t || '').replace(/[\s，。、！？；：“”‘’（）()【】\[\],.!?;:"']/g, '')
  const texts = list.map((s) => norm(s.text))
  const seen = new Map()
  let countable = 0
  for (const t of texts) {
    if (t.length < 6) continue
    countable++
    seen.set(t, (seen.get(t) || 0) + 1)
  }
  let dupSegs = 0
  for (const c of seen.values()) if (c >= 2) dupSegs += c
  const dupPairs = Math.max(0, dupSegs - seen.size)
  const dupRatio = countable ? dupSegs / countable : 0

  const allText = texts.join('')
  const fillerRe = /(就是|那个|这个|然后|其实|然后呢|对不对|是不是|就是说|啊|呀|呢|吧|嗯|哦|呃|嘛)/g
  const noFiller = allText.replace(fillerRe, '')
  const meaningful = noFiller.length
  const density = allText.length ? meaningful / allText.length : 0
  const chunks = noFiller.split(/[^\u4e00-\u9fa5a-zA-Z0-9]+/).filter((x) => x.length >= 2)
  const realWords = chunks.filter((c) => !CN_STOPWORDS.test(c)).length

  const strongDup = dupRatio >= 0.3
  const strongEmpty = density < 0.25 && realWords === 0
  const weakBoth = dupRatio >= 0.15 && density < 0.6
  const suspicious = strongDup || strongEmpty || weakBoth
  const score = suspicious ? ((strongDup || strongEmpty) ? 1 : 0.6) : 0
  const reason = strongDup && strongEmpty ? 'dup+empty'
    : (strongDup ? 'strong-dup' : (strongEmpty ? 'strong-empty' : (weakBoth ? 'weak-both' : 'none')))
  return {
    suspicious,
    score,
    reason,
    evidence: {
      segments: texts.length,
      dupPairs,
      dupRatio: Math.round(dupRatio * 100) / 100,
      density: Math.round(density * 100) / 100,
      realWords,
      totalChars: allText.length,
    },
  }
}

module.exports = {
  detectFillers,
  detectAsrHallucination,
  condenseLog,
  writeCondensedLog,
  parseCondensedToSegments,
  segmentsToText,
  fmtTs,
  summarizeAndExtract,
  verifyAndFix,
  applyFixes,
  verifyAndRepairLog,
  writeTotalIndex,
  detectVariantTokens,
  extractJsonLoose,
  finishParsed,
  _locateRaw,
  mergeVisionFixSets,
  collectCandidatePool,
  checkModelFixSafety,
  adjudicateCandidates,
  replaceWholeToken,
  stripLegacyTailSections,
}
