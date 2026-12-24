'use strict'

// 论文写作 P1（计划 2.7）：Toulmin 论证地图 / 逻辑谬误检查 / 反向大纲 / 主题句·连贯性·冗余·学术语气·术语一致性
// + 与书籍/日志/PDF 划线联动 / 引用插入与核对 / 文献矩阵 / 方法数据伦理局限模板
// + Rubric 评分 / 逐段批注 / 相似度自查 / AI 味·口语化·模板化检测 / 中英润色翻译
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')
const summaryP1 = require('./summary-p1')

const RUBRIC = [
  { key: 'structure', label: '结构', weight: 0.2 },
  { key: 'argument', label: '论证', weight: 0.2 },
  { key: 'evidence', label: '证据', weight: 0.2 },
  { key: 'expression', label: '表达', weight: 0.15 },
  { key: 'citation', label: '引用', weight: 0.15 },
  { key: 'originality', label: '原创性', weight: 0.1 },
]
const SECTION_TEMPLATES = {
  method: { title: '研究方法', text: '【研究方法模板】\n1. 研究设计：□定量 □定性 □混合方法；说明选择理由。\n2. 研究对象与抽样：样本量 N=____，抽样方式____。\n3. 数据收集工具：问卷/访谈提纲/测验卷（附于附录）。\n4. 数据分析方法：描述统计 / 回归 / 主题编码 / 三角互证。\n5. 效度与信度：____。' },
  data: { title: '数据与资料', text: '【数据计划模板】\n1. 数据来源：____（问卷/访谈/日志/公开数据集）。\n2. 采集过程与时间范围：____。\n3. 数据清洗与缺失值处理：____。\n4. 存储与备份：本地加密，去标识化保存。\n5. 可复现说明：分析脚本/编码表存放位置____。' },
  ethics: { title: '研究伦理', text: '【伦理声明模板】\n1. 知情同意：参与者自愿参加并可随时退出。\n2. 匿名与保密：不收集/不公开可识别身份信息。\n3. 伦理审查：如需机构审查，已按所在单位要求提交（编号____）。\n4. 利益冲突：声明无利益冲突。\n5. AI 使用：如实声明 AI 工具的使用范围，AI 不替代作者的研究设计与数据真实性责任。' },
  limitation: { title: '研究局限', text: '【局限模板】\n1. 样本局限：样本量/代表性有限，结论外推需谨慎。\n2. 方法局限：____（如自报告偏差、横断面设计无法推断因果）。\n3. 数据局限：____。\n4. 未来研究：建议后续研究____。' },
}

function allBlocks(doc) {
  return schema.collectBlocks(doc || {})
}

// ---------- Toulmin 论证地图 ----------

function normalizeArgumentMap(list) {
  return (Array.isArray(list) ? list : []).map((r, i) => {
    const x = r && typeof r === 'object' ? r : {}
    const rebuttalRaw = x.rebuttal
    const rebuttal = Array.isArray(rebuttalRaw) ? rebuttalRaw.map(String).filter(Boolean).join('；') : String(rebuttalRaw || '')
    return {
      id: String(x.id || `arg${i + 1}`).slice(0, 40),
      claim: String(x.claim || '').slice(0, 500),
      grounds: String(x.grounds || '').slice(0, 800),
      warrant: String(x.warrant || '').slice(0, 800),
      backing: String(x.backing || '').slice(0, 800),
      qualifier: String(x.qualifier || '').slice(0, 120),
      rebuttal: rebuttal.slice(0, 800),
      evidence: String(x.evidence || '').slice(0, 800),
      evidenceRefs: Array.isArray(x.evidenceRefs) ? x.evidenceRefs.map(String).slice(0, 12) : [],
    }
  }).filter((x) => x.claim)
}

function checkArgumentMap(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const refs = Array.isArray(d.references) ? d.references : []
  const refIds = new Set(refs.map((r) => String((r && r.id) || '')))
  const map = normalizeArgumentMap(d.argumentMap)
  const issues = []
  let filled = 0
  const total = map.length * 5
  for (const a of map) {
    if (a.grounds) filled++
    else issues.push({ type: 'missing-evidence', argumentId: a.id, message: `论点「${a.claim.slice(0, 24)}」缺少依据（grounds）`, fixHint: '补充数据、事实或文献依据' })
    if (a.warrant) filled++
    else issues.push({ type: 'logical-gap', argumentId: a.id, message: `论点「${a.claim.slice(0, 24)}」缺少推理（warrant），存在逻辑跳跃`, fixHint: '说明依据如何推出论点' })
    if (a.backing) filled++
    if (a.rebuttal) filled++
    else issues.push({ type: 'missing-rebuttal', argumentId: a.id, message: `论点「${a.claim.slice(0, 24)}」未考虑反方/反驳`, fixHint: '补充反方观点与回应（rebuttal）' })
    if (a.evidenceRefs.length) {
      filled++
      const unknown = a.evidenceRefs.filter((id) => !refIds.has(id))
      if (unknown.length) issues.push({ type: 'unknown-ref', argumentId: a.id, message: `论点「${a.claim.slice(0, 24)}」引用了不存在的文献编号：${unknown.join('、')}`, fixHint: '改为真实存在的参考文献编号' })
    } else {
      issues.push({ type: 'no-evidence-ref', argumentId: a.id, message: `论点「${a.claim.slice(0, 24)}」未关联参考文献`, fixHint: '在 evidenceRefs 中关联可核验文献' })
    }
  }
  const completeness = total ? Math.round((filled / total) * 100) / 100 : 0
  const score = map.length ? Math.max(0, Math.round((completeness - Math.min(0.5, issues.length * 0.05)) * 100) / 100) : 0
  return { ok: true, arguments: map, issues, completeness, score, hasMap: map.length > 0 }
}

