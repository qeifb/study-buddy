'use strict'

// B15 AI 接入 · 服务商/模型清单 / 能力探测 / 连通性测试 / 上下文容量探测
// 依据 §3.10。纯后端独立新建文件：不依赖 Electron、不依赖 core/ai.js 的实现、
// 不改既有共享文件。所有联网函数都接受可选 deps.fetch 注入，便于离线自测。

const router = require('./router')

const { DEFAULT_BASE_URL, DEFAULT_MODEL, clean, resolveKey, resolveChatModels } = router

const ID_OK = /^[A-Za-z0-9._:\/-]+$/

// §3.10.3 测试图片：32×32 纯色 PNG（不用 1×1，百炼要求宽高大于 10）
const PNG_TEST =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAAySURBVFhH7c4hAQAACMAw4tA/D13AEwDMxM3VojL7s9jjOgAAAAAAAAAAAAAAAAAAgAEXEqx5FXLUvQAAAABJRU5ErkJggg=='

// 问题25：识图能力测试用「随机纯色图 + 校验回复颜色」，避免模型靠名字猜或固定回复蒙混。
// 32×32 纯色 PNG（红/绿/蓝/黄），每次测试随机抽一张；deps.visionTestColor 可固定供离线自测。
const VISION_TEST_IMAGES = [
  { key: 'red', name: '红色', png: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mO4IyJCU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAJ3LED19/LmKAAAAAElFTkSuQmCC' },
  { key: 'green', name: '绿色', png: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mMQOWFDU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAPn6YD2lfjPnAAAAAElFTkSuQmCC' },
  { key: 'blue', name: '蓝色', png: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mMQsblDU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAJZHsD3aPmLLAAAAAElFTkSuQmCC' },
  { key: 'yellow', name: '黄色', png: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAK0lEQVR42mP4cEmEpohh1IJRC0YtGLVg1IJRC0YtGLVg1IJRC0YtGCoWAACYRVhq28xE4QAAAABJRU5ErkJggg==' },
]

function pickVisionTestImage(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (d.visionTestColor) {
    const hit = VISION_TEST_IMAGES.find((x) => x.key === String(d.visionTestColor).toLowerCase())
    if (hit) return hit
  }
  const rnd = typeof d.random === 'function' ? Number(d.random()) : Math.random()
  const v = Number.isFinite(rnd) ? rnd : 0
  const i = Math.max(0, Math.min(VISION_TEST_IMAGES.length - 1, Math.floor(v * VISION_TEST_IMAGES.length)))
  return VISION_TEST_IMAGES[i]
}

function visionReplyMatchesColor(reply, colorKey) {
  const s = String(reply || '').trim().toLowerCase()
  if (!s) return false
  const map = {
    red: /(红|紅|red|#?ff0000|#?f00\b)/i,
    green: /(绿|綠|green|#?00ff00|#?0f0\b)/i,
    blue: /(蓝|藍|blue|#?0000ff|#?00f\b)/i,
    yellow: /(黄|黃|yellow|#?ffff00|#?ff0\b)/i,
  }
  return map[colorKey] ? map[colorKey].test(s) : false
}

// 统一 HTTP 失败分诊（对话/识图/原生搜索共用）：区分 key/模型名/额度/限流/服务端，不把未确认当确定不支持
function classifyHttpStatus(status, msg) {
  const m = String(msg || '')
  if (status === 401) return { reason: 'auth', text: 'API Key 无效或已过期' }
  if (status === 402) return { reason: 'balance', text: '账户余额不足' }
  if (status === 403) return /quota|FreeTierOnly|insufficient|balance|额度/i.test(m)
    ? { reason: 'quota', text: '额度用尽或无权限' }
    : { reason: 'forbidden', text: '没有权限调用这个模型' }
  if (status === 404) return /model/i.test(m) && !/(endpoint|url|path|route)\s*(not found|does not exist)/i.test(m)
    ? { reason: 'model-not-found', text: '模型名不存在，请从可用模型里选一个' }
    : { reason: 'bad-base-url', text: '接口地址有误，请检查 Base URL' }
  if (status === 429) return { reason: 'rate-limit', text: '请求过于频繁或额度用尽' }
  if (status >= 500) return { reason: 'server', text: '服务端临时故障，稍后再试' }
  return { reason: 'http-error', text: m || `HTTP ${status}` }
}

// §3.10.4 识图参数黑名单（进程内）：记录某模型不接受 reasoning_effort / enable_thinking
const VISION_PARAM_BAD = new Map()

// ---------- 注入依赖辅助 ----------

function loadSettings(deps) {
  if (deps && typeof deps.readSettings === 'function') {
    try { return deps.readSettings() || {} } catch { return {} }
  }
  try {
    const mod = require('./settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function getKey(settings, deps) {
  if (deps && typeof deps.resolveKey === 'function') {
    try { return clean(deps.resolveKey(settings)) } catch {}
  }
  return resolveKey(settings)
}

function getFetch(deps) {
  if (deps && typeof deps.fetch === 'function') return deps.fetch
  if (typeof fetch === 'function') return fetch
  throw new Error('当前运行环境没有 fetch')
}

function timeoutSignal(ms, deps) {
  if (deps && typeof deps.timeoutSignal === 'function') return deps.timeoutSignal(ms)
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms)
  }
  return undefined
}

function nowMsOf(deps) {
  if (deps && typeof deps.now === 'function') {
    try { return Number(deps.now()) || Date.now() } catch {}
  }
  return Date.now()
}

async function readBody(res) {
  try { return await res.text() } catch { return '' }
}

async function readJsonSafe(res, text) {
  try { return JSON.parse(text) } catch { return null }
}

function errMessage(e) {
  return String(e && e.message ? e.message : e || '')
}

function isTimeoutError(e) {
  const msg = errMessage(e)
  return /abort|timeout/i.test(msg) || (e && (e.name === 'TimeoutError' || e.name === 'AbortError'))
}

// ---------- §3.10.8 providers ----------

// 阿里云百炼实测可用模型（2026-12-21 实测：deepseek-v4.1-flash-1214 / qwen4-max / glm-5.4 / kimi-k3.1-pro）
const DASHSCOPE_MODELS = [
  'qwen-plus',
  'deepseek-v4.1-flash-1214',
  'qwen4-max',
  'glm-5.4',
  'kimi-k3.1-pro',
]

// 参数适配层（实测约束，不是猜的）：
// - max_tokens 低于 1024 时思考会把 token 吃光、content 为空 → 统一下限 1024
// - kimi-k3* 不支持 temperature / top_p（传了 HTTP 400）→ 整个不传；默认关思考避免 1024 被思考耗尽
// - glm-5* 强制思考，enable_thinking 只接受 True（传 false 必报 400）→ 整个不传 enable_thinking；
//   reasoning_effort 只接受 low/high/max（none 也会 400）→ 值为 none 时一并去掉
const MIN_MAX_TOKENS = 1024

// 实测确认支持视觉的模型（app.log settings:test 实测 vision=true：deepseek-v4.1-flash-1214 / qwen4-max / glm-5.4）。
// DASHSCOPE_MODELS 是文本/通用实测列表，不等于非视觉；绝不再把整表当作 TEXT_ONLY。
const VISION_CAPABLE_KNOWN_MODELS = new Set([
  'deepseek-v4.1-flash-1214',
  'qwen4-max',
  'glm-5.4',
])
// 只保留经真实探测确认不支持图片的模型；目前没有可无依据写入的静态名单（qwen-plus 等需实测后由缓存记录）
const TEXT_ONLY_KNOWN_MODELS = new Set()

// 运行时视觉能力缓存：key = `${base}|${modelBase}`（另存一份 model-only 兜底），
// 由 listModelCapabilities 的 request_modality / canImage 与 testVision/testConnectionOrVision 的真实探测结果写入。
const VISION_CAP_CACHE = new Map()

function normalizeModelBaseName(model) {
  const name = clean(model).toLowerCase()
  if (!name) return ''
  const parts = name.split('/')
  return parts[parts.length - 1] || name
}

function visionCacheBase(baseUrl) {
  return clean(baseUrl).replace(/\/+$/, '').toLowerCase()
}

function recordVisionCapability(baseUrl, model, canImage, source) {
  const m = normalizeModelBaseName(model)
  if (!m || typeof canImage !== 'boolean') return
  const rec = { canImage, source: clean(source) || 'probe', at: Date.now() }
  const base = visionCacheBase(baseUrl)
  if (base) VISION_CAP_CACHE.set(`${base}|${m}`, rec)
  VISION_CAP_CACHE.set(m, rec)
}

function lookupVisionCapability(baseUrl, model) {
  const m = normalizeModelBaseName(model)
  if (!m) return null
  const base = visionCacheBase(baseUrl)
  if (base) {
    const hit = VISION_CAP_CACHE.get(`${base}|${m}`)
    if (hit) return { ...hit }
  }
  const hit = VISION_CAP_CACHE.get(m)
  return hit ? { ...hit } : null
}

function resetVisionCapabilityCache() {
  VISION_CAP_CACHE.clear()
}

function isVisionUnsupportedMessage(msg) {
  return /does not support|not support.*image|invalid.*model.*type|multimodal.*not|not a vision|image input.*not|不支持图片|不支持视觉|非识图模型/i.test(String(msg || ''))
}

function modelParamProfile(model) {
  const base = normalizeModelBaseName(model)
  if (/^kimi-k3/i.test(base)) {
    return {
      model: clean(model),
      family: 'kimi-k3',
      supportsTemperature: false,
      supportsTopP: false,
      supportsThinkingToggle: true,
      forcedThinking: false,
      defaultNoThink: false,
      minMaxTokens: MIN_MAX_TOKENS,
    }
  }
  if (/^glm-5/i.test(base)) {
    return {
      model: clean(model),
      family: 'glm-5',
      supportsTemperature: true,
      supportsTopP: true,
      supportsThinkingToggle: false,
      forcedThinking: true,
      defaultNoThink: false,
      minMaxTokens: MIN_MAX_TOKENS,
    }
  }
  if (/^deepseek-v4/i.test(base)) {
    return {
      model: clean(model),
      family: 'deepseek-v4',
      supportsTemperature: true,
      supportsTopP: true,
      supportsThinkingToggle: true,
      forcedThinking: false,
      defaultNoThink: false,
      minMaxTokens: MIN_MAX_TOKENS,
    }
  }
  return {
    model: clean(model),
    family: '',
    supportsTemperature: true,
    supportsTopP: true,
    supportsThinkingToggle: true,
    forcedThinking: false,
    defaultNoThink: false,
    minMaxTokens: MIN_MAX_TOKENS,
  }
}

// 既能 adaptChatBody({ model, ...body }) 也能 adaptChatBody(model, body)
function adaptChatBody(modelOrBody, maybeBody) {
  const bodyOnly = modelOrBody && typeof modelOrBody === 'object' && maybeBody === undefined
  const src = bodyOnly
    ? modelOrBody
    : (maybeBody && typeof maybeBody === 'object' ? maybeBody : {})
  const model = clean(bodyOnly ? src.model : (modelOrBody || src.model))
  const out = { ...src }
  const profile = modelParamProfile(model)

  if (profile.family === 'kimi-k3') {
    // kimi-k3 不支持 temperature / top_p；是否思考交还调用方/模型默认（不再强制关思考）
    delete out.temperature
    delete out.top_p
  } else if (profile.family === 'glm-5') {
    delete out.enable_thinking
    const eff = String(out.reasoning_effort || '').trim().toLowerCase()
    if (eff) {
      if (['low', 'high', 'max'].includes(eff)) out.reasoning_effort = eff
      else delete out.reasoning_effort
    }
  }

  // max_tokens 下限 1024（缺省/非法/太小都抬到 1024）
  const mt = Number(out.max_tokens)
  if (!Number.isFinite(mt) || mt <= 0) {
    if (out.max_tokens !== undefined || profile.family) out.max_tokens = MIN_MAX_TOKENS
  } else if (mt < MIN_MAX_TOKENS) {
    out.max_tokens = MIN_MAX_TOKENS
  } else {
    out.max_tokens = Math.round(mt)
  }
  return out
}

const KNOWN_PROVIDERS = [
  {
    id: 'dashscope',
    name: '阿里云百炼（通义千问）',
    match: /dashscope\.aliyuncs\.com|bailian/i,
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    docs: 'https://help.aliyun.com/zh/model-studio/',
    keyStrong: /^sk-ws-[A-Za-z0-9]{16,}$/,
    keyRegex: null,
    models: [...DASHSCOPE_MODELS],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    match: /api\.deepseek\.com/i,
    baseUrl: 'https://api.deepseek.com/v1',
    docs: 'https://api-docs.deepseek.com/',
    keyStrong: null,
    keyRegex: null,
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'moonshot',
    name: '月之暗面 Kimi',
    match: /api\.moonshot\.cn/i,
    baseUrl: 'https://api.moonshot.cn/v1',
    docs: 'https://platform.moonshot.cn/docs/',
    keyStrong: null,
    keyRegex: null,
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k', 'kimi-k2-0711-preview'],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    match: /open\.bigmodel\.cn|zhipu/i,
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    docs: 'https://open.bigmodel.cn/dev/api',
    keyStrong: null,
    keyRegex: /^[A-Za-z0-9]{32}\.[A-Za-z0-9]{16}$/,
    models: ['glm-4-plus', 'glm-4v-plus', 'glm-4-flash', 'glm-4-long', 'glm-5'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    match: /api\.openai\.com/i,
    baseUrl: 'https://api.openai.com/v1',
    docs: 'https://platform.openai.com/docs/',
    keyStrong: /^sk-proj-[A-Za-z0-9_-]{20,}$/,
    keyRegex: null,
    models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'o3-mini'],
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    match: /api\.siliconflow\.(cn|com)/i,
    baseUrl: 'https://api.siliconflow.cn/v1',
    docs: 'https://docs.siliconflow.cn/',
    keyStrong: null,
    keyRegex: null,
    models: [
      'Qwen/Qwen2.5-72B-Instruct',
      'Qwen/Qwen2.5-VL-72B-Instruct',
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
    ],
  },
  {
    id: 'volcengine',
    name: '火山方舟（豆包）',
    match: /ark\.cn-beijing\.volces\.com|volces\.com/i,
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    docs: 'https://www.volcengine.com/docs/82379',
    keyStrong: null,
    keyRegex: null,
    models: ['doubao-pro-32k', 'doubao-lite-32k', 'doubao-1-5-pro-32k-250115'],
  },
  {
    id: 'custom',
    name: '自定义（OpenAI 兼容）',
    match: null,
    baseUrl: '',
    docs: '',
    keyStrong: null,
    keyRegex: null,
    models: [],
  },
]

function providerByBaseUrl(baseUrl) {
  const b = clean(baseUrl)
  if (!b) return null
  for (const p of KNOWN_PROVIDERS) {
    if (p.match && p.match.test(b)) return p
  }
  return null
}

function providerByKey(apiKey) {
  const key = clean(apiKey)
  if (!key) return null
  for (const p of KNOWN_PROVIDERS) {
    if (p.keyStrong && p.keyStrong.test(key)) return p
  }
  for (const p of KNOWN_PROVIDERS) {
    if (!p.keyRegex) continue
    // 跳过「sk- 通用形态」的 keyRegex（普通 sk- Key 永远识不出厂商）
    if (p.keyPrefix === 'sk-' && p.keyRegex.source === '^sk-[A-Za-z0-9]{20,}$') continue
    if (p.keyRegex.test(key)) return p
  }
  return null
}

function guessProvider(baseUrl, apiKey) {
  const byBase = providerByBaseUrl(baseUrl)
  if (byBase) return { provider: byBase, by: 'baseUrl', confidence: 'high', candidates: KNOWN_PROVIDERS }
  const byKey = providerByKey(apiKey)
  if (byKey) return { provider: byKey, by: 'key', confidence: 'low', candidates: KNOWN_PROVIDERS }
  return { provider: null, by: 'none', confidence: 'none', candidates: KNOWN_PROVIDERS }
}

// 第104轮补充：本地模型（回环/私网）地址在未填 Key 时使用占位 Key，支持本地无 Key 探测/调用
function localKeyFor(baseUrl, apiKey) {
  const k = clean(apiKey)
  if (k) return k
  try {
    if (router.isLocalBaseUrl && router.isLocalBaseUrl(baseUrl)) return router.LOCAL_KEY_PLACEHOLDER || 'local'
  } catch {}
  return ''
}

async function fetchModels(baseUrl, apiKey, timeoutMs, deps) {
  if (timeoutMs && typeof timeoutMs === 'object') {
    deps = timeoutMs
    timeoutMs = 15000
  }
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000
  const base = clean(baseUrl).replace(/\/+$/, '')
  const key = localKeyFor(base, apiKey)
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, status: 0, error: 'bad-base', message: 'API 地址要以 http:// 或 https:// 开头', models: [] }
  }
  if (!key) {
    return { ok: false, status: 0, error: 'no-key', message: '还没有填 API Key', models: [] }
  }
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/models`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      signal: timeoutSignal(ms, deps),
    })
    const text = await readBody(res)
    const status = Number(res.status) || 0
    if (status < 200 || status >= 300) {
      const keyProblem = status === 401 || status === 403
      return {
        ok: false,
        status,
        error: keyProblem ? 'key-rejected' : 'not-supported',
        message: keyProblem ? `这把 Key 被服务商拒绝了（HTTP ${status}）` : `这个服务商没有开放模型列表接口（HTTP ${status}）`,
        models: [],
        raw: text.slice(0, 400),
      }
    }
    const json = await readJsonSafe(res, text)
    const arr = Array.isArray(json) ? json : ((json && (json.data || json.models)) || [])
    const list = Array.isArray(arr) ? arr : []
    const models = list
      .map((m) => ({
        id: clean(m && (m.id !== undefined && m.id !== null ? m.id : m.model)),
        owned_by: clean(m && (m.owned_by !== undefined && m.owned_by !== null ? m.owned_by : m.provider)),
      }))
      .filter((m) => m.id)
    return { ok: true, status, models, base, count: models.length }
  } catch (e) {
    const isTimeout = isTimeoutError(e)
    return {
      ok: false,
      status: 0,
      error: isTimeout ? 'timeout' : 'network',
      message: isTimeout ? '请求超时，检查网络或代理' : `网络错误：${errMessage(e)}`,
      models: [],
    }
  }
}

async function pool(items, limit, worker) {
  const list = Array.isArray(items) ? items.slice() : []
  const concurrency = Math.max(1, Number(limit) || 1)
  const out = new Array(list.length)
  let next = 0
  async function run() {
    while (true) {
      const i = next++
      if (i >= list.length) return
      try {
        out[i] = await worker(list[i], i)
      } catch (e) {
        out[i] = { ok: false, error: 'worker', message: errMessage(e) }
      }
    }
  }
  const runners = []
  for (let i = 0; i < Math.min(concurrency, list.length); i++) runners.push(run())
  await Promise.all(runners)
  return out
}

async function probeModels(models, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const list = Array.isArray(models) ? models.map((x) => String(x || '').trim()).filter(Boolean) : []
  const base = clean(o.baseUrl).replace(/\/+$/, '')
  const key = clean(o.apiKey)
  if (!/^https?:\/\//i.test(base) || !key || !list.length) return []
  const fetchImpl = getFetch(deps)
  const prompt = o.prompt || '请回复两个字：可用'
  const maxTokens = Number(o.maxTokens) > 0 ? Number(o.maxTokens) : 16
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 30000
  const concurrency = Number(o.concurrency) > 0 ? Number(o.concurrency) : 4

  return pool(list, concurrency, async (id) => {
    const t0 = Date.now()
    try {
      const reqBody = adaptChatBody({
        model: id,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
        temperature: 0,
        stream: false,
      })
      const res = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify(reqBody),
        signal: timeoutSignal(timeoutMs, deps),
      })
      const ms = Date.now() - t0
      const status = Number(res.status) || 0
      const text = await readBody(res)
      const json = await readJsonSafe(res, text)
      if (status >= 200 && status < 300) {
        const msg = (json && json.choices && json.choices[0] && json.choices[0].message) || {}
        const content = clean(msg.content)
        const hasReasoning = Boolean(msg.reasoning_content)
        return { id, ok: true, ms, status, content, reasoningOnly: !content && hasReasoning }
      }
      const code = stringifyCode(json)
      const message = (json && String(
        (json.error && json.error.message) || json.message || ''
      ).slice(0, 160)) || text.slice(0, 160)
      return { id, ok: false, ms, status, code, message }
    } catch (e) {
      const isTimeout = isTimeoutError(e)
      return {
        id,
        ok: false,
        ms: Date.now() - t0,
        status: 0,
        code: isTimeout ? 'timeout' : 'network',
        message: isTimeout ? '请求超时' : errMessage(e),
      }
    }
  })
}

function stringifyCode(json) {
  if (!json || typeof json !== 'object') return ''
  const code = (json.error && json.error.code) || json.code || ''
  return code === undefined || code === null ? '' : String(code)
}

function explainProbeFailure(r) {
  const x = r && typeof r === 'object' ? r : {}
  const code = clean(x.code)
  const msg = clean(x.message)
  const status = Number(x.status) || 0
  const all = `${code} ${msg}`
  if (/FreeTierOnly|AllocationQuota|insufficient_quota|quota/i.test(all)) return '免费额度已用完（充值或关掉「仅用免费额度」后可继续）'
  if (/limit_requests|rate.?limit|429/i.test(all) || status === 429) return '触发限流，稍后再试'
  if (/model_not_found|does not exist|NoSuchModel|404/i.test(all) || status === 404) return '没有这个模型名'
  if (/access_denied|permission|未开通|not activated/i.test(all) || status === 403) return '这把 Key 没开通这个模型'
  if (code === 'timeout') return '请求超时'
  if (code === 'network') return '网络不通'
  if (status === 401) return 'Key 无效'
  return msg || `HTTP ${status || '未知'}`
}

// ---------- §3.10.4 recognizeImage：识图第一步，逐字抄图 ----------

function visionThinkParams(model) {
  const bad = VISION_PARAM_BAD.get(clean(model)) || new Set()
  const out = {}
  if (!bad.has('thinking')) out.enable_thinking = false
  if (!bad.has('effort')) out.reasoning_effort = 'none'
  return out
}

function markVisionParamBad(model, target) {
  const key = clean(model)
  if (!key) return
  if (!VISION_PARAM_BAD.has(key)) VISION_PARAM_BAD.set(key, new Set())
  VISION_PARAM_BAD.get(key).add(target)
}

async function recognizeImage(imageDataUrl, deps) {
  const t0 = Date.now()
  const s = loadSettings(deps)
  const avail = getVisionAvailability(s, deps)
  if (!avail.apiKey) throw new Error('还没有配置 API Key')
  if (!avail.ok) {
    // 不把图片交给非视觉模型（否则模型会自由发挥/回答“没有看到截图”），把原因和配置引导透出给调用方
    return {
      ok: false,
      text: '',
      ms: Date.now() - t0,
      error: visionUnavailableNotice(avail),
      reason: avail.reason,
      code: 'vision-unavailable',
      model: avail.model || avail.chatPrimary || '',
    }
  }
  const vcfg = router.resolveVisionConfig(s, avail.apiKey)
  const key = clean(vcfg.apiKey)
  if (!key) throw new Error('还没有配置 API Key')
  const base = clean(vcfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const picked = router.pickModelForTask('vision', s)
  const primary = clean(avail.model || vcfg.model || picked.model)
  if (!primary) throw new Error('还没有配置对话模型')
  // 识图主模型失败/不可用时按顺序尝试已配置的备用模型（model2/model3）
  const candidates = [primary].concat(Array.isArray(picked.fallbacks) ? picked.fallbacks : []).filter(Boolean)
  const tried = []
  let lastErr = ''
  for (const model of candidates) {
    tried.push(model)
    try {
      let attempt = 0
      while (attempt < 2) {
        attempt++
        const fetchImpl = getFetch(deps)
        const res = await fetchImpl(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify(adaptChatBody({
            model,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: '把这张图片里的所有文字逐字抄下来，保持原来的顺序和换行。不要解释、不要总结、不要补全、不要改错别字。如果图里是测验题，把题号、题干、每个选项的字母和内容都抄全，一道题都不要漏。',
                  },
                  { type: 'image_url', image_url: { url: imageDataUrl } },
                ],
              },
            ],
            max_tokens: 7500,
            temperature: 0,
            stream: false,
            ...visionThinkParams(model),
          })),
          signal: timeoutSignal(90000, deps),
        })
        const status = Number(res.status) || 0
        const text = await readBody(res)
        const json = await readJsonSafe(res, text)
        if (status < 200 || status >= 300) {
          const raw = (json && json.error && json.error.message) || (json && json.message) || text.slice(0, 300)
          const rawStr = typeof raw === 'string' ? raw : JSON.stringify(raw)
          if (status === 400 && /reasoning_effort|enable_thinking|thinking_budget/i.test(rawStr) && attempt === 1) {
            const target = /reasoning_effort/i.test(rawStr) ? 'effort' : 'thinking'
            const bad = VISION_PARAM_BAD.get(model)
            if (!bad || !bad.has(target)) { markVisionParamBad(model, target); continue }
          }
          if (isVisionUnsupportedMessage(rawStr)) recordVisionCapability(base, model, false, 'recognizeImage')
          lastErr = `识图失败（HTTP ${status}）：${rawStr}`
          break
        }
        const out = clean(
          json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content
        )
        if (out) recordVisionCapability(base, model, true, 'recognizeImage')
        return { ok: Boolean(out), text: out, ms: Date.now() - t0, error: out ? '' : '识图返回空内容', model, tried }
      }
    } catch (e) {
      lastErr = `识图请求失败｜${router.describeFetchError(e, { timeoutLabel: '识图超时（90 秒）' })}`
    }
  }
  return { ok: false, text: '', ms: Date.now() - t0, error: lastErr || '识图失败', model: primary, tried }
}

// ---------- §3.10.5 / §3.10.6 能力探测 ----------

function isVisionModelNameByPattern(name) {
  const n = clean(name).toLowerCase()
  if (!n) return false
  return (
    /(^|[-_/])vl([-_\d.]|$)/.test(n) ||
    /vision|visual|multimodal/.test(n) ||
    /(^|[-_/])omni([-_\d.]|$)/.test(n) ||
    /\d+v(?:[-_.]|$)/.test(n) ||
    /(^|[-_/])v([-_.]|$)/.test(n) ||
    /ocr/.test(n) ||
    /^gpt-4o/.test(n) ||
    /^gpt-4.*vision/.test(n) ||
    /^claude-3/.test(n) ||
    /^gemini/.test(n) ||
    /internvl|llava|minicpm-v|cogvlm/.test(n)
  )
}

// 名称判定：先看实测确认名单与运行时能力缓存（真值），再看名称模式；
// 不再因「名字不在正则」就一律判非视觉（未知模型由 getVisionAvailability 放行尝试/探测）。
function isVisionModelName(name) {
  const n = clean(name).toLowerCase()
  if (!n) return false
  const base = normalizeModelBaseName(n)
  if (TEXT_ONLY_KNOWN_MODELS.has(base)) return false
  if (VISION_CAPABLE_KNOWN_MODELS.has(base)) return true
  const cached = lookupVisionCapability('', base)
  if (cached && typeof cached.canImage === 'boolean') return cached.canImage
  return isVisionModelNameByPattern(n)
}

async function listModelCapabilities(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.baseUrl !== undefined && p.baseUrl !== null && !clean(p.baseUrl)) {
    return { ok: false, error: 'API 地址不能为空' }
  }
  const s = loadSettings(deps)
  const base = clean(p.baseUrl || s.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const localBase = router.isLocalBaseUrl(base)
  if (p.apiKey !== undefined && p.apiKey !== null && !clean(p.apiKey) && !localBase) {
    return { ok: false, error: 'API Key 不能为空' }
  }
  const key = localKeyFor(base, p.apiKey || getKey(s, deps) || '')
  if (!key) return { ok: false, error: '还没有填 API Key' }
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/models`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      signal: timeoutSignal(15000, deps),
    })
    const text = await readBody(res)
    const status = Number(res.status) || 0
    const json = await readJsonSafe(res, text)
    if (status < 200 || status >= 300) {
      return { ok: false, error: `查询模型列表失败 HTTP ${status}：${JSON.stringify(json).slice(0, 160)}` }
    }
    const all = Array.isArray(json) ? json : ((json && (json.data || json.models)) || [])
    if (!Array.isArray(all) || !all.length) {
      return { ok: false, error: '上游没有返回可识别的模型列表（需要 {data:[...]} 或 {models:[...]} 或直接数组）' }
    }
    const models = []
    for (const x of all) {
      if (!x || typeof x !== 'object') continue
      const model = clean(x.model !== undefined && x.model !== null ? x.model : x.id)
      if (!model || !ID_OK.test(model)) continue
      const name = x.name || x.model || x.id || model
      const im = x.inference_metadata && typeof x.inference_metadata === 'object' ? x.inference_metadata : {}
      const hasModality = Object.prototype.hasOwnProperty.call(im, 'request_modality') && Array.isArray(im.request_modality)
      const req = hasModality ? im.request_modality : []
      const canImage = hasModality ? req.includes('Image') : isVisionModelName(model)
      if (hasModality) recordVisionCapability(base, model, canImage, 'models.request_modality')
      const canAudio = req.includes('Audio')
      const canVideo = req.includes('Video')
      const canText = hasModality ? req.includes('Text') : true
      const modelInfo = x.model_info && typeof x.model_info === 'object' ? x.model_info : {}
      const paramProfile = modelParamProfile(model)
      models.push({
        model,
        name,
        canImage,
        canAudio,
        canVideo,
        canText,
        capabilityUnknown: !hasModality,
        requestModality: req,
        capabilities: Array.isArray(x.capabilities) ? x.capabilities : [],
        contextWindow: modelInfo.context_window || Number(x.context_length) || Number(x.max_context_length) || Number(x.max_context_window) || null,
        description: String(x.description || '').slice(0, 120),
        supportsTemperature: paramProfile.supportsTemperature,
        supportsTopP: paramProfile.supportsTopP,
        supportsThinkingToggle: paramProfile.supportsThinkingToggle,
        forcedThinking: paramProfile.forcedThinking,
        minMaxTokens: paramProfile.minMaxTokens,
      })
    }
    return {
      ok: true,
      total: models.length,
      visionCount: models.filter((x) => x.canImage).length,
      visionCertainCount: models.filter((x) => x.canImage && !x.capabilityUnknown).length,
      visionUnknownCount: models.filter((x) => x.capabilityUnknown).length,
      textCount: models.filter((x) => x.canText).length,
      bothCount: models.filter((x) => x.canText && x.canImage).length,
      models,
    }
  } catch (e) {
    return { ok: false, error: router.describeFetchError(e, { timeoutLabel: '查询模型列表超时（15 秒）' }) }
  }
}

// ---------- §3.10.7 联网探针 ----------

function parseRecentDates(text, nowMs, daysBack) {
  const s = String(text === undefined || text === null ? '' : text)
  const now = Number(nowMs) > 0 ? Number(nowMs) : Date.now()
  const back = Number(daysBack) > 0 ? Number(daysBack) : 45
  const found = []
  const covered = []
  const fullRe = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?/g
  let m
  while ((m = fullRe.exec(s))) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    found.push({ y, mo, d, t: new Date(y, mo - 1, d).getTime() })
    covered.push([m.index, fullRe.lastIndex])
  }
  const shortRe = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g
  while ((m = shortRe.exec(s))) {
    const idx = m.index
    if (covered.some(([a, b]) => idx >= a && idx < b)) continue
    const mo = Number(m[1])
    const d = Number(m[2])
    const nowDate = new Date(now)
    let y = nowDate.getFullYear()
    let t = new Date(y, mo - 1, d).getTime()
    if (t > now) {
      y -= 1
      t = new Date(y, mo - 1, d).getTime()
    }
    found.push({ y, mo, d, t })
  }
  const lo = now - back * 86400000
  const hi = now + 2 * 86400000
  for (const f of found) f.inWin = f.t >= lo && f.t <= hi
  return { hit: found.some((f) => f.inWin), found }
}

// ---------- 问题25：对话连通性 / 模型原生搜索三态（独立、可缓存、不误判） ----------

async function probeChatConnectivity(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const base = clean(p.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const model = clean(p.model)
  const key = localKeyFor(base, p.apiKey)
  if (!/^https?:\/\//i.test(base)) return { ok: false, ms: 0, status: 0, base, model, reason: 'bad-base-url', error: 'API 地址须以 http:// 或 https:// 开头' }
  if (!key) return { ok: false, ms: 0, status: 0, base, model, reason: 'no-key', error: '还没有填 API Key' }
  if (!model) return { ok: false, ms: 0, status: 0, base, model, reason: 'no-model', error: '还没有填模型名' }
  const t0 = Date.now()
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(adaptChatBody({
        model,
        messages: [
          { role: 'system', content: '这是一次基础对话连通性测试。只回答最终答案，不要解释。' },
          { role: 'user', content: '1+1等于几？只回答数字。' },
        ],
        max_tokens: 64,
        temperature: 0,
        ...(router.isLocalBaseUrl(base) ? {} : { enable_thinking: false, reasoning_effort: 'none' }),
        stream: false,
      })),
      signal: timeoutSignal(30000, deps),
    })
    const ms = Date.now() - t0
    const status = Number(res.status) || 0
    const text = await readBody(res)
    const json = await readJsonSafe(res, text)
    if (status < 200 || status >= 300) {
      const raw = (json && json.error && json.error.message) || (json && json.message) || (json && json.error) || text.slice(0, 300)
      const msg = typeof raw === 'string' ? raw : JSON.stringify(raw)
      const cls = classifyHttpStatus(status, msg)
      return {
        ok: false,
        ms,
        status,
        base,
        model,
        reason: cls.reason,
        error: cls.text + (msg && msg !== cls.text ? `｜${String(msg).slice(0, 180)}` : ''),
      }
    }
    if (!json || !Array.isArray(json.choices)) {
      return { ok: false, ms, status, base, model, reason: 'bad-response', error: '返回 200 但不是 OpenAI 兼容格式（缺 choices 字段），请检查 Base URL' }
    }
    const msgObj = json.choices[0] && json.choices[0].message ? json.choices[0].message : {}
    const content = msgObj.content !== undefined && msgObj.content !== null ? String(msgObj.content) : ''
    const reasoning = msgObj.reasoning_content ? String(msgObj.reasoning_content) : ''
    const reply = content.trim()
    if (!reply) {
      return {
        ok: false,
        ms,
        status,
        base,
        model,
        reason: reasoning ? 'empty-reply-thinking' : 'empty-reply',
        error: reasoning ? '模型正文为空（只有思考内容），无法确认对话可用' : '模型返回空正文，无法确认对话可用',
      }
    }
    const answerOk = /(^|[^0-9])(2|二|两|two)([^0-9]|$)/i.test(reply)
    if (!answerOk) {
      return {
        ok: false,
        ms,
        status,
        base,
        model,
        reply: reply.slice(0, 60),
        reason: 'unexpected-reply',
        error: `模型回复「${reply.slice(0, 40)}」，未正确回答 1+1，对话能力异常`,
      }
    }
    return { ok: true, ms, status, base, model, reply: reply.slice(0, 60), reason: 'ok' }
  } catch (e) {
    const timeout = isTimeoutError(e)
    return {
      ok: false,
      ms: Date.now() - t0,
      status: 0,
      base,
      model,
      reason: timeout ? 'timeout' : 'network',
      error: router.describeFetchError(e, { timeoutLabel: '请求超时（30 秒）' }),
    }
  }
}

// 原生搜索能力缓存：key = `${base}|${modelBase}`，记录最近一次已确认结论（confirmed-supported / confirmed-unsupported）
const NATIVE_SEARCH_CACHE = new Map()

function nativeSearchCacheKey(base, model) {
  return `${visionCacheBase(base)}|${normalizeModelBaseName(model)}`
}

function resetNativeSearchCache() {
  NATIVE_SEARCH_CACHE.clear()
}

// 从响应结构里找明确的搜索证据（search_info / search_results / annotations / citations / references / tool_calls）
function collectSearchStructured(json) {
  const out = { found: false, kind: '', items: [] }
  if (!json || typeof json !== 'object') return out
  const pushItems = (arr) => {
    if (!Array.isArray(arr)) return
    for (const it of arr) {
      if (!it) continue
      if (typeof it === 'string') {
        out.items.push({ title: /^https?:\/\//i.test(it) ? '' : it.slice(0, 120), url: /^https?:\/\//i.test(it) ? it : '' })
        continue
      }
      if (typeof it === 'object') {
        const url = String(it.url || it.link || it.source_url || it.uri || '').trim()
        const title = String(it.title || it.name || it.site_name || it.snippet || it.content || '').trim()
        if (url || title) out.items.push({ title, url })
      }
    }
  }
  const choice = Array.isArray(json.choices) && json.choices[0] ? json.choices[0] : null
  const msg = choice && choice.message ? choice.message : null
  const candidates = [
    ['search_info', choice && choice.search_info],
    ['search_info', msg && msg.search_info],
    ['search_info', json.search_info],
    ['search_results', json.search_results],
    ['search_results', choice && choice.search_results],
    ['annotations', msg && msg.annotations],
    ['citations', msg && msg.citations],
    ['citations', choice && choice.citations],
    ['references', json.references],
    ['references', msg && msg.references],
  ]
  for (const [kind, val] of candidates) {
    if (!val) continue
    if (Array.isArray(val)) {
      if (!val.length) continue
      pushItems(val)
      if (out.items.length) { out.found = true; out.kind = kind; return out }
    } else if (typeof val === 'object') {
      const inner = val.search_results || val.results || val.items || val.sources || val.list || val.data
      if (Array.isArray(inner) && inner.length) {
        pushItems(inner)
        if (out.items.length) { out.found = true; out.kind = kind; return out }
      } else if (val.url || val.title || val.query) {
        out.items.push({ title: String(val.title || val.query || ''), url: String(val.url || '') })
        out.found = true
        out.kind = kind
        return out
      }
    } else if (typeof val === 'string' && val.trim()) {
      out.found = true
      out.kind = kind
      out.items.push({ title: val.trim().slice(0, 120), url: '' })
      return out
    }
  }
  const tc = msg && Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  if (tc.some((t) => /search|web|browse|google|bing/i.test(JSON.stringify(t || {})))) {
    out.found = true
    out.kind = 'tool_calls'
    out.items = tc.map((t) => ({ title: String((t && t.function && t.function.name) || 'search'), url: '' }))
  }
  return out
}

function parseJsonLoose(text) {
  const s = String(text || '').trim()
  if (!s) return null
  const fenced = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try { return JSON.parse(fenced) } catch {}
  const a = fenced.indexOf('{')
  const b = fenced.lastIndexOf('}')
  if (a >= 0 && b > a) {
    try { return JSON.parse(fenced.slice(a, b + 1)) } catch {}
  }
  return null
}

async function probeNativeSearch(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const base = clean(p.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const model = clean(p.model)
  const key = localKeyFor(base, p.apiKey)
  const testedAt = nowMsOf(deps)
  const cacheKey = nativeSearchCacheKey(base, model)
  const cached = NATIVE_SEARCH_CACHE.get(cacheKey) || null
  const startedAt = Date.now()
  const finish = (state, reason, evidence) => {
    let finalState = state
    let finalReason = reason
    let finalEvidence = evidence || ''
    let unstable = false
    let fromCache = false
    if (state === 'confirmed-supported' || state === 'confirmed-unsupported') {
      NATIVE_SEARCH_CACHE.set(cacheKey, { state, reason, evidence: finalEvidence, at: testedAt })
    } else if (cached && (cached.state === 'confirmed-supported' || cached.state === 'confirmed-unsupported')) {
      // 本次超时/空回复/限流等未确认：保留最近一次已确认结论并标记波动，避免整行结论来回翻转
      finalState = cached.state
      finalReason = cached.reason
      finalEvidence = cached.evidence
      unstable = true
      fromCache = true
    }
    return {
      state: finalState,
      reason: finalReason,
      evidence: finalEvidence,
      testedAt,
      at: fromCache ? cached.at : testedAt,
      cached: fromCache,
      unstable,
      probeState: state,
      probeReason: reason,
      ms: Date.now() - startedAt,
    }
  }
  if (!/^https?:\/\//i.test(base)) return finish('unknown', 'bad-base-url', '')
  if (!key) return finish('unknown', 'no-key', '')
  if (!model) return finish('unknown', 'no-model', '')
  // 本地模型不提供云端原生联网参数（enable_search），联网由应用端检索负责
  if (router.isLocalBaseUrl(base)) return finish('confirmed-unsupported', 'local-no-native-search', '')
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(adaptChatBody({
        model,
        messages: [
          { role: 'system', content: '你是联网能力检测探针。只输出 JSON，不要解释、不要 Markdown 代码块。' },
          { role: 'user', content: '请使用联网搜索查询今天的最新科技新闻，并只输出 JSON：{"hasSearch":true或false,"evidence":["标题或链接"]}。如果无法联网或没有搜索结果，输出 {"hasSearch":false,"evidence":[]}。' },
        ],
        max_tokens: 1024,
        temperature: 0,
        enable_thinking: false,
        enable_search: true,
        stream: false,
      })),
      signal: timeoutSignal(45000, deps),
    })
    const status = Number(res.status) || 0
    const text = await readBody(res)
    const json = await readJsonSafe(res, text)
    if (status < 200 || status >= 300) {
      const raw = (json && json.error && json.error.message) || (json && json.message) || (json && json.error) || text.slice(0, 300)
      const msg = typeof raw === 'string' ? raw : JSON.stringify(raw)
      // 只有服务端明确拒绝搜索参数时才判「确认不支持」；鉴权/额度/限流/5xx 一律未确认，不误判
      if (status === 400 && /enable_search|search.*(not\s*support|unsupported|invalid)|(not\s*support|unsupported).*search|不支持.*(搜索|联网)|搜索.*不支持/i.test(msg)) {
        return finish('confirmed-unsupported', 'api-rejected', msg.slice(0, 120))
      }
      const cls = classifyHttpStatus(status, msg)
      return finish('unknown', `http-${cls.reason}`, msg.slice(0, 120))
    }
    const msgObj = json && json.choices && json.choices[0] && json.choices[0].message ? json.choices[0].message : {}
    const content = msgObj.content !== undefined && msgObj.content !== null ? String(msgObj.content).trim() : ''
    const structured = collectSearchStructured(json)
    if (structured.found) {
      const items = structured.items.slice(0, 3).map((x) => x.url || x.title).filter(Boolean).join('；')
      return finish('confirmed-supported', `structured:${structured.kind}`, items.slice(0, 160))
    }
    if (!content) return finish('unknown', 'empty-reply', '')
    const parsed = parseJsonLoose(content)
    if (parsed && typeof parsed === 'object') {
      const ev = Array.isArray(parsed.evidence) ? parsed.evidence.map((x) => String(x || '').trim()).filter(Boolean) : []
      const hasUrl = ev.some((x) => /https?:\/\/[^\s]+/i.test(x))
      if (parsed.hasSearch === true && ev.length && hasUrl) {
        return finish('confirmed-supported', 'probe-json-evidence', ev.slice(0, 3).join('；').slice(0, 160))
      }
      if (parsed.hasSearch === true) return finish('unknown', 'probe-no-url-evidence', ev.join('；').slice(0, 120))
      return finish('unknown', 'probe-says-no', '')
    }
    return finish('unknown', 'parse-failed', content.slice(0, 80))
  } catch (e) {
    const timeout = isTimeoutError(e)
    return finish('unknown', timeout ? 'timeout' : 'network', errMessage(e).slice(0, 80))
  }
}

function legacyWebOf(native) {
  const n = native && typeof native === 'object' ? native : {}
  const state = n.state || 'unknown'
  return {
    tested: true,
    canSearch: state === 'confirmed-supported',
    reason: state === 'confirmed-supported' ? 'ok' : state === 'confirmed-unsupported' ? 'no-web-ability' : (n.reason || 'unknown'),
    evidence: n.evidence || '',
    nativeState: state,
    nativeReason: n.reason || '',
    unstable: Boolean(n.unstable),
  }
}

async function probeWebSearch(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const s = loadSettings(deps)
  const base = clean(p.baseUrl || s.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const model = clean(p.model || s.model || DEFAULT_MODEL)
  const key = localKeyFor(base, p.apiKey || getKey(s, deps) || '')
  const fetchImpl = getFetch(deps)
  const out = { tested: false, canSearch: false, reason: 'probe-failed', evidence: '' }
  if (router.isLocalBaseUrl(base)) { out.reason = 'local-no-native-search'; return out }

  async function ask(q, sysCtx) {
    const body = adaptChatBody({
      model,
      messages: sysCtx
        ? [{ role: 'system', content: sysCtx }, { role: 'user', content: q }]
        : [{ role: 'user', content: q }],
      stream: false,
      max_tokens: 1600,
      enable_thinking: false,
      enable_search: true,
    })
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: timeoutSignal(90000, deps),
    })
    const text = await readBody(res)
    const json = await readJsonSafe(res, text)
    const content = clean(
      json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content
    )
    return { status: Number(res.status) || 0, text: content }
  }

  try {
    const baseProbe = await ask('1+1等于几？只回答数字。')
    const baseAlive = /2/.test(baseProbe.text)

    let realDate = ''
    try {
      const tr = await fetchImpl('https://time.is/zh/China', { signal: timeoutSignal(15000, deps) })
      if (tr && tr.ok) {
        const html = await readBody(tr)
        const dm = html.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
        if (dm) realDate = `${dm[1]}年${dm[2]}月${dm[3]}日`
      }
    } catch {}

    if (realDate) {
      out.tested = true
      out.timeSource = 'time.is'
      out.realDate = realDate
      const withCtx = await ask('今天是几月几号？')
      const newsProbe = await ask('最近有什么国际大事？')
      out.evidence = `权威时间源=${realDate}（time.is）｜日期题回复：${withCtx.text.slice(0, 30)}｜时效题回复：${newsProbe.text.slice(0, 40)}`
      if (!withCtx.text) {
        out.canSearch = false
        out.reason = 'empty-reply'
        out.tested = false
        return out
      }
      const dm = realDate.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/)
      const y = dm[1]
      const mo = Number(dm[2])
      const d = Number(dm[3])
      const hitA = new RegExp(`(^|[^0-9])${mo}\\s*月\\s*${d}\\s*[日号]`).test(withCtx.text)
      const hitB = new RegExp(`${y}\\s*[年\\-./]\\s*${mo}\\s*[月\\-./]\\s*${d}`).test(withCtx.text)
      const hit = hitA || hitB
      const pd = parseRecentDates(newsProbe.text, nowMsOf(deps), 45)
      out.newsDates = pd.found
      out.newsHit = pd.hit
      out.evidence += `｜时效题判定=${pd.hit ? '命中' : '未命中'}`
      if (hit && pd.hit) {
        out.canSearch = true
        out.reason = 'ok'
        return out
      }
      if (!baseAlive) {
        out.canSearch = false
        out.reason = 'model-unreliable'
        return out
      }
      out.canSearch = false
      out.reason = hit && !pd.hit ? 'guess-date' : 'no-web-ability'
      return out
    }

    // 兜底路径：time.is 取不到权威时间
    const now = new Date(nowMsOf(deps))
    const y = now.getFullYear()
    const m = now.getMonth() + 1
    const d = now.getDate()
    const DATE_Q = `今天是几月几号？只回答日期，格式如 ${y}年${m}月${d}日。不知道就说不知道，不要猜。`
    const dateProbe = await ask(DATE_Q)
    out.tested = true
    out.evidence = `日期题回复：${dateProbe.text.slice(0, 60)}`
    if (!dateProbe.text) {
      out.canSearch = false
      out.reason = 'empty-reply'
      out.tested = false
      return out
    }
    const reExact = new RegExp(`${y}\\s*[年\\-./]\\s*${m}\\s*[月\\-./]\\s*${d}`)
    const allTexts = [dateProbe.text]
    const hits = [reExact.test(dateProbe.text)]
    for (let i = 0; i < 2; i++) {
      const r = await ask(DATE_Q)
      allTexts.push(r.text)
      hits.push(reExact.test(r.text))
    }
    out.evidence = `日期题 3 次回复：${allTexts.join('｜').slice(0, 120)}`
    const nt = await ask('最近有什么国际大事？')
    const pd = parseRecentDates(nt.text, nowMsOf(deps), 45)
    out.newsHit = pd.hit
    out.newsDates = pd.found
    out.evidence += `｜时效题回复：${nt.text.slice(0, 40)}`
    if (hits.every(Boolean) && pd.hit) {
      out.canSearch = true
      out.reason = 'ok'
      return out
    }
    if (hits.some(Boolean)) {
      out.canSearch = false
      out.reason = 'guess-date'
      return out
    }
    if (!baseAlive) {
      out.canSearch = false
      out.reason = 'model-unreliable'
      out.evidence = '对照题未通过，无法判定联网能力'
      return out
    }
    out.canSearch = false
    out.reason = /不知道|无法|不能|没有.*(信息|结果|联网)/.test(dateProbe.text) ? 'no-web-ability' : 'wrong-date'
    return out
  } catch (e) {
    return { tested: false, canSearch: false, reason: 'probe-failed', evidence: errMessage(e).slice(0, 80) }
  }
}

