'use strict'

// B07 复盘生成（036 §3.2~§3.14）
// 上下文装配在 core/context.js；本文件负责：
// - 生成编排：离线短路 / 缓存命中与版本校验 / 无 Key 拦截 / 调 chat（可注入）/ 解析校验 / 降级 / 原子落盘 / 单飞
// - IPC：review:build / review:get / review:clear（上下文与缓存工具）
//        + 规格通道 outline:build / outline:promptVer / summary:build / advice:build /
//          advice:regenerateQuiz / outline:saveCacheImg / outline:loadCacheImg
// 模型网络层由 core/ai.js + core/router.js 负责（默认懒加载，可注入 deps.chat 脱离真实 AI 自测）。

const fs = require('node:fs')
const path = require('node:path')

const REVIEW_CHANNELS = Object.freeze(['review:build', 'review:get', 'review:clear', 'review:abort'])
const B07_CHANNELS = Object.freeze([
  'review:build', 'review:get', 'review:clear', 'review:abort',
  'outline:build', 'outline:promptVer',
  'outline:raster', 'outline:exportPng', 'outline:saveDataUrl',
  'summary:build', 'advice:build', 'advice:regenerateQuiz',
  'outline:saveCacheImg', 'outline:loadCacheImg',
  'app:getAiCacheClearOnExit', 'app:setAiCacheClearOnExit',
  'ext:seekTo',
])

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const APP_LOG_MAX_BYTES = 1024 * 1024

const INFLIGHT = new Map()
const REVIEW_ABORTS = new Set()
let tmpCounter = 0

function asObject(payload) {
  return payload && typeof payload === 'object' ? payload : {}
}

function errText(err) {
  return err && err.message ? err.message : String(err)
}

function safeBaseName(file) {
  try {
    return file ? path.basename(String(file)) : ''
  } catch {
    return ''
  }
}

function safeResolve(file) {
  try { return path.resolve(String(file || '')) } catch { return String(file || '') }
}

function sleepSync(ms) {
  const end = Date.now() + Math.max(0, Number(ms) || 0)
  while (Date.now() < end) {}
}

function resolveDataDir(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.dataDir === 'string' && d.dataDir.trim()) return d.dataDir.trim()
  try { return require('../core/paths').getDataDir() } catch { return path.join(process.cwd(), 'data') }
}

function fmtBytes(n) {
  const v = Math.max(0, Number(n) || 0)
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  return `${(v / (1024 * 1024)).toFixed(1)} MB`
}

function corruptStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// §3.12.2 / H8：损坏缓存改名为 .corrupt-<ts>.bak 留证；返回备份路径（失败返回 ''）
function backupCorruptFile(file) {
  const backup = `${file}.corrupt-${corruptStamp()}.bak`
  try {
    if (!fs.existsSync(file)) return ''
    if (fs.existsSync(backup)) return backup
    fs.renameSync(file, backup)
    return backup
  } catch {
    return ''
  }
}

function getContext(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (d.context && typeof d.context === 'object') return d.context
  return require('../core/context')
}

// 把 context 内部的 Set 转成可经 IPC 结构化克隆的普通字段
function wireContext(r) {
  const out = { ...r }
  const real = out.real
  delete out.real
  out.realSecs = real instanceof Set ? Array.from(real) : []
  out.realCount = real instanceof Set ? real.size : Number(out.realCount) || 0
  return out
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 新命名：<base>.<mode>.v<ver>.<hash8>.<model>.json；旧命名兼容：<base>.<mode>.json
function matchesCacheName(name, base, modeFilter) {
  if (!base) return false
  const esc = escapeRegExp(base)
  const re = new RegExp(`^${esc}\\.(standard|creative|offline)(\\..*)?\\.json$`)
  if (!re.test(name)) return false
  if (modeFilter) {
    const m = new RegExp(`^${esc}\\.(standard|creative|offline)\\.`).exec(name)
    if (!m || m[1] !== modeFilter) return false
  }
  return true
}

function matchesModeInName(name, modeFilter) {
  return new RegExp(`\\.${modeFilter}\\.`).test(name)
}

// 读单个缓存目标：先新命名路径，再兼容旧命名路径；要求 cache.mtime >= source.mtime
function readCacheAt(target) {
  if (!target || !target.ok) return { ok: false, error: (target && target.error) || 'bad-args' }
  if (!target.cacheable) {
    return { ok: true, hit: false, reason: 'not-cacheable', cacheKey: '', cachePath: '', cacheable: false }
  }
  const candidates = [target.path]
  const legacy = path.join(target.dir, `${target.base}.${target.mode}.json`)
  if (legacy !== target.path) candidates.push(legacy)

  let reason = 'no-cache'
  for (const cachePath of candidates) {
    let st
    try { st = fs.statSync(cachePath) } catch { if (reason === 'no-cache') reason = 'no-cache'; continue }
    if (!st.isFile()) continue
    // 源文件必须存在且缓存不比源旧（>= 命中，< 视为过期）
    try {
      const src = fs.statSync(target.file)
      if (st.mtimeMs < src.mtimeMs) { reason = 'stale'; continue }
    } catch {
      reason = 'source-missing'
      continue
    }
    let data
    try {
      data = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    } catch {
      reason = 'corrupt'
      continue
    }
    if (!data || typeof data !== 'object') {
      reason = 'corrupt'
      continue
    }
    const ver = data.promptVer
    if (ver !== undefined && ver !== null && target.promptVer !== null && Number(ver) !== Number(target.promptVer)) {
      reason = 'version-mismatch'
      continue
    }
    return {
      ok: true,
      hit: true,
      data,
      cacheable: true,
      cacheKey: target.key,
      cachePath,
      legacy: cachePath !== target.path,
    }
  }
  return { ok: true, hit: false, reason, cacheable: true, cacheKey: target.key, cachePath: target.path }
}

function readReviewCache(payload, deps, ctxMod) {
  const cm = ctxMod || getContext(deps)
  const p = asObject(payload)
  const target = cm.computeReviewCacheKey(p, deps)
  if (!target || !target.ok) return { ok: false, error: (target && target.error) || 'bad-args' }
  return readCacheAt(target)
}

function clearReviewCache(payload, deps, ctxMod) {
  const cm = ctxMod || getContext(deps)
  const p = asObject(payload)
  const d = deps && typeof deps === 'object' ? deps : {}
  const all = p.all === true
  const file = typeof p.file === 'string' ? p.file.trim() : ''
  if (!all && !file) return { ok: false, error: 'no-file' }

  let kinds
  if (p.kind !== undefined && p.kind !== null && p.kind !== '') {
    const k = cm.normalizeKind(p.kind)
    if (!k) return { ok: false, error: 'bad-kind' }
    kinds = [k]
  } else {
    kinds = ['outline', 'summary', 'advice']
  }
  let modeFilter = ''
  if (p.mode !== undefined && p.mode !== null && p.mode !== '') modeFilter = cm.normalizeMode(p.mode)

  const dataDir = (() => {
    if (typeof d.dataDir === 'string' && d.dataDir.trim()) return d.dataDir.trim()
    try { return require('../core/paths').getDataDir() } catch { return '' }
  })()
  if (!dataDir) return { ok: false, error: 'no-data-dir' }

  const base = file ? path.basename(file, '.md') : ''
  const dirNames = new Set()
  for (const k of kinds) {
    const dirName = cm.CACHE_DIR_BY_KIND[k]
    if (dirName) dirNames.add(dirName)
  }
  if (all && kinds.length === 3) dirNames.add('outline-images')

  const removed = []
  for (const dirName of dirNames) {
    const dir = path.join(dataDir, dirName)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (!ent.isFile()) continue
      const name = ent.name
      if (dirName === 'outline-images') {
        if (!/\.png$/i.test(name)) continue
        if (modeFilter && !matchesModeInName(name, modeFilter)) continue
      } else {
        if (!/\.json$/i.test(name)) continue
        if (file) {
          if (!matchesCacheName(name, base, modeFilter)) continue
        } else if (modeFilter && !matchesModeInName(name, modeFilter)) {
          continue
        }
      }
      const full = path.join(dir, name)
      try {
        fs.rmSync(full, { force: true })
        removed.push(full)
      } catch {}
    }
  }
  return { ok: true, cleared: removed.length, files: removed.slice(0, 100), truncated: removed.length > 100 }
}