// ---------- 逻辑谬误检查 ----------

const FALLACY_RULES = [
  { type: 'hasty-generalization', label: '以偏概全', re: /(所有|一切|全部|必然|一定都|从来|无一例外)[^。！？]{0,30}(都|必然|一定)/, suggestion: '补充样本范围或改为限定表述（如「在本研究样本中」）' },
  { type: 'appeal-authority', label: '诉诸权威', re: /(专家|权威|名人|教授)[^。！？]{0,12}(都|说|认为|表示)[^。！？]{0,20}(所以|因此|必然|一定)/, suggestion: '给出具体证据或研究依据，而非仅凭身份' },
  { type: 'appeal-emotion', label: '诉诸情感', re: /(显然|可想而知|毫无疑问|令人震惊|不得不承认)/, suggestion: '用数据与逻辑替代情绪化措辞' },
  { type: 'ad-hominem', label: '人身攻击', re: /(这个人|作者|他|她)[^。！？]{0,10}(人品|水平差|不可信|不懂)/, suggestion: '针对论点本身反驳，不攻击个人' },
  { type: 'slippery-slope', label: '滑坡谬误', re: /(一旦|如果)[^。！？]{0,20}(就会|必将|最终导致)[^。！？]{0,20}(崩溃|失败|毁灭|无法挽回)/, suggestion: '说明每一步因果链条的证据' },
  { type: 'false-dilemma', label: '虚假两难', re: /(要么[^。！？]{0,20}要么|(要么|不是)[^。！？]{0,20}(就是|便是)[^。！？]{0,20}(没有|别无选择|只能))/, suggestion: '考虑是否存在第三种可能' },
  { type: 'circular', label: '循环论证', re: /(因为[^。！？]{2,12}是[^。！？]{2,12}，所以[^。！？]{2,12}是[^。！？]{2,12})/, suggestion: '避免用结论本身作为依据' },
  { type: 'correlation-causation', label: '相关当因果', re: /(相关|同时出现|伴随)[^。！？]{0,16}(说明|证明|导致|造成)/, suggestion: '相关不等于因果，需控制变量或实验设计' },
  { type: 'absolute', label: '绝对化表述', re: /(完全|绝对|百分之百|彻底|永远|绝不|一定|必然)/, suggestion: '改为更审慎的程度表述并给出证据' },
]

function detectFallacies(text) {
  const s = String(text || '')
  const sents = s.replace(/\r?\n/g, '。').split(/[。！？!?]+/).map((x) => x.trim()).filter((x) => x.length >= 4)
  const hits = []
  for (const sent of sents) {
    for (const rule of FALLACY_RULES) {
      if (rule.re.test(sent)) hits.push({ type: rule.type, label: rule.label, quote: sent.slice(0, 160), suggestion: rule.suggestion })
    }
  }
  return { ok: true, hits, count: hits.length, checkedSentences: sents.length }
}

// ---------- 反向大纲 ----------

function sectionRole(title) {
  const t = String(title || '')
  if (/引言|绪论|背景|前言|introduction/i.test(t)) return '引言'
  if (/方法|设计|method/i.test(t)) return '方法'
  if (/结果|发现|result|finding/i.test(t)) return '结果'
  if (/讨论|结论|启示|discussion|conclusion/i.test(t)) return '讨论/结论'
  if (/文献|综述|review/i.test(t)) return '文献综述'
  if (/摘要|abstract/i.test(t)) return '摘要'
  return '正文'
}

function reverseOutline(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const sections = Array.isArray(d.sections) ? d.sections : []
  const out = []
  for (const sec of sections) {
    const blocks = Array.isArray(sec.blocks) ? sec.blocks : []
    const paragraphs = blocks.filter((b) => b && (b.type === 'paragraph' || b.type === 'bullets' || b.type === 'numbered' || b.type === 'callout'))
    const topicSentences = []
    for (const b of paragraphs) {
      const text = String(b.text || '').trim()
      if (!text) continue
      const first = text.split(/[。！？!?\n]/)[0].trim()
      topicSentences.push({ blockId: b.id || '', text: first.slice(0, 160), chars: text.length })
    }
    const chars = paragraphs.reduce((n, b) => n + String(b.text || '').length, 0)
    const flags = []
    if (paragraphs.length === 0) flags.push('章节为空')
    if (chars > 1800) flags.push('章节偏长，建议拆分')
    if (paragraphs.length > 0 && topicSentences.some((t) => t.text.length < 6)) flags.push('存在过短/缺失主题句的段落')
    out.push({ key: String(sec.key || ''), title: String(sec.title || ''), role: sectionRole(sec.title), paragraphs: paragraphs.length, chars, topicSentences, flags })
  }
  const empty = out.filter((s) => s.paragraphs === 0).map((s) => s.title)
  return { ok: true, sections: out, sectionCount: out.length, emptySections: empty, summary: out.map((s) => `${s.title}（${s.role}）：${s.topicSentences.map((t) => t.text.slice(0, 40)).join(' / ') || '无段落'}`) }
}

// ---------- 写作检查（主题句 / 连贯性 / 冗余 / 学术语气 / 术语一致性） ----------

