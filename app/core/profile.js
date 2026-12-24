'use strict'

// 学习者画像（M2c / 计划 1.8）：data/profile.json（仅本地保存，可一键清空）
// 双角色：student（学生自学）/ teacher（教师备课）；掌握度与错题本供学习建议 / 闪卡 / 答疑共享。

const path = require('node:path')
const paths = require('./paths')
const projects = require('./projects')
const provenance = require('./provenance')

const ROLES = ['student', 'teacher']

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function profileFile(deps) { return path.join(dataDir(deps), 'profile.json') }

function genId(prefix) { return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` }
function clean(s, max) { return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 200) }

function normalizeMastery(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) {
    const key = clean(k, 80)
    const n = Number(v)
    if (key && Number.isFinite(n)) out[key] = Math.max(0, Math.min(1, Math.round(n * 100) / 100))
  }
  return out
}

function normalizeErrorBook(list) {
  return (Array.isArray(list) ? list : []).filter((e) => e && typeof e === 'object').map((e) => ({
    id: String(e.id || genId('err')),
    question: clean(e.question, 1000),
    wrong: clean(e.wrong, 500),
    right: clean(e.right, 500),
    sourceRef: clean(e.sourceRef, 300),
    concept: clean(e.concept, 120),
    createdAt: Number(e.createdAt) || Date.now(),
    resolved: Boolean(e.resolved),
  })).slice(-500)
}

function emptyProfile() {
  return {
    schemaVersion: 1,
    role: null,
    stage: '',
    major: '',
    goals: [],
    level: '',
    language: 'zh-CN',
    outputStyle: {},
    mastery: {},
    errorBook: [],
    updatedAt: 0,
  }
}

function normalizeProfile(raw) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const goals = Array.isArray(x.goals) ? x.goals : (typeof x.goals === 'string' ? x.goals.split(/[,，、\s]+/) : [])
  return {
    schemaVersion: 1,
    role: ROLES.includes(x.role) ? x.role : null,
    stage: clean(x.stage, 40),
    major: clean(x.major, 80),
    goals: Array.from(new Set(goals.map((g) => clean(g, 60)).filter(Boolean))).slice(0, 10),
    level: clean(x.level, 40),
    language: clean(x.language, 20) || 'zh-CN',
    outputStyle: x.outputStyle && typeof x.outputStyle === 'object' && !Array.isArray(x.outputStyle) ? { ...x.outputStyle } : {},
    mastery: normalizeMastery(x.mastery),
    errorBook: normalizeErrorBook(x.errorBook),
    updatedAt: Number(x.updatedAt) || 0,
  }
}

function getProfile(deps) {
  const raw = projects.readJsonSafe(profileFile(deps), true)
  return normalizeProfile(raw || {})
}

function setProfile(patch, deps) {
  const cur = getProfile(deps)
  const p = patch && typeof patch === 'object' ? patch : {}
  const next = normalizeProfile({
    ...cur,
    ...p,
    mastery: p.mastery !== undefined ? p.mastery : cur.mastery,
    errorBook: p.errorBook !== undefined ? p.errorBook : cur.errorBook,
    updatedAt: Date.now(),
  })
  projects.writeJson(profileFile(deps), next)
  return { ok: true, profile: next }
}

function clearProfile(deps) {
  const next = normalizeProfile({ ...emptyProfile(), updatedAt: Date.now() })
  projects.writeJson(profileFile(deps), next)
  return { ok: true, profile: next }
}

function recordMastery(concept, score, deps) {
  const key = clean(concept, 80)
  if (!key) return { ok: false, error: 'concept-required' }
  const cur = getProfile(deps)
  const mastery = { ...cur.mastery }
  const prev = mastery[key]
  const s = Number(score)
  if (!Number.isFinite(s)) return { ok: false, error: 'score-invalid' }
  // 多次记录取滑动平均，避免单次测验大起大落
  mastery[key] = prev === undefined ? Math.max(0, Math.min(1, s)) : Math.round((prev * 0.6 + Math.max(0, Math.min(1, s)) * 0.4) * 100) / 100
  return setProfile({ mastery }, deps)
}

function addErrorBook(item, deps) {
  const x = item && typeof item === 'object' ? item : {}
  if (!clean(x.question, 1000)) return { ok: false, error: 'question-required' }
  const cur = getProfile(deps)
  const entry = normalizeErrorBook([{ ...x, id: genId('err'), createdAt: Date.now(), resolved: false }])[0]
  return setProfile({ errorBook: cur.errorBook.concat([entry]) }, deps)
}

function resolveErrorBook(id, deps) {
  const cur = getProfile(deps)
  let found = false
  const list = cur.errorBook.map((e) => {
    if (e.id !== String(id || '')) return e
    found = true
    return { ...e, resolved: true }
  })
  if (!found) return { ok: false, error: 'not-found' }
  return setProfile({ errorBook: list }, deps)
}

// 画像摘要（注入提示词；不含敏感信息）
function summarizeForPrompt(profile) {
  const p = normalizeProfile(profile || {})
  const parts = []
  if (p.role === 'student') parts.push('角色：学生（自学）')
  else if (p.role === 'teacher') parts.push('角色：教师（备课/教学）')
  if (p.stage) parts.push(`学段：${p.stage}`)
  if (p.major) parts.push(`专业/学科：${p.major}`)
  if (p.goals.length) parts.push(`目标：${p.goals.join('、')}`)
  if (p.level) parts.push(`水平：${p.level}`)
  if (p.language && p.language !== 'zh-CN') parts.push(`语言：${p.language}`)
  if (parts.length) parts.push('请据此调整内容深度、例子与篇幅。')
  return parts.join('；')
}

function profileHash(profile) {
  const p = normalizeProfile(profile || {})
  const relevant = { role: p.role, stage: p.stage, major: p.major, goals: p.goals, level: p.level, language: p.language, outputStyle: p.outputStyle, mastery: p.mastery }
  return provenance.sha256(JSON.stringify(relevant)).slice(0, 16)
}

module.exports = {
  ROLES,
  dataDir,
  profileFile,
  emptyProfile,
  normalizeProfile,
  getProfile,
  setProfile,
  clearProfile,
  recordMastery,
  addErrorBook,
  resolveErrorBook,
  summarizeForPrompt,
  profileHash,
}
