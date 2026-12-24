'use strict'

// B15 AI 接入 · 042 · 单次对话请求 / SSE 解析 / 兼容重试 / usage 估算
// 「调 AI」与「解析/降级」分离：本模块只做一次 chat 请求的完整纯逻辑，
// 不修改 core/ai.js（B02 领地）。deps.fetch / deps.log / deps.sleep / deps.tokenStats 均可注入，
// 可用假 SSE 流、假 HTTP 错误响应在临时目录离线自测。
// core/ai.js::chat() 落地时可直接把请求委托给本模块的 runChat()。

const fs = require('node:fs')
const router = require('./router')
const chatContext = require('./chat-context')
const providers = require('./providers')

const { clean } = router

const DEFAULT_TEMPERATURE = 0.3
// 第104轮（v1.15.6 §16）：思考预算整体 ×2（用户要求「整体调高1倍」）
const DEFAULT_MAX_TOKENS = 65536
const MAX_TIMEOUT_MS = 10 * 60 * 1000
// 第104轮补充：本地模型（Ollama / LM Studio / llama.cpp / vLLM 等 OpenAI 兼容服务）保守上限：
// 不发云端专有联网/思考参数，限制输出与上下文预算，避免超出本地模型上下文窗口
const LOCAL_MAX_TOKENS_CAP = 4096
const LOCAL_CONTEXT_LIMIT = 8000
const MAX_TOKENS_FLOOR = 4096
const LOG_MAX_BYTES = 1024 * 1024
const LOG_GENERATIONS = 3

// 模块级单值（对应设计中的 lastUsage / lastReasoning / lastSearchEvidence / lastFinishReason）
let lastUsageOut = null
let lastReasoningOut = ''
let lastSearchEvidenceOut = false
let lastFinishReasonOut = null

function getLastUsage() {
  return lastUsageOut
}

function getLastReasoning() {
  return lastReasoningOut
}

function getLastSearchEvidence() {
  return lastSearchEvidenceOut
}

function getLastFinishReason() {
  return lastFinishReasonOut
}

// 统一截断终态判据（与 core/expert.js readChatMeta 对齐）：length 与 max_tokens 均视为被截断
const TRUNCATED_FINISH_REASONS = new Set(['length', 'max_tokens'])
function isTruncatedFinishReason(reason) {
  return typeof reason === 'string' && TRUNCATED_FINISH_REASONS.has(reason)
}

function getLastMeta() {
  return { finishReason: lastFinishReasonOut, truncated: isTruncatedFinishReason(lastFinishReasonOut) }
}

// ---------- §3.5 stripSearchTags ----------

function stripSearchTags(input) {
  let s = String(input === undefined || input === null ? '' : input)
  // ① 删完整 <search …>…</search>（跨行、忽略大小写）
  s = s.replace(/<\s*search\b[^>]*>[\s\S]*?<\s*\/\s*search\s*>/gi, '')
  // ② 删孤立 <query …>…</query>
  s = s.replace(/<\s*query\b[^>]*>[\s\S]*?<\s*\/\s*query\s*>/gi, '')
  // ③ 删残留单个 <search|query> 开/闭/自闭合标签
  s = s.replace(/<\s*\/?\s*(?:search|query)\b[^>]*\/?>/gi, '')
  // ④ 压缩多余空行
  s = s.replace(/\n{3,}/g, '\n\n')
  // ⑤ trim
  return s.trim()
}

// ---------- §3.3 请求体构造 ----------

function detectImageInMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (const m of list) {
    if (!m || !Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (part && (part.type === 'image_url' || part.type === 'image')) return true
    }
  }
  return false
}

function validReasoningEffort(value) {
  const raw = clean(value).toLowerCase()
  return ['none', 'low', 'medium', 'high', 'max'].includes(raw) ? raw : ''
}

// Token 分桶（对齐原版）：显式 tokenKind（三视图 outline/summary/advice、expert 等）优先；
// 否则 coursePrompt 真值归 course，其余普通问答归 web（兼容旧口径）
const KNOWN_TOKEN_KINDS = ['ask', 'outline', 'summary', 'advice', 'web-ask', 'ocr', 'proofread', 'expert']
function resolveTokenKind(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const explicit = clean(o.tokenKind || d.tokenKind || '').toLowerCase()
  if (explicit) return explicit
  if (o.coursePrompt) return 'course'
  const task = clean(o.task || '').toLowerCase()
  if (task && KNOWN_TOKEN_KINDS.includes(task)) return task
  return 'web'
}

