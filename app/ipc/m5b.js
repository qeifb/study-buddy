'use strict'

// M5b（P2）：书籍发现/推荐、OPDS 订阅、网页剪藏、同步包、检索增强、跨书/跨产物对比、音频概览
function registerM5bIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerM5bIpc 需要传入 ipcMain')
  const log = (text) => { try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('m5b', text) } catch {} }
  const getCore = () => { try { return require('../core/m5b') } catch { return null } }
  const coreDeps = () => ({ dataDir: deps.dataDir, booksRoot: deps.booksRoot, projectsRoot: deps.projectsRoot, exportsDir: deps.exportsDir, logsDir: deps.logsDir, sourcesRoot: deps.sourcesRoot })
  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (_e, payload) => {
      const core = getCore()
      if (!core) return { ok: false, error: 'm5b-core-missing', message: 'M5b 服务未就绪' }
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
  wrap('m5b:recommend', (core, p) => core.recommendBooks(p, coreDeps()))
  wrap('m5b:opds.parse', (core, p) => core.parseOpds(p.xml))
  wrap('m5b:opds.subscribe', (core, p) => core.opdsSubscribe(p, { ...coreDeps(), fetch: deps.fetch }))
  wrap('m5b:opds.list', (core) => core.opdsList(coreDeps()))
  wrap('m5b:opds.remove', (core, p) => core.opdsRemove(p, coreDeps()))
  wrap('m5b:clip', (core, p) => core.clipWeb(p, { ...coreDeps(), fetch: deps.fetch }))
  wrap('m5b:clips.list', (core) => core.listWebclips(coreDeps()))
  wrap('m5b:sync.export', (core, p) => core.syncExport(p, coreDeps()))
  wrap('m5b:sync.import', (core, p) => core.syncImport(p, coreDeps()))
  wrap('m5b:search.enhance', (core, p) => core.searchEnhance(p, coreDeps()))
  wrap('m5b:compare.books', (core, p) => core.compareBooks(p, coreDeps()))
  wrap('m5b:compare.artifacts', (core, p) => core.compareArtifacts(p, coreDeps()))
  wrap('m5b:audio.overview', (core, p) => core.audioOverview(p, { ...coreDeps(), chat: deps.chat, hasKey: deps.hasKey, runner: deps.ttsRunner }))
}

module.exports = { registerM5bIpc }
