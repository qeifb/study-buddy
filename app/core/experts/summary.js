'use strict'

// 课程总结 P0（计划 2.2）：10 模板驱动 + 结论引用/原文浮层 + 原文/推断/未提及 + 覆盖度/矛盾/重复检测
const common = require('./common')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')
const p1 = require('./summary-p1')
const pq = require('./prompt-quality')

const PROMPT_VER = 3
const MODULE = 'summary'

const HARD_FORMAT = `JSON 结构：{"sections":[{"key":"模板 blueprint 的 key","title":"小节标题","blocks":[{"type":"paragraph|bullets|numbered|table|quote|callout|formula|timeline","text":"内容（bullets/numbered 每行一条；table 用 attrs.rows 二维数组）","origin":"source|inference|unstated","quote":"逐字原文片段（无则空串）","attrs":{}}]}]}。
- sections 必须与模板 blueprint 的 key 一一对应且顺序一致。
- 每条来自素材的结论必须带 quote（逐字摘自素材）且 origin="source"；你的推断标 origin="inference"；素材没有提到的内容标 origin="unstated"，文字写「资料未提及：……」。
- 禁止编造素材里没有的数据、人名、文献。`

function normalizeBlock(raw, materials) {
  const x = raw && typeof raw === 'object' ? raw : { text: String(raw || '') }
  const type = schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph'
  const text = String(x.text === undefined || x.text === null ? '' : x.text).slice(0, 4000)
  const attrs = x.attrs && typeof x.attrs === 'object' && !Array.isArray(x.attrs) ? { ...x.attrs } : {}
  if (type === 'table' && !Array.isArray(attrs.rows) && Array.isArray(x.rows)) attrs.rows = x.rows
  const ra = common.resolveBlockAnchors(x, materials, 'inference')
  const origin = ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin)
  return {
    type,
    text,
    attrs,
    origin,
    anchors: ra.anchors,
    locked: Boolean(x.locked),
  }
}

function buildDoc(data, materials, template) {
  const d = data && typeof data === 'object' ? data : {}
  const incoming = Array.isArray(d.sections) ? d.sections : []
  const byKey = new Map()
  const byTitle = new Map()
  for (const s of incoming) {
    if (!s || typeof s !== 'object') continue
    if (s.key) byKey.set(String(s.key), s)
    if (s.title) byTitle.set(String(s.title), s)
  }
  const blueprint = template && Array.isArray(template.blueprint) ? template.blueprint : []
  const out = []
  const used = new Set()
  if (blueprint.length) {
    for (const bp of blueprint) {
      const sec = byKey.get(bp.key) || byTitle.get(bp.title) || null
      if (sec) used.add(sec)
      const blocksRaw = sec && Array.isArray(sec.blocks) ? sec.blocks : (sec && sec.text ? [{ type: 'paragraph', text: sec.text, origin: sec.origin, quote: sec.quote }] : [])
      out.push({
        title: String((sec && sec.title) || bp.title || bp.key),
        key: bp.key,
        blocks: blocksRaw.map((b) => normalizeBlock(b, materials)),
      })
    }
  }
  for (const s of incoming) {
    if (!s || typeof s !== 'object' || used.has(s)) continue
    if (blueprint.some((bp) => bp.key === s.key || bp.title === s.title)) continue
    out.push({
      title: String(s.title || '补充内容'),
      key: String(s.key || ''),
      blocks: (Array.isArray(s.blocks) ? s.blocks : []).map((b) => normalizeBlock(b, materials)),
    })
  }
  return { sections: out }
}

