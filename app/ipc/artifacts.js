'use strict'

// 结构化产物 IPC（M2a / 计划 1.4）：artifacts:* + artifacts:event
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')

function registerArtifactsIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerArtifactsIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('artifacts', text) } catch {}
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('artifacts:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const emit = (action, projectId, artifactId, version) => broadcast({ type: 'artifacts:changed', action, projectId: projectId || '', artifactId: artifactId || '', version: version || 0, at: Date.now() })
  const getStore = () => {
    try { return require('../core/artifacts/store') } catch { return null }
  }
  const getOps = () => {
    try { return require('../core/artifacts/ops') } catch { return null }
  }
  const getSchema = () => {
    try { return require('../core/artifacts/schema') } catch { return null }
  }
  const coreDeps = () => {
    const dataDir = deps.dataDir || paths.getDataDir()
    return {
      dataDir,
      projectsRoot: deps.projectsRoot,
      exportsDir: deps.exportsDir || path.join(dataDir, 'exports'),
      logsDir: deps.logsDir || path.join(dataDir, 'log'),
      sourcesRoot: deps.sourcesRoot,
    }
  }
  const missing = () => ({ ok: false, error: 'artifacts-core-missing', message: '产物服务未就绪' })

  // 读取最新版本 → 应用修改 → 保存新版本（支持同步/异步操作）
  async function mutate(projectId, artifactId, opts, fn) {
    const store = getStore()
    if (!store) return missing()
    const cur = store.getArtifact(projectId, artifactId, 0, coreDeps())
    if (!cur.ok) return cur
    const artifact = cur.artifact
    const res = await fn(artifact)
    if (res && res.ok === false) return res
    const saved = store.saveVersion(projectId, artifact, { reason: (opts && opts.reason) || 'edit', editor: (opts && opts.editor) || 'user', parentVersion: cur.meta.latestVersion, note: (opts && opts.note) || '' }, coreDeps())
    if (!saved.ok) return saved
    emit((opts && opts.action) || 'edit', projectId, artifactId, saved.version)
    // Bug26：以 store 同一路径规则回读最新 storage，随响应返回，避免前端仍指向旧版文件
    let storage = null
    try {
      const latest = store.getArtifact(projectId, artifactId, saved.version, coreDeps())
      if (latest && latest.ok && latest.storage) storage = latest.storage
    } catch {}
    return { ...res, ok: true, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions, ...(storage ? { storage } : {}) }
  }

  ipcMain.handle('artifacts:create', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = store.createArtifact(String(p.projectId || ''), p, coreDeps())
    if (r && r.ok) {
      log(`create project=${p.projectId} artifact=${r.artifactId} module=${p.module || ''}`)
      emit('create', p.projectId, r.artifactId, r.version)
    }
    return r
  })

  ipcMain.handle('artifacts:get', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return store.getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, coreDeps())
  })

  ipcMain.handle('artifacts:reveal', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const r = store.getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, coreDeps())
      if (!r || !r.ok) return r || { ok: false, error: 'not-found', message: '产物不存在' }
      const file = r.storage && r.storage.versionFile
      if (!file) return { ok: false, error: 'no-storage', message: '没有可定位的产物文件' }
      if (!fs.existsSync(file)) return { ok: false, error: 'not-found', message: '产物文件不存在（可能已被移动或删除）' }
      const shell = deps.shell || require('electron').shell
      shell.showItemInFolder(file)
      log(`reveal project=${p.projectId} artifact=${p.artifactId} v=${r.storage.version}`)
      return { ok: true, versionFile: file, relativeFile: r.storage.relativeFile }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), message: '无法定位产物文件' }
    }
  })

  ipcMain.handle('artifacts:revealExport', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    try {
      const raw = String(p.file || '').trim()
      if (!raw) return { ok: false, error: 'file-required', message: '缺少导出文件路径' }
      const expDir = path.resolve(coreDeps().exportsDir)
      const abs = path.resolve(raw)
      const rel = path.relative(expDir, abs)
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'invalid-path', message: '只能定位导出目录内的文件' }
      let st = null
      try { st = fs.statSync(abs) } catch {}
      if (!st || !st.isFile()) return { ok: false, error: 'not-found', message: '导出文件已不存在（可能已被移动或删除）' }
      const shell = deps.shell || require('electron').shell
      shell.showItemInFolder(abs)
      return { ok: true, file: abs }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), message: '无法定位导出文件' }
    }
  })

  ipcMain.handle('artifacts:list', async (_e, payload) => {
    const store = getStore()
    if (!store) return { ...missing(), artifacts: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    return store.listArtifacts(String(p.projectId || ''), coreDeps())
  })

  ipcMain.handle('artifacts:versions', async (_e, payload) => {
    const store = getStore()
    if (!store) return { ...missing(), versions: [] }
    const p = payload && typeof payload === 'object' ? payload : {}
    return store.listVersions(String(p.projectId || ''), String(p.artifactId || ''), coreDeps())
  })

  ipcMain.handle('artifacts:saveBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'saveBlock', note: p.note || '' }, (artifact) => ops.saveBlock(artifact.doc, String(p.blockId || ''), p.patch || {}))
  })

  ipcMain.handle('artifacts:addBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'addBlock' }, (artifact) => ops.addBlock(artifact.doc, p.block || p))
  })

  ipcMain.handle('artifacts:removeBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'removeBlock' }, (artifact) => ops.removeBlock(artifact.doc, String(p.blockId || '')))
  })

  ipcMain.handle('artifacts:moveBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'moveBlock' }, (artifact) => ops.moveBlock(artifact.doc, String(p.blockId || ''), p.dir === 'up' ? 'up' : 'down'))
  })

  ipcMain.handle('artifacts:lockBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'lockBlock' }, (artifact) => ops.lockBlock(artifact.doc, String(p.blockId || ''), p.locked))
  })

  ipcMain.handle('artifacts:comment', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'edit', editor: 'user', action: 'comment' }, (artifact) => ops.addComment(artifact.doc, String(p.blockId || ''), p.text, p.author))
  })

  ipcMain.handle('artifacts:rewriteBlock', async (_e, payload) => {
    const ops = getOps()
    if (!ops) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const instruction = String(p.instruction || '润色并保持原意')
    let result = null
    const r = await mutate(String(p.projectId || ''), String(p.artifactId || ''), { reason: 'rewrite', editor: 'ai-rewrite', action: 'rewriteBlock' }, (artifact) => {
      const fn = async (input) => {
        if (typeof deps.rewrite === 'function') return deps.rewrite(input)
        const chat = typeof deps.chat === 'function' ? deps.chat : null
        if (!chat) throw new Error('AI 服务未连接')
        const resp = await chat({
          messages: [
            { role: 'system', content: '你是严谨的写作助手。只返回改写后的正文，不要解释，不要使用 Markdown 代码围栏。' },
            { role: 'user', content: `请按以下要求改写下面这段内容。\n要求：${instruction}\n原文：\n${input.text}` },
          ],
          maxTokens: 3200,
          tokenKind: 'expert',
          skipPersona: true,
          enableSearch: false,
        })
        if (!resp || resp.ok === false || resp.aborted === true) throw new Error((resp && (resp.error || resp.message)) || (resp && resp.aborted ? '用户已停止生成' : 'AI 改写失败'))
        const raw = resp.reply !== undefined ? resp.reply : (resp.content !== undefined ? resp.content : resp.text)
        const out = String(raw === undefined || raw === null ? '' : raw).replace(/^```[a-zA-Z]*\s*/m, '').replace(/\s*```$/m, '').trim()
        if (!out) throw new Error('AI 改写返回空内容')
        return out
      }
      result = { ops: ops, artifact }
      return ops.rewriteBlock(artifact.doc, String(p.blockId || ''), { instruction }, fn)
    })
    if (r && r.ok) log(`rewriteBlock project=${p.projectId} artifact=${p.artifactId} block=${p.blockId} changed=${r.changed !== false}`)
    return r
  })

  ipcMain.handle('artifacts:diff', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    return store.diffVersions(String(p.projectId || ''), String(p.artifactId || ''), p.fromVersion, p.toVersion, coreDeps())
  })

  ipcMain.handle('artifacts:rollback', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = store.rollback(String(p.projectId || ''), String(p.artifactId || ''), p.toVersion, coreDeps())
    if (r && r.ok) {
      log(`rollback project=${p.projectId} artifact=${p.artifactId} to=v${p.toVersion} new=v${r.version}`)
      emit('rollback', p.projectId, p.artifactId, r.version)
    }
    return r
  })

  ipcMain.handle('artifacts:saveAsNew', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const r = store.saveAsNew(String(p.projectId || ''), String(p.artifactId || ''), p.version, p.title, coreDeps())
    if (r && r.ok) emit('saveAsNew', p.projectId, r.artifactId, r.version)
    return r
  })

  ipcMain.handle('artifacts:renderPreview', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const got = store.getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, coreDeps())
    if (!got.ok) return got
    const format = String(p.format || 'html').toLowerCase()
    const version = typeof store.resolveVersion === 'function' ? store.resolveVersion(got, p.version) : (Number(got.meta.latestVersion) || 0)
    try {
      if (format === 'md' || format === 'markdown') {
        const { renderArtifactMd } = require('../core/artifacts/render-md')
        return { ok: true, format: 'md', content: renderArtifactMd(got.artifact), version }
      }
      const { renderArtifactHtml } = require('../core/artifacts/render-html')
      return { ok: true, format: 'html', content: renderArtifactHtml(got.artifact), version }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })

  ipcMain.handle('artifacts:aiRevise', async (_e, payload) => {
    try {
      const mod = require('../core/artifacts/ai-revise')
      const p = payload && typeof payload === 'object' ? payload : {}
      const runDeps = Object.assign({}, coreDeps(), {
        chat: typeof deps.chat === 'function' ? deps.chat : undefined,
        readSettings: typeof deps.readSettings === 'function' ? deps.readSettings : undefined,
        hasKey: typeof deps.hasKey === 'function' ? deps.hasKey : undefined,
      })
      const r = await mod.aiRevise(p, runDeps)
      if (r && r.ok && r.changed) {
        log(`aiRevise project=${p.projectId} artifact=${p.artifactId} from=v${r.fromVersion} to=v${r.version}`)
        emit('ai-revise', p.projectId, p.artifactId, r.version)
      } else if (r && !r.ok) {
        log(`aiRevise失败 project=${p.projectId} artifact=${p.artifactId} code=${r.error || ''}${r.rawSaved ? ' raw=已落盘' : ''}`)
      }
      return r
    } catch (e) {
      return { ok: false, error: 'exception', message: 'AI 修改失败：' + String((e && e.message) || e) }
    }
  })

  ipcMain.handle('artifacts:export', async (_e, payload) => {
    const store = getStore()
    if (!store) return missing()
    const p = payload && typeof payload === 'object' ? payload : {}
    const projectId = String(p.projectId || '')
    const artifactId = String(p.artifactId || '')
    const got = store.getArtifact(projectId, artifactId, p.version, coreDeps())
    if (!got.ok) return got
    const format = String(p.format || 'html').toLowerCase()
    const schema = getSchema()
    const version = typeof store.resolveVersion === 'function' ? store.resolveVersion(got, p.version) : (Number(got.meta.latestVersion) || 0)
    try {
      const { renderArtifactHtml, appVersion } = require('../core/artifacts/render-html')
      const { renderArtifactMd } = require('../core/artifacts/render-md')
      let content = ''
      let ext = 'html'
      let metaVerified = false
      if (format === 'md' || format === 'markdown') {
        content = renderArtifactMd(got.artifact)
        ext = 'md'
        metaVerified = /^ai-generated: true$/m.test(content) && /^ai-tool: "StudyBuddy"$/m.test(content)
      } else if (format === 'html') {
        content = renderArtifactHtml(got.artifact)
        ext = 'html'
        metaVerified = /<meta name="ai-generated" content="true">/.test(content) && /<meta name="ai-tool" content="StudyBuddy">/.test(content) && !/<script/i.test(content)
      } else {
        return { ok: false, error: 'format-not-supported', message: `当前版本暂不支持导出 ${format}（M2b 接入导出中心）` }
      }
      const outDir = coreDeps().exportsDir
      fs.mkdirSync(outDir, { recursive: true })
      const { exportFileName } = require('../core/exports')
      const file = path.join(outDir, exportFileName(got.artifact, version, ext === 'md' ? 'md' : 'html'))
      const tmp = `${file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, content, 'utf8')
      try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
      log(`export project=${projectId} artifact=${artifactId} format=${ext} bytes=${Buffer.byteLength(content)} metaVerified=${metaVerified}`)
      return {
        ok: true,
        format: ext,
        file,
        bytes: Buffer.byteLength(content),
        aiLabeled: true,
        metaVerified,
        aiLabel: (got.artifact.meta && got.artifact.meta.aiLabel) || (schema ? schema.AI_LABEL : ''),
        version,
        appVersion: appVersion(),
      }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) }
    }
  })
}

module.exports = { registerArtifactsIpc }