// ---------- 生成编排基础工具 ----------

// §3.14：日志落 <DATA_DIR>/app.log，>1MB 轮转保留 .1/.2/.3 三代；优先用注入的 log/appendAppLog
function fileLogSink(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const dataDir = resolveDataDir(d)
  const file = path.join(dataDir, 'app.log')
  return (kind, text) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      const moduleName = kind || 'app'
      const body = text === undefined || text === null ? '' : String(text)
      const line = `[${new Date().toISOString()}] [${moduleName}] ${body}\n`
      let size = 0
      try { size = fs.statSync(file).size } catch {}
      if (size + Buffer.byteLength(line, 'utf8') > APP_LOG_MAX_BYTES) {
        for (let i = 3; i >= 1; i--) {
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
}

function makeLog(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.log === 'function') {
    return (kind, text) => { try { d.log(kind, text) } catch {} }
  }
  if (typeof d.appendAppLog === 'function') {
    return (kind, text) => { try { d.appendAppLog(kind, text) } catch {} }
  }
  return fileLogSink(d)
}

function resolveSettings(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.readSettings === 'function') {
    try { return d.readSettings() || {} } catch { return {} }
  }
  if (d.settings && typeof d.settings === 'object') return d.settings
  try {
    const mod = require('../core/settings')
    if (mod && typeof mod.readSettings === 'function') return mod.readSettings() || {}
    if (mod && typeof mod.getAll === 'function') return mod.getAll() || {}
  } catch {}
  return {}
}

function resolveHasKey(deps, settings) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.hasKey === 'function') {
    try { return Boolean(d.hasKey()) } catch { return false }
  }
  try {
    const ai = require('../core/ai')
    if (ai && typeof ai.hasKey === 'function') return Boolean(ai.hasKey(settings))
  } catch {}
  try {
    const router = require('../core/router')
    if (router && typeof router.hasKey === 'function') return Boolean(router.hasKey(settings))
  } catch {}
  const s = settings && typeof settings === 'object' ? settings : {}
  return Boolean(String(s.apiKey || '').trim() || String(process.env.DEEPSEEK_API_KEY || '').trim())
}

function resolveChatFn(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  if (typeof d.chat === 'function') return d.chat
  try {
    const ai = require('../core/ai')
    if (ai && typeof ai.chat === 'function') return ai.chat
  } catch {}
  return null
}

// 兼容真实 chat() 返回字符串，以及占位实现返回 {ok:false,error}
function coerceChatText(res) {
  if (typeof res === 'string') return res
  if (res === null || res === undefined) return ''
  if (typeof res === 'object') {
    if (res.aborted === true) throw new Error('canceled')
    if (res.ok === false) throw new Error(String(res.error || 'AI 调用失败'))
    for (const key of ['reply', 'content', 'text', 'data']) {
      if (typeof res[key] === 'string') return res[key]
    }
  }
  return String(res)
}

// 前向兼容：为每次复盘调用附带任务桶标记 tokenKind（outline/summary/advice）。
// 当前 core/ai.js 的 chat(payload, options) 暂不消费该字段、ai-chat 只按 coursePrompt 记 course/web，
// 因此现阶段仍会落入 web 桶；待 B15/B02 接入 tokenKind（见回执最小方案）后即自动分桶。
// 同时放入 payload 与第二参数 options，兼容上游任一种透传实现；不传时保持原调用形态不变。
async function invokeChat(deps, chatOpts, tokenKind) {
  const fn = resolveChatFn(deps)
  if (!fn) throw new Error('AI 调用接口不可用')
  const base = chatOpts && typeof chatOpts === 'object' ? chatOpts : {}
  const kind = typeof tokenKind === 'string' && tokenKind.trim() ? tokenKind.trim() : ''
  const signal = deps && deps._reviewSignal && typeof deps._reviewSignal.addEventListener === 'function' ? deps._reviewSignal : null
  const payload = Object.assign({}, base, kind ? { tokenKind: kind } : {}, signal ? { signal } : {})
  const options = Object.assign({}, kind ? { tokenKind: kind } : {}, signal ? { signal } : {})
  if (signal && signal.aborted) throw new Error('canceled')
  try {
    const res = Object.keys(options).length ? await fn(payload, options) : await fn(payload)
    if (res && typeof res === 'object' && res.aborted === true) throw new Error('canceled')
    if (signal && signal.aborted) throw new Error('canceled')
    return coerceChatText(res)
  } catch (err) {
    if (signal && signal.aborted) throw new Error('canceled')
    if (err && String(err.message || err) === 'canceled') throw err
    throw err
  }
}

// §3.12.2 H1：同目录临时文件 → fsync → rename；EPERM/EACCES/EBUSY 有限重试；失败清理 tmp、保留旧 final
function atomicWriteFile(finalPath, data) {
  let tmp = ''
  try {
    fs.mkdirSync(path.dirname(finalPath), { recursive: true })
    tmp = `${finalPath}.tmp-${process.pid}-${++tmpCounter}`
    const fd = fs.openSync(tmp, 'w')
    try {
      if (Buffer.isBuffer(data)) fs.writeFileSync(fd, data)
      else fs.writeFileSync(fd, String(data), 'utf8')
      try { fs.fsyncSync(fd) } catch {}
    } finally {
      try { fs.closeSync(fd) } catch {}
    }
    let lastErr = null
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmp, finalPath)
        tmp = ''
        return { ok: true }
      } catch (err) {
        lastErr = err
        const code = err && err.code
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break
        sleepSync(50 * (attempt + 1))
      }
    }
    return { ok: false, error: lastErr || new Error('rename failed') }
  } catch (err) {
    return { ok: false, error: err }
  } finally {
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }) } catch {}
    }
  }
}

// §3.11.1 + H1/H3/H8：缓存命中判定
// - force 完全跳过；mtime(cache)>=mtime(src)；promptVer 严格相等；0 是合法版本号
// - 先查新命名（<base>.<mode>.v<ver>.<hash8>.<model>.json），再兼容旧命名 <base>.<mode>.json
// - 损坏 JSON 视为 miss、改名留证并写日志；版本不符写日志后重生成
function checkCacheHit(kind, cacheTarget, file, force, log) {
  if (force) return null
  if (!cacheTarget || !cacheTarget.ok || !cacheTarget.cacheable) return null
  let srcStat
  try { srcStat = fs.statSync(file) } catch { return null }

  const candidates = [cacheTarget.path]
  const legacy = path.join(cacheTarget.dir, `${cacheTarget.base}.${cacheTarget.mode}.json`)
  if (legacy !== cacheTarget.path) candidates.push(legacy)

  for (const cachePath of candidates) {
    let st
    try { st = fs.statSync(cachePath) } catch { continue }
    if (!st.isFile()) continue
    if (!(st.mtimeMs >= srcStat.mtimeMs)) continue
    let cached
    try {
      cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    } catch {
      log('cache', `缓存损坏，视为 miss：${kind} ${path.basename(cachePath)}`)
      const backup = backupCorruptFile(cachePath)
      if (backup) log('cache', `损坏缓存已备份：${path.basename(backup)}`)
      continue
    }
    if (!cached || typeof cached !== 'object') {
      log('cache', `缓存损坏，视为 miss：${kind} ${path.basename(cachePath)}`)
      const backup = backupCorruptFile(cachePath)
      if (backup) log('cache', `损坏缓存已备份：${path.basename(backup)}`)
      continue
    }
    const ver = cached.promptVer
    const verMissing = ver === undefined || ver === null
    const want = cacheTarget.promptVer
    if (!verMissing && ver === want) return cached
    log(kind, `缓存版本不符（${verMissing ? '无' : ver} → ${want}），重新生成`)
    return null
  }
  return null
}

function writeCache(kind, cacheTarget, out, log) {
  if (!cacheTarget || !cacheTarget.ok || !cacheTarget.cacheable) return false
  const r = atomicWriteFile(cacheTarget.path, JSON.stringify(out, null, 2))
  if (!r.ok) {
    log('cache', `写入失败 ${kind} ${cacheTarget.path}: ${errText(r.error)}`)
    return false
  }
  return true
}

