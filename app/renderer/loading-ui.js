'use strict'

// B01 加载态三件套（009 §1.16.2–1.16.4）：扫光骨架屏 / 平滑进度条 / 模糊到清晰
// 不变式 4：不给假进度——进度只由真实进度驱动、只增不减、越界钳制；绝不自己 setInterval 递增。
;(function () {
  function buildSkeleton(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const rows = Math.max(1, Number(o.rows) || 4)
    const wrap = document.createElement('div')
    wrap.className = 'sk-wrap'

    if (o.title !== false) {
      const title = document.createElement('div')
      title.className = 'sk-bar sk-title'
      wrap.appendChild(title)
    }

    const lines = Array.isArray(o.lines) ? o.lines : null
    for (let i = 0; i < rows; i++) {
      const bar = document.createElement('div')
      bar.className = 'sk-bar'
      let width
      if (lines && lines.length) {
        const raw = lines[Math.min(i, lines.length - 1)]
        width = typeof raw === 'number' ? `${raw}%` : String(raw)
      } else {
        width = i === rows - 1 ? '62%' : `${88 + ((i * 7) % 10)}%`
      }
      bar.style.width = width
      wrap.appendChild(bar)
    }
    return wrap
  }

  class SmoothProgress {
    constructor(opts) {
      const o = opts && typeof opts === 'object' ? opts : {}
      this.label = o.label === undefined ? '处理中' : String(o.label)
      this.showPct = o.showPct !== false
      this._pct = 0

      this.el = document.createElement('div')
      this.el.className = 'pg-wrap'

      const head = document.createElement('div')
      head.className = 'pg-head'
      this._labelEl = document.createElement('span')
      this._labelEl.className = 'pg-label'
      this._labelEl.textContent = this.label
      this._pctEl = document.createElement('span')
      this._pctEl.className = 'pg-pct'
      head.appendChild(this._labelEl)
      head.appendChild(this._pctEl)

      const track = document.createElement('div')
      track.className = 'pg-track'
      this._fill = document.createElement('div')
      this._fill.className = 'pg-fill'
      track.appendChild(this._fill)

      this.el.appendChild(head)
      this.el.appendChild(track)

      // 构造末尾初始化 0%
      this.setProgress(0)
    }

    // 真实进度驱动：只前进不后退，越界钳制到 [0,100]；绝不自己 setInterval 递增
    setProgress(v) {
      const n = Math.max(0, Math.min(100, Number(v) || 0))
      if (n < this._pct) return this._pct
      this._pct = n
      this._fill.style.width = `${n}%`
      this._pctEl.textContent = this.showPct ? `${Math.round(n)}%` : ''
      return this._pct
    }

    setLabel(text) {
      this.label = text === undefined || text === null ? '' : String(text)
      this._labelEl.textContent = this.label
    }

    done(lingerMs) {
      this.setProgress(100)
      const ms = Number.isFinite(lingerMs) ? Math.max(0, lingerMs) : 600
      setTimeout(() => this.el.remove(), ms)
    }

    destroy() {
      this.el.remove()
    }
  }

  async function blurToSharp(img, opts) {
    if (!img) return
    const o = opts && typeof opts === 'object' ? opts : {}
    const ms = Number.isFinite(o.ms) ? o.ms : 700
    const fromBlur = Number.isFinite(o.fromBlur) ? o.fromBlur : 14

    img.style.filter = `blur(${fromBlur}px)`
    img.style.transition = `filter ${ms}ms ease-out`

    await new Promise((resolve) => {
      if (typeof img.decode === 'function') {
        img.decode().then(() => resolve(true)).catch(() => resolve(false))
      } else if (img.complete) {
        resolve(true)
      } else {
        let done = false
        const fin = () => {
          if (done) return
          done = true
          resolve(true)
        }
        img.addEventListener('load', fin, { once: true })
        img.addEventListener('error', fin, { once: true })
      }
    })

    await new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    })
    img.style.filter = 'blur(0px)'

    if (typeof o.onDone === 'function') {
      setTimeout(o.onDone, ms)
    }
  }

  window.SBLoading = { buildSkeleton, SmoothProgress, blurToSharp }
})()
