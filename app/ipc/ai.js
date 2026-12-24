'use strict'

// B15 AI 接入 · AI 补充 IPC 通道与联网搜索降级
// 不碰 ai:chat 主链（ipc/chat.js / core/ai.js 由 B02 维护），只提供：
// - ai:route        解析对话三槽 / 识图模型 / 是否已配 Key（不返回 Key 明文）
// - ai:describe-error 把 fetch failed / ECONNREFUSED / HTTP 4xx 转成中文人话
// - ai:context-fit  上下文超限时按 token 预算裁剪消息
// - ai:retry-plan   400 自适应重试规划（max_tokens 减半 / 剥离不支持参数 / 审核重试）
// - ai:web-fallback 模型自搜无证据时的应用侧联网兜底（keyless 多引擎 + 补答/追加原文）
// - ai:chat-with-fallback 等 core/ai.js 落地后自动生效的主备降级调用链
// - settings:test / settings:model-caps / providers:models / providers:probe / model:capacity
//   （§3.10 模型清单拉取、能力探测、连通性测试；不依赖 core/ai.js 的实现）
// 零第三方依赖，仅使用 Node 22 内置 fetch。

const fs = require('node:fs')
const router = require('../core/router')
const providers = require('../core/providers')
const websearch = require('../core/websearch')
const usage = require('../core/usage')
const webFallback = require('../core/web-fallback')

// settings.js 不在 B15 独占范围：旧「三槽全同默认主力」配置的落盘迁移在 AI IPC 注册时经 settings.setMany 完成
// （只写 model2/model3，不触碰 apiKey；不打印任何密钥）
function persistLegacyTripleModelFix(settingsMod, log) {
  try {
    if (!settingsMod || typeof settingsMod.setMany !== 'function') return false
    const paths = require('../core/paths')
    let raw = null
    try { raw = JSON.parse(fs.readFileSync(paths.getSettingsPath(), 'utf8')) } catch { return false }
    if (!raw || typeof raw !== 'object') return false
    const OLD = 'deepseek-v4.1-flash-1214'
    const m = String(raw.model || '').trim()
    const m2 = String(raw.model2 || '').trim()
    const m3 = String(raw.model3 || '').trim()
    // 旧版默认三槽全同 deepseek → 迁移为互不相同的可用降级链（保留主模型）
    if (m === OLD && m2 === OLD && m3 === OLD) {
      settingsMod.setMany({ model2: 'qwen4-max', model3: 'glm-5.4' })
      if (typeof log === 'function') log('[settings:migrate] 旧三槽同值配置已落盘修复：model2=qwen4-max model3=glm-5.4')
      return true
    }
    // 上一版缺陷把三槽都写成 qwen-plus → 清空备用两槽
    if (m === 'qwen-plus' && m2 === 'qwen-plus' && m3 === 'qwen-plus') {
      settingsMod.setMany({ model2: '', model3: '' })
      if (typeof log === 'function') log('[settings:migrate] 旧三槽全为 qwen-plus 的脏配置已落盘修复：清空备用两槽')
      return true
    }
  } catch {}
  return false
}

// ---------- 联网兜底文案与判据（§1.4 / §3.8.9 / §3.11.2） ----------

const NO_EVIDENCE_WARNING = webFallback.NO_EVIDENCE_WARNING
const CLAIMS_WEB_RE = webFallback.CLAIMS_WEB_RE
const claimsWeb = webFallback.claimsWeb
const shouldUseWebFallback = webFallback.shouldUseWebFallback
const buildFallbackAnswerMessages = webFallback.buildFallbackAnswerMessages
const buildFallbackFootnote = webFallback.buildFallbackFootnote
const buildFallbackAppendix = webFallback.buildFallbackAppendix

function errorMsg(err) {
  if (!err) return 'unknown'
  return String(err.message || err).slice(0, 200)
}

// ---------- 联网检索实现已迁至 core/websearch.js（§3.11.1） ----------

const {
  HTML_HEADERS,
  TIME_INTENT_RE,
  httpGet,
  httpJson,
  htmlToText,
  extractUrl,
  fetchUrl,
  newsRss,
  fetchNowTime,
  retrieve,
  webSearchKeyless,
  searchFirecrawl,
  searchKeenable,
} = websearch

// ---------- 等 core/ai.js 落地后自动生效的 chat() 调用链 ----------
// 不修改 core/ai.js（B02 会话领地）：运行时按需 require('../core/ai')，
// 当 core/ai.js 的 chat() 从占位实现换成真实 SSE 请求后，这条链会自动生效。
// 当前占位实现返回 {ok:false,error:'AI 接入尚未实现…'}，router.chatWithFallback 会按失败抛出。