const COLLOQUIAL = ['我觉得', '我认为吧', '搞', '东西', '咱们', '特别特别', '超级', '贼', '蛮', '好多', '啥', '咋', '挺', '其实吧', '说白了', '反正', '差不多', '一下下']
const TRANSITIONS = ['因此', '然而', '此外', '首先', '其次', '最后', '综上', '但是', '同时', '另一方面', '由此可见', '总之', '例如', '换言之', '相反', ' consequently', 'however', 'moreover', 'therefore', 'in addition', 'furthermore']

function checkWriting(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const sections = Array.isArray(d.sections) ? d.sections : []
  const paragraphs = []
  for (const sec of sections) {
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || !['paragraph', 'bullets', 'numbered', 'callout', 'quote'].includes(String(b.type || ''))) continue
      const text = String(b.text || '').trim()
      if (!text) continue
      paragraphs.push({ blockId: b.id || '', sectionKey: String(sec.key || ''), sectionTitle: String(sec.title || ''), text })
    }
  }
  const full = paragraphs.map((p) => p.text).join('\n')
  const totalChars = full.replace(/\s+/g, '').length
  const issues = []
  // 主题句
  let weakTopic = 0
  for (const p of paragraphs) {
    const first = p.text.split(/[。！？!?\n]/)[0].trim()
    if (first.length < 6) { weakTopic++; issues.push({ type: 'topic-sentence', blockId: p.blockId, message: `段落主题句过短或缺失：${p.text.slice(0, 24)}…`, fixHint: '首句概括段落主旨' }) }
  }
  // 连贯性
  let transitionCount = 0
  for (let i = 0; i < paragraphs.length; i++) {
    if (TRANSITIONS.some((t) => paragraphs[i].text.toLowerCase().includes(t.trim().toLowerCase()))) transitionCount++
  }
  const cohesion = paragraphs.length ? Math.round((transitionCount / paragraphs.length) * 100) / 100 : 0
  if (paragraphs.length >= 3 && cohesion < 0.3) issues.push({ type: 'cohesion', message: `段落间过渡词使用偏少（${transitionCount}/${paragraphs.length}）`, fixHint: '在段落开头使用过渡语增强连贯性' })
  // 冗余
  const seen = new Set()
  let dupChars = 0
  for (const p of paragraphs) {
    for (const s of p.text.replace(/\r?\n/g, '。').split(/[。！？!?；;]+/).map((x) => x.trim()).filter((x) => x.length >= 10)) {
      const n = provenance.normalizeForMatch(s)
      if (seen.has(n)) { dupChars += s.length; issues.push({ type: 'redundancy', blockId: p.blockId, message: `重复表述：${s.slice(0, 40)}`, fixHint: '合并重复句' }) }
      else seen.add(n)
    }
  }
  const redundancy = totalChars ? Math.round((dupChars / totalChars) * 100) / 100 : 0
  // 学术语气
  let colloquialHits = 0
  for (const w of COLLOQUIAL) {
    const c = (full.match(new RegExp(w, 'g')) || []).length
    if (c) { colloquialHits += c; issues.push({ type: 'tone', message: `口语化表达「${w}」出现 ${c} 次`, fixHint: '替换为书面/学术表达' }) }
  }
  const colloquialRate = totalChars ? Math.round((colloquialHits / Math.max(1, totalChars / 1000)) * 100) / 100 : 0
  // 术语一致性（复用总结质量检查的术语/异形词规则）
  const q = summaryP1.quality({ sections })
  const termOk = q.terminology.consistent
  if (!termOk) issues.push({ type: 'terminology', message: `术语写法不一致：${q.terminology.variants.map((v) => v.canonical).join('、')}`, fixHint: '统一术语写法' })
  const penalty = Math.min(0.3, weakTopic * 0.04) + Math.min(0.2, redundancy * 1.2) + Math.min(0.25, colloquialHits * 0.04) + (termOk ? 0 : 0.08) + (paragraphs.length >= 3 && cohesion < 0.3 ? 0.08 : 0)
  const score = Math.max(0, Math.round((1 - penalty) * 100) / 100)
  return {
    ok: true, paragraphs: paragraphs.length, chars: totalChars, avgSentenceLen: q.avgSentenceLen, readability: q.readability,
    topicSentence: { weak: weakTopic, ok: paragraphs.length - weakTopic },
    cohesion: { transitions: transitionCount, ratio: cohesion },
    redundancy: { rate: redundancy },
    tone: { colloquialHits, colloquialRate, academic: colloquialHits === 0 },
    terminology: q.terminology,
    score, issues,
  }
}

// ---------- 与书籍 / 日志 / PDF 划线联动 ----------

function collectEvidencePool(artifacts) {
  const pool = []
  for (const a of Array.isArray(artifacts) ? artifacts : []) {
    if (!a || typeof a !== 'object') continue
    const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
    const push = (quote, extra) => {
      const q = String(quote || '').trim()
      if (q.length < 4) return
      pool.push({ quote: q.slice(0, 400), artifactId: String(a.artifactId || ''), artifactTitle: String(a.title || ''), module: String(a.module || ''), ...(extra || {}) })
    }
    for (const h of Array.isArray(doc.highlights) ? doc.highlights : []) push(h && (h.quote || h.text), { kind: 'highlight', sourceId: h && h.sourceId, locator: h && h.locator, note: h && h.note })
    const walkNodes = (nodes) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        for (const an of Array.isArray(n.anchors) ? n.anchors : []) push(an && an.quote, { kind: 'anchor', sourceId: an.sourceId, locator: an.locator, blockId: n.id })
        if (n.note) push(n.note, { kind: 'note', blockId: n.id })
        walkNodes(n.children)
      }
    }
    walkNodes(doc.nodes)
    for (const sec of Array.isArray(doc.sections) ? doc.sections : []) {
      for (const b of Array.isArray(sec && sec.blocks) ? sec.blocks : []) {
        for (const an of Array.isArray(b && b.anchors) ? b.anchors : []) push(an && an.quote, { kind: 'anchor', sourceId: an.sourceId, locator: an.locator, blockId: b.id })
        if (b && b.attrs && Array.isArray(b.attrs.highlights)) for (const h of b.attrs.highlights) push(h && (h.quote || h.text), { kind: 'highlight', sourceId: h.sourceId })
      }
    }
  }
  return pool
}

