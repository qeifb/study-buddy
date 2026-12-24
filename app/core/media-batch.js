'use strict'

// 本地批量媒体转写：转码通道（串行）→ AI 校对通道（串行），两通道并行。
// 本模块只处理队列/计数/取消/结果槽位，不直接访问 Electron、文件系统或网络。
// hooks: { runTranscribe(job), runProofread(job), onEvent(ev), signal, onState(queue, results) }

function plainResult(r) {
  if (!r || typeof r !== 'object') return {}
  const out = {}
  for (const k of Object.keys(r)) if (typeof r[k] !== 'function') out[k] = r[k]
  return out
}
function basenameOf(p) {
  return String(p || '').split(/[\\/]/).pop() || String(p || '')
}

async function runMediaBatchPipeline(list, hooks = {}) {
  const files = (Array.isArray(list) ? list : []).filter((f) => typeof f === 'string' && f)
  const { runTranscribe, runProofread, onEvent, signal, onState } = hooks
  const total = files.length
  const results = new Array(total).fill(null)
  let transcodeCursor = -1
  let activeTranscode = null
  let transcoded = 0
  let transcodeSettled = 0
  let proofreadOk = 0
  let proofreadFailed = 0
  let proofreadCanceled = 0
  let activeAI = null
  let transcodeFinished = false
  let workerRunning = false
  let canceled = false
  const aiQueue = []

  const isAborted = () => !!(signal && signal.aborted)
  const emit = (ev) => { try { if (onEvent) onEvent(ev) } catch {} }
  const queueSnapshot = () => ({
    mode: 'media-batch',
    download: 0,
    downloading: 0,
    ai: aiQueue.length + (activeAI ? 1 : 0),
    transcode: Math.max(0, total - transcodeSettled),
    done: proofreadOk,
    total,
    index: activeTranscode ? activeTranscode.index : Math.min(total, Math.max(1, transcodeCursor + 2)),
    current: activeTranscode ? activeTranscode.name : '',
    transcoded,
    transcodeSettled,
    transcodeFinished,
    proofreadDone: proofreadOk,
    proofreadFailed,
    proofreadCanceled,
    proofreadPending: aiQueue.length + (activeAI ? 1 : 0),
    activeProofread: activeAI ? { index: activeAI.index, name: activeAI.name } : null,
  })
  const emitQueue = () => emit({ type: 'queue', queue: queueSnapshot() })
  const reportState = () => { try { if (onState) onState(queueSnapshot(), results) } catch {} }
  const partialOf = (job, prepared) => {
    const p = plainResult(prepared)
    return { ...p, ok: true, proofread: null, proofreadCanceled: true, title: p.title || job.title || job.name || '' }
  }

  const doProofread = async (job) => {
    if (isAborted()) {
      canceled = true
      results[job.index] = partialOf(job, job.prepared)
      proofreadCanceled++
      emitQueue(); reportState()
      return
    }
    activeAI = job
    emit({ type: 'proofread-start', index: job.index + 1, name: job.name })
    emitQueue(); reportState()
    let r = null
    try {
      r = await runProofread({ file: job.file, index: job.index + 1, total, name: job.name, prepared: job.prepared })
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    activeAI = null
    if (isAborted()) {
      canceled = true
      results[job.index] = partialOf(job, job.prepared)
      proofreadCanceled++
    } else if (r && r.ok) {
      results[job.index] = { ...plainResult(r), ok: true, file: job.file, title: (r && r.title) || job.title || '', prepared: job.prepared }
      proofreadOk++
      emit({ type: 'proofread-done', index: job.index + 1, name: job.name, ok: true })
    } else {
      results[job.index] = { ...plainResult(r), ok: false, error: (r && r.error) || 'proofread-failed', file: job.file, title: job.title || '' }
      proofreadFailed++
      emit({ type: 'proofread-done', index: job.index + 1, name: job.name, ok: false, error: results[job.index].error })
    }
    emitQueue(); reportState()
  }

  const kickWorker = async () => {
    if (workerRunning) return
    workerRunning = true
    try {
      while (true) {
        if (aiQueue.length) {
          const job = aiQueue.shift()
          await doProofread(job)
          continue
        }
        if (transcodeFinished) break
        await new Promise((r) => setTimeout(r, 30))
      }
    } finally {
      workerRunning = false
    }
  }
  let workerPromise = null

  for (let i = 0; i < total; i++) {
    if (isAborted()) { canceled = true; break }
    const file = files[i]
    const job = { file, index: i, total, name: basenameOf(file) }
    transcodeCursor = i
    activeTranscode = { index: i + 1, name: job.name }
    emit({ type: 'transcode-start', index: i + 1, total, name: job.name })
    emitQueue(); reportState()
    let r = null
    try {
      r = await runTranscribe({ file, index: i + 1, total, name: job.name })
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    activeTranscode = null
    if (isAborted()) {
      canceled = true
      transcodeSettled++
      results[i] = { ...plainResult(r), ok: false, error: 'canceled', detail: '用户取消', file, title: '' }
      emitQueue(); reportState()
      break
    }
    if (r && r.ok) {
      transcoded++
      transcodeSettled++
      const qjob = { ...job, title: r.title || '', prepared: r }
      aiQueue.push(qjob)
      emit({ type: 'transcode-done', index: i + 1, total, name: job.name, ok: true })
      if (!workerPromise) workerPromise = kickWorker()
      emitQueue(); reportState()
    } else {
      transcodeSettled++
      results[i] = { ...plainResult(r), ok: false, error: (r && r.error) || 'transcribe-failed', file, title: '' }
      emit({ type: 'transcode-done', index: i + 1, total, name: job.name, ok: false, error: results[i].error })
      emitQueue(); reportState()
    }
  }
  transcodeCursor = Math.max(transcodeCursor, total - 1)
  activeTranscode = null
  transcodeFinished = true

  if (isAborted()) canceled = true
  if (canceled) {
    while (aiQueue.length) {
      const job = aiQueue.shift()
      results[job.index] = partialOf(job, job.prepared)
      proofreadCanceled++
    }
  }
  if (!workerPromise) workerPromise = kickWorker()
  emitQueue(); reportState()
  await workerPromise

  for (let i = 0; i < total; i++) {
    if (!results[i]) {
      results[i] = { ok: false, error: canceled ? 'canceled' : 'missing-result', detail: '用户取消', file: files[i], title: '' }
      if (!canceled) proofreadFailed++
    }
  }
  emitQueue(); reportState()
  return {
    ok: true,
    canceled,
    total,
    okCount: results.filter((r) => r && r.ok).length,
    results,
    transcoded,
    transcodeSettled,
    proofreadOk,
    proofreadFailed,
    proofreadCanceled,
  }
}

module.exports = { runMediaBatchPipeline }