async function generate({ values, template, materials, profileSummary, profile, model }, deps) {
  const personal = p1.buildPersonalize(values, profile, deps)
  const user = common.buildBasePrompt({
    role: '你是课程总结编辑：按指定模板把素材整理成可复习、可溯源的结构化总结。',
    hardFormat: HARD_FORMAT,
    task: '按模板结构生成课程总结。每个小节都要有实质内容；素材未提及的写「资料未提及」并标 origin="unstated"。',
    template,
    profileSummary,
    values: { ...(values && typeof values === 'object' ? values : {}), _个性化: `${p1.LEVEL_LABEL[personal.level]} · ${p1.LENGTH_LABEL[personal.length]} · ${p1.LANG_LABEL[personal.language]}${personal.daysLeft !== null ? ' · 距考试 ' + personal.daysLeft + ' 天' : ''}` },
    materials,
    extraRules: [
      '双角色侧重：学生版突出考点/易错点/记忆线索；教师版突出教案要点/课堂讲义框架/学情预判。输出必须与模板结构一致。',
      pq.SUMMARY_RULES,
      personal.rules,
    ].join('\n'),
    selfCheck: pq.SUMMARY_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的课程总结编辑，只输出合法 JSON。', user, maxTokens: personal.length === 'long' ? 24576 : 16384, retries: 1 })
  const doc = buildDoc(r.data, materials, template)
  doc.lang = personal.language
  doc.personalize = { level: personal.level, length: personal.length, targetChars: personal.targetChars, language: personal.language, daysLeft: personal.daysLeft, weakPoints: personal.weakPoints }
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if (!doc.sections.length || !valid.ok) throw Object.assign(new Error('模型返回的总结为空或缺少正文，请重试'), { code: 'empty-summary' })
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model, personalization: personal }
}

function splitSentences(text) {
  return String(text || '')
    .replace(/\r?\n/g, '。')
    .split(/[。！？!?；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6)
}

const OPPOSITES = [
  ['增加', '减少'], ['提高', '降低'], ['上升', '下降'], ['高于', '低于'], ['大于', '小于'],
  ['优于', '劣于'], ['支持', '反对'], ['增强', '削弱'], ['允许', '禁止'], ['必须', '无需'],
  ['正向', '负向'], ['正相关', '负相关'], ['有效', '无效'], ['优点', '缺点'], ['优势', '劣势'],
]
const NEG_RE = /(不|没有|无法|不能|不会|未|非|禁止|避免)/

function keyTerms(s) {
  const out = new Set()
  for (const m of String(s || '').match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) || []) out.add(m.toLowerCase())
  for (const chunk of String(s || '').split(/[^\u4e00-\u9fff]+/)) {
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length && i < 40; i++) out.add(chunk.slice(i, i + 2))
  }
  return out
}

