'use strict'

// M5a（P2）协作 / LMS 标准包 / LTI 1.3 本地自测 IPC
const fs = require('node:fs')
const path = require('node:path')

function registerCollabIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerCollabIpc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('collab', text) } catch {} }
  const getCore = () => { try { return require('../core/collab') } catch { return null } }
  const coreDeps = () => ({
    dataDir: deps.dataDir, projectsRoot: deps.projectsRoot, exportsDir: deps.exportsDir, logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot,
  })
  const safeName = (s) => String(s || 'export').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'export'

  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (_e, payload) => {
      const core = getCore()
      if (!core) return { ok: false, error: 'collab-core-missing', message: '协作服务未就绪' }
      const p = payload && typeof payload === 'object' ? payload : {}
      try {
        const r = await fn(core, p)
        if (r && r.ok) log(`${channel} ok ${p.action || p.format || ''}`.trim())
        return r
      } catch (e) {
        const msg = String((e && e.message) || e)
        log(`${channel} failed ${msg.slice(0, 160)}`)
        return { ok: false, error: 'exception', message: msg }
      }
    })
  }

  wrap('collab:comments.list', (core, p) => core.listComments(p, coreDeps()))
  wrap('collab:comments.add', (core, p) => core.addComment(p, coreDeps()))
  wrap('collab:comments.resolve', (core, p) => core.resolveComment(p, coreDeps()))
  wrap('collab:comments.remove', (core, p) => core.removeComment(p, coreDeps()))
  wrap('collab:roles.get', (core, p) => core.getReviewRole(p, coreDeps()))
  wrap('collab:roles.set', (core, p) => core.setReviewRole(p, coreDeps()))
  wrap('collab:lms.export', async (core, p) => {
    const format = String(p.format || '').toLowerCase()
    const store = require('../core/artifacts/store')
    const cd = coreDeps()
    const got = store.getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, cd)
    if (!got.ok) return got
    const artifact = got.artifact
    const version = typeof store.resolveVersion === 'function' ? store.resolveVersion(got, p.version) : (Number(got.meta.latestVersion) || 0)
    let out = null
    if (format === 'scorm') out = await core.buildScormPackage(artifact)
    else if (format === 'imscc') out = await core.buildImsccPackage(artifact)
    else if (format === 'qti') out = core.buildQti(artifact)
    else if (format === 'xapi') out = core.buildXapi(artifact, p)
    else if (format === 'cmi5') out = await core.buildCmi5(artifact)
    else if (format === 'caliper') out = core.buildCaliper(artifact, p)
    else if (format === 'h5p') out = await core.buildH5p(artifact)
    else return { ok: false, error: 'format-not-supported', message: `不支持的 LMS 导出格式：${format}` }
    if (!out || !out.ok) return out || { ok: false, error: 'export-failed' }
    const paths = require('../core/paths')
    const outDir = cd.exportsDir || path.join(cd.dataDir || paths.getDataDir(), 'exports')
    fs.mkdirSync(outDir, { recursive: true })
    const ext = ['scorm', 'imscc', 'cmi5', 'h5p'].includes(format) ? 'zip' : (format === 'qti' ? 'xml' : 'json')
    const file = path.join(outDir, `${safeName(artifact.title)}-${artifact.artifactId}-v${version}-${format}.${ext}`)
    let buf = null
    if (out.buf) buf = out.buf
    else if (out.xml !== undefined) buf = Buffer.from(out.xml, 'utf8')
    else if (out.statements !== undefined) buf = Buffer.from(JSON.stringify({ statements: out.statements, aiLabel: out.aiLabel }, null, 2), 'utf8')
    else if (out.events !== undefined) buf = Buffer.from(JSON.stringify({ events: out.events, aiLabel: out.aiLabel }, null, 2), 'utf8')
    else buf = Buffer.from(JSON.stringify(out, null, 2), 'utf8')
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, buf)
    try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
    let validation = null
    try {
      if (format === 'scorm') validation = await core.validateScorm(buf)
      else if (format === 'imscc') validation = await core.validateImscc(buf)
      else if (format === 'qti') validation = core.validateQti(out.xml)
      else if (format === 'xapi') validation = core.validateXapi(out.statements)
      else if (format === 'cmi5') validation = await core.validateCmi5(buf)
      else if (format === 'caliper') validation = core.validateCaliper(out.events)
      else if (format === 'h5p') validation = await core.validateH5p(buf)
    } catch (e) { validation = { ok: false, error: String((e && e.message) || e) } }
    return { ok: true, format, file, bytes: buf.length, aiLabel: out.aiLabel, validation, artifactId: artifact.artifactId, version, note: format === 'h5p' ? 'H5P 结构包需目标平台提供 H5P 库；已在 README 说明' : '' }
  })
  wrap('collab:lms.validate', async (core, p) => {
    const format = String(p.format || '').toLowerCase()
    const file = String(p.filePath || '')
    if (!file || !fs.existsSync(file)) return { ok: false, error: 'file-not-found', message: '找不到要校验的文件' }
    const buf = fs.readFileSync(file)
    if (format === 'scorm') return core.validateScorm(buf)
    if (format === 'imscc') return core.validateImscc(buf)
    if (format === 'cmi5') return core.validateCmi5(buf)
    if (format === 'h5p') return core.validateH5p(buf)
    if (format === 'qti') return core.validateQti(buf.toString('utf8'))
    if (format === 'xapi') return core.validateXapi(JSON.parse(buf.toString('utf8')))
    if (format === 'caliper') return core.validateCaliper(JSON.parse(buf.toString('utf8')))
    return { ok: false, error: 'format-not-supported', message: '不支持的校验格式' }
  })
  wrap('collab:lti.status', (core) => {
    const cfg = core.getLtiConfig(coreDeps())
    return { ...cfg, supported: true, note: cfg.note + '；本地自测可验证 RS256/JWKS/OIDC/AGS；真实 Moodle/Canvas 试点需外部平台部署与凭据，本机未实测' }
  })
  wrap('collab:lti.config', (core, p) => core.saveLtiConfig(p, coreDeps()))
  wrap('collab:lti.selfTest', (core, p) => core.ltiSelfTest(p, coreDeps()))
}

module.exports = { registerCollabIpc }