// ---------- §3.10.1 ~ §3.10.3 连通性测试 ----------

async function testConnection(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.baseUrl !== undefined && p.baseUrl !== null && !clean(p.baseUrl)) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API 地址不能为空' }
  }
  const s = loadSettings(deps)
  const base = clean(p.baseUrl || s.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const localBase = router.isLocalBaseUrl(base)
  if (p.apiKey !== undefined && p.apiKey !== null && !clean(p.apiKey) && !localBase) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API Key 不能为空' }
  }
  const modelName = clean(p.model || s.model || DEFAULT_MODEL)
  const key = localKeyFor(base, p.apiKey || getKey(s, deps) || '')
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, ms: 0, base, model: modelName, error: 'API 地址须以 http:// 或 https:// 开头' }
  }
  if (!key) return { ok: false, ms: 0, base, model: modelName, error: '还没有填 API Key' }
  if (!modelName) return { ok: false, ms: 0, base, model: modelName, error: '还没有填模型名' }

  const t0 = Date.now()
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(adaptChatBody({
        model: modelName,
        messages: [
          { role: 'system', content: '这是一次连通性测试，只回复两个字：可用' },
          { role: 'user', content: '请回复：可用' },
        ],
        max_tokens: 32,
        temperature: 0,
        stream: false,
      })),
      signal: timeoutSignal(30000, deps),
    })
    const ms = Date.now() - t0
    const status = Number(res.status) || 0
    const text = await readBody(res)
    const json = await readJsonSafe(res, text)
    if (status < 200 || status >= 300) {
      const raw = (json && json.error && json.error.message) || (json && json.message) || (json && json.error) || text.slice(0, 300)
      const msg = typeof raw === 'string' ? raw : JSON.stringify(raw)
      const isModelIssue = /model/i.test(msg) && !/(endpoint|url|path|route)\s*(not found|does not exist)/i.test(msg)
      let hint = ''
      if (status === 401) hint = 'API Key 不对或已过期'
      else if (status === 403) hint = /quota|FreeTierOnly|insufficient|balance/i.test(msg) ? '这个模型的免费额度用完了' : '这把 Key 没有权限用这个模型'
      else if (status === 404) {
        hint = isModelIssue
          ? `没有「${modelName}」这个模型名，或者这把 Key 没开通它。点模型名右边箭头，从清单里挑一个（例如 deepseek-v4.1-flash-1214）；清单里没有的名字，服务商也不认`
          : '接口地址有误：需以 /v1 结尾，且不含 /chat/completions'
      } else if (status === 429) hint = '请求太频繁或额度用尽'
      else if (status >= 500) hint = '服务端临时故障，稍后再试'
      return { ok: false, ms, status, base, model: modelName, error: hint ? `${hint}｜${msg}` : (msg || `HTTP ${status}`) }
    }
    const reply = json && json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : undefined
    const replyText = reply === undefined || reply === null ? '' : String(reply)
    if (!replyText && !(json && json.choices)) {
      return { ok: false, ms, status, base, model: modelName, error: '返回 200 但非 OpenAI 兼容格式（缺 choices 字段），请检查 Base URL' }
    }
    return { ok: true, ms, status, base, model: modelName, reply: replyText.trim() }
  } catch (e) {
    return {
      ok: false,
      ms: Date.now() - t0,
      base,
      model: modelName,
      error: router.describeFetchError(e, { timeoutLabel: '请求超时（30 秒）' }),
    }
  }
}