function analyze(artifact, deps) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const sections = Array.isArray(doc.sections) ? doc.sections : []
  const originStats = { source: 0, inference: 0, external: 0, unstated: 0 }
  const blockInfo = []
  let withAnchors = 0
  let verifiedAnchors = 0
  let totalAnchors = 0
  let emptySections = 0
  const coverage = []
  for (const sec of sections) {
    const blocks = Array.isArray(sec.blocks) ? sec.blocks : []
    const textLen = blocks.reduce((n, b) => n + String(b && b.text || '').trim().length, 0)
    const hasUnstated = blocks.some((b) => b && b.origin === 'unstated')
    const covered = textLen >= 8 && !(blocks.length > 0 && blocks.every((b) => b && b.origin === 'unstated'))
    if (!covered) emptySections++
    coverage.push({ title: sec.title || '', key: sec.key || '', blocks: blocks.length, chars: textLen, covered, hasUnstated })
    for (const b of blocks) {
      if (!b) continue
      originStats[provenance.normalizeOrigin(b.origin)]++
      const anchors = Array.isArray(b.anchors) ? b.anchors : []
      if (anchors.length) withAnchors++
      for (const an of anchors) {
        totalAnchors++
        if (an && an.verified) verifiedAnchors++
      }
      blockInfo.push({ blockId: b.id || '', section: sec.title || '', text: String(b.text || ''), origin: b.origin, anchors })
    }
  }
  const total = sections.length
  const coveredCount = total - emptySections
  const missingSections = coverage.filter((c) => !c.covered).map((c) => c.title)

  // 重复检测：同一句话/同一段落在总结里重复出现
  const seen = new Map()
  const duplicates = []
  for (const bi of blockInfo) {
    const norm = provenance.normalizeForMatch(bi.text)
    if (norm.length >= 12) {
      if (seen.has(norm)) duplicates.push({ kind: 'block', firstBlockId: seen.get(norm).blockId, blockId: bi.blockId, text: bi.text.slice(0, 120) })
      else seen.set(norm, bi)
    }
    for (const s of splitSentences(bi.text)) {
      const ns = provenance.normalizeForMatch(s)
      if (ns.length < 12) continue
      if (seen.has(ns)) {
        const prev = seen.get(ns)
        if (prev.blockId !== bi.blockId) duplicates.push({ kind: 'sentence', firstBlockId: prev.blockId, blockId: bi.blockId, text: s.slice(0, 120) })
      } else seen.set(ns, { blockId: bi.blockId, text: s })
    }
  }
  const dupKeys = new Set(duplicates.map((d) => `${d.firstBlockId}|${d.blockId}|${provenance.normalizeForMatch(d.text)}`))
  const uniqueDuplicates = duplicates.filter((d) => {
    const k = `${d.firstBlockId}|${d.blockId}|${provenance.normalizeForMatch(d.text)}`
    if (dupKeys.has(k + '#used')) return false
    dupKeys.add(k + '#used')
    return true
  })

  // 矛盾检测：同一关键词下出现对立词或否定极性冲突
  const contradictions = []
  const sents = []
  for (const bi of blockInfo) {
    if (bi.origin === 'unstated') continue
    for (const s of splitSentences(bi.text)) sents.push({ blockId: bi.blockId, section: bi.section, text: s, terms: keyTerms(s) })
  }
  for (let i = 0; i < sents.length; i++) {
    for (let j = i + 1; j < sents.length; j++) {
      const A = sents[i]
      const B = sents[j]
      let shared = ''
      for (const t of A.terms) { if (t.length >= 2 && B.terms.has(t)) { shared = t; break } }
      if (!shared) continue
      let hit = ''
      for (const [x, y] of OPPOSITES) {
        if ((A.text.includes(x) && B.text.includes(y)) || (A.text.includes(y) && B.text.includes(x))) { hit = `${x} / ${y}`; break }
      }
      if (!hit) {
        const na = NEG_RE.test(A.text)
        const nb = NEG_RE.test(B.text)
        if (na !== nb) hit = '否定极性相反'
      }
      if (hit) {
        contradictions.push({ term: shared, basis: hit, a: { blockId: A.blockId, text: A.text.slice(0, 120) }, b: { blockId: B.blockId, text: B.text.slice(0, 120) } })
        if (contradictions.length >= 20) break
      }
    }
    if (contradictions.length >= 20) break
  }

  const stale = common.staleSources(a, deps)
  const issues = []
  if (missingSections.length) issues.push({ dimension: 'coverage', severity: 'medium', message: `有 ${missingSections.length} 个小节缺少实质内容：${missingSections.join('、')}`, fixHint: '补全对应小节，或标注「资料未提及」' })
  if (contradictions.length) issues.push({ dimension: 'consistency', severity: 'high', message: `检测到 ${contradictions.length} 处可能前后矛盾`, fixHint: '回到原文核对并统一表述' })
  if (uniqueDuplicates.length) issues.push({ dimension: 'duplicate', severity: 'low', message: `检测到 ${uniqueDuplicates.length} 处重复内容`, fixHint: '合并重复表述，保留一处并补充细节' })
  if (totalAnchors > 0 && verifiedAnchors < totalAnchors) issues.push({ dimension: 'citation', severity: 'high', message: `有 ${totalAnchors - verifiedAnchors} 条引文未能在原文中核对通过`, fixHint: '点击来源核对，修改引文或改为「推断」' })
  if (originStats.inference > 0 && originStats.source === 0) issues.push({ dimension: 'citation', severity: 'medium', message: '全部内容均标为推断，缺少原文依据', fixHint: '为关键结论补充原文引用' })
  if (stale.stale) issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，当前总结可能过期', fixHint: '重新生成或对照变更素材更新' })

  return {
    ok: true,
    module: MODULE,
    coverage: { total, covered: coveredCount, ratio: total ? Math.round((coveredCount / total) * 100) / 100 : 0, missingSections, sections: coverage },
    contradictions,
    duplicates: uniqueDuplicates,
    originStats,
    anchorStats: { blocksWithAnchors: withAnchors, totalAnchors, verifiedAnchors },
    stale,
    issues,
    quality: p1.quality(doc),
  }
}

