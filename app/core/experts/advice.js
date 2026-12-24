'use strict'

// 学习建议 P0（计划 2.3）：诊断先行（自适应难度）+ 多题型自测 + 解析带来源 + 错题本 / 再测
const common = require('./common')
const pq = require('./prompt-quality')
const schema = require('../artifacts/schema')
const provenance = require('../provenance')

const PROMPT_VER = 2
const MODULE = 'advice'
const QUESTION_TYPES = ['single', 'multiple', 'judge', 'short', 'case', 'code']
const TYPE_LABEL = { single: '单选', multiple: '多选', judge: '判断', short: '简答', case: '案例', code: '编程' }
const DIFFICULTIES = ['easy', 'medium', 'hard']

const HARD_FORMAT = `JSON 结构：{"sections":[{"key":"模板 blueprint 的 key","title":"小节标题","blocks":[{"type":"paragraph|bullets|numbered|table|quote|callout","text":"内容","origin":"source|inference|unstated","quote":"逐字原文片段（无则空串）","attrs":{}}]}],"quiz":[{"type":"single|multiple|judge|short|case|code","question":"题干","options":["选项1","选项2"],"answer":"单选写 A/B/C/D 或选项文字；多选写数组；判断写 true/false；简答/案例/编程写参考答案","explanation":"解析（说明为什么）","difficulty":"easy|medium|hard","concept":"对应知识点","origin":"source|inference","quote":"解析依据的逐字原文（无则空串）"}]}。
- sections 与模板 blueprint 一一对应；quiz 覆盖多个题型与难度，每题解析必须写清依据；来自素材的题给 quote 且 origin="source"。`

function normalizeQuizItem(q, materials, idx) {
  const x = q && typeof q === 'object' ? q : {}
  const type = common.normalizeQuestionType(x.type)
  let options = Array.isArray(x.options) ? x.options.map((o) => String(o)).slice(0, 8) : []
  if (type === 'judge' && !options.length) options = ['正确', '错误']
  if (type === 'single' || type === 'multiple') {
    if (!options.length && Array.isArray(x.choices)) options = x.choices.map(String).slice(0, 8)
  }
  let answer = x.answer !== undefined && x.answer !== null ? x.answer : ''
  if (type === 'judge' && typeof answer === 'boolean') answer = answer ? 'true' : 'false'
  const ra = common.resolveBlockAnchors(x, materials, 'inference')
  const sourceRef = String(x.sourceRef || (ra.anchors[0] && ra.anchors[0].sourceId) || '')
  return {
    id: schema.genId('q'),
    type,
    question: String(x.question || '').slice(0, 800),
    options,
    answer,
    explanation: String(x.explanation || '').slice(0, 1000),
    difficulty: DIFFICULTIES.includes(String(x.difficulty || '').toLowerCase()) ? String(x.difficulty).toLowerCase() : 'medium',
    concept: String(x.concept || '').slice(0, 80),
    origin: ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin),
    anchors: ra.anchors,
    sourceRef,
  }
}

