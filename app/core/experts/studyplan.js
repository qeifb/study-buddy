'use strict'

// 学习建议 P1（计划 2.3）：学习计划（按考试日期倒排 / 每日任务 / iCal / 提醒 / 周报 / 进度看板 / 连续学习）
// + 薄弱点诊断（掌握度 / 错题 / 测验 / 混淆对 / 知识图谱）+ 资源推荐 + 限时模考组卷
const crypto = require('node:crypto')
const schema = require('../artifacts/schema')

const TASK_TYPE_LABEL = { learn: '学习', review: '复习', quiz: '自测', mock: '模考', rest: '复盘', error: '错题回顾' }
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function pad2(n) { return String(n).padStart(2, '0') }
function dateKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` }
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  if (Number.isNaN(d.getTime())) return null
  return d
}
function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate())
  x.setDate(x.getDate() + n)
  return x
}
function dayDiff(a, b) {
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime()
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime()
  return Math.round((db - da) / 86400000)
}
function localDate(now) {
  const d = now instanceof Date ? now : new Date(Number(now) || Date.now())
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function recomputeProgress(plan) {
  let done = 0
  let total = 0
  for (const day of Array.isArray(plan.days) ? plan.days : []) {
    for (const t of Array.isArray(day.tasks) ? day.tasks : []) {
      total++
      if (t.done) done++
    }
  }
  plan.progress = { done, total, ratio: total ? Math.round((done / total) * 100) / 100 : 0 }
  return plan.progress
}

// 按考试日期倒排生成每日任务
function buildPlan(payload, opts) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const now = localDate(o.now !== undefined ? o.now : Date.now())
  const dailyMinutes = Math.max(15, Math.min(600, Number(p.dailyMinutes) || 60))
  let start = parseDate(p.startDate) || now
  if (start < now) start = now
  let exam = parseDate(p.examDate)
  let daysLeft = exam ? dayDiff(start, exam) : NaN
  let note = ''
  if (!exam || !Number.isFinite(daysLeft) || daysLeft < 1) {
    daysLeft = 14
    exam = addDays(start, daysLeft)
    note = '未提供有效考试日期，默认按 14 天计划生成'
  }
  daysLeft = Math.max(1, Math.min(60, daysLeft))
  const topicsRaw = Array.isArray(p.topics) ? p.topics : []
  const topics = []
  for (const t of topicsRaw) {
    if (typeof t === 'string' && t.trim()) topics.push({ concept: t.trim().slice(0, 60), priority: 'normal', mastery: null })
    else if (t && typeof t === 'object' && String(t.concept || t.title || '').trim()) topics.push({ concept: String(t.concept || t.title).trim().slice(0, 60), priority: t.priority === 'high' ? 'high' : 'normal', mastery: t.mastery || null })
  }
  const weak = (Array.isArray(p.weakPoints) ? p.weakPoints : []).map((x) => String(x || '').trim()).filter(Boolean)
  for (const w of weak) {
    if (!topics.some((t) => t.concept === w)) topics.push({ concept: w, priority: 'high', mastery: null })
  }
  if (!topics.length) topics.push({ concept: String(p.title || '核心内容').trim().slice(0, 60), priority: 'normal', mastery: null })
  // 高优先级 / 薄弱点排前面，保证先学薄弱项
  const ordered = topics.slice().sort((a, b) => (b.priority === 'high' ? 1 : 0) - (a.priority === 'high' ? 1 : 0))
  const days = []
  for (let i = 0; i < daysLeft; i++) {
    const date = addDays(start, i)
    const remain = daysLeft - i
    const tasks = []
    const add = (type, title, concept, minutes) => {
      tasks.push({ id: `t_${i}_${tasks.length}`, type, title, concept: concept || '', minutes, done: false, doneAt: null })
    }
    const isLastDay = remain === 1
    const isMockDay = remain === 2 && daysLeft >= 3
    const isRest = !isLastDay && !isMockDay && i > 0 && i % 7 === 6
    if (isLastDay) {
      add('error', '错题回顾与轻量复习（只看错题本与薄弱点，不做新题）', ordered[0].concept, Math.round(dailyMinutes * 0.6))
      add('rest', '调整作息与考前心理准备', '', Math.max(10, dailyMinutes - Math.round(dailyMinutes * 0.6)))
    } else if (isMockDay) {
      add('mock', '限时模考（按考试时长完成一套综合卷）', '综合', Math.round(dailyMinutes * 0.6))
      add('review', '模考错题订正与归因', '综合', Math.max(10, dailyMinutes - Math.round(dailyMinutes * 0.6)))
    } else if (isRest) {
      add('rest', '本周复盘：整理错题本与笔记，轻量回顾', '', dailyMinutes)
    } else {
      const a = ordered[i % ordered.length]
      const b = ordered[(i + 1) % ordered.length]
      const m1 = Math.round(dailyMinutes * 0.4)
      const m2 = Math.round(dailyMinutes * 0.35)
      const m3 = Math.max(10, dailyMinutes - m1 - m2)
      add('learn', `学习「${a.concept}」：理解概念与例题`, a.concept, m1)
      add('quiz', `自测「${a.concept}」：做 5~10 道题并订正`, a.concept, m2)
      add('review', b.concept === a.concept ? '复习今日内容并整理笔记' : `复习「${b.concept}」与昨日错题`, b.concept, m3)
    }
    const minutes = tasks.reduce((n, t) => n + t.minutes, 0)
    days.push({ date: dateKey(date), weekday: WEEKDAYS[date.getDay()], index: i + 1, isRest, minutes, tasks })
  }
  const plan = {
    schemaVersion: 1,
    title: String(p.title || '学习计划').slice(0, 100),
    examDate: dateKey(exam),
    startDate: dateKey(start),
    daysLeft,
    dailyMinutes,
    topics: ordered,
    weakPoints: weak,
    days,
    reminders: Array.isArray(p.reminders) && p.reminders.length
      ? p.reminders.filter((r) => r && /^\d{2}:\d{2}$/.test(String(r.time || ''))).map((r, i) => ({ id: `rem_${i}`, time: String(r.time), enabled: r.enabled !== false }))
      : [{ id: 'rem_0', time: '20:00', enabled: true }],
    progress: { done: 0, total: 0, ratio: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    note,
  }
  recomputeProgress(plan)
  return { ok: true, plan, note, aiLabel: schema.AI_LABEL }
}

function completeTask(plan, taskId, done, now) {
  const p = plan && typeof plan === 'object' ? plan : {}
  const id = String(taskId || '')
  if (!id) return { ok: false, error: 'task-id-required', message: '缺少任务编号' }
  let hit = null
  for (const day of Array.isArray(p.days) ? p.days : []) {
    for (const t of Array.isArray(day.tasks) ? day.tasks : []) {
      if (t.id === id) { hit = t; break }
    }
    if (hit) break
  }
  if (!hit) return { ok: false, error: 'task-not-found', message: '找不到该学习任务' }
  hit.done = done === undefined ? !hit.done : Boolean(done)
  hit.doneAt = hit.done ? (Number(now) || Date.now()) : null
  p.updatedAt = Date.now()
  const progress = recomputeProgress(p)
  return { ok: true, task: hit, progress }
}

// 周报 + 连续学习天数 + 进度看板
function weeklyReport(plan, opts) {
  const p = plan && typeof plan === 'object' ? plan : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const now = localDate(o.now !== undefined ? o.now : Date.now())
  const from = addDays(now, -6)
  const daily = []
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i)
    const key = dateKey(d)
    let total = 0
    let done = 0
    for (const day of Array.isArray(p.days) ? p.days : []) {
      if (day.date !== key) continue
      for (const t of Array.isArray(day.tasks) ? day.tasks : []) { total++; if (t.done) done++ }
    }
    daily.push({ date: key, weekday: WEEKDAYS[d.getDay()], total, done, completed: total > 0 && done >= total })
  }
  // 连续学习：从今天（或昨天）往前连续有完成任务的天数
  const byDate = new Map(daily.map((x) => [x.date, x]))
  const dayMap = new Map()
  for (const day of Array.isArray(p.days) ? p.days : []) dayMap.set(day.date, day)
  const doneOn = (d) => {
    const day = dayMap.get(dateKey(d))
    if (day && Array.isArray(day.tasks)) return day.tasks.some((t) => t.done)
    const w = byDate.get(dateKey(d))
    return Boolean(w && w.done > 0)
  }
  let streak = 0
  let cursor = now
  if (!doneOn(cursor)) cursor = addDays(cursor, -1)
  for (let i = 0; i < 365; i++) {
    if (!doneOn(cursor)) break
    streak++
    cursor = addDays(cursor, -1)
  }
  let tasksTotal = 0
  let tasksDone = 0
  let minutesDone = 0
  for (const day of Array.isArray(p.days) ? p.days : []) {
    if (day.date < dateKey(from) || day.date > dateKey(now)) continue
    for (const t of Array.isArray(day.tasks) ? day.tasks : []) {
      tasksTotal++
      if (t.done) { tasksDone++; minutesDone += Number(t.minutes) || 0 }
    }
  }
  const completionRate = tasksTotal ? Math.round((tasksDone / tasksTotal) * 100) / 100 : 0
  const suggestions = []
  if (!tasksTotal) suggestions.push('本周计划内没有任务：可先生成或更新学习计划')
  else if (completionRate < 0.5) suggestions.push('本周完成率偏低：把每日任务拆小，优先保证「学习 + 自测」两项')
  else if (completionRate < 0.85) suggestions.push('整体进度不错：周末用一次复盘补齐未完成任务')
  else suggestions.push('本周完成率很高：可适当增加变式题与限时模考')
  if (streak >= 3) suggestions.push(`已连续学习 ${streak} 天，保持节奏`)
  return {
    ok: true,
    range: { from: dateKey(from), to: dateKey(now) },
    days: daily,
    tasksTotal,
    tasksDone,
    completionRate,
    minutesDone,
    streak,
    progress: p.progress || recomputeProgress({ days: p.days }),
    suggestions,
  }
}

// ---------- iCal 导出 ----------

function icsEsc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,')
}
function icsFold(line) {
  const out = []
  let cur = ''
  let bytes = 0
  for (const ch of String(line)) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (bytes + b > 73 && cur) { out.push(cur); cur = ' ' + ch; bytes = 1 + b }
    else { cur += ch; bytes += b }
  }
  if (cur || !out.length) out.push(cur)
  return out.join('\r\n')
}
function icsDate(d) { return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` }
function icsStamp(d) { return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z` }

function planToIcs(plan, opts) {
  const p = plan && typeof plan === 'object' ? plan : {}
  const days = Array.isArray(p.days) ? p.days : []
  if (!days.length) return { ok: false, error: 'plan-empty', message: '学习计划为空，无法导出日历' }
  const label = String((opts && opts.label) || schema.AI_LABEL)
  const stamp = icsStamp(new Date())
  const uidBase = crypto.createHash('sha1').update(JSON.stringify([p.title, p.examDate, p.startDate, days.map((d) => d.date)])).digest('hex').slice(0, 10)
  const lines = []
  lines.push('BEGIN:VCALENDAR')
  lines.push('VERSION:2.0')
  lines.push('PRODID:-//StudyBuddy//Study Plan//ZH-CN')
  lines.push('CALSCALE:GREGORIAN')
  lines.push('METHOD:PUBLISH')
  lines.push(icsFold(`X-WR-CALNAME:${icsEsc(p.title || '学习计划')}（AI 生成，需人工核对）`))
  lines.push(icsFold(`X-WR-CALDESC:${icsEsc(`${label} · StudyBuddy 学习计划`)}`))
  lines.push('X-AI-GENERATED:TRUE')
  lines.push('X-AI-TOOL:StudyBuddy')
  const rem = Array.isArray(p.reminders) && p.reminders.find((r) => r && r.enabled !== false) ? p.reminders.find((r) => r.enabled !== false) : null
  for (const day of days) {
    const d = parseDate(day.date)
    if (!d) continue
    const next = addDays(d, 1)
    const tasks = Array.isArray(day.tasks) ? day.tasks : []
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:sb-plan-${uidBase}-${icsDate(d)}@studybuddy.local`)
    lines.push(`DTSTAMP:${stamp}`)
    lines.push(`DTSTART;VALUE=DATE:${icsDate(d)}`)
    lines.push(`DTEND;VALUE=DATE:${icsDate(next)}`)
    lines.push(icsFold(`SUMMARY:${icsEsc(`${p.title || '学习计划'} · 第${day.index || 1}天`)}`))
    const desc = tasks.map((t) => `${t.done ? '✓' : '○'} ${TASK_TYPE_LABEL[t.type] || t.type}：${t.title}（${t.minutes || 0} 分钟）`).join('\n') + `\n${label} · StudyBuddy`
    lines.push(icsFold(`DESCRIPTION:${icsEsc(desc)}`))
    if (rem) {
      const [hh, mm] = rem.time.split(':').map(Number)
      const startDt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0)
      lines.push('BEGIN:VALARM')
      lines.push('ACTION:DISPLAY')
      lines.push(icsFold(`DESCRIPTION:${icsEsc(`学习提醒：${p.title || '学习计划'} 第${day.index || 1}天`)}`))
      lines.push('TRIGGER;VALUE=DATE-TIME:' + icsStamp(startDt))
      lines.push('END:VALARM')
    }
    lines.push('END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  const content = lines.map(icsFold).join('\r\n') + '\r\n'
  return { ok: true, content, events: days.length, label }
}

