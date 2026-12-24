'use strict'

// 学习项目 / 工作区（M1 / 计划 1.1）：
// - 项目 CRUD、归档、复制、项目包导出/导入、素材与产物挂载、笔记、素材快照
// - 旧产物迁移索引（只读扫描，不改写旧文件；幂等）
// 存储：data/projects/<projectId>/project.json + snapshots/ + artifacts/<artifactId>/...

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')

const VENDOR_DIR = path.join(__dirname, '..', 'vendor', 'pptx')
const SCHEMA_VERSION = 1
const PROJECT_TYPES = ['course', 'book', 'topic']
const MAX_SNAPSHOT_CHARS = 5 * 1024 * 1024
const MAX_IMPORT_ENTRIES = 5000
const MAX_IMPORT_ENTRY_BYTES = 20 * 1024 * 1024

let _JSZip = null
function getJSZip() {
  if (_JSZip) return _JSZip
  const src = fs.readFileSync(path.join(VENDOR_DIR, 'jszip.js'), 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, VENDOR_DIR)
  const z = mod.exports && mod.exports.default ? mod.exports.default : mod.exports
  if (typeof z !== 'function') throw new Error('vendor-broken: jszip 未导出构造函数')
  _JSZip = z
  return _JSZip
}

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function projectsRoot(deps) {
  if (deps && typeof deps.projectsRoot === 'string' && deps.projectsRoot.trim()) return path.resolve(deps.projectsRoot.trim())
  return path.join(dataDir(deps), 'projects')
}
function exportsDir(deps) {
  if (deps && typeof deps.exportsDir === 'string' && deps.exportsDir.trim()) return path.resolve(deps.exportsDir.trim())
  return path.join(dataDir(deps), 'exports')
}
function logsDir(deps) {
  if (deps && typeof deps.logsDir === 'string' && deps.logsDir.trim()) return path.resolve(deps.logsDir.trim())
  return path.join(dataDir(deps), 'log')
}
function migrationsFile(deps) { return path.join(dataDir(deps), 'migrations.json') }
function legacyIndexFile(deps) { return path.join(dataDir(deps), 'legacy-artifacts.json') }

function now() { return Date.now() }
function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, data)
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
  try {
    fs.renameSync(tmp, file)
  } catch {
    try { fs.rmSync(file, { force: true }) } catch {}
    fs.renameSync(tmp, file)
  }
}

function writeJson(file, obj) {
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n')
}

// 读取 JSON；损坏时改名 .corrupt-<ts>.bak 留证并返回 null（不静默覆盖）
function readJsonSafe(file, backupCorrupt = true) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return null }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    if (backupCorrupt) {
      try { fs.renameSync(file, `${file}.corrupt-${Date.now()}.bak`) } catch {}
    }
    return null
  }
}

function validProjectId(id) {
  return /^prj_[A-Za-z0-9_-]{4,64}$/.test(String(id || ''))
}

function projectDir(id, deps) {
  if (!validProjectId(id)) throw new Error('invalid-project-id')
  const root = path.resolve(projectsRoot(deps))
  const abs = path.resolve(root, String(id))
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid-project-id')
  return abs
}

function projectFile(id, deps) { return path.join(projectDir(id, deps), 'project.json') }

function normalizeType(t) {
  const s = String(t || '').trim().toLowerCase()
  return PROJECT_TYPES.includes(s) ? s : 'course'
}
function cleanTags(tags) {
  const arr = Array.isArray(tags) ? tags : String(tags || '').split(/[,，\s]+/)
  const out = []
  for (const t of arr) {
    const s = String(t || '').trim().slice(0, 40)
    if (s && !out.includes(s)) out.push(s)
  }
  return out.slice(0, 30)
}
function cleanText(s, max) {
  return String(s === undefined || s === null ? '' : s).trim().slice(0, max || 4000)
}

