'use strict'

// B06 复盘三视图 · 课程总结 / 学习建议数据结构与生成
//
// 纯解析 / 归一化函数不依赖 AI 与文件系统，可脱离 core/ai.js 独立自测；
// 生成函数只通过 core/ai.js 暴露的 chat() 调模型（可注入 deps.chat），
// 不实现网络层（B15 负责），不读写缓存 / IPC（B07 负责）。
// DTO 对齐 B07 规格（paste-035/036）：
// summary: { ok:true, title, duration, headline, outline[{text,sec}], concepts[{name,what,sec}],
//            emphasis[{text,sec}], pitfalls[{text,sec}], dropped, creative, promptVer:2, at }
// advice:  { ok:true, title, duration, level, levelWhy, weakSpots[{point,fix,sec}],
//            reviewPath[{label,why,sec}], quiz[{question,answer,sec}], nextStep, dropped, promptVer:2, at }

const {
  extractJson,
  logSecondsSet,
  toRealSet,
  makeSecSnap,
  cutBody,
  clampText,
  coerceChatText,
  defaultChat,
  writeLog,
} = require('./outline')

const SUMMARY_PROMPT_VER = 2
const ADVICE_PROMPT_VER = 2

const STRICT_JSON_SYSTEM =
  '你是一个严格只输出 JSON 的数据提取器。你的输出会被程序 JSON.parse，所以不能有任何 JSON 之外的字。不要分析、不要解释、不要复述要求。第一个字符必须是 {。'

// 032 §3.9 / §3.10 / §3.11 渲染契约文案（与前端 DOM 文案同源）
const SUMMARY_SECTIONS = Object.freeze({
  outline: '知识框架',
  concepts: '核心概念',
  emphasis: '老师强调',
  pitfalls: '容易混淆',
})
const ADVICE_SECTIONS = Object.freeze({
  weakSpots: '容易踩的坑',
  reviewPath: '建议复习路线',
  quiz: '自测',
})
const ADVICE_LEVEL_TEXT = Object.freeze({ easy: '偏易', medium: '适中', hard: '偏难' })
const REVIEW_FOOT_TIPS = Object.freeze({
  keep: '内容已保存，下次打开直接复用，不会重复消耗额度',
  clear: '内容已保存，但「退出时清空 AI 生成缓存」已开启，下次打开需重新生成（会重新消耗额度）',
})
const REVIEW_LOADING_COPY = Object.freeze({
  summary: Object.freeze({
    stateText: '正在提炼这节课的复习卡…',
    hint: '约 30～90 秒。可以切走做别的事，回来内容就在了。',
    hintLine: '正在生成课程总结（约 30～90 秒）…',
  }),
  advice: Object.freeze({
    stateText: '正在分析这节课的学习难点…',
    hint: '约 30～90 秒。可以切走做别的事，回来内容就在了。',
    hintLine: '正在生成学习建议（约 30～90 秒）…',
  }),
})

function clampQuizCount(count) {
  return Math.min(5, Math.max(2, Number(count) || 3))
}

function reviewLevelText(level) {
  return ADVICE_LEVEL_TEXT[normalizeLevel(level)]
}

function reviewFootTip(aiCacheClearOnExit) {
  return aiCacheClearOnExit ? REVIEW_FOOT_TIPS.clear : REVIEW_FOOT_TIPS.keep
}

function reviewDroppedNote(dropped) {
  const n = Number(dropped)
  if (!Number.isFinite(n) || n <= 0) return ''
  return `已略过 ${n} 条找不到原文出处的条目（宁缺勿错）`
}

// 032 §3.9 / §3.10 / N7 旧缓存加固：数组与字符串字段补齐，不抛异常、不丢弃条目
function cleanText(v) {
  return String(v === null || v === undefined ? '' : v)
}