// ---------- 薄弱点诊断 ----------

function conceptKey(s) {
  return String(s || '').trim().slice(0, 60)
}

function diagnoseWeakness(profile, artifacts, opts) {
  const p = profile && typeof profile === 'object' ? profile : {}
  const list = Array.isArray(artifacts) ? artifacts : []
  const stats = new Map()
  const ensure = (c) => {
    const k = conceptKey(c)
    if (!k) return null
    if (!stats.has(k)) stats.set(k, { concept: k, mastery: null, errors: 0, quizTotal: 0, quizWrong: 0, sources: [] })
    return stats.get(k)
  }
  const mastery = p.mastery && typeof p.mastery === 'object' ? p.mastery : {}
  for (const [c, v] of Object.entries(mastery)) {
    const s = ensure(c)
    if (s) s.mastery = Math.max(0, Math.min(1, Number(v) || 0))
  }
  const errorBook = Array.isArray(p.errorBook) ? p.errorBook : []
  for (const e of errorBook) {
    if (!e || e.resolved) continue
    const s = ensure(e.concept || String(e.question || '').slice(0, 30))
    if (!s) continue
    s.errors++
    if (e.sourceRef && !s.sources.includes(e.sourceRef)) s.sources.push(e.sourceRef)
  }
  for (const a of list) {
    if (!a || typeof a !== 'object') continue
    const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
    for (const q of Array.isArray(doc.quiz) ? doc.quiz : []) {
      if (!q || !q.concept) continue
      const s = ensure(q.concept)
      if (!s) continue
      if (q.lastResult && typeof q.lastResult === 'object') {
        s.quizTotal++
        if (q.lastResult.correct === false) s.quizWrong++
      }
      if (q.sourceRef && !s.sources.includes(q.sourceRef)) s.sources.push(q.sourceRef)
    }
    const walkNodes = (nodes) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        if (n.mastery) {
          const s = ensure(n.text)
          if (s && s.mastery === null) s.mastery = n.mastery === 'mastered' ? 1 : (n.mastery === 'fuzzy' ? 0.5 : 0.1)
        }
        walkNodes(n.children)
      }
    }
    walkNodes(doc.nodes)
  }
  const concepts = Array.from(stats.values()).map((s) => {
    const m = s.mastery === null ? 0.5 : s.mastery
    const errRate = s.errors > 0 ? Math.min(1, s.errors / 3) : 0
    const quizErr = s.quizTotal > 0 ? s.quizWrong / s.quizTotal : 0
    const risk = Math.round(((1 - m) * 0.5 + errRate * 0.3 + quizErr * 0.2) * 100) / 100
    const weak = s.errors > 0 || (s.mastery !== null && s.mastery < 0.6) || quizErr >= 0.5
    return { ...s, risk, weak, mastered: s.mastery !== null && s.mastery >= 0.8 }
  }).sort((a, b) => b.risk - a.risk)
  const weakList = concepts.filter((c) => c.weak)
  const strongList = concepts.filter((c) => c.mastered)
  // 混淆对
  const pairs = []
  const seen = new Set()
  const addPair = (a, b, reason, strength) => {
    if (!a || !b || a === b) return
    const k = [a, b].sort().join('||')
    if (seen.has(k)) return
    seen.add(k)
    pairs.push({ a, b, reason, strength: Math.round(strength * 100) / 100 })
  }
  const names = concepts.map((c) => c.concept)
  for (const e of errorBook) {
    if (!e || e.resolved) continue
    const own = conceptKey(e.concept)
    if (!own) continue
    const hay = `${e.question || ''} ${e.wrong || ''} ${e.right || ''}`
    for (const other of names) {
      if (other === own || other.length < 2) continue
      if (hay.includes(other)) addPair(own, other, '错题题干/答案中出现另一概念', 0.8)
    }
  }
  const weakNames = weakList.map((c) => c.concept)
  for (let i = 0; i < weakNames.length; i++) {
    for (let j = i + 1; j < weakNames.length; j++) {
      const a = weakNames[i]
      const b = weakNames[j]
      let shared = 0
      for (let k = 0; k + 2 <= a.length; k++) if (b.includes(a.slice(k, k + 2))) shared++
      if (shared >= 1 && Math.min(a.length, b.length) >= 2) addPair(a, b, '名称相近且都薄弱', Math.min(0.7, 0.3 + shared * 0.1))
    }
  }
  pairs.sort((x, y) => y.strength - x.strength)
  const edges = []
  const pairEdges = pairs.slice(0, 12).map((p) => ({ source: p.a, target: p.b, weight: p.strength, reason: p.reason }))
  for (const e of errorBook) {
    if (!e || e.resolved || !e.concept) continue
    for (const s of concepts) {
      if (s.concept === e.concept) continue
      if (s.sources.some((x) => e.sourceRef && x === e.sourceRef)) pairEdges.push({ source: e.concept, target: s.concept, weight: 0.4, reason: '共享同一素材来源' })
    }
  }
  const seenE = new Set()
  for (const e of pairEdges) {
    const k = [e.source, e.target].sort().join('||')
    if (seenE.has(k)) continue
    seenE.add(k)
    edges.push(e)
  }
  const masteredCount = strongList.length
  const avgMastery = concepts.filter((c) => c.mastery !== null).length
    ? Math.round((concepts.filter((c) => c.mastery !== null).reduce((n, c) => n + c.mastery, 0) / concepts.filter((c) => c.mastery !== null).length) * 100) / 100
    : null
  return {
    ok: true,
    weak: weakList,
    strong: strongList,
    all: concepts,
    confusionPairs: pairs.slice(0, 10),
    graph: {
      nodes: concepts.map((c) => ({ id: c.concept, label: c.concept, mastery: c.mastery, weak: c.weak, errors: c.errors, risk: c.risk })),
      edges,
    },
    summary: {
      concepts: concepts.length,
      weak: weakList.length,
      mastered: masteredCount,
      errors: errorBook.filter((e) => e && !e.resolved).length,
      avgMastery,
      topWeak: weakList.slice(0, 5).map((c) => c.concept),
    },
  }
}