function keywordsOf(text) {
  const set = new Set()
  const s = String(text || '')
  for (const m of s.toLowerCase().match(/[a-z][a-z-]{3,}/g) || []) set.add(m)
  for (const chunk of s.split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length && i < 24; i++) set.add(chunk.slice(i, i + 2))
  }
  return set
}

function linkEvidence(doc, artifacts) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const pool = collectEvidencePool(artifacts)
  const suggestions = []
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || String(b.type || '') !== 'paragraph') continue
      const text = String(b.text || '')
      if (text.length < 20) continue
      const kws = keywordsOf(text)
      const scored = []
      for (const ev of pool) {
        const ek = keywordsOf(`${ev.quote} ${ev.note || ''}`)
        let shared = 0
        for (const k of ek) if (kws.has(k)) shared++
        if (shared >= 2) scored.push({ ...ev, score: shared })
      }
      scored.sort((a, b2) => b2.score - a.score)
      if (scored.length) suggestions.push({ sectionKey: String(sec.key || ''), blockId: b.id || '', text: text.slice(0, 60), evidence: scored.slice(0, 3) })
    }
  }
  return { ok: true, poolSize: pool.length, suggestions, note: pool.length ? '' : '项目中还没有可联动的书籍划线 / 日志 / PDF 素材证据' }
}

// ---------- 引用插入 / 核对 / 文献矩阵 ----------

function citationMarker(ref, style, n) {
  const st = ['GB/T 7714-2015', 'APA', 'MLA', 'IEEE'].includes(style) ? style : 'GB/T 7714-2015'
  if (st === 'APA' || st === 'MLA') {
    const first = Array.isArray(ref.authors) && ref.authors[0] ? String(ref.authors[0]).split(/[\s,]+/).pop() : 'Anon'
    return st === 'APA' ? `(${first}, ${ref.year || 'n.d.'})` : `(${first})`
  }
  return `[${n}]`
}

function insertCitation(doc, payload) {
  const d = doc && typeof doc === 'object' ? JSON.parse(JSON.stringify(doc)) : {}
  const p = payload && typeof payload === 'object' ? payload : {}
  const refs = Array.isArray(d.references) ? d.references : []
  const refId = String(p.refId || '')
  const idx = refs.findIndex((r) => r && String(r.id) === refId)
  if (idx < 0) return { ok: false, error: 'ref-not-found', message: '参考文献中找不到该编号' }
  const style = String(p.style || (d.format && d.format.citationStyle) || 'GB/T 7714-2015')
  const marker = citationMarker(refs[idx], style, idx + 1)
  let target = null
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    if (p.sectionKey && String(sec.key || '') !== String(p.sectionKey)) continue
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (p.blockId && String(b.id || '') !== String(p.blockId)) continue
      if (!p.blockId && String(b.type || '') !== 'paragraph') continue
      target = b; break
    }
    if (target) break
  }
  if (!target) return { ok: false, error: 'block-not-found', message: '找不到要插入引用的段落' }
  const text = String(target.text || '')
  if (text.includes(marker)) return { ok: true, changed: false, marker, refId, doc: d, blockId: target.id || '' }
  target.text = `${text.trim()} ${marker}`
  if (!target.attrs || typeof target.attrs !== 'object') target.attrs = {}
  target.attrs.citations = Array.isArray(target.attrs.citations) ? target.attrs.citations : []
  if (!target.attrs.citations.some((c) => c && c.refId === refId)) target.attrs.citations.push({ refId, marker, style })
  return { ok: true, changed: true, marker, refId, doc: d, blockId: target.id || '' }
}

