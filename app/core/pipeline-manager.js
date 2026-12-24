'use strict'

// 三级并行流水线管理器：download（严格单并发）→ transcode（转写落盘，串行）→ ai（校对，串行）。
// 特性：epoch 取消（cancel 时 ++，入队失效）、按 chapterId 去重、每 job AbortController、
// AI 阶段超时保护、每 job 独立 try/catch。依赖注入，便于离线验证。

const DEFAULT_AI_TIMEOUT_MS = 15 * 60 * 1000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class PipelineManager {
  constructor(opts = {}) {
    this.download = opts.download || opts.downloadFn
    this.transcribe = opts.transcribe || opts.transcribeFn
    this.verify = opts.verify || opts.verifyAndRepair || null
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {}
    this.aiTimeoutMs = Number(opts.aiTimeoutMs) || DEFAULT_AI_TIMEOUT_MS
    this.epoch = 0
    this.stopped = false
    this.seen = new Set()
    this.controllers = new Set()
    this.queue = { download: [], transcode: [], ai: [] }
    this.running = { download: false, transcode: false, ai: false }
    this.results = []
    this.counters = { done: 0, failed: 0, canceled: 0, total: 0 }
    this._idle = null
  }

  _emit(ev) { try { this.onEvent(ev) } catch {} }
  _snapshot() {
    return {
      epoch: this.epoch,
      stopped: this.stopped,
      queue: { download: this.queue.download.length, transcode: this.queue.transcode.length, ai: this.queue.ai.length },
      running: { ...this.running },
      counters: { ...this.counters },
    }
  }
  state() { return this._snapshot() }

  _makeCtl() {
    const c = new AbortController()
    this.controllers.add(c)
    return c
  }
  _dropCtl(c) { try { this.controllers.delete(c) } catch {} }

  enqueue(items) {
    const list = Array.isArray(items) ? items : [items]
    const added = []
    for (const it of list) {
      if (!it) continue
      const chapterId = String(it.chapterId || it.id || '')
      if (chapterId) {
        if (this.seen.has(chapterId)) { this._emit({ type: 'skip-duplicate', chapterId }); continue }
        this.seen.add(chapterId)
      }
      const job = { ...it, chapterId, epoch: this.epoch, ctl: this._makeCtl() }
      this.counters.total++
      this.queue.download.push(job)
      added.push(job)
    }
    this._kick()
    return added
  }

  async run(items) {
    this.enqueue(items)
    await this.waitIdle()
    return { ok: this.counters.failed === 0, stopped: this.stopped, results: this.results.slice(), counters: { ...this.counters } }
  }

  async waitIdle() {
    while (this._busy()) await sleep(25)
    return this._snapshot()
  }
  _busy() {
    return Boolean(
      this.queue.download.length || this.queue.transcode.length || this.queue.ai.length ||
      this.running.download || this.running.transcode || this.running.ai,
    )
  }

  cancel(reason) {
    this.epoch++
    let n = 0
    for (const lane of ['download', 'transcode', 'ai']) {
      for (const job of this.queue[lane]) {
        job.canceled = true; this.counters.canceled++
        try { job.ctl.abort(reason || 'canceled') } catch {}
        n++
      }
      this.queue[lane] = []
    }
    for (const c of Array.from(this.controllers)) { try { c.abort(reason || 'canceled') } catch {} }
    this._emit({ type: 'canceled', count: n, reason: reason || '' })
    return { ok: true, canceled: n }
  }
  stop() { this.stopped = true; return this.cancel('stopped') }

  _kick() {
    this._runLane('download')
    this._runLane('transcode')
    this._runLane('ai')
  }
  _runLane(lane) {
    if (this.running[lane]) return
    this.running[lane] = true
    ;(async () => {
      try {
        while (!this.stopped && this.queue[lane].length) {
          const job = this.queue[lane].shift()
          if (!job || job.epoch !== this.epoch || job.canceled) { if (job && !job.canceled) this.counters.canceled++; continue }
          try {
            await this._processLane(lane, job)
          } catch (e) {
            if (this._isCanceled(e, job)) { job.canceled = true; this.counters.canceled++; this._emit({ type: 'job-canceled', lane, job, error: String((e && e.message) || e) }) }
            else { this.counters.failed++; job.error = String((e && e.message) || e); this.results.push({ lane, ok: false, error: job.error, job }); this._emit({ type: 'job-failed', lane, job, error: job.error }) }
          }
        }
      } finally {
        this.running[lane] = false
      }
      if (!this.stopped && this.queue[lane].length) setImmediate(() => this._runLane(lane))
    })()
  }
  _isCanceled(e, job) {
    // 第104轮补充：任务控制器已 abort（用户取消）时，即使下游抛出普通 Error('canceled') 也应判为「已取消」而非「失败」
    if (job && job.ctl && job.ctl.signal && job.ctl.signal.aborted) return true
    if (e && (e.name === 'CaptureAborted' || e.name === 'AbortError' || e.aborted === true || e.canceled === true)) return true
    if (e && /^canceled$|已取消|canceled by user/i.test(String(e.message || e || ''))) return true
    return !!(job && job.canceled) || this.stopped
  }
  async _processLane(lane, job) {
    if (lane === 'download') {
      this._emit({ type: 'download-start', job })
      if (typeof this.download !== 'function') throw new Error('缺少 download 依赖')
      const r = await this.download(job, { signal: job.ctl.signal })
      if (!r || r.ok === false) throw new Error((r && r.error) || '下载失败')
      job.download = r
      job.epoch = this.epoch
      this.queue.transcode.push(job)
      this._emit({ type: 'download-done', job })
      this._runLane('transcode')
      return
    }
    if (lane === 'transcode') {
      this._emit({ type: 'transcode-start', job })
      if (typeof this.transcribe !== 'function') throw new Error('缺少 transcribe 依赖')
      const r = await this.transcribe(job, { signal: job.ctl.signal, download: job.download })
      if (!r || r.ok === false) throw new Error((r && r.error) || '转写失败')
      job.transcribed = r
      job.epoch = this.epoch
      this._emit({ type: 'transcode-done', job })
      if (typeof this.verify !== 'function') { this.counters.done++; this.results.push({ lane: 'transcode', ok: true, job, result: r }); return }
      this.queue.ai.push(job)
      this._runLane('ai')
      return
    }
    if (lane === 'ai') {
      if (typeof this.verify !== 'function') { this.counters.done++; return }
      this._emit({ type: 'ai-start', job })
      let timer = null
      const timeoutPromise = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('AI 校验超时')), this.aiTimeoutMs) })
      try {
        const r = await Promise.race([
          this.verify(job, { signal: job.ctl.signal, transcribed: job.transcribed }),
          timeoutPromise,
        ])
        if (r && r.ok === false) throw new Error(r.error || 'AI 校验失败')
        job.verified = r
        this.counters.done++
        this.results.push({ lane: 'ai', ok: true, job, result: r })
        this._emit({ type: 'ai-done', job })
      } finally { if (timer) clearTimeout(timer) }
    }
  }
  _checkIdle() { /* run() 通过 waitIdle 轮询；保留钩子供外部调用 */ }
}

module.exports = { PipelineManager }