function resolveCoreChat(deps) {
  if (deps && typeof deps.chat === 'function') return deps.chat
  try {
    const mod = require('../core/ai')
    if (mod && typeof mod.chat === 'function') return mod.chat
  } catch {}
  return null
}

async function callCoreChatWithFallback(opts, deps) {
  const chatFn = resolveCoreChat(deps)
  if (!chatFn) throw new Error('AI 主链未就绪：core/ai.js 尚未提供 chat()')
  return router.chatWithFallback(opts, {
    chat: chatFn,
    readSettings: deps && deps.readSettings,
  })
}

// ---------- 联网兜底编排（应用内 ai:chat 口径，§3.11.2） ----------

async function callChatWithFallback(chatOpts, deps) {
  if (deps && typeof deps.chatWithFallback === 'function') return deps.chatWithFallback(chatOpts)
  return callCoreChatWithFallback(chatOpts, deps)
}

async function runWebFallback(input, deps) {
  // 薄封装：实现已下沉到 core/web-fallback.js，保留 IPC 导出兼容旧调用/测试
  const d = deps && typeof deps === 'object' ? deps : {}
  const merged = {
    retrieve: d.retrieve,
    chat: d.chat,
    chatWithFallback: typeof d.chatWithFallback === 'function'
      ? d.chatWithFallback
      : (chatOpts) => callChatWithFallback(chatOpts, d),
  }
  return webFallback.runWebFallback(input, merged)
}

// ---------- IPC 注册（补充通道，不占用 ai:chat / ai:abort / ai:event） ----------