async function testVision(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.baseUrl !== undefined && p.baseUrl !== null && !clean(p.baseUrl)) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API 地址不能为空' }
  }
  const s = loadSettings(deps)
  const inputBase = p.baseUrl !== undefined && p.baseUrl !== null ? p.baseUrl : (s.baseUrl || '')
  const base = clean(String(inputBase).trim() || s.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const localBase = router.isLocalBaseUrl(base)
  if (p.apiKey !== undefined && p.apiKey !== null && !clean(p.apiKey) && !localBase) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API Key 不能为空' }
  }
  const inputKey = p.apiKey !== undefined && p.apiKey !== null ? p.apiKey : (getKey(s, deps) || '')
  const key = localKeyFor(base, String(inputKey).trim() || getKey(s, deps) || '')
  const model = clean(p.model)
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, ms: 0, base, model, error: '识图地址须以 http:// 或 https:// 开头' }
  }
  if (!key) return { ok: false, ms: 0, base, model, error: '未填写识图 API Key（与对话模型同厂商时可留空）' }
  if (!model) return { ok: false, ms: 0, base, model, error: '还没有填识图模型名', visionState: 'unknown', reason: 'no-model' }

  // 问题25：随机纯色测试图 + 校验回复颜色；只有明确模态拒绝才缓存「不支持」，空正文/超时/答错只算未确认
  const img = pickVisionTestImage(deps)
  const baseMeta = { base, model, testedColor: img.name, testedColorKey: img.key }
  const t0 = Date.now()
  try {
    const fetchImpl = getFetch(deps)
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(adaptChatBody({
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '这张图是什么颜色？只回答颜色名称。' },
              { type: 'image_url', image_url: { url: img.png } },
            ],
          },
        ],
        max_tokens: 64,
        temperature: 0,
        ...(router.isLocalBaseUrl(base) ? {} : { enable_thinking: false, reasoning_effort: 'none' }),
        stream: false,
      })),
      signal: timeoutSignal(60000, deps),
    })
    const ms = Date.now() - t0
    const status = Number(res.status) || 0
    const text = await readBody(res)
    const json = await readJsonSafe(res, text)
    if (status < 200 || status >= 300) {
      const raw = (json && json.error && json.error.message) || (json && json.message) || (json && json.error) || text.slice(0, 300)
      const msg = typeof raw === 'string' ? raw : JSON.stringify(raw)
      let hint = ''
      if (status === 401) hint = 'Key 不对或已过期'
      else if (status === 403) hint = /quota|FreeTierOnly|insufficient|balance/i.test(msg) ? '这个视觉模型的免费额度用完了' : '这把 Key 没有权限用这个视觉模型'
      else if (status === 404) hint = '地址或模型名不对（有的厂商视觉模型路径不同）'
      else if (status === 429) hint = '请求太频繁或额度用尽'
      else if (status >= 500) hint = '服务端临时故障'
      else if (/height.*width|image size|resolution|too small/i.test(msg)) hint = '测试图片尺寸不符合该模型要求（可换用其他模型试）'
      else if (/does not support|not support.*image|invalid.*model.*type|multimodal/i.test(msg)) hint = '这个模型不支持图片输入，请换一个视觉模型'
      else if (/image|vision/i.test(msg)) hint = '识图请求被拒（详见下方原始错误）'
      // 只有服务端明确以 400/422 拒绝图片模态时才缓存「不支持」；鉴权/额度/5xx 等一律 error，不误判
      const unsupported = (status === 400 || status === 422) && isVisionUnsupportedMessage(msg)
      if (unsupported) recordVisionCapability(base, model, false, 'testVision')
      let visionState = 'error'
      let reason = 'vision-http-error'
      if (unsupported) { visionState = 'unsupported'; reason = 'not-vision-model' }
      else if (/quota|额度|FreeTierOnly|insufficient|balance/i.test(msg) || status === 429 || status === 403) reason = 'vision-quota'
      else if (/height.*width|image size|resolution|too small/i.test(msg)) reason = 'image-rejected'
      else if (status === 401) reason = 'auth'
      else if (status === 404) reason = 'model-not-found'
      else if (status >= 500) reason = 'server'
      return {
        ok: false,
        ms,
        status,
        ...baseMeta,
        error: hint ? `${hint}｜${msg}` : (msg || `HTTP ${status}`),
        detail: msg,
        visionState,
        reason,
      }
    }
    if (!json || !Array.isArray(json.choices)) {
      return { ok: false, ms, status, ...baseMeta, error: '返回 200 但非 OpenAI 兼容格式（缺 choices 字段），请检查地址', visionState: 'unknown', reason: 'bad-response' }
    }
    const msgObj = json.choices[0] && json.choices[0].message ? json.choices[0].message : {}
    const replyText = msgObj.content !== undefined && msgObj.content !== null ? String(msgObj.content).trim() : ''
    if (!replyText) {
      return {
        ok: false,
        ms,
        status,
        ...baseMeta,
        error: msgObj.reasoning_content ? '模型正文为空（只有思考内容），无法确认识图能力' : '模型返回空正文，无法确认识图能力',
        visionState: 'unknown',
        reason: 'empty-reply',
      }
    }
    if (!visionReplyMatchesColor(replyText, img.key)) {
      return {
        ok: false,
        ms,
        status,
        ...baseMeta,
        reply: replyText.slice(0, 60),
        error: `模型回复「${replyText.slice(0, 30)}」，与测试图颜色（${img.name}）不符，不能确认可识图`,
        visionState: 'unknown',
        reason: 'mismatch',
      }
    }
    recordVisionCapability(base, model, true, 'testVision')
    return { ok: true, ms, status, ...baseMeta, reply: replyText.trim().slice(0, 60), visionState: 'capable', reason: 'ok' }
  } catch (e) {
    const timeout = isTimeoutError(e)
    return {
      ok: false,
      ms: Date.now() - t0,
      ...baseMeta,
      error: router.describeFetchError(e, { timeoutLabel: '请求超时（60 秒）' }),
      visionState: 'unknown',
      reason: timeout ? 'timeout' : 'network',
    }
  }
}