// 一键转闪卡 / 自测：从现有小节确定性派生（不调用 AI，保留来源）
function deriveCards(doc) {
  const cards = []
  const sections = Array.isArray(doc && doc.sections) ? doc.sections : []
  for (const sec of sections) {
    const title = String(sec.title || '要点').trim()
    const blocks = Array.isArray(sec.blocks) ? sec.blocks : []
    for (const b of blocks) {
      if (!b) continue
      const text = String(b.text || '').trim()
      if (!text) continue
      if (b.type === 'flashcard' && b.attrs && (b.attrs.back || b.attrs.answer)) {
        cards.push({ front: text, back: String(b.attrs.back || b.attrs.answer), origin: b.origin, anchors: b.anchors || [] })
        continue
      }
      if (b.type === 'table' && Array.isArray(b.attrs && b.attrs.rows) && b.attrs.rows.length >= 2) {
        const rows = b.attrs.rows
        const head = Array.isArray(rows[0]) ? rows[0] : []
        for (const row of rows.slice(1)) {
          const cells = Array.isArray(row) ? row : [row]
          if (!cells.length || !String(cells[0] || '').trim()) continue
          cards.push({ front: `${title}：${cells[0]}`, back: cells.slice(1).join('；'), origin: b.origin, anchors: b.anchors || [] })
        }
        continue
      }
      const sentences = splitSentences(text)
      const first = sentences[0] || text.slice(0, 120)
      cards.push({ front: `${title}：${first.slice(0, 60)}`, back: text.slice(0, 600), origin: b.origin, anchors: b.anchors || [] })
    }
  }
  return cards.slice(0, 80)
}

function convertToFlashcards(artifact) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = JSON.parse(JSON.stringify(a.doc || {}))
  const cards = deriveCards(doc)
  if (!cards.length) return { ok: false, error: 'no-content', message: '没有可转换的内容' }
  if (!Array.isArray(doc.sections)) doc.sections = []
  const blocks = cards.map((c) => ({
    id: schema.genId('b'),
    type: 'flashcard',
    text: c.front,
    attrs: { back: c.back },
    origin: provenance.normalizeOrigin(c.origin),
    anchors: Array.isArray(c.anchors) ? c.anchors : [],
    locked: false,
  }))
  let sec = doc.sections.find((s) => s && s.title === '闪卡')
  if (sec) sec.blocks = (Array.isArray(sec.blocks) ? sec.blocks : []).concat(blocks)
  else doc.sections.push({ id: schema.genId('sec'), title: '闪卡', blocks })
  return { ok: true, doc, cards: cards.length }
}

function cleanQuizLine(line) {
  return String(line || '').trim().replace(/^([-*•·]|\d+[.、)])\s*/, '').trim()
}

function questionSubject(line) {
  const s = cleanQuizLine(line)
  const m = s.match(/^([^：:]{2,40})[：:]/)
  const head = m ? m[1].trim() : ''
  if (head && !/^(错在|避免|例|边界|错误|原因)/.test(head)) return head
  const first = splitSentences(s)[0] || s
  return first.replace(/[。；;，,].*$/, '').slice(0, 36)
}

function quizSectionKind(sec) {
  const key = String((sec && sec.key) || '').toLowerCase()
  const title = String((sec && sec.title) || '')
  if (key === 'pitfalls' || /易错|误区|易混/.test(title)) return 'pitfall'
  if (key === 'concepts' || /概念|术语|定义/.test(title)) return 'concept'
  if (key === 'emphasis' || /重点|强调|要点/.test(title)) return 'emphasis'
  return 'general'
}

function buildQuestion(kind, subject, title) {
  const s = String(subject || '').trim()
  if (!s) return ''
  if (kind === 'pitfall') return `判断并改正：课程提到的易错点「${s}」。请说明它错在哪里、应如何避免。`
  if (kind === 'concept') return `什么是「${s}」？请写出它的定义，并举一个例子（或数据），说明适用边界。`
  if (kind === 'emphasis') return `课程强调「${s}」。请说明它的具体要求以及为什么要这样做。`
  return `请结合「${title || '课程内容'}」回答：关于「${s}」，关键结论是什么？`
}

