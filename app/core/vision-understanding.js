'use strict'

// B15 视频内容理解（对齐原版 core/vision-understanding.js 行为规格，独立实现）
// 输入同一视频的 (A) 语音转写稿 + (B) 逐帧画面观察，输出内容理解区块并幂等写入日志；
// 画面对照的 corrections 作为候选修正汇入校对阶段的 AI 裁定队列：接受则自动替换正文并记入修订记录，拒绝则保留原文。

const fs = require('node:fs')

const SECTION_HDR = '\n## 视频内容理解'
const END_MARK = '<!-- @@TRANSCRIPT-END@@ -->'
const FRAME_HDR = '\n## 画面观察（识图逐帧：文字 + 画面）'

const VISION_PROMPT = [
  '你是视频内容整理编辑。下面给你同一段视频的两份材料：',
  '【A. 语音转写稿】按时间戳分段的 ASR 文本，可能有听错、漏词、口语重复；静音/无语音时为空。',
  '【B. 逐帧画面观察】识图模型按时间点看画面得到的「文字 + 画面内容」观察（不是推测）。',
  '请对照 A 与 B，还原视频真正表达的内容，写成供另一个 AI 学习和复用的内容理解笔记。',
  '',
  '硬规则：',
  '1. 只依据 A、B 两份材料；画面没显示、转写也没说的内容不要补，不引入外部知识。',
  '2. 画面与转写冲突时，以画面中清楚可见的文字/界面/操作为准，并列入 corrections。',
  '3. corrections 只列「确实听错/写错、改了更忠实于视频」的片段；wrong 必须是转写稿里原样连续的片段（能直接字符串替换），不要改同义表达/口语风格/断句/标点，不要把口语句改成书面语，不要改整句；拿不准就不列。转写稿为空时 corrections 必须为 []。',
  '4. supplements 列转写稿没有提到（或没讲清）、但画面明确展示且对理解内容重要的信息：具体界面结构/组件/布局、示例、操作步骤、前后对比、动画/交互效果、颜色/字体/曲线/描边等样式特征、画面标题的具体措辞。不要把转写稿已经讲清的句子原样重复一遍；只写真正补充的视觉信息。',
  '5. relations 最多 10 组，覆盖主要时间段，标注每段画面与转写的关系属于 一致/补充/冲突。转写稿为空时 visual 必填、transcript 写「（无语音转写）」。',
  '6. thesis 用 1~3 句话说明视频真正在讲什么；takeaways 最多 6 条，只提炼视频里实际出现的方法/设计原则，每条可直接复用。',
  '7. 只输出 JSON，第一个字符必须是 {，不要任何解释。字段：',
  '{"thesis":"…","relations":[{"ts":"mm:ss","visual":"画面内容（简短）","transcript":"对应转写要点（简短）","relation":"一致|补充|冲突"}],"corrections":[{"ts":"mm:ss","wrong":"转写稿原样片段","right":"依据画面应改为","reason":"依据"}],"supplements":[{"ts":"mm:ss","point":"画面展示但转写没提到的要点"}],"takeaways":["…"]}',
].join('\n')

function parseMaybeJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

function unwrapNested(j) {
  if (typeof j !== 'string') return j && typeof j === 'object' ? j : null
  const parsed = parseMaybeJson(j)
  if (parsed) return parsed
  try {
    const again = JSON.parse(j)
    return again && typeof again === 'object' ? again : null
  } catch {
    return null
  }
}

