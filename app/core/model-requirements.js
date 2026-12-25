'use strict'

// 第103轮：单模型形态——只保留「主模型 + 两个备用」一套配置。
// 保存校验只要求主模型非空、文字对话可用；纯文本模型可正常保存，
// 识图/联网统一走应用内置识图引擎与联网搜索引擎，不再要求切「高级模式」或单独配置识图模型。
const providers = require('./providers')

const clean = (v) => String(v === undefined || v === null ? '' : v).trim()

function norm(model) {
  const s = clean(model).toLowerCase()
  if (!s) return ''
  const parts = s.split('/')
  return parts[parts.length - 1] || s
}

function capabilityOf(settings, model, opts) {
  const m = norm(model)
  if (!m) return { canImage: null, canText: null, source: 'empty' }
  const o = opts && typeof opts === 'object' ? opts : {}
  const caps = Array.isArray(o.capabilities) ? o.capabilities : []
  const hit = caps.find((x) => x && norm(x.model) === m)
  if (hit) {
    return {
      canImage: typeof hit.canImage === 'boolean' ? hit.canImage : null,
      canText: typeof hit.canText === 'boolean' ? hit.canText : null,
      source: 'opts',
    }
  }
  let cached = null
  try { cached = providers.lookupVisionCapability(clean(settings && settings.baseUrl), model) } catch { cached = null }
  if (cached && typeof cached.canImage === 'boolean') {
    return { canImage: cached.canImage, canText: null, source: cached.source || 'cache' }
  }
  try {
    const visionKnown = providers.VISION_CAPABLE_KNOWN_MODELS
    if (visionKnown && typeof visionKnown.has === 'function' && visionKnown.has(m)) return { canImage: true, canText: null, source: 'known-vision' }
  } catch {}
  try {
    const textOnly = providers.TEXT_ONLY_KNOWN_MODELS
    if (textOnly && typeof textOnly.has === 'function' && textOnly.has(m)) return { canImage: false, canText: true, source: 'known-text-only' }
  } catch {}
  return { canImage: null, canText: null, source: 'unknown' }
}

function validateModelConfig(settingsIn, opts) {
  const s = settingsIn && typeof settingsIn === 'object' ? settingsIn : {}
  const errors = []
  const add = (field, code, message) => errors.push({ field, code, message })

  // 接口地址：默认留空，由用户填写；提交了 baseUrl 字段时校验非空与协议（历史调用未带该字段则跳过，保持兼容）
  if (Object.prototype.hasOwnProperty.call(s, 'baseUrl')) {
    const baseUrl = clean(s.baseUrl)
    if (!baseUrl) add('set-base', 'base-url-required', '请填写接口地址。')
    else if (!/^https?:\/\//i.test(baseUrl)) add('set-base', 'base-url-invalid', '接口地址需以 http:// 或 https:// 开头。')
  }

  const model = clean(s.model)
  if (!model) {
    add('set-model', 'model-required', '请填写主模型，或点击「查可用模型」选择可用模型。')
  } else {
    const cap = capabilityOf(s, model, opts)
    if (cap.canText === false) add('set-model', 'model-text-unsupported', `当前模型「${model}」不支持文字对话，请换用通用对话模型。`)
  }
  for (const [field, val] of [['set-model-2', clean(s.model2)], ['set-model-3', clean(s.model3)]]) {
    if (!val) continue
    const cap = capabilityOf(s, val, opts)
    if (cap.canText === false) add(field, 'backup-text-unsupported', `备用模型「${val}」不支持文字对话，请更换或清空。`)
  }
  return { ok: errors.length === 0, mode: 'single', errors }
}

// 运行时防线：只拦「没有模型」或「模型明确不支持文字对话」；识图能力缺失由 providers.getVisionAvailability
// 给出与「设置 → API 设置」单模型页一致的可操作提示，绝不把图片交给不支持识图的模型乱猜。
function runtimeGuard(settingsIn, task, opts) {
  const s = settingsIn && typeof settingsIn === 'object' ? settingsIn : {}
  const t = clean(task).toLowerCase()
  const isVision = t === 'vision' || t === 'image' || t === 'ocr' || t === '识图'
  const model = clean(s.model)
  if (!model) return { ok: false, code: 'model-missing', message: '未配置模型。请打开「设置 → API 设置」填写主模型名称。' }
  if (!isVision) {
    const cap = capabilityOf(s, model, opts)
    if (cap.canText === false) return { ok: false, code: 'model-text-unsupported', message: '当前模型不支持文字对话，请打开「设置 → API 设置」更换模型。' }
  }
  return { ok: true }
}

module.exports = { validateModelConfig, runtimeGuard, capabilityOf }
