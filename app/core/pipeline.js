'use strict'

// 批量抓取流水线：下载为生产者（不设上限），转写为消费者（严格串行），
// 中间用有界队列削峰（默认容量 8）；转写失败按 maxRetry 重试，结果分 done/failed 返回。

class BatchPipeline {
  constructor(opts = {}) {
    this.downloadFn = opts.download
    this.transcribeFn = opts.transcribe
    this.onStage = typeof opts.onStage === 'function' ? opts.onStage : () => {}
    this.capacity = Math.max(1, Number(opts.capacity) || 8)
    this.maxRetry = Math.max(0, Number(opts.maxRetry) || 1)
    this.queue = []
    this.done = []
    this.failed = []
    this.stopped = false
    this._wake = null
    this._downloading = 0
    this._consuming = false
    this._pending = 0
  }

  stop() {
    this.stopped = true
    this._wakeUp()
  }

  _wakeUp() {
    if (this._wake) {
      const fn = this._wake
      this._wake = null
      try { fn() } catch {}
    }
  }

  async _push(item) {
    while (this.queue.length >= this.capacity && !this.stopped) {
      await new Promise((r) => setTimeout(r, 100))
    }
    if (this.stopped) return false
    this.queue.push(item)
    this._pending++
    this._wakeUp()
    return true
  }

  async _consume() {
    if (this._consuming) return
    this._consuming = true
    try {
      while (!this.stopped) {
        if (!this.queue.length) {
          await new Promise((r) => { this._wake = r })
          continue
        }
        const item = this.queue.shift()
        let lastErr = ''
        for (let attempt = 0; attempt <= this.maxRetry; attempt++) {
          if (this.stopped) { lastErr = '已停止'; break }
          try {
            this.onStage(`[${item.index}] 转写中${attempt ? `（重试 ${attempt}）` : ''} · ${item.title || ''}`, 'transcribe')
            const r = await this.transcribeFn(item, item.download)
            if (r && r.ok) {
              this.done.push({ ...item, result: r })
              this.onStage(`[${item.index}] 完成 · ${r.segments || 0} 段 / ${r.chars || 0} 字`, 'ok')
              lastErr = ''
              break
            }
            lastErr = (r && r.error) || '转写失败'
          } catch (e) {
            lastErr = String((e && e.message) || e)
          }
        }
        if (lastErr) {
          this.failed.push({ ...item, error: lastErr })
          this.onStage(`[${item.index}] 失败 · ${lastErr}`, 'err')
        }
        this._pending = Math.max(0, this._pending - 1)
      }
    } finally {
      this._consuming = false
    }
  }

  async run(items) {
    const list = Array.isArray(items) ? items : []
    if (!list.length) return { ok: true, done: [], failed: [], stopped: false }
    this._consume()
    for (let i = 0; i < list.length; i++) {
      if (this.stopped) break
      const it = list[i] || {}
      this._downloading++
      this.onStage(`[${i + 1}/${list.length}] 下载中${this.queue.length ? `（队列已积压 ${this.queue.length} 节）` : ''} · ${it.title || ''}`, 'download')
      let dl = null
      try {
        dl = await this.downloadFn(it)
      } catch (e) {
        this.failed.push({ index: i + 1, ...it, error: String((e && e.message) || e) })
        this.onStage(`[${i + 1}/${list.length}] 下载失败 · ${String((e && e.message) || e)}`, 'err')
        this._downloading--
        continue
      }
      this._downloading--
      if (!dl || dl.ok === false) {
        const err = (dl && dl.error) || '下载失败'
        this.failed.push({ index: i + 1, ...it, error: err })
        this.onStage(`[${i + 1}/${list.length}] 下载失败 · ${err}`, 'err')
        continue
      }
      const pushed = await this._push({ index: i + 1, ...it, download: dl })
      if (pushed) {
        const mb = Number(dl.bytes) > 0 ? ` ${(Number(dl.bytes) / 1048576).toFixed(1)}MB` : ''
        this.onStage(`[${i + 1}/${list.length}] 已下载${mb} · 待转写 ${this.queue.length} 节`, 'download')
      }
    }
    while (this._pending > 0 && !this.stopped) {
      await new Promise((r) => setTimeout(r, 60))
      this._wakeUp()
    }
    this.stop()
    return { ok: this.failed.length === 0, done: this.done, failed: this.failed, stopped: this.stopped }
  }
}

module.exports = { BatchPipeline }