// 宽松 JSON 提取：先严格解析原文（值里可能合法含中文引号），失败再全角引号容错，
// 最后尝试花括号切片/嵌套字符串解包；前后说明文字容忍。
function extractVisionJson(raw) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return null
  const base = s.replace(/```(?:json)?/gi, '').trim()

  let p = parseMaybeJson(base)
  if (p) return p
  try {
    const j = JSON.parse(base)
    const inner = unwrapNested(j)
    if (inner) return inner
  } catch {}

  const a = base.indexOf('{')
  const b = base.lastIndexOf('}')
  if (a >= 0 && b > a) {
    const slice = base.slice(a, b + 1)
    p = parseMaybeJson(slice)
    if (p) return p
    try {
      const j = JSON.parse(slice)
      const inner = unwrapNested(j)
      if (inner) return inner
    } catch {}
    // 严格解析失败后才做全角引号→ASCII 引号容错
    const loose = slice.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
    p = parseMaybeJson(loose)
    if (p) return p
  }

  // 前后夹说明文字：从每个 { 起、从后往前找 } 逐个尝试（限长防极端回溯）
  for (let i = base.indexOf('{'); i >= 0; i = base.indexOf('{', i + 1)) {
    for (let end = base.lastIndexOf('}'); end > i; end = base.lastIndexOf('}', end - 1)) {
      if (end - i > 120000) break
      const q = parseMaybeJson(base.slice(i, end + 1))
      if (q) return q
    }
    break
  }
  return null
}

function cleanText(x, max) {
  return String(x == null ? '' : x).replace(/`/g, "'").replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanTs(x) {
  const s = String(x == null ? '' : x).trim()
  if (/^\d{1,3}:\d{2}$/.test(s)) return s
  const n = Number(s)
  if (Number.isFinite(n) && n >= 0) {
    const m = Math.floor(n / 60)
    const sec = Math.floor(n % 60)
    return String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0')
  }
  const hit = s.match(/(\d{1,3}):(\d{2})/)
  return hit ? hit[1].padStart(2, '0') + ':' + hit[2] : s.slice(0, 12)
}

function asArray(x) {
  if (Array.isArray(x)) return x
  if (x && typeof x === 'object') return [x]
  return []
}

// 规范化并限长；无有效内容返回 null
function sanitizeVisionAnalysis(input) {
  if (!input || typeof input !== 'object') return null
  const thesis = cleanText(input.thesis || input.summary || input.overview, 400)
  const relations = asArray(input.relations).map((r) => {
    if (!r || typeof r !== 'object') return null
    let rel = String(r.relation || r.type || '一致').trim()
    if (/冲突|矛盾|不一致|错误/.test(rel)) rel = '冲突'
    else if (/补充|缺失|未提到/.test(rel)) rel = '补充'
    else rel = '一致'
    const visual = cleanText(r.visual || r.frame || r.picture, 160)
    const transcript = cleanText(r.transcript || r.transcribe || r.text, 160)
    if (!visual && !transcript) return null
    return { ts: cleanTs(r.ts || r.time), visual, transcript, relation: rel }
  }).filter(Boolean).slice(0, 12)

  const corrections = asArray(input.corrections || input.fixes).map((c) => {
    if (!c || typeof c !== 'object') return null
    const wrong = cleanText(c.wrong || c.from || c.error, 80)
    const right = cleanText(c.right || c.to || c.correct, 80)
    if (!wrong || !right || wrong === right) return null
    return { ts: cleanTs(c.ts || c.time), wrong, right, reason: cleanText(c.reason || c.basis || c.source, 120) }
  }).filter(Boolean).slice(0, 15)

  const supplements = asArray(input.supplements || input.additions || input.adds).map((s) => {
    if (typeof s === 'string') return { ts: '', point: cleanText(s, 220) }
    if (!s || typeof s !== 'object') return null
    const point = cleanText(s.point || s.text || s.content, 220)
    if (!point) return null
    return { ts: cleanTs(s.ts || s.time), point }
  }).filter(Boolean).slice(0, 14)

  let takeaways = []
  const rawTake = input.takeaways || input.takeAways || input.keyTakeaways || input.principles || []
  if (Array.isArray(rawTake)) {
    takeaways = rawTake
      .map((x) => cleanText(typeof x === 'string' ? x : (x && (x.point || x.text)) || '', 220))
      .filter(Boolean)
  } else if (typeof rawTake === 'string') {
    takeaways = rawTake.split(/\n+/).map((x) => cleanText(x, 220)).filter(Boolean)
  }
  takeaways = takeaways.slice(0, 8)

  if (!thesis && !relations.length && !corrections.length && !supplements.length && !takeaways.length) return null
  return { thesis, relations, corrections, supplements, takeaways }
}