function normalizeProject(raw) {
  const p = raw && typeof raw === 'object' ? raw : {}
  const t = now()
  return {
    schemaVersion: SCHEMA_VERSION,
    id: String(p.id || ''),
    type: normalizeType(p.type),
    name: cleanText(p.name, 200) || '未命名项目',
    description: cleanText(p.description, 4000),
    tags: cleanTags(p.tags),
    dueDate: p.dueDate ? String(p.dueDate).slice(0, 40) : null,
    roleView: p.roleView === 'student' || p.roleView === 'teacher' ? p.roleView : null,
    sources: Array.isArray(p.sources) ? Array.from(new Set(p.sources.map((x) => String(x || '').trim()).filter(Boolean))) : [],
    artifacts: Array.isArray(p.artifacts) ? p.artifacts.filter((a) => a && typeof a === 'object' && a.artifactId).map((a) => {
      const item = {
        artifactId: String(a.artifactId),
        module: String(a.module || ''),
        title: String(a.title || ''),
        latestVersion: Number(a.latestVersion) || 0,
        updatedAt: Number(a.updatedAt) || 0,
      }
      const lp = sanitizeLegacyPath(a.legacyPath)
      if (lp) item.legacyPath = lp
      return item
    }) : [],
    notes: Array.isArray(p.notes) ? p.notes.filter((n) => n && typeof n === 'object' && n.id).map((n) => ({
      id: String(n.id),
      text: String(n.text || ''),
      createdAt: Number(n.createdAt) || 0,
      updatedAt: Number(n.updatedAt) || 0,
    })) : [],
    archived: Boolean(p.archived),
    createdAt: Number(p.createdAt) || t,
    updatedAt: Number(p.updatedAt) || t,
  }
}