function citationCheck(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const refs = Array.isArray(d.references) ? d.references : []
  const used = new Set()
  const unresolved = []
  const inText = []
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      const text = String((b && b.text) || '')
      for (const m of text.matchAll(/\[(\d{1,3})\]/g)) {
        const n = Number(m[1])
        inText.push({ sectionKey: String(sec.key || ''), blockId: (b && b.id) || '', marker: m[0], refIndex: n })
        if (n >= 1 && n <= refs.length) used.add(String(refs[n - 1].id))
        else unresolved.push({ marker: m[0], blockId: (b && b.id) || '', reason: '编号超出参考文献列表' })
      }
      for (const c of Array.isArray(b && b.attrs && b.attrs.citations) ? b.attrs.citations : []) {
        if (c && c.refId) {
          if (refs.some((r) => r && String(r.id) === String(c.refId))) used.add(String(c.refId))
          else unresolved.push({ marker: String(c.marker || ''), blockId: (b && b.id) || '', reason: `引用编号 ${c.refId} 不存在` })
        }
      }
      for (const m of text.matchAll(/\(([A-Z][A-Za-z'-]+),\s*(\d{4}|n\.d\.)\)/g)) {
        const hit = refs.find((r) => r && Array.isArray(r.authors) && r.authors.some((a) => String(a).includes(m[1])) && String(r.year || '') === m[2])
        inText.push({ sectionKey: String(sec.key || ''), blockId: (b && b.id) || '', marker: m[0], refIndex: hit ? refs.indexOf(hit) + 1 : 0 })
        if (hit) used.add(String(hit.id))
        else unresolved.push({ marker: m[0], blockId: (b && b.id) || '', reason: '作者-年份在参考文献中未找到匹配' })
      }
    }
  }
  const uncited = refs.filter((r) => r && !used.has(String(r.id))).map((r) => ({ id: String(r.id || ''), title: String(r.title || '') }))
  const coverage = refs.length ? Math.round((used.size / refs.length) * 100) / 100 : (inText.length ? 0 : 1)
  return { ok: true, refs: refs.length, inTextCount: inText.length, inText, usedRefIds: Array.from(used), uncited, unresolved, coverage, pass: unresolved.length === 0 && (refs.length === 0 || uncited.length === 0) }
}

function buildLiteratureMatrix(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const refs = Array.isArray(d.references) ? d.references : []
  const usedIn = new Map()
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      const text = String((b && b.text) || '')
      refs.forEach((r, i) => {
        const mark = `[${i + 1}]`
        const byAttr = Array.isArray(b && b.attrs && b.attrs.citations) && b.attrs.citations.some((c) => c && String(c.refId) === String(r.id))
        if (text.includes(mark) || byAttr) {
          if (!usedIn.has(String(r.id))) usedIn.set(String(r.id), [])
          usedIn.get(String(r.id)).push(String(sec.title || sec.key || ''))
        }
      })
    }
  }
  const rows = refs.map((r) => ({
    id: String(r.id || ''), title: String(r.title || ''), authors: Array.isArray(r.authors) ? r.authors : [], year: String(r.year || ''), venue: String(r.journal || r.booktitle || r.publisher || ''),
    doi: String(r.doi || ''), url: String(r.url || ''), verification: r.verification || null, usedInSections: Array.from(new Set(usedIn.get(String(r.id)) || [])), cited: usedIn.has(String(r.id)),
  }))
  return { ok: true, rows, total: rows.length, cited: rows.filter((r) => r.cited).length, uncited: rows.filter((r) => !r.cited).length }
}

function insertSectionTemplates(doc, payload) {
  const d = doc && typeof doc === 'object' ? JSON.parse(JSON.stringify(doc)) : {}
  const p = payload && typeof payload === 'object' ? payload : {}
  const which = Array.isArray(p.which) && p.which.length ? p.which.filter((k) => SECTION_TEMPLATES[k]) : Object.keys(SECTION_TEMPLATES)
  if (!Array.isArray(d.sections)) d.sections = []
  const added = []
  for (const key of which) {
    const tpl = SECTION_TEMPLATES[key]
    if (d.sections.some((s) => s && (s.key === key || String(s.title || '').includes(tpl.title)))) continue
    d.sections.push({ key, title: tpl.title, blocks: [{ id: schema.genId('b'), type: 'callout', text: tpl.text, attrs: { template: true }, origin: 'inference', anchors: [], locked: false }] })
    added.push(key)
  }
  return { ok: true, doc: d, added, templates: SECTION_TEMPLATES }
}

// ---------- Rubric 评分 / 逐段批注 / 相似度自查 / AI 味检测 / 润色翻译 ----------