function cleanSec(v) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function sanitizeSummaryResult(r) {
  if (!r || typeof r !== 'object') return { ok: false, error: 'parse-failed' }
  if (r.ok !== true) {
    const err = { ok: false, error: cleanText(r.error) || 'parse-failed' }
    if (r.detail !== undefined && r.detail !== null) err.detail = cleanText(r.detail)
    return err
  }
  const mapItems = (arr, fn) => (Array.isArray(arr) ? arr.filter((x) => x && typeof x === 'object').map(fn) : [])
  return {
    ok: true,
    title: cleanText(r.title),
    duration: cleanText(r.duration),
    headline: cleanText(r.headline),
    outline: mapItems(r.outline, (it) => ({ text: cleanText(it.text), sec: cleanSec(it.sec) })),
    concepts: mapItems(r.concepts, (it) => ({ name: cleanText(it.name), what: cleanText(it.what), sec: cleanSec(it.sec) })),
    emphasis: mapItems(r.emphasis, (it) => ({ text: cleanText(it.text), sec: cleanSec(it.sec) })),
    pitfalls: mapItems(r.pitfalls, (it) => ({ text: cleanText(it.text), sec: cleanSec(it.sec) })),
    dropped: Number.isFinite(Number(r.dropped)) ? Number(r.dropped) : 0,
    creative: r.creative === true,
    promptVer: Number.isFinite(Number(r.promptVer)) ? Number(r.promptVer) : SUMMARY_PROMPT_VER,
    at: Number.isFinite(Number(r.at)) ? Number(r.at) : 0,
  }
}

function sanitizeAdviceResult(r) {
  if (!r || typeof r !== 'object') return { ok: false, error: 'parse-failed' }
  if (r.ok !== true) {
    const err = { ok: false, error: cleanText(r.error) || 'parse-failed' }
    if (r.detail !== undefined && r.detail !== null) err.detail = cleanText(r.detail)
    return err
  }
  const mapItems = (arr, fn) => (Array.isArray(arr) ? arr.filter((x) => x && typeof x === 'object').map(fn) : [])
  return {
    ok: true,
    title: cleanText(r.title),
    duration: cleanText(r.duration),
    level: normalizeLevel(r.level),
    levelWhy: cleanText(r.levelWhy),
    weakSpots: mapItems(r.weakSpots, (it) => ({ point: cleanText(it.point), fix: cleanText(it.fix), sec: cleanSec(it.sec) })),
    reviewPath: mapItems(r.reviewPath, (it) => ({ label: cleanText(it.label), why: cleanText(it.why), sec: cleanSec(it.sec) })),
    quiz: mapItems(r.quiz, (it) => ({ question: cleanText(it.question), answer: cleanText(it.answer), sec: cleanSec(it.sec) })),
    nextStep: cleanText(r.nextStep),
    dropped: Number.isFinite(Number(r.dropped)) ? Number(r.dropped) : 0,
    promptVer: Number.isFinite(Number(r.promptVer)) ? Number(r.promptVer) : ADVICE_PROMPT_VER,
    at: Number.isFinite(Number(r.at)) ? Number(r.at) : 0,
  }
}

function sanitizeQuizResult(r) {
  if (!r || typeof r !== 'object') return { ok: false, error: 'parse-failed' }
  if (r.ok !== true) {
    return {
      ok: false,
      error: cleanText(r.error) || 'parse-failed',
      dropped: Number.isFinite(Number(r.dropped)) ? Number(r.dropped) : 0,
    }
  }
  const quiz = (Array.isArray(r.quiz) ? r.quiz : [])
    .filter((x) => x && typeof x === 'object')
    .map((it) => ({ question: cleanText(it.question), answer: cleanText(it.answer), sec: cleanSec(it.sec) }))
  return {
    ok: true,
    quiz,
    dropped: Number.isFinite(Number(r.dropped)) ? Number(r.dropped) : 0,
  }
}

function errText(err) {
  if (!err) return '未知错误'
  return String(err && err.message ? err.message : err)
}

function normalizeLevel(v) {
  const raw = String(v === null || v === undefined ? '' : v).trim().toLowerCase()
  return raw === 'easy' || raw === 'medium' || raw === 'hard' ? raw : 'medium'
}

