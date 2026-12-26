'use strict'

// 本地媒体转写 IPC（原版 main.js:5920-6312）：
// media:pick / probe / transcribe / transcribeBatch / cancel / current + media:event
// 实际转写由 core/media.js（B06）提供；批量调度由 core/media-batch.js 提供。
const fs = require('node:fs')
const path = require('node:path')
const transcodeQueue = require('../core/transcode-queue')
let PipelineManager = null
try { PipelineManager = require('../core/pipeline-manager').PipelineManager } catch { PipelineManager = null }

function registerMediaIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerMediaIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('media', text) } catch {}
  }
  const coreMedia = () => {
    try { return deps.media || require('../core/media') } catch { return null }
  }
  const coreBatch = () => {
    try { return deps.mediaBatch || require('../core/media-batch') } catch { return null }
  }
  const broadcast = (payload) => {
    try {
      if (typeof deps.broadcastEvent === 'function') deps.broadcastEvent(payload)
      else if (deps.BrowserWindow && typeof deps.BrowserWindow.getAllWindows === 'function') {
        for (const w of deps.BrowserWindow.getAllWindows()) {
          try { w.webContents.send('media:event', payload) } catch {}
        }
      }
    } catch {}
  }
  const getDialog = () => {
    try {
      if (deps.dialog) return deps.dialog
      const e = require('electron')
      return e && e.dialog ? e.dialog : null
    } catch { return null }
  }
  const getWin = () => {
    try { return typeof deps.getWindow === 'function' ? deps.getWindow() : null } catch { return null }
  }

  let mediaJob = null // { abort, file }
  let mediaJobSnapshot = null
  const isBusy = () => Boolean(mediaJob) || transcodeQueue.isBusy()

  const publicResult = (r) => {
    if (!r || typeof r !== 'object') return r
    const out = {}
    for (const k of Object.keys(r)) if (typeof r[k] !== 'function') out[k] = r[k]
    return out
  }

  async function transcribeCore(file, ctl, opts = {}) {
    const m = coreMedia()
    if (!m || typeof m.transcribeMedia !== 'function') {
      return { ok: false, error: 'media-core-missing', detail: 'core/media.js 缺少 transcribeMedia（B06）', file }
    }
    const tag = opts.tag || ''
    const signal = (opts && opts.signal) || (ctl && ctl.signal) || undefined
    const srcLabel = opts.source || 'local'
    const titleLabel = String(opts.title || path.basename(String(file || '')) || '').slice(0, 160)
    broadcast({ type: 'stage', stage: 'start', text: `开始转写${tag}：${path.basename(String(file || ''))}`, title: titleLabel, source: srcLabel })
    try {
      const r = await m.transcribeMedia(file, {
        title: opts.title,
        url: opts.url,
        signal,
        onProgress: (stage, text) => {
          broadcast({ type: 'stage', stage: String(stage || 'transcribe'), text: String(text || ''), title: titleLabel, source: srcLabel })
        },
      })
      const out = publicResult(r) || { ok: false, error: 'no-result', file }
      if (out.ok) {
        out.mediaPath = file
        out.frameMediaPath = file
        broadcast({ type: 'stage', stage: 'save', text: `转写稿已保存：${out.file || ''}（${out.segments || 0} 段）`, title: String(out.title || titleLabel), source: srcLabel })
        log(`转写完成 ${out.file || ''} 段数=${out.segments || 0}`)
      } else {
        log(`转写失败 ${out.error || 'unknown'} file=${file}`)
      }
      return out
    } catch (err) {
      const msg = String((err && err.message) || err)
      log(`转写异常 ${msg}`)
      return { ok: false, error: msg, file }
    }
  }

  // 视频文件才装配 vframe.frameDescFn（音频跳过，避免无谓抽帧）；供 verifyAndRepairLog 消费
  function makeFrameDescFnFor(file, opts = {}) {
    try {
      const m = coreMedia()
      const isVideo = m && typeof m.isVideoFile === 'function' ? Boolean(m.isVideoFile(file)) : true
      if (!isVideo) return undefined
      const vf = require('../core/vframe')
      if (!vf || typeof vf.makeFrameDescFn !== 'function') return undefined
      const videoPath = opts.frameMediaPath || opts.mediaPath || file
      return vf.makeFrameDescFn({ videoPath, chat: deps.chat })
    } catch {
      return undefined
    }
  }

  async function proofreadCore(file, prepared, ctl, opts = {}) {
    // 校对/修正核心由 B15 core/proofread.js 提供：走 verifyAndRepairLog 完整编排
    // （摘要/实体/核对/应用修正/Total 索引/画面理解），不再调用只做实体核对的 verifyAndFix。
    const prep = prepared && typeof prepared === 'object' ? prepared : { ok: false, error: 'no-prepared', file }
    if (!prep.ok) return prep
    // 第104轮补充：把取消信号注入 proofread 的每次 chat 调用，用户点取消后立即中止在途 AI 请求（不再等模型返回）
    const sig = (opts && opts.signal) || (ctl && ctl.signal) || undefined
    const baseChat = typeof deps.chat === 'function' ? deps.chat : null
    const chatForProofread = baseChat ? (payload) => {
      try {
        if (payload && typeof payload === 'object' && sig && !payload.signal) return baseChat(Object.assign({}, payload, { signal: sig }))
      } catch {}
      return baseChat(payload)
    } : undefined
    try {
      const pf = require('../core/proofread')
      if (pf && typeof pf.verifyAndRepairLog === 'function') {
        const logPath = prep.file || ''
        const segments = Array.isArray(prep.segmentList) ? prep.segmentList : []
        const r = await pf.verifyAndRepairLog({
          chat: chatForProofread || deps.chat,
          segments,
          title: prep.title || path.basename(String(file || '')),
          logPath,
          onStage: (stage, text) => broadcast({ type: 'stage', stage: String(stage || 'proofread'), text: String(text || '') }),
          frameDescFn: typeof opts.frameDescFn === 'function' ? opts.frameDescFn : undefined,
          signal: sig,
        })
        if (r && typeof r === 'object') {
          const proofread = publicResult(r)
          const ok = r.ok !== false
          const fatal = r.fatal === true || r.error === 'vision-thinking-budget-exhausted'
          return {
            ...prep, ...proofread, ok,
            proofread,
            ...(fatal ? { fatal: true, paused: true, error: 'vision-thinking-budget-exhausted', errorMessage: String(r.errorMessage || r.message || '') } : {}),
            ...(ok ? {} : { proofreadError: String(r.errorMessage || r.message || r.error || 'proofread-failed').slice(0, 400) }),
          }
        }
      }
    } catch (err) {
      const msg = String((err && err.message) || err)
      log(`校对异常 ${msg.slice(0, 160)}`)
      return { ...prep, ok: true, proofread: null, proofreadError: msg.slice(0, 240) }
    }
    return { ...prep, ok: true, proofread: null, proofreadError: 'proofread-unavailable' }
  }

  ipcMain.handle('media:pick', async () => {
    try {
      const dialog = getDialog()
      if (!dialog || typeof dialog.showOpenDialog !== 'function') return { ok: false, error: 'dialog-unavailable' }
      const m = coreMedia()
      const exts = m && m.MEDIA_EXTS ? Array.from(m.MEDIA_EXTS).map((e) => String(e).replace(/^\./, '')) : ['mp4', 'mkv', 'mov', 'mp3', 'wav', 'm4a']
      const options = {
        title: '选择要转写的视频或音频（可多选）',
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: '媒体文件', extensions: exts },
          { name: '所有文件', extensions: ['*'] },
        ],
      }
      const win = getWin()
      const canParent = win && !(typeof win.isDestroyed === 'function' && win.isDestroyed())
      const r = canParent ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
      if (!r || r.canceled || !Array.isArray(r.filePaths) || !r.filePaths.length) return { ok: false, error: 'canceled' }
      return { ok: true, file: r.filePaths[0], files: r.filePaths.slice() }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('media:probe', async (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const file = p.file
      if (!file) return { ok: false, error: 'no-file' }
      if (!fs.existsSync(file)) return { ok: false, error: 'file-not-found' }
      const m = coreMedia()
      if (!m || typeof m.isMediaFile !== 'function' || !m.isMediaFile(file)) return { ok: false, error: 'unsupported-format' }
      const st = fs.statSync(file)
      return { ok: true, file, name: path.basename(file), size: st.size, ext: path.extname(file).toLowerCase() }
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('media:transcribe', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const file = p.file
    if (!file) return { ok: false, error: 'no-file' }
    if (!fs.existsSync(String(file))) return { ok: false, error: 'file-not-found', file }
    const jobId = 'media-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    const enq = transcodeQueue.enqueue(jobId, () => startSingleJob(jobId, file, p))
    if (enq.queued) {
      log(`转写任务入队 jobId=${jobId} position=${enq.position} file=${path.basename(String(file))}`)
      broadcast({ type: 'stage', stage: 'queued', text: `排队中（第 ${enq.position} 位）：${path.basename(String(file))}`, jobId })
    }
    return {
      ok: true, started: true, jobId, kind: 'media', file, name: path.basename(String(file)),
      ...(enq.queued ? { queued: true, position: enq.position } : {}),
    }
  })

  function startSingleJob(jobId, file, p) {
    try {
      const ctl = new AbortController()
      mediaJob = { abort: ctl, file, jobId }
      mediaJobSnapshot = { jobId, kind: 'media', files: [file], total: 1, index: 1, doneCount: 0, steps: [], startedAt: Date.now(), batch: false }
      log(`开始转写 jobId=${jobId} file=${path.basename(String(file))} size=${(fs.existsSync(file) ? fs.statSync(file).size : 0)}`)
      broadcast({ type: 'start', jobId, file, name: path.basename(String(file)), title: String((p && p.title) || path.basename(String(file)) || '本地媒体').slice(0, 160), source: 'local' })
      // 立即返回启动确认，真正转写 + AI 修正放后台；结果由 media:event done/fail 推送
      void (async () => {
        let out = { ok: false, error: 'no-result', file }
        try {
          const r = await transcribeCore(file, ctl, { title: p.title, url: p.url })
          out = publicResult(r) || out
          if (out && out.ok) {
            const pf = await proofreadCore(file, out, ctl, { frameDescFn: makeFrameDescFnFor(file), signal: ctl.signal })
            if (pf && pf.canceled) {
              out = { ...out, ok: false, error: 'canceled', detail: '用户取消（已保存转写原稿，未完成 AI 修正）', canceled: true, proofread: null }
            } else if (pf && pf.ok) {
              out = { ...out, ...pf, ok: true, proofread: pf.proofread || null, ...(pf.proofreadError ? { proofreadError: pf.proofreadError } : {}) }
            } else if (pf && (pf.fatal || pf.paused || pf.error === 'vision-thinking-budget-exhausted')) {
              // §16：逐帧识图思考预算耗尽 → 任务标记失败/已暂停（释放锁、不再继续后续阶段）
              const emsg = String(pf.errorMessage || pf.proofreadError || '画面识别思考预算耗尽，已暂停任务。请提高预算或更换识图模型后重试')
              out = {
                ...out,
                ok: false, paused: true, fatal: true,
                error: 'vision-thinking-budget-exhausted',
                detail: emsg,
                proofread: null, proofreadError: emsg,
              }
            } else {
              out = { ...out, proofread: null, ...(pf && pf.proofreadError ? { proofreadError: pf.proofreadError } : {}) }
            }
          }
          if (out && out.ok) broadcast({ type: 'done', jobId, result: out })
          else broadcast({ type: 'fail', jobId, result: out })
        } catch (err) {
          out = { ok: false, error: String((err && err.message) || err) }
          broadcast({ type: 'fail', jobId, result: out })
        } finally {
          if (mediaJob && mediaJob.jobId === jobId) mediaJob = null
          if (mediaJobSnapshot && mediaJobSnapshot.jobId === jobId) mediaJobSnapshot = null
          transcodeQueue.finish(jobId)
        }
      })()
    } catch (err) {
      log(`启动转写失败：${String((err && err.message) || err)}`)
      broadcast({ type: 'fail', jobId, result: { ok: false, error: String((err && err.message) || err) } })
      transcodeQueue.finish(jobId)
    }
  }

  ipcMain.handle('media:transcribeBatch', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const list = Array.isArray(p.files) ? p.files.filter((f) => typeof f === 'string' && f) : []
    if (!list.length) return { ok: false, error: 'no-file' }
    const missing = list.filter((f) => !fs.existsSync(f))
    if (missing.length) return { ok: false, error: 'file-not-found', detail: '找不到文件：' + missing.map((f) => path.basename(f)).join('、') }
    if (!PipelineManager) {
      return { ok: false, error: 'pipeline-manager-missing', detail: 'core/pipeline-manager.js 未就绪（B06）' }
    }
    const jobId = 'batch-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    const enq = transcodeQueue.enqueue(jobId, () => startBatchJob(jobId, list, p))
    if (enq.queued) {
      log(`批量转写任务入队 jobId=${jobId} position=${enq.position} count=${list.length}`)
      broadcast({ type: 'stage', stage: 'queued', text: `批量转写排队中（第 ${enq.position} 位，共 ${list.length} 个文件）`, jobId })
    }
    return { ok: true, started: true, jobId, kind: 'batch', files: list.slice(), total: list.length, ...(enq.queued ? { queued: true, position: enq.position } : {}) }
  })

  function startBatchJob(jobId, list, p) {
    try {
    const ctl = new AbortController()
    log(`开始批量转写 count=${list.length} first=${path.basename(String(list[0]))}`)
    const stats = { transcoded: 0, transcodeSettled: 0, proofreadOk: 0, proofreadFailed: 0, proofreadCanceled: 0, canceled: false, skipped: 0, fatalPaused: false, fatalError: '' }
    // v1.17.1：离线模式批量转写不调用 AI（proofreadCore 直接短路），终态与统计不得再声称「AI 修正成功」
    const batchOffline = (() => { try { const s = require('../core/settings'); return String(((s && s.getAll && s.getAll()) || {}).aiMode || '') === 'offline' } catch { return false } })()
    mediaJobSnapshot = {
      files: list.slice(), total: list.length, index: 1, doneCount: 0, steps: [], startedAt: Date.now(), batch: true,
      pipeline: true, pipelineMode: 'three-lane', transcoded: 0, transcriptSettled: 0, proofreadDone: 0,
      proofreadFailed: 0, proofreadCanceled: 0, proofreadPending: 0, transcodeFinished: false, activeProofread: null,
    }
    const syncSnapshot = () => {
      if (!mediaJobSnapshot) return
      try {
        Object.assign(mediaJobSnapshot, {
          doneCount: stats.proofreadOk,
          transcoded: stats.transcoded,
          transcriptSettled: stats.transcodeSettled,
          proofreadDone: stats.proofreadOk,
          proofreadFailed: stats.proofreadFailed,
          proofreadCanceled: stats.proofreadCanceled,
          proofreadPending: Math.max(0, list.length - stats.skipped - stats.proofreadOk - stats.proofreadFailed - stats.proofreadCanceled),
        })
        const rows = []
        const cur = mediaJobSnapshot.current
        if (cur) rows.push({ text: `正在处理第 ${mediaJobSnapshot.index}/${list.length} 个：${cur}`, kind: '', lane: 'transcribe', key: 'batch-head' })
        rows.push({ text: `转码已完成 ${stats.transcoded}/${list.length}`, kind: '', lane: 'transcribe', key: 'batch-queue' })
        rows.push({ text: batchOffline ? `离线模式：仅纯引擎转写，跳过 AI 修正与命名（${list.length} 个文件）` : `AI 修正：已完成 ${stats.proofreadOk}/${list.length} · 失败 ${stats.proofreadFailed} · 未修正 ${stats.proofreadCanceled}`, kind: '', lane: '', key: 'batch-ai' })
        mediaJobSnapshot.steps = rows
      } catch {}
    }
    const pm = new PipelineManager({
      download: async (job) => ({ ok: true, file: job.file }),
      transcribe: async (job, { signal }) => transcribeCore(job.file, ctl, {
        tag: ` [${job.index + 1}/${list.length}]`,
        title: job.title,
        signal,
      }),
      verify: async (job, { signal }) => proofreadCore(job.file, job.transcribed, ctl, {
        tag: ` [${job.index + 1}/${list.length}]`,
        signal,
        frameDescFn: makeFrameDescFnFor(job.file),
      }),
      onEvent: (ev) => {
        try {
          const type = ev && ev.type ? String(ev.type) : ''
          const job = ev && ev.job ? ev.job : null
          if (type === 'skip-duplicate') {
            stats.skipped++
            broadcast({ type: 'stage', stage: 'skip-duplicate', text: `跳过重复任务：${path.basename(String((ev && ev.chapterId) || ''))}` })
            return
          }
          if (type === 'canceled') {
            if (stats.fatalPaused) return // 思考预算耗尽引发的停止：不当作「用户取消」
            stats.canceled = true
            broadcast({ type: 'stage', stage: 'canceled', text: '已请求取消：正在停止当前转写任务并清空排队…' })
            return
          }
          if (!job) return
          // §16：逐帧识图思考预算耗尽 → 立即暂停整批（不自动跳到下一个文件继续循环），释放队列/锁
          if (type === 'job-failed' && /vision-thinking-budget-exhausted|思考预算耗尽|只输出了思考过程/.test(String((ev && ev.error) || ''))) {
            stats.fatalPaused = true
            stats.fatalError = String((ev && ev.error) || 'vision-thinking-budget-exhausted')
            if (String((ev && ev.lane) || '') === 'ai') stats.proofreadFailed++
            const pauseText = `画面识别思考预算耗尽，已暂停批量任务（已尝试第 ${Number(job.index || 0) + 1}/${list.length} 个）：${stats.fatalError}`
            try { broadcast({ type: 'batch', stage: 'frame-fatal', index: Number(job.index || 0) + 1, total: list.length, file: job.file, name: path.basename(String(job.file || '')), lane: 'proofread', error: stats.fatalError }) } catch {}
            try { broadcast({ type: 'stage', stage: 'frame-fatal', text: pauseText }) } catch {}
            try { pm.cancel('vision-thinking-budget-exhausted') } catch {}
          }
          const idx = Number.isInteger(Number(job.index)) ? Number(job.index) + 1 : 1
          const name = path.basename(String(job.file || ''))
          const lane = type.startsWith('download') ? 'download' : (type.startsWith('ai') ? 'proofread' : (type.startsWith('transcode') ? 'transcribe' : ''))
          // 第104轮补充：本地文件批量转码没有「下载」步骤（download lane 只是占位），不广播 download-start/download-done，
          // 避免日志卡出现「下载中/下载成功」误导；改为 local-pick 只更新队头行。
          if (type === 'download-start') {
            if (mediaJobSnapshot) { mediaJobSnapshot.index = idx; mediaJobSnapshot.current = name; syncSnapshot() }
            broadcast({ type: 'batch', stage: 'local-pick', index: idx, total: list.length, file: job.file, name, lane: '' })
            return
          }
          if (type === 'download-done') return
          if (mediaJobSnapshot) {
            if (type === 'transcode-start') {
              mediaJobSnapshot.index = idx
              mediaJobSnapshot.current = name
            }
            if (type === 'ai-start') {
              mediaJobSnapshot.activeProofread = { index: idx, name }
            }
            if (type === 'transcode-done') {
              stats.transcoded++
              stats.transcodeSettled++
            } else if (type === 'job-failed') {
              if (ev.lane === 'transcode' || ev.lane === 'download') stats.transcodeSettled++
              if (ev.lane === 'ai') {
                stats.proofreadFailed++
                mediaJobSnapshot.activeProofread = null
              }
            } else if (type === 'job-canceled') {
              if (ev.lane === 'ai') stats.proofreadCanceled++
            } else if (type === 'ai-done') {
              stats.proofreadOk++
              mediaJobSnapshot.activeProofread = null
            }
            syncSnapshot()
          }
          const safe = {
            type: 'batch', stage: type, index: idx, total: list.length, file: job.file, name, lane,
            ...(ev.error ? { error: String(ev.error) } : {}),
          }
          broadcast(safe)
          broadcast({ type: 'stage', stage: type, text: `${type}${lane ? ' · ' + lane : ''}：${name}${ev.error ? '（' + ev.error + '）' : ''}`, index: idx, total: list.length })
        } catch {}
      },
      aiTimeoutMs: Number(process.env.STUDY_BUDDY_PIPELINE_AI_TIMEOUT_MS) || 15 * 60 * 1000,
    })
    mediaJob = { abort: ctl, file: list[0], pm, jobId }
    if (mediaJobSnapshot) { mediaJobSnapshot.jobId = jobId; mediaJobSnapshot.kind = 'batch' }
    broadcast({ type: 'start', jobId, file: list[0], name: path.basename(String(list[0])), batch: true, total: list.length, title: `批量转写（${list.length} 个文件）`, source: 'batch' })
    // 立即返回启动确认；批量流水线后台运行，完成/失败通过 media:event 推送
    void (async () => {
      let out = { ok: false, error: 'batch-failed' }
      try {
        // 每个文件一个 item；同文件重复项由 PipelineManager 按 chapterId 去重
        const items = list.map((f, i) => ({ chapterId: f, file: f, index: i, total: list.length }))
        await pm.run(items)
        const results = new Array(list.length).fill(null)
        for (const r of (pm.results || [])) {
          const idx = Number(r && r.job && r.job.index)
          if (!Number.isInteger(idx) || idx < 0 || idx >= results.length) continue
          if (r.ok) {
            const res = r.result && typeof r.result === 'object' ? r.result : {}
            results[idx] = { ...res, ok: true, file: res.file || r.job.file, title: res.title || r.job.title || '' }
          } else {
            const src = r.job && r.job.transcribed && typeof r.job.transcribed === 'object' ? r.job.transcribed : {}
            results[idx] = {
              ...src,
              ok: false,
              error: r.error || 'failed',
              file: src.file || r.job.file,
              title: src.title || r.job.title || '',
            }
          }
        }
        const canceled = Boolean(ctl.signal.aborted || stats.canceled)
        for (let i = 0; i < results.length; i++) {
          if (results[i]) continue
          const file = list[i]
          const dup = list.findIndex((f, j) => j < i && f === file) >= 0
          results[i] = canceled
            ? { ok: false, error: 'canceled', detail: '用户取消', file, title: '' }
            : (dup ? { ok: false, error: 'skip-duplicate', duplicate: true, file, title: '' } : { ok: false, error: 'missing-result', file, title: '' })
        }
        const okCount = results.filter((x) => x && x.ok).length
        const saved = results.filter((x) => x && x.file && x.title)
        const terminalText = stats.fatalPaused
          ? `已暂停任务：${stats.fatalError || '画面识别思考预算耗尽'}`
          : (canceled
            ? (saved.length ? `已取消转写任务（已保存 ${saved.length} 篇日志：` + saved.map((x) => `《${x.title}》`).join('、') + '）' : '已取消转写任务')
            : (saved.length
              ? (batchOffline
                ? `已保存 ${saved.length} 篇日志（离线模式：仅纯引擎转写，跳过 AI 修正）：` + saved.map((x) => `《${x.title}》`).join('、')
                : `已保存 ${saved.length} 篇日志（AI 修正成功 ${okCount}/${list.length}）：` + saved.map((x) => `《${x.title}》`).join('、'))
              : `已结束但未生成日志（成功 ${okCount}/${list.length}）`))
        if (mediaJobSnapshot) {
          mediaJobSnapshot.finished = true
          mediaJobSnapshot.transcodeFinished = true
          mediaJobSnapshot.activeProofread = null
          mediaJobSnapshot.terminal = { text: terminalText, canceled: stats.fatalPaused ? false : canceled }
          syncSnapshot()
        }
        broadcast({ type: 'stage', jobId, stage: stats.fatalPaused ? 'frame-fatal' : 'batch-done', text: terminalText })
        if (stats.fatalPaused) {
          out = {
            ok: false,
            paused: true,
            fatal: true,
            error: 'vision-thinking-budget-exhausted',
            detail: stats.fatalError,
            stage: 'frame',
            total: list.length,
            okCount,
            results,
            transcoded: stats.transcoded,
            transcodeSettled: stats.transcodeSettled,
            proofreadOk: stats.proofreadOk,
            proofreadFailed: stats.proofreadFailed,
            proofreadCanceled: stats.proofreadCanceled,
            skippedDuplicates: stats.skipped,
          }
          broadcast({ type: 'fail', jobId, result: out })
        } else {
          out = {
            ok: true,
            offline: batchOffline,
            pipeline: 'three-lane',
            canceled,
            total: list.length,
            okCount,
            results,
            transcoded: stats.transcoded,
            transcodeSettled: stats.transcodeSettled,
            proofreadOk: stats.proofreadOk,
            proofreadFailed: stats.proofreadFailed,
            proofreadCanceled: stats.proofreadCanceled,
            skippedDuplicates: stats.skipped,
          }
          broadcast({ type: 'done', jobId, result: out })
        }
      } catch (err) {
        out = { ok: false, error: String((err && err.message) || err) }
        broadcast({ type: 'fail', jobId, result: out })
      } finally {
        if (mediaJob && mediaJob.jobId === jobId) mediaJob = null
        if (mediaJobSnapshot && mediaJobSnapshot.jobId === jobId && !mediaJobSnapshot.finished) mediaJobSnapshot = null
        transcodeQueue.finish(jobId)
      }
    })()
    } catch (err) {
      log(`启动批量转写失败：${String((err && err.message) || err)}`)
      broadcast({ type: 'fail', jobId, result: { ok: false, error: String((err && err.message) || err) } })
      if (mediaJob && mediaJob.jobId === jobId) mediaJob = null
      transcodeQueue.finish(jobId)
    }
  }

  ipcMain.handle('media:cancel', async () => {
    let acted = false
    let pendingCanceled = 0
    // 第104轮补充：先清空等待队列（包括转码进行中时新加入排队的任务），再真正中止当前任务（子进程与在途 AI 请求）
    try { pendingCanceled = transcodeQueue.cancelAllPending() } catch {}
    if (mediaJob) {
      acted = true
      try { if (mediaJob.pm && typeof mediaJob.pm.cancel === 'function') mediaJob.pm.cancel('用户取消') } catch {}
      try { mediaJob.abort.abort() } catch {}
      broadcast({ type: 'stage', stage: 'canceled', text: '已请求取消：正在停止当前转写任务并清空排队…' })
      log(`用户取消转写（同时移除排队任务 ${pendingCanceled} 个）`)
    } else if (pendingCanceled > 0) {
      acted = true
      log(`用户取消排队中的转写任务 ${pendingCanceled} 个`)
    }
    if (!acted) return { ok: false, error: 'no-job' }
    return { ok: true, pendingCanceled }
  })

  ipcMain.handle('media:current', async () => {
    try {
      const snap = mediaJobSnapshot
      if (snap && snap.finished) mediaJobSnapshot = null
      const queue = { waiting: transcodeQueue.waitingCount(), busy: transcodeQueue.isBusy(), ids: transcodeQueue.queueIds() }
      return { ok: true, job: snap || null, queue }
    } catch {
      return { ok: true, job: null, queue: { waiting: 0, busy: false, ids: [] } }
    }
  })

  return { isBusy, proofreadCore, makeFrameDescFnFor }
}

module.exports = { registerMediaIpc }
