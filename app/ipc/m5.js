'use strict'

// M5a（P2）课件单元/视觉资产、演示动画/目录/演示者视图、研究分析/海报、论文过程管理 IPC
function registerM5Ipc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerM5Ipc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('m5', text) } catch {} }
  const getCore = () => { try { return require('../core/m5a') } catch { return null } }
  const getStore = () => require('../core/artifacts/store')
  const coreDeps = () => ({
    dataDir: deps.dataDir, projectsRoot: deps.projectsRoot, exportsDir: deps.exportsDir, logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot,
  })
  const load = (p) => getStore().getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, coreDeps())
  const saveDoc = (p, mutate, note) => {
    const got = load(p)
    if (!got.ok) return got
    const clone = JSON.parse(JSON.stringify(got.artifact))
    delete clone.versionMeta
    if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
    mutate(clone.doc)
    const saved = getStore().saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note }, coreDeps())
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ok: true, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (_e, payload) => {
      const core = getCore()
      if (!core) return { ok: false, error: 'm5-core-missing', message: 'M5 服务未就绪' }
      const p = payload && typeof payload === 'object' ? payload : {}
      try {
        const r = await fn(core, p)
        if (r && r.ok) log(`${channel} ok`)
        return r
      } catch (e) {
        const msg = String((e && e.message) || e)
        log(`${channel} failed ${msg.slice(0, 160)}`)
        return { ok: false, error: 'exception', message: msg }
      }
    })
  }

  wrap('m5:coursewareUnit', async (core, p) => {
    const r = core.buildUnitPlan(p)
    if (!r.ok) return r
    if (p.projectId && p.artifactId) {
      const saved = saveDoc(p, (doc) => { doc.unitPlan = r.unitPlan }, '单元教学计划')
      if (!saved.ok) return saved
      return { ...saved, unitPlan: r.unitPlan, aiLabel: r.aiLabel }
    }
    return r
  })
  wrap('m5:visualCheck', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    return { ...core.checkVisualAssets(got.artifact), artifactId: got.artifact.artifactId }
  })
  wrap('m5:slidesMotion', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    const r = core.applySlideMotion(got.artifact.doc, { transition: p.transition, speed: p.speed, animate: p.animate, coverTransition: p.coverTransition, autoAdvance: p.autoAdvance })
    if (!r.ok) return r
    const saved = saveDoc(p, (doc) => { doc.slides = r.doc.slides; doc.motion = r.doc.motion }, '演示动画与切换')
    if (!saved.ok) return saved
    return { ...saved, motion: r.motion }
  })
  wrap('m5:slidesToc', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    const r = core.applyClickableToc(got.artifact.doc)
    if (!r.ok) return r
    const saved = saveDoc(p, (doc) => { doc.slides = r.doc.slides }, '可点击目录页')
    if (!saved.ok) return saved
    return { ...saved, tocEntries: r.tocEntries, tocSlideKey: r.tocSlideKey }
  })
  wrap('m5:slidesPresenter', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    return { ...core.buildPresenterHtml(got.artifact), artifactId: got.artifact.artifactId }
  })
  wrap('m5:researchAnalysis', async (core, p) => {
    const r = core.researchAnalysis(p)
    if (!r.ok) return r
    if (p.projectId && p.artifactId) {
      const saved = saveDoc(p, (doc) => { doc.analysis = r.analysis }, '研究数据分析')
      if (!saved.ok) return saved
      return { ...saved, analysis: r.analysis }
    }
    return r
  })
  wrap('m5:researchPoster', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    return { ...core.buildResearchPoster(got.artifact), artifactId: got.artifact.artifactId }
  })
  wrap('m5:paperProcess', async (core, p) => {
    const got = load(p)
    if (!got.ok) return got
    const r = core.paperProcess(got.artifact, p)
    if (!r.ok) return r
    const saved = saveDoc(p, (doc) => { doc.process = r.process }, '论文过程管理')
    if (!saved.ok) return saved
    return { ...saved, process: r.process }
  })
}

module.exports = { registerM5Ipc }