function buildRequestBody(opts) {
  const p = opts && typeof opts === 'object' ? opts : {}
  const messages = Array.isArray(p.messages) ? p.messages : []
  const modelName = clean(p.model) || router.DEFAULT_MODEL
  const local = p.local === true

  const body = {
    model: modelName,
    messages,
    stream: true,
  }
  const t = Number(p.temperature)
  body.temperature = Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : DEFAULT_TEMPERATURE
  // 本地模型：enable_search 是云端（DashScope）专有参数，本地服务不认，联网由应用端检索负责，不下发
  if (p.enableSearch && !local) body.enable_search = true
  body.max_tokens = Number(p.maxTokens) > 0 ? Math.round(Number(p.maxTokens)) : DEFAULT_MAX_TOKENS

  const eff = validReasoningEffort(p.reasoningEffort)
  const hasImage = detectImageInMessages(messages)
  if (!local) {
    if (eff) {
      if (eff === 'none') {
        body.enable_thinking = false
        body.reasoning_effort = 'none'
      } else {
        // 显式档位：只发 reasoning_effort，不发 enable_thinking（兼容只接受 true 的模型）
        body.reasoning_effort = eff
      }
    } else {
      // 与原版对齐：不按模型强制关思考；仅显式 enableThinking:false 或带图时关。
      // enableThinking:true 表示「不强制关闭」，不额外发 enable_thinking:true（原版同样只在不思考时发 false）
      const finalNoThink = p.enableThinking === false || hasImage
      if (finalNoThink) {
        body.enable_thinking = false
        body.reasoning_effort = 'none'
      }
    }
  }
  // 本地模型：输出上限收到保守值（本地小模型上下文常为 4k~8k，发 32k/64k 会直接超限或长时间占满）
  if (local && body.max_tokens > LOCAL_MAX_TOKENS_CAP) body.max_tokens = LOCAL_MAX_TOKENS_CAP
  // 模型参数适配：kimi-k3 去 temperature/top_p、glm-5 去 enable_thinking、max_tokens 下限 1024
  return providers.adaptChatBody(body)
}

// ---------- §3.5 usage 估算 ----------

function estimateTokensEst(text) {
  const s = String(text === undefined || text === null ? '' : text)
  let han = 0
  let total = 0
  for (const ch of s) {
    total++
    const cp = ch.codePointAt(0)
    if (cp >= 0x4e00 && cp <= 0x9fff) han++
  }
  return Math.round(han + Math.max(0, total - han) / 4)
}

function estimatePromptTokens(messages) {
  let sum = 0
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m) continue
    if (typeof m.content === 'string') {
      sum += estimateTokensEst(m.content)
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part.text === 'string') sum += estimateTokensEst(part.text)
      }
    }
  }
  return sum
}

function hasOwn(obj, key) {
  return obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
}

function usageFromSSE(input) {
  const p = input && typeof input === 'object' ? input : {}
  const sseUsage = p.sseUsage && typeof p.sseUsage === 'object' ? p.sseUsage : {}
  const full = String(p.full === undefined || p.full === null ? '' : p.full)
  const messages = Array.isArray(p.messages) ? p.messages : []
  const out = {
    promptTokens: Number(sseUsage.prompt_tokens) || 0,
    completionTokens: Number(sseUsage.completion_tokens) || 0,
    totalTokens: Number(sseUsage.total_tokens) || 0,
    estimated: !Number(sseUsage.total_tokens),
    cachedTokens: 0,
    cachedSupported: false,
    reasoningTokens: 0,
    tps: 0,
  }

  // 缓存命中：prompt_tokens_details.cached_tokens → prompt_cache_hit_tokens → cached_tokens
  const ptd = sseUsage.prompt_tokens_details
  if (ptd && typeof ptd === 'object' && hasOwn(ptd, 'cached_tokens')) {
    out.cachedTokens = Number(ptd.cached_tokens) || 0
    out.cachedSupported = true
  } else if (hasOwn(sseUsage, 'prompt_cache_hit_tokens')) {
    out.cachedTokens = Number(sseUsage.prompt_cache_hit_tokens) || 0
    out.cachedSupported = true
  } else if (hasOwn(sseUsage, 'cached_tokens')) {
    out.cachedTokens = Number(sseUsage.cached_tokens) || 0
    out.cachedSupported = true
  }

  // 推理 token
  const ctd = sseUsage.completion_tokens_details
  if (ctd && typeof ctd === 'object') {
    out.reasoningTokens = Number(ctd.reasoning_tokens) || 0
  }

  // 服务端没给 total_tokens（缺失/0）→ 估算（只算正文，不含思考）
  if (!out.totalTokens) {
    out.estimated = true
    out.promptTokens = estimatePromptTokens(messages)
    out.completionTokens = estimateTokensEst(full)
    out.totalTokens = out.promptTokens + out.completionTokens
  }
  return out
}