// 通用条目挑选：先验 sec（null → dropped++），再逐字段 clampText（任一为空 → dropped++ 丢整项）
function pickSec(arr, max, fields, snap) {
  const items = []
  let dropped = 0
  const limit = Number(max) > 0 ? Math.floor(Number(max)) : 0
  if (!Array.isArray(arr) || !limit) return { items, dropped }
  const list = Array.isArray(fields) ? fields : []
  const snapFn = typeof snap === 'function' ? snap : () => null

  for (const it of arr) {
    if (!it || typeof it !== 'object') {
      dropped++
      continue
    }
    const sec = snapFn(it.sec)
    if (sec === null || sec === undefined) {
      dropped++
      continue
    }
    const o = { sec }
    let bad = false
    for (const pair of list) {
      const key = pair && pair[0]
      const lim = pair && pair[1]
      const v = clampText(it[key], lim)
      if (!v) {
        dropped++
        bad = true
        break
      }
      o[key] = v
    }
    if (bad) continue
    items.push(o)
    if (items.length >= limit) break
  }
  return { items, dropped }
}

function resolveReal(o) {
  return o.real instanceof Set
    ? o.real
    : toRealSet(o.real !== undefined ? o.real : (o.body !== undefined ? o.body : ''))
}

// ---------- 课程总结 ----------

function normalizeSummary(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = resolveReal(o)
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  const snap = makeSecSnap(real)

  const headline = clampText(p.headline, 80)
  const outlinePick = pickSec(p.outline, 8, [['text', 60]], snap)
  const conceptsPick = pickSec(p.concepts, 6, [['name', 24], ['what', 80]], snap)
  const emphasisPick = pickSec(p.emphasis, 4, [['text', 72]], snap)
  const pitfallsPick = pickSec(p.pitfalls, 3, [['text', 80]], snap)

  const dropped = outlinePick.dropped + conceptsPick.dropped + emphasisPick.dropped + pitfallsPick.dropped
  const outline = outlinePick.items
  const concepts = conceptsPick.items
  const emphasis = emphasisPick.items
  const pitfalls = pitfallsPick.items

  if (!headline || (!outline.length && !concepts.length)) {
    return { ok: false, error: 'parse-failed', dropped, headline, outline, concepts, emphasis, pitfalls }
  }

  return {
    ok: true,
    title: String(meta.title || o.title || '').slice(0, 60),
    duration: meta.duration || o.duration || '',
    headline,
    outline,
    concepts,
    emphasis,
    pitfalls,
    dropped,
    creative: Boolean(o.creative),
    promptVer: SUMMARY_PROMPT_VER,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

function parseSummary(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed) return { ok: false, error: 'parse-failed' }
  return normalizeSummary(parsed, opts)
}

function summaryBands(durationSec) {
  const sumDurMin = Math.round((Number(durationSec) || 0) / 60)
  let lo
  let hi
  if (sumDurMin > 60) { lo = 8; hi = 12 }
  else if (sumDurMin > 30) { lo = 6; hi = 10 }
  else if (sumDurMin > 10) { lo = 5; hi = 8 }
  else { lo = 4; hi = 7 }
  return { sumDurMin, lo, hi }
}

function buildSummaryPrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const { sumDurMin, lo, hi } = summaryBands(o.durationSec)
  const PROMPT = [
    '你在帮大学生把一节网课的逐句转写整理成「一页纸复习卡」。',
    '',
    `这份转写来自一段约 ${sumDurMin || '若干'} 分钟的视频。`,
    '',
    '要求：',
    '1. headline：通读整篇后为整份材料拟定总标题（20~40 字，要具体）；必须概括全篇主旨，不能只复述开头几句；不要「本节课介绍了……」这种空话，也不要照抄文件名；示例：「OPPO 影像产品经理访谈：拍人战略、硬件取舍与大师模式的工程演进」。',
    `2. outline：${lo}~${hi} 条知识框架主干，每条 ≤30 字，必须带时间戳；按内容实际结构划分，长视频多个独立话题分别成条。`,
    '3. concepts：2~6 个核心概念/术语；name 是术语本身，what 是「老师怎么解释它的」（≤40 字），带时间戳。',
    '4. emphasis：1~4 条老师明确强调或反复说的观点（≤36 字），带时间戳。',
    '5. pitfalls：0~3 条容易混淆/记错的地方（≤40 字）；真的没有就给空数组，不要硬凑。优先从四类找：①概念混淆（形近/近义但结论不同）②适用条件误用（公式/方法前提被忽略）③数量级与单位（换算、正负号、百分比口径）④步骤顺序（前后颠倒就错）；写清「为什么会错」，不要只写「易混淆」三个字。',
    '5b. 内容质量判据（逐条自问）：headline 单独发给没上过课的同学，他能不能知道这节课在讲什么；不能就重写。outline 每条主干连起来读是不是一条通顺的复习线索；只是并列话题清单说明缺少递进。',
    '6. 所有时间戳必须是原文里真实存在的 [mm:ss]，不要编造；找不到出处的条目直接不要写。',
    '',
    '【必须遵守的硬性约束】',
    '× 不要复述我的要求，不要写「要求分析」「任务理解」之类的段落。',
    '× 不要解释你的做法，不要写任何 JSON 之外的字。',
    '× 你的回复**第一个字符必须是 {**，最后一个字符必须是 }。',
    '',
    '最小正确样例：',
    '{"headline":"…","outline":[{"text":"…","sec":0}],"concepts":[{"name":"…","what":"…","sec":0}],"emphasis":[{"text":"…","sec":0}],"pitfalls":[]}',
    '',
    '现在直接输出这个 JSON，不要有任何前言：',
  ]
  return PROMPT.join('\n')
}

