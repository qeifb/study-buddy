'use strict'

// 结构化产物 ArtifactDoc / Block / Anchor（M2a / 计划 1.4）
const provenance = require('../provenance')

const AI_LABEL = '本内容由 AI 生成，需人工核对'
const SCHEMA_VERSION = 1
const MODULES = ['outline', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper', 'booknotes', 'flashcards', 'studyplan']
const BLOCK_TYPES = ['heading', 'paragraph', 'bullets', 'numbered', 'table', 'quote', 'chart', 'image', 'callout', 'formula', 'quiz', 'flashcard', 'timeline', 'code', 'reference', 'note']
const ORIGINS = provenance.ORIGINS
const MASTERY = ['unlearned', 'fuzzy', 'mastered']
const OUTLINE_LAYOUTS = ['tree', 'radial', 'timeline', 'fishbone', 'concept', 'matrix', 'flow']

function now() { return Date.now() }
function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function normalizeBlock(b) {
  const x = b && typeof b === 'object' ? b : {}
  const rawId = String(x.id || '').trim()
  const id = /^b_[A-Za-z0-9_-]{3,64}$/.test(rawId) ? rawId : genId('b')
  const type = BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph'
  const attrs = x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs) ? { ...x.attrs } : {}
  // 第101轮（N50）：模型可能把列表条目等放在块级未知字段（如 items/points），旧实现静默丢弃导致只剩引导语空壳。
  // 这里把未知块级字段保留进 attrs（不覆盖已有 attrs 同名键），可扩展且不破坏原有块结构。
  for (const k of Object.keys(x)) {
    if (k === 'id' || k === 'type' || k === 'text' || k === 'attrs' || k === 'origin' || k === 'anchors' || k === 'locked') continue
    if (attrs[k] === undefined) attrs[k] = x[k]
  }
  let text = String(x.text === undefined || x.text === null ? '' : x.text)
  if (!text.trim() && Array.isArray(attrs.items)) {
    const items = attrs.items.map((it) => String(it === undefined || it === null ? '' : it).trim()).filter(Boolean)
    if (items.length) text = items.join('\n')
  }
  return {
    id,
    type,
    text,
    attrs,
    origin: provenance.normalizeOrigin(x.origin),
    anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
    locked: Boolean(x.locked),
  }
}

function normalizeNode(n) {
  const x = n && typeof n === 'object' ? n : {}
  const rawId = String(x.id || '').trim()
  const id = /^n_[A-Za-z0-9_-]{3,64}$/.test(rawId) ? rawId : genId('n')
  return {
    id,
    type: 'node',
    text: String(x.text === undefined || x.text === null ? '' : x.text),
    children: Array.isArray(x.children) ? x.children.map(normalizeNode) : [],
    anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
    origin: provenance.normalizeOrigin(x.origin),
    mastery: MASTERY.includes(x.mastery) ? x.mastery : null,
    tags: Array.isArray(x.tags) ? x.tags.map((t) => String(t)).slice(0, 20) : [],
    note: String(x.note || ''),
    locked: Boolean(x.locked),
    attrs: x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs) ? { ...x.attrs } : {},
  }
}

function normalizeSections(list) {
  return (Array.isArray(list) ? list : []).map((s) => {
    const x = s && typeof s === 'object' ? s : {}
    return {
      id: String(x.id || genId('sec')),
      key: String(x.key || ''),
      title: String(x.title || ''),
      blocks: (Array.isArray(x.blocks) ? x.blocks : []).map(normalizeBlock),
    }
  })
}

