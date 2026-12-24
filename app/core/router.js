'use strict'

// B15 AI 接入 · 模型路由 / 失败切换 / 错误中文化 / 上下文超限处理
// 纯逻辑模块：不依赖 Electron，不引入第三方库，不直接读写磁盘。
// core/ai.js 与 ipc/ai.js 均可 require 本模块；测试可注入 chat / readSettings。

const DEFAULT_MODEL = 'qwen-plus'
const DEFAULT_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const MIN_MAX_TOKENS = 4096
const DEFAULT_CONTEXT_LIMIT = 128000
const SYSTEM_TRUNCATE_MARK = '\n\n…（上下文过长，以上为前段内容，其余已截断）'

function clean(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

// 第104轮补充：本地模型（Ollama / LM Studio / llama.cpp / vLLM 等 OpenAI 兼容服务）识别与占位 Key。
// 本地服务通常不校验 API Key，但应用多处要求 Key 非空；对回环/私网地址自动使用占位 Key。
const LOCAL_KEY_PLACEHOLDER = 'local'

function isLocalBaseUrl(baseUrl) {
  const raw = clean(baseUrl)
  if (!raw) return false
  let host = ''
  try { host = new URL(raw).hostname.toLowerCase() } catch {
    const m = /^https?:\/\/([^/:?#]+)/i.exec(raw)
    host = (m && m[1] ? m[1] : '').toLowerCase()
  }
  if (!host) return false
  if (host === 'localhost' || host === '0.0.0.0' || host === 'host.docker.internal') return true
  if (host === '::1' || host === '[::1]' || host.endsWith('.localhost')) return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  return false
}

function defaultReadSettings() {
  try {
    const mod = require('./settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function resolveKey(sIn) {
  const s = sIn && typeof sIn === 'object' ? sIn : defaultReadSettings()
  const fromSettings = clean(s.apiKey)
  if (fromSettings) return fromSettings
  const envKey = clean(process.env.DEEPSEEK_API_KEY)
  if (envKey) return envKey
  // 本地模型（回环/私网地址）：未填 Key 时返回占位 Key，使本地免 Key 可用
  if (isLocalBaseUrl(s.baseUrl)) return LOCAL_KEY_PLACEHOLDER
  return ''
}

function hasKey(sIn) {
  return Boolean(resolveKey(sIn))
}

// §3.2.1 对话三槽的唯一真源（第103轮：单模型形态，只认 model / model2 / model3）
function resolveChatModels(sIn) {
  const s = sIn && typeof sIn === 'object' ? sIn : {}
  const primary = clean(s.model) || DEFAULT_MODEL
  const model2 = clean(s.model2)
  const model3 = clean(s.model3)
  return { primary, model2, model3 }
}

// 第103轮：不再有独立的高级识图模型，识图沿用主模型 + 应用内置识图引擎
function resolveVisionModelName() {
  return ''
}

function resolveVisionConfig(sIn, keyIn) {
  const s = sIn && typeof sIn === 'object' ? sIn : defaultReadSettings()
  const model = clean(resolveChatModels(s).primary || s.model || DEFAULT_MODEL)
  const baseUrl = clean(s.baseUrl || DEFAULT_BASE_URL)
  const apiKey = keyIn !== undefined ? clean(keyIn) : resolveKey(s)
  return { model, baseUrl, apiKey }
}

// 降级候选去重：去掉空值、与主力同名、以及彼此重复的模型（大小写不敏感）
function dedupeFallbacks(primary, list) {
  const out = []
  const seen = new Set()
  const p = clean(primary).toLowerCase()
  if (p) seen.add(p)
  for (const item of Array.isArray(list) ? list : []) {
    const name = clean(item)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name)
  }
  return out
}

// 按任务选模型：第103轮统一走主模型 + 备用降级链（vision 同样沿用三槽）
function pickModelForTask(task, sIn) {
  const s = sIn && typeof sIn === 'object' ? sIn : defaultReadSettings()
  const t = clean(task).toLowerCase() || 'chat'
  const cm = resolveChatModels(s)
  const isVision = t === 'vision' || t === 'image' || t === 'ocr' || t === '识图'
  return {
    task: isVision ? 'vision' : t,
    model: cm.primary,
    fallbacks: dedupeFallbacks(cm.primary, [cm.model2, cm.model3]),
    source: isVision ? 'chat.primary' : 'model',
  }
}

function errorRawText(err) {
  if (err && typeof err === 'object') {
    const parts = []
    if (err.message !== undefined && err.message !== null && err.message !== '') parts.push(String(err.message))
    else if (err.error !== undefined && err.error !== null && err.error !== '') parts.push(String(err.error))
    else parts.push(String(err))
    try {
      if (err.cause && err.cause.code !== undefined && err.cause.code !== null && err.cause.code !== '') parts.push(String(err.cause.code))
      if (err.cause && err.cause.message !== undefined && err.cause.message !== null && err.cause.message !== '') parts.push(String(err.cause.message))
    } catch {}
    return parts.join(' ')
  }
  return String(err === undefined || err === null ? '' : err)
}

// §3.6.1 网络异常中文化（顺序即优先级；cause.code 可能是数字 0，不能用 filter(Boolean)）
function describeFetchError(err, opt) {
  const timeoutLabel = (opt && opt.timeoutLabel) || '请求超时'
  const e = err && typeof err === 'object' ? err : { message: String(err === undefined || err === null ? '' : err) }
  const msg = String(e.message !== undefined && e.message !== null && e.message !== '' ? e.message : e)
  const detail = [e.cause && e.cause.code, e.cause && e.cause.message]
    .filter((v) => v !== undefined && v !== null && v !== '')
    .join(' ')
  const all = detail ? `${msg} ${detail}` : msg
  if (e.name === 'AbortError' || e.name === 'TimeoutError' || /timeout|abort/i.test(all)) {
    return `${timeoutLabel}：地址可能不通或网络被拦｜${all}`
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(all)) {
    return `域名解析失败：地址可能写错了｜${all}`
  }
  if (/request was cancelled/i.test(all)) {
    return `域名解析失败或网络被拦：地址可能写错了，或被代理／防火墙拦了｜${all}`
  }
  if (/ECONNREFUSED/.test(all)) {
    return `连接被拒绝：地址或端口不对｜${all}`
  }
  if (/bad port/i.test(all)) {
    return `端口不合法：地址里的端口号超范围或写错了｜${all}`
  }
  if (/certificate|SSL|TLS|SELF_SIGNED/i.test(all)) {
    return `证书校验失败（可能被代理拦截）｜${all}`
  }
  return `网络请求失败：应用连不上模型服务｜${all}`
}

// §1.4 / §3.4 HTTP 非 2xx 中文文案
function describeHttpError(input) {
  const p = input && typeof input === 'object' ? input : {}
  const status = Number(p.status) || 0
  const detail = String(p.detail === undefined || p.detail === null ? '' : p.detail).slice(0, 400)
  const base = clean(p.baseUrl).replace(/\/+$/, '')
  const model = clean(p.model)
  if (status === 401) return `API Key 无效或已过期（接口：${base}），请在「设置」里更新。`
  if (status === 402) return '账户余额不足。'
  const tail = detail ? `｜原文：${detail}` : ''
  if (status === 403) {
    if (/quota|FreeTierOnly|insufficient|balance/i.test(detail)) {
      return `接口返回 403：模型「${model}」的免费额度已经用完了。请在服务商控制台充值，或关闭「仅使用免费额度」后重试${tail}`
    }
    return `接口返回 403：这把 Key 不能使用模型「${model}」。可能是该模型没在控制台开通、没实名、或者没余额。${tail}`
  }
  if (status === 404) {
    const isEndpoint = /(endpoint|url|path|route)\s*(not found|does not exist)/i.test(detail)
    if (/model/i.test(detail) && !isEndpoint) {
      return `接口返回 404：没有「${model}」这个模型名，或者这把 Key 没开通它。请从「设置」的模型清单中选择（如 deepseek-v4.1-flash-1214）${tail}`
    }
    return `接口返回 404：${base}/chat/completions。请检查「设置」里的 Base URL，以及模型名「${model}」是否存在（识图必须用视觉模型，例如 qwen3-vl-plus）。`
  }
  return `模型接口报错 ${status}：${detail}`
}

// §3.6.2 可降级错误判据（超时/中止/纯网络错误/5xx 不在列表里 → 不降级）
function isModelSwitchableError(err) {
  const text = errorRawText(err)
  return (
    /免费额度已经用完/i.test(text) ||
    /quota/i.test(text) ||
    /FreeTierOnly/i.test(text) ||
    /insufficient/i.test(text) ||
    /balance/i.test(text) ||
    /不能使用模型/i.test(text) ||
    /没在控制台开通/i.test(text) ||
    /不存在|not found|unknown model|invalid model/i.test(text) ||
    /API Key 无效或已过期/i.test(text) ||
    /接口返回 404/i.test(text) ||
    /接口返回 403/i.test(text)
  )
}

function defaultChat(payload) {
  const mod = require('./ai')
  if (!mod || typeof mod.chat !== 'function') {
    throw new Error('模型调用模块未就绪（core/ai.js 缺少 chat）')
  }
  return mod.chat(payload)
}

// §3.6.3 主备对话模型降级：按首次出现去重、保留原槽位号、不可降级错误立即抛出
async function chatWithFallback(opts, deps) {
  const input = opts && typeof opts === 'object' ? opts : {}
  const { model2, model3, onModelSwitch, ...chatOpts } = input
  const d = deps && typeof deps === 'object' ? deps : {}
  const readSettings = typeof d.readSettings === 'function' ? d.readSettings : defaultReadSettings
  let s = {}
  try {
    s = readSettings() || {}
  } catch {
    s = {}
  }
  const cm = resolveChatModels(s)
  const chatFn = typeof d.chat === 'function' ? d.chat : defaultChat
  const primary = clean(chatOpts.model || cm.primary || DEFAULT_MODEL)
  const m2 = clean(model2 === undefined || model2 === null ? cm.model2 : model2)
  const m3 = clean(model3 === undefined || model3 === null ? cm.model3 : model3)

  const seen = new Set()
  const candidates = []
  for (const item of [{ name: primary, idx: 1 }, { name: m2, idx: 2 }, { name: m3, idx: 3 }]) {
    const key = item.name.toLowerCase()
    if (!item.name || seen.has(key)) continue
    seen.add(key)
    candidates.push(item)
  }
  if (!candidates.length) return chatFn(chatOpts)

  const failures = []
  const logSwitch = (text) => {
    if (typeof d.log === 'function') {
      try { d.log(text) } catch {}
      return
    }
    // core/ai.js 调 chatWithFallback 时没有传 log：回落到 ai-chat 的统一日志落盘（含 [切换] 记录）
    try {
      const aiChat = require('./ai-chat')
      if (aiChat && typeof aiChat.defaultLog === 'function') {
        aiChat.defaultLog(text)
        return
      }
    } catch {}
    try { if (typeof console !== 'undefined' && console.warn) console.warn(text) } catch {}
  }
  for (let i = 0; i < candidates.length; i++) {
    const cur = candidates[i]
    try {
      const res = await chatFn({ ...chatOpts, model: cur.name })
      if (res && typeof res === 'object' && res.ok === false) {
        throw new Error(String(res.error || '模型调用失败'))
      }
      return res
    } catch (err) {
      const msg = String(err && err.message ? err.message : err)
      failures.push({ model: cur.name, msg, idx: cur.idx })
      if (i === candidates.length - 1) break
      if (!isModelSwitchableError(err)) throw err
      const next = candidates[i + 1]
      logSwitch(`[切换] 模型${cur.idx}「${cur.name}」不可用，已切换到「${next.name}」（模型${next.idx}）：${msg.slice(0, 160)}`)
      if (typeof onModelSwitch === 'function') {
        try { onModelSwitch(cur.name, next.name, cur.idx) } catch {}
      }
    }
  }
  const agg = new Error(
    `${failures.length} 个对话模型都不可用，请到「设置 → API 设置」检查或更换：\n` +
    failures.map((f, i) => `模型${i + 1}「${f.model}」：${f.msg}`).join('\n')
  )
  agg.code = 'ALL_MODELS_FAILED'
  agg.failures = failures
  throw agg
}

// ---------- 上下文超限处理 ----------

function contentToText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (!part || typeof part !== 'object') return String(part === undefined || part === null ? '' : part)
      if (typeof part.text === 'string') return part.text
      if (part.type === 'image_url' || part.type === 'image') return '[图片]'
      return ''
    }).join(' ')
  }
  return content === undefined || content === null ? '' : String(content)
}