function scoreRubric(doc, opts, deps) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const sections = Array.isArray(d.sections) ? d.sections : []
  const refs = Array.isArray(d.references) ? d.references : []
  const arg = checkArgumentMap(d)
  const writing = checkWriting(d)
  const cit = citationCheck(d)
  const checks = []
  // 结构：章节数量与各章节是否有内容
  const filledSections = sections.filter((s) => Array.isArray(s.blocks) && s.blocks.some((b) => String((b && b.text) || '').trim().length >= 20)).length
  const structure = sections.length ? Math.round((filledSections / sections.length) * 100) : 0
  checks.push({ key: 'structure', label: '结构', score: structure, weight: 0.2, basis: `${filledSections}/${sections.length} 个章节有实质内容`, comments: structure < 100 ? '存在空章节或内容不足的章节' : '章节结构完整' })
  // 论证
  const fall = detectFallacies(sections.map((s) => (Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text || '').join('\n')).join('\n'))
  const argument = arg.hasMap ? Math.max(0, Math.round((arg.score * 100) - fall.count * 8)) : 0
  checks.push({ key: 'argument', label: '论证', score: argument, weight: 0.2, basis: arg.hasMap ? `论证地图 ${arg.arguments.length} 条，完整度 ${Math.round(arg.completeness * 100)}%，疑似谬误 ${fall.count} 处` : '缺少论证地图（argumentMap）', comments: arg.hasMap ? (arg.issues.length ? '存在缺失依据/推理或反驳的论点' : '论证要素完整') : '建议补充 Toulmin 论证地图' })
  // 证据
  const verified = refs.filter((r) => r && r.verification && r.verification.status === 'verified').length
  const withDoiUrl = refs.filter((r) => r && (r.doi || r.url)).length
  const evidenceTable = Array.isArray(d.evidenceTable) ? d.evidenceTable.length : 0
  const evidence = Math.min(100, Math.round((refs.length ? ((withDoiUrl / refs.length) * 60 + (verified / refs.length) * 40) : 0) * 0.7 + Math.min(1, evidenceTable / 3) * 30))
  checks.push({ key: 'evidence', label: '证据', score: evidence, weight: 0.2, basis: `参考文献 ${refs.length} 条（有 DOI/URL ${withDoiUrl}，已核验 ${verified}）；证据表 ${evidenceTable} 行`, comments: evidence < 60 ? '补充可核验文献并完成引文核验' : '证据基本可核验' })
  // 表达
  const expression = Math.round(writing.score * 100)
  checks.push({ key: 'expression', label: '表达', score: expression, weight: 0.15, basis: `平均句长 ${writing.avgSentenceLen} 字；主题句薄弱 ${writing.topicSentence.weak} 处；口语化 ${writing.tone.colloquialHits} 处；冗余率 ${Math.round(writing.redundancy.rate * 100)}%`, comments: expression < 75 ? '精简长句与口语化表达，补充过渡与主题句' : '表达清晰、学术语气良好' })
  // 引用
  const citation = Math.round((cit.coverage * 0.5 + (cit.unresolved.length ? 0 : 0.5)) * 100)
  checks.push({ key: 'citation', label: '引用', score: citation, weight: 0.15, basis: `参考文献 ${cit.refs} 条，已引用 ${cit.usedRefIds.length} 条；未引用 ${cit.uncited.length} 条；无法解析 ${cit.unresolved.length} 处`, comments: cit.pass ? '正文引用与参考文献一一对应' : '补充未引用文献或修正引用标记' })
  // 原创性
  const sim = similarityCheck(d, o)
  const ai = detectAiStyle(d)
  const originality = Math.max(0, Math.min(100, Math.round(100 - sim.maxSimilarity * 60 - Math.max(0, ai.aiFlavorScore - 0.3) * 40 - (d.mode === 'draft' ? 15 : 0))))
  checks.push({ key: 'originality', label: '原创性', score: originality, weight: 0.1, basis: `自查最大相似度 ${Math.round(sim.maxSimilarity * 100)}%；AI 味指数 ${Math.round(ai.aiFlavorScore * 100)}%${d.mode === 'draft' ? '；当前为 AI 初稿模式' : ''}`, comments: originality < 60 ? '相似度或模板化表达偏高，建议改写并补足个人分析' : '原创性自查风险较低' })
  let total = 0
  for (const c of checks) total += c.score * c.weight
  total = Math.round(total)
  const level = total >= 90 ? '优秀' : total >= 80 ? '良好' : total >= 60 ? '合格' : '待改进'
  const comments = checks.filter((c) => c.score < 75).map((c) => `${c.label}：${c.comments}`)
  return { ok: true, criteria: checks, total, level, comments, mode: d.mode === 'draft' ? 'draft' : 'coach', generatedAt: Date.now() }
}

function annotateParagraphs(doc, opts, deps) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const annotations = []
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    let idx = 0
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || String(b.type || '') !== 'paragraph') continue
      idx++
      const text = String(b.text || '')
      if (text.trim().length < 10) continue
      const comments = []
      if (text.length > 300) comments.push({ type: 'length', severity: 'low', message: '段落偏长（>300 字），建议拆分为 2~3 段' })
      const first = text.split(/[。！？!?\n]/)[0].trim()
      if (first.length < 6) comments.push({ type: 'topic-sentence', severity: 'medium', message: '缺少明确主题句，建议首句概括段落主旨' })
      if (!/\[\d+\]|\([A-Z][A-Za-z'-]+,\s*(\d{4}|n\.d\.)\)/.test(text) && !(b.attrs && Array.isArray(b.attrs.citations) && b.attrs.citations.length)) comments.push({ type: 'citation', severity: 'low', message: '本段未标注引用；如包含他人观点或数据请补充引用' })
      for (const w of COLLOQUIAL) if (text.includes(w)) comments.push({ type: 'tone', severity: 'medium', message: `口语化表达「${w}」：建议改为书面学术表达` })
      if (/[!]{2,}|[？]{2,}/.test(text)) comments.push({ type: 'tone', severity: 'low', message: '避免连续感叹号/问号，保持学术语气' })
      if (comments.length) annotations.push({ sectionKey: String(sec.key || ''), sectionTitle: String(sec.title || ''), blockId: b.id || '', index: idx, preview: text.slice(0, 60), comments })
    }
  }
  return { ok: true, annotations, count: annotations.length, totalComments: annotations.reduce((n, a) => n + a.comments.length, 0) }
}