// ---------- §3.5 SSE 流解析 ----------

async function consumeSSEStream(res, options) {
  const opt = options && typeof options === 'object' ? options : {}
  const onDelta = typeof opt.onDelta === 'function' ? opt.onDelta : null
  const state = {
    full: '',
    answerOnly: '',
    reasoningOnly: '',
    sseUsage: {},
    sawReasoning: false,
    sawSearchTag: false,
    finishReason: null,
  }
  let buf = ''

  function processFrameChunk(chunk) {
    for (const line of String(chunk).split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const data = t.slice(5).trim()
      if (data === '[DONE]') continue
      let j
      try {
        j = JSON.parse(data)
      } catch {
        continue // 不完整/坏帧跳过
      }
      if (j && j.usage) state.sseUsage = j.usage
      const c0 = j && j.choices && j.choices[0]
      if (c0 && c0.finish_reason !== undefined && c0.finish_reason !== null && c0.finish_reason !== '') {
        state.finishReason = String(c0.finish_reason)
      }
      const d0 = c0 && c0.delta ? c0.delta : {}
      if (d0.reasoning_content) {
        const rc = String(d0.reasoning_content)
        state.reasoningOnly += rc
        state.sawReasoning = true
        if (onDelta) onDelta(rc, 'reasoning')
      }
      if (d0.content) {
        const content = String(d0.content)
        if (!state.sawSearchTag && /<\s*\/?\s*(search|query)\b/i.test(content)) state.sawSearchTag = true
        state.full += content
        state.answerOnly += content
        if (onDelta) onDelta(stripSearchTags(content), 'content')
      }
    }
  }

  function pushText(text) {
    if (!text) return
    buf += text
    buf = buf.replace(/\r\n/g, '\n')
    let idx
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      processFrameChunk(chunk)
    }
  }

  const body = res && res.body
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader()
    const decoder = new TextDecoder('utf-8')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      pushText(decoder.decode(value, { stream: true }))
    }
    pushText(decoder.decode())
  } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const decoder = new TextDecoder('utf-8')
    for await (const value of body) {
      if (typeof value === 'string') pushText(value)
      else pushText(decoder.decode(value, { stream: true }))
    }
    pushText(decoder.decode())
  } else if (res && typeof res.text === 'function') {
    pushText(await res.text())
  }
  if (buf.trim()) processFrameChunk(buf)
  return state
}

// ---------- 默认依赖 ----------

function defaultReadSettings() {
  try {
    const mod = require('./settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function defaultResolveKey(settings) {
  return router.resolveKey(settings)
}

// 统一日志落盘（T27）：<DATA_DIR>/app.log，1MB × 3 代轮转（app.log → .1 → .2 → .3 → 丢弃）；
// 前缀按文本自带的 [ai:chat] / [ai:retry] / [ai:warn] 归类，不再使用裸 [ai]。
function defaultLog(text) {
  try {
    const paths = require('./paths')
    const file = paths.getAppLogPath()
    fs.mkdirSync(paths.getDataDir(), { recursive: true })
    const raw = text === undefined || text === null ? '' : String(text)
    const m = raw.match(/^\[(ai:[a-z0-9_-]+)\]\s*([\s\S]*)$/i)
    const moduleName = m ? m[1] : 'ai:chat'
    const body = m ? m[2] : raw
    const line = `[${new Date().toISOString()}] [${moduleName}] ${body}\n`
    let size = 0
    try { size = fs.statSync(file).size } catch {}
    if (size + Buffer.byteLength(line, 'utf8') > LOG_MAX_BYTES) {
      for (let i = LOG_GENERATIONS; i >= 1; i--) {
        const src = i === 1 ? file : `${file}.${i - 1}`
        const dst = `${file}.${i}`
        try {
          if (fs.existsSync(src)) {
            try { fs.rmSync(dst, { force: true }) } catch {}
            fs.renameSync(src, dst)
          }
        } catch {}
      }
    }
    fs.appendFileSync(file, line, 'utf8')
  } catch {}
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)))
}

