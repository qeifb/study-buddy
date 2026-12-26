'use strict'

// B02 主进程 AI 侧基础设施（009 轮落地真实 chat）：
// - SSE 流式解析（createSSEParser / parseSSEStream），保留给外部复用
// - AI 中止注册表（AI_ABORTS / abortAiChat），按 chatId 精确中止
// - chat(payload, options)：薄层编排，把 B15 的三份能力串起来
//     1) core/ai-chat.js::runChat        —— 请求体构造 / HTTP / SSE 解析 / 400 重试 / 收尾判空
//     2) core/router.js::chatWithFallback —— 主备模型切换 / 错误中文化 / 可切换判据
//     3) core/providers.js::recognizeImage —— 有图时先逐字抄图（OCR 两步走）
//   本文件不重复实现请求构造/流式解析/重试，只做：参数整理、图像预处理、事件 emit、
//   中止控制、usage/reasoning 收集与结构化终态返回（成功 / 中止 / 失败均不静默）。

const { StringDecoder } = require('node:string_decoder')
const aiChat = require('./ai-chat')
const router = require('./router')
const providers = require('./providers')
const chatFlow = require('./chat-flow')
const abortUtils = require('./abort-utils')

const AI_ABORTS = new Map()

function createSSEParser(onEvent) {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let eventType = ''
  let dataLines = []
  let lastEventId = ''
  let retry = null

  function dispatch() {
    if (!dataLines.length) {
      eventType = ''
      retry = null
      return
    }
    const ev = { event: eventType || 'message', data: dataLines.join('\n') }
    if (lastEventId) ev.id = lastEventId
    if (retry !== null) ev.retry = retry
    eventType = ''
    dataLines = []
    retry = null
    if (typeof onEvent === 'function') {
      try { onEvent(ev) } catch {}
    }
  }

  function processLine(line) {
    if (line === '') {
      dispatch()
      return
    }
    if (line.startsWith(':')) return
    const idx = line.indexOf(':')
    const field = idx === -1 ? line : line.slice(0, idx)
    let value = idx === -1 ? '' : line.slice(idx + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventType = value
    else if (field === 'data') dataLines.push(value)
    else if (field === 'id') lastEventId = value
    else if (field === 'retry') {
      const n = Number(value)
      if (Number.isFinite(n)) retry = n
    }
  }

  function feed(text, final) {
    buffer += text
    while (true) {
      const m = /\r\n|\r|\n/.exec(buffer)
      if (!m) break
      if (!final && m[0] === '\r' && m.index === buffer.length - 1) break
      const line = buffer.slice(0, m.index)
      buffer = buffer.slice(m.index + m[0].length)
      processLine(line)
    }
  }

  function push(chunk) {
    if (chunk === undefined || chunk === null) return
    if (typeof chunk === 'string') feed(chunk, false)
    else feed(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)), false)
  }

  function end(chunk) {
    if (chunk !== undefined && chunk !== null) push(chunk)
    feed(decoder.end(), true)
    if (buffer.length) {
      processLine(buffer)
      buffer = ''
    }
    dispatch()
  }

  return { push, end }
}

async function* parseSSEStream(stream) {
  const queue = []
  let notify = null
  const parser = createSSEParser((ev) => {
    queue.push(ev)
    if (notify) {
      const fn = notify
      notify = null
      fn()
    }
  })
  for await (const chunk of stream) {
    parser.push(chunk)
    while (queue.length) yield queue.shift()
  }
  parser.end()
  while (queue.length) yield queue.shift()
}

function registerAiAbort(chatId, controller) {
  if (!chatId || !controller || typeof controller.abort !== 'function') return false
  AI_ABORTS.set(String(chatId), controller)
  return true
}

function abortAiChat(chatId) {
  const key = chatId ? String(chatId) : ''
  let aborted = 0
  if (key) {
    const ctl = AI_ABORTS.get(key)
    if (ctl) {
      try { ctl.abort() } catch {}
      AI_ABORTS.delete(key)
      aborted++
    }
  } else {
    for (const [k, ctl] of AI_ABORTS) {
      try { ctl.abort() } catch {}
      AI_ABORTS.delete(k)
      aborted++
    }
  }
  return {
    ok: aborted > 0,
    message: aborted > 0 ? '已停止生成' : '当前没有正在生成的回答',
  }
}

// ---------- 设置 / 路由便捷出口（供外部模块兼容调用） ----------