function similarityCheck(doc, opts, deps) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const materials = []
  if (Array.isArray(o.materials)) for (const m of o.materials) materials.push(typeof m === 'string' ? { id: 'material', title: '素材', text: m } : { id: String((m && m.id) || 'material'), title: String((m && m.title) || '素材'), text: String((m && m.text) || '') })
  if (deps && Array.isArray(deps.materials)) for (const m of deps.materials) materials.push(typeof m === 'string' ? { id: 'material', title: '素材', text: m } : { id: String((m && m.id) || 'material'), title: String((m && m.title) || '素材'), text: String((m && m.text) || '') })
  const sents = []
  for (const sec of Array.isArray(d.sections) ? d.sections : []) {
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || !b.text) continue
      for (const s of String(b.text).replace(/\r?\n/g, '。').split(/[。！？!?；;]+/).map((x) => x.trim()).filter((x) => x.length >= 10)) sents.push({ sectionKey: String(sec.key || ''), blockId: b.id || '', text: s })
    }
  }
  const norm = (s) => provenance.normalizeForMatch(s)
  const seen = new Set()
  let dupChars = 0
  for (const s of sents) {
    const n = norm(s.text)
    if (seen.has(n)) dupChars += s.text.length
    else seen.add(n)
  }
  const totalChars = sents.reduce((n, s) => n + s.text.length, 0) || 1
  const selfSimilarity = Math.round((dupChars / totalChars) * 100) / 100
  const grams = (s) => { const set = new Set(); const t = norm(s); for (let i = 0; i + 6 <= t.length; i++) set.add(t.slice(i, i + 6)); return set }
  const externalMatches = []
  let maxSimilarity = 0
  if (materials.length) {
    const mg = materials.map((m) => ({ ...m, grams: grams(m.text) }))
    for (const s of sents) {
      const sg = grams(s.text)
      if (!sg.size) continue
      let best = null
      for (const m of mg) {
        if (!m.grams.size) continue
        let inter = 0
        for (const g of sg) if (m.grams.has(g)) inter++
        const sim = Math.round((inter / sg.size) * 100) / 100
        if (sim >= 0.5 && (!best || sim > best.similarity)) best = { sourceId: m.id, title: m.title, similarity: sim }
      }
      if (best) {
        externalMatches.push({ sectionKey: s.sectionKey, blockId: s.blockId, sentence: s.text.slice(0, 160), sourceId: best.sourceId, title: best.title, similarity: best.similarity })
        if (best.similarity > maxSimilarity) maxSimilarity = best.similarity
      }
    }
  }
  const risk = maxSimilarity >= 0.7 || externalMatches.length >= 4 || selfSimilarity >= 0.25 ? 'high' : (maxSimilarity >= 0.5 || selfSimilarity >= 0.1 ? 'medium' : 'low')
  return {
    ok: true, sentences: sents.length, selfSimilarity, externalMatches, maxSimilarity, risk,
    riskLabel: { high: '风险偏高', medium: '中等风险', low: '低风险' }[risk],
    note: '相似度/查重自查仅基于本地产物与已提供素材的字符片段比对，不等同于学校正式查重系统；正式查重请以学校指定系统为准',
  }
}

const AI_STYLE_RULES = [
  { type: 'ai-connector', label: 'AI 常用连接词', re: /(综上所述|值得注意的是|不可忽视的是|总而言之|由此可见)/g, suggestion: '减少套话连接词，直接给出内容' },
  { type: 'ai-parallel', label: '模板化排比', re: /(首先[^。]{2,40}其次[^。]{2,40}最后)/g, suggestion: '用自然逻辑连接替代「首先/其次/最后」' },
  { type: 'ai-vague', label: '空泛套话', re: /(随着[^。]{2,30}的发展|在当今社会|具有重要的(现实|理论)?意义|发挥着重要作用|越来越受到[^。]{0,10}关注)/g, suggestion: '用具体背景、数据或问题替代空泛开场' },
  { type: 'ai-template', label: '模板化句式', re: /(本文将从[^。]{2,30}角度|通过以上分析[^。]{0,20}|不难发现|众所周知)/g, suggestion: '改写为具体研究问题与论证' },
  { type: 'colloquial', label: '口语化表达', re: /(我觉得|说白了|反正|咱们|东西|搞|好多|特别特别|超级|啥)/g, suggestion: '替换为书面学术表达' },
]

function detectAiStyle(doc) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const texts = []
  for (const sec of Array.isArray(d.sections) ? d.sections : []) for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) if (b && b.text) texts.push(String(b.text))
  const full = texts.join('\n')
  const chars = full.replace(/\s+/g, '').length || 1
  const hits = []
  let aiHits = 0
  let colloquialHits = 0
  let templateHits = 0
  for (const rule of AI_STYLE_RULES) {
    const matches = full.match(rule.re) || []
    if (!matches.length) continue
    for (const m of matches.slice(0, 6)) hits.push({ type: rule.type, label: rule.label, quote: String(m).slice(0, 80), suggestion: rule.suggestion })
    if (rule.type === 'colloquial') colloquialHits += matches.length
    else if (rule.type === 'ai-template' || rule.type === 'ai-parallel') templateHits += matches.length
    else aiHits += matches.length
  }
  const per1000 = (n) => Math.round((n / Math.max(1, chars / 1000)) * 100) / 100
  const aiFlavorScore = Math.min(1, Math.round((per1000(aiHits) / 8 + (aiHits > 0 ? 0.15 : 0)) * 100) / 100)
  const colloquialScore = Math.min(1, Math.round((per1000(colloquialHits) / 8 + (colloquialHits > 0 ? 0.15 : 0)) * 100) / 100)
  const templateScore = Math.min(1, Math.round((per1000(templateHits) / 6 + (templateHits > 0 ? 0.15 : 0)) * 100) / 100)
  return { ok: true, chars, hits, aiFlavorScore, colloquialScore, templateScore, aiHits, colloquialHits, templateHits }
}

