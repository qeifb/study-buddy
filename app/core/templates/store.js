'use strict'

// 模板中心存储（M2b / 计划 1.5）：内置模板常量 + 用户模板 / 品牌包（data/templates/）
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../paths')
const projects = require('../projects')
const builtin = require('./builtin')
const { MODULES } = require('../artifacts/schema')

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function templatesRoot(deps) { return path.join(dataDir(deps), 'templates') }
function userFile(deps) { return path.join(templatesRoot(deps), 'user-templates.json') }
function brandsFile(deps) { return path.join(templatesRoot(deps), 'brandkits.json') }

function readUserList(file, key) {
  const raw = projects.readJsonSafe(file, true)
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw[key])) return raw[key]
  return []
}

function writeUserList(file, key, list) {
  projects.writeJson(file, { version: 1, [key]: list, updatedAt: Date.now() })
}

function genId(prefix) { return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` }

function cleanStr(s, max) { return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 2000) }

function normalizeBlueprint(bp) {
  return (Array.isArray(bp) ? bp : []).map((b) => {
    const x = b && typeof b === 'object' ? b : { title: String(b || '') }
    return {
      key: cleanStr(x.key || x.title, 60) || genId('k'),
      title: cleanStr(x.title, 120),
      promptHint: cleanStr(x.promptHint, 400),
      required: x.required !== false,
    }
  })
}

function normalizeTemplate(raw, opts) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const module = MODULES.includes(x.module) ? x.module : (o.defaultModule || 'summary')
  const name = cleanStr(x.name, 120)
  if (!name) return null
  const idRaw = cleanStr(x.id, 80).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  const id = idRaw || genId('tpl')
  return {
    id,
    module,
    kind: cleanStr(x.kind, 40) || 'custom',
    role: ['both', 'student', 'teacher'].includes(x.role) ? x.role : 'both',
    name,
    version: Math.max(1, Number(x.version) || 1),
    builtin: false,
    description: cleanStr(x.description, 1000),
    blueprint: normalizeBlueprint(x.blueprint),
    styleTokens: x.styleTokens && typeof x.styleTokens === 'object' ? { palette: cleanStr(x.styleTokens.palette, 40) || 'default', brandId: x.styleTokens.brandId || null } : { palette: 'default', brandId: null },
    promptFragment: cleanStr(x.promptFragment, 4000),
    rendererHints: x.rendererHints && typeof x.rendererHints === 'object' ? x.rendererHints : {},
  }
}

function listTemplates(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const users = readUserList(userFile(deps), 'templates').map((t) => normalizeTemplate(t)).filter(Boolean)
  const userById = new Map(users.map((t) => [t.id, t]))
  let all = []
  for (const b of builtin.BUILTIN_TEMPLATES) all.push(userById.get(b.id) ? { ...userById.get(b.id), overridesBuiltin: true, builtin: true } : b)
  for (const u of users) if (!builtin.BUILTIN_TEMPLATES.some((b) => b.id === u.id)) all.push(u)
  if (o.module) all = all.filter((t) => t.module === o.module)
  if (o.role && o.role !== 'both') all = all.filter((t) => t.role === 'both' || t.role === o.role)
  return { ok: true, templates: all, builtinCount: builtin.BUILTIN_TEMPLATES.length, userCount: users.length }
}

function getTemplate(id, deps) {
  const tid = cleanStr(id, 80)
  if (!tid) return { ok: false, error: 'id-required' }
  const b = builtin.BUILTIN_TEMPLATES.find((t) => t.id === tid)
  const users = readUserList(userFile(deps), 'templates').map((t) => normalizeTemplate(t)).filter(Boolean)
  const u = users.find((t) => t.id === tid)
  if (u) return { ok: true, template: b ? { ...u, builtin: true, overridesBuiltin: true } : u }
  if (b) return { ok: true, template: b }
  return { ok: false, error: 'not-found', message: '模板不存在' }
}

function resolveTemplate(id, module, deps) {
  if (id) {
    const r = getTemplate(id, deps)
    if (r.ok) return r.template
  }
  const defId = builtin.DEFAULT_BY_MODULE[module] || 'outline-default'
  const d = getTemplate(defId, deps)
  if (d.ok) return d.template
  return builtin.BUILTIN_TEMPLATES[0]
}

function saveTemplate(input, deps) {
  const users = readUserList(userFile(deps), 'templates').map((t) => normalizeTemplate(t)).filter(Boolean)
  const raw = input && typeof input === 'object' ? input : {}
  const isBuiltinId = builtin.BUILTIN_TEMPLATES.some((b) => b.id === String(raw.id || ''))
  const payload = { ...raw }
  if (!payload.id || isBuiltinId) payload.id = `${String(payload.id || raw.module || 'tpl')}-u${Date.now().toString(36)}`
  const tpl = normalizeTemplate(payload)
  if (!tpl) return { ok: false, error: 'name-required', message: '请填写模板名称' }
  const idx = users.findIndex((t) => t.id === tpl.id)
  if (idx >= 0) {
    tpl.version = (Number(users[idx].version) || 1) + 1
    users[idx] = tpl
  } else {
    users.push(tpl)
  }
  writeUserList(userFile(deps), 'templates', users)
  return { ok: true, template: tpl }
}

function removeTemplate(id, deps) {
  const tid = cleanStr(id, 80)
  if (!tid) return { ok: false, error: 'id-required' }
  if (builtin.BUILTIN_TEMPLATES.some((b) => b.id === tid)) {
    const users = readUserList(userFile(deps), 'templates').map((t) => normalizeTemplate(t)).filter(Boolean)
    if (!users.some((t) => t.id === tid)) return { ok: false, error: 'builtin-readonly', message: '内置模板不能删除' }
    writeUserList(userFile(deps), 'templates', users.filter((t) => t.id !== tid))
    return { ok: true, id: tid, reverted: true }
  }
  const users = readUserList(userFile(deps), 'templates').map((t) => normalizeTemplate(t)).filter(Boolean)
  if (!users.some((t) => t.id === tid)) return { ok: false, error: 'not-found', message: '模板不存在' }
  writeUserList(userFile(deps), 'templates', users.filter((t) => t.id !== tid))
  return { ok: true, id: tid }
}

function importTemplates(pkg, deps) {
  let obj = pkg
  if (typeof pkg === 'string') {
    try { obj = JSON.parse(pkg) } catch { return { ok: false, error: 'invalid-json', message: '模板包不是有效 JSON' } }
  }
  if (!obj || typeof obj !== 'object' || obj.kind !== 'studybuddy-templates' || Number(obj.schemaVersion) !== 1 || !Array.isArray(obj.templates)) {
    return { ok: false, error: 'unsupported-package', message: '模板包格式不受支持' }
  }
  const imported = []
  const errors = []
  for (const t of obj.templates) {
    if (!t || typeof t !== 'object') { errors.push('invalid-item'); continue }
    const r = saveTemplate({ ...t, id: '' }, deps)
    if (r.ok) imported.push(r.template.id)
    else errors.push(r.error || 'save-failed')
  }
  return { ok: imported.length > 0, imported, errors }
}

function exportTemplates(ids, deps) {
  const all = listTemplates({}, deps).templates
  const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null
  const templates = want ? all.filter((t) => want.has(t.id)) : all
  return { ok: true, package: { schemaVersion: 1, kind: 'studybuddy-templates', exportedAt: new Date().toISOString(), templates } }
}

function resetBuiltin(deps) {
  const file = userFile(deps)
  if (fs.existsSync(file)) {
    try { fs.renameSync(file, `${file}.bak-${Date.now()}`) } catch {}
  }
  return { ok: true, builtinCount: builtin.BUILTIN_TEMPLATES.length }
}

// ---------- 品牌包 BrandKit ----------

function normalizeBrand(raw) {
  const x = raw && typeof raw === 'object' ? raw : {}
  const name = cleanStr(x.name, 100)
  if (!name) return null
  const idRaw = cleanStr(x.id, 60).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return {
    id: idRaw || genId('brand'),
    name,
    logoPath: cleanStr(x.logoPath, 500),
    primary: cleanStr(x.primary, 20) || '#4d6bfe',
    secondary: cleanStr(x.secondary, 20) || '#8a8f98',
    fontFamily: cleanStr(x.fontFamily, 100) || '',
    footer: cleanStr(x.footer, 300),
    updatedAt: Date.now(),
  }
}

function listBrands(deps) {
  const brands = readUserList(brandsFile(deps), 'brands').map(normalizeBrand).filter(Boolean)
  return { ok: true, brands }
}

function saveBrand(input, deps) {
  const brands = readUserList(brandsFile(deps), 'brands').map(normalizeBrand).filter(Boolean)
  const b = normalizeBrand(input)
  if (!b) return { ok: false, error: 'name-required', message: '请填写品牌包名称' }
  const idx = brands.findIndex((x) => x.id === b.id)
  if (idx >= 0) brands[idx] = b
  else brands.push(b)
  writeUserList(brandsFile(deps), 'brands', brands)
  return { ok: true, brand: b }
}

function removeBrand(id, deps) {
  const brands = readUserList(brandsFile(deps), 'brands').map(normalizeBrand).filter(Boolean)
  const next = brands.filter((b) => b.id !== String(id || ''))
  if (next.length === brands.length) return { ok: false, error: 'not-found' }
  writeUserList(brandsFile(deps), 'brands', next)
  return { ok: true, id: String(id) }
}

function importBrands(pkg, deps) {
  let obj = pkg
  if (typeof pkg === 'string') {
    try { obj = JSON.parse(pkg) } catch { return { ok: false, error: 'invalid-json' } }
  }
  if (!obj || typeof obj !== 'object' || obj.kind !== 'studybuddy-brandkits' || Number(obj.schemaVersion) !== 1 || !Array.isArray(obj.brands)) {
    return { ok: false, error: 'unsupported-package' }
  }
  const imported = []
  for (const b of obj.brands) {
    const r = saveBrand({ ...b, id: '' }, deps)
    if (r.ok) imported.push(r.brand.id)
  }
  return { ok: imported.length > 0, imported }
}

function exportBrands(ids, deps) {
  const all = listBrands(deps).brands
  const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null
  return { ok: true, package: { schemaVersion: 1, kind: 'studybuddy-brandkits', exportedAt: new Date().toISOString(), brands: want ? all.filter((b) => want.has(b.id)) : all } }
}

module.exports = {
  dataDir,
  templatesRoot,
  userFile,
  brandsFile,
  normalizeTemplate,
  listTemplates,
  getTemplate,
  resolveTemplate,
  saveTemplate,
  removeTemplate,
  importTemplates,
  exportTemplates,
  resetBuiltin,
  listBrands,
  saveBrand,
  removeBrand,
  importBrands,
  exportBrands,
}
