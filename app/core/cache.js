'use strict'

// 成本 / 缓存 / 模型分级路由基础（M2c / 计划 1.9）
// - 缓存键 = sourceHash + promptVer + templateId + profileHash + model + module（任一变化即失效）
// - 模型分级：modelTiers.light 做规划/大纲/自检，modelTiers.strong 做终稿/修正；为空回退主模型
// - 缓存命中 / 失效写日志（deps.log / app.log），不静默返回旧内容

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')
const projects = require('./projects')
const profileCore = require('./profile')

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function cacheRoot(deps) {
  if (deps && typeof deps.cacheDir === 'string' && deps.cacheDir.trim()) return path.resolve(deps.cacheDir.trim())
  return path.join(dataDir(deps), 'cache')
}
function cacheFile(key, deps) {
  const k = String(key || '').replace(/[^A-Za-z0-9_-]/g, '')
  if (!k) throw new Error('invalid-cache-key')
  return path.join(cacheRoot(deps), `${k}.json`)
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text === undefined || text === null ? '' : text), 'utf8').digest('hex')
}

function computeCacheKey(input) {
  const p = input && typeof input === 'object' ? input : {}
  const parts = {
    sourceHash: String(p.sourceHash || ''),
    promptVer: Number(p.promptVer) || 0,
    templateId: String(p.templateId || ''),
    profileHash: String(p.profileHash || ''),
    model: String(p.model || ''),
    module: String(p.module || ''),
  }
  if (p.extra) parts.extra = String(p.extra)
  return sha256(JSON.stringify(parts))
}

function primaryChatModel(settings) {
  const s = settings && typeof settings === 'object' ? settings : {}
  return String(s.model || '').trim()
}

// tier: 'light' | 'strong'；空配置回退主模型并标记 fellBack
function resolveModelTier(settings, tier) {
  const s = settings && typeof settings === 'object' ? settings : {}
  const tiers = s.modelTiers && typeof s.modelTiers === 'object' ? s.modelTiers : {}
  const want = tier === 'strong' ? 'strong' : 'light'
  const configured = String(tiers[want] || '').trim()
  const primary = primaryChatModel(s)
  if (configured) return { tier: want, model: configured, fellBack: false }
  return { tier: want, model: primary, fellBack: true }
}

function profileHashOf(deps) {
  try { return profileCore.profileHash(profileCore.getProfile(deps)) } catch { return '' }
}

function logHit(text, deps) {
  try {
    if (deps && typeof deps.log === 'function') deps.log(String(text))
  } catch {}
}

function getCached(key, deps) {
  let file
  try { file = cacheFile(key, deps) } catch { return { hit: false, value: null } }
  const raw = projects.readJsonSafe(file, true)
  if (!raw || typeof raw !== 'object') return { hit: false, value: null }
  return { hit: true, value: raw.value, savedAt: raw.savedAt || 0, key: raw.key || key }
}

function setCached(key, value, deps) {
  const file = cacheFile(key, deps)
  projects.writeJson(file, { key, savedAt: Date.now(), value })
  return { ok: true, file }
}

async function withCache(input, compute, deps) {
  const key = computeCacheKey(input)
  const d = deps && typeof deps === 'object' ? deps : {}
  const hit = getCached(key, d)
  if (hit.hit) {
    logHit(`[cache] 命中 key=${key.slice(0, 12)} module=${input && input.module || ''}`, d)
    return { ok: true, key, hit: true, value: hit.value, savedAt: hit.savedAt }
  }
  logHit(`[cache] 未命中 key=${key.slice(0, 12)} module=${input && input.module || ''}`, d)
  const value = await compute({ key, input })
  setCached(key, value, d)
  logHit(`[cache] 写入 key=${key.slice(0, 12)}`, d)
  return { ok: true, key, hit: false, value }
}

function clearCache(deps) {
  const root = cacheRoot(deps)
  try {
    for (const name of fs.readdirSync(root)) {
      if (name.endsWith('.json')) { try { fs.rmSync(path.join(root, name), { force: true }) } catch {} }
    }
  } catch {}
  return { ok: true }
}

// 粗略 token 估算（中文≈1 字 1 token，英文≈4 字符 1 token），用于成本提示
function estimateTokens(text) {
  const s = String(text || '')
  let cjk = 0
  let other = 0
  for (const ch of s) {
    if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)) cjk++
    else other++
  }
  return cjk + Math.ceil(other / 4)
}

module.exports = {
  dataDir,
  cacheRoot,
  cacheFile,
  computeCacheKey,
  resolveModelTier,
  profileHashOf,
  getCached,
  setCached,
  withCache,
  clearCache,
  estimateTokens,
}