function sanitizeLegacyPath(input) {
  let s = String(input === undefined || input === null ? '' : input).trim()
  if (!s) return ''
  s = s.replace(/\\/g, '/')
  if (s.length > 500) return ''
  if (/^[a-zA-Z]:/.test(s) || s.startsWith('/') || /^[a-z]+:\/\//i.test(s)) return ''
  const parts = s.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return ''
  return parts.join('/')
}

function legacyFileExists(legacyPath, deps) {
  const base = path.resolve(dataDir(deps))
  const abs = path.resolve(base, legacyPath)
  const rel = path.relative(base, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null
    return abs
  } catch { return null }
}

function legacyArtifactIdOf(legacyPath) {
  return 'art_legacy' + String(legacyPath || '').replace(/[^A-Za-z0-9]/g, '').slice(-20).padStart(4, '0')
}

// 幂等迁移：旧版 [旧产物] 自动笔记 → 结构化 legacyPath；普通笔记绝不触碰
function migrateLegacyNotes(project, deps) {
  let changed = false
  const autoNotes = []
  for (const n of project.notes) {
    const m = /^\[旧产物\]\s+(.+)$/.exec(String(n.text || '').trim())
    if (!m) continue
    const lp = sanitizeLegacyPath(m[1])
    if (!lp) continue
    if (!/^(exports|outlines|summaries|advices)\//i.test(lp)) continue
    autoNotes.push({ note: n, legacyPath: lp })
  }
  if (!autoNotes.length) return false
  const base = path.resolve(dataDir(deps))
  const itemByPath = new Map()
  try {
    const dirs = ['exports', 'outlines', 'summaries', 'advices']
    for (const sub of dirs) {
      const absDir = path.join(base, sub)
      if (!fs.existsSync(absDir)) continue
      const walk = (d) => {
        let ents = []
        try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
        for (const ent of ents) {
          const abs = path.join(d, ent.name)
          if (ent.isDirectory()) { if (ent.name !== 'projects' && ent.name !== '_archive') walk(abs); continue }
          const rel = path.relative(base, abs).replace(/\\/g, '/')
          let st = null
          try { st = fs.statSync(abs) } catch {}
          if (st && st.isFile()) itemByPath.set(rel, { size: st.size, mtimeMs: Math.round(st.mtimeMs), module: guessModuleOfFile(ent.name), title: path.basename(rel).replace(/\.[^.]+$/, '') })
        }
      }
      walk(absDir)
    }
  } catch {}
  const safeNotes = new Set()
  for (const { note, legacyPath } of autoNotes) {
    const exists = itemByPath.get(legacyPath) || null
    const artId = legacyArtifactIdOf(legacyPath)
    let art = project.artifacts.find((a) => a.artifactId === artId || a.legacyPath === legacyPath)
    if (!art) {
      const abs = legacyFileExists(legacyPath, deps)
      if (abs) {
        const info = exists || { mtimeMs: now(), module: guessModuleOfFile(path.basename(legacyPath)), title: path.basename(legacyPath).replace(/\.[^.]+$/, '') }
        art = {
          artifactId: artId,
          module: info.module || guessModuleOfFile(path.basename(legacyPath)) || 'unknown',
          title: info.title || path.basename(legacyPath).replace(/\.[^.]+$/, '') || legacyPath,
          latestVersion: 0,
          updatedAt: info.mtimeMs || now(),
          legacyPath,
        }
        project.artifacts.push(art)
        changed = true
      } else if (exists) {
        art = { artifactId: artId, module: exists.module || 'unknown', title: exists.title || legacyPath, latestVersion: 0, updatedAt: exists.mtimeMs || now(), legacyPath }
        project.artifacts.push(art)
        changed = true
      }
    } else if (!art.legacyPath) {
      art.legacyPath = legacyPath
      changed = true
    }
    if (art) safeNotes.add(note.id)
  }
  if (safeNotes.size) {
    project.notes = project.notes.filter((n) => !safeNotes.has(n.id))
    changed = true
  }
  return changed
}

function readProject(id, deps) {
  if (!validProjectId(id)) return null
  const file = projectFile(id, deps)
  const raw = readJsonSafe(file, true)
  if (!raw || typeof raw !== 'object') return null
  const p = normalizeProject({ ...raw, id })
  try {
    if (migrateLegacyNotes(p, deps)) {
      p.updatedAt = Number(raw.updatedAt) || p.updatedAt
      saveProject(p, deps)
    }
  } catch {}
  return p
}

function saveProject(project, deps) {
  writeJson(projectFile(project.id, deps), project)
}

function listProjects(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const root = projectsRoot(deps)
  const out = []
  let entries = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const ent of entries) {
    if (!ent.isDirectory() || !validProjectId(ent.name)) continue
    const p = readProject(ent.name, deps)
    if (!p) continue
    if (!o.includeArchived && p.archived) continue
    out.push(p)
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return out
}

function getProject(id, deps) {
  if (!validProjectId(id)) return { ok: false, error: 'invalid-project-id', message: '项目编号无效' }
  const p = readProject(id, deps)
  if (!p) return { ok: false, error: 'not-found', message: '项目不存在' }
  return { ok: true, project: p }
}

function nameKey(name) {
  return String(name === undefined || name === null ? '' : name).trim().replace(/\s+/g, ' ').toLowerCase()
}

function findSameName(name, deps, excludeId) {
  const key = nameKey(name)
  if (!key) return null
  const list = listProjects({ includeArchived: true }, deps)
  for (const p of list) {
    if (!p || (excludeId && p.id === excludeId)) continue
    if (nameKey(p.name) === key) return p
  }
  return null
}

function nameExistsResult(name) {
  return { ok: false, error: 'name-exists', message: `已有同名学习项目「${String(name || '').trim()}」，请换一个名称` }
}

function createProject(input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  const name = cleanText(p.name, 200)
  if (!name) return { ok: false, error: 'name-required', message: '请填写项目名称' }
  if (findSameName(name, deps, '')) return nameExistsResult(name)
  const t = now()
  const project = normalizeProject({
    ...p,
    id: genId('prj'),
    name,
    createdAt: t,
    updatedAt: t,
  })
  if (project.roleView === null && (p.roleView === null || p.roleView === undefined)) project.roleView = null
  saveProject(project, deps)
  return { ok: true, project }
}

function updateProject(id, patch, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const p = patch && typeof patch === 'object' ? patch : {}
  const next = { ...cur }
  if (p.name !== undefined) {
    const name = cleanText(p.name, 200)
    if (!name) return { ok: false, error: 'name-required', message: '请填写项目名称' }
    if (findSameName(name, deps, id)) return nameExistsResult(name)
    next.name = name
  }
  if (p.type !== undefined) next.type = normalizeType(p.type)
  if (p.description !== undefined) next.description = cleanText(p.description, 4000)
  if (p.tags !== undefined) next.tags = cleanTags(p.tags)
  if (p.dueDate !== undefined) next.dueDate = p.dueDate ? String(p.dueDate).slice(0, 40) : null
  if (p.roleView !== undefined) next.roleView = p.roleView === 'student' || p.roleView === 'teacher' ? p.roleView : null
  if (p.archived !== undefined) next.archived = Boolean(p.archived)
  next.updatedAt = now()
  saveProject(next, deps)
  return { ok: true, project: next }
}

function archiveProject(id, archived, deps) {
  return updateProject(id, { archived: archived === undefined ? true : Boolean(archived) }, deps)
}

function removeProject(id, deps) {
  let dir
  try { dir = projectDir(id, deps) } catch { return { ok: false, error: 'invalid-project-id' } }
  if (!fs.existsSync(dir)) return { ok: false, error: 'not-found', message: '项目不存在' }
  // 只删除项目目录，不动 data/log、data/book 原素材
  fs.rmSync(dir, { recursive: true, force: true })
  return { ok: true, id }
}

function duplicateProject(id, opts, deps) {
  const src = readProject(id, deps)
  if (!src) return { ok: false, error: 'not-found', message: '项目不存在' }
  const o = opts && typeof opts === 'object' ? opts : {}
  const newId = genId('prj')
  const dstDir = projectDir(newId, deps)
  fs.mkdirSync(dstDir, { recursive: true })
  const srcDir = projectDir(id, deps)
  const copyDir = (from, to) => {
    fs.mkdirSync(to, { recursive: true })
    for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
      if (ent.name === 'project.json') continue
      const f = path.join(from, ent.name)
      const t = path.join(to, ent.name)
      if (ent.isDirectory()) copyDir(f, t)
      else fs.copyFileSync(f, t)
    }
  }
  copyDir(srcDir, dstDir)
  const t = now()
  let copyName = cleanText(o.name, 200) || `${src.name}（副本）`
  let dupIdx = 2
  while (findSameName(copyName, deps, '')) {
    copyName = `${cleanText(o.name, 180) || src.name}（副本${dupIdx > 2 ? dupIdx : ''}）`
    dupIdx += 1
  }
  const project = normalizeProject({
    ...src,
    id: newId,
    name: copyName,
    archived: false,
    createdAt: t,
    updatedAt: t,
  })
  saveProject(project, deps)
  return { ok: true, project }
}

function attachSource(id, sourceId, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const sid = String(sourceId || '').trim().slice(0, 300)
  if (!sid) return { ok: false, error: 'source-required' }
  if (!cur.sources.includes(sid)) cur.sources.push(sid)
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, project: cur }
}

