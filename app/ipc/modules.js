'use strict'

// M3 专家模块 IPC：结构化生成 / 质量分析 / 导图局部操作 / 诊断测验与错题再测 / 引文核验 / AI 声明 / 盲审匿名化
function registerModulesIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerModulesIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('modules', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('modules:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getCore = () => { try { return require('../core/experts') } catch { return null } }
  const coreDeps = () => {
    const d = {
      dataDir: deps.dataDir,
      projectsRoot: deps.projectsRoot,
      exportsDir: deps.exportsDir,
      logsDir: deps.logsDir,
      sourcesRoot: deps.sourcesRoot,
      chat: typeof deps.chat === 'function' ? deps.chat : undefined,
      hasKey: typeof deps.hasKey === 'function' ? deps.hasKey : undefined,
      readSettings: typeof deps.readSettings === 'function' ? deps.readSettings : undefined,
      log: (text) => log(String(text)),
    }
    if (typeof deps.fetch === 'function') d.fetch = deps.fetch
    return d
  }
  const missing = () => ({ ok: false, error: 'experts-core-missing', message: '专家模块服务未就绪' })

  const wrap = (channel, fn) => {
    ipcMain.handle(channel, async (_e, payload) => {
      const core = getCore()
      if (!core) return missing()
      try {
        const r = await fn(core, payload && typeof payload === 'object' ? payload : {})
        if (r && r.ok) broadcast({ type: 'modules:changed', channel, action: String(payload && payload.action || ''), artifactId: r.artifactId || (payload && payload.artifactId) || '', projectId: r.projectId || (payload && payload.projectId) || '', at: Date.now() })
        return r
      } catch (e) {
        const msg = String((e && e.message) || e || '操作失败')
        log(`${channel} failed: ${msg.slice(0, 160)}`)
        return { ok: false, error: 'exception', message: msg }
      }
    })
  }

  ipcMain.handle('modules:generate', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const requestId = String(p.requestId || `pg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
    const d = coreDeps()
    d.onProgress = (evt) => {
      try {
        const safe = evt && typeof evt === 'object' ? evt : {}
        broadcast({
          type: 'modules:progress',
          channel: 'modules:generate',
          requestId,
          projectId: String(p.projectId || ''),
          module: String(p.module || ''),
          title: String(p.title || ''),
          ...safe,
          requestId: safe.requestId || requestId,
          projectId: String(p.projectId || ''),
          module: String(p.module || ''),
        })
      } catch {}
    }
    try {
      const r = await core.generate({ ...p, requestId }, d)
      if (r && typeof r === 'object' && r.requestId === undefined) r.requestId = requestId
      if (r && r.ok) broadcast({ type: 'modules:changed', channel: 'modules:generate', action: String(p.action || ''), artifactId: r.artifactId || '', projectId: r.projectId || String(p.projectId || ''), at: Date.now() })
      return r
    } catch (e) {
      const msg = String((e && e.message) || e || '操作失败')
      log(`modules:generate failed: ${msg.slice(0, 160)}`)
      return { ok: false, error: 'exception', message: msg, requestId }
    }
  })
  wrap('modules:analyze', (core, p) => core.analyze(p, coreDeps()))
  wrap('modules:localOp', (core, p) => core.localOp(p, coreDeps()))
  wrap('modules:quiz', (core, p) => core.quiz(p, coreDeps()))
  wrap('modules:convert', (core, p) => core.convert(p, coreDeps()))
  wrap('modules:verifyCitations', (core, p) => core.verifyCitations(p, coreDeps()))
  wrap('modules:aiStatement', (core, p) => core.aiStatement(p, coreDeps()))
  wrap('modules:blindAnonymize', (core, p) => core.blindAnonymize(p, coreDeps()))
  // M4a（P1）：导图编辑/缺口、总结操作、学习计划、薄弱点、资源推荐
  wrap('modules:outlineEdit', (core, p) => core.outlineEdit(p, coreDeps()))
  wrap('modules:outlineGaps', (core, p) => core.outlineGaps(p, coreDeps()))
  wrap('modules:summaryOp', (core, p) => core.summaryOp(p, coreDeps()))
  wrap('modules:plan', (core, p) => core.planOp(p, coreDeps()))
  wrap('modules:weakness', (core, p) => core.weakness(p, coreDeps()))
  wrap('modules:resources', (core, p) => core.resources(p, coreDeps()))
  // M4b（P1）：教学课件多版本/无障碍/设计检查、演示设计系统/AI 辅助/联动
  wrap('modules:coursewareOp', (core, p) => core.coursewareOp(p, coreDeps()))
  wrap('modules:slidesOp', (core, p) => core.slidesOp(p, coreDeps()))
  // M4c（P1）：学术研究（设计/文献工作台/撤稿/引用风格）、论文写作（论证/谬误/写作/rubric/批注/相似度/AI 味/润色）
  wrap('modules:researchOp', (core, p) => core.researchOp(p, coreDeps()))
  wrap('modules:paperOp', (core, p) => core.paperOp(p, coreDeps()))
}

module.exports = { registerModulesIpc }