function replyTextOf(res, acc) {
  if (typeof res === 'string') return res
  if (res && typeof res === 'object') {
    if (res.ok === false) throw new Error(String(res.error || 'chat-failed'))
    if (typeof res.text === 'string') return res.text
    if (typeof res.content === 'string') return res.content
    if (typeof res.reply === 'string') return res.reply
  }
  return acc || ''
}

// 兼容 B06 vframe 新版返回对象/字符串（observations:[{ts,text}] 或 text）
function frameEvidenceText(input) {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') return input.trim()
  if (typeof input === 'object') {
    if (Array.isArray(input.observations) && input.observations.length) {
      const lines = []
      for (const o of input.observations) {
        if (!o) continue
        const t = String(typeof o === 'string' ? o : (o.text || o.description || '')).trim()
        if (!t) continue
        const sec = Number(o.ts) || 0
        const mm = String(Math.floor(sec / 60)).padStart(2, '0')
        const ss = String(Math.floor(sec % 60)).padStart(2, '0')
        lines.push(`【${mm}:${ss}】画面：${t}`)
      }
      if (lines.length) return lines.join('\n')
    }
    if (typeof input.text === 'string') return input.text.trim()
  }
  return ''
}

/**
 * 对照逐帧观察与转写稿产出内容理解。
 * @returns {Promise<object>} {ok:true, silent, thesis, relations, corrections, supplements, takeaways} 或 {ok:false,error}
 */
async function analyzeVideoVision({ chat, title, segments, frameEvidence, log, ocrOnly } = {}) {
  const frames = frameEvidenceText(frameEvidence)
  if (typeof chat !== 'function' || !frames) return { ok: false, error: 'no-frame-evidence' }

  const rows = []
  for (const sg of (Array.isArray(segments) ? segments : [])) {
    const t = String(sg && sg.text ? sg.text : '').trim()
    if (!t) continue
    const st = Number(sg.start) || 0
    const stamp = String(Math.floor(st / 60)).padStart(2, '0') + ':' + String(Math.floor(st % 60)).padStart(2, '0')
    rows.push('[' + stamp + '] ' + t)
  }
  let transcript = rows.join('\n').slice(0, 18000)
  const silent = !transcript.trim()
  if (silent) transcript = '（本视频没有语音转写；请仅依据画面观察整理）'
  const ocrOnlyMode = ocrOnly === true
  const frameHead = ocrOnlyMode
    ? '\n\n【B. 画面文字证据（本地 OCR 纯文字，无画面语义理解；仅用于术语/文字校对，不得据此编造画面内容）】\n'
    : '\n\n【B. 逐帧画面观察（含文字 + 画面内容）】\n'
  const user = '标题：' + (title || '未命名') + '\n\n【A. 语音转写稿】\n' + transcript + frameHead + frames.slice(0, 9000)
  const ocrOnlyNote = ocrOnlyMode
    ? '\n\n【重要】本次没有视觉模型逐帧观察画面，只有本地 OCR 从帧图提取的纯文字（无画面语义理解）。relations/supplements/takeaways 只能基于文字证据与转写稿的对照，不得编造画面描述、人物动作或视觉关系；corrections 只做术语/文字校对。'
    : ''

  let lastErr = 'parse-failed'
  let lastRaw = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    let raw = ''
    try {
      const res = await chat({
        skipPersona: true,
        enableSearch: false,
        enableThinking: false,
        maxTokens: 32000,
        messages: [
          {
            role: 'system',
            content: VISION_PROMPT + ocrOnlyNote + (attempt
              ? '\n\n上一次输出不是完整的合法 JSON。这次务必只输出一个完整闭合的 JSON 对象，字段精简、不要换行截断。'
              : ''),
          },
          { role: 'user', content: user },
        ],
      })
      raw = replyTextOf(res, '')
    } catch (e) {
      lastErr = String((e && e.message) || e).slice(0, 200)
      try { if (typeof log === 'function') log('[vision-understand] 调用失败：' + lastErr.slice(0, 160)) } catch {}
      continue
    }
    lastRaw = String(raw || '')
    const parsed = extractVisionJson(lastRaw)
    if (parsed) {
      const v = sanitizeVisionAnalysis(parsed)
      if (v) return Object.assign({ ok: true, silent }, v)
      lastErr = 'empty-result'
    } else {
      lastErr = 'parse-failed'
    }
    try {
      if (typeof log === 'function') log('[vision-understand] 第 ' + (attempt + 1) + ' 次输出解析失败（' + lastErr + '）len=' + lastRaw.length)
    } catch {}
  }
  try {
    if (process.env.VISION_DEBUG_RAW) fs.writeFileSync(process.env.VISION_DEBUG_RAW, lastRaw, 'utf8')
  } catch {}
  return { ok: false, error: lastErr }
}