function buildSummaryRetryMessages(body) {
  return [
    { role: 'system', content: STRICT_JSON_SYSTEM },
    {
      role: 'user',
      content:
        '从下面的课程转写稿里提取复习卡内容，直接输出 JSON。\n' +
        '字段：headline、outline[{text,sec}]、concepts[{name,what,sec}]、emphasis[{text,sec}]、pitfalls[{text,sec}]。\n' +
        'outline 至少 4 条，concepts 至少 2 个，全部必须填写真实内容。\n' +
        'sec 用转写稿里真实存在的 [mm:ss] 换算成秒。\n\n' +
        '课程转写稿：\n' +
        cutBody(body, 30000),
    },
  ]
}

async function generateSummary(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const body = String(o.transcript !== undefined ? o.transcript : (o.body !== undefined ? o.body : ''))
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const mode = o.mode === 'creative' ? 'creative' : o.mode === 'offline' ? 'offline' : 'standard'
  const creative = mode === 'creative'
  const log = typeof o.log === 'function' ? o.log : null
  const fileName = o.fileName || meta.file || ''

  if (mode === 'offline') return { ok: false, error: 'offline-mode' }

  const bands = summaryBands(meta.durationSec)
  writeLog(log, 'summary', `按时长定框架数：${bands.sumDurMin}min → ${bands.lo}~${bands.hi} 条`)

  const chatFn = typeof o.chat === 'function' ? o.chat : defaultChat()
  if (!chatFn) return { ok: false, error: 'ai-failed', detail: 'AI 调用接口不可用' }

  let raw = ''
  try {
    const res = await chatFn({
      skipPersona: true, enableSearch: false,
      maxTokens: 32768,
      messages: [
        { role: 'system', content: buildSummaryPrompt({ durationSec: meta.durationSec }) },
        { role: 'user', content: cutBody(body, 60000) },
      ],
    })
    raw = coerceChatText(res)
  } catch (err) {
    const msg = errText(err)
    writeLog(log, 'summary', `模型调用失败：${msg.slice(0, 160)}`)
    return { ok: false, error: 'ai-failed', detail: msg.slice(0, 200) }
  }

  let parsed = extractJson(raw)
  if (!parsed) {
    writeLog(log, 'summary', `JSON 解析失败，原始输出前 300 字：${String(raw).slice(0, 300)}`)
    let retryRaw = ''
    let retryOk = false
    try {
      const retryRes = await chatFn({
        skipPersona: true, enableSearch: false,
        messages: buildSummaryRetryMessages(body),
      })
      retryRaw = coerceChatText(retryRes)
      retryOk = true
    } catch (err) {
      writeLog(log, 'summary', `兜底重试调用失败：${errText(err).slice(0, 160)}`)
    }
    parsed = extractJson(retryRaw)
    if (parsed) {
      writeLog(log, 'summary', '兜底重试成功')
    } else if (retryOk) {
      const s = String(retryRaw)
      writeLog(log, 'summary', `兜底重试仍失败｜长度=${s.length}｜头200：${s.slice(0, 200)}｜尾300：${s.slice(-300)}`)
    }
    if (!parsed) return { ok: false, error: 'parse-failed' }
  }

  const real = logSecondsSet(body)
  const out = normalizeSummary(parsed, { real, meta, creative })
  if (!out.ok) {
    writeLog(log, 'summary', '有效内容为 0，判定失败')
    return { ok: false, error: 'parse-failed' }
  }
  writeLog(log, 'summary', `生成完成 框架=${out.outline.length} 概念=${out.concepts.length} 强调=${out.emphasis.length} 易错=${out.pitfalls.length} 丢弃=${out.dropped} file=${fileName}`)
  return out
}