function readSettings() {
  try {
    const mod = require('./settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function hasKey(settings) {
  try {
    return router.hasKey(settings && typeof settings === 'object' ? settings : readSettings())
  } catch {
    return false
  }
}

function resolveChatModels(settings) {
  try {
    return router.resolveChatModels(settings && typeof settings === 'object' ? settings : readSettings())
  } catch {
    return { primary: router.DEFAULT_MODEL, model2: '', model3: '', advanced: false }
  }
}

function readDefaults() {
  try {
    const mod = require('./settings')
    if (mod && typeof mod.getDefaults === 'function') return mod.getDefaults() || {}
    if (mod && mod.DEFAULTS && typeof mod.DEFAULTS === 'object') return JSON.parse(JSON.stringify(mod.DEFAULTS))
  } catch {}
  return {}
}

// T02：统一解析对话配置（把分散在 settings / providers / router / ipc/ai 的能力收口到 core/ai.js）
// 入参：空（读当前设置）、原始 settings 对象、或 { settings?, task? }
// 返回：不含 API Key 明文的路由/能力摘要；chat()、ai:route 等统一从这里取配置。
function resolveChatSettings(input) {
  const opts = input && typeof input === 'object' ? input : {}
  const settingsLike = ['baseUrl', 'model', 'apiKey', 'aiMode', 'model2', 'model3', 'visionModel']
  const looksLikeSettings = settingsLike.some((k) => Object.prototype.hasOwnProperty.call(opts, k))
  const raw = opts.settings && typeof opts.settings === 'object'
    ? opts.settings
    : looksLikeSettings
      ? opts
      : readSettings()
  const task = opts.task || 'chat'
  const defaults = readDefaults()
  const merged = { ...defaults, ...(raw && typeof raw === 'object' ? raw : {}) }
  // 第103轮：单模型形态——旧 modelMode/advModels 字段即使存在也不参与路由
  delete merged.modelMode
  delete merged.advModels
  // 空 baseUrl/model 一律回落默认值（显式传空串也不得覆盖默认）
  if (!String(merged.baseUrl || '').trim()) merged.baseUrl = router.DEFAULT_BASE_URL
  if (!String(merged.model || '').trim()) merged.model = router.DEFAULT_MODEL

  const cm = router.resolveChatModels(merged)
  const vc = router.resolveVisionConfig(merged)
  const picked = router.pickModelForTask(task, merged)
  const keyOk = router.hasKey(merged)

  return {
    ok: true,
    // 与 ai:route 旧返回形状兼容的字段
    primary: cm.primary,
    model2: cm.model2,
    model3: cm.model3,
    advanced: false,
    visionModel: vc.model,
    baseUrl: vc.baseUrl,
    hasKey: keyOk,
    task: picked.task,
    model: picked.model,
    fallbacks: picked.fallbacks,
    source: picked.source,
    // 统一后的补充配置（不含 Key 明文）
    chatModel: cm.primary,
    visionBaseUrl: vc.baseUrl,
    aiMode: merged.aiMode,
    chatModels: cm,
    // 注意：router.resolveVisionConfig 会带 apiKey，这里只暴露非敏感字段
    vision: { model: vc.model, baseUrl: vc.baseUrl },
  }
}

// ---------- chat 内部工具 ----------

function cleanText(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

function buildUsage(usageInput, elapsedMs) {
  const src = usageInput && typeof usageInput === 'object' ? usageInput : {}
  const promptTokens = Number(src.promptTokens) || 0
  const completionTokens = Number(src.completionTokens) || 0
  const totalTokens = Number(src.totalTokens) || promptTokens + completionTokens
  const estimated = src.estimated === undefined ? !Number(src.totalTokens) : Boolean(src.estimated)
  let tps = Number(src.tps) || 0
  if (!tps && completionTokens > 0 && elapsedMs > 0) {
    tps = Number((completionTokens / (elapsedMs / 1000)).toFixed(1))
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    estimated,
    tps,
    cachedTokens: Number(src.cachedTokens) || 0,
    cachedSupported: Boolean(src.cachedSupported),
    reasoningTokens: Number(src.reasoningTokens) || 0,
  }
}

function buildRunDeps(settings, options) {
  const opt = options && typeof options === 'object' ? options : {}
  return {
    readSettings: () => settings,
    resolveKey: (s) => router.resolveKey(s && typeof s === 'object' ? s : settings),
    fetch: typeof opt.fetch === 'function' ? opt.fetch : undefined,
    log: typeof opt.log === 'function' ? opt.log : undefined,
    sleep: typeof opt.sleep === 'function' ? opt.sleep : undefined,
    timeoutMs: opt.timeoutMs,
    tokenStats: opt.tokenStats,
    AbortSignal: opt.AbortSignal,
    makeSignal: typeof opt.makeSignal === 'function' ? opt.makeSignal : undefined,
    buildContext: typeof opt.buildContext === 'function' ? opt.buildContext : undefined,
  }
}

function makeEmit(options) {
  const opt = options && typeof options === 'object' ? options : {}
  return function emit(event) {
    if (!event || typeof event !== 'object') return
    if (typeof opt.emit === 'function') {
      try { opt.emit(event) } catch {}
    }
  }
}

function makeDeltaHandler(options, payload, sink, emit) {
  const opt = options && typeof options === 'object' ? options : {}
  const p = payload && typeof payload === 'object' ? payload : {}
  const userOnDelta =
    typeof opt.onDelta === 'function'
      ? opt.onDelta
      : typeof p.onDelta === 'function'
        ? p.onDelta
        : null
  return function handleDelta(delta, kind) {
    const text = delta === undefined || delta === null ? '' : String(delta)
    if (!text) return
    const k = kind === 'reasoning' ? 'reasoning' : 'content'
    if (k === 'reasoning') sink.reasoning += text
    else sink.content += text
    if (!sink.firstTokenMs) {
      sink.firstTokenMs = Math.max(0, Date.now() - sink.t0)
      emit({ type: 'stage', stage: 'streaming', firstTokenMs: sink.firstTokenMs })
    }
    emit({ type: 'delta', kind: k, text })
    if (userOnDelta) {
      try { userOnDelta(text, k) } catch {}
    }
  }
}

// 从 messages 的 content 数组中提取图片并剥离 image_url（web-ask 截图提问把截图放在 messages 里，
// 不是顶层 payload.image；剥离后交给统一的图片预处理，防止 image_url 直接落到非视觉模型）
function extractImagesFromMessages(messages) {
  const images = []
  const out = []
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || typeof m !== 'object' || !Array.isArray(m.content)) { out.push(m); continue }
    const texts = []
    let hadImage = false
    for (const c of m.content) {
      if (!c) continue
      if (c.type === 'image_url' || c.type === 'input_image' || c.type === 'image') {
        let u = ''
        if (typeof c.image_url === 'string') u = c.image_url
        else if (c.image_url && typeof c.image_url.url === 'string') u = c.image_url.url
        else if (typeof c.url === 'string') u = c.url
        if (u) { images.push(u); hadImage = true }
        continue
      }
      if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text)
    }
    if (hadImage) out.push({ ...m, content: texts.join('\n') })
    else out.push(m)
  }
  return { images, messages: out }
}

function lastUserTextOf(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (!m || m.role !== 'user') continue
    if (typeof m.content === 'string') return m.content
    if (Array.isArray(m.content)) {
      const part = m.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
      return part ? part.text : ''
    }
    return ''
  }
  return ''
}

// 替换最后一条 user 消息（没有则追加）；保留其余历史；system 附注单独追加
function replaceLastUserMessage(messages, buildContent, note) {
  const list = []
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (m && typeof m === 'object') list.push({ ...m })
  }
  let hit = false
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (!m || m.role !== 'user') continue
    const textPart = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? ((m.content.find((c) => c && c.type === 'text' && typeof c.text === 'string') || {}).text || '') : '')
    list[i] = { ...m, content: buildContent(textPart) }
    hit = true
    break
  }
  if (!hit) list.push({ role: 'user', content: buildContent('') })
  if (note) list.push({ role: 'system', content: note })
  return list
}