// §3.13.2 H2：单飞 + force 串行化；finally 只在仍是自己时删除
async function runSingleFlight(key, force, fn, log) {
  const lg = typeof log === 'function' ? log : () => {}
  const prev = INFLIGHT.get(key)
  if (!force && prev) {
    lg('cache', `单飞：复用进行中的请求 ${key}`)
    return prev
  }
  if (force && prev) {
    lg('cache', `单飞：force 等待进行中请求完成后串行 ${key}`)
    try { await prev } catch {}
    return start()
  }
  return start()

  function start() {
    let p
    p = Promise.resolve().then(fn).finally(() => {
      if (INFLIGHT.get(key) === p) INFLIGHT.delete(key)
    })
    INFLIGHT.set(key, p)
    return p
  }
}

function outlineFallbackDraft(ctxMod, file, deps, creative, reason) {
  const draft = ctxMod.draftOutlineByTime(file, deps)
  const out = draft || { ok: false, error: 'log-empty' }
  out.degraded = true
  out.creative = creative
  if (out.ok) out.ext = 0
  if (reason !== undefined && reason !== null) out.degradeReason = String(reason).slice(0, 200)
  return out
}

// §3.3.2 / §3.4 / §3.5 / §3.10：知识导图生成
async function buildOutline(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const log = makeLog(d)
  const input = asObject(payload)
  const file = typeof input.file === 'string' ? input.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const force = Boolean(input.force)
  const settings = resolveSettings(d)
  const mode = ctxMod.normalizeMode(settings && settings.aiMode)
  const creative = mode === 'creative'

  return runSingleFlight(`outline::${safeResolve(file)}::${mode}`, force, async () => {
    // 离线：不查缓存/Key，返回草稿，不写缓存
    if (mode === 'offline') {
      const sel = ctxMod.selectLogs({ file, limit: 1 }, d)
      if (!sel.ok) {
        log('outline', `源文件校验拒绝（${sel.error}）：${safeBaseName(file)}`)
        return { ok: false, error: sel.error }
      }
      const draft = ctxMod.draftOutlineByTime(file, d)
      const out = draft || { ok: false, error: 'log-empty' }
      if (out.ok) {
        out.offline = true
        out.creative = false
        out.ext = 0
      }
      return out
    }

    const cacheTarget = ctxMod.computeReviewCacheKey({ file, kind: 'outline', mode }, d)
    if (!cacheTarget.ok) return { ok: false, error: cacheTarget.error }
    const cached = checkCacheHit('outline', cacheTarget, file, force, log)
    if (cached) return cached

    const sel = ctxMod.selectLogs({ file, limit: 1 }, d)
    if (!sel.ok) {
      log('outline', `源文件校验拒绝（${sel.error}）：${safeBaseName(file)}`)
      return { ok: false, error: sel.error }
    }
    const ctx = ctxMod.loadLogCtx(file, d)
    if (!ctx) return { ok: false, error: 'log-not-found' }
    if (!resolveHasKey(d, settings)) return { ok: false, error: 'ai-not-configured' }

    const built = ctxMod.buildReviewContext({ file, kind: 'outline', mode }, d)
    if (!built.ok) return { ok: false, error: built.error }
    const bands = built.counts
    log('outline', `按时长定分支数：${bands.durMin}min → ${bands.brLo}~${bands.brHi} 分支 / 每支 ${bands.ptLo}~${bands.ptHi} 要点`)

    let raw = ''
    try {
      raw = await invokeChat(d, { skipPersona: true, enableSearch: false, maxTokens: built.maxTokens, messages: built.messages }, 'outline')
    } catch (err) {
      const msg = errText(err)
      if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) {
        log('outline', '用户取消生成')
        return { ok: false, error: 'canceled' }
      }
      log('outline', `模型调用失败，退成结构草稿：${msg.slice(0, 120)}`)
      return outlineFallbackDraft(ctxMod, file, d, creative, msg)
    }

    let parsed = ctxMod.extractJson(raw)
    if (!parsed || !Array.isArray(parsed.branches)) {
      const repaired = ctxMod.repairTruncatedOutlineJson(raw)
      if (!repaired) {
        log('outline', `JSON 解析失败，退成结构草稿。模型原始输出前 300 字：${String(raw).slice(0, 300)}`)
        return outlineFallbackDraft(ctxMod, file, d, creative, '模型输出解析失败，已退成按时间切分的草稿')
      }
      log('outline', `JSON 被截断，已修复出 ${repaired.branches.length} 个完整分支`)
      raw = repaired.raw
      const parsedFinal = ctxMod.extractJson(raw)
      const useParsed = parsedFinal && Array.isArray(parsedFinal.branches)
        ? parsedFinal
        : (parsed && typeof parsed === 'object' ? parsed : null)
      if (!useParsed || !Array.isArray(useParsed.branches) || !useParsed.branches.length) {
        return outlineFallbackDraft(ctxMod, file, d, creative, '模型输出解析失败')
      }
      parsed = useParsed
    }

    let out = ctxMod.normalizeOutline(parsed, { real: ctx.real, meta: ctx.meta, creative })
    if (!out.ok) {
      if (out.error === 'no-valid-branches') {
        log('outline', '有效分支为 0（时间戳全无出处），退成结构草稿')
        return outlineFallbackDraft(ctxMod, file, d, creative, '模型输出没有可用的时间戳，已退成按时间切分的草稿')
      }
      log('outline', `JSON 解析失败，退成结构草稿。模型原始输出前 300 字：${String(raw).slice(0, 300)}`)
      return outlineFallbackDraft(ctxMod, file, d, creative, '模型输出解析失败，已退成按时间切分的草稿')
    }

    // 第104轮补充：创造模式首轮没有一个带 ext:true 的扩展要点（ext=0）时，用同一材料追加一次强指令重试；
    // 真实日志曾出现「创造模式=true 但 扩展=0」，模型把溯源规则套到扩展要点上导致扩展内容从未生成。
    if (creative && out.ok && !(Number(out.ext) > 0)) {
      try {
        const retryMessages = built.messages.map((m) => {
          if (!m || m.role !== 'system') return m
          return {
            role: 'system',
            content: String(m.content || '') + '\n\n【纠正上次输出】上一次生成的 JSON 里没有任何带 "ext":true 的扩展要点，这是错误的。请重新输出完整 JSON：保留原有分支与带 sec 的原文要点，并在每个分支的 points 数组里再补 1~2 条 {"text":"…","ext":true}（ext 必须是布尔 true、不带 sec，内容为这节课没讲但相关的通识/延伸/对比）；每个分支都必须有。只输出 JSON，不要解释。',
          }
        })
        log('outline', '创造模式首轮未输出扩展要点（扩展=0），自动追加一次强指令重试')
        const raw2 = await invokeChat(d, { skipPersona: true, enableSearch: false, maxTokens: built.maxTokens, messages: retryMessages }, 'outline')
        let parsed2 = ctxMod.extractJson(raw2)
        if (!parsed2 || !Array.isArray(parsed2.branches)) {
          const rep2 = ctxMod.repairTruncatedOutlineJson(raw2)
          if (rep2) {
            const p2 = ctxMod.extractJson(rep2.raw)
            parsed2 = p2 && Array.isArray(p2.branches)
              ? p2
              : Object.assign({}, parsed2 && typeof parsed2 === 'object' ? parsed2 : {}, { branches: rep2.branches })
          }
        }
        if (parsed2 && Array.isArray(parsed2.branches) && parsed2.branches.length) {
          const out2 = ctxMod.normalizeOutline(parsed2, { real: ctx.real, meta: ctx.meta, creative })
          if (out2 && out2.ok) {
            log('outline', `创造模式重试完成：分支=${out2.branches.length} 扩展=${out2.ext || 0}`)
            if (Number(out2.ext) > 0) out = out2
          }
        }
      } catch (err2) {
        const msg2 = errText(err2)
        if (msg2 === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) return { ok: false, error: 'canceled' }
        log('outline', `创造模式重试扩展要点失败（保留首轮结果）：${msg2.slice(0, 120)}`)
      }
    }

    const q = ctxMod.outlineQuality(out.branches)
    if (q.warn) {
      log('outline', `⚠ 要点疑似照抄原话：${q.spoken}/${q.total} 条像口语碎片（应为提炼后的结论）`)
    }
    if (creative && !(Number(out.ext) > 0)) {
      log('outline', '创造模式重试后仍无扩展要点（扩展=0），本次不写缓存，下次生成会重新尝试')
    } else {
      writeCache('outline', cacheTarget, out, log)
    }
    log('outline', `生成完成 分支=${out.branches.length} 丢弃无出处=${out.dropped} 扩展=${out.ext} 创造模式=${creative} file=${path.basename(file)}`)
    return out
  }, log)
}