// ---------- 资源推荐（日志片段 / 书章节 / 开放资源 / 练习题） ----------

function collectSnippetCandidates(artifacts) {
  const out = []
  for (const a of Array.isArray(artifacts) ? artifacts : []) {
    if (!a || typeof a !== 'object') continue
    const doc = a.doc && typeof a.doc === 'object' ? a.doc : {}
    const push = (text, anchors, where) => {
      const t = String(text || '').trim()
      if (!t) return
      const list = Array.isArray(anchors) ? anchors : []
      if (list.length) {
        for (const an of list) out.push({ text: t, quote: String((an && an.quote) || ''), sourceId: String((an && an.sourceId) || ''), locator: (an && an.locator) || {}, artifactId: a.artifactId || '', artifactTitle: a.title || '', where })
      } else {
        out.push({ text: t, quote: t.slice(0, 160), sourceId: '', locator: {}, artifactId: a.artifactId || '', artifactTitle: a.title || '', where })
      }
    }
    const walkNodes = (nodes) => {
      for (const n of Array.isArray(nodes) ? nodes : []) {
        if (!n) continue
        push(n.text, n.anchors, '导图节点')
        walkNodes(n.children)
      }
    }
    walkNodes(doc.nodes)
    for (const sec of Array.isArray(doc.sections) ? doc.sections : []) {
      for (const b of Array.isArray(sec && sec.blocks) ? sec.blocks : []) push(b && b.text, b && b.anchors, sec.title || '总结')
    }
    for (const q of Array.isArray(doc.quiz) ? doc.quiz : []) {
      out.push({ text: q.question || '', quiz: q, sourceId: q.sourceRef || '', locator: {}, artifactId: a.artifactId || '', artifactTitle: a.title || '', where: '自测题' })
    }
  }
  return out
}