// 渲染日志正文区块 markdown
function formatVisionUnderstanding(v, opts) {
  if (!v || !v.ok) return ''
  const ocrOnly = Boolean(opts && opts.ocrOnly)
  const out = [ocrOnly
    ? '## 视频内容理解（AI 对照本地 OCR 文字与转写稿整理 · 无画面语义理解）'
    : '## 视频内容理解（AI 对照逐帧画面与转写稿整理）', '']
  if (ocrOnly) out.push('> 说明：当前主模型为纯文本模型，未进行画面语义理解；以下仅依据本地 OCR 提取的画面文字做术语/文字校对，请勿当作画面观察。', '')
  out.push('**视频在讲什么**：' + (v.thesis || '（未总结出主旨）'), '')
  const rels = Array.isArray(v.relations) ? v.relations : []
  if (rels.length) {
    out.push(v.silent ? '**画面时间线（本视频无语音转写）**' : '**画面与转写稿的关联**')
    for (const r of rels) {
      const ts = r.ts ? '[' + r.ts + '] ' : ''
      if (v.silent) {
        out.push('- ' + ts + '画面：' + (r.visual || '—'))
      } else {
        const tr = r.transcript ? ('｜转写：' + r.transcript) : ''
        out.push('- ' + ts + r.relation + '｜画面：' + (r.visual || '—') + tr)
      }
    }
    out.push('')
  }
  const sups = Array.isArray(v.supplements) ? v.supplements : []
  out.push('**画面展示而转写稿未讲到/未讲清的要点（补充）**')
  if (sups.length) for (const s of sups) out.push('- ' + (s.ts ? '[' + s.ts + '] ' : '') + s.point)
  else out.push('- （未发现需要额外补充的画面信息）')
  out.push('')
  const cors = Array.isArray(v.corrections) ? v.corrections : []
  out.push('**转写稿需修正（依据画面观察）**')
  if (cors.length) {
    for (const c of cors) {
      out.push('- ' + (c.ts ? '[' + c.ts + '] ' : '') + '`' + c.wrong + '` → `' + c.right + '`' + (c.reason ? '｜依据：' + c.reason : ''))
    }
  } else {
    out.push('- （未发现需要依据画面修正的转写内容）')
  }
  out.push('')
  const tks = Array.isArray(v.takeaways) ? v.takeaways : []
  if (tks.length) {
    out.push('**可复用的设计与方法要点**')
    for (const t of tks) out.push('- ' + t)
    out.push('')
  }
  out.push(ocrOnly
    ? '> 以上为 AI 对照本地 OCR 画面文字与语音转写稿整理（无画面语义理解），仅用于术语/文字校对；OCR 原文见下一节「画面观察」。'
    : '> 以上为 AI 对照逐帧画面观察与语音转写稿整理，用于补全转写稿没有表达出的视觉信息；画面观察原文见下一节「画面观察」。')
  out.push('> 「转写稿需修正」由校对阶段 AI 逐条裁定确认：接受则自动替换转写正文并记入修订记录，拒绝则保留原文。')
  return out.join('\n').trim()
}