// §3.6：课程总结生成（首次解析失败兜底重试一次，重试重新给原文截 30000）
async function buildSummary(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const log = makeLog(d)
  const input = asObject(payload)
  const file = typeof input.file === 'string' ? input.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const force = Boolean(input.force)
  const settings = resolveSettings(d)
  const mode = ctxMod.normalizeMode(settings && settings.aiMode)
  const creative = mode === 'creative'

  if (mode === 'offline') return { ok: false, error: 'offline-mode' }

  return runSingleFlight(`summary::${safeResolve(file)}::${mode}`, force, async () => {
    const cacheTarget = ctxMod.computeReviewCacheKey({ file, kind: 'summary', mode }, d)
    if (!cacheTarget.ok) return { ok: false, error: cacheTarget.error }
    const cached = checkCacheHit('summary', cacheTarget, file, force, log)
    if (cached) return cached

    const sel = ctxMod.selectLogs({ file, limit: 1 }, d)
    if (!sel.ok) {
      log('summary', `源文件校验拒绝（${sel.error}）：${safeBaseName(file)}`)
      return { ok: false, error: sel.error }
    }
    const ctx = ctxMod.loadLogCtx(file, d)
    if (!ctx) return { ok: false, error: 'log-not-found' }
    if (!resolveHasKey(d, settings)) return { ok: false, error: 'ai-not-configured' }

    const built = ctxMod.buildReviewContext({ file, kind: 'summary', mode }, d)
    if (!built.ok) return { ok: false, error: built.error }
    const c = built.counts
    log('summary', `按时长定框架数：${c.durMin}min → ${c.sumLo}~${c.sumHi} 条`)

    let raw = ''
    try {
      raw = await invokeChat(d, { skipPersona: true, enableSearch: false, maxTokens: built.maxTokens, messages: built.messages }, 'summary')
    } catch (err) {
      const msg = errText(err)
      if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) {
        log('summary', '用户取消生成')
        return { ok: false, error: 'canceled' }
      }
      log('summary', `模型调用失败：${msg.slice(0, 160)}`)
      return { ok: false, error: 'ai-failed', detail: msg.slice(0, 200) }
    }

    let parsed = ctxMod.extractJson(raw)
    if (!parsed) {
      log('summary', `JSON 解析失败，原始输出前 300 字：${String(raw).slice(0, 300)}`)
      const retryMsgs = ctxMod.buildRetryMessages('summary', ctx.body)
      let retryRaw = ''
      let retryOk = false
      try {
        retryRaw = await invokeChat(d, { skipPersona: true, enableSearch: false, messages: retryMsgs.messages }, 'summary')
        retryOk = true
      } catch (err) {
        const msg = errText(err)
        if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) {
          log('summary', '用户取消生成（兜底重试）')
          return { ok: false, error: 'canceled' }
        }
        log('summary', `兜底重试调用失败：${msg.slice(0, 160)}`)
      }
      parsed = retryOk ? ctxMod.extractJson(retryRaw) : null
      if (parsed) {
        log('summary', '兜底重试成功')
      } else if (retryOk) {
        const s = String(retryRaw)
        log('summary', `兜底重试仍失败｜长度=${s.length}｜头200：${s.slice(0, 200)}｜尾300：${s.slice(-300)}`)
      }
      if (!parsed) return { ok: false, error: 'parse-failed' }
    }

    const out = ctxMod.normalizeSummary(parsed, { real: ctx.real, meta: ctx.meta, creative })
    if (!out.ok) {
      log('summary', '有效内容为 0，判定失败')
      return { ok: false, error: 'parse-failed' }
    }
    writeCache('summary', cacheTarget, out, log)
    log('summary', `生成完成 框架=${out.outline.length} 概念=${out.concepts.length} 强调=${out.emphasis.length} 易错=${out.pitfalls.length} 丢弃=${out.dropped} file=${path.basename(file)}`)
    return out
  }, log)
}

// §3.7：学习建议生成（解析失败重试一次；区分 sec-mismatch / empty-content）
async function buildAdvice(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const log = makeLog(d)
  const input = asObject(payload)
  const file = typeof input.file === 'string' ? input.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const force = Boolean(input.force)
  const settings = resolveSettings(d)
  const mode = ctxMod.normalizeMode(settings && settings.aiMode)

  if (mode === 'offline') return { ok: false, error: 'offline-mode' }

  return runSingleFlight(`advice::${safeResolve(file)}::${mode}`, force, async () => {
    const cacheTarget = ctxMod.computeReviewCacheKey({ file, kind: 'advice', mode }, d)
    if (!cacheTarget.ok) return { ok: false, error: cacheTarget.error }
    const cached = checkCacheHit('advice', cacheTarget, file, force, log)
    if (cached) return cached

    const sel = ctxMod.selectLogs({ file, limit: 1 }, d)
    if (!sel.ok) {
      log('advice', `源文件校验拒绝（${sel.error}）：${safeBaseName(file)}`)
      return { ok: false, error: sel.error }
    }
    const ctx = ctxMod.loadLogCtx(file, d)
    if (!ctx) return { ok: false, error: 'log-not-found' }
    if (!resolveHasKey(d, settings)) return { ok: false, error: 'ai-not-configured' }

    const built = ctxMod.buildReviewContext({ file, kind: 'advice', mode }, d)
    if (!built.ok) return { ok: false, error: built.error }

    let raw = ''
    try {
      raw = await invokeChat(d, { skipPersona: true, enableSearch: false, maxTokens: built.maxTokens, messages: built.messages }, 'advice')
    } catch (err) {
      const msg = errText(err)
      if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) {
        log('advice', '用户取消生成')
        return { ok: false, error: 'canceled' }
      }
      log('advice', `模型调用失败：${msg.slice(0, 160)}`)
      return { ok: false, error: 'ai-failed', detail: msg.slice(0, 200) }
    }

    let parsed = ctxMod.extractJson(raw)
    if (!parsed) {
      log('advice', `JSON 解析失败，原始输出前 300 字：${String(raw).slice(0, 300)}`)
      const retryMsgs = ctxMod.buildRetryMessages('advice', ctx.body)
      let retryRaw = ''
      let retryOk = false
      try {
        retryRaw = await invokeChat(d, { skipPersona: true, enableSearch: false, messages: retryMsgs.messages }, 'advice')
        retryOk = true
      } catch (err) {
        const msg = errText(err)
        if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) {
          log('advice', '用户取消生成（兜底重试）')
          return { ok: false, error: 'canceled' }
        }
        log('advice', `兜底重试调用失败：${msg.slice(0, 160)}`)
      }
      parsed = retryOk ? ctxMod.extractJson(retryRaw) : null
      if (parsed) {
        log('advice', '兜底重试成功')
      } else if (retryOk) {
        const s = String(retryRaw)
        log('advice', `兜底重试仍失败｜长度=${s.length}｜头200：${s.slice(0, 200)}｜尾300：${s.slice(-300)}`)
      }
      if (!parsed) return { ok: false, error: 'parse-failed' }
    }

    const out = ctxMod.normalizeAdvice(parsed, { real: ctx.real, meta: ctx.meta })
    if (!out.ok) {
      const secs = out.modelSecs || {}
      const modelSecLine = [...(secs.weak || []), ...(secs.path || []), ...(secs.quiz || [])].join(',')
      log('advice', `sec 诊断｜模型给 ${modelSecLine}｜原文真实点前8 ${(out.realSample || []).join(',')}`)
      log('advice', `有效内容为 0，判定失败｜模型原始条数 ${JSON.stringify(out.rawCounts || {})}｜被出处校验丢弃 ${out.dropped || 0} 条`)
      return { ok: false, error: out.error }
    }
    writeCache('advice', cacheTarget, out, log)
    log('advice', `生成完成 难度=${out.level} 易错=${out.weakSpots.length} 路径=${out.reviewPath.length} 自测=${out.quiz.length} 丢弃=${out.dropped} file=${path.basename(file)}`)
    return out
  }, log)
}