// ---------- 学习建议 ----------

function secBrief(arr) {
  if (!Array.isArray(arr)) return []
  return arr.slice(0, 6).map((it) => String(it && it.sec))
}

function normalizeAdvice(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const real = resolveReal(o)
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  const snap = makeSecSnap(real)

  const weakPick = pickSec(p.weakSpots, 5, [['point', 92], ['fix', 104]], snap)
  const pathPick = pickSec(p.reviewPath, 5, [['label', 40], ['why', 80]], snap)
  const quizPick = pickSec(p.quiz, 3, [['question', 120], ['answer', 120]], snap)

  const dropped = weakPick.dropped + pathPick.dropped + quizPick.dropped
  const weakSpots = weakPick.items
  const reviewPath = pathPick.items
  const quiz = quizPick.items
  const level = normalizeLevel(p.level)
  const levelWhy = clampText(p.levelWhy, 80)
  const nextStep = clampText(p.nextStep, 72)

  if (!weakSpots.length && !reviewPath.length && !quiz.length) {
    const rawCounts = {
      weak: Array.isArray(p.weakSpots) ? p.weakSpots.length : 0,
      path: Array.isArray(p.reviewPath) ? p.reviewPath.length : 0,
      quiz: Array.isArray(p.quiz) ? p.quiz.length : 0,
    }
    const error = rawCounts.weak + rawCounts.path + rawCounts.quiz > 0 ? 'sec-mismatch' : 'empty-content'
    return {
      ok: false,
      error,
      dropped,
      rawCounts,
      modelSecs: {
        weak: secBrief(p.weakSpots),
        path: secBrief(p.reviewPath),
        quiz: secBrief(p.quiz),
      },
      realSample: Array.from(real).slice(0, 8),
    }
  }

  return {
    ok: true,
    title: String(meta.title || o.title || '').slice(0, 60),
    duration: meta.duration || o.duration || '',
    level,
    levelWhy,
    weakSpots,
    reviewPath,
    quiz,
    nextStep,
    dropped,
    promptVer: ADVICE_PROMPT_VER,
    at: Number.isFinite(Number(o.at)) && Number(o.at) > 0 ? Number(o.at) : Date.now(),
  }
}

function parseAdvice(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed) return { ok: false, error: 'parse-failed' }
  return normalizeAdvice(parsed, opts)
}