async function testConnectionOrVision(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  if (p.baseUrl !== undefined && p.baseUrl !== null && !clean(p.baseUrl)) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API 地址不能为空', reason: 'bad-base-url' }
  }
  const s = loadSettings(deps)
  const base = clean(p.baseUrl || s.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const localBase = router.isLocalBaseUrl(base)
  if (p.apiKey !== undefined && p.apiKey !== null && !clean(p.apiKey) && !localBase) {
    return { ok: false, ms: 0, base: '', model: clean(p.model), error: 'API Key 不能为空', reason: 'no-key' }
  }
  const rawKey = String(p.apiKey !== undefined && p.apiKey !== null ? p.apiKey : (s.apiKey || '')).trim()
  if (rawKey && !localBase && !/^sk-/i.test(rawKey) && rawKey.length < 100) {
    return {
      ok: false,
      ms: 0,
      base: clean(p.baseUrl),
      model: clean(p.model),
      error: `这看起来不是 API Key（主流服务商的 Key 以 sk- 开头，当前是「${rawKey.slice(0, 4)}…」，共 ${rawKey.length} 个字符）。请到服务商控制台的「API-KEY」页面重新复制完整 Key`,
      reason: 'bad-key-format',
      isVisionModel: false,
      vision: false,
      visionState: 'unknown',
      visionReason: 'bad-key-format',
      nativeSearch: { state: 'unknown', reason: 'bad-key-format', evidence: '', testedAt: nowMsOf(deps), at: 0, cached: false, unstable: false },
    }
  }
  const model = clean(p.model || s.model || DEFAULT_MODEL)
  const apiKey = localKeyFor(base, p.apiKey !== undefined && p.apiKey !== null ? p.apiKey : (getKey(s, deps) || ''))

  // 1) 能力表元数据（只作为识图能力的强证据；未知则真图实测）
  let capabilityKnown = null
  try {
    const cap = await listModelCapabilities({ baseUrl: p.baseUrl || base, apiKey }, deps)
    if (cap && cap.ok && Array.isArray(cap.models)) {
      const hit = cap.models.find((x) => x.model === model)
      if (hit && !hit.capabilityUnknown) capabilityKnown = !!hit.canImage
    }
  } catch {}

  // 2) A. 基础对话连通性（固定 1+1，不靠猜）
  const chat = await probeChatConnectivity({ baseUrl: p.baseUrl || base, apiKey, model }, deps)
  if (!chat.ok) {
    if (capabilityKnown === false) recordVisionCapability(base, model, false, 'models.request_modality')
    const nativeSearch = { state: 'unknown', reason: 'skipped-chat-failed', evidence: '', testedAt: nowMsOf(deps), at: 0, cached: false, unstable: false }
    return {
      ok: false,
      ms: chat.ms,
      status: chat.status,
      base,
      model,
      reply: chat.reply || '',
      error: chat.error,
      detail: chat.error,
      reason: chat.reason,
      chat,
      visionState: capabilityKnown === false ? 'unsupported' : 'unknown',
      visionReason: capabilityKnown === false ? 'not-vision-model' : 'skipped-chat-failed',
      visionError: capabilityKnown === false ? '非识图模型，换一个试试吧' : '',
      visionMs: 0,
      isVisionModel: capabilityKnown === false ? false : null,
      vision: false,
      nativeSearch,
      web: legacyWebOf(nativeSearch),
      webSearchOk: null,
    }
  }

  // 3) B. 识图能力：真发随机纯色图并校验回复（每个模型独立测，不短路其它模型）
  let visionRes
  if (capabilityKnown === false) {
    recordVisionCapability(base, model, false, 'models.request_modality')
    visionRes = { ok: false, ms: 0, visionState: 'unsupported', reason: 'not-vision-model', error: '非识图模型，换一个试试吧' }
  } else {
    visionRes = await testVision({ baseUrl: p.baseUrl || base, apiKey, model }, deps)
  }
  let visionState = visionRes.visionState || (visionRes.ok ? 'capable' : 'unknown')
  let visionReason = visionRes.reason || (visionRes.ok ? 'ok' : 'unknown')
  let visionUnstable = false
  const visionProbeState = visionState
  const visionProbeReason = visionReason
  // 已确认可识图的缓存不因单次超时/空回复被降级：保留最近已确认结论并标记波动
  if (visionState === 'unknown' || visionState === 'error') {
    const cachedCap = lookupVisionCapability(base, model)
    if (cachedCap && cachedCap.canImage === true) {
      visionUnstable = true
      visionState = 'capable'
      visionReason = 'cached-unstable'
    }
  }
  const isVisionModel = visionState === 'capable' ? true : visionState === 'unsupported' ? false : null
  const capRec = lookupVisionCapability(base, model)

  // 4) C. 模型原生联网搜索三态（独立缓存、保留最近已确认结论）
  const nativeSearch = await probeNativeSearch({ baseUrl: p.baseUrl || base, apiKey, model }, deps)
  const webSearchOk = nativeSearch.state === 'confirmed-supported' ? true : nativeSearch.state === 'confirmed-unsupported' ? false : null

  return {
    ok: true,
    ms: chat.ms + (Number(visionRes.ms) || 0),
    status: chat.status,
    base,
    model,
    reply: chat.reply || visionRes.reply || '',
    chat,
    visionState,
    visionReason,
    visionUnstable,
    visionProbeState,
    visionProbeReason,
    visionAt: capRec && capRec.at ? capRec.at : 0,
    visionError: visionRes.error || '',
    visionDetail: visionRes.detail || '',
    visionMs: Number(visionRes.ms) || 0,
    visionReply: visionRes.reply || '',
    testedColor: visionRes.testedColor || '',
    isVisionModel,
    vision: visionState === 'capable',
    nativeSearch,
    web: legacyWebOf(nativeSearch),
    webSearchOk,
  }
}

