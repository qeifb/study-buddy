'use strict'

// 结构化产物存储与版本（M2a）：data/projects/<pid>/artifacts/<aid>/{meta.json, v0001.json…}
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const projects = require('../projects')
const schema = require('./schema')
const provenance = require('../provenance')

function sha256(s) {
  return 'sha256:' + crypto.createHash('sha256').update(String(s || ''), 'utf8').digest('hex')
}

function validArtifactId(id) {
  return /^art_[A-Za-z0-9_-]{4,64}$/.test(String(id || ''))
}

function artifactsRoot(projectId, deps) {
  return path.join(projects.projectDir(projectId, deps), 'artifacts')
}

function artifactDir(projectId, artifactId, deps) {
  if (!validArtifactId(artifactId)) throw new Error('invalid-artifact-id')
  const base = path.resolve(artifactsRoot(projectId, deps))
  const abs = path.resolve(base, String(artifactId))
  const rel = path.relative(base, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid-artifact-id')
  return abs
}

function versionFile(dir, version) {
  return path.join(dir, `v${String(version).padStart(4, '0')}.json`)
}

function readMeta(projectId, artifactId, deps) {
  try {
    return projects.readJsonSafe(path.join(artifactDir(projectId, artifactId, deps), 'meta.json'), false)
  } catch {
    return null
  }
}

function writeMeta(projectId, artifactId, meta, deps) {
  projects.writeJson(path.join(artifactDir(projectId, artifactId, deps), 'meta.json'), meta)
}

// 校验文档内锚点（引文是否存在于快照/原文）
function verifyDocAnchors(projectId, doc, deps) {
  let sources = null
  try { sources = require('../sources') } catch { sources = null }
  const entries = schema.collectBlocks(doc)
  const cache = new Map()
  const getText = (sourceId, snapshotId) => {
    if (snapshotId) {
      const s = projects.readSnapshot(projectId, snapshotId, deps)
      if (s && typeof s.text === 'string') return s.text
    }
    const key = 'src:' + sourceId
    if (cache.has(key)) return cache.get(key)
    let text = ''
    try {
      if (sources && typeof sources.readSource === 'function') {
        const r = sources.readSource(sourceId, { maxChars: 10000000 }, deps)
        if (r && r.ok) text = r.text || ''
      }
    } catch { text = '' }
    cache.set(key, text)
    return text
  }
  for (const e of entries) {
    if (!e.block || !Array.isArray(e.block.anchors) || !e.block.anchors.length) continue
    e.block.anchors = provenance.verifyAnchors(e.block.anchors, getText)
  }
  // 自测题（advice / quiz）锚点同样核验
  if (doc && Array.isArray(doc.quiz)) {
    for (const q of doc.quiz) {
      if (!q || !Array.isArray(q.anchors) || !q.anchors.length) continue
      q.anchors = provenance.verifyAnchors(q.anchors, getText)
    }
  }
  return doc
}

function saveVersion(projectId, doc, opts, deps) {
  if (!projects.validProjectId(projectId)) return { ok: false, error: 'invalid-project-id', message: '项目编号无效' }
  const projDir = projects.projectDir(projectId, deps)
  if (!fs.existsSync(path.join(projDir, 'project.json'))) return { ok: false, error: 'not-found', message: '项目不存在' }
  const input = doc && typeof doc === 'object' ? doc : {}
  const artifactId = String(input.artifactId || '').trim()
  if (!validArtifactId(artifactId)) return { ok: false, error: 'invalid-artifact-id', message: '产物编号无效' }
  const o = opts && typeof opts === 'object' ? opts : {}
  const dir = artifactDir(projectId, artifactId, deps)
  fs.mkdirSync(dir, { recursive: true })
  let meta = readMeta(projectId, artifactId, deps)
  if (!meta || typeof meta !== 'object') {
    meta = {
      artifactId,
      projectId,
      module: input.module || 'summary',
      title: input.title || '未命名产物',
      templateId: input.templateId || '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      latestVersion: 0,
      versions: [],
    }
  }
  const nextVersion = (Number(meta.latestVersion) || 0) + 1
  const t = Date.now()
  const normalized = schema.createArtifactDoc({ ...input, projectId, artifactId })
  normalized.meta = { ...normalized.meta, updatedAt: t }
  verifyDocAnchors(projectId, normalized.doc, deps)
  const versionMeta = {
    version: nextVersion,
    parentVersion: o.parentVersion !== undefined ? Number(o.parentVersion) : (Number(meta.latestVersion) || 0),
    reason: String(o.reason || 'edit'),
    createdAt: t,
    editor: String(o.editor || 'user'),
    promptVer: normalized.promptVer || 0,
    model: normalized.model || '',
    templateId: normalized.templateId || '',
    profileHash: String(o.profileHash || ''),
    contentHash: sha256(JSON.stringify(normalized.doc)),
    note: String(o.note || ''),
  }
  const fileData = { ...normalized, versionMeta }
  projects.writeJson(versionFile(dir, nextVersion), fileData)
  meta.module = normalized.module
  meta.title = normalized.title
  meta.templateId = normalized.templateId
  meta.latestVersion = nextVersion
  meta.updatedAt = t
  meta.versions = (Array.isArray(meta.versions) ? meta.versions : []).concat([versionMeta])
  writeMeta(projectId, artifactId, meta, deps)
  try {
    projects.addArtifact(projectId, { artifactId, module: normalized.module, title: normalized.title, latestVersion: nextVersion, updatedAt: t }, deps)
  } catch {}
  return { ok: true, artifactId, version: nextVersion, versionMeta, meta, artifact: fileData }
}

function createArtifact(projectId, input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  let artifactId = validArtifactId(p.artifactId) ? String(p.artifactId) : schema.genId('art')
  // 避免覆盖已有产物
  try {
    if (fs.existsSync(path.join(artifactDir(projectId, artifactId, deps), 'meta.json'))) artifactId = schema.genId('art')
  } catch (e) {
    return { ok: false, error: 'invalid-project-id', message: String((e && e.message) || e) }
  }
  const doc = schema.createArtifactDoc({ ...p, projectId, artifactId })
  const r = saveVersion(projectId, doc, { reason: 'generate', editor: 'user', note: p.note || '' }, deps)
  if (r && r.ok) return { ok: true, artifactId: r.artifactId, version: r.version, meta: r.meta, artifact: r.artifact }
  return r
}

function getArtifact(projectId, artifactId, version, deps) {
  let dir
  try { dir = artifactDir(projectId, artifactId, deps) } catch { return { ok: false, error: 'invalid-artifact-id' } }
  const meta = readMeta(projectId, artifactId, deps)
  if (!meta) return { ok: false, error: 'not-found', message: '产物不存在' }
  const v = Number(version) > 0 ? Number(version) : Number(meta.latestVersion) || 0
  if (!v) return { ok: false, error: 'no-version', message: '产物还没有任何版本' }
  const vf = versionFile(dir, v)
  const fileData = projects.readJsonSafe(vf, false)
  if (!fileData) return { ok: false, error: 'version-not-found', message: `版本 v${v} 不存在或已损坏` }
  let storage = null
  try {
    const baseData = path.resolve(projects.dataDir(deps))
    const projectDir = projects.projectDir(projectId, deps)
    const mf = path.join(dir, 'meta.json')
    storage = {
      dataDir: baseData,
      projectDir,
      artifactDir: dir,
      versionFile: vf,
      metaFile: mf,
      version: v,
      relativeFile: path.relative(baseData, vf).replace(/\\/g, '/'),
    }
  } catch {}
  return { ok: true, artifact: fileData, versionMeta: fileData.versionMeta || null, meta, versions: Array.isArray(meta.versions) ? meta.versions : [], storage }
}

function listVersions(projectId, artifactId, deps) {
  const meta = readMeta(projectId, artifactId, deps)
  if (!meta) return { ok: false, error: 'not-found', versions: [] }
  return { ok: true, artifactId, latestVersion: meta.latestVersion, versions: Array.isArray(meta.versions) ? meta.versions : [] }
}

// 统一版本解析规则（与 core/exports/index.js 的 082 修法同源）：
// 实际取到的 versionMeta.version > 0 优先 → 归一化请求 version → meta.latestVersion
function resolveVersion(got, requestedVersion) {
  const g = got && typeof got === 'object' ? got : {}
  const vm = g.versionMeta && typeof g.versionMeta === 'object' ? g.versionMeta : null
  const actual = Number(vm && vm.version) || 0
  if (actual > 0) return actual
  const req = Number(requestedVersion) || 0
  if (req > 0) return req
  return Number(g.meta && g.meta.latestVersion) || 0
}

function listArtifacts(projectId, deps) {
  let root
  try { root = artifactsRoot(projectId, deps) } catch { return { ok: false, error: 'invalid-project-id', artifacts: [] } }
  const out = []
  let ents = []
  try { ents = fs.readdirSync(root, { withFileTypes: true }) } catch { return { ok: true, artifacts: [] } }
  for (const ent of ents) {
    if (!ent.isDirectory() || !validArtifactId(ent.name)) continue
    const meta = readMeta(projectId, ent.name, deps)
    if (meta) out.push(meta)
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return { ok: true, artifacts: out }
}

function diffVersions(projectId, artifactId, fromVersion, toVersion, deps) {
  const diff = require('./diff')
  const a = getArtifact(projectId, artifactId, fromVersion, deps)
  if (!a.ok) return { ok: false, error: a.error, message: a.message || '旧版本不存在' }
  const b = getArtifact(projectId, artifactId, toVersion, deps)
  if (!b.ok) return { ok: false, error: b.error, message: b.message || '新版本不存在' }
  const d = diff.diffDocs(a.artifact.doc, b.artifact.doc)
  return { ok: true, fromVersion: Number(fromVersion), toVersion: Number(toVersion), ...d }
}

function rollback(projectId, artifactId, toVersion, deps) {
  const old = getArtifact(projectId, artifactId, toVersion, deps)
  if (!old.ok) return { ok: false, error: old.error, message: old.message || '目标版本不存在' }
  const doc = JSON.parse(JSON.stringify(old.artifact))
  delete doc.versionMeta
  const r = saveVersion(projectId, doc, { reason: 'rollback', editor: 'user', note: `回滚到 v${Number(toVersion)}` }, deps)
  if (r && r.ok) r.rolledBackTo = Number(toVersion)
  return r
}

function saveAsNew(projectId, artifactId, version, newTitle, deps) {
  const src = getArtifact(projectId, artifactId, version, deps)
  if (!src.ok) return { ok: false, error: src.error, message: src.message || '源版本不存在' }
  const doc = JSON.parse(JSON.stringify(src.artifact))
  delete doc.versionMeta
  doc.artifactId = schema.genId('art')
  if (newTitle) doc.title = String(newTitle).slice(0, 200)
  const r = saveVersion(projectId, doc, { reason: 'import', editor: 'user', note: `另存自 ${artifactId} v${Number(version) || '最新'}` }, deps)
  return r
}

module.exports = {
  validArtifactId,
  artifactsRoot,
  artifactDir,
  versionFile,
  readMeta,
  writeMeta,
  verifyDocAnchors,
  saveVersion,
  createArtifact,
  getArtifact,
  resolveVersion,
  listVersions,
  listArtifacts,
  diffVersions,
  rollback,
  saveAsNew,
}