function collectDerivedQuiz(doc, strictKinds) {
  const out = []
  const sections = Array.isArray(doc && doc.sections) ? doc.sections : []
  for (const sec of sections) {
    const title = String((sec && sec.title) || '').trim()
    if (/自测题|闪卡/.test(title)) continue
    const kind = quizSectionKind(sec)
    if (strictKinds && kind === 'general') continue
    const blocks = Array.isArray(sec && sec.blocks) ? sec.blocks : []
    for (const b of blocks) {
      if (!b || b.type === 'quiz' || b.type === 'flashcard') continue
      if (b.origin === 'unstated') continue
      if (b.type === 'table' && Array.isArray(b.attrs && b.attrs.rows) && b.attrs.rows.length >= 2) {
        const rows = b.attrs.rows
        const head = Array.isArray(rows[0]) ? rows[0].map(String) : []
        for (const row of rows.slice(1)) {
          const cells = Array.isArray(row) ? row : [row]
          const key = String(cells[0] || '').trim()
          if (!key) continue
          out.push({
            id: schema.genId('q'),
            type: 'short',
            question: `根据表格「${String(b.text || title).slice(0, 40)}」，请写出「${key}」对应的数据（${head.slice(1).join('、')}）。`,
            options: [],
            answer: cells.slice(1).join('；'),
            explanation: String(b.text || '').slice(0, 200),
            difficulty: 'medium',
            concept: key.slice(0, 60),
            origin: b.origin || 'source',
            anchors: Array.isArray(b.anchors) ? b.anchors : [],
            sourceRef: (Array.isArray(b.anchors) && b.anchors[0] && b.anchors[0].sourceId) || '',
          })
        }
        continue
      }
      const text = String(b.text || '').trim()
      if (!text || /^资料未提及/.test(text)) continue
      const lines = text.split(/\r?\n/).map(cleanQuizLine).filter(Boolean)
      for (const line of lines) {
        if (line.length < 8 || /资料未提及/.test(line)) continue
        const subject = questionSubject(line)
        if (!subject) continue
        const q = buildQuestion(kind, subject, title)
        if (!q) continue
        out.push({
          id: schema.genId('q'),
          type: 'short',
          question: q,
          options: [],
          answer: line.slice(0, 800),
          explanation: `依据「${title}」：${line.slice(0, 220)}`,
          difficulty: 'medium',
          concept: subject.slice(0, 60),
          origin: b.origin || 'inference',
          anchors: Array.isArray(b.anchors) ? b.anchors : [],
          sourceRef: (Array.isArray(b.anchors) && b.anchors[0] && b.anchors[0].sourceId) || '',
        })
        if (out.length >= 12) return out
      }
    }
  }
  return out
}

// 从现有总结确定性派生可作答的自测题（不调用 AI；过滤「资料未提及」等无内容项）
function deriveQuizFromDoc(doc) {
  const strict = collectDerivedQuiz(doc, true)
  if (strict.length) return strict
  return collectDerivedQuiz(doc, false)
}

function docStudyText(doc) {
  const lines = []
  for (const sec of Array.isArray(doc && doc.sections) ? doc.sections : []) {
    const title = String((sec && sec.title) || '').trim()
    if (!title || /自测题|闪卡/.test(title)) continue
    const arr = []
    for (const b of Array.isArray(sec.blocks) ? sec.blocks : []) {
      if (!b || b.type === 'quiz' || b.type === 'flashcard' || b.origin === 'unstated') continue
      let t = String(b.text || '').trim()
      if (!t || /^资料未提及/.test(t)) continue
      if (b.type === 'table' && Array.isArray(b.attrs && b.attrs.rows)) {
        t = (b.text ? b.text + '\n' : '') + b.attrs.rows.map((r) => (Array.isArray(r) ? r.join(' | ') : String(r))).join('\n')
      }
      arr.push(t)
    }
    if (arr.length) lines.push('## ' + title + '\n' + arr.join('\n'))
  }
  return lines.join('\n\n').slice(0, 12000)
}