function detachSource(id, sourceId, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const sid = String(sourceId || '').trim()
  cur.sources = cur.sources.filter((x) => x !== sid)
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, project: cur }
}

function addArtifact(id, meta, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const m = meta && typeof meta === 'object' ? meta : {}
  const artifactId = String(m.artifactId || '').trim()
  if (!/^art_[A-Za-z0-9_-]{4,64}$/.test(artifactId)) return { ok: false, error: 'invalid-artifact-id' }
  const item = {
    artifactId,
    module: String(m.module || ''),
    title: String(m.title || ''),
    latestVersion: Number(m.latestVersion) || 0,
    updatedAt: Number(m.updatedAt) || now(),
  }
  if (m.legacyPath !== undefined && m.legacyPath !== null && m.legacyPath !== '') {
    const lp = sanitizeLegacyPath(m.legacyPath)
    if (!lp || !legacyFileExists(lp, deps)) return { ok: false, error: 'invalid-legacy-path', message: '旧产物路径无效或文件不存在' }
    item.legacyPath = lp
  }
  const idx = cur.artifacts.findIndex((a) => a.artifactId === artifactId)
  if (idx >= 0) cur.artifacts[idx] = item
  else cur.artifacts.push(item)
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, project: cur }
}

function removeArtifact(id, artifactId, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  cur.artifacts = cur.artifacts.filter((a) => a.artifactId !== String(artifactId || ''))
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, project: cur }
}