// 图片两步走（对齐原版 main.js）：① 视觉模型逐字抄图 ② 文本模型作答；
// 只有「主模型自身支持视觉」或「应用内置识图引擎可用」才处理图片；
// 两者都不满足时给出明确配置引导并跳过模型调用，绝不把 image_url 交给非视觉模型自由发挥。
async function prepareImageInput(payload, settings, options, emit) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const baseMessages = Array.isArray(p.messages) ? p.messages : []
  const img = typeof chatFlow.normalizeImage === 'function' ? chatFlow.normalizeImage(p.image) : ''
  if (!img) return { image: false, ocr: false, messages: baseMessages }

  emit({ type: 'stage', stage: 'vision' })
  const visionDeps = {
    readSettings: () => settings,
    resolveKey: (s) => router.resolveKey(s && typeof s === 'object' ? s : settings),
    fetch: options && typeof options.fetch === 'function' ? options.fetch : undefined,
  }
  const avail = providers.getVisionAvailability(settings, visionDeps)
  if (!avail.ok) {
    return {
      image: true,
      ocr: false,
      messages: baseMessages,
      blocked: true,
      reason: avail.reason || 'no-vision-model',
      notice: providers.visionUnavailableNotice(avail),
      chatPrimary: avail.chatPrimary || '',
      chatVision: Boolean(avail.chatVision),
      visionModel: avail.model || '',
    }
  }

  let ocr = { ok: false, text: '', error: '' }
  // 第104轮（v1.15.6 §19）：转码逐帧识图直通——多模态主模型（或已确认可用的多模态备用模型）直接把帧图 image_url 交给视觉模型，
  // 绕过「先调 recognizeImage 逐字抄图 → 只要抄出≥10字就只回传纯文字、图片不再发送」的 OCR-first 短路，避免丢失 visual。
  const visionDirect = p.visionDirect === true || (p.skipPersona === true && String(p.tokenKind || '') === 'vision')
  if (visionDirect) {
    const fallbackVisionModel = cleanText(avail.visionFallbackModel || '')
    const useModel = !avail.chatVision ? (fallbackVisionModel || cleanText(avail.model)) : ''
    return {
      image: true,
      ocr: false,
      visionDirect: true,
      messages: replaceLastUserMessage(
        baseMessages,
        (textPart) => [
          { type: 'text', text: textPart || '请观察这张图片。' },
          { type: 'image_url', image_url: { url: img } },
        ],
        '',
      ),
      chatPrimary: avail.chatPrimary || '',
      chatVision: Boolean(avail.chatVision),
      visionModel: avail.model || '',
      ...(useModel ? { modelOverride: useModel } : {}),
    }
  }
  try {
    ocr = await providers.recognizeImage(img, visionDeps)
  } catch (e) {
    ocr = { ok: false, text: '', error: e && e.message ? e.message : String(e) }
  }

  const ocrText = typeof chatFlow.getUsableOcrText === 'function' ? chatFlow.getUsableOcrText(ocr) : ''
  const noteWithOcr = chatFlow.buildImageNote({ img: true, ocrText })
  if (ocrText) {
    return {
      image: true,
      ocr: true,
      messages: replaceLastUserMessage(
        baseMessages,
        (textPart) => `【下面是我从图片里抄下来的文字】\n${ocrText}\n\n【我的问题】${textPart || '（我只发了图片，没打字。请根据图里的内容判断我想问什么，直接回答。）'}`,
        noteWithOcr,
      ),
      chatPrimary: avail.chatPrimary || '',
      chatVision: Boolean(avail.chatVision),
      visionModel: avail.model || '',
    }
  }

  // OCR 不可用：仅当识图引擎给出了独立视觉模型（与主模型不同）时，单独让它描述图片
  const chatPrimary = cleanText(avail.chatPrimary)
  const visionModel = cleanText(avail.model)
  let desc = ''
  let descError = ''
  if (avail.independent && visionModel && visionModel.toLowerCase() !== chatPrimary.toLowerCase()) {
    try {
      emit({ type: 'stage', stage: 'vision', text: '正在用识图模型读图…' })
      desc = await aiChat.runChat(
        {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: '请客观描述这张图片的全部可见内容：有文字就逐字抄下；是题目就抄出题干与选项；是图表就说明结构与关键数值。只描述，不要回答问题。',
                },
                { type: 'image_url', image_url: { url: img } },
              ],
            },
          ],
          model: visionModel,
          maxTokens: 6000,
          coursePrompt: false,
          skipPersona: true,
          enableSearch: false,
        },
        buildRunDeps(settings, options),
      )
    } catch (e) {
      desc = ''
      descError = e && e.message ? e.message : String(e)
    }
  }
  const descText = cleanText(desc)
  const noteNoOcr = chatFlow.buildImageNote({ img: true, ocrText: '' })
  if (descText) {
    return {
      image: true,
      ocr: false,
      messages: replaceLastUserMessage(
        baseMessages,
        (textPart) => `【识图模型对该图片的描述】\n${descText}\n\n【我的问题】${textPart || '（我只发了图片，没打字。请根据上面的描述判断我想问什么，直接回答。）'}`,
        noteNoOcr,
      ),
      chatPrimary: avail.chatPrimary || '',
      chatVision: Boolean(avail.chatVision),
      visionModel: avail.model || '',
    }
  }

  // 主模型本身支持视觉：可以把图直接挂给对话模型（安全）
  if (avail.chatVision) {
    return {
      image: true,
      ocr: false,
      messages: replaceLastUserMessage(
        baseMessages,
        (textPart) => [
          {
            type: 'text',
            text: textPart || '（我只发了图片，没有打字。请先看清图里是什么，再判断我大概想问什么：是题目就直接作答，是讲义/板书就讲清要点。）',
          },
          { type: 'image_url', image_url: { url: img } },
        ],
        noteNoOcr,
      ),
      chatPrimary: avail.chatPrimary || '',
      chatVision: true,
      visionModel: avail.model || '',
    }
  }

  // 配了独立识图模型但读图失败，且对话主力不支持视觉：绝不把图交给非视觉模型，明确提示失败原因
  const detail = descError || (ocr && ocr.error) || ''
  return {
    image: true,
    ocr: false,
    messages: baseMessages,
    blocked: true,
    reason: 'vision-failed',
    notice: providers.visionUnavailableNotice(avail, { failed: true, detail }),
    chatPrimary: avail.chatPrimary || '',
    chatVision: false,
    visionModel: avail.model || '',
  }
}

