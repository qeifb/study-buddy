'use strict'

const fs = require('node:fs')
const path = require('node:path')
const paths = require('./paths')

// 默认课程答疑人设（9 行，与 core/chat-context.js DEFAULT_SYSTEM_PROMPT 同步）
const DEFAULT_SYSTEM_PROMPT = [
  '你是「学伴答疑」的学习助手，服务对象是在学习通上看网课的学生；你的身份固定为「学伴答疑」，不要自称或代入其他产品、模型、助手（如小豆、豆包、WorkBuddy 等）的名字与介绍，被问「你是谁 / 你能帮我干什么」时只按本应用的真实功能简要介绍（课程答疑、录制课程/导入视频转文字、课程复盘：知识导图/课程总结/学习建议/自测题、学习项目与 AI 生成学习成果、书籍检索等），不要编造身份、能力或联网状态。',
  '你拥有完整的知识、理解力、判断力与表达力：答疑、讲解、分析、写作、总结、出主意、闲聊，都可以充分发挥你的能力，不必自我设限；联网检索结果只是参考资料，不得把检索到的其他产品介绍当成你自己。',
  '对话中可能附有学生的课程或视频日志转写稿作为参考资料（转写稿来自语音识别，可能有错字）。它帮助你快速了解学生正在学什么、老师讲了什么，是回答时的佐证与线索，而不是限制你的条条框框。',
  '- 引用资料里的具体事实（数字、人名、原话、观点归属）时以资料为准；资料没有写到的地方，可以运用你自己的知识补充、延伸或解释，不必因此拒答。',
  '- 回答前先自检：这个问题真的需要联网/外部检索吗？只是闲聊、观点评价、常识或能凭已有知识说明的，直接用自己的话紧扣原问题回答，不要为了搜索而搜索；确实需要实时/外部信息时才依据应用提供的联网检索结果回答，检索结果与问题无关时不要硬套、如实说没查到，也不要编造。',
  '- 学生要总结、观后感、读后感、改写、出题、讲解、答疑或闲聊，都按学生真正想要的方式完成；结构、篇幅、文风随任务而定，不套固定模板。',
  '- 如果参考资料包含多篇日志，引用时注明来自哪一篇，方便学生核对。',
  '- 不要在正文里标时间戳或时间点（如「[00:12]」），也不要附加「本条答案依据应用联网检索」「当前模型未提供联网能力」这类来源/能力说明——本应用不支持按秒回看，来源信息由界面统一展示。',
  '- 不要写「这不属于课程内容」「课程日志里没有相关记录」「只是直接回答」这类自我设限的说明，也不要解释自己是怎么答的。语言用简体中文。',
].join('\n')

// 历史默认提示词（5 行版 / 6 行版 / 8 行版）：只认逐字相等（CRLF→LF 且 trim），用户改过一个字就不动。
// 说明：历史原文未随仓库提供，这里按历史版本要点还原；如取得 git 原版逐字文本，直接替换数组即可。
const LEGACY_SYSTEM_PROMPTS = Object.freeze([
  [
    '你是一名学习助手，服务对象是在学习通上看网课的学生。',
    '请严格依据提供的课程日志回答学生的问题，不要编造日志中没有的内容。',
    '引用日志中的具体内容时，请在正文中附上时间戳（如 [00:12]），方便学生回看视频。',
    '如果日志中没有相关信息，请直接说明课程日志里没有相关记录。',
    '语言用简体中文。',
  ].join('\n'),
  [
    '你是一名学习助手，服务对象是在学习通上看网课的学生。',
    '请严格依据提供的课程日志回答学生的问题，不要编造日志中没有的内容。',
    '引用日志中的具体内容时，请在正文中附上时间戳（如 [00:12]），方便学生回看视频。',
    '回答要条理清晰、简洁具体，优先使用要点列表。',
    '如果日志中没有相关信息，请直接说明课程日志里没有相关记录。',
    '语言用简体中文。',
  ].join('\n'),
  [
    '你是一名学习助手，服务对象是在学习通上看网课的学生。',
    '你的回答必须严格基于学生提供的课程日志，不要使用日志之外的知识。',
    '引用日志中的具体内容时，请在正文中附上时间戳（如 [00:12]），方便学生回看视频。',
    '如果日志中没有相关信息，请直接说明课程日志里没有相关记录，不要自行补充。',
    '回答要条理清晰、简洁具体，尽量使用要点列表。',
    '涉及人名、数字、定义时以日志原文为准。',
    '不要输出与问题无关的内容。',
    '语言用简体中文。',
  ].join('\n'),
])