function normalizeSections(list, materials, template) {
  const incoming = Array.isArray(list) ? list : []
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
      const blocksRaw = sec && Array.isArray(sec.blocks) ? sec.blocks : (sec && sec.text ? [{ type: 'paragraph', text: sec.text }] : [])
      out.push({
        title: String((sec && sec.title) || bp.title || bp.key),
        key: bp.key,
        blocks: blocksRaw.map((b) => {
          const x = b && typeof b === 'object' ? b : { text: String(b || '') }
          const ra = common.resolveBlockAnchors(x, materials, 'inference')
          return {
            type: schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph',
            text: String(x.text || '').slice(0, 4000),
            attrs: x.attrs && typeof x.attrs === 'object' ? { ...x.attrs } : {},
            origin: ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin),
            anchors: ra.anchors,
            locked: Boolean(x.locked),
          }
        }),
      })
    }
  }
  for (const s of incoming) {
    if (!s || typeof s !== 'object' || used.has(s)) continue
    if (blueprint.some((bp) => bp.key === s.key || bp.title === s.title)) continue
    out.push({
      title: String(s.title || '补充建议'),
      key: String(s.key || ''),
      blocks: (Array.isArray(s.blocks) ? s.blocks : []).map((b) => {
        const x = b && typeof b === 'object' ? b : { text: String(b || '') }
        const ra = common.resolveBlockAnchors(x, materials, 'inference')
        return { type: schema.BLOCK_TYPES.includes(x.type) ? x.type : 'paragraph', text: String(x.text || '').slice(0, 4000), attrs: x.attrs && typeof x.attrs === 'object' ? { ...x.attrs } : {}, origin: ra.anchors.length ? ra.origin : (x.origin === 'unstated' ? 'unstated' : ra.origin), anchors: ra.anchors, locked: Boolean(x.locked) }
      }),
    })
  }
  return out
}

function buildDoc(data, materials, template) {
  const d = data && typeof data === 'object' ? data : {}
  const sections = normalizeSections(d.sections, materials, template)
  const quiz = (Array.isArray(d.quiz) ? d.quiz : []).map((q, i) => normalizeQuizItem(q, materials, i)).filter((q) => q.question)
  return { sections, quiz }
}

function recommendDifficulty(profile) {
  const p = profile && typeof profile === 'object' ? profile : {}
  const vals = Object.values(p.mastery && typeof p.mastery === 'object' ? p.mastery : {}).map(Number).filter((n) => Number.isFinite(n))
  if (!vals.length) return { difficulty: 'easy', basis: '尚无掌握度记录，先测后推（入学诊断从易到中）', avgMastery: null }
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length
  if (avg < 0.4) return { difficulty: 'easy', basis: `平均掌握度 ${avg.toFixed(2)} 偏低，先补基础`, avgMastery: avg }
  if (avg < 0.75) return { difficulty: 'medium', basis: `平均掌握度 ${avg.toFixed(2)} 中等，巩固+提高混合`, avgMastery: avg }
  return { difficulty: 'hard', basis: `平均掌握度 ${avg.toFixed(2)} 较高，进入综合/变式训练`, avgMastery: avg }
}

function normalizeChoiceAnswer(q, raw) {
  const ans = raw === undefined || raw === null ? '' : raw
  if (q.type === 'multiple') {
    const arr = Array.isArray(ans) ? ans : String(ans).split(/[,，、\s]+/).filter(Boolean)
    return arr.map((x) => String(x).trim().toUpperCase()).filter(Boolean).sort()
  }
  if (q.type === 'judge') {
    const s = String(ans).trim().toLowerCase()
    if (['true', 't', '对', '正确', '是', '1', '√'].includes(s)) return 'true'
    if (['false', 'f', '错', '错误', '否', '0', '×'].includes(s)) return 'false'
    return s
  }
  if (q.type === 'single') {
    const s = String(ans).trim()
    const letter = /^([A-Ha-h])$/.exec(s)
    if (letter) return letter[1].toUpperCase()
    const idx = q.options.findIndex((o) => o === s)
    if (idx >= 0) return String.fromCharCode(65 + idx)
    const m = /^([A-Ha-h])[.、．)\s]/.exec(s)
    if (m) return m[1].toUpperCase()
    return s.toUpperCase()
  }
  return String(ans).trim()
}

function expectedChoice(q) {
  const a = q.answer
  if (q.type === 'multiple') {
    const arr = Array.isArray(a) ? a : String(a).split(/[,，、\s]+/).filter(Boolean)
    return arr.map((x) => String(x).trim().toUpperCase()).filter(Boolean).sort()
  }
  if (q.type === 'judge') return normalizeChoiceAnswer(q, a)
  if (q.type === 'single') {
    if (Array.isArray(a)) return String(a[0] || '').trim().toUpperCase()
    const s = String(a === undefined || a === null ? '' : a).trim()
    if (/^[A-Ha-h]$/.test(s)) return s.toUpperCase()
    const idx = q.options.findIndex((o) => o === s)
    if (idx >= 0) return String.fromCharCode(65 + idx)
    const m = /^([A-Ha-h])[.、．)\s]/.exec(s)
    if (m) return m[1].toUpperCase()
    return s.toUpperCase()
  }
  return String(a === undefined || a === null ? '' : a).trim()
}