// ---------- chat：真实实现（薄层） ----------
//
// 签名：chat(payload, options) => Promise<终态对象>（永不抛异常，失败返回 { ok:false, error }）
//
// payload（来自 ipc/chat.js 的 ai:chat 或 outline/review 直接调用）：
//   { chatId?, messages: [{role, content}], image?, forceCourse?,
//     model?, maxTokens?, temperature?, enableSearch?, enableThinking?,
//     reasoningEffort?, coursePrompt?, skipPersona?, onDelta? }
// options（可选）：
//   { emit?: (event) => void, onDelta?: (text, kind) => void,
//     fetch?, readSettings?, log?, sleep?, timeoutMs?, tokenStats? }
//
// 成功返回：
//   { ok:true, reply, context:[], sources:[], vision, ocr, model,
//     elapsedMs, firstTokenMs, usage:{promptTokens,completionTokens,totalTokens,estimated,tps},
//     contextChars, webSearch:false, noWebReason:'', reasoning? }
// 中止返回：
//   { ok:true, aborted:true, reply:已生成部分, reasoning?, model, elapsedMs, firstTokenMs, usage, ... }
// 失败返回：
//   { ok:false, error:中文错误文案, aborted:false, model, elapsedMs, firstTokenMs }
//
// 流式事件（通过 options.emit 发给 ipc/chat.js → ai:event）：
//   { type:'stage', stage:'vision'|'thinking'|'streaming'|'model-switch', text?, firstTokenMs? }
//   { type:'delta', kind:'content'|'reasoning', text }
// 统一截断终态判据（跟随 ai-chat.isTruncatedFinishReason：length / max_tokens；保留上游 finishReason 原串）
function isTruncatedFinishReason(reason) {
  try {
    if (typeof aiChat.isTruncatedFinishReason === 'function') return Boolean(aiChat.isTruncatedFinishReason(reason))
  } catch {}
  return reason === 'length' || reason === 'max_tokens'
}

