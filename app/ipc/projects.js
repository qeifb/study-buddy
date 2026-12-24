'use strict'

// 学习项目 IPC（M1 / 计划 1.1）：projects:* + projects:event
function registerProjectsIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerProjectsIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('projects', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('projects:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getCore = () => {
    try { return deps.projects || require('../core/projects') } catch { return null }
  }
  const coreDeps = () => ({
    dataDir: deps.dataDir,
    projectsRoot: deps.projectsRoot,
    exportsDir: deps.exportsDir,
    logsDir: deps.logsDir,
  })
  const emit = (action, projectId) => broadcast({ type: 'projects:changed', action, projectId: projectId || '', at: Date.now() })
  const missing = () => ({ ok: false, error: 'projects-core-missing', message: '项目服务未就绪' })

  ipcMain.handle('projects:list', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ...missing(), projects: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const projects = core.listProjects({ includeArchived: Boolean(p.includeArchived) }, coreDeps())
      return { ok: true, projects }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), projects: [] }
    }
  })

  ipcMain.handle('projects:get', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return core.getProject(String(p.id || ''), coreDeps())
  })

  ipcMain.handle('projects:create', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.createProject(p, coreDeps())
    if (r && r.ok) {
      log(`create id=${r.project.id} name=${r.project.name}`)
      emit('create', r.project.id)
    }
    return r
  })

  ipcMain.handle('projects:update', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.updateProject(String(p.id || ''), p.patch && typeof p.patch === 'object' ? p.patch : p, coreDeps())
    if (r && r.ok) emit('update', r.project.id)
    return r
  })

  ipcMain.handle('projects:archive', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.archiveProject(String(p.id || ''), p.archived, coreDeps())
    if (r && r.ok) emit('archive', r.project.id)
    return r
  })

  ipcMain.handle('projects:remove', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.removeProject(String(p.id || ''), coreDeps())
    if (r && r.ok) {
      // Bug6：删除项目时，归属于该项目的对话回到默认视图（不删除对话）
      let detached = 0
      try {
        const st = require('../core/store').store
        if (st && typeof st.detachProjectChats === 'function') detached = st.detachProjectChats(String(r.id || p.id || ''))
      } catch {}
      r.detachedChats = detached
      log(`remove id=${r.id} detachedChats=${detached}`)
      emit('remove', r.id)
    }
    return r
  })

  ipcMain.handle('projects:duplicate', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.duplicateProject(String(p.id || ''), { name: p.name }, coreDeps())
    if (r && r.ok) emit('duplicate', r.project.id)
    return r
  })

  ipcMain.handle('projects:export', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = await core.exportProject(String(p.id || ''), coreDeps())
    if (r && r.ok) log(`export id=${p.id} bytes=${r.bytes}`)
    return r
  })

  ipcMain.handle('projects:import', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    let input = p.path ? String(p.path) : ''
    if (!input && p.base64) {
      try { input = Buffer.from(String(p.base64), 'base64') } catch { input = '' }
    }
    const r = await core.importProject(input, { name: p.name }, coreDeps())
    if (r && r.ok) {
      log(`import id=${r.project.id} files=${r.importedFiles}`)
      emit('import', r.project.id)
    }
    return r
  })

  ipcMain.handle('projects:attachSource', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.attachSource(String(p.id || ''), String(p.sourceId || ''), coreDeps())
    if (r && r.ok) emit('attachSource', r.project.id)
    return r
  })

  ipcMain.handle('projects:detachSource', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.detachSource(String(p.id || ''), String(p.sourceId || ''), coreDeps())
    if (r && r.ok) emit('detachSource', r.project.id)
    return r
  })

  ipcMain.handle('projects:addArtifact', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.addArtifact(String(p.id || ''), p.artifact || p, coreDeps())
    if (r && r.ok) emit('addArtifact', r.project.id)
    return r
  })

  ipcMain.handle('projects:removeArtifact', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.removeArtifact(String(p.id || ''), String(p.artifactId || ''), coreDeps())
    if (r && r.ok) emit('removeArtifact', r.project.id)
    return r
  })

  ipcMain.handle('projects:addNote', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.addNote(String(p.id || ''), p.text, coreDeps())
    if (r && r.ok) emit('addNote', r.project.id)
    return r
  })

  ipcMain.handle('projects:updateNote', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.updateNote(String(p.id || ''), String(p.noteId || ''), p.text, coreDeps())
    if (r && r.ok) emit('updateNote', r.project.id)
    return r
  })

  ipcMain.handle('projects:removeNote', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = core.removeNote(String(p.id || ''), String(p.noteId || ''), coreDeps())
    if (r && r.ok) emit('removeNote', r.project.id)
    return r
  })

  ipcMain.handle('projects:revealLegacy', async (_e, payload) => {
    const core = getCore()
    if (!core) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const path = require('node:path')
      const fs = require('node:fs')
      const pr = core.getProject(String(p.id || ''), coreDeps())
      if (!pr || !pr.ok) return { ok: false, error: 'not-found', message: '项目不存在' }
      const artifact = (pr.project.artifacts || []).find((a) => a.artifactId === String(p.artifactId || ''))
      if (!artifact || !artifact.legacyPath) return { ok: false, error: 'not-legacy', message: '该产物不是旧产物登记' }
      const lp = core.sanitizeLegacyPath(artifact.legacyPath)
      if (!lp || !/^(exports|outlines|summaries|advices)\//i.test(lp)) return { ok: false, error: 'invalid-legacy-path', message: '旧产物路径不在允许的旧目录内' }
      const base = path.resolve(core.dataDir(coreDeps()))
      const abs = path.resolve(base, lp)
      const rel = path.relative(base, abs)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'invalid-legacy-path', message: '旧产物路径越界' }
      let st = null
      try { st = fs.statSync(abs) } catch {}
      if (!st || !st.isFile()) return { ok: false, error: 'not-found', message: '原文件已不存在（可能已被移动或删除）' }
      const shell = deps.shell || require('electron').shell
      shell.showItemInFolder(abs)
      log(`revealLegacy id=${p.id} artifactId=${p.artifactId} path=${lp}`)
      return { ok: true, legacyPath: lp }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), message: '无法定位旧产物文件' }
    }
  })

  ipcMain.handle('projects:legacy', async (_e, payload) => {
    const core = getCore()
    if (!core) return { ...missing(), items: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      return core.legacyIndex({ force: Boolean(p.force) }, coreDeps())
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), items: [] }
    }
  })
}

module.exports = { registerProjectsIpc }
