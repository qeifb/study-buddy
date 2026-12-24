'use strict'

// 知识导图 P0（计划 2.1）：节点溯源（时间戳/页码/章节 + 原话/推断）+ 局部 AI 操作（扩写/精简/换例/翻译/纠错/出题/闪卡）
const common = require('./common')
const pq = require('./prompt-quality')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')

const PROMPT_VER = 2
const MODULE = 'outline'
const LOCAL_OPS = ['expand', 'condense', 'example', 'translate', 'proofread', 'quiz', 'flashcard']
const OP_LABEL = {
  expand: '扩写',
  condense: '精简',
  example: '换例子',
  translate: '翻译',
  proofread: '纠错',
  quiz: '出题',
  flashcard: '生成闪卡',
}

const HARD_FORMAT = `JSON 结构：{"nodes":[{"text":"节点文字","origin":"source|inference","quote":"逐字原文片段（无则空串）","timestamp":0,"page":0,"children":[同结构]}]}。
- 顶层 nodes 为 1~3 个中心主题；每个中心主题 2~6 个分支，每个分支 0~4 个子要点。
- 节点文字 ≤ 30 字；有原文依据的节点给 quote（逐字摘自素材）且 origin="source"，否则 origin="inference"。`

function normalizeNodes(list, materials, depth) {
  const out = []
  const arr = Array.isArray(list) ? list : []
  for (const raw of arr) {
    const x = raw && typeof raw === 'object' ? raw : { text: String(raw || '') }
    const text = String(x.text || x.title || '').trim().slice(0, 120)
    if (!text) continue
    const ra = common.resolveBlockAnchors(x, materials, depth === 0 ? 'source' : 'inference')
    const attrs = x.attrs && typeof x.attrs === 'object' ? { ...x.attrs } : {}
    if (x.timestamp !== undefined && x.timestamp !== null && x.timestamp !== '') attrs.timestamp = Number(x.timestamp) || 0
    if (x.page !== undefined && x.page !== null && x.page !== '') attrs.page = Number(x.page) || 0
    if (x.keyPoint) attrs.keyPoint = Boolean(x.keyPoint)
    if (x.difficulty) attrs.difficulty = String(x.difficulty)
    if (x.frequency) attrs.frequency = String(x.frequency)
    const node = {
      text,
      origin: ra.origin,
      anchors: ra.anchors,
      anchors: ra.anchors,
      mastery: schema.MASTERY.includes(x.mastery) ? x.mastery : null,
      tags: Array.isArray(x.tags) ? x.tags.map(String).slice(0, 10) : [],
      note: String(x.note || ''),
      attrs,
      children: normalizeNodes(x.children, materials, (depth || 0) + 1),
    }
    out.push(node)
  }
  return out
}

function buildDoc(data, materials) {
  const d = data && typeof data === 'object' ? data : {}
  const nodes = normalizeNodes(d.nodes, materials, 0)
  return { nodes, layout: String(d.layout || 'tree'), links: Array.isArray(d.links) ? d.links : [] }
}