// §3.8：只重出题，不写回缓存、不重跑整份建议、无 offline 判断
async function regenerateQuiz(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const log = makeLog(d)
  const input = asObject(payload)
  const file = typeof input.file === 'string' ? input.file.trim() : ''
  if (!file) return { ok: false, error: 'no-file' }
  const n = ctxMod.clampQuizCount(input.count)

  return runSingleFlight(`quiz::${safeResolve(file)}::${n}`, false, async () => {
    const sel = ctxMod.selectLogs({ file, limit: 1 }, d)
    if (!sel.ok) {
      log('advice', `源文件校验拒绝（${sel.error}）：${safeBaseName(file)}`)
      return { ok: false, error: sel.error }
    }
    const ctx = ctxMod.loadLogCtx(file, d)
    if (!ctx) return { ok: false, error: 'log-not-found' }
    const settings = resolveSettings(d)
    if (!resolveHasKey(d, settings)) return { ok: false, error: 'ai-not-configured' }

    const built = ctxMod.buildReviewContext({ file, kind: 'quiz', count: n }, d)
    if (!built.ok) return { ok: false, error: built.error }

    let raw = ''
    try {
      raw = await invokeChat(d, { skipPersona: true, enableSearch: false, maxTokens: built.maxTokens, messages: built.messages }, 'advice')
    } catch (err) {
      const msg = errText(err)
      if (msg === 'canceled' || (d._reviewSignal && d._reviewSignal.aborted)) return { ok: false, error: 'canceled' }
      return { ok: false, error: msg }
    }

    const parsed = ctxMod.extractJson(raw)
    if (!parsed || !Array.isArray(parsed.quiz)) return { ok: false, error: 'parse-failed' }
    const out = ctxMod.normalizeQuiz(parsed, { real: ctx.real, count: n })
    if (!out.ok) return { ok: false, error: 'parse-failed' }
    log('advice', `重新出题 ${out.quiz.length} 道（丢弃 ${out.dropped} 条无出处）`)
    return { ok: true, quiz: out.quiz, dropped: out.dropped }
  }, log)
}

// 统一分发（便于测试/调用方按 kind 调用；不改变 review:build 的纯上下文语义）
async function generateReview(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const input = asObject(payload)
  const kind = ctxMod.normalizeKind(input.kind !== undefined ? input.kind : input.view)
  if (kind === 'outline') return buildOutline(input, d)
  if (kind === 'summary') return buildSummary(input, d)
  if (kind === 'advice') return buildAdvice(input, d)
  if (kind === 'quiz') return regenerateQuiz(input, d)
  return { ok: false, error: 'bad-kind' }
}

// ---------- 导图位图缓存（§3.11.5 + H1 原子写 + PNG 魔数校验） ----------

function sanitizeCacheImgKey(key) {
  return String(key === undefined || key === null ? '' : key).replace(/[\\/:*?"<>|]/g, '_').slice(0, 180)
}

function cacheImgDir(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  let dataDir = typeof d.dataDir === 'string' && d.dataDir.trim() ? d.dataDir.trim() : ''
  if (!dataDir) {
    try { dataDir = require('../core/paths').getDataDir() } catch { dataDir = path.join(process.cwd(), 'data') }
  }
  return path.join(dataDir, 'outline-images')
}

function saveCacheImg(payload, deps) {
  const p = asObject(payload)
  const key = sanitizeCacheImgKey(p.key)
  const dataUrl = String(p.dataUrl || '')
  if (!key || !dataUrl.startsWith('data:image/')) return { ok: false, error: 'bad-args' }
  const b64 = dataUrl.split(',')[1] || ''
  const buf = Buffer.from(b64, 'base64')
  const full = path.join(cacheImgDir(deps), `${key}.png`)
  const w = atomicWriteFile(full, buf)
  if (!w.ok) {
    const log = makeLog(deps)
    log('cache', `写入失败 outline-image ${full}: ${errText(w.error)}`)
    return { ok: false, error: errText(w.error) }
  }
  let bytes = buf.length
  try { bytes = fs.statSync(full).size } catch {}
  return { ok: true, path: full, bytes }
}

function loadCacheImg(payload, deps) {
  const p = asObject(payload)
  const key = sanitizeCacheImgKey(p.key)
  if (!key) return { ok: false, error: 'bad-args' }
  const full = path.join(cacheImgDir(deps), `${key}.png`)
  try {
    if (!fs.existsSync(full)) return { ok: false, error: 'miss' }
    const buf = fs.readFileSync(full)
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
      const log = makeLog(deps)
      log('cache', `位图缓存损坏，按 miss 处理：${path.basename(full)}`)
      return { ok: false, error: 'miss' }
    }
    return { ok: true, dataUrl: 'data:image/png;base64,' + buf.toString('base64') }
  } catch (err) {
    return { ok: false, error: errText(err) }
  }
}

// ---------- §3.11.6 可再生缓存统计 / 清理 / 退出清 AI 缓存 ----------

function dirStats(dir) {
  let files = 0
  let bytes = 0
  const walk = (cur) => {
    let entries
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (ent.isFile()) {
        files++
        try { bytes += fs.statSync(full).size } catch {}
      }
    }
  }
  walk(dir)
  return { files, bytes }
}

// 只统计四项 AI 可再生缓存（outlines / summaries / advices / outline-images）
function statAiCache(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const targets = ctxMod.renewableCacheTargets(null, d)
  let files = 0
  let bytes = 0
  const dirs = targets.map((t) => {
    const s = dirStats(t.dir)
    files += s.files
    bytes += s.bytes
    return { name: t.name, label: t.label, dir: t.dir, files: s.files, bytes: s.bytes }
  })
  return { files, bytes, dirs }
}

// 删除四项 AI 可再生缓存；绝不删 data/log、data/exports、chats/settings 等
function clearAiCache(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const ctxMod = getContext(d)
  const log = makeLog(d)
  const targets = ctxMod.renewableCacheTargets(null, d)
  let done = 0
  let freed = 0
  let failed = 0
  for (const t of targets) {
    if (!fs.existsSync(t.dir)) continue
    const before = dirStats(t.dir)
    try {
      fs.rmSync(t.dir, { recursive: true, force: true })
      done++
      freed += before.bytes
    } catch (err) {
      failed++
      log('cache', `退出清 AI 缓存失败（${t.label}）：${errText(err)}`)
    }
  }
  return { ok: failed === 0, done, freed, failed }
}

function getAiCacheClearOnExit(deps) {
  const settings = resolveSettings(deps)
  const stat = statAiCache(deps)
  return { ok: true, enabled: Boolean(settings && settings.aiCacheClearOnExit), files: stat.files, bytes: stat.bytes }
}

// 写设置后回读校验；不一致/写入失败返回 verify-failed
function setAiCacheClearOnExit(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const p = asObject(payload)
  const enabled = Boolean(p.enabled)
  const log = makeLog(d)
  let writeErr = null
  try {
    if (typeof d.setSettings === 'function') {
      d.setSettings({ aiCacheClearOnExit: enabled })
    } else if (typeof d.writeSettings === 'function') {
      d.writeSettings({ aiCacheClearOnExit: enabled })
    } else {
      const mod = require('../core/settings')
      if (!mod || typeof mod.setMany !== 'function') throw new Error('settings.setMany 不可用')
      mod.setMany({ aiCacheClearOnExit: enabled })
    }
  } catch (err) {
    writeErr = err
  }
  const after = resolveSettings(d)
  const actual = Boolean(after && after.aiCacheClearOnExit)
  const stat = statAiCache(d)
  if (writeErr || actual !== enabled) {
    if (writeErr) log('cache', `写入退出清 AI 缓存设置失败：${errText(writeErr).slice(0, 160)}`)
    log('cache', `退出清 AI 缓存设置未生效：期望 ${enabled ? '开启' : '关闭'}、回读 ${actual ? '开启' : '关闭'}`)
    return { ok: false, enabled: actual, error: 'verify-failed', files: stat.files, bytes: stat.bytes }
  }
  log('cache', `退出时清 AI 缓存 = ${enabled ? '开启' : '关闭'}`)
  return { ok: true, enabled: actual, files: stat.files, bytes: stat.bytes }
}