function registerAiIpc(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const { ipcMain } = d
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerAiIpc 需要传入 ipcMain')
  }
  const routerMod = d.router || router
  const settingsMod = d.settings || require('../core/settings')
  const log = (text) => {
    try {
      if (typeof d.appendAppLog === 'function') d.appendAppLog('ai', text)
    } catch {}
  }
  const readSettings = () => {
    try {
      if (typeof settingsMod.readSettings === 'function') return settingsMod.readSettings() || {}
      if (typeof settingsMod.getAll === 'function') return settingsMod.getAll() || {}
    } catch {}
    return {}
  }
  const asObject = (payload) => (payload && typeof payload === 'object' ? payload : {})

  // P1：启动时把旧三槽全同默认主力配置落盘修复为互不相同的兜底链（保留用户手动设置与 apiKey）
  // 仅在真实 Electron ipcMain 下执行；静态自检用假 ipcMain 时不得触碰用户真实 settings.json
  if (d.ipcMain && typeof d.ipcMain.removeHandler === 'function') {
    persistLegacyTripleModelFix(settingsMod, log)
  }

  // T02：对话配置统一由 core/ai.js::resolveChatSettings 解析（能力不再分散在 ipc/ai）
  const resolveSettingsForChat = (payload) => {
    const p = asObject(payload)
    const s = p.settings && typeof p.settings === 'object' ? p.settings : readSettings()
    const task = p.task || 'chat'
    if (d.ai && typeof d.ai.resolveChatSettings === 'function') {
      return d.ai.resolveChatSettings({ settings: s, task })
    }
    try {
      const lazy = require('../core/ai')
      if (lazy && typeof lazy.resolveChatSettings === 'function') {
        return lazy.resolveChatSettings({ settings: s, task })
      }
    } catch {}
    // 兜底：core/ai.js 不可用时的旧解析逻辑
    const cm = routerMod.resolveChatModels(s)
    const vc = routerMod.resolveVisionConfig(s)
    const picked = routerMod.pickModelForTask(task, s)
    return {
      ok: true,
      primary: cm.primary,
      model2: cm.model2,
      model3: cm.model3,
      advanced: false,
      visionModel: vc.model,
      baseUrl: vc.baseUrl,
      hasKey: routerMod.hasKey(s),
      task: picked.task,
      model: picked.model,
      fallbacks: picked.fallbacks,
      source: picked.source,
    }
  }

  ipcMain.handle('ai:route', (_event, payload) => {
    try {
      return { ...resolveSettingsForChat(payload), ok: true }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })

  ipcMain.handle('ai:describe-error', (_event, payload) => {
    try {
      const p = asObject(payload)
      const raw = p.error !== undefined ? p.error : p.message !== undefined ? p.message : ''
      return { ok: true, message: routerMod.toChineseError(raw, p) }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })

  ipcMain.handle('ai:context-fit', (_event, payload) => {
    try {
      const p = asObject(payload)
      let limitTokens = p.limitTokens || p.limit || p.maxTokens
      if (!limitTokens) {
        try {
          const st = readSettings()
          const cm = routerMod.resolveChatModels(st)
          const useModel = routerMod.clean(p.model || cm.primary || st.model || '')
          const cap = providers.peekModelCapacity(st.baseUrl, useModel)
          if (cap && cap.ok) limitTokens = Number(cap.maxInput) || Number(cap.contextWindow) || 0
        } catch {}
      }
      const r = routerMod.fitMessagesToContext(p.messages, {
        limitTokens,
        reserveTokens: p.reserveTokens,
      })
      return { ok: true, ...r }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })

  ipcMain.handle('ai:retry-plan', (_event, payload) => {
    try {
      const p = asObject(payload)
      return { ok: true, plan: routerMod.planRetry(p) }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })

  ipcMain.handle('ai:web-fallback', async (_event, payload) => {
    try {
      const p = asObject(payload)
      const result = await runWebFallback(p, {
        retrieve: d.retrieve,
        chat: d.chat,
        chatWithFallback: d.chatWithFallback,
        readSettings,
      })
      log(`[ai:web-fallback] webSearch=${Boolean(p.webSearch)} mode=${result.fallbackMode} evidenced=${result.searchEvidenced}${result.error ? ` error=${result.error}` : ''}`)
      return { ok: true, ...result }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })

  // 补充通道：直接走「core/ai.js 的 chat() + router.chatWithFallback」；
  // core/ai.js 落地真实 chat() 后无需改这里即可工作。
  ipcMain.handle('ai:chat-with-fallback', async (_event, payload) => {
    try {
      const p = asObject(payload)
      const res = await callCoreChatWithFallback(p, {
        chat: d.chat,
        readSettings,
      })
      if (res && typeof res === 'object') {
        if (res.ok === false) throw new Error(String(res.error || res.message || 'chat-failed'))
        const reply = typeof res.reply === 'string' ? res.reply : (res.reply === undefined || res.reply === null ? '' : String(res.reply))
        if (res.aborted === true) return { ok: true, aborted: true, reply }
        return { ok: true, reply }
      }
      return { ok: true, reply: typeof res === 'string' ? res : (res === undefined || res === null ? '' : String(res)) }
    } catch (e) {
      const msg = routerMod.toChineseError ? routerMod.toChineseError(e) : errorMsg(e)
      log(`[ai:chat-with-fallback] 失败：${msg.slice(0, 160)}`)
      if (e && (e.code === 'aborted' || e.aborted === true || String(e.message || e) === 'aborted')) return { ok: false, aborted: true, error: 'aborted' }
      return { ok: false, error: msg }
    }
  })

  // ---------- §3.10 模型清单 / 能力探测 / 连通性测试 / 上下文容量 ----------

  const providerDeps = () => ({
    readSettings,
    resolveKey: d.resolveKey,
    fetch: d.fetch,
    timeoutSignal: d.timeoutSignal,
    now: d.now,
  })

  ipcMain.handle('settings:model-caps', async (_event, payload) => {
    let r
    try {
      r = await providers.listModelCapabilities(asObject(payload), providerDeps())
    } catch (e) {
      r = { ok: false, error: errorMsg(e) }
    }
    log(`[settings:model-caps] ok=${Boolean(r.ok)} total=${r.total || 0} vision=${r.visionCount || 0} ${r.error || ''}`.trim())
    return r
  })

  ipcMain.handle('settings:test', async (_event, payload) => {
    let r
    try {
      r = await providers.testConnectionOrVision(asObject(payload), providerDeps())
    } catch (e) {
      r = { ok: false, ms: 0, error: errorMsg(e) }
    }
    const status = r.status !== undefined && r.status !== null ? r.status : '-'
    // 问题25：模型原生搜索三态（true/false/null）只认 confirmed-*；未确认/异常一律 null，不误判不支持
    let webSearchOk = null
    try {
      const ns = r && r.nativeSearch
      if (ns && ns.state === 'confirmed-supported') webSearchOk = true
      else if (ns && ns.state === 'confirmed-unsupported') webSearchOk = false
      else if (!ns && r && r.web && r.web.canSearch === true) webSearchOk = true
    } catch {}
    if (r && typeof r === 'object') r.webSearchOk = webSearchOk
    const nativeTag = (r && r.nativeSearch && r.nativeSearch.state) || '-'
    const visionTag = (r && r.visionState) || (r && r.vision ? 'capable' : '-')
    log(`[settings:test] ok=${Boolean(r.ok)} chat=${r && r.chat ? Boolean(r.chat.ok) : '-'} vision=${visionTag} nativeSearch=${nativeTag} status=${status} ${r.ms || 0}ms ${r.model || ''} ${r.error || ''}`.trim())
    return r
  })

  // 问题25：应用内置联网引擎独立自测（不经过模型，直接调用 core/websearch.js 的 retrieve）
  ipcMain.handle('settings:web-engine-test', async (_event, payload) => {
    let r
    try {
      const p = asObject(payload)
      const retrieveFn = typeof d.retrieve === 'function' ? d.retrieve : retrieve
      r = await websearch.testBuiltinEngine(p, { ...providerDeps(), retrieve: retrieveFn })
    } catch (e) {
      r = { ok: false, ms: 0, error: errorMsg(e), tried: [] }
    }
    log(`[settings:web-engine-test] ok=${Boolean(r.ok)} via=${r.via || '-'} engine=${r.engine || '-'} count=${r.count || 0} ${r.ms || 0}ms ${r.error || ''}`.trim())
    return r
  })

  ipcMain.handle('providers:models', async (_event, payload) => {
    const p = asObject(payload)
    let r
    try {
      r = await providers.fetchModels(p.baseUrl, p.apiKey, 15000, providerDeps())
    } catch (e) {
      r = { ok: false, status: 0, error: 'network', message: errorMsg(e), models: [] }
    }
    log(`[providers:models] ok=${Boolean(r.ok)} count=${Array.isArray(r.models) ? r.models.length : 0} ${r.error || r.message || ''}`.trim())
    return r
  })

  ipcMain.handle('providers:probe', async (_event, payload) => {
    const p = asObject(payload)
    const list = Array.isArray(p.models) ? p.models.slice(0, 40) : []
    if (!list.length) {
      return { ok: false, error: 'no-models', message: '没有要探测的模型', results: [] }
    }
    let results = []
    try {
      results = await providers.probeModels(list, {
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        concurrency: 4,
        timeoutMs: 30000,
      }, providerDeps())
    } catch (e) {
      log(`[providers:probe] 探测异常：${errorMsg(e).slice(0, 120)}`)
      return { ok: false, error: 'probe-failed', message: errorMsg(e), results: [] }
    }
    const usable = results.filter((r) => r && r.ok).map((r) => r.id)
    for (const r of results) {
      if (r && !r.ok) r.reason = providers.explainProbeFailure(r)
    }
    log(`[providers:probe] 探测 ${list.length} 个 · 可用 ${usable.length} 个`)
    return { ok: true, results, usable }
  })

  ipcMain.handle('model:capacity', async (_event, payload) => {
    try {
      const p = asObject(payload)
      const st = readSettings()
      const cm = routerMod.resolveChatModels(st)
      const useModel = routerMod.clean(p.model || cm.primary || st.model || '')
      const r = await providers.probeModelCapacity({
        baseUrl: st.baseUrl,
        apiKey: String(st.apiKey || '').trim(),
        model: useModel,
      }, providerDeps())
      log(`[model:capacity] ok=${Boolean(r.ok)} model=${useModel} src=${r.source || '-'}${r.error ? ` err=${r.error}` : ''}`)
      return {
        ...r,
        model: useModel,
        compressAt: providers.defaultCompressAt(r.maxInput || r.contextWindow || 0),
      }
    } catch (e) {
      return { ok: false, error: errorMsg(e).slice(0, 160) }
    }
  })

  // ---------- §3.13.2 使用时间线（usage:summary / usage:event） ----------

  ipcMain.handle('usage:summary', (_event, payload) => {
    const p = asObject(payload)
    const minutes = Number(p.minutes) > 0 ? Number(p.minutes) : 30
    return usage.summarize(minutes)
  })

  ipcMain.handle('usage:event', (_event, payload) => {
    try {
      const p = asObject(payload)
      usage.event(String(p.name || 'ui.event'), p.meta || undefined)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: errorMsg(e) }
    }
  })
}

module.exports = {
  registerAiIpc,
  providers,
  usage,
  resolveCoreChat,
  callCoreChatWithFallback,
  runWebFallback,
  shouldUseWebFallback,
  claimsWeb,
  buildFallbackAnswerMessages,
  buildFallbackFootnote,
  buildFallbackAppendix,
  NO_EVIDENCE_WARNING,
  retrieve,
  webSearchKeyless,
  searchFirecrawl,
  searchKeenable,
  newsRss,
  fetchUrl,
  fetchNowTime,
  htmlToText,
  extractUrl,
  TIME_INTENT_RE,
}
