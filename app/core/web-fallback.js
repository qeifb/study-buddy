'use strict'

// 应用侧联网兜底（核心层）：模型自搜无证据时，用应用检索补答/追加原文。
// 从 ipc/ai.js 下沉到 core/，避免 core/ai.js → ipc/ai.js 的反向依赖。

const websearch = require('./websearch')
const abortUtils = require('./abort-utils')
const chatFlow = require('./chat-flow')

function questionNeedsWeb(question) {
  if (question === undefined || question === null) return true
  try {
    if (typeof chatFlow.isInformationQuestion === 'function') return chatFlow.isInformationQuestion(question)
  } catch {}
  return String(question).trim().length > 0
}

const NO_EVIDENCE_WARNING =
  '——\n⚠️ 需要你自己核对：这一轮没有收到可验证的联网检索结果。涉及人名、日期、奖项、数字这类事实，请以官方来源为准。'

const CLAIMS_WEB_RE = /以下来自联网搜索|来自联网搜索|联网搜索到的|搜索结果显示|检索结果显示|我查到的资料|查到的资料显示|网上资料(显示|表明)|据公开报道|根据(网上|网络|检索)/

function claimsWeb(text) {
  return CLAIMS_WEB_RE.test(String(text === undefined || text === null ? '' : text))
}

function shouldUseWebFallback(input) {
  const p = input && typeof input === 'object' ? input : {}
  if (!(Boolean(p.webSearch) && !p.modelSearched && !p.injectedReal && !p.img)) return false
  // 闲聊/问候/身份与能力询问不是信息需求：即使传入也不联网检索
  if (!questionNeedsWeb(p.question)) return false
  return true
}

function buildFallbackAnswerMessages(question, context) {
  return [
    {
      role: 'system',
      content: '你是「学伴答疑」的学习助手。下面给你的是刚刚应用联网检索到的网页结果，请先自检：这些结果和用户原问题真的相关吗？不相关就忽略它们，直接说没查到可靠信息，再用自己的话简洁回答，不要把无关结果硬套到问题上。要求：①回答必须紧扣原问题，能用自己的话总结就用自己的话，不要大段照抄检索结果；②不要介绍检索结果里的其他产品/助手，也不要把它们当成你自己；③涉及人名/日期/数字时逐字使用检索结果里的原文；④检索结果里没有的不要编，直接说没查到；⑤不要附加检索引擎名称、模型联网能力或「本条答案依据…」之类说明。',
    },
    {
      role: 'user',
      content: `【检索结果】\n${String(context === undefined || context === null ? '' : context).slice(0, 8000)}\n\n【用户问题】\n${String(question === undefined || question === null ? '' : question)}`,
    },
  ]
}

// 来源信息由界面来源条统一展示，正文不再追加引擎名/模型能力等多余脚注
function buildFallbackFootnote() {
  return ''
}