function makeAbortError() {
  const err = new Error('AbortError: 用户已停止生成')
  err.name = 'AbortError'
  return err
}

function makeTimeoutSignal(external, timeoutMs, deps) {
  if (deps && typeof deps.makeSignal === 'function') {
    try { return deps.makeSignal(external, timeoutMs) } catch {}
  }
  const AS = (deps && deps.AbortSignal) || (typeof AbortSignal !== 'undefined' ? AbortSignal : null)
  if (!AS || typeof AS.timeout !== 'function') return external || undefined
  const timer = AS.timeout(timeoutMs)
  if (!external) return timer
  if (typeof AS.any === 'function') {
    try { return AS.any([external, timer]) } catch {}
  }
  return external
}

async function cloneResponseText(res) {
  try {
    if (res && typeof res.clone === 'function') {
      const c = res.clone()
      if (c && typeof c.text === 'function') return String(await c.text())
    }
  } catch {}
  try {
    if (res && typeof res.text === 'function') return String(await res.text())
  } catch {}
  return ''
}

async function readResponseText(res) {
  try {
    if (res && typeof res.text === 'function') return String(await res.text())
  } catch {}
  return ''
}

function isResponseOk(res) {
  if (!res) return false
  if (typeof res.ok === 'boolean') return res.ok
  const status = Number(res.status) || 0
  return status >= 200 && status < 300
}

// ---------- §3.3~§3.5 runChat：一次完整 chat 请求（不依赖 core/ai.js） ----------