async function recommendResources(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const profile = p.profile && typeof p.profile === 'object' ? p.profile : (() => { try { return require('../profile').getProfile(d) } catch { return {} } })()
  const artifacts = Array.isArray(p.artifacts) ? p.artifacts : []
  const diag = p.weakness && Array.isArray(p.weakness.weak) ? p.weakness : diagnoseWeakness(profile, artifacts)
  const limit = Math.max(1, Math.min(10, Number(p.limit) || 3))
  const concepts = diag.weak.slice(0, limit).map((x) => x.concept)
  if (!concepts.length) {
    return { ok: true, concepts: [], items: [], counts: { logSnippet: 0, bookChapter: 0, openResource: 0, exercise: 0 }, note: '暂无薄弱点：先完成一次诊断测验或错题记录后再推荐资源' }
  }
  const candidates = collectSnippetCandidates(artifacts)
  const items = []
  for (const concept of concepts) {
    // 1) 日志片段 / 产物锚点
    const snips = candidates.filter((c) => c.text.includes(concept) || (c.quote && c.quote.includes(concept))).slice(0, 3)
    for (const s of snips) {
      items.push({
        kind: 'log-snippet', concept, title: `${s.artifactTitle || s.where}：${s.text.slice(0, 40)}`, sourceId: s.sourceId, quote: String(s.quote || '').slice(0, 240), locator: s.locator || {}, artifactId: s.artifactId, where: s.where,
      })
    }
    // 2) 书章节（书库 FTS 索引）
    let bookHits = []
    try {
      if (typeof d.bookSearch === 'function') {
        const br = await d.bookSearch({ query: concept, limit: 3 })
        bookHits = br && Array.isArray(br.results) ? br.results : (br && Array.isArray(br.hits) ? br.hits : [])
      } else {
        const idx = require('../books/index')
        const br = idx.searchIndex({ query: concept, limit: 3 }, d)
        if (br && br.ok && Array.isArray(br.results)) bookHits = br.results
      }
    } catch { bookHits = [] }
    for (const h of bookHits.slice(0, 2)) {
      items.push({ kind: 'book-chapter', concept, title: `${h.title || h.bookKey}${h.heading ? ' · ' + h.heading : ''}`, bookKey: h.bookKey || '', heading: h.heading || '', snippet: String(h.snippet || '').slice(0, 240), charOffset: h.charOffset || 0 })
    }
    // 3) 练习题（已有自测题 + 错题本）
    const exercises = candidates.filter((c) => c.quiz && c.quiz.concept === concept).slice(0, 2)
    for (const ex of exercises) {
      items.push({ kind: 'exercise', concept, title: String(ex.quiz.question || '').slice(0, 120), answer: ex.quiz.answer, explanation: String(ex.quiz.explanation || '').slice(0, 200), sourceRef: ex.quiz.sourceRef || '', artifactId: ex.artifactId, difficulty: ex.quiz.difficulty || 'medium' })
    }
    for (const e of (Array.isArray(profile.errorBook) ? profile.errorBook : []).filter((x) => x && !x.resolved && x.concept === concept).slice(0, 2)) {
      items.push({ kind: 'exercise', concept, title: `错题重练：${String(e.question || '').slice(0, 100)}`, answer: e.right, explanation: '来自错题本，优先重做', sourceRef: e.sourceRef || '', errorBookId: e.id || '' })
    }
    // 4) 开放资源（可注入 openSearch，或使用公开 OpenAlex API）
    let openList = []
    try {
      if (typeof d.openSearch === 'function') {
        const r = await d.openSearch({ query: concept, limit: 2 })
        openList = Array.isArray(r) ? r : (r && Array.isArray(r.results) ? r.results : [])
      } else if (typeof d.fetch === 'function') {
        const res = await d.fetch(`https://api.openalex.org/works?search=${encodeURIComponent(concept)}&per-page=2&mailto=studybuddy@example.local`)
        if (res && res.ok) {
          const data = await res.json()
          openList = (Array.isArray(data.results) ? data.results : []).map((w) => ({ title: w.title || w.display_name || '', url: (w.primary_location && w.primary_location.landing_page_url) || w.id || '', year: w.publication_year || null, doi: w.doi || '' }))
        }
      }
    } catch { openList = [] }
    for (const o of openList.slice(0, 2)) {
      items.push({ kind: 'open-resource', concept, title: String(o.title || '').slice(0, 140), url: String(o.url || '').slice(0, 300), year: o.year || null, doi: String(o.doi || '') })
    }
  }
  const counts = { logSnippet: 0, bookChapter: 0, openResource: 0, exercise: 0 }
  for (const it of items) {
    if (it.kind === 'log-snippet') counts.logSnippet++
    else if (it.kind === 'book-chapter') counts.bookChapter++
    else if (it.kind === 'open-resource') counts.openResource++
    else if (it.kind === 'exercise') counts.exercise++
  }
  const openNote = (typeof d.openSearch === 'function' || typeof d.fetch === 'function') ? '' : '未启用开放资源检索（离线降级：仅本地日志片段 / 书库章节 / 练习题）'
  return { ok: true, concepts, items, counts, note: openNote }
}