function sanitizeBriefText(input, maxLen) {
  let s = String(input === undefined || input === null ? '' : input)
  s = s.replace(/https?:\/\/[^\s)）\]】,，。]+/gi, '')
  s = s.replace(/\|+/g, ' ')
  s = s.replace(/[#*`>_~]+/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  const cap = Number(maxLen) > 0 ? Number(maxLen) : 80
  if (s.length > cap) s = s.slice(0, cap - 1).trimEnd() + '…'
  return s
}

// 把检索上下文整理成简洁列表（标题 + 短摘要）；绝不原样输出原始上下文/表格管道符/长 URL
function extractFallbackBriefItems(context, sources) {
  const items = []
  const ctx = String(context === undefined || context === null ? '' : context)
  for (const rawLine of ctx.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ')
    const m = line.match(/^\s*(\d{1,2})\.\s*(.+)$/)
    if (m) {
      const title = sanitizeBriefText(m[2], 74)
      if (title) items.push({ title, snippet: '' })
      continue
    }
    if (/^\s{1,}\S/.test(line) && items.length) {
      const sn = sanitizeBriefText(line, 90)
      if (sn && !/^（以上/.test(sn) && !/^【/.test(sn) && !items[items.length - 1].snippet) items[items.length - 1].snippet = sn
    }
  }
  if (!items.length && Array.isArray(sources)) {
    for (const s of sources) {
      if (!s || typeof s !== 'object') continue
      const title = sanitizeBriefText(s.title || '', 74)
      if (title) items.push({ title, snippet: '' })
    }
  }
  const seen = new Set()
  const out = []
  for (const it of items) {
    const k = it.title.toLowerCase()
    if (!it.title || seen.has(k)) continue
    seen.add(k)
    out.push(it)
    if (out.length >= 5) break
  }
  return out
}

function buildFallbackAppendix(context, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const items = extractFallbackBriefItems(context, o.sources)
  if (!items.length) {
    return '\n\n——\n应用代搜到了资料，但这次没能整理成答案，请稍后重试。'
  }
  const lines = items.map((it, i) => `${i + 1}. ${it.title}${it.snippet ? ` — ${it.snippet}` : ''}`)
  return `\n\n——\n应用代搜到了以下资料，但这次没能整理成完整答案，先列出来源摘要供你参考：\n${lines.join('\n')}\n\n（以上为应用联网检索到的来源摘要，供核对。）`
}

function errorMsg(err) {
  if (!err) return 'unknown'
  return String(err.message || err).slice(0, 200)
}

// 中止判据统一收敛到 core/abort-utils.js：只有真实信号中止或本应用中止哨兵才算用户取消，
// 上游超时/网络层抛出的 AbortError（信号未中止）按普通过错处理，照常追加无证据告警。

async function runWebFallback(input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const webSearch = Boolean(p.webSearch)
  const modelSearched = Boolean(p.modelSearched)
  const img = Boolean(p.img)
  const signal = d.signal || p.signal || null
  let injectedReal = Boolean(p.injectedReal)
  let reply = String(p.initialReply === undefined || p.initialReply === null ? '' : p.initialReply)
  let searchEvidenced = Boolean(webSearch && (injectedReal || modelSearched))
  let usedFallback = false
  let fallbackMode = 'none'
  let engine = ''
  let tried = []
  let error = ''
  let warningAdded = false
  let reanswerError = ''
  let sources = []
  let via = ''
  let itemCount = 0

  if (shouldUseWebFallback({ webSearch, modelSearched, injectedReal, img, question: p.question })) {
    const retrieveFn = typeof d.retrieve === 'function' ? d.retrieve : websearch.retrieve
    let fb = null
    try {
      const q = String(p.question === undefined || p.question === null ? '' : p.question)
      fb = await abortUtils.awaitWithAbort(retrieveFn(q, { signal }), signal)
    } catch (e) {
      if (abortUtils.isUserAbort(e, signal)) throw e
      error = errorMsg(e)
    }
    if (abortUtils.isSignalAborted(signal)) throw abortUtils.abortError()
    if (fb && fb.ok) {
      injectedReal = true
      engine = fb.engine || fb.via || '检索'
      via = String(fb.via || '')
      itemCount = Number(fb.itemCount) > 0 ? Number(fb.itemCount) : 0
      tried = Array.isArray(fb.tried) ? fb.tried.slice() : []
      sources = Array.isArray(fb.sources) ? fb.sources.slice() : []
      let answered = false
      try {
        const fbChatOpts = {
          messages: buildFallbackAnswerMessages(p.question, fb.context),
          maxTokens: 3000,
          coursePrompt: false,
          skipPersona: true,
          enableSearch: false,
          enableThinking: false,
          temperature: 0.3,
        }
        if (p.tokenKind) fbChatOpts.tokenKind = String(p.tokenKind)
        let ans = null
        if (typeof d.chatWithFallback === 'function') ans = await d.chatWithFallback(fbChatOpts)
        else if (typeof d.chat === 'function') ans = await d.chat(fbChatOpts)
        if (ans && typeof ans === 'object') {
          if (ans.aborted === true) throw abortUtils.abortError()
          if (ans.ok === false) throw new Error(String(ans.error || ans.message || 'chat-failed'))
        }
        const t2 = extractAnswerText(ans)
        if (t2.length >= 20) {
          reply = t2
          answered = true
          fallbackMode = 'reanswer'
        }
      } catch (e) {
        if (abortUtils.isUserAbort(e, signal)) throw e
        reanswerError = errorMsg(e)
        if (typeof d.log === 'function') { try { d.log(`[ai:chat] 联网兜底补答(reanswer)失败：${reanswerError}`) } catch {} }
      }
      if (!answered) {
        // 绝不原样贴出原始检索上下文：只给整理后的简洁来源摘要/人话说明
        reply = String(reply || '') + buildFallbackAppendix(fb.context, { sources, engine })
        fallbackMode = 'append'
      }
      usedFallback = true
      searchEvidenced = true
    } else {
      if (!error && fb && fb.error) error = String(fb.error)
      if (Array.isArray(fb && fb.tried)) tried = fb.tried.slice()
    }
  }

  if (webSearch && claimsWeb(reply) && !searchEvidenced) {
    reply += NO_EVIDENCE_WARNING
    warningAdded = true
  }

  return {
    reply,
    searchEvidenced,
    usedFallback,
    fallbackMode,
    engine,
    via,
    itemCount,
    tried,
    error,
    reanswerError,
    warningAdded,
    sources,
  }
}

function extractAnswerText(ans) {
  if (ans === undefined || ans === null) return ''
  if (typeof ans === 'string') return ans.trim()
  if (typeof ans !== 'object') return String(ans).trim()
  const pick = ans.reply !== undefined ? ans.reply
    : ans.content !== undefined ? ans.content
      : ans.text !== undefined ? ans.text
        : ans.message !== undefined ? ans.message : ''
  return String(pick === undefined || pick === null ? '' : pick).trim()
}

module.exports = {
  NO_EVIDENCE_WARNING,
  CLAIMS_WEB_RE,
  claimsWeb,
  isUserAbort: abortUtils.isUserAbort,
  shouldUseWebFallback,
  questionNeedsWeb,
  extractFallbackBriefItems,
  extractAnswerText,
  buildFallbackAnswerMessages,
  buildFallbackFootnote,
  buildFallbackAppendix,
  runWebFallback,
}