// 供 before-quit 调用：仅当 aiCacheClearOnExit 为 true 时清四项缓存并写日志
function runAiCacheExitClean(deps) {
  const settings = resolveSettings(deps)
  if (!settings || settings.aiCacheClearOnExit !== true) {
    return { ok: true, skipped: true, done: 0, freed: 0, failed: 0 }
  }
  const log = makeLog(deps)
  const r = clearAiCache(deps)
  log('cache', `退出清 AI 缓存：${r.done} 项 / ${fmtBytes(r.freed)}`)
  return { ok: r.ok, skipped: false, done: r.done, freed: r.freed, failed: r.failed }
}

// ---------- 033 §3.14 / 054 §5.2 B06 渲染与导出通道（T33） ----------

const RASTER_SETTLE_MS = 700
const RASTER_RESTORE_MS = 120
const RASTER_CAPTURE_TIMEOUT_MS = 15000
const RASTER_DIFF = 10
const RASTER_PAD = 16
const RASTER_REFETCH_MS = 400

let rasterBusy = false
let rasterSeq = 0

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)))
}

function electronApi(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  let e = {}
  try {
    const m = require('electron')
    if (m && typeof m === 'object') e = m
  } catch {}
  return {
    dialog: d.dialog || e.dialog,
    app: d.app || e.app,
    nativeImage: d.nativeImage || e.nativeImage,
  }
}

function getWin(deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  try { return typeof d.getWindow === 'function' ? d.getWindow() : null } catch { return null }
}

function winAlive(win) {
  if (!win) return false
  try {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false
  } catch {
    return false
  }
  return Boolean(win.webContents)
}

function attachDebugger(wc) {
  const dbg = wc && wc.debugger
  if (!dbg || typeof dbg.attach !== 'function' || typeof dbg.sendCommand !== 'function') {
    throw new Error('no-debugger')
  }
  let already = false
  try { already = typeof dbg.isAttached === 'function' && dbg.isAttached() } catch {}
  if (!already) dbg.attach('1.3')
  return { dbg, attachedByUs: !already }
}

function detachDebugger(dbg, attachedByUs) {
  if (!dbg || !attachedByUs) return
  try { if (typeof dbg.detach === 'function') dbg.detach() } catch {}
}

function captureScreenshot(dbg, params, timeoutMs) {
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RASTER_CAPTURE_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      reject(new Error('capture-timeout'))
    }, ms)
    Promise.resolve()
      .then(() => dbg.sendCommand('Page.captureScreenshot', params))
      .then(
        (r) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(r)
        },
        (e) => {
          if (done) return
          done = true
          clearTimeout(timer)
          reject(e)
        },
      )
  })
}

function decodeCapturePng(res) {
  if (!res || typeof res.data !== 'string' || !res.data) throw new Error('empty-shot')
  const buf = Buffer.from(res.data, 'base64')
  if (!buf.length) throw new Error('empty-shot')
  return buf
}

// 裁掉与左上角同色的空白边；全空白返回 null（→ 渲染层/主进程触发重截或 empty-shot）
function cropPngToContent(pngBuf, nativeImage) {
  let img = null
  try { img = nativeImage && typeof nativeImage.createFromBuffer === 'function' ? nativeImage.createFromBuffer(pngBuf) : null } catch { img = null }
  if (!img) return { buffer: pngBuf, w: 0, h: 0, bytes: pngBuf.length, raw: true }
  let size = { width: 0, height: 0 }
  try { size = img.getSize() } catch {}
  const w = Number(size && size.width) || 0
  const h = Number(size && size.height) || 0
  if (w <= 0 || h <= 0) return { buffer: pngBuf, w: 0, h: 0, bytes: pngBuf.length, raw: true }
  let bmp = null
  try { bmp = typeof img.toBitmap === 'function' ? img.toBitmap() : null } catch { bmp = null }
  if (!bmp || bmp.length < w * h * 4) return { buffer: pngBuf, w, h, bytes: pngBuf.length, raw: true }
  const b0 = bmp[0]
  const g0 = bmp[1]
  const r0 = bmp[2]
  const a0 = bmp[3]
  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4
      const diff =
        Math.abs(bmp[i] - b0) > RASTER_DIFF ||
        Math.abs(bmp[i + 1] - g0) > RASTER_DIFF ||
        Math.abs(bmp[i + 2] - r0) > RASTER_DIFF ||
        (a0 > 0 && Math.abs(bmp[i + 3] - a0) > RASTER_DIFF)
      if (diff) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < 0 || maxY < 0) return null
  const x0 = Math.max(0, minX - RASTER_PAD)
  const y0 = Math.max(0, minY - RASTER_PAD)
  const x1 = Math.min(w - 1, maxX + RASTER_PAD)
  const y1 = Math.min(h - 1, maxY + RASTER_PAD)
  const cw = x1 - x0 + 1
  const ch = y1 - y0 + 1
  if (cw <= 0 || ch <= 0) return null
  try {
    const cropped = img.crop({ x: x0, y: y0, width: cw, height: ch })
    const out = cropped.toPNG()
    if (out && out.length) return { buffer: out, w: cw, h: ch, bytes: out.length, raw: false }
  } catch {}
  return { buffer: pngBuf, w, h, bytes: pngBuf.length, raw: true }
}

function restoreWindowSize(win, prev) {
  if (!win || !prev) return
  try { if (typeof win.isMaximized === 'function' && win.isMaximized()) win.unmaximize() } catch {}
  try { if (typeof win.setContentSize === 'function') win.setContentSize(prev[0], prev[1]) } catch {}
}

// outline:raster：{rect,scale,title,bg} → {ok,dataUrl,w,h,bytes}；并发返回 busy
async function rasterize(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const outlineMod = require('../core/outline')
  const v = outlineMod.validateRasterRequest(payload)
  if (!v.ok) return v
  if (rasterBusy) return { ok: false, error: 'busy' }
  const win = getWin(d)
  if (!winAlive(win)) return { ok: false, error: 'no-window' }

  rasterBusy = true
  const log = makeLog(d)
  const api = electronApi(d)
  let prev = null
  try { prev = typeof win.getContentSize === 'function' ? win.getContentSize() : null } catch { prev = null }
  let dbg = null
  let attachedByUs = false
  try {
    const needW = Math.ceil(v.rect.x + v.rect.width) + 24
    const needH = Math.ceil(v.rect.y + v.rect.height) + 24
    const wantResize = Boolean(prev && (needW > prev[0] || needH > prev[1]))
    if (wantResize) {
      try { win.setContentSize(Math.max(prev[0], needW), Math.max(prev[1], needH)) } catch {}
    }
    const settle = Number.isFinite(d.rasterWaitMs) ? d.rasterWaitMs : (wantResize ? RASTER_SETTLE_MS : 80)
    if (settle > 0) await sleep(settle)

    const att = attachDebugger(win.webContents)
    dbg = att.dbg
    attachedByUs = att.attachedByUs
    const clip = {
      x: Math.round(v.rect.x),
      y: Math.round(v.rect.y),
      width: Math.round(v.rect.width),
      height: Math.round(v.rect.height),
      scale: v.scale,
    }
    const params = { format: 'png', clip, captureBeyondViewport: false, fromSurface: true }
    const timeoutMs = Number.isFinite(d.captureTimeoutMs) ? d.captureTimeoutMs : RASTER_CAPTURE_TIMEOUT_MS
    let png = decodeCapturePng(await captureScreenshot(dbg, params, timeoutMs))
    let cropped = api.nativeImage
      ? cropPngToContent(png, api.nativeImage)
      : { buffer: png, w: Math.round(clip.width * v.scale), h: Math.round(clip.height * v.scale), bytes: png.length, raw: true }
    if (!cropped) {
      // 054 §5.4：截到空白（纯背景）等 400ms 重截一次，仍空白才 empty-shot
      await sleep(RASTER_REFETCH_MS)
      png = decodeCapturePng(await captureScreenshot(dbg, params, timeoutMs))
      cropped = api.nativeImage
        ? cropPngToContent(png, api.nativeImage)
        : { buffer: png, w: Math.round(clip.width * v.scale), h: Math.round(clip.height * v.scale), bytes: png.length, raw: true }
      if (!cropped) {
        log('raster', `失败：截图是空白（重截后仍空白）rect=${clip.width}x${clip.height}`)
        return { ok: false, error: 'empty-shot' }
      }
    }
    const buf = cropped.buffer
    const w = cropped.w || Math.round(clip.width * v.scale)
    const h = cropped.h || Math.round(clip.height * v.scale)
    log('raster', `成功 ${w}x${h} ${buf.length}B scale=${v.scale}`)
    return { ok: true, dataUrl: 'data:image/png;base64,' + buf.toString('base64'), w, h, bytes: buf.length }
  } catch (err) {
    const msg = errText(err)
    log('raster', `失败：${msg}`)
    return { ok: false, error: msg }
  } finally {
    detachDebugger(dbg, attachedByUs)
    restoreWindowSize(win, prev)
    const restoreMs = Number.isFinite(d.rasterRestoreMs) ? d.rasterRestoreMs : RASTER_RESTORE_MS
    if (restoreMs > 0) await sleep(restoreMs)
    rasterBusy = false
  }
}