// ---------- §3.10.9 上下文窗口探测 ----------

const CAP_CACHE = new Map()

const KNOWN_CAPACITY = {
  'deepseek-v4.1-flash': 128000,
  'deepseek-v4.1': 128000,
  'deepseek-v4': 128000,
  'deepseek-v3.1': 128000,
  'deepseek-v3': 128000,
  'deepseek-r1': 128000,
  'deepseek-chat': 64000,
  'deepseek-reasoner': 64000,
  'qwen3.8-max': 1000000,
  'qwen3.5-122b': 1000000,
  'qwen3.5-max': 1000000,
  'qwen3': 128000,
  'qwen2.5': 128000,
  'glm-5': 128000,
  'glm-4': 128000,
  'moonshot-v1-128k': 128000,
  'moonshot-v1-32k': 32000,
  'moonshot-v1-8k': 8000,
}

function originOf(base) {
  return String(base || '')
    .trim()
    .replace(/\/compatible-mode\/v\d+\/?$/i, '')
    .replace(/\/v\d+\/?$/i, '')
    .replace(/\/+$/, '')
}

function capacityByModelName(model) {
  const m = clean(model).toLowerCase()
  if (!m) return null
  const keys = Object.keys(KNOWN_CAPACITY).sort((a, b) => b.length - a.length)
  for (const k of keys) {
    if (m.includes(k)) return { key: k, contextWindow: KNOWN_CAPACITY[k] }
  }
  return null
}