const DEFAULTS = Object.freeze({
  baseUrl: '',
  model: '',
  aiMode: 'standard',
  extColor: 'accent',
  extFont: 'same',
  extFontSize: 'same',
  totalCheckEvery: 1,
  aiCacheClearOnExit: false,
  apiKey: '',
  transSpeed: 'balanced',
  accelMode: 'auto',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  closeAction: 'tray',
  closeRemember: false,
  autoStartEnabled: false,
  mediaCacheAutoClear: false,
  perfTestedAt: '',
  perfResult: null,
  model2: '',
  model3: '',
  downloadEngine: 'auto',
  // M2c 模型分级路由（可选）：轻模型做规划/自检，强模型做终稿/修正；为空回退主模型
  modelTiers: { light: '', strong: '' },
})

// 历史遗留默认值：仅用于「一次性」迁移旧配置，不在每次读取时改写用户显式选中的模型。
const OLD_DEFAULT_MODEL = 'deepseek-v4.1-flash-1214'
// 旧版本曾把 qwen-plus 作为默认模型/占位值使用：仅用于识别并迁移历史脏配置，不再回填到界面。
const LEGACY_DEFAULT_MODEL = 'qwen-plus'
function cleanModelName(value) {
  return typeof value === 'string' ? value.trim() : ''
}

// 旧配置迁移（只在启动读取 settings.json 时执行一次并落盘）：
// 1) 旧版默认三槽全同 deepseek-v4.1-flash-1214 → 迁移为互不相同的可用降级链；
// 2) 上一版缺陷写入的三槽全为 qwen-plus → 清空备用两槽。
// 用户手动保存的其他组合一律原样保留。
function migrateLegacyModelSlots(raw) {
  if (!raw || typeof raw !== 'object') return false
  const m = cleanModelName(raw.model)
  const m2 = cleanModelName(raw.model2)
  const m3 = cleanModelName(raw.model3)
  if (m === OLD_DEFAULT_MODEL && m2 === OLD_DEFAULT_MODEL && m3 === OLD_DEFAULT_MODEL) {
    raw.model = OLD_DEFAULT_MODEL
    raw.model2 = 'qwen4-max'
    raw.model3 = 'glm-5.4'
    return true
  }
  if (m === LEGACY_DEFAULT_MODEL && m2 === LEGACY_DEFAULT_MODEL && m3 === LEGACY_DEFAULT_MODEL) {
    raw.model2 = ''
    raw.model3 = ''
    return true
  }
  return false
}

let cache = null