function buildAdvicePrompt() {
  return [
    '你是一名很懂学生的助教。下面是一节网课的逐句转写，请针对「学生怎么学」给出诊断性建议。',
    '',
    '不要复述课程内容，不要写「本节讲了……」这种总结，学生已经能看导图和总结了。你要回答的是：这节课难在哪、哪里容易搞混、按什么顺序复习、怎么检验自己学会了。',
    '',
    '要求：',
    '1. level：easy / medium / hard 三档之一；levelWhy 一句话说明判断依据（≤40 字）。',
    '2. weakSpots：3~5 条易错点/易混淆点；point 说清「哪里容易错」（≤46 字），fix 说清「怎么区分/怎么记」（≤52 字）；必须带时间戳，指向老师讲这个点的位置。',
    '3. reviewPath：3~5 步复习路线，按推荐顺序排列；label 这一步做什么（≤20 字），why 为什么要这么做（≤40 字），sec 指向对应讲解位置。',
    '4. quiz：2~3 道自测题；question 问题（≤60 字），answer 参考答案（≤60 字），sec 指向原文能验证答案的位置。',
    '5. nextStep：一句话说明学完这节应该接着做什么（≤36 字）。',
    '6. 所有时间戳必须是原文真实存在的 [mm:ss]，不要编造；找不到出处的条目不要写。',
    '7. 【质量判据，逐条自问】',
    '   · level：判据落到具体特征（先修知识多不多、公式推导占比、术语密度），不要只写「内容较难」。',
    '   · weakSpots：每条必须是两类之一——①概念混淆（形近/近义但结论不同）②适用条件误用（方法/公式前提被忽略）；写不出是哪一类说明不是易错点。',
    '   · reviewPath：必须是有依赖顺序的路线，后一步依赖前一步；任意调换两步都不影响，那只是清单——重排。',
    '   · quiz：至少一道是「应用/迁移」题（给新情境让他判断），不能全是「XX 是什么」回忆题；答案必须是原文能验证的，不是你的常识。',
    '   · nextStep：要能直接执行（去做什么、看什么、练什么），不要写「继续努力」这种话。',
    '8. 【表述禁令】不出现「本节课介绍了」「本章主要讲」这类复述；不出现「你一定可以」「加油」这类情绪话；不用「我觉得」「大概」这类不确定表述。',
    '',
    '【硬性下限，不可违反】',
    '· weakSpots 至少 3 条、reviewPath 至少 3 条、quiz 至少 2 道，一个都不许空。',
    '· 即使这是一段对话/播客（两人聊天、没有板书），也必须出题：对话里的观点分歧（谁主张什么、为什么不同意）就是最好的易错点；对某个参数的取舍理由（为什么选 A 不选 B）可以出「为什么」类自测题；嘉宾对某个概念的定义澄清，可以出「他如何定义 X」。',
    '· 输出空数组会被程序判定为失败，等于这次生成白跑。请务必填满。',
    '',
    '【必须遵守的硬性约束】',
    '× 不要复述我的要求，不要写「要求分析」「任务理解」之类的段落。',
    '× 不要解释你的做法，不要写任何 JSON 之外的字。',
    '× 你的回复**第一个字符必须是 {**，最后一个字符必须是 }。',
    '',
    '最小正确样例：',
    '{"level":"medium","levelWhy":"…","weakSpots":[{"point":"…","fix":"…","sec":0}],"reviewPath":[{"label":"…","why":"…","sec":0}],"quiz":[{"question":"…","answer":"…","sec":0}],"nextStep":"…"}',
    '',
    '现在直接输出这个 JSON，不要有任何前言：',
  ].join('\n')
}

function buildAdviceRetryMessages(body) {
  return [
    { role: 'system', content: STRICT_JSON_SYSTEM },
    {
      role: 'user',
      content:
        '从下面的课程转写稿里提取学习诊断信息，直接输出 JSON。\n' +
        '字段：level(easy/medium/hard)、levelWhy、weakSpots[{point,fix,sec}]、reviewPath[{label,why,sec}]、quiz[{question,answer,sec}]、nextStep。\n' +
        'weakSpots 至少 3 条，reviewPath 至少 3 条，quiz 至少 2 道，全部必须填写真实内容。\n' +
        'sec 用转写稿里真实存在的 [mm:ss] 换算成秒。\n\n' +
        '课程转写稿：\n' +
        cutBody(body, 30000),
    },
  ]
}