// outline:exportPng：旧矢量路径，CDP 截 rect → 裁边 → 保存对话框写 PNG
async function exportPng(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const outlineMod = require('../core/outline')
  const v = outlineMod.validateRasterRequest(payload)
  if (!v.ok) return v
  if (rasterBusy) return { ok: false, error: 'busy' }
  const win = getWin(d)
  if (!winAlive(win)) return { ok: false, error: 'no-window' }
  const api = electronApi(d)
  if (!api.dialog || typeof api.dialog.showSaveDialog !== 'function') return { ok: false, error: 'dialog-unavailable' }

  rasterBusy = true
  const log = makeLog(d)
  let dbg = null
  let attachedByUs = false
  try {
    const wait = Number.isFinite(d.exportWaitMs) ? d.exportWaitMs : 80
    if (wait > 0) await sleep(wait)
    const att = attachDebugger(win.webContents)
    dbg = att.dbg
    attachedByUs = att.attachedByUs
    const clip = {
      x: Math.round(v.rect.x),
      y: Math.round(v.rect.y),
      width: Math.round(v.rect.width),
      height: Math.round(v.rect.height),
      scale: v.scale,
    }
    const params = { format: 'png', clip, captureBeyondViewport: false, fromSurface: true }
    const timeoutMs = Number.isFinite(d.captureTimeoutMs) ? d.captureTimeoutMs : RASTER_CAPTURE_TIMEOUT_MS
    const png = decodeCapturePng(await captureScreenshot(dbg, params, timeoutMs))
    const cropped = api.nativeImage ? cropPngToContent(png, api.nativeImage) : { buffer: png, w: Math.round(clip.width * v.scale), h: Math.round(clip.height * v.scale), bytes: png.length, raw: true }
    if (!cropped) {
      log('raster', `exportPng 失败：截图是空白 rect=${clip.width}x${clip.height}`)
      return { ok: false, error: 'empty-shot' }
    }
    const buf = cropped.buffer
    const safeName = (outlineMod.sanitizeExportTitle(v.title || '知识导图') || '知识导图') + '.png'
    const r = await api.dialog.showSaveDialog(win, {
      title: '保存知识导图',
      defaultPath: safeName,
      filters: [{ name: '图片', extensions: ['png'] }],
    })
    if (!r || r.canceled || !r.filePath) return { ok: false, canceled: true }
    await fs.promises.writeFile(r.filePath, buf)
    let w = cropped.w || Math.round(clip.width * v.scale)
    let h = cropped.h || Math.round(clip.height * v.scale)
    if ((!w || !h) && api.nativeImage) {
      try {
        const sz = api.nativeImage.createFromBuffer(buf).getSize()
        w = sz.width
        h = sz.height
      } catch {}
    }
    log('raster', `exportPng 成功 ${w}x${h} ${buf.length}B`)
    return { ok: true, path: r.filePath, bytes: buf.length, w, h }
  } catch (err) {
    const msg = errText(err)
    log('raster', `exportPng 失败：${msg}`)
    return { ok: false, error: msg }
  } finally {
    detachDebugger(dbg, attachedByUs)
    rasterBusy = false
  }
}

// outline:saveDataUrl：{dataUrl,title} → 校验 → 保存对话框写文件 → {ok,path,w,h,bytes}
async function saveDataUrl(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const outlineMod = require('../core/outline')
  const v = outlineMod.validateSaveDataUrlPayload(payload)
  if (!v.ok) return v
  let buf
  try { buf = Buffer.from(v.base64, 'base64') } catch { return { ok: false, error: 'bad-format' } }
  if (!buf.length) return { ok: false, error: 'empty' }
  const api = electronApi(d)
  if (!api.dialog || typeof api.dialog.showSaveDialog !== 'function') return { ok: false, error: 'dialog-unavailable' }
  const log = makeLog(d)
  try {
    let downloads = ''
    try {
      if (api.app && typeof api.app.getPath === 'function') downloads = String(api.app.getPath('downloads') || '')
    } catch {}
    const ts = outlineMod.exportFileStamp(new Date())
    const name = `${v.title}-${ts}.${v.ext}`
    const defaultPath = downloads ? path.join(downloads, name) : name
    const opts = {
      title: '导出知识导图',
      defaultPath,
      filters: [{ name: v.ext.toUpperCase(), extensions: [v.ext] }],
    }
    const win = getWin(d)
    const r = winAlive(win) ? await api.dialog.showSaveDialog(win, opts) : await api.dialog.showSaveDialog(opts)
    if (!r || r.canceled || !r.filePath) return { ok: false, canceled: true }
    await fs.promises.writeFile(r.filePath, buf)
    let w = 0
    let h = 0
    if (api.nativeImage && typeof api.nativeImage.createFromBuffer === 'function') {
      try {
        const sz = api.nativeImage.createFromBuffer(buf).getSize()
        w = Number(sz.width) || 0
        h = Number(sz.height) || 0
      } catch {}
    }
    log('outline', `saveDataUrl 成功 ${w}x${h} ${buf.length}B`)
    return { ok: true, path: r.filePath, w, h, bytes: buf.length }
  } catch (err) {
    const msg = errText(err)
    log('outline', `saveDataUrl 失败：${msg}`)
    return { ok: false, error: msg }
  }
}

// ext:seekTo：校验秒数；本版本无浏览器扩展（B14 范围外）→ no-extension；
// 若上层注入 deps.seekVideo(n) 则转交扩展任务队列（后续 B14 接线点）。
function seekTo(payload, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  let raw = payload
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) raw = payload.sec
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return { ok: false, error: 'bad-sec' }
  }
  const sec = Math.floor(raw)
  if (typeof d.seekVideo === 'function') {
    try {
      const r = d.seekVideo(sec)
      if (r && typeof r === 'object') return r
      return { ok: Boolean(r) }
    } catch (err) {
      return { ok: false, error: errText(err) }
    }
  }
  return { ok: false, error: 'no-extension' }
}

// 已注册过同名通道时跳过（避免与其他模块重复注册崩溃）
function safeHandle(ipcMain, channel, fn) {
  try {
    const map = ipcMain && ipcMain._invokeHandlers
    if (map && typeof map.has === 'function' && map.has(channel)) return false
  } catch {}
  try {
    ipcMain.handle(channel, fn)
    return true
  } catch (err) {
    if (/second handler|already registered|duplicate/i.test(errText(err))) return false
    throw err
  }
}

// ---------- IPC 注册 ----------