function usableQuestion(q) {
  const s = String((q && q.question) || '').trim()
  if (s.length < 6 || s.length > 400) return false
  if (/^请简要说明[:：]/.test(s)) return false
  if (/^(核心主旨|知识框架|关键概念|重点强调|易错点|复习自测)\s*[·：:]\s*/.test(s)) return false
  if (!String((q && q.answer) !== undefined && q.answer !== null ? q.answer : '').trim()) return false
  return true
}

// 调用已配置模型直接出题（题干必须是可作答的问题，不得照抄知识点原句；只依据总结内容，不编造未提及事实）
async function generateQuizByAi(artifact, deps, opts) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = a.doc || {}
  const material = docStudyText(doc)
  if (!material.trim()) return { ok: false, error: 'no-content', message: '没有可出题的内容' }
  const n = Math.max(4, Math.min(15, Number(opts && opts.count) || 10))
  const user = [
    '只输出一个 JSON 对象：{"quiz":[{"type":"single|judge|short","question":"题干","options":["选项"],"answer":"答案","explanation":"解析","difficulty":"easy|medium|hard","concept":"知识点"}]}。',
    `请根据下面的学习成果内容出 ${n} 道自测题，题型混合（单选/判断/简答），覆盖关键概念与易错点。`,
    '硬性要求：',
    '1. 每题必须是一个明确、可作答的问题（例如「…是多少？」「…为什么？」「判断下列说法是否正确并说明理由」），题干不能包含答案；禁止把知识点原句直接当题干，禁止写成「请简要说明：易错点：……」这种空泛句式。',
    '2. 解析必须写清依据；只能使用下面内容中出现的事实、数据与结论，资料未提及或不确定的内容不得出题，禁止编造数据、日期、型号或引文。',
    '3. 单选题必须给出 4 个选项，answer 用 A/B/C/D；判断题 options 为 ["正确","错误"]，answer 写 "true" 或 "false"。',
    '4. 至少 3 道题标注 concept（对应知识点）。',
    '学习成果内容：',
    material,
  ].join('\n')
  const r = await common.generateJson({ deps, system: '你是严谨的出题老师，只输出合法 JSON。', user, maxTokens: 8192, retries: 1 })
  const adviceMod = require('./advice')
  const list = Array.isArray(r.data.quiz) ? r.data.quiz : []
  const quiz = list.map((q, i) => adviceMod.normalizeQuizItem(q, [], i)).filter(usableQuestion).slice(0, 15)
  if (!quiz.length) return { ok: false, error: 'empty-quiz', message: '模型没有返回可用题目' }
  return { ok: true, quiz }
}

function convertToQuiz(artifact, prebuiltQuiz) {
  const a = artifact && typeof artifact === 'object' ? artifact : {}
  const doc = JSON.parse(JSON.stringify(a.doc || {}))
  const pre = Array.isArray(prebuiltQuiz) ? prebuiltQuiz.map((q, i) => {
    const adviceMod = require('./advice')
    return adviceMod.normalizeQuizItem(q, [], i)
  }).filter(usableQuestion) : []
  const quiz = pre.length ? pre.slice(0, 15) : deriveQuizFromDoc(doc)
  if (!quiz.length) return { ok: false, error: 'no-content', message: '没有可转换的内容' }
  if (!Array.isArray(doc.sections)) doc.sections = []
  let sec = doc.sections.find((s) => s && s.title === '自测题')
  const blocks = quiz.map((q) => ({
    id: schema.genId('b'),
    type: 'quiz',
    text: q.question,
    attrs: { options: Array.isArray(q.options) ? q.options : [], answer: q.answer, explanation: q.explanation, quizId: q.id, difficulty: q.difficulty || 'medium', qtype: q.type || 'short' },
    origin: provenance.normalizeOrigin(q.origin || 'inference'),
    anchors: Array.isArray(q.anchors) ? q.anchors : [],
    locked: false,
  }))
  if (sec) sec.blocks = (Array.isArray(sec.blocks) ? sec.blocks : []).concat(blocks)
  else doc.sections.push({ id: schema.genId('sec'), title: '自测题', blocks })
  return { ok: true, doc, quiz: quiz.length }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  HARD_FORMAT,
  buildDoc,
  generate,
  analyze,
  deriveCards,
  deriveQuizFromDoc,
  generateQuizByAi,
  convertToFlashcards,
  convertToQuiz,
  splitSentences,
}