function normalizeDoc(module, rawDoc) {
  const d = rawDoc && typeof rawDoc === 'object' ? rawDoc : {}
  if (module === 'outline') {
    const layout = String(d.layout || 'tree')
    return {
      nodes: Array.isArray(d.nodes) ? d.nodes.map(normalizeNode) : [],
      layout: OUTLINE_LAYOUTS.includes(layout) ? layout : 'tree',
      links: (Array.isArray(d.links) ? d.links : []).map((l) => {
        const x = l && typeof l === 'object' ? l : {}
        return {
          id: /^lk_[A-Za-z0-9_-]{3,64}$/.test(String(x.id || '')) ? String(x.id) : genId('lk'),
          from: String(x.from || ''),
          to: String(x.to || ''),
          label: String(x.label || '').slice(0, 120),
        }
      }).filter((l) => l.from && l.to && l.from !== l.to),
    }
  }
  if (module === 'summary') {
    return {
      sections: normalizeSections(d.sections),
      lang: d.lang === 'en' ? 'en' : (d.lang === 'bilingual' ? 'bilingual' : 'zh'),
      personalize: d.personalize && typeof d.personalize === 'object' && !Array.isArray(d.personalize) ? { ...d.personalize } : null,
      updateState: d.updateState && typeof d.updateState === 'object' && !Array.isArray(d.updateState) ? { ...d.updateState } : null,
      audio: d.audio && typeof d.audio === 'object' && !Array.isArray(d.audio) ? { ...d.audio } : null,
    }
  }
  if (module === 'advice') {
    return {
      sections: normalizeSections(d.sections),
      studyPlan: d.studyPlan && typeof d.studyPlan === 'object' && !Array.isArray(d.studyPlan) ? { ...d.studyPlan } : null,
      weakness: d.weakness && typeof d.weakness === 'object' && !Array.isArray(d.weakness) ? { ...d.weakness } : null,
      resources: Array.isArray(d.resources) ? d.resources : [],
      quiz: (Array.isArray(d.quiz) ? d.quiz : []).map((q) => ({
        id: String((q && q.id) || genId('q')),
        type: String((q && q.type) || 'single'),
        question: String((q && q.question) || ''),
        options: Array.isArray(q && q.options) ? q.options.map((o) => String(o)) : [],
        answer: (q && q.answer) !== undefined ? q.answer : '',
        explanation: String((q && q.explanation) || ''),
        difficulty: String((q && q.difficulty) || 'medium'),
        concept: String((q && q.concept) || ''),
        anchors: Array.isArray(q && q.anchors) ? q.anchors.map((a) => provenance.createAnchor(a)) : [],
        sourceRef: String((q && q.sourceRef) || ''),
        lastResult: q && q.lastResult && typeof q.lastResult === 'object' ? { ...q.lastResult } : null,
      })),
    }
  }
  if (module === 'courseware') {
    return {
      templateId: String(d.templateId || ''),
      objectives: Array.isArray(d.objectives) ? d.objectives.map((x) => String(x || '')).filter(Boolean) : [],
      pages: (Array.isArray(d.pages) ? d.pages : []).map((p) => {
        const x = p && typeof p === 'object' ? p : {}
        return {
          id: String(x.id || genId('page')),
          key: String(x.key || ''),
          title: String(x.title || ''),
          layout: String(x.layout || 'content'),
          blocks: (Array.isArray(x.blocks) ? x.blocks : []).map(normalizeBlock),
          notes: String(x.notes || ''),
          minutes: Math.max(0, Math.min(240, Number(x.minutes) || 0)),
          motion: x.motion && typeof x.motion === 'object' && !Array.isArray(x.motion) ? { ...x.motion } : null,
          tocEntries: Array.isArray(x.tocEntries) ? x.tocEntries : [],
          anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
        }
      }),
      interactions: Array.isArray(d.interactions) ? d.interactions : [],
      design: d.design && typeof d.design === 'object' && !Array.isArray(d.design) ? { ...d.design } : {},
      accessibility: d.accessibility && typeof d.accessibility === 'object' && !Array.isArray(d.accessibility) ? { ...d.accessibility } : {},
      variant: d.variant && typeof d.variant === 'object' && !Array.isArray(d.variant) ? { ...d.variant } : null,
      unitPlan: d.unitPlan && typeof d.unitPlan === 'object' && !Array.isArray(d.unitPlan) ? { ...d.unitPlan } : null,
    }
  }
  if (module === 'slides') {
    return {
      theme: d.theme && typeof d.theme === 'object' && !Array.isArray(d.theme) ? { ...d.theme } : {},
      motion: d.motion && typeof d.motion === 'object' && !Array.isArray(d.motion) ? { ...d.motion } : null,
      designSystem: d.designSystem && typeof d.designSystem === 'object' && !Array.isArray(d.designSystem) ? { ...d.designSystem } : null,
      upstream: d.upstream && typeof d.upstream === 'object' && !Array.isArray(d.upstream) ? { ...d.upstream } : null,
      qa: Array.isArray(d.qa) ? d.qa : [],
      audience: d.audience && typeof d.audience === 'object' && !Array.isArray(d.audience) ? { ...d.audience } : null,
      bilingual: d.bilingual && typeof d.bilingual === 'object' && !Array.isArray(d.bilingual) ? { ...d.bilingual } : null,
      slides: (Array.isArray(d.slides) ? d.slides : []).map((s) => {
        const x = s && typeof s === 'object' ? s : {}
        return {
          id: String(x.id || genId('slide')),
          key: String(x.key || ''),
          layout: String(x.layout || 'content'),
          title: String(x.title || ''),
          blocks: (Array.isArray(x.blocks) ? x.blocks : []).map(normalizeBlock),
          notes: String(x.notes || ''),
          minutes: Math.max(0, Math.min(240, Number(x.minutes) || 0)),
          anchors: Array.isArray(x.anchors) ? x.anchors.map((a) => provenance.createAnchor(a)) : [],
        }
      }),
    }
  }
  if (module === 'research') {
    return {
      sections: normalizeSections(d.sections),
      evidenceMatrix: Array.isArray(d.evidenceMatrix) ? d.evidenceMatrix : [],
      references: Array.isArray(d.references) ? d.references : [],
      design: d.design && typeof d.design === 'object' && !Array.isArray(d.design) ? { ...d.design } : null,
      literature: d.literature && typeof d.literature === 'object' && !Array.isArray(d.literature) ? { ...d.literature } : null,
      analysis: d.analysis && typeof d.analysis === 'object' && !Array.isArray(d.analysis) ? { ...d.analysis } : null,
      poster: d.poster && typeof d.poster === 'object' && !Array.isArray(d.poster) ? { ...d.poster } : null,
    }
  }
  if (module === 'paper') {
    return {
      mode: d.mode === 'draft' ? 'draft' : 'coach',
      genre: String(d.genre || ''),
      author: String(d.author || ''),
      affiliation: String(d.affiliation || ''),
      meta: d.meta && typeof d.meta === 'object' && !Array.isArray(d.meta) ? { ...d.meta } : {},
      format: d.format && typeof d.format === 'object' && !Array.isArray(d.format) ? { ...d.format } : {},
      sections: normalizeSections(d.sections),
      argumentMap: Array.isArray(d.argumentMap) ? d.argumentMap : [],
      evidenceTable: Array.isArray(d.evidenceTable) ? d.evidenceTable : [],
      references: Array.isArray(d.references) ? d.references : [],
      aiStatement: d.aiStatement && typeof d.aiStatement === 'object' ? d.aiStatement : {},
      blind: d.blind && typeof d.blind === 'object' ? d.blind : {},
      writing: d.writing && typeof d.writing === 'object' && !Array.isArray(d.writing) ? { ...d.writing } : null,
      rubric: d.rubric && typeof d.rubric === 'object' && !Array.isArray(d.rubric) ? { ...d.rubric } : null,
      annotations: Array.isArray(d.annotations) ? d.annotations : [],
      similarity: d.similarity && typeof d.similarity === 'object' && !Array.isArray(d.similarity) ? { ...d.similarity } : null,
      aiStyle: d.aiStyle && typeof d.aiStyle === 'object' && !Array.isArray(d.aiStyle) ? { ...d.aiStyle } : null,
      outline: d.outline && typeof d.outline === 'object' && !Array.isArray(d.outline) ? { ...d.outline } : null,
      citationCheck: d.citationCheck && typeof d.citationCheck === 'object' && !Array.isArray(d.citationCheck) ? { ...d.citationCheck } : null,
      process: d.process && typeof d.process === 'object' && !Array.isArray(d.process) ? { ...d.process } : null,
    }
  }
  if (module === 'booknotes') {
    return {
      bookId: String(d.bookId || ''),
      sections: normalizeSections(d.sections),
      highlights: Array.isArray(d.highlights) ? d.highlights : [],
    }
  }
  return { blocks: (Array.isArray(d.blocks) ? d.blocks : []).map(normalizeBlock) }
}