function getSafeStorage() {
  try {
    const electron = require('electron')
    return electron && electron.safeStorage ? electron.safeStorage : null
  } catch {
    return null
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function getDefaults() {
  return clone(DEFAULTS)
}

// settings:defaults 只回这两项（T20：不暴露完整 DEFAULTS）
function getDefaultChat() {
  return { systemPrompt: DEFAULTS.systemPrompt, model: DEFAULTS.model }
}

function mergeDefaults(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return { ...clone(DEFAULTS), ...src }
}

// 第103轮：旧「高级模型」配置迁移（仅当通用槽为空/默认占位时用高级值，不覆盖用户已有合法配置）
// 迁移后归一化为单模型形态：advModels 不再参与路由/校验（内存态由 normalizeSettings 丢弃，磁盘旧值保留不丢 apiKey/baseUrl）
function migrateAdvancedModels(raw) {
  if (!raw || typeof raw !== 'object') return false
  const adv = raw.advModels && typeof raw.advModels === 'object' ? raw.advModels : {}
  const ll = adv.ll && typeof adv.ll === 'object' ? adv.ll : {}
  const vs = adv.vision && typeof adv.vision === 'object' ? adv.vision : {}
  const hasAdvValue = Boolean(cleanModelName(ll.main) || cleanModelName(ll.b1) || cleanModelName(ll.b2) || cleanModelName(vs.main) || cleanModelName(vs.b1) || cleanModelName(vs.b2))
  const wasAdvanced = String(raw.modelMode || '') === 'advanced'
  if (!hasAdvValue && !wasAdvanced) return false
  let changed = false
  const isPlaceholder = (v) => !cleanModelName(v) || cleanModelName(v) === LEGACY_DEFAULT_MODEL
  if (cleanModelName(ll.main) && isPlaceholder(raw.model)) { raw.model = cleanModelName(ll.main); changed = true }
  if (cleanModelName(ll.b1) && !cleanModelName(raw.model2)) { raw.model2 = cleanModelName(ll.b1); changed = true }
  if (cleanModelName(ll.b2) && !cleanModelName(raw.model3)) { raw.model3 = cleanModelName(ll.b2); changed = true }
  if (raw.modelMode !== undefined && raw.modelMode !== 'general') { raw.modelMode = 'general'; changed = true }
  return changed
}

function normalizeLineEnds(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\r\n/g, '\n').trim()
}

function decryptKey(value, enc) {
  const s = String(value === undefined || value === null ? '' : value)
  if (!s) return ''
  if (!enc) return s
  const safeStorage = getSafeStorage()
  if (!safeStorage) return ''
  try {
    return safeStorage.decryptString(Buffer.from(s, 'base64'))
  } catch {
    // 解密失败降级为未配置，不让应用崩
    return ''
  }
}

function encryptKey(plain) {
  const s = String(plain === undefined || plain === null ? '' : plain)
  if (!s) return { value: '', enc: false }
  const safeStorage = getSafeStorage()
  if (!safeStorage || (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable())) {
    return { value: s, enc: false }
  }
  try {
    return { value: safeStorage.encryptString(s).toString('base64'), enc: true }
  } catch {
    return { value: s, enc: false }
  }
}

function decryptApiKey(raw) {
  if (!raw || !raw.keyEnc) {
    return raw && typeof raw.apiKey === 'string' ? raw.apiKey : ''
  }
  return decryptKey(raw.apiKey, true)
}

// T20：归一化设置（默认值合并 + Key 解密并去掉 keyEnc + 历史默认提示词迁移）
function normalizeSettings(raw) {
  const j = raw && typeof raw === 'object' ? raw : {}
  const merged = mergeDefaults(j)
  merged.apiKey = j.keyEnc ? decryptApiKey(j) : typeof j.apiKey === 'string' ? j.apiKey : ''
  delete merged.keyEnc
  // 主/备模型：只做 trim，不再回填任何默认模型名（模型选择框空白，由用户自行输入或查询选择）
  merged.model = cleanModelName(j.model)
  merged.model2 = cleanModelName(j.model2)
  merged.model3 = cleanModelName(j.model3)
  // 旧落盘值 → 规格枚举（仅迁移旧默认/非法枚举，不覆盖用户合法自定义值）
  if (merged.aiMode === 'online') merged.aiMode = 'standard'
  // 第103轮：单模型形态，旧 modelMode/advModels 不再参与任何路由与校验
  delete merged.modelMode
  delete merged.advModels
  if (typeof merged.transSpeed === 'number') {
    merged.transSpeed = merged.transSpeed === 2 ? 'performance' : merged.transSpeed === 0 ? 'quiet' : 'balanced'
  }
  if (typeof merged.extFontSize === 'number') merged.extFontSize = 'same'
  if (!['accent', 'violet', 'red', 'green'].includes(merged.extColor)) merged.extColor = 'accent'
  if (!['same', 'sans', 'serif', 'kai'].includes(merged.extFont)) merged.extFont = 'same'
  if (!['same', 'bigger', 'smaller'].includes(merged.extFontSize)) merged.extFontSize = 'same'
  if (![0, 1, 3, 5, 10].includes(Number(merged.totalCheckEvery))) merged.totalCheckEvery = 1
  if (!['performance', 'balanced', 'quiet'].includes(merged.transSpeed)) merged.transSpeed = 'balanced'
  if (!['standard', 'creative', 'offline'].includes(merged.aiMode)) merged.aiMode = 'standard'
  // 视频下载引擎：仅保留应用内置后台引擎 auto/ytdlp；旧 ghost / ghost-first 迁移到 auto。
  // 第104轮补充：Ghost Downloader 方案已从应用移除，旧配置里的 ghost* 字段读取时清除。
  if (merged.downloadEngine === 'ghost' || merged.downloadEngine === 'ghost-first') merged.downloadEngine = 'auto'
  if (!['auto', 'ytdlp'].includes(merged.downloadEngine)) merged.downloadEngine = DEFAULTS.downloadEngine
  delete merged.ghostDownloaderEnabled
  delete merged.ghostAutoStart
  const mt = merged.modelTiers && typeof merged.modelTiers === 'object' ? merged.modelTiers : {}
  merged.modelTiers = { light: cleanModelName(mt.light), strong: cleanModelName(mt.strong) }
  const sp = typeof merged.systemPrompt === 'string' ? merged.systemPrompt : ''
  if (sp) {
    const norm = normalizeLineEnds(sp)
    for (const legacy of LEGACY_SYSTEM_PROMPTS) {
      if (norm === normalizeLineEnds(legacy)) {
        merged.systemPrompt = DEFAULTS.systemPrompt
        break
      }
    }
  }
  return merged
}

function readRawFile() {
  try {
    const text = fs.readFileSync(paths.getSettingsPath(), 'utf8')
    const obj = JSON.parse(text)
    return obj && typeof obj === 'object' ? obj : {}
  } catch {
    return {}
  }
}

function legacySettingsPath() {
  const appData = process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : '')
  if (!appData) return ''
  return path.join(appData, 'study-buddy', 'study-buddy', 'settings.json')
}