// ---------- 限时模考组卷 ----------

function buildMockExam(quiz, opts) {
  const list = Array.isArray(quiz) ? quiz.filter((q) => q && q.question) : []
  if (!list.length) return { ok: false, error: 'no-quiz', message: '题库为空，无法组模考卷' }
  const o = opts && typeof opts === 'object' ? opts : {}
  const durationMin = Math.max(5, Math.min(240, Number(o.durationMin) || 30))
  const count = Math.max(1, Math.min(list.length, Number(o.count) || 10))
  const types = Array.isArray(o.types) && o.types.length ? o.types.map(String) : null
  let pool = types ? list.filter((q) => types.includes(q.type)) : list.slice()
  if (!pool.length) pool = list.slice()
  const mix = { easy: 0.3, medium: 0.5, hard: 0.2, ...(o.difficultyMix && typeof o.difficultyMix === 'object' ? o.difficultyMix : {}) }
  const buckets = { easy: [], medium: [], hard: [] }
  for (const q of pool) {
    const df = ['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium'
    buckets[df].push(q)
  }
  const picked = []
  const takeFrom = (arr, n) => { for (const q of arr) { if (picked.length >= count || n <= 0) break; if (!picked.includes(q)) { picked.push(q); n-- } } }
  for (const level of ['easy', 'medium', 'hard']) takeFrom(buckets[level], Math.round(count * Number(mix[level] || 0)))
  if (picked.length < count) for (const q of pool) { if (picked.length >= count) break; if (!picked.includes(q)) picked.push(q) }
  const perScore = Math.round((100 / picked.length) * 100) / 100
  const now = Date.now()
  const paper = {
    id: schema.genId('exam'),
    title: String(o.title || '限时模考').slice(0, 80),
    durationMin,
    durationSec: durationMin * 60,
    startedAt: now,
    expiresAt: now + durationMin * 60000,
    totalScore: 100,
    perScore,
    questions: picked.map((q) => ({ ...q, score: perScore })),
  }
  return { ok: true, paper, note: '限时模考：到时自动交卷；错题会自动进入错题本并更新掌握度' }
}

module.exports = {
  TASK_TYPE_LABEL,
  WEEKDAYS,
  dateKey,
  parseDate,
  addDays,
  dayDiff,
  buildPlan,
  completeTask,
  recomputeProgress,
  weeklyReport,
  planToIcs,
  icsEsc,
  icsFold,
  diagnoseWeakness,
  recommendResources,
  buildMockExam,
}