function normalizeContextUsage(raw) {
  return provenance.buildContextUsage(raw && typeof raw === 'object' ? raw : {})
}

function createArtifactDoc(input) {
  const p = input && typeof input === 'object' ? input : {}
  const module = MODULES.includes(p.module) ? p.module : 'summary'
  const t = now()
  const meta = p.meta && typeof p.meta === 'object' ? p.meta : {}
  return {
    schemaVersion: SCHEMA_VERSION,
    artifactId: /^art_[A-Za-z0-9_-]{4,64}$/.test(String(p.artifactId || '')) ? p.artifactId : genId('art'),
    projectId: String(p.projectId || ''),
    module,
    title: String(p.title || '未命名产物').slice(0, 200),
    roleView: p.roleView === 'student' || p.roleView === 'teacher' ? p.roleView : null,
    templateId: String(p.templateId || ''),
    promptVer: Number(p.promptVer) || 0,
    model: String(p.model || ''),
    lang: String(p.lang || 'zh-CN'),
    sourceRefs: Array.isArray(p.sourceRefs) ? Array.from(new Set(p.sourceRefs.map((x) => String(x || '').trim()).filter(Boolean))) : [],
    contextUsage: normalizeContextUsage(p.contextUsage),
    meta: {
      aiGenerated: meta.aiGenerated === false ? false : true,
      aiLabel: String(meta.aiLabel || AI_LABEL),
      createdAt: Number(meta.createdAt) || t,
      updatedAt: Number(meta.updatedAt) || t,
    },
    doc: normalizeDoc(module, p.doc),
  }
}