// 同步读取已探测/缓存的上下文容量（不发起网络请求）；供聊天裁剪等同步路径消费 model:capacity 的真实结果
function peekModelCapacity(baseUrl, model) {
  const base = clean(baseUrl).replace(/\/+$/, '')
  const m = clean(model)
  if (!base || !m) return null
  const hit = CAP_CACHE.get(`${base}|${m}`)
  return hit ? { ...hit } : null
}

function defaultCompressAt(maxInput) {
  const n = Number(maxInput) || 0
  if (n >= 500000) return 85
  if (n >= 200000) return 82
  if (n >= 100000) return 80
  return 75
}

async function probeModelCapacity(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const base = clean(p.baseUrl).replace(/\/+$/, '')
  const key = localKeyFor(base, p.apiKey)
  const model = clean(p.model)
  if (!base || !key || !model) {
    return { ok: false, contextWindow: 0, maxInput: 0, maxOutput: 0, source: '', error: 'missing-config' }
  }
  const cacheKey = `${base}|${model}`
  if (CAP_CACHE.has(cacheKey)) return { ...CAP_CACHE.get(cacheKey) }

  const fetchImpl = getFetch(deps)
  const finish = (result) => {
    CAP_CACHE.set(cacheKey, result)
    return { ...result }
  }
  const getJson = async (url, timeoutMs) => {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${key}` },
        signal: timeoutSignal(timeoutMs, deps),
      })
      const text = await readBody(res)
      // 这里统一容错解析：不要求状态码绝对 200，只要 JSON 符合形状就采信
      return await readJsonSafe(res, text)
    } catch {
      return null
    }
  }

  // 1) 百炼原生（权威）
  try {
    const origin = originOf(base)
    const j = await getJson(`${origin}/api/v1/models?page_size=200`, 20000)
    const arr = j && j.output && Array.isArray(j.output.models) ? j.output.models : []
    const hit = arr.find((x) => x && (x.model === model || x.name === model)) ||
      arr.find((x) => x && x.model && (model.startsWith(x.model) || x.model.startsWith(model)))
    const info = hit && hit.model_info && typeof hit.model_info === 'object' ? hit.model_info : null
    if (info) {
      const cw = Number(info.context_window) || 0
      const mi = Number(info.max_input_tokens) || cw
      const mo = Number(info.max_output_tokens) || 0
      if (cw > 0 || mi > 0) {
        return finish({
          ok: true,
          contextWindow: cw || mi,
          maxInput: mi || cw,
          maxOutput: mo,
          source: 'api:/api/v1/models#model_info',
          error: '',
        })
      }
    }
  } catch {}

  // 2) OpenAI 兼容 /models/{id}
  try {
    const j = await getJson(`${base}/models/${encodeURIComponent(model)}`, 15000)
    const env = j && j.extra_info && j.extra_info.default_envs && typeof j.extra_info.default_envs === 'object'
      ? j.extra_info.default_envs
      : {}
    const mi = Number(env.max_input_tokens) || 0
    const mo = Number(env.max_output_tokens) || 0
    const total = Number(env.max_tokens) || 0
    if (mi > 0) {
      return finish({
        ok: true,
        contextWindow: total || mi,
        maxInput: mi,
        maxOutput: mo,
        source: 'api:/models/{id}#default_envs(可能非真实容量)',
        error: '',
      })
    }
  } catch {}

  // 3) OpenRouter 风格 /models
  try {
    const j = await getJson(`${base}/models`, 15000)
    const arr = j && Array.isArray(j.data) ? j.data : []
    const hit = arr.find((x) => x && (x.id === model || x.model === model))
    const ctx = Number(hit && hit.context_length) || Number(hit && hit.max_context_length) || 0
    if (ctx > 0) {
      return finish({
        ok: true,
        contextWindow: ctx,
        maxInput: ctx,
        maxOutput: 0,
        source: 'api:/models#context_length',
        error: '',
      })
    }
  } catch {}

  // 4) 内置表按模型名（最长 key 优先）
  const builtin = capacityByModelName(model)
  if (builtin) {
    return finish({
      ok: true,
      contextWindow: builtin.contextWindow,
      maxInput: builtin.contextWindow,
      maxOutput: 0,
      source: 'builtin:model-name',
      error: '',
    })
  }

  return finish({ ok: false, contextWindow: 0, maxInput: 0, maxOutput: 0, source: '', error: 'not-found' })
}

// 识图能力可用性：第103轮起只有一套主模型（+ 备用降级链），不再有独立「高级识图模型」。
// 只有被探测/元数据明确判为非视觉的模型才拦截（reason=no-vision-model）；未知模型允许尝试请求，
// 失败时由调用方给出清晰错误，绝不因名字不在正则就一律 blocked，也不把图片交给非视觉模型乱猜。
function getVisionAvailability(sIn, deps) {
  const s = sIn && typeof sIn === 'object' ? sIn : loadSettings(deps)
  let chatPrimary = ''
  try { chatPrimary = clean(router.resolveChatModels(s).primary) } catch {}
  if (!chatPrimary) chatPrimary = clean(s.model) || clean(DEFAULT_MODEL)
  const apiKey = clean(getKey(s, deps) || router.resolveKey(s))
  const baseUrl = clean(s.baseUrl || DEFAULT_BASE_URL)

  const capOf = (name) => {
    const base = normalizeModelBaseName(name)
    if (!base) return { supported: null, source: 'empty' }
    const cached = lookupVisionCapability(baseUrl, name)
    if (cached && typeof cached.canImage === 'boolean') {
      return { supported: cached.canImage, source: cached.source || 'cache' }
    }
    if (TEXT_ONLY_KNOWN_MODELS.has(base)) return { supported: false, source: 'known-text-only' }
    if (VISION_CAPABLE_KNOWN_MODELS.has(base)) return { supported: true, source: 'known-vision-model' }
    if (isVisionModelNameByPattern(name)) return { supported: true, source: 'name-pattern' }
    return { supported: null, source: 'unknown' }
  }

  const chatCap = capOf(chatPrimary)
  // 明确 false 才拦截；true 或 unknown（允许尝试请求）均放行
  const chatVisionSupported = chatCap.supported !== false
  let ok = false
  let reason = ''
  let visionFallbackModel = ''
  if (!apiKey) reason = 'no-key'
  else if (chatVisionSupported) ok = true
  else {
    // 第104轮（v1.15.6 §19）：主模型为纯文本时，若备用模型（model2/model3）中存在已确认支持视觉的多模态模型，可作为识图兜底
    try {
      const backups = [clean(s.model2), clean(s.model3)].filter(Boolean)
      for (const b of backups) {
        const bc = capOf(b)
        if (bc.supported === true) { visionFallbackModel = b; break }
      }
    } catch {}
    if (visionFallbackModel) ok = true
    else reason = 'no-vision-model'
  }
  return {
    ok,
    reason,
    chatPrimary,
    chatVision: chatVisionSupported && Boolean(chatPrimary),
    chatVisionKnown: chatCap.supported === true,
    chatVisionSource: chatCap.source,
    configuredVisionModel: visionFallbackModel,
    visionFallbackModel,
    independent: Boolean(visionFallbackModel),
    sameNonVision: false,
    model: chatVisionSupported ? chatPrimary : (visionFallbackModel || chatPrimary),
    apiKey,
    baseUrl,
    visionSource: chatVisionSupported ? chatCap.source : (visionFallbackModel ? 'backup-vision-model' : chatCap.source),
  }
}

function visionUnavailableNotice(info, opts) {
  const i = info && typeof info === 'object' ? info : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const chat = clean(i.chatPrimary) || '当前主模型'
  const detail = clean(o.detail)
  const tail = detail ? `\n识图失败原因：${detail.slice(0, 160)}` : ''
  if (i.reason === 'no-key') {
    return '未配置模型 API Key，无法读取截图。请打开「设置 → API 设置」填写接口地址与 API Key 后再试。'
  }
  if (o.failed || o.mode === 'failed') {
    return `当前模型「${chat}」读取这张截图失败，无法安全回答图片问题。请打开「设置 → API 设置」确认主模型支持视觉且 Key 可用（可点「连接测试」验证）后重试，或先把截图里的文字复制成文字提问。${tail}\n（为避免模型对图片乱猜，本次没有把截图交给不支持识图的模型。）`
  }
  return `当前主模型「${chat}」不支持图片输入，暂时无法读取这张截图里的内容。\n请打开「设置 → API 设置」把主模型更换为支持视觉的多模态模型（例如 Qwen4-Max 或 Qwen-VL 系列；可用「连接测试」确认）后重试；也可以先把截图里的文字复制出来用文字提问。\n（截图不会交给不支持图片输入的模型，本次已跳过模型调用，避免得到猜测回答。）`
}

module.exports = {
  PNG_TEST,
  VISION_TEST_IMAGES,
  pickVisionTestImage,
  visionReplyMatchesColor,
  classifyHttpStatus,
  KNOWN_PROVIDERS,
  DASHSCOPE_MODELS,
  MIN_MAX_TOKENS,
  TEXT_ONLY_KNOWN_MODELS,
  VISION_CAPABLE_KNOWN_MODELS,
  VISION_CAP_CACHE,
  recordVisionCapability,
  lookupVisionCapability,
  resetVisionCapabilityCache,
  NATIVE_SEARCH_CACHE,
  resetNativeSearchCache,
  probeChatConnectivity,
  probeNativeSearch,
  modelParamProfile,
  adaptChatBody,
  KNOWN_CAPACITY,
  providerByBaseUrl,
  providerByKey,
  guessProvider,
  fetchModels,
  pool,
  probeModels,
  explainProbeFailure,
  isVisionModelName,
  isVisionModelNameByPattern,
  listModelCapabilities,
  parseRecentDates,
  probeWebSearch,
  testConnection,
  testVision,
  testConnectionOrVision,
  VISION_PARAM_BAD,
  visionThinkParams,
  markVisionParamBad,
  recognizeImage,
  getVisionAvailability,
  visionUnavailableNotice,
  probeModelCapacity,
  peekModelCapacity,
  defaultCompressAt,
  originOf,
  capacityByModelName,
}