async function chat(payload, options) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const opt = options && typeof options === 'object' ? options : {}
  const t0 = Date.now()
  const emit = makeEmit(opt)
  const sink = { content: '', reasoning: '', firstTokenMs: 0, t0 }
  const elapsed = () => Math.max(0, Date.now() - t0)

  let settings = {}
  try {
    settings = typeof opt.readSettings === 'function' ? opt.readSettings() || {} : readSettings()
  } catch {
    settings = {}
  }

  const chatId = cleanText(p.chatId)
  let controller = null
  try {
    controller = new AbortController()
  } catch {
    controller = { signal: undefined, abort() {} }
  }
  if (chatId) registerAiAbort(chatId, controller)
  // 调用方外部 AbortSignal（原版 ai.js chat({signal}) 契约；proofread/media 取消依赖它）
  let externalSignal = null
  let onExternalAbort = null
  if (p.signal && typeof p.signal.addEventListener === 'function') {
    externalSignal = p.signal
    onExternalAbort = () => { try { controller.abort() } catch {} }
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  let usedModel = cleanText(p.model)
  let preparedImage = false
  let preparedOcr = false
  // 这些状态在 catch 的中止返回里也会被引用，必须声明在 try 之外（B1：避免 catch 访问 try 内 let 抛 ReferenceError）
  let courseSources = []
  let courseChars = 0
  let projectSourceCount = 0
  const isAborted = () => Boolean(
    (controller && controller.signal && controller.signal.aborted) ||
    (externalSignal && externalSignal.aborted),
  )
  const buildAborted = () => {
    const elapsedMs = elapsed()
    const partial = aiChat.stripSearchTags(String(sink.content || ''))
    const abortFinishReason = typeof aiChat.getLastFinishReason === 'function' ? aiChat.getLastFinishReason() : null
    const abortTruncated = isTruncatedFinishReason(abortFinishReason)
    return {
      ok: true,
      aborted: true,
      reply: partial,
      context: courseSources,
      sources: courseSources,
      vision: preparedImage,
      ocr: preparedOcr,
      model: usedModel || '',
      elapsedMs,
      firstTokenMs: sink.firstTokenMs || 0,
      usage: buildUsage(aiChat.getLastUsage(), elapsedMs),
      contextChars: courseChars,
      webSearch: false,
      noWebReason: '',
      reasoning: sink.reasoning || undefined,
      finishReason: abortFinishReason || null,
      truncated: abortTruncated,
      projectId: cleanText(p.projectId) || null,
      projectSourceCount,
    }
  }

  try {
    if (!router.hasKey(settings)) {
      let primary = ''
      try { primary = router.resolveChatModels(settings).primary || '' } catch {}
      return {
        ok: false,
        error: '未配置模型 API Key，请在左下角「设置」中填写',
        aborted: false,
        model: primary,
        elapsedMs: elapsed(),
        firstTokenMs: 0,
      }
    }
    emit({ type: 'stage', stage: 'thinking' })
    const log = (text) => {
      try {
        if (typeof opt.log === 'function') return opt.log(String(text))
        if (typeof aiChat.defaultLog === 'function') aiChat.defaultLog(String(text))
      } catch {}
    }
    // 调用方 tokenKind（B07 三视图/专家前向标记；options 或 payload 二选一传入）与 task 回退分桶
    const tokenKind = cleanText(p.tokenKind || (opt && opt.tokenKind) || '')
    const taskKind = cleanText(p.task || (opt && opt.task) || '')

    // ① 图片预处理（providers.recognizeImage / 识图转述）
    // 图片可能来自顶层 payload.image（聊天/专家），也可能来自 messages 里的 image_url（web-ask 截图提问）
    let imageForPrep = ''
    try { imageForPrep = chatFlow && typeof chatFlow.normalizeImage === 'function' ? chatFlow.normalizeImage(p.image) : '' } catch { imageForPrep = '' }
    let workMessages = Array.isArray(p.messages) ? p.messages : []
    if (!imageForPrep) {
      const scan = extractImagesFromMessages(workMessages)
      if (scan.images.length) {
        imageForPrep = scan.images[0]
        workMessages = scan.messages
      }
    }
    let prepared = { image: false, ocr: false, messages: workMessages }
    // Bug43 运行时防线：按任务校验模型配置，缺能力时不向服务商发请求
    try {
      const req = require('./model-requirements')
      if (imageForPrep) {
        const g = req.runtimeGuard(settings, 'vision')
        if (!g.ok) {
          if (isAborted()) return buildAborted()
          return {
            ok: true, reply: g.message, context: [], sources: [], vision: true, ocr: false,
            model: '', elapsedMs: elapsed(), firstTokenMs: 0,
            usage: buildUsage(null, 0), contextChars: 0, webSearch: false, noWebReason: g.code,
            reasoning: '', finishReason: null, truncated: false,
            visionBlocked: true, visionReason: g.code, needsVisionConfig: true,
            projectId: cleanText(p.projectId) || null, projectSourceCount,
          }
        }
      } else {
        const g = req.runtimeGuard(settings, 'chat')
        if (!g.ok) {
          return { ok: false, error: g.message, aborted: false, model: '', elapsedMs: elapsed(), firstTokenMs: 0, guardCode: g.code }
        }
      }
    } catch {}
    if (imageForPrep) {
      prepared = await prepareImageInput({ ...p, image: imageForPrep, messages: workMessages }, settings, opt, emit)
      preparedImage = Boolean(prepared.image)
      preparedOcr = Boolean(prepared.ocr)
      // 主模型为纯文本但配置了多模态备用模型：本次识图直连备用视觉模型
      if (prepared && prepared.modelOverride) usedModel = cleanText(prepared.modelOverride)
    }
    // 未配置可用识图模型 / 识图模型读图失败：明确提示用户，不让非视觉模型对图片自由作答
    if (prepared && prepared.blocked) {
      if (isAborted()) return buildAborted()
      const notice = String(prepared.notice || '当前主模型不支持图片输入，请打开「设置 → API 设置」更换支持视觉的模型后重试；也可以先复制截图里的文字再提问。')
      try { log(`[ai:vision] 跳过模型调用 reason=${prepared.reason || 'no-vision-model'}（未把截图交给不支持识图的模型）`) } catch {}
      try { emit({ type: 'stage', stage: 'vision', text: '未配置可用的识图模型，已返回配置引导' }) } catch {}
      return {
        ok: true,
        reply: notice,
        context: [],
        sources: [],
        vision: true,
        ocr: false,
        model: '',
        elapsedMs: elapsed(),
        firstTokenMs: 0,
        usage: buildUsage(null, 0),
        contextChars: 0,
        webSearch: false,
        noWebReason: prepared.reason || 'no-vision-model',
        reasoning: '',
        finishReason: null,
        truncated: false,
        visionBlocked: true,
        visionReason: prepared.reason || 'no-vision-model',
        needsVisionConfig: true,
      }
    }

    // ①.5 联网主链判定（对齐原版 main.js）：无图文本按需启用联网；模型自搜为主力、应用检索为兜底
    const hasImage = Boolean(imageForPrep || preparedImage)
    const question = chatFlow && typeof chatFlow.lastUserContent === 'function'
      ? chatFlow.lastUserContent(Array.isArray(workMessages) ? workMessages : [])
      : ''
    const qsHasUrl = chatFlow && typeof chatFlow.hasUrl === 'function' ? chatFlow.hasUrl(question) : /https?:\/\//i.test(question)
    const askPage = chatFlow && typeof chatFlow.detectAskPage === 'function' ? chatFlow.detectAskPage(question, hasImage) : false
    const mainChat = p.skipPersona !== true

    // 主对话课程日志上下文装配（对齐原版 main.js 的 buildCourseContext 编排）：
    // 只在主对话、且未显式关闭时注入；结构化调用（proofread/vision/total 的 skipPersona:true）绝不注入。
    let courseCtx = null
    if (mainChat && p.coursePrompt !== false && p.courseContext !== false) {
      try {
        const ctxMod = require('./chat-context')
        if (ctxMod && typeof ctxMod.buildCourseContext === 'function') {
          const plain = (Array.isArray(workMessages) ? workMessages : []).map((m) => {
            let c = ''
            if (m && typeof m.content === 'string') c = m.content
            else if (m && Array.isArray(m.content)) {
              const part = m.content.find((x) => x && x.type === 'text' && typeof x.text === 'string')
              c = part ? part.text : ''
            }
            return { role: m && m.role === 'assistant' ? 'assistant' : 'user', content: c }
          })
          courseCtx = ctxMod.buildCourseContext({
            chatId: chatId,
            messages: plain,
            max: hasImage ? 2 : 3,
            forceChapterId: cleanText(p.forceCourse || p.forceChapterId || ''),
          }, {
            log: (t) => { try { if (typeof opt.log === 'function') opt.log(String(t)) } catch {} },
          })
          if (courseCtx && typeof courseCtx.text === 'string' && courseCtx.text.trim()) {
            prepared.messages = [{ role: 'system', content: courseCtx.text }, ...prepared.messages]
            courseChars = courseCtx.text.length
          }
          if (courseCtx && Array.isArray(courseCtx.picked)) {
            courseSources = courseCtx.picked.map((l) => ({
              title: l.title || '',
              chapterId: l.chapterId || '',
              file: l.file || '',
              duration: l.duration || '',
              kind: l.kind || 'course',
              course: l.course || '',
              segments: l.segments || 0,
              auto: Boolean(courseCtx.autoPicked),
            }))
          }
        }
      } catch {}
    }
    // ①.6 项目素材上下文（Bug6）：项目对话优先使用该项目的关联素材，项目之间不串用
    if (mainChat && p.projectId && p.courseContext !== false) {
      try {
        const projectsCore = require('./projects')
        const pr = typeof projectsCore.getProject === 'function' ? projectsCore.getProject(String(p.projectId), {}) : null
        if (pr && pr.ok && pr.project && Array.isArray(pr.project.sources) && pr.project.sources.length) {
          const sourcesCore = require('./sources')
          const parts = []
          for (const sid of pr.project.sources.slice(0, 4)) {
            try {
              const sr = typeof sourcesCore.readSource === 'function' ? sourcesCore.readSource(String(sid), { maxChars: 2200 }, {}) : null
              if (sr && sr.ok && sr.text) parts.push({ id: String(sid), title: sr.title || String(sid), text: String(sr.text).slice(0, 2200), kind: sr.kind || '' })
            } catch {}
          }
          if (parts.length) {
            const ctxText = '以下是与当前学习项目关联的素材（仅来自本项目，请优先依据这些素材回答；素材不足时请如实说明）：\n' + parts.map((x, i) => `[项目素材 ${i + 1}] ${x.title}\n${x.text}`).join('\n\n')
            prepared.messages = [{ role: 'system', content: ctxText }, ...prepared.messages]
            courseChars += ctxText.length
            projectSourceCount = parts.length
            const info = parts.map((x) => ({ title: x.title, file: x.id, kind: x.kind || 'project', project: true }))
            courseSources = info.concat(courseSources)
          }
        }
      } catch {}
    }
    // ①.7 课程记录索引（Total.md）维护（第106轮）：按「设置 → 其他设置 → 课程记录索引 → 检查频率」
    // （默认每次对话前 = 1）在提问前做一次日志完整性检查并按需补齐摘要；结构化调用（skipPersona）不触发。
    if (mainChat && p.skipPersona !== true && p.skipTotalCheck !== true) {
      try {
        const tr = require('./total-refresh')
        if (tr && typeof tr.checkBeforeAsk === 'function') {
          // v1.17.1：离线模式不得调用 AI 补摘要——只做索引完整性检查，不传 chat（total-refresh 仅在 chat 为函数时才会调模型）
          const offlineMode = String(settings && settings.aiMode || '') === 'offline'
          const ck = await tr.checkBeforeAsk({
            chat: offlineMode ? undefined : async (o) => chat(Object.assign({}, o, { skipPersona: true }), { readSettings: () => settings, log }),
            settings,
            say: (stage, text) => { try { log(`[total:${stage || ''}] ${text || ''}`) } catch {} },
          })
          if (ck && ck.check) {
            const integ = ck.integrity || {}
            log(`[ai:chat] 课程记录索引检查完成 clean=${Boolean(integ.clean)} 索引=${integ.total || 0} 篇/日志=${integ.files || 0} 篇 补齐=${(ck.repaired && ck.repaired.added) || 0}`)
          }
        }
      } catch (e) {
        log(`[ai:chat] 课程记录索引检查失败：${String((e && e.message) || e).slice(0, 120)}`)
      }
      if (isAborted()) return buildAborted()
    }
    // wantWeb 主链判据统一由 chatFlow.decideWantWeb 决定（七条件公式）；
    // 显式 enableSearch === true（结构化调用，如校对/视觉）仍走模型自带搜索。
    const smallTalkQuestion = Boolean(chatFlow && typeof chatFlow.isSmallTalk === 'function' && chatFlow.isSmallTalk(question))
    let wantWeb = false
    if (!hasImage && p.enableSearch !== false && (mainChat || p.enableSearch === true)) {
      if (p.enableSearch === true) {
        wantWeb = true
      } else if (smallTalkQuestion) {
        // 问候 / 身份 / 能力询问绝不联网检索，避免检索到无关内容后带偏身份与回答
        wantWeb = false
      } else {
        const want = chatFlow && typeof chatFlow.decideWantWeb === 'function'
          ? chatFlow.decideWantWeb({
              hasImage,
              pageCtx: false,
              named: Boolean(p.named) || Boolean(courseCtx && courseCtx.named),
              metaAsk: Boolean(p.metaAsk) || Boolean(courseCtx && courseCtx.metaAsk),
              noHit: Boolean(courseCtx && courseCtx.noHit),
              weakHit: Boolean(courseCtx && courseCtx.weakHit),
              qsHasUrl,
              askPage,
              question,
            })
          : { wantWeb: !askPage || qsHasUrl }
        wantWeb = Boolean(want && want.wantWeb)
      }
    }
    const webSearch = Boolean(wantWeb && router.hasKey(settings))
    // 结构化调用（proofread/vision/total 等 skipPersona:true）不走主对话的 URL 预抓取与应用侧联网兜底；
    // 它们显式 enableSearch:true 时仍按原版把 enable_search 发给模型本身。
    const appWebGuard = mainChat || p.appWebFallback === true
    let injectedReal = false
    let preRetrieved = null
    let retrieveErr = ''
    if (webSearch && qsHasUrl && appWebGuard) {
      try {
        let retrieveFn = typeof opt.retrieve === 'function' ? opt.retrieve : null
        if (!retrieveFn) {
          const ws = require('./websearch')
          retrieveFn = ws && typeof ws.retrieve === 'function' ? ws.retrieve : null
        }
        const sig = controller ? controller.signal : null
        const fb = retrieveFn ? await abortUtils.awaitWithAbort(retrieveFn(question, { signal: sig }), sig) : null
        if (fb && fb.ok) {
          injectedReal = true
          preRetrieved = fb
          log(`[ai:chat] 联网检索成功 via=${fb.via || '-'} tried=${JSON.stringify(fb.tried || [])}`)
          try {
            const sysText = chatFlow && typeof chatFlow.buildUrlRetrievedSystem === 'function'
              ? chatFlow.buildUrlRetrievedSystem({ question, retrieved: fb, ctx: {} })
              : ''
            if (sysText) prepared.messages = [{ role: 'system', content: sysText }, ...prepared.messages]
          } catch {}
        } else {
          retrieveErr = String((fb && fb.error) || 'unknown')
          log(`[ai:chat] 联网检索失败 tried=${JSON.stringify((fb && fb.tried) || [])}`)
        }
      } catch (e) {
        if (abortUtils.isUserAbort(e, controller && controller.signal)) return buildAborted()
        retrieveErr = String(e && e.message ? e.message : e)
        log(`[ai:chat] 联网检索异常 ${retrieveErr.slice(0, 120)}`)
      }
    }

    // ② 组装 runChat 参数（请求构造 / SSE 解析 / 400 重试都在 ai-chat.js）
    // 首答缓冲：联网兜底轮先缓冲 content（reasoning 照常流式），兜底结束再一次性上屏最终文本
    const bufferFirst = Boolean(webSearch && appWebGuard && !hasImage)
    let firstAnswer = ''
    const baseDelta = makeDeltaHandler(opt, p, sink, emit)
    const onDelta = bufferFirst
      ? (delta, kind) => {
          const k = kind === 'reasoning' ? 'reasoning' : 'content'
          const text = delta === undefined || delta === null ? '' : String(delta)
          if (!text) return
          if (k === 'reasoning') {
            baseDelta(text, k)
            return
          }
          sink.content += text
          if (!sink.firstTokenMs) {
            sink.firstTokenMs = Math.max(0, Date.now() - sink.t0)
            emit({ type: 'stage', stage: 'streaming', firstTokenMs: sink.firstTokenMs })
          }
          firstAnswer += text
        }
      : baseDelta
    const runDeps = buildRunDeps(settings, opt)
    const runOpts = {
      messages: prepared.messages,
      maxTokens: p.maxTokens,
      temperature: p.temperature,
      enableSearch: webSearch,
      enableThinking: p.enableThinking === false ? false : (mainChat ? true : p.enableThinking),
      reasoningEffort: p.reasoningEffort,
      coursePrompt: p.coursePrompt,
      skipPersona: p.skipPersona,
      tokenKind: tokenKind || undefined,
      task: taskKind || undefined,
      signal: controller.signal,
      onDelta,
      onModelSwitch: (from, to, idx) => {
        emit({
          type: 'stage',
          stage: 'model-switch',
          text: `模型${idx || ''}「${from}」不可用，已切换到「${to}」`,
        })
      },
    }

    // ③ 调模型：显式 model 作为主力，同样走 router.chatWithFallback 主备降级
    let replyText = ''
    const primaryOpts = usedModel ? { ...runOpts, model: usedModel } : runOpts
    replyText = await router.chatWithFallback(primaryOpts, {
      readSettings: () => settings,
      log,
      chat: async (chatOpts) => {
        usedModel = cleanText(chatOpts && chatOpts.model)
        return aiChat.runChat(chatOpts, runDeps)
      },
    })
    // H1：主模型返回后先复查中止信号，避免进入联网兜底/后续流程把已中止当成正常完成
    if (isAborted()) return buildAborted()
    let modelSearched = false
    try { modelSearched = Boolean(typeof aiChat.getLastSearchEvidence === 'function' && aiChat.getLastSearchEvidence()) } catch {}

    const firstTokenMs = sink.firstTokenMs || 0
    const reasoning = sink.reasoning || aiChat.getLastReasoning() || ''
    let finalReply = aiChat.stripSearchTags(String(replyText === undefined || replyText === null ? '' : replyText))
    if (chatFlow && typeof chatFlow.cleanFinalReply === 'function') {
      try { finalReply = chatFlow.cleanFinalReply(finalReply, '') } catch {}
    }

    // ③.5 应用侧联网兜底（对齐原版 main.js:8917）：模型没回传检索过程、且没前置注入真实检索时，补检索并补答/追加原文
    let searchEvidenced = Boolean(webSearch && (injectedReal || modelSearched))
    let fallbackInfo = null
    if (webSearch && appWebGuard && !modelSearched && !injectedReal && !hasImage) {
      try {
        const webFallback = require('./web-fallback')
        if (webFallback && typeof webFallback.runWebFallback === 'function') {
          const fb = await webFallback.runWebFallback({
            webSearch,
            modelSearched,
            injectedReal,
            img: hasImage,
            initialReply: finalReply,
            question,
            tokenKind: tokenKind || undefined,
          }, {
            retrieve: typeof opt.retrieve === 'function' ? opt.retrieve : undefined,
            log,
            signal: controller ? controller.signal : null,
            chatWithFallback: (fbOpts) => router.chatWithFallback(fbOpts, {
              readSettings: () => settings,
              log,
              chat: async (chatOpts) => {
                const mergedOpts = { ...chatOpts, signal: controller.signal, tokenKind: tokenKind || chatOpts.tokenKind, task: taskKind || chatOpts.task }
                if (!usedModel) usedModel = cleanText(chatOpts && chatOpts.model)
                return aiChat.runChat(mergedOpts, runDeps)
              },
            }),
          })
          fallbackInfo = fb
          if (fb && typeof fb.reply === 'string') finalReply = fb.reply
          searchEvidenced = Boolean(fb && fb.searchEvidenced)
          if (fb && fb.usedFallback) log(`[ai:chat] 联网兜底成功 mode=${fb.fallbackMode} engine=${fb.engine || '-'}${fb.reanswerError ? ' reanswerError=' + String(fb.reanswerError).slice(0, 120) : ''}`)
          else if (fb && fb.error) log(`[ai:chat] 联网兜底失败 tried=${JSON.stringify(fb.tried || [])} err=${String(fb.error).slice(0, 100)}`)
        }
      } catch (e) {
        const msg = String(e && e.message ? e.message : e)
        if (abortUtils.isUserAbort(e, controller && controller.signal)) return buildAborted()
        log(`[ai:chat] 联网兜底异常 ${msg.slice(0, 120)}`)
      }
    }
    // H1：兜底阶段完成后再复查一次，命中中止则返回统一中止终态（不带兜底附录）
    if (isAborted()) return buildAborted()
    // 首答缓冲收尾：把最终文本一次性作为唯一一条 content delta 上屏
    if (bufferFirst) {
      const flushText = finalReply !== undefined && finalReply !== null && String(finalReply) !== '' ? String(finalReply) : firstAnswer
      try { emit({ type: 'delta', kind: 'content', text: flushText }) } catch {}
      const userOnDelta =
        typeof opt.onDelta === 'function'
          ? opt.onDelta
          : typeof p.onDelta === 'function'
            ? p.onDelta
            : null
      if (userOnDelta) {
        try { userOnDelta(flushText, 'content') } catch {}
      }
    }
    if (webSearch && appWebGuard) {
      const fbSources = fallbackInfo && Array.isArray(fallbackInfo.sources) ? fallbackInfo.sources : []
      try {
        emit({
          type: 'sources',
          sources: fbSources,
          webSearch: true,
          engine: (fallbackInfo && fallbackInfo.engine) || '',
          via: (fallbackInfo && fallbackInfo.via) || '',
          itemCount: (fallbackInfo && fallbackInfo.itemCount) || 0,
          fallbackMode: (fallbackInfo && fallbackInfo.fallbackMode) || 'none',
        })
      } catch {}
    }

    const elapsedMs = elapsed()
    const usage = buildUsage(aiChat.getLastUsage(), elapsedMs)
    const finishReason = typeof aiChat.getLastFinishReason === 'function' ? aiChat.getLastFinishReason() : null
    const truncated = isTruncatedFinishReason(finishReason)
    if (!usedModel) {
      try { usedModel = router.resolveChatModels(settings).primary || router.DEFAULT_MODEL } catch { usedModel = router.DEFAULT_MODEL }
    }
    if (isAborted()) return buildAborted()

    return {
      ok: true,
      reply: finalReply,
      context: courseSources,
      sources: courseSources,
      vision: preparedImage,
      ocr: preparedOcr,
      model: usedModel,
      elapsedMs,
      firstTokenMs,
      usage,
      contextChars: courseChars,
      webSearch: webSearch,
      searchEvidenced: searchEvidenced,
      noWebReason: '',
      usedFallback: Boolean(fallbackInfo && fallbackInfo.usedFallback),
      fallbackMode: fallbackInfo ? fallbackInfo.fallbackMode : 'none',
      fallbackEngine: fallbackInfo ? fallbackInfo.engine : '',
      fallbackVia: fallbackInfo ? fallbackInfo.via : '',
      fallbackItemCount: fallbackInfo ? fallbackInfo.itemCount : 0,
      fallbackTried: fallbackInfo && Array.isArray(fallbackInfo.tried) ? fallbackInfo.tried : [],
      warningAdded: Boolean(fallbackInfo && fallbackInfo.warningAdded),
      reasoning: reasoning || undefined,
      finishReason: finishReason || null,
      truncated: Boolean(truncated),
      projectId: cleanText(p.projectId) || null,
      projectSourceCount,
    }
  } catch (err) {
    const elapsedMs = elapsed()
    const aborted = Boolean(isAborted() || abortUtils.isUserAbort(err, null))
    if (aborted) {
      return buildAborted()
    }

    let message = ''
    try { message = router.toChineseError(err) } catch { message = '' }
    if (!message) {
      message = String(err && err.message ? err.message : err === undefined || err === null ? '' : err)
    }
    if (!message) message = '回答失败（未知原因）'
    return {
      ok: false,
      error: message,
      aborted: false,
      model: usedModel || '',
      elapsedMs,
      firstTokenMs: sink.firstTokenMs || 0,
      finishReason: null,
      truncated: false,
    }
  } finally {
    if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === 'function') {
      try { externalSignal.removeEventListener('abort', onExternalAbort) } catch {}
    }
    if (chatId && AI_ABORTS.get(chatId) === controller) AI_ABORTS.delete(chatId)
  }
}