// 在 END 标记之前幂等写入/替换某个 '## ' 区块
function spliceSection(content, hdr, blockText, aliases, beforeMarkers) {
  const txt = String(blockText || '').trim()
  if (!txt || !content) return null
  const endIdx = content.indexOf(END_MARK)
  if (endIdx < 0) return null
  let head = content.slice(0, endIdx)
  const tail = content.slice(endIdx)
  let at = head.indexOf(hdr)
  if (at < 0 && Array.isArray(aliases)) {
    for (const old of aliases) {
      const i = head.indexOf(old)
      if (i >= 0) { at = i; break }
    }
  }
  if (at >= 0) {
    let end = head.indexOf('\n## ', at + hdr.length)
    if (end < 0) end = head.length
    const before = head.slice(0, at).replace(/\s+$/, '')
    const after = head.slice(end).replace(/^\n+/, '')
    head = before + '\n\n' + txt + '\n' + (after ? '\n' + after : '')
  } else if (Array.isArray(beforeMarkers) && beforeMarkers.length) {
    head = head.replace(/\s+$/, '')
    let fm = -1
    for (const mk of beforeMarkers) {
      const i = head.indexOf(mk)
      if (i >= 0 && (fm < 0 || i < fm)) fm = i
    }
    if (fm >= 0) {
      const before = head.slice(0, fm).replace(/\s+$/, '')
      const after = head.slice(fm).replace(/^\n+/, '')
      head = before + '\n\n' + txt + '\n\n' + after
    } else {
      head = head + '\n\n' + txt + '\n'
    }
  } else {
    head = head.replace(/\s+$/, '') + '\n\n' + txt + '\n'
  }
  if (!head.endsWith('\n')) head += '\n'
  return head + tail
}

// 幂等写入「## 视频内容理解」区块（END 之前，放在「画面观察」之前）
function upsertVisionUnderstanding(logPath, blockText) {
  try {
    const txt = String(blockText || '').trim()
    if (!txt || !logPath) return false
    const content = fs.readFileSync(logPath, 'utf8')
    const next = spliceSection(content, SECTION_HDR, txt, [], ['\n## 画面观察', '\n## 画面文字'])
    if (next == null) return false
    fs.writeFileSync(logPath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

// 幂等写入「## 画面观察（识图逐帧：文字 + 画面）」原始逐帧观察（END 之前）
function upsertFrameObservation(logPath, frameEvidence) {
  try {
    const txt = String(frameEvidence || '').trim()
    if (!txt || !logPath) return false
    const content = fs.readFileSync(logPath, 'utf8')
    const body = txt.split('\n').map((l) => String(l || '').trim()).filter(Boolean).join('\n')
    if (!body) return false
    const block = FRAME_HDR + '\n\n' + body
    const next = spliceSection(
      content,
      FRAME_HDR,
      block,
      ['\n## 画面文字（识图逐帧抄写）', '\n## 画面文字'],
      [],
    )
    if (next == null) return false
    fs.writeFileSync(logPath, next, 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 画面对照 corrections → 候选修正列表（suggestions 字段兼容旧接口）。
 * 这些候选统一汇入校对阶段的 AI 裁定队列：由 AI 确认接受后自动替换正文并记入修订记录，
 * 拒绝则保留原文；不再写入待人工核对区块。
 */
function collectVisionFixes(vision, transcriptText) {
  const text = String(transcriptText || '')
  const suggestions = []
  const seen = new Set()
  const list = vision && Array.isArray(vision.corrections) ? vision.corrections : []
  const PUNCT = /[，,、：:；;。！？!?（）()【】\[\]“”"'《》…\r\n]/
  for (const c of list) {
    const wrong = cleanText(c && c.wrong, 60)
    const right = cleanText(c && c.right, 80)
    if (!wrong || !right || wrong === right) continue
    if (wrong.length < 2 || wrong.length > 30 || right.length > 32) continue
    if (!text.includes(wrong)) continue
    if (seen.has(wrong)) continue
    if (PUNCT.test(wrong) || PUNCT.test(right)) continue
    seen.add(wrong)
    suggestions.push({
      wrong,
      right,
      reason: cleanText(c.reason, 100) || '依据逐帧画面观察',
      source: '画面观察' + (c.ts ? '[' + c.ts + ']' : ''),
    })
  }
  return { fixes: [], suggestions: suggestions.slice(0, 15) }
}

module.exports = {
  analyzeVideoVision,
  extractVisionJson,
  sanitizeVisionAnalysis,
  formatVisionUnderstanding,
  upsertVisionUnderstanding,
  upsertFrameObservation,
  collectVisionFixes,
  SECTION_HDR,
}