// 与 §3.5 估算口径一致：汉字 1 token，其他字符 1/4 token
function estimateTokensForText(text) {
  const s = text === undefined || text === null ? '' : String(text)
  let han = 0
  let total = 0
  for (const ch of s) {
    total++
    const cp = ch.codePointAt(0)
    if (cp >= 0x4e00 && cp <= 0x9fff) han++
  }
  return Math.round(han + Math.max(0, total - han) / 4)
}

function estimateMessageTokens(message) {
  if (!message || typeof message !== 'object') return 0
  return estimateTokensForText(contentToText(message.content)) + 4
}

function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0
  let sum = 0
  for (const m of messages) sum += estimateMessageTokens(m)
  return sum
}

function truncateTextToTokens(text, maxTokens) {
  const s = text === undefined || text === null ? '' : String(text)
  const budget = Math.max(0, Math.floor(Number(maxTokens) || 0))
  if (budget <= 0 || !s) return ''
  let tokens = 0
  let cut = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    const cost = cp >= 0x4e00 && cp <= 0x9fff ? 1 : 0.25
    if (tokens + cost > budget) break
    tokens += cost
    cut += ch.length
  }
  if (cut >= s.length) return s
  return s.slice(0, cut)
}

function truncateMessageContent(message, maxTokens) {
  const budget = Math.max(8, Math.floor(Number(maxTokens) || 0))
  if (Array.isArray(message.content)) {
    let remain = budget
    const parts = []
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'image_url' || part.type === 'image') {
        parts.push(part)
        remain = Math.max(0, remain - 85)
        continue
      }
      if (typeof part.text === 'string') {
        const t = truncateTextToTokens(part.text, Math.max(0, remain))
        remain = Math.max(0, remain - estimateTokensForText(t))
        parts.push({ ...part, text: t })
      }
    }
    if (parts.length && parts[parts.length - 1] && typeof parts[parts.length - 1].text === 'string') {
      parts[parts.length - 1] = { ...parts[parts.length - 1], text: parts[parts.length - 1].text + SYSTEM_TRUNCATE_MARK }
      return { ...message, content: parts }
    }
    return { ...message, content: contentToText(message.content) + SYSTEM_TRUNCATE_MARK }
  }
  const text = contentToText(message.content)
  return { ...message, content: truncateTextToTokens(text, budget) + SYSTEM_TRUNCATE_MARK }
}