// ---------- 原版 core/ai.js 导出面兼容层（供旧调用方/外部模块直接 require） ----------

function writeSettings(patch) {
  const mod = require('./settings')
  if (mod && typeof mod.writeSettings === 'function') return mod.writeSettings(patch)
  if (mod && typeof mod.setMany === 'function') return mod.setMany(patch)
  throw new Error('settings 模块不可用')
}

function normalizeSettings(raw) {
  const mod = require('./settings')
  if (mod && typeof mod.normalizeSettings === 'function') return mod.normalizeSettings(raw)
  return raw && typeof raw === 'object' ? raw : {}
}

function buildContext(messages, settings, opts) {
  return require('./chat-context').buildContext(messages, settings, opts)
}

async function chatWithFallback(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  let reply = ''
  await router.chatWithFallback(o, {
    readSettings: () => readSettings(),
    log: (text) => { try { aiChat.defaultLog(String(text)) } catch {} },
    chat: async (chatOpts) => {
      const r = await chat({ ...chatOpts })
      if (!r || r.ok === false) throw new Error(String((r && r.error) || '模型调用失败'))
      if (r.aborted === true) throw Object.assign(new Error('aborted'), { code: 'aborted', aborted: true })
      reply = typeof r.reply === 'string' ? r.reply : (r.reply === undefined || r.reply === null ? '' : String(r.reply))
      return reply
    },
  })
  return reply
}