async function generateAdvice(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const body = String(o.transcript !== undefined ? o.transcript : (o.body !== undefined ? o.body : ''))
  const meta = o.meta && typeof o.meta === 'object' ? o.meta : {}
  const mode = o.mode === 'creative' ? 'creative' : o.mode === 'offline' ? 'offline' : 'standard'
  const log = typeof o.log === 'function' ? o.log : null
  const fileName = o.fileName || meta.file || ''

  if (mode === 'offline') return { ok: false, error: 'offline-mode' }

  const chatFn = typeof o.chat === 'function' ? o.chat : defaultChat()
  if (!chatFn) return { ok: false, error: 'ai-failed', detail: 'AI 调用接口不可用' }

  let raw = ''
  try {
    const res = await chatFn({
      skipPersona: true, enableSearch: false,
      maxTokens: 32768,
      messages: [
        { role: 'system', content: buildAdvicePrompt() },
        { role: 'user', content: cutBody(body, 60000) },
      ],
    })
    raw = coerceChatText(res)
  } catch (err) {
    const msg = errText(err)
    writeLog(log, 'advice', `模型调用失败：${msg.slice(0, 160)}`)
    return { ok: false, error: 'ai-failed', detail: msg.slice(0, 200) }
  }

  let parsed = extractJson(raw)
  if (!parsed) {
    writeLog(log, 'advice', `JSON 解析失败，原始输出前 300 字：${String(raw).slice(0, 300)}`)
    let retryRaw = ''
    let retryOk = false
    try {
      const retryRes = await chatFn({
        skipPersona: true, enableSearch: false,
        messages: buildAdviceRetryMessages(body),
      })
      retryRaw = coerceChatText(retryRes)
      retryOk = true
    } catch (err) {
      writeLog(log, 'advice', `兜底重试调用失败：${errText(err).slice(0, 160)}`)
    }
    parsed = extractJson(retryRaw)
    if (parsed) {
      writeLog(log, 'advice', '兜底重试成功')
    } else if (retryOk) {
      const s = String(retryRaw)
      writeLog(log, 'advice', `兜底重试仍失败｜长度=${s.length}｜头200：${s.slice(0, 200)}｜尾300：${s.slice(-300)}`)
    }
    if (!parsed) return { ok: false, error: 'parse-failed' }
  }

  const real = logSecondsSet(body)
  const out = normalizeAdvice(parsed, { real, meta })
  if (!out.ok) {
    const secs = out.modelSecs || { weak: [], path: [], quiz: [] }
    const modelSecLine = [...secs.weak, ...secs.path, ...secs.quiz].join(',')
    writeLog(log, 'advice', `sec 诊断｜模型给 ${modelSecLine}｜原文真实点前8 ${(out.realSample || []).join(',')}`)
    writeLog(log, 'advice', `有效内容为 0，判定失败｜模型原始条数 ${JSON.stringify(out.rawCounts || {})}｜被出处校验丢弃 ${out.dropped || 0} 条`)
    return { ok: false, error: out.error }
  }
  writeLog(log, 'advice', `生成完成 难度=${out.level} 易错=${out.weakSpots.length} 路径=${out.reviewPath.length} 自测=${out.quiz.length} 丢弃=${out.dropped} file=${fileName}`)
  return out
}

// ---------- 自测题重出 ----------

function normalizeQuiz(parsed, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const p = parsed && typeof parsed === 'object' ? parsed : {}
  if (!Array.isArray(p.quiz)) return { ok: false, error: 'parse-failed' }
  const real = resolveReal(o)
  const snap = makeSecSnap(real)
  const n = clampQuizCount(o.count)

  const quiz = []
  let dropped = 0
  for (const it of p.quiz) {
    const question = String(it && it.question !== null && it.question !== undefined ? it.question : '')
      .trim()
      .slice(0, 120)
    const answer = String(it && it.answer !== null && it.answer !== undefined ? it.answer : '')
      .trim()
      .slice(0, 120)
    if (!question || !answer) {
      dropped++
      continue
    }
    const sec = snap(it && it.sec)
    if (sec === null) {
      dropped++
      continue
    }
    quiz.push({ question, answer, sec })
    if (quiz.length >= n) break
  }
  if (!quiz.length) return { ok: false, error: 'parse-failed', dropped }
  return { ok: true, quiz, dropped }
}

function parseQuiz(raw, opts) {
  const parsed = extractJson(raw)
  if (!parsed || !Array.isArray(parsed.quiz)) return { ok: false, error: 'parse-failed' }
  return normalizeQuiz(parsed, opts)
}

function buildQuizPrompt(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const n = clampQuizCount(o.count)
  return [
    '你在为一份课程材料出**自测题**，帮助大学生检验自己是否真的学会了。',
    '',
    '【最重要】直接输出 JSON，不要任何思考过程、前言或解释。第一个字符必须是 { 。',
    '',
    `要求：出 ${n} 道题。`,
    '· 题目必须能**在原文里找到明确答案**，不要出主观发挥题',
    '· 尽量覆盖不同分支/不同段落，不要都挤在同一处',
    '· 题型可以有变化：是什么 / 为什么 / 怎么做的取舍',
    '· 每题给 question（≤60 字）、answer（≤60 字，直接给结论）、',
    '  sec（该答案在原文中对应的秒数，必须是原文真实存在的 [mm:ss]）',
    '· **不要与之前出过的题重复**，换不同的角度和考点',
    '',
    '只输出 JSON：',
    '{"quiz":[{"question":"…","answer":"…","sec":秒数}]}',
  ].join('\n')
}