// 主动裁剪：保留 system + 最近的消息，超预算时截断长内容；不修改入参
function fitMessagesToContext(messages, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const list = Array.isArray(messages) ? messages.filter((m) => m && typeof m === 'object') : []
  const limitTokens = Math.max(1, Math.floor(Number(o.limitTokens || o.limit || o.maxTokens) || DEFAULT_CONTEXT_LIMIT))
  const defaultReserve = Math.min(2048, Math.max(256, Math.floor(limitTokens * 0.1)))
  const reserveTokens = Math.max(0, Math.floor(o.reserveTokens === undefined ? defaultReserve : Number(o.reserveTokens) || 0))
  const budgetTokens = Math.max(128, limitTokens - reserveTokens)
  const base = {
    trimmed: false,
    dropped: 0,
    truncated: false,
    systemTruncated: false,
    limitTokens,
    reserveTokens,
    budgetTokens,
    estimatedTokens: 0,
  }
  if (!list.length) return { ...base, messages: [] }

  const systemMsgs = []
  const rest = []
  for (const m of list) (m.role === 'system' ? systemMsgs : rest).push(m)

  let systemOut = systemMsgs
  let systemTokens = estimateMessagesTokens(systemMsgs)
  const systemBudget = systemMsgs.length ? Math.max(128, Math.floor(budgetTokens * 0.7)) : 0
  if (systemMsgs.length && systemTokens > systemBudget) {
    const per = Math.floor(systemBudget / systemMsgs.length)
    systemOut = systemMsgs.map((m) => truncateMessageContent(m, Math.max(16, per - 4)))
    systemTokens = estimateMessagesTokens(systemOut)
    base.systemTruncated = true
    base.truncated = true
  }

  let remaining = Math.max(32, budgetTokens - systemTokens)
  const keptRev = []
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i]
    const cost = estimateMessageTokens(m)
    if (cost <= remaining) {
      keptRev.push(m)
      remaining -= cost
      continue
    }
    if (!keptRev.length) {
      // 最新一条也放不下：截断它，保证至少留下用户本轮的问题
      keptRev.push(truncateMessageContent(m, Math.max(16, remaining - 4)))
      base.truncated = true
    }
    break
  }
  const kept = keptRev.reverse()
  const dropped = Math.max(0, rest.length - kept.length)
  const estimatedTokens = estimateMessagesTokens(systemOut) + estimateMessagesTokens(kept)
  return {
    ...base,
    trimmed: base.trimmed || dropped > 0 || base.truncated || base.systemTruncated,
    dropped,
    messages: [...systemOut, ...kept],
    estimatedTokens,
  }
}

