'use strict'

// B02 chat / ai IPC（§3.2）：
// chats:list/get/create/rename/delete/append/markCapture/replaceMessages/saveImage/readImage
// app:setActiveChat / tokens:today / ai:abort / ai:chat
// ai:event 为主进程 → 渲染层的推送事件（由 ai.chat 的 emit 发送，不是 handle）

function registerChatIpc({ ipcMain, store, ai, tokenStats, appendAppLog, getWindow }) {
  let activeChatId = ''

  const log = (moduleName, text) => {
    if (typeof appendAppLog !== 'function') return
    try { appendAppLog(moduleName, text) } catch {}
  }
  const asObject = (payload) => (payload && typeof payload === 'object' ? payload : {})
  const errText = (err) => (err && err.message ? err.message : String(err))
  const normalizeProjectId = (v) => (v === undefined || v === null || v === '' ? null : String(v))
  const checkProject = (projectId) => {
    let core = null
    try { core = require('../core/projects') } catch { core = null }
    if (!core || typeof core.getProject !== 'function') return { ok: false, error: 'projects-core-missing', message: '项目服务未就绪' }
    const r = core.getProject(String(projectId || ''), {})
    if (!r || !r.ok) return { ok: false, error: 'project-not-found', message: '目标项目不存在' }
    if (r.project && r.project.archived) return { ok: false, error: 'project-archived', message: '项目已归档，不能再新建或移入对话' }
    return { ok: true, project: r.project }
  }
  const isStreaming = (id) => {
    try { return Boolean(ai && ai.AI_ABORTS && typeof ai.AI_ABORTS.has === 'function' && ai.AI_ABORTS.has(String(id))) } catch { return false }
  }

  ipcMain.handle('chats:list', () => {
    try {
      const list = store.listChats()
      const info = typeof store.getCorruptInfo === 'function' ? store.getCorruptInfo() : null
      if (info) {
        const msg = `会话文件损坏，已备份为 ${info.backup}`
        log('chats', msg)
        throw new Error(msg)
      }
      return list
    } catch (err) {
      log('chats', `读取会话列表失败：${errText(err)}`)
      throw err
    }
  })

  ipcMain.handle('chats:get', (_event, payload) => {
    const p = asObject(payload)
    return store.getChat(p.id)
  })

  ipcMain.handle('chats:create', (_event, payload) => {
    const p = asObject(payload)
    const projectId = normalizeProjectId(p.projectId)
    if (projectId) {
      const chk = checkProject(projectId)
      if (!chk.ok) return chk
    }
    return store.createChat({ title: p.title, projectId })
  })

  ipcMain.handle('chats:setProject', (_event, payload) => {
    const p = asObject(payload)
    const id = String(p.id || '')
    if (!id) return { ok: false, error: 'id-required', message: '缺少对话 ID' }
    const chat = store.getChat(id)
    if (!chat) return { ok: false, error: 'not-found', message: '对话不存在' }
    if (isStreaming(id)) return { ok: false, error: 'streaming', message: '该对话正在生成回答，请先停止或等待完成' }
    const projectId = normalizeProjectId(p.projectId)
    if (projectId) {
      const chk = checkProject(projectId)
      if (!chk.ok) return chk
    }
    const updated = store.setChatProject({ id, projectId })
    if (!updated) return { ok: false, error: 'not-found', message: '对话不存在' }
    const summary = store.listChats().find((c) => c.id === id) || { id, projectId }
    log('chats', `setProject id=${id} projectId=${projectId || 'null'}`)
    return { ok: true, chat: summary, projectId }
  })

  ipcMain.handle('chats:rename', (_event, payload) => {
    const p = asObject(payload)
    return store.renameChat({ id: p.id, title: p.title })
  })

  ipcMain.handle('chats:delete', (_event, payload) => {
    const p = asObject(payload)
    const id = String(p.id || '')
    if (isStreaming(id)) return { ok: false, error: 'streaming', message: '该对话正在生成回答，请先停止或等待完成' }
    return store.deleteChat({ id: p.id })
  })

  ipcMain.handle('chats:append', (_event, payload) => {
    const p = asObject(payload)
    return store.appendMessage({ id: p.id, message: p.message })
  })

  ipcMain.handle('chats:markCapture', (_event, payload) => {
    const p = asObject(payload)
    return store.markCapture({ id: p.id, lesson: p.lesson })
  })

  ipcMain.handle('chats:replaceMessages', (_event, payload) => {
    const p = asObject(payload)
    return store.replaceMessages({ id: p.id, messages: p.messages, touch: Boolean(p.touch) })
  })

  ipcMain.handle('chats:saveImage', (_event, payload) => store.saveImage(asObject(payload)))

  ipcMain.handle('chats:readImage', (_event, payload) => store.readImage(asObject(payload)))

  ipcMain.handle('app:setActiveChat', (_event, payload) => {
    const p = asObject(payload)
    activeChatId = p.chatId === undefined || p.chatId === null ? '' : String(p.chatId)
    return { ok: true, chatId: activeChatId }
  })

  ipcMain.handle('tokens:today', () => {
    try {
      return tokenStats.read()
    } catch (err) {
      return { ok: false, error: errText(err) }
    }
  })

  ipcMain.handle('ai:abort', (_event, payload) => {
    const p = asObject(payload)
    return ai.abortAiChat(p.chatId || '')
  })

  ipcMain.handle('ai:chat', async (_event, payload) => {
    const p = asObject(payload)
    const emit = (event) => {
      let win = null
      try { win = typeof getWindow === 'function' ? getWindow() : null } catch {}
      if (!win || win.isDestroyed()) return
      // 014 §3.2.4：事件可带 chatId，供渲染层过滤并发流；已有 chatId 时不覆盖
      const payload = event && typeof event === 'object' && p.chatId && event.chatId === undefined
        ? { ...event, chatId: p.chatId }
        : event
      try { win.webContents.send('ai:event', payload) } catch {}
    }
    try {
      return await ai.chat(p, { emit })
    } catch (err) {
      log('ai:chat', `异常：${errText(err)}`)
      return { ok: false, error: errText(err) }
    }
  })

  // 暴露当前会话 id 读取器：供主进程 web-ask 写回当前会话（不改变任何既有 IPC 行为）
  return {
    getActiveChatId: () => activeChatId,
  }
}

module.exports = { registerChatIpc }