// 收集全部块/节点（容器 + 下标），供块级操作与 diff 使用
function collectBlocks(doc) {
  const out = []
  const d = doc && typeof doc === 'object' ? doc : {}
  const addArr = (arr, prefix, owner) => {
    if (!Array.isArray(arr)) return
    for (let i = 0; i < arr.length; i++) {
      const b = arr[i]
      if (b && typeof b === 'object') out.push({ block: b, container: arr, index: i, owner: owner || d, path: `${prefix}[${i}]`, isNode: false })
    }
  }
  addArr(d.blocks, 'blocks', d)
  for (const key of ['sections', 'pages', 'slides']) {
    if (!Array.isArray(d[key])) continue
    for (let si = 0; si < d[key].length; si++) {
      const sec = d[key][si]
      if (sec && Array.isArray(sec.blocks)) addArr(sec.blocks, `${key}[${si}].blocks`, sec)
    }
  }
  const walkNodes = (nodes, prefix) => {
    if (!Array.isArray(nodes)) return
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (!n || typeof n !== 'object') continue
      out.push({ block: n, container: nodes, index: i, owner: d, path: `${prefix}[${i}]`, isNode: true })
      if (Array.isArray(n.children)) walkNodes(n.children, `${prefix}[${i}].children`)
    }
  }
  walkNodes(d.nodes, 'nodes')
  return out
}

function findBlockEntry(doc, blockId) {
  const id = String(blockId || '')
  if (!id) return null
  return collectBlocks(doc).find((e) => e.block && e.block.id === id) || null
}

module.exports = {
  AI_LABEL,
  SCHEMA_VERSION,
  MODULES,
  BLOCK_TYPES,
  ORIGINS,
  MASTERY,
  OUTLINE_LAYOUTS,
  genId,
  now,
  normalizeBlock,
  normalizeNode,
  normalizeDoc,
  normalizeContextUsage,
  createArtifactDoc,
  collectBlocks,
  findBlockEntry,
}