function isContextOverflowError(input) {
  const text = errorRawText(input)
  return /context[_ ]?length[_ ]?exceeded|maximum context length|context (?:length|window)|too many tokens|prompt is too long|input is too long|input length and [`']?max_tokens|reduce the length of the messages|range of input length|exceeds? (?:the )?(?:model'?s )?(?:maximum|max) (?:context|input|token)|token limit|超出.{0,8}(?:上下文|token|长度)|上下文.{0,6}(?:超|过长)|输入.{0,4}过长/i.test(text)
}

function isMaxTokensLimitError(input) {
  const text = errorRawText(input)
  return /max_tokens|max_completion_tokens|maximum.*(?:output|token)|exceeds.*limit/i.test(text)
}

function classifyChatError(input) {
  if (isContextOverflowError(input)) return 'context-overflow'
  if (isMaxTokensLimitError(input)) return 'max-tokens-limit'
  return 'other'
}

function describeContextOverflow(input) {
  const p = input && typeof input === 'object' ? input : {}
  const detail = String(p.detail === undefined || p.detail === null ? '' : p.detail).slice(0, 400)
  const lines = ['这次对话的内容超过了模型一次能处理的上限（上下文超限）。']
  if (p.model) lines.push(`当前模型：${clean(p.model)}`)
  if (p.limit) {
    const used = p.estimatedTokens ? `约 ${Math.round(Number(p.estimatedTokens))} tokens` : '超出上限'
    lines.push(`上下文用量：${used} / 上限约 ${Math.round(Number(p.limit))} tokens。`)
  }
  lines.push('可以这样处理：① 把问题问得更短一些，或新开一个对话；② 等历史对话自动压缩后再试；③ 到「设置 → API 设置」换一个上下文更大的模型。')
  if (detail) lines.push(`｜原文：${detail}`)
  return lines.join('\n')
}

function nextMaxTokensAfterLimit(current) {
  const cur = Number(current)
  if (!Number.isFinite(cur) || cur <= MIN_MAX_TOKENS) return null
  return Math.max(MIN_MAX_TOKENS, Math.floor(cur / 2))
}

// §3.4 400 自适应重试规划（纯函数，调用方执行剥离/重试）
function planRetry(input) {
  const p = input && typeof input === 'object' ? input : {}
  const status = Number(p.status) || 0
  const detail = String(p.detail === undefined || p.detail === null ? '' : p.detail)
  const attempt = Number(p.attempt) || 1
  const dropped = p.dropped && typeof p.dropped === 'object' ? p.dropped : {}
  const dropParams = Array.isArray(dropped.params) ? dropped.params : []

  if (status === 400) {
    if (isContextOverflowError(detail)) {
      return {
        retry: false,
        action: 'context-overflow',
        error: describeContextOverflow({
          detail,
          model: p.model,
          limit: p.limitTokens,
          estimatedTokens: p.estimatedTokens,
        }),
      }
    }
    if (isMaxTokensLimitError(detail)) {
      const next = nextMaxTokensAfterLimit(p.maxTokens)
      if (next) {
        return {
          retry: true,
          action: 'reduce-max-tokens',
          param: '',
          maxTokens: next,
          waitMs: 0,
          log: `[ai:retry] max_tokens 超模型上限，降到 ${next} 重试`,
        }
      }
    }
    if (/temperature/i.test(detail) && /not supported|unsupported|invalid/i.test(detail) && !dropped.temperature) {
      return {
        retry: true,
        action: 'drop-param',
        param: 'temperature',
        maxTokens: null,
        waitMs: 0,
        log: '[ai:retry] 该模型不支持 temperature，已剥离重试',
      }
    }
    if (/reasoning_effort|enable_thinking|thinking_budget|top_p|presence_penalty|frequency_penalty/i.test(detail) && dropParams.length < 4) {
      let param = ''
      if (dropParams.length === 0) param = 'reasoning_effort'
      else if (dropParams.length === 1) param = 'enable_thinking'
      if (param) {
        return {
          retry: true,
          action: 'drop-param',
          param,
          maxTokens: null,
          waitMs: 0,
          log: `[ai:retry] 该模型不支持 ${param}，已剥离重试`,
        }
      }
    }
    if (/data_inspection_failed|Inappropriate content/i.test(detail) && attempt !== 3) {
      const waitMs = attempt === 1 ? 400 : 900
      return {
        retry: true,
        action: 'retry-after',
        param: '',
        maxTokens: null,
        waitMs,
        log: `[ai:retry] 内容审核拦截，第 ${attempt} 次重试`,
      }
    }
  }
  return {
    retry: false,
    action: 'fail',
    error: describeHttpError({ status: status || 500, detail, baseUrl: p.baseUrl, model: p.model }),
  }
}

// 统一中文错误出口：HTTP 错误 / 上下文超限 / 网络异常 / 已是中文文案原样返回
function toChineseError(err, ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  const status = Number(c.status) || 0
  const detail = c.detail !== undefined && c.detail !== null ? String(c.detail) : errorRawText(err)
  if (status >= 400) {
    if (status === 400 && isContextOverflowError(detail)) {
      return describeContextOverflow({ detail, model: c.model, limit: c.limitTokens, estimatedTokens: c.estimatedTokens })
    }
    return describeHttpError({ status, detail, baseUrl: c.baseUrl, model: c.model })
  }
  if (isContextOverflowError(detail)) {
    return describeContextOverflow({ detail, model: c.model, limit: c.limitTokens, estimatedTokens: c.estimatedTokens })
  }
  const rawObj = err && typeof err === 'object' ? err : { message: detail }
  const msg = String(rawObj.message !== undefined && rawObj.message !== null && rawObj.message !== '' ? rawObj.message : detail)
  if (/[\u4e00-\u9fff]/.test(msg) && !/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|socket hang up/i.test(msg)) return msg
  return describeFetchError(rawObj, { timeoutLabel: c.timeoutLabel })
}

module.exports = {
  DEFAULT_MODEL,
  DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_LIMIT,
  MIN_MAX_TOKENS,
  clean,
  LOCAL_KEY_PLACEHOLDER,
  isLocalBaseUrl,
  resolveKey,
  hasKey,
  resolveChatModels,
  dedupeFallbacks,
  resolveVisionModelName,
  resolveVisionConfig,
  pickModelForTask,
  describeFetchError,
  describeHttpError,
  isModelSwitchableError,
  chatWithFallback,
  estimateTokensForText,
  estimateMessageTokens,
  estimateMessagesTokens,
  fitMessagesToContext,
  isContextOverflowError,
  isMaxTokensLimitError,
  classifyChatError,
  describeContextOverflow,
  nextMaxTokensAfterLimit,
  planRetry,
  toChineseError,
}