function registerReviewIpc(options) {
  const o = options && typeof options === 'object' ? options : {}
  const ipcMain = o.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerReviewIpc 需要传入 ipcMain')
  }
  const ctxMod = o.context || require('../core/context')
  const reviewLog = makeLog({ log: o.log, appendAppLog: o.appendAppLog, dataDir: o.dataDir })
  const log = (text) => reviewLog('review', text)
  const deps = () => ({
    context: ctxMod,
    chat: o.chat,
    hasKey: o.hasKey,
    readSettings: o.readSettings,
    setSettings: o.setSettings,
    writeSettings: o.writeSettings,
    dataDir: o.dataDir,
    notesDir: o.notesDir,
    model: o.model,
    settings: o.settings,
    router: o.router,
    lessons: o.lessons,
    readLog: o.readLog,
    readLogMeta: o.readLogMeta,
    listLogs: o.listLogs,
    appendAppLog: o.appendAppLog,
    log: o.log,
    // B06/T33 渲染与导出通道（可由 main 注入窗口/对话框，便于单测）
    getWindow: o.getWindow,
    dialog: o.dialog,
    app: o.app,
    nativeImage: o.nativeImage,
    seekVideo: o.seekVideo,
    rasterWaitMs: o.rasterWaitMs,
    rasterRestoreMs: o.rasterRestoreMs,
    captureTimeoutMs: o.captureTimeoutMs,
    exportWaitMs: o.exportWaitMs,
  })

  // 装配上下文：给一份日志 → 完整 prompt + messages + 缓存键（不调 AI）
  safeHandle(ipcMain, 'review:build', (_event, payload) => {
    try {
      const p = asObject(payload)
      const r = ctxMod.buildReviewContext(p, deps())
      if (!r || !r.ok) {
        const code = (r && r.error) || 'build-failed'
        log(`[review:build] 失败 ${code} file=${safeBaseName(p.file)}`)
        return { ok: false, error: code }
      }
      log(
        `[review:build] kind=${r.kind} mode=${r.mode} durMin=${r.durMin} chars=${r.chars}→${r.sentChars}` +
        ` truncated=${r.truncated} ver=${r.promptVer === null ? '-' : r.promptVer} key=${r.cacheKey || '-'}` +
        ` file=${safeBaseName(r.file)}`
      )
      return wireContext(r)
    } catch (err) {
      log(`[review:build] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // 读缓存：不调模型
  safeHandle(ipcMain, 'review:get', (_event, payload) => {
    try {
      const r = readReviewCache(payload, deps(), ctxMod)
      if (r.ok) {
        log(`[review:get] hit=${Boolean(r.hit)}${r.reason ? ` reason=${r.reason}` : ''} key=${r.cacheKey || '-'}`)
      }
      return r
    } catch (err) {
      log(`[review:get] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // 清缓存：按文件/模式，或 all:true 全量清理复盘缓存目录
  safeHandle(ipcMain, 'review:clear', (_event, payload) => {
    try {
      const p = asObject(payload)
      const r = clearReviewCache(p, deps(), ctxMod)
      if (r.ok) {
        log(`[review:clear] 清理 ${r.cleared} 个缓存 all=${Boolean(p.all)} file=${safeBaseName(p.file)}`)
      }
      return r
    } catch (err) {
      log(`[review:clear] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // ---------- B07 规格通道（§3.3.1） ----------

  const withReviewAbort = async (fn) => {
    const ctl = new AbortController()
    REVIEW_ABORTS.add(ctl)
    try {
      const d = Object.assign({}, deps(), { _reviewSignal: ctl.signal })
      return await fn(d)
    } finally {
      REVIEW_ABORTS.delete(ctl)
    }
  }

  safeHandle(ipcMain, 'review:abort', () => {
    let n = 0
    for (const ctl of Array.from(REVIEW_ABORTS)) {
      try { ctl.abort(); n++ } catch {}
    }
    if (n) log(`用户取消复盘生成（进行中 ${n} 个）`)
    return { ok: true, aborted: n }
  })

  safeHandle(ipcMain, 'outline:build', async (_event, payload) => {
    try {
      const p = asObject(payload)
      if (!p.file) return { ok: false, error: 'no-file' }
      return await withReviewAbort((d) => buildOutline({ file: p.file, force: Boolean(p.force) }, d))
    } catch (err) {
      log(`[outline:build] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'outline:promptVer', () => ({ ok: true, promptVer: ctxMod.OUTLINE_PROMPT_VER }))

  safeHandle(ipcMain, 'summary:build', async (_event, payload) => {
    try {
      const p = asObject(payload)
      if (!p.file) return { ok: false, error: 'no-file' }
      return await withReviewAbort((d) => buildSummary({ file: p.file, force: Boolean(p.force) }, d))
    } catch (err) {
      log(`[summary:build] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'advice:build', async (_event, payload) => {
    try {
      const p = asObject(payload)
      if (!p.file) return { ok: false, error: 'no-file' }
      return await withReviewAbort((d) => buildAdvice({ file: p.file, force: Boolean(p.force) }, d))
    } catch (err) {
      log(`[advice:build] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'advice:regenerateQuiz', async (_event, payload) => {
    try {
      const p = asObject(payload)
      if (!p.file) return { ok: false, error: 'no-file' }
      return await withReviewAbort((d) => regenerateQuiz({ file: p.file, count: p.count }, d))
    } catch (err) {
      log(`[advice:regenerateQuiz] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'outline:saveCacheImg', (_event, payload) => {
    try {
      return saveCacheImg(payload, deps())
    } catch (err) {
      log(`[outline:saveCacheImg] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'outline:loadCacheImg', (_event, payload) => {
    try {
      return loadCacheImg(payload, deps())
    } catch (err) {
      log(`[outline:loadCacheImg] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // ---------- B06/T33：栅格化 / 导出 / 时间戳跳转（与 preload 方法一一对应） ----------

  safeHandle(ipcMain, 'outline:raster', async (_event, payload) => {
    try {
      const r = await rasterize(payload, deps())
      if (!r || !r.ok) log(`[outline:raster] 失败：${(r && r.error) || 'unknown'}`)
      return r
    } catch (err) {
      log(`[outline:raster] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'outline:exportPng', async (_event, payload) => {
    try {
      return await exportPng(payload, deps())
    } catch (err) {
      log(`[outline:exportPng] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'outline:saveDataUrl', async (_event, payload) => {
    try {
      return await saveDataUrl(payload, deps())
    } catch (err) {
      log(`[outline:saveDataUrl] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  safeHandle(ipcMain, 'ext:seekTo', (_event, payload) => {
    try {
      return seekTo(payload, deps())
    } catch (err) {
      log(`[ext:seekTo] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // §3.11.6：退出清 AI 缓存开关（回读校验）
  safeHandle(ipcMain, 'app:getAiCacheClearOnExit', () => {
    try {
      return getAiCacheClearOnExit(deps())
    } catch (err) {
      log(`[app:getAiCacheClearOnExit] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, error: errText(err), files: 0, bytes: 0 }
    }
  })

  safeHandle(ipcMain, 'app:setAiCacheClearOnExit', (_event, payload) => {
    try {
      return setAiCacheClearOnExit(payload, deps())
    } catch (err) {
      log(`[app:setAiCacheClearOnExit] 异常：${errText(err).slice(0, 160)}`)
      return { ok: false, enabled: false, error: errText(err) }
    }
  })
}

module.exports = {
  REVIEW_CHANNELS,
  B07_CHANNELS,
  registerReviewIpc,
  readReviewCache,
  clearReviewCache,
  readCacheAt,
  matchesCacheName,
  matchesModeInName,
  // 生成编排（可注入 deps.chat / hasKey / readSettings 脱离真实 AI 自测）
  buildOutline,
  buildSummary,
  buildAdvice,
  regenerateQuiz,
  generateReview,
  // 底层工具（自测/复核）
  coerceChatText,
  atomicWriteFile,
  checkCacheHit,
  writeCache,
  saveCacheImg,
  loadCacheImg,
  sanitizeCacheImgKey,
  // 033 §3.14 / 054 §5.2：B06 渲染与导出通道（可注入 deps 单测）
  rasterize,
  exportPng,
  saveDataUrl,
  seekTo,
  cropPngToContent,
  // 037 缓存统计 / 清理 / 退出清 AI 缓存
  statAiCache,
  clearAiCache,
  getAiCacheClearOnExit,
  setAiCacheClearOnExit,
  runAiCacheExitClean,
  fmtBytes,
  backupCorruptFile,
  fileLogSink,
  safeHandle,
}