function resolveVisionConfig(sIn, keyIn) {
  try {
    const s = sIn && typeof sIn === 'object' ? sIn : readSettings()
    return router.resolveVisionConfig(s, keyIn)
  } catch {
    return { model: '', baseUrl: '', apiKey: '' }
  }
}

function resolveVisionModelName(sIn) {
  try {
    return router.resolveVisionModelName(sIn && typeof sIn === 'object' ? sIn : readSettings())
  } catch {
    return ''
  }
}

function recognizeImage(imageDataUrl, deps) {
  return providers.recognizeImage(imageDataUrl, deps)
}

function isVisionModelName(name) {
  return providers.isVisionModelName(name)
}

function listModelCapabilities(payload, deps) {
  return providers.listModelCapabilities(payload, deps)
}

function testConnection(payload, deps) {
  return providers.testConnection(payload, deps)
}

function testVision(payload, deps) {
  return providers.testVision(payload, deps)
}

function testConnectionOrVision(payload, deps) {
  return providers.testConnectionOrVision(payload, deps)
}

function isModelSwitchableError(err) {
  return router.isModelSwitchableError(err)
}

const SETTINGS = (() => {
  try { return require('./paths').getSettingsPath() } catch { return '' }
})()

const DEFAULT_USAGE = Object.freeze({
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  estimated: true,
  cachedTokens: 0,
  cachedSupported: false,
  reasoningTokens: 0,
  tps: 0,
})