async function generate({ values, template, materials, profileSummary, model }, deps) {
  const user = common.buildBasePrompt({
    role: '你是知识导图设计师：把素材整理成层级清晰、可回溯原文的知识导图。',
    hardFormat: HARD_FORMAT,
    task: '根据素材生成知识导图。每个有依据的节点必须给出逐字 quote，并在可能时给出素材中的时间戳（[mm:ss]）或页码。',
    template,
    profileSummary,
    values,
    materials,
    extraRules: [
      '双角色侧重：学生版突出考点、易错点、掌握度提示；教师版突出教学结构、重难点与课堂提问链（写在节点文字或 note 中，不改变 JSON 结构）。',
      pq.OUTLINE_RULES,
    ].join('\n'),
    selfCheck: pq.OUTLINE_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的知识导图设计师，只输出合法 JSON。', user, maxTokens: 16384, retries: 1 })
  const doc = buildDoc(r.data, materials)
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if (!doc.nodes.length || !valid.ok) {
    throw Object.assign(new Error('模型返回的导图为空或缺少节点文字，请重试'), { code: 'empty-outline' })
  }
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model }
}

function findNode(doc, nodeId) {
  const e = schema.findBlockEntry(doc, nodeId)
  if (!e || !e.isNode) return null
  return e
}

function textOpInstruction(op, text, extra) {
  const ex = extra ? `（补充要求：${String(extra).slice(0, 200)}）` : ''
  if (op === 'expand') return `请把下面这个导图节点扩写成 2~3 句、信息更完整但不虚构事实的表述，保持原意。${ex}\n节点：${text}`
  if (op === 'condense') return `请把下面这个导图节点精简成一句不超过 20 字的核心表述，保留关键术语。${ex}\n节点：${text}`
  if (op === 'example') return `请为下面这个导图节点换一个更贴近学习者的具体例子（一句例子 + 一句点明对应概念），不要编造数据。${ex}\n节点：${text}`
  if (op === 'translate') return `请把下面这个导图节点翻译成英文（术语准确，保留中文术语在括号内）。${ex}\n节点：${text}`
  if (op === 'proofread') return `请检查并纠正下面这个导图节点中的错别字、语病与术语错误，只返回纠正后的节点文字，不要解释。${ex}\n节点：${text}`
  return text
}

function cleanPlain(raw) {
  let s = common.stripThinking(raw)
  s = s.replace(/^```[a-zA-Z]*\s*/m, '').replace(/\s*```$/m, '').trim()
  s = s.replace(/^(扩写|精简|换例|翻译|纠错)(结果)?[:：]\s*/, '')
  return s.slice(0, 1200)
}

async function runLocalOp(node, op, extra, deps) {
  const opName = String(op || '').trim()
  if (!LOCAL_OPS.includes(opName)) return { ok: false, error: 'unsupported-op', message: '不支持的局部操作' }
  const before = String(node.text || '')
  if (!before.trim()) return { ok: false, error: 'node-empty', message: '节点文字为空' }
  if (opName === 'quiz') {
    const user = [
      '只输出一个 JSON 对象：{"quiz":[{"type":"single|multiple|judge|short|case|code","question":"题干","options":["A","B"],"answer":"答案","explanation":"解析","difficulty":"easy|medium|hard","concept":"知识点"}]}。',
      '根据下面这个导图节点出 1~2 道题，题目必须能由该节点内容回答，不要编造素材外事实。',
      `节点：${before}`,
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是出题老师，只输出合法 JSON。', user, maxTokens: 3200, retries: 1 })
    const list = Array.isArray(r.data.quiz) ? r.data.quiz : []
    const quiz = list.map((q) => ({
      id: schema.genId('q'),
      type: common.normalizeQuestionType(q && q.type),
      question: String((q && q.question) || '').slice(0, 600),
      options: Array.isArray(q && q.options) ? q.options.map(String).slice(0, 8) : [],
      answer: q && q.answer !== undefined ? q.answer : '',
      explanation: String((q && q.explanation) || '').slice(0, 800),
      difficulty: String((q && q.difficulty) || 'medium'),
      concept: String((q && q.concept) || before).slice(0, 80),
    })).filter((q) => q.question)
    if (!quiz.length) return { ok: false, error: 'empty-quiz', message: '模型没有返回有效题目' }
    if (!node.attrs || typeof node.attrs !== 'object') node.attrs = {}
    node.attrs.quiz = (Array.isArray(node.attrs.quiz) ? node.attrs.quiz : []).concat(quiz)
    return { ok: true, op: opName, changed: true, before, after: before, node, generated: { quiz } }
  }
  if (opName === 'flashcard') {
    const user = [
      '只输出一个 JSON 对象：{"flashcards":[{"front":"正面问题","back":"背面答案"}]}。',
      '根据下面这个导图节点生成 1~2 张问答式闪卡，正面是问题，背面是简洁答案。',
      `节点：${before}`,
    ].join('\n')
    const r = await common.generateJson({ deps, system: '你是闪卡设计师，只输出合法 JSON。', user, maxTokens: 2400, retries: 1 })
    const list = Array.isArray(r.data.flashcards) ? r.data.flashcards : []
    const flashcards = list.map((c) => ({ front: String((c && (c.front || c.question)) || '').slice(0, 400), back: String((c && (c.back || c.answer)) || '').slice(0, 800) })).filter((c) => c.front)
    if (!flashcards.length) return { ok: false, error: 'empty-flashcards', message: '模型没有返回有效闪卡' }
    if (!node.attrs || typeof node.attrs !== 'object') node.attrs = {}
    node.attrs.flashcards = (Array.isArray(node.attrs.flashcards) ? node.attrs.flashcards : []).concat(flashcards)
    return { ok: true, op: opName, changed: true, before, after: before, node, generated: { flashcards } }
  }
  let after = ''
  if (typeof deps.rewrite === 'function') {
    const out = await deps.rewrite({ text: before, instruction: OP_LABEL[opName], op: opName, extra: String(extra || '') })
    after = cleanPlain(out && typeof out === 'object' ? (out.text !== undefined ? out.text : '') : out)
  } else {
    const user = textOpInstruction(opName, before, extra)
    const raw = await common.callChatText(deps, [
      { role: 'system', content: '你是严谨的学习内容编辑，只返回处理后的节点文字，不要解释、不要代码围栏。' },
      { role: 'user', content: user },
    ], { maxTokens: 2000, tokenKind: 'expert' })
    after = cleanPlain(raw)
  }
  if (!after) return { ok: false, error: 'empty-result', message: '局部操作结果为空，已保留原文' }
  const changed = after !== before
  if (changed) {
    node.text = after.slice(0, 300)
    if (!node.attrs || typeof node.attrs !== 'object') node.attrs = {}
    node.attrs.lastOp = { op: opName, at: Date.now(), before: before.slice(0, 300) }
  }
  return { ok: true, op: opName, changed, before, after: node.text, node }
}

async function applyLocalOp(artifact, nodeId, op, extra, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const entry = findNode(a.doc, nodeId)
  if (!entry) return { ok: false, error: 'node-not-found', message: '找不到该节点' }
  const node = entry.block
  if (node.locked) return { ok: false, error: 'block-locked', message: '该节点已锁定，不会被局部操作修改' }
  const r = await runLocalOp(node, op, extra, deps)
  if (!r.ok) return r
  return { ...r, artifact: a, nodeId: String(nodeId), entry }
}

function provenanceSummary(doc) {
  const entries = schema.collectBlocks(doc || {}).filter((e) => e.isNode)
  const origins = { source: 0, inference: 0, external: 0, unstated: 0 }
  let withAnchors = 0
  let verified = 0
  let totalAnchors = 0
  const nodes = []
  for (const e of entries) {
    const n = e.block
    origins[provenance.normalizeOrigin(n.origin)]++
    const anchors = Array.isArray(n.anchors) ? n.anchors : []
    if (anchors.length) withAnchors++
    for (const an of anchors) {
      totalAnchors++
      if (an && an.verified) verified++
    }
    nodes.push({
      id: n.id,
      text: n.text,
      origin: n.origin,
      locator: anchors.length ? provenance.locatorLabel(anchors[0]) : '',
      anchors,
      verified: anchors.length ? anchors.every((x) => x && x.verified) : false,
    })
  }
  return { total: entries.length, withAnchors, totalAnchors, verified, origins, nodes }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  LOCAL_OPS,
  OP_LABEL,
  HARD_FORMAT,
  buildDoc,
  generate,
  runLocalOp,
  applyLocalOp,
  provenanceSummary,
  findNode,
}