async function runChat(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  // 每次 chat 开始重置模块级终态，避免上一次请求的 finish_reason / reasoning / usage 残留
  lastUsageOut = null
  lastReasoningOut = ''
  lastSearchEvidenceOut = false
  lastFinishReasonOut = null
  const readSettings = typeof d.readSettings === 'function' ? d.readSettings : defaultReadSettings
  let settings = {}
  try { settings = readSettings() || {} } catch { settings = {} }

  const resolveKey = typeof d.resolveKey === 'function' ? d.resolveKey : defaultResolveKey
  const base = clean(settings.baseUrl || router.DEFAULT_BASE_URL).replace(/\/+$/, '')
  const localBase = router.isLocalBaseUrl(base)
  let key = ''
  try { key = clean(resolveKey(settings)) } catch { key = '' }
  // 本地模型（回环/私网）允许不填 Key：自动使用占位 Key；云端仍必须配置真实 Key
  if (!key && localBase) key = router.LOCAL_KEY_PLACEHOLDER
  if (!key) throw new Error('未配置模型 API Key，请在左下角「设置」中填写')

  const modelName = clean(o.model || router.resolveChatModels(settings).primary || router.DEFAULT_MODEL) || router.DEFAULT_MODEL

  const buildCtx = typeof d.buildContext === 'function' ? d.buildContext : chatContext.buildContext
  let contextMessages = buildCtx(Array.isArray(o.messages) ? o.messages : [], settings, {
    coursePrompt: o.coursePrompt,
    skipPersona: o.skipPersona,
  })
  // 消费 model:capacity 探测并缓存的真实上下文容量：超出容量才裁剪（未探测到缓存时保持原行为，不回退硬编码 128000 误裁）
  let capOk = false
  try {
    const cap = providers.peekModelCapacity(base, modelName)
    const capLimit = cap && cap.ok ? (Number(cap.maxInput) || Number(cap.contextWindow) || 0) : 0
    if (capLimit > 0) {
      capOk = true
      const fitted = router.fitMessagesToContext(contextMessages, { limitTokens: capLimit })
      if (fitted && fitted.trimmed) {
        contextMessages = fitted.messages
        const logFn = typeof d.log === 'function' ? d.log : defaultLog
        logFn(`[ai:context] 按模型容量 ${capLimit} 裁剪上下文（${fitted.messages.length} 条，source=${cap.source || '-'}）`)
      }
    }
  } catch {}
  // 本地模型：未探测到容量缓存时按保守上下文上限裁剪，避免长 prompt（网页正文/日志/导图）直接超出本地模型上下文报错
  if (localBase && !capOk) {
    try {
      const fittedLocal = router.fitMessagesToContext(contextMessages, { limitTokens: LOCAL_CONTEXT_LIMIT })
      if (fittedLocal && fittedLocal.trimmed) {
        contextMessages = fittedLocal.messages
        const logFn = typeof d.log === 'function' ? d.log : defaultLog
        logFn(`[ai:context] 本地模型按保守上下文 ${LOCAL_CONTEXT_LIMIT} 裁剪（${fittedLocal.messages.length} 条）`)
      }
    } catch {}
  }

  const body = buildRequestBody({
    messages: contextMessages,
    model: modelName,
    enableSearch: o.enableSearch,
    maxTokens: o.maxTokens,
    enableThinking: o.enableThinking,
    reasoningEffort: o.reasoningEffort,
    temperature: o.temperature,
    local: localBase,
  })

  const fetchImpl = typeof d.fetch === 'function' ? d.fetch : (typeof fetch === 'function' ? fetch : null)
  if (!fetchImpl) throw new Error('当前运行环境没有 fetch')
  const log = typeof d.log === 'function' ? d.log : defaultLog
  const sleep = typeof d.sleep === 'function' ? d.sleep : defaultSleep
  const timeoutMs = Number(d.timeoutMs) > 0 ? Number(d.timeoutMs) : MAX_TIMEOUT_MS
  const dropped = { temperature: false, params: [] }

  let res = null
  let last400Text = ''
  const url = `${base}/chat/completions`

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (o.signal && o.signal.aborted) throw makeAbortError()
    const sig = makeTimeoutSignal(o.signal, timeoutMs, d)
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: sig,
      })
    } catch (e) {
      if (o.signal && o.signal.aborted) throw makeAbortError()
      const msg = router.describeFetchError(e, { timeoutLabel: '请求超时（10 分钟）' })
      log(`[ai:chat] 失败：${msg.slice(0, 160)}`)
      const fe = new Error(msg)
      if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) fe.name = e.name
      throw fe
    }

    if (isResponseOk(res)) break

    const status = Number(res && res.status) || 0
    if (status === 400) {
      const errText = await cloneResponseText(res)
      last400Text = errText

      // ① max_tokens 超上限：减半，最低 4096
      if (/max_tokens|max_completion_tokens|maximum.*(?:output|token)|exceeds.*limit/i.test(errText) && Number(body.max_tokens) > MAX_TOKENS_FLOOR) {
        body.max_tokens = Math.max(MAX_TOKENS_FLOOR, Math.floor(Number(body.max_tokens) / 2))
        log(`[ai:retry] max_tokens 超模型上限，降到 ${body.max_tokens} 重试`)
        continue
      }
      // ② 不支持 temperature：剥离
      if (/temperature/i.test(errText) && /not supported|unsupported|invalid/i.test(errText) && !dropped.temperature) {
        delete body.temperature
        dropped.temperature = true
        log('[ai:retry] 该模型不支持 temperature，已剥离重试')
        continue
      }
      // ③ 不支持推理参数：第一次剥 reasoning_effort，第二次剥 enable_thinking
      if (/reasoning_effort|enable_thinking|thinking_budget|top_p|presence_penalty|frequency_penalty/i.test(errText) && dropped.params.length < 4) {
        let nextParam = ''
        if (dropped.params.length === 0) nextParam = 'reasoning_effort'
        else if (dropped.params.length === 1) nextParam = 'enable_thinking'
        if (nextParam) {
          delete body[nextParam]
          dropped.params.push(nextParam)
          continue
        }
      }
      // ④ 用户中止再判（不走审核重试）
      if (o.signal && o.signal.aborted) throw makeAbortError()
      // ⑤ 内容审核拦截：最多重试到第 3 次，间隔 400ms / 900ms
      if (/data_inspection_failed|Inappropriate content/i.test(errText) && attempt !== 3) {
        log(`[ai:retry] 内容审核拦截，第 ${attempt} 次重试`)
        await sleep(attempt === 1 ? 400 : 900)
        continue
      }
      break
    }
    if (o.signal && o.signal.aborted) throw makeAbortError()
    break
  }

  if (!isResponseOk(res)) {
    const status = Number(res && res.status) || 0
    let detail = last400Text
    if (!detail && res) detail = await readResponseText(res)
    const msg = router.describeHttpError({
      status,
      detail: String(detail || '').slice(0, 400),
      baseUrl: base,
      model: modelName,
    })
    log(`[ai:chat] 失败：${msg.slice(0, 160)}`)
    throw new Error(msg)
  }

  // §3.5 SSE 解析
  const out = await consumeSSEStream(res, { onDelta: o.onDelta })
  const usageOut = usageFromSSE({ sseUsage: out.sseUsage, full: out.full, messages: contextMessages })

  lastUsageOut = usageOut
  lastReasoningOut = out.reasoningOnly
  lastSearchEvidenceOut = out.sawSearchTag
  lastFinishReasonOut = out.finishReason || null

  // 今日累计埋点：仅成功流结束后调用一次（显式 tokenKind 优先；否则 coursePrompt→course，其余→web）
  try {
    const stats = d.tokenStats || require('./token-stats')
    if (stats && typeof stats.add === 'function') {
      stats.add(resolveTokenKind(o, d), usageOut.totalTokens)
    }
  } catch {}

  // 收尾判空（顺序重要）
  if (out.sawReasoning && !out.answerOnly.trim()) {
    log(`[ai:warn] 推理模型只产出思考、没有正文（思考=${out.reasoningOnly.length} 字）。通常是 max_tokens 被思考过程耗尽，建议调大上限或换非推理模型`)
  }
  if (!out.full.trim()) {
    if (out.sawReasoning) {
      throw new Error('模型这次只输出了思考过程，没有留下正文 —— token 预算被思考耗尽了，这不是额度不够、也不是配置错误。\n解决办法：到「设置 → API 设置」把主模型换成非推理模型（如 qwen-vl 系列），或把模型换成思考更短的版本。')
    }
    log('[ai:chat] 失败：模型没有返回任何内容（连思考过程也没有）')
    throw new Error('模型没有返回任何内容（连思考过程也没有）。这通常意味着模型名写错、API Key 无效，或服务端当时不可用。请到「设置 → API 设置」确认模型名与 Key。')
  }
  const cleanedFull = stripSearchTags(out.full)
  if (!cleanedFull.trim()) {
    log(`[ai:warn] 模型只返回了搜索过程、没有正文（原始 ${out.full.length} 字），清洗后为空`)
    throw new Error(`模型这次只返回了联网搜索过程，没有写出答案正文（原始输出 ${out.full.length} 字全是检索标签）。\n这不是额度问题，也不是配置错误。常见于：问题太宽泛导致模型一直检索、或搜完没来得及总结。\n建议：把问题问得更具体一点（例如指明题号/关键词）再试一次。`)
  }
  return cleanedFull
}

module.exports = {
  DEFAULT_TEMPERATURE,
  DEFAULT_MAX_TOKENS,
  defaultLog,
  resolveTokenKind,
  KNOWN_TOKEN_KINDS,
  MAX_TIMEOUT_MS,
  LOCAL_MAX_TOKENS_CAP,
  LOCAL_CONTEXT_LIMIT,
  stripSearchTags,
  detectImageInMessages,
  validReasoningEffort,
  buildRequestBody,
  estimateTokensEst,
  estimatePromptTokens,
  usageFromSSE,
  consumeSSEStream,
  runChat,
  getLastUsage,
  getLastReasoning,
  getLastSearchEvidence,
  getLastFinishReason,
  getLastMeta,
  isTruncatedFinishReason,
  TRUNCATED_FINISH_REASONS,
}