async function polish(doc, payload, deps) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const p = payload && typeof payload === 'object' ? payload : {}
  const mode = String(p.mode || 'polish')
  const lang = String(p.lang || 'zh')
  const sections = Array.isArray(d.sections) ? d.sections : []
  const targets = []
  for (const sec of sections) {
    if (p.sectionKey && String(sec.key || '') !== String(p.sectionKey)) continue
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || !['paragraph', 'bullets', 'callout'].includes(String(b.type || ''))) continue
      if (String(b.text || '').trim().length < 10) continue
      targets.push({ sec, b })
    }
  }
  if (!targets.length) return { ok: false, error: 'no-target', message: '没有可润色/翻译的段落' }
  if (!common.aiAvailable(deps)) return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法润色/翻译（不冒充 AI 改写）' }
  const brief = targets.slice(0, 30).map((t, i) => ({ i, text: String(t.b.text).slice(0, 1200) }))
  const instruction = mode === 'translate'
    ? (lang === 'en' ? '把每段翻译为学术英文（保留术语与引用标记，不增删事实）' : '把每段翻译为学术中文（保留术语与引用标记，不增删事实）')
    : (lang === 'en' ? '对每段做学术英文润色（保持原意与引用标记）' : '对每段做学术中文润色（保持原意与引用标记，去除口语化与冗余）')
  try {
    const user = [
      '只输出一个 JSON 对象：{"items":[{"i":序号,"text":"处理后的段落"}]}。',
      instruction + '；不添加原文没有的数据或引用。',
      JSON.stringify(brief).slice(0, 12000),
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是学术写作编辑，只输出合法 JSON。', user, maxTokens: 8192, retries: 1 })
    const items = Array.isArray(r.data.items) ? r.data.items : []
    const out = JSON.parse(JSON.stringify(d))
    const flat = []
    for (const sec of Array.isArray(out.sections) ? out.sections : []) {
      if (p.sectionKey && String(sec.key || '') !== String(p.sectionKey)) continue
      for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
        if (!b || !['paragraph', 'bullets', 'callout'].includes(String(b.type || ''))) continue
        if (String(b.text || '').trim().length < 10) continue
        flat.push(b)
      }
    }
    let updated = 0
    for (const it of items) {
      const idx = Number(it && it.i)
      if (!(idx >= 0 && idx < flat.length)) continue
      const next = String((it && it.text) || '').trim()
      if (next && next !== flat[idx].text) { flat[idx].text = next.slice(0, 6000); updated++ }
    }
    return { ok: true, doc: out, updated, mode, lang, aiUsed: true, note: `已${mode === 'translate' ? '翻译' : '润色'} ${updated} 段（在线 AI，需人工核对）` }
  } catch (e) {
    return { ok: false, error: (e && e.code) || 'polish-failed', message: String((e && e.message) || e) }
  }
}

function checkP1(doc, opts, deps) {
  const d = doc && typeof doc === 'object' ? doc : {}
  const arg = checkArgumentMap(d)
  const fall = detectFallacies((Array.isArray(d.sections) ? d.sections : []).map((s) => (Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text || '').join('\n')).join('\n'))
  const writing = checkWriting(d)
  const rubric = scoreRubric(d, opts, deps)
  const ai = detectAiStyle(d)
  const checks = []
  const add = (id, label, passed, detail, severity) => checks.push({ id, label, passed: Boolean(passed), detail: String(detail || ''), severity: severity || 'medium' })
  add('argument-map', 'Toulmin 论证地图', arg.hasMap && arg.completeness >= 0.6 && !arg.issues.some((i) => i.type === 'missing-evidence' || i.type === 'logical-gap'), arg.hasMap ? `论证 ${arg.arguments.length} 条，完整度 ${Math.round(arg.completeness * 100)}%，问题 ${arg.issues.length} 处` : '缺少论证地图', 'high')
  add('fallacies', '逻辑谬误检查', fall.count === 0, fall.count ? `发现 ${fall.count} 处疑似谬误：${fall.hits.slice(0, 3).map((h) => h.label).join('、')}` : `检查 ${fall.checkedSentences} 句，未发现明显谬误`, 'medium')
  add('writing', '写作质量（主题句/连贯/冗余/语气/术语）', writing.score >= 0.7, `得分 ${Math.round(writing.score * 100)}%；主题句薄弱 ${writing.topicSentence.weak}；口语化 ${writing.tone.colloquialHits}；冗余率 ${Math.round(writing.redundancy.rate * 100)}%`, 'medium')
  add('ai-style', 'AI 味/模板化检测', ai.aiFlavorScore < 0.6 && ai.templateScore < 0.6, `AI 味 ${Math.round(ai.aiFlavorScore * 100)}% · 口语化 ${Math.round(ai.colloquialScore * 100)}% · 模板化 ${Math.round(ai.templateScore * 100)}%`, 'low')
  const passed = checks.filter((c) => c.passed).length
  const score = checks.length ? Math.round((passed / checks.length) * 100) / 100 : 0
  return { ok: true, module: 'paper', checks, score, argument: arg, fallacies: fall, writing, rubric, aiStyle: ai, issues: checks.filter((c) => !c.passed).map((c) => ({ dimension: 'p1-' + c.id, severity: c.severity, message: c.label + '：' + c.detail, fixHint: '按论证/写作检查建议修改' })) }
}

module.exports = {
  RUBRIC,
  SECTION_TEMPLATES,
  FALLACY_RULES,
  COLLOQUIAL,
  normalizeArgumentMap,
  checkArgumentMap,
  detectFallacies,
  reverseOutline,
  sectionRole,
  checkWriting,
  collectEvidencePool,
  linkEvidence,
  citationMarker,
  insertCitation,
  citationCheck,
  buildLiteratureMatrix,
  insertSectionTemplates,
  scoreRubric,
  annotateParagraphs,
  similarityCheck,
  detectAiStyle,
  polish,
  checkP1,
}