function addNote(id, text, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const t = now()
  const note = { id: genId('note'), text: cleanText(text, 20000), createdAt: t, updatedAt: t }
  cur.notes.push(note)
  cur.updatedAt = t
  saveProject(cur, deps)
  return { ok: true, note, project: cur }
}

function updateNote(id, noteId, text, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  const note = cur.notes.find((n) => n.id === String(noteId || ''))
  if (!note) return { ok: false, error: 'note-not-found' }
  note.text = cleanText(text, 20000)
  note.updatedAt = now()
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, note, project: cur }
}

function removeNote(id, noteId, deps) {
  const cur = readProject(id, deps)
  if (!cur) return { ok: false, error: 'not-found', message: '项目不存在' }
  cur.notes = cur.notes.filter((n) => n.id !== String(noteId || ''))
  cur.updatedAt = now()
  saveProject(cur, deps)
  return { ok: true, project: cur }
}

// ---------- 素材快照（历史产物锚点不随原文件删除/替换失效） ----------

function writeSnapshot(projectId, input, deps) {
  if (!validProjectId(projectId)) return { ok: false, error: 'invalid-project-id', message: '项目编号无效' }
  const dir = projectDir(projectId, deps)
  if (!fs.existsSync(path.join(dir, 'project.json'))) return { ok: false, error: 'not-found', message: '项目不存在' }
  const p = input && typeof input === 'object' ? input : {}
  const sourceId = String(p.sourceId || '').trim()
  if (!sourceId) return { ok: false, error: 'source-required' }
  const hash = String(p.hash || '')
  const snapshotId = 'snap_' + crypto.createHash('sha256').update(`${sourceId}|${hash}`).digest('hex').slice(0, 16)
  const rawText = String(p.text === undefined || p.text === null ? '' : p.text)
  const truncated = Boolean(p.truncated) || rawText.length > MAX_SNAPSHOT_CHARS
  const text = truncated ? rawText.slice(0, MAX_SNAPSHOT_CHARS) : rawText
  const snap = {
    snapshotId,
    sourceId,
    kind: String(p.kind || ''),
    title: String(p.title || ''),
    hash,
    chars: text.length,
    totalChars: rawText.length,
    truncated,
    createdAt: now(),
    text,
  }
  const file = path.join(dir, 'snapshots', `${snapshotId}.json`)
  writeJson(file, snap)
  return { ok: true, snapshotId, truncated, chars: text.length, file }
}

function readSnapshot(projectId, snapshotId, deps) {
  if (!/^snap_[A-Za-z0-9_-]{6,64}$/.test(String(snapshotId || ''))) return null
  try {
    const dir = projectDir(projectId, deps)
    const file = path.join(dir, 'snapshots', `${snapshotId}.json`)
    return readJsonSafe(file, false)
  } catch {
    return null
  }
}

function listSnapshots(projectId, deps) {
  const out = []
  try {
    const dir = path.join(projectDir(projectId, deps), 'snapshots')
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const s = readJsonSafe(path.join(dir, name), false)
      if (s) out.push({ snapshotId: s.snapshotId, sourceId: s.sourceId, kind: s.kind, title: s.title, chars: s.chars, truncated: s.truncated, createdAt: s.createdAt })
    }
  } catch {}
  return out
}

// ---------- 项目包导出 / 导入 ----------