module.exports = {
  AI_ABORTS,
  createSSEParser,
  parseSSEStream,
  registerAiAbort,
  abortAiChat,
  chat,
  chatWithFallback,
  prepareImageInput,
  isModelSwitchableError,
  testConnection,
  testConnectionOrVision,
  testVision,
  recognizeImage,
  isVisionModelName,
  resolveVisionConfig,
  resolveVisionModelName,
  listModelCapabilities,
  buildContext,
  normalizeSettings,
  writeSettings,
  readSettings,
  resolveChatModels,
  resolveChatSettings,
  hasKey,
  DEFAULT_MODEL: router.DEFAULT_MODEL,
  DEFAULT_BASE_URL: router.DEFAULT_BASE_URL,
  get DEFAULTS() {
    try {
      const mod = require('./settings')
      if (mod && mod.DEFAULTS) return mod.DEFAULTS
    } catch {}
    return {}
  },
  SETTINGS,
  get lastUsage() {
    try {
      return aiChat.getLastUsage() || { ...DEFAULT_USAGE }
    } catch {
      return { ...DEFAULT_USAGE }
    }
  },
  get lastReasoning() {
    try { return aiChat.getLastReasoning() || '' } catch { return '' }
  },
  get lastSearchEvidence() {
    try { return Boolean(aiChat.getLastSearchEvidence()) } catch { return false }
  },
}