async function regenerateQuiz(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const body = String(o.transcript !== undefined ? o.transcript : (o.body !== undefined ? o.body : ''))
  const log = typeof o.log === 'function' ? o.log : null
  const count = clampQuizCount(o.count)

  const chatFn = typeof o.chat === 'function' ? o.chat : defaultChat()
  if (!chatFn) return { ok: false, error: 'AI 调用接口不可用' }

  let raw = ''
  try {
    const res = await chatFn({
      skipPersona: true, enableSearch: false,
      maxTokens: 16384,
      messages: [
        { role: 'system', content: buildQuizPrompt({ count }) },
        { role: 'user', content: cutBody(body, 60000) },
      ],
    })
    raw = coerceChatText(res)
  } catch (err) {
    return { ok: false, error: errText(err) }
  }

  const parsed = extractJson(raw)
  if (!parsed || !Array.isArray(parsed.quiz)) return { ok: false, error: 'parse-failed' }

  const real = logSecondsSet(body)
  const out = normalizeQuiz(parsed, { real, count })
  if (!out.ok) return { ok: false, error: 'parse-failed', dropped: out.dropped || 0 }

  writeLog(log, 'advice', `重新出题 ${out.quiz.length} 道（丢弃 ${out.dropped} 条无出处）`)
  return { ok: true, quiz: out.quiz, dropped: out.dropped }
}

// ---------- 033：成功提示 / 错误态与按钮文案 / 重出题入参校验 ----------

const REVIEW_STATE_ERROR_TITLE = '生成失败'
const REVIEW_RETRY_LABEL = '重新生成'
const REVIEW_FOOT_COPY = Object.freeze({
  regenSummary: '重新生成总结',
  regenAdvice: '重新生成建议',
  regening: '重新生成中…',
  regenTitle: '会重新调用一次模型（消耗额度），换取不同的一份内容',
})
const REVIEW_QUIZ_COPY = Object.freeze({
  regenButton: '重新生成题目',
  regening: '重新出题中…',
  regenTitle: '换一批新题（保留易错点与复习路线不变）',
  loadingText: 'AI 正在重新出题…',
  showAnswer: '看参考答案',
  hideAnswer: '收起答案',
  failPrefix: '重新出题失败：',
  failTtlMs: 6000,
})

function reviewSummarySuccessHint(dropped) {
  const d = Number(dropped)
  return '已生成总结' + (Number.isFinite(d) && d > 0 ? '（略过 ' + d + ' 条无出处条目）' : '')
}

function reviewAdviceSuccessHint(dropped) {
  const d = Number(dropped)
  return '已生成学习建议' + (Number.isFinite(d) && d > 0 ? '（略过 ' + d + ' 条无出处条目）' : '')
}

function validateRegenerateQuizRequest(payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (!p.file) return { ok: false, error: 'no-file' }
  return { ok: true, file: String(p.file), count: clampQuizCount(p.count) }
}

module.exports = {
  REVIEW_STATE_ERROR_TITLE,
  REVIEW_RETRY_LABEL,
  REVIEW_FOOT_COPY,
  REVIEW_QUIZ_COPY,
  reviewSummarySuccessHint,
  reviewAdviceSuccessHint,
  validateRegenerateQuizRequest,
  SUMMARY_PROMPT_VER,
  ADVICE_PROMPT_VER,
  SUMMARY_SECTIONS,
  ADVICE_SECTIONS,
  ADVICE_LEVEL_TEXT,
  REVIEW_FOOT_TIPS,
  REVIEW_LOADING_COPY,
  clampQuizCount,
  reviewLevelText,
  reviewFootTip,
  reviewDroppedNote,
  sanitizeSummaryResult,
  sanitizeAdviceResult,
  sanitizeQuizResult,
  normalizeLevel,
  pickSec,
  normalizeSummary,
  parseSummary,
  buildSummaryPrompt,
  buildSummaryRetryMessages,
  generateSummary,
  normalizeAdvice,
  parseAdvice,
  buildAdvicePrompt,
  buildAdviceRetryMessages,
  generateAdvice,
  normalizeQuiz,
  parseQuiz,
  buildQuizPrompt,
  regenerateQuiz,
}