async function exportProject(id, deps) {
  const project = readProject(id, deps)
  if (!project) return { ok: false, error: 'not-found', message: '项目不存在' }
  const JSZip = getJSZip()
  const zip = new JSZip()
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    kind: 'studybuddy-project-package',
    exportedAt: now(),
    projectId: project.id,
    projectName: project.name,
    appVersion: readAppVersion(),
  }
  zip.file('manifest.json', JSON.stringify(manifest, null, 2))
  zip.file('project.json', JSON.stringify(project, null, 2))
  const dir = projectDir(id, deps)
  const addDir = (sub) => {
    const base = path.join(dir, sub)
    if (!fs.existsSync(base)) return
    for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
      const f = path.join(base, ent.name)
      if (ent.isFile()) zip.file(`${sub}/${ent.name}`, fs.readFileSync(f))
      else if (ent.isDirectory()) {
        for (const sub2 of fs.readdirSync(f, { withFileTypes: true })) {
          if (sub2.isFile()) zip.file(`${sub}/${ent.name}/${sub2.name}`, fs.readFileSync(path.join(f, sub2.name)))
        }
      }
    }
  }
  addDir('snapshots')
  addDir('artifacts')
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const outDir = path.join(exportsDir(deps), 'projects')
  fs.mkdirSync(outDir, { recursive: true })
  const safeName = String(project.name || id).replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || id
  const file = path.join(outDir, `${safeName}-${id}.sbproj.zip`)
  atomicWrite(file, buf)
  return { ok: true, file, bytes: buf.length, manifest }
}

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(paths.APP_DIR, 'package.json'), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

function safeZipPath(name) {
  const s = String(name || '').replace(/\\/g, '/')
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null
  const parts = s.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return s
}

async function importProject(input, opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  let buf = null
  if (Buffer.isBuffer(input)) buf = input
  else if (typeof input === 'string' && input.trim()) {
    try { buf = fs.readFileSync(input.trim()) } catch { return { ok: false, error: 'read-failed', message: '无法读取项目包文件' } }
  }
  if (!buf || buf.length < 22) return { ok: false, error: 'invalid-package', message: '项目包为空或格式不正确' }
  let zip
  try { zip = await getJSZip().loadAsync(buf) } catch { return { ok: false, error: 'invalid-package', message: '项目包不是有效的 zip' } }
  const names = Object.keys(zip.files || {})
  if (names.length > MAX_IMPORT_ENTRIES) return { ok: false, error: 'package-too-large', message: '项目包条目过多' }
  const files = {}
  for (const name of names) {
    const ent = zip.files[name]
    if (!ent || ent.dir) continue
    const safe = safeZipPath(name)
    if (!safe) return { ok: false, error: 'unsafe-entry', message: '项目包包含不安全的路径' }
    const data = await ent.async('nodebuffer')
    if (data.length > MAX_IMPORT_ENTRY_BYTES) return { ok: false, error: 'entry-too-large', message: '项目包内文件过大' }
    files[safe] = data
  }
  if (!files['manifest.json'] || !files['project.json']) return { ok: false, error: 'invalid-package', message: '项目包缺少 manifest.json 或 project.json' }
  let manifest
  let rawProject
  try {
    manifest = JSON.parse(files['manifest.json'].toString('utf8'))
    rawProject = JSON.parse(files['project.json'].toString('utf8'))
  } catch {
    return { ok: false, error: 'invalid-package', message: '项目包 JSON 损坏' }
  }
  if (!manifest || manifest.kind !== 'studybuddy-project-package' || Number(manifest.schemaVersion) !== SCHEMA_VERSION) {
    return { ok: false, error: 'unsupported-schema', message: '项目包版本不受支持' }
  }
  if (!rawProject || typeof rawProject !== 'object' || Number(rawProject.schemaVersion || SCHEMA_VERSION) !== SCHEMA_VERSION) {
    return { ok: false, error: 'unsupported-schema', message: '项目文件版本不受支持' }
  }
  const newId = genId('prj')
  const t = now()
  const project = normalizeProject({
    ...rawProject,
    id: newId,
    name: cleanText(o.name, 200) || cleanText(rawProject.name, 200) || '导入的项目',
    archived: false,
    createdAt: t,
    updatedAt: t,
  })
  const dir = projectDir(newId, deps)
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, data] of Object.entries(files)) {
    if (name === 'manifest.json' || name === 'project.json') continue
    if (!(name.startsWith('snapshots/') || name.startsWith('artifacts/'))) continue
    const abs = path.resolve(dir, name)
    const rel = path.relative(dir, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    atomicWrite(abs, data)
  }
  saveProject(project, deps)
  return { ok: true, project, importedFiles: Object.keys(files).length - 2 }
}

// ---------- 迁移记录 + 旧产物索引（只读扫描，不改写旧文件） ----------

function readMigrations(deps) {
  const raw = readJsonSafe(migrationsFile(deps), false)
  return raw && typeof raw === 'object' ? raw : {}
}