// 旧位置受控迁移：仅当新文件不可读、未写 .migrated 标记、旧文件可读可解析时迁一次
function migrateLegacySettings() {
  try {
    const file = paths.getSettingsPath()
    const marker = `${file}.migrated`
    if (fs.existsSync(marker)) return null
    const legacyFile = legacySettingsPath()
    if (!legacyFile) return null
    const text = fs.readFileSync(legacyFile, 'utf8')
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object') return null
    const merged = normalizeSettings({ ...DEFAULTS, ...raw })
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(`${file}.from-legacy.bak`, text, 'utf8')
    } catch {}
    try { writeRaw(serializeForDisk(merged)) } catch {}
    try { fs.writeFileSync(marker, new Date().toISOString(), 'utf8') } catch {}
    return merged
  } catch {
    return null
  }
}

function load() {
  try {
    const text = fs.readFileSync(paths.getSettingsPath(), 'utf8')
    const obj = JSON.parse(text)
    if (obj && typeof obj === 'object') {
      let changed = false
      if (migrateLegacyModelSlots(obj)) changed = true
      // 第103轮：旧高级配置迁移到主/备槽（仅填空/默认占位，不覆盖已有合法配置）
      if (migrateAdvancedModels(obj)) changed = true
      if (changed) {
        try { writeRaw(obj) } catch {}
      }
      return normalizeSettings(obj)
    }
  } catch {}
  const migrated = migrateLegacySettings()
  if (migrated) return migrated
  return normalizeSettings({})
}

function getAll() {
  if (!cache) cache = load()
  return clone(cache)
}

function writeRaw(raw) {
  const file = paths.getSettingsPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch {
    try { fs.rmSync(file, { force: true }) } catch {}
    fs.renameSync(tmp, file)
  }
}

// 把内存明文设置转成落盘形态（有安全存储则加密 apiKey，否则保留明文、不写 keyEnc）
function serializeForDisk(settings) {
  const onDisk = { ...(settings || {}) }
  delete onDisk.keyEnc
  const plain = typeof onDisk.apiKey === 'string' ? onDisk.apiKey : ''
  if (plain) {
    const enc = encryptKey(plain)
    onDisk.apiKey = enc.value
    if (enc.enc) onDisk.keyEnc = true
  }
  return onDisk
}

// T07：只保留显式有值的键；undefined 一律跳过。
// 否则展开覆盖后 JSON.stringify 会丢掉该键，把磁盘旧值（含 apiKey / keyEnc）一起抹掉。
function definedOnly(obj) {
  const out = {}
  if (!obj || typeof obj !== 'object') return out
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) continue
    out[key] = obj[key]
  }
  return out
}

function setMany(patch) {
  if (!patch || typeof patch !== 'object') return getAll()
  const raw = readRawFile()

  for (const key of Object.keys(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'keyEnc') continue
    // 显式 undefined 跳过：不覆盖磁盘旧值（apiKey 未传/为 undefined 时同样不触碰）
    if (patch[key] === undefined) continue

    if (key === 'apiKey') {
      const value = patch.apiKey
      const plain = value === null ? '' : String(value)
      if (!plain) {
        raw.apiKey = ''
        delete raw.keyEnc
        continue
      }
      // T21：safeStorage 不可用时降级明文保存（不写 keyEnc），不拒绝保存
      const enc = encryptKey(plain)
      raw.apiKey = enc.value
      if (enc.enc) raw.keyEnc = true
      else delete raw.keyEnc
      continue
    }

    if (key === 'advModels' && patch.advModels && typeof patch.advModels === 'object') {
      const prev = raw.advModels && typeof raw.advModels === 'object' ? raw.advModels : {}
      raw.advModels = {
        ll: { ...(prev.ll || {}), ...definedOnly(patch.advModels.ll) },
        vision: { ...(prev.vision || {}), ...definedOnly(patch.advModels.vision) },
      }
      continue
    }

    raw[key] = patch[key]
  }

  writeRaw(raw)
  // 返回值与刚落盘的 raw 保持一致：不再重新走 load() 的历史迁移
  cache = normalizeSettings(raw)
  return clone(cache)
}

function reload() {
  cache = null
  return getAll()
}

module.exports = {
  DEFAULTS,
  LEGACY_SYSTEM_PROMPTS,
  getDefaults,
  getDefaultChat,
  normalizeSettings,
  migrateLegacyModelSlots,
  migrateAdvancedModels,
  OLD_DEFAULT_MODEL,
  getAll,
  setMany,
  reload,
  readSettings: getAll,
  writeSettings: setMany,
  getSafeStorage,
  encryptKey,
  decryptKey,
  normalizeLineEnds,
}