function keyPoints(text) {
  return String(text || '')
    .split(/[；;。.\n]+|[，,、]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
}

function gradeOne(q, rawAnswer) {
  const ans = rawAnswer === undefined || rawAnswer === null ? '' : rawAnswer
  const empty = Array.isArray(ans) ? ans.length === 0 : String(ans).trim() === ''
  const expected = expectedChoice(q)
  if (q.type === 'single' || q.type === 'multiple' || q.type === 'judge') {
    const got = normalizeChoiceAnswer(q, ans)
    let correct = false
    if (q.type === 'multiple') {
      const exp = Array.isArray(expected) ? expected : [expected].filter(Boolean)
      correct = !empty && got.length === exp.length && got.every((v, i) => v === exp[i])
    } else {
      correct = !empty && String(got) === String(expected)
    }
    return { correct, partial: false, userAnswer: Array.isArray(ans) ? ans.join(',') : String(ans), correctAnswer: Array.isArray(expected) ? expected.join(',') : String(expected) }
  }
  if (empty) return { correct: false, partial: false, userAnswer: '', correctAnswer: String(expected) }
  const expText = String(expected)
  const gotText = String(ans).trim()
  const nExp = provenance.normalizeForMatch(expText)
  const nGot = provenance.normalizeForMatch(gotText)
  if (!nExp) return { correct: false, partial: false, needsReview: true, userAnswer: gotText, correctAnswer: expText }
  if (nGot === nExp) return { correct: true, partial: false, userAnswer: gotText, correctAnswer: expText }
  const kp = keyPoints(expText)
  const hit = kp.filter((k) => nGot.includes(provenance.normalizeForMatch(k)))
  const ratio = kp.length ? hit.length / kp.length : (nGot.includes(nExp) ? 1 : 0)
  const correct = nGot.includes(nExp) || ratio >= 0.6
  return { correct, partial: !correct && ratio > 0, userAnswer: gotText, correctAnswer: expText, keyPointRatio: Math.round(ratio * 100) / 100 }
}

function answersToMap(answers) {
  const map = new Map()
  if (Array.isArray(answers)) {
    for (const a of answers) {
      if (!a || typeof a !== 'object') continue
      map.set(String(a.id || a.questionId || ''), a.answer !== undefined ? a.answer : a.value)
    }
  } else if (answers && typeof answers === 'object') {
    for (const [k, v] of Object.entries(answers)) map.set(String(k), v)
  }
  return map
}

function gradeQuiz(quiz, answers, deps) {
  const list = Array.isArray(quiz) ? quiz : []
  if (!list.length) return { ok: false, error: 'no-quiz', message: '没有可批改的题目' }
  const map = answersToMap(answers)
  const results = []
  let correct = 0
  const wrong = []
  const partial = []
  for (const q of list) {
    const raw = map.has(q.id) ? map.get(q.id) : ''
    const g = gradeOne(q, raw)
    if (g.correct) correct++
    const item = {
      id: q.id,
      question: q.question,
      type: q.type,
      concept: q.concept || '',
      explanation: q.explanation || '',
      sourceRef: q.sourceRef || (q.anchors && q.anchors[0] && q.anchors[0].sourceId) || '',
      anchors: q.anchors || [],
      difficulty: q.difficulty || 'medium',
      ...g,
    }
    results.push(item)
    if (!g.correct) {
      wrong.push(item)
      if (g.partial) partial.push(item)
    }
  }
  const total = list.length
  const score = total ? Math.round((correct / total) * 100) / 100 : 0
  const masteryUpdated = []
  let errorBookAdded = 0
  const d = deps && typeof deps === 'object' ? deps : {}
  if (d.updateProfile !== false) {
    for (const r of results) {
      const concept = String(r.concept || r.question.slice(0, 40)).trim()
      if (concept) {
        try { common.profileCore.recordMastery(concept, r.correct ? 1 : 0, common.coreDeps(d)) } catch {}
        masteryUpdated.push({ concept, score: r.correct ? 1 : 0 })
      }
      if (!r.correct) {
        try {
          const rr = common.profileCore.addErrorBook({ question: r.question, wrong: r.userAnswer, right: r.correctAnswer, sourceRef: r.sourceRef, concept }, common.coreDeps(d))
          if (rr && rr.ok) errorBookAdded++
        } catch {}
      }
    }
  }
  return { ok: true, total, correct, score, results, wrong, partial, masteryUpdated, errorBookAdded }
}

async function generateDiagnostic({ topic, materials, profile, profileSummary, count, types, values }, deps) {
  const rec = recommendDifficulty(profile)
  const n = Math.max(1, Math.min(20, Number(count) || 6))
  const wantTypes = Array.isArray(types) && types.length ? types.filter((t) => QUESTION_TYPES.includes(t)) : ['single', 'multiple', 'judge', 'short']
  const user = [
    '只输出一个 JSON 对象：{"quiz":[{"type":"single|multiple|judge|short|case|code","question":"题干","options":["选项"],"answer":"答案","explanation":"解析","difficulty":"easy|medium|hard","concept":"知识点","origin":"source|inference","quote":"逐字原文（无则空串）"}]}。',
    `请就主题「${String(topic || '当前学习内容').slice(0, 120)}」出一份入学诊断测验：共 ${n} 题，题型覆盖 ${wantTypes.map((t) => TYPE_LABEL[t]).join('、')}，难度以「${rec.difficulty}」为主（${rec.basis}）。`,
    '要求：先测后推——题目用于诊断薄弱点；每题解析写清依据；有素材时解析依据逐字 quote 并标 origin="source"；没有素材时一律 origin="inference" 且不得编造具体文献/数据。',
    profileSummary ? `学习者画像：${profileSummary}` : '',
  ].filter(Boolean).join('\n')
  const base = common.buildBasePrompt({ role: '你是学习诊断出题老师，只输出合法 JSON。', hardFormat: '', task: '', values, materials, extraRules: '' })
  const full = base.replace('【再次强调】只输出那个 JSON 对象，不要任何解释或代码围栏。', '') + '\n\n' + user + '\n\n【再次强调】只输出那个 JSON 对象，不要任何解释或代码围栏。'
  const r = await common.generateJson({ deps, system: '你是严谨的诊断出题老师，只输出合法 JSON。', user: full, maxTokens: 16384, retries: 1 })
  const quiz = (Array.isArray(r.data.quiz) ? r.data.quiz : []).map((q, i) => normalizeQuizItem(q, materials, i)).filter((q) => q.question)
  if (!quiz.length) return { ok: false, error: 'empty-quiz', message: '模型没有返回有效诊断题' }
  return { ok: true, quiz, recommendedDifficulty: rec.difficulty, difficultyBasis: rec.basis, profileHash: common.profileCore.profileHash(profile || {}) }
}

async function generate({ values, template, materials, profileSummary, model, profile }, deps) {
  const rec = recommendDifficulty(profile)
  const user = common.buildBasePrompt({
    role: '你是学习规划师：先诊断、再给可执行建议，并配一套多题型自测题。',
    hardFormat: HARD_FORMAT,
    task: `根据素材与画像生成学习建议（含诊断、易错点、复习路线）与自测题。建议难度以「${rec.difficulty}」为主（${rec.basis}）。每条建议尽量给出依据。`,
    template,
    profileSummary,
    values,
    materials,
    extraRules: [
      '双角色侧重：学生版给诊断→路线→错题→再测；教师版给共性薄弱点、分层任务与教学调整建议。',
      pq.ADVICE_RULES,
    ].join('\n'),
    selfCheck: pq.ADVICE_SELF_CHECK,
  })
  const r = await common.generateJson({ deps, system: '你是严谨的学习规划师，只输出合法 JSON。', user, maxTokens: 8192, retries: 1 })
  const doc = buildDoc(r.data, materials, template)
  const valid = common.validateGeneratedDoc(MODULE, doc)
  if ((!doc.sections.length && !doc.quiz.length) || !valid.ok) throw Object.assign(new Error('模型返回的学习建议为空或缺少正文，请重试'), { code: 'empty-advice' })
  return { ok: true, doc, data: r.data, promptVer: PROMPT_VER, module: MODULE, model, recommendedDifficulty: rec.difficulty, difficultyBasis: rec.basis }
}

async function generateRetest({ errorBook, ids, count, materials }, deps) {
  const list = Array.isArray(errorBook) ? errorBook : []
  const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null
  const picked = list.filter((e) => e && !e.resolved && (!want || want.has(String(e.id)))).slice(0, Math.max(1, Math.min(20, Number(count) || 6)))
  if (!picked.length) return { ok: false, error: 'errorbook-empty', message: '错题本为空（或所选错题已解决），无法再测' }
  if (common.aiAvailable(deps)) {
    try {
      const user = [
        '只输出一个 JSON 对象：{"quiz":[{"type":"single|multiple|judge|short|case|code","question":"题干","options":["选项"],"answer":"答案","explanation":"解析","difficulty":"easy|medium|hard","concept":"知识点","sourceRef":"来源"}]}。',
        '根据下面的错题记录，为每道错题生成 1 道同知识点的变式再测题（可换问法/换例子，难度略降或持平），不要原题照抄。',
        JSON.stringify(picked.map((e) => ({ question: e.question, wrong: e.wrong, right: e.right, concept: e.concept, sourceRef: e.sourceRef }))).slice(0, 6000),
      ].join('\n')
      const r = await common.generateJson({ deps, system: '你是错题变式出题老师，只输出合法 JSON。', user, maxTokens: 6000, retries: 1 })
      const quiz = (Array.isArray(r.data.quiz) ? r.data.quiz : []).map((q, i) => normalizeQuizItem(q, materials || [], i)).filter((q) => q.question)
      if (quiz.length) return { ok: true, quiz, mode: 'ai-variant', fromErrorBook: picked.length }
    } catch (e) {
      if (e && e.code === 'ai-not-configured') { /* 降级到重放 */ } else { /* 其他失败也降级，但标记 */ }
    }
  }
  const quiz = picked.map((e) => ({
    id: schema.genId('q'),
    type: 'short',
    question: String(e.question || ''),
    options: [],
    answer: String(e.right || ''),
    explanation: `错题再测：上次作答「${String(e.wrong || '（未作答）').slice(0, 120)}」，正确答案：${String(e.right || '').slice(0, 200)}`,
    difficulty: 'easy',
    concept: String(e.concept || ''),
    origin: 'inference',
    anchors: [],
    sourceRef: String(e.sourceRef || ''),
    errorBookId: String(e.id || ''),
  }))
  return { ok: true, quiz, mode: 'replay', fromErrorBook: picked.length, note: '未使用在线 AI 变式，按错题原题重放（离线降级）' }
}

module.exports = {
  PROMPT_VER,
  MODULE,
  QUESTION_TYPES,
  TYPE_LABEL,
  DIFFICULTIES,
  HARD_FORMAT,
  buildDoc,
  normalizeQuizItem,
  recommendDifficulty,
  normalizeChoiceAnswer,
  gradeOne,
  gradeQuiz,
  generate,
  generateDiagnostic,
  generateRetest,
}