function writeMigrations(patch, deps) {
  const cur = readMigrations(deps)
  const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}), updatedAt: now() }
  writeJson(migrationsFile(deps), next)
  return next
}

function guessModuleOfFile(name) {
  const s = String(name || '').toLowerCase()
  if (/courseware|课件/.test(s)) return 'courseware'
  if (/slides|演示/.test(s)) return 'slides'
  if (/research|研究/.test(s)) return 'research'
  if (/paper|论文/.test(s)) return 'paper'
  if (/outline|导图/.test(s)) return 'outline'
  if (/summary|总结/.test(s)) return 'summary'
  if (/advice|建议/.test(s)) return 'advice'
  if (/book/.test(s)) return 'booknotes'
  return 'unknown'
}

function walkFiles(dir, base, out, skipNames) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const ent of ents) {
    if (ent.name.startsWith('.')) continue
    if (skipNames && skipNames.has(ent.name)) continue
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(abs, base, out, skipNames)
    else if (ent.isFile()) {
      let st = null
      try { st = fs.statSync(abs) } catch {}
      if (!st) continue
      out.push({ legacyPath: path.relative(base, abs).replace(/\\/g, '/'), size: st.size, mtimeMs: Math.round(st.mtimeMs) })
    }
  }
}

function legacyIndex(opts, deps) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const mig = readMigrations(deps)
  if (!o.force && Number(mig.projectsMigration) >= 1) {
    const cached = readJsonSafe(legacyIndexFile(deps), false)
    if (cached && Array.isArray(cached.items)) return { ok: true, items: cached.items, migrated: true, builtAt: cached.builtAt || 0 }
  }
  const base = dataDir(deps)
  const items = []
  const exDir = exportsDir(deps)
  const rawFiles = []
  walkFiles(exDir, base, rawFiles, new Set(['projects', '_archive']))
  for (const f of rawFiles) {
    if (!/\.(html?|docx|pptx|xlsx|pdf|md|png|json)$/i.test(f.legacyPath)) continue
    items.push({
      id: 'legacy:' + f.legacyPath,
      legacyPath: f.legacyPath,
      title: path.basename(f.legacyPath).replace(/\.[^.]+$/, ''),
      module: guessModuleOfFile(path.basename(f.legacyPath)),
      size: f.size,
      mtimeMs: f.mtimeMs,
      kind: 'export',
    })
  }
  for (const sub of ['outlines', 'summaries', 'advices']) {
    const dir = path.join(base, sub)
    const files = []
    walkFiles(dir, base, files, null)
    for (const f of files) {
      if (!/\.json$/i.test(f.legacyPath)) continue
      items.push({
        id: 'legacy:' + f.legacyPath,
        legacyPath: f.legacyPath,
        title: path.basename(f.legacyPath).replace(/\.[^.]+$/, ''),
        module: sub === 'outlines' ? 'outline' : (sub === 'summaries' ? 'summary' : 'advice'),
        size: f.size,
        mtimeMs: f.mtimeMs,
        kind: 'cache',
      })
    }
  }
  items.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
  const builtAt = now()
  writeJson(legacyIndexFile(deps), { version: 1, builtAt, items })
  writeMigrations({ projectsMigration: 1 }, deps)
  return { ok: true, items, migrated: false, builtAt }
}

module.exports = {
  SCHEMA_VERSION,
  PROJECT_TYPES,
  dataDir,
  projectsRoot,
  exportsDir,
  projectDir,
  atomicWrite,
  writeJson,
  readJsonSafe,
  validProjectId,
  listProjects,
  getProject,
  createProject,
  updateProject,
  archiveProject,
  removeProject,
  duplicateProject,
  attachSource,
  detachSource,
  addArtifact,
  removeArtifact,
  sanitizeLegacyPath,
  legacyFileExists,
  legacyArtifactIdOf,
  addNote,
  updateNote,
  removeNote,
  writeSnapshot,
  readSnapshot,
  listSnapshots,
  exportProject,
  importProject,
  readMigrations,
  writeMigrations,
  legacyIndex,
}
