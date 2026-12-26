'use strict'

// 网址转写 IPC（原版 main.js:7354-7496 url:probe / url:transcribe）。
// 下载引擎由 core/urldl.js（B06）提供；转写复用 core/media.js transcribeMedia；进度走 media:event。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFile } = require('node:child_process')
const paths = require('../core/paths')
const transcodeQueue = require('../core/transcode-queue')

// 标题兜底：当 core/urldl.downloadAudio 未带 title（如产物名为 audio）时，用 yt-dlp --get-title 取真实标题
function fetchTitleFromEngine(core, url, log) {
  return new Promise((resolve) => {
    const exe = core && core.YTDLP_EXE
    if (!exe) return resolve('')
    try {
      execFile(exe, ['--no-warnings', '--no-playlist', '--encoding', 'utf-8', '--get-title', String(url)], { timeout: 12000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } }, (err, stdout) => {
        if (err) {
          try { if (typeof log === 'function') log(`取标题失败 ${String((err && err.message) || err).slice(0, 120)}`) } catch {}
          return resolve('')
        }
        const title = String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || ''
        resolve(title.slice(0, 160))
      })
    } catch {
      resolve('')
    }
  })
}

function registerUrlIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerUrlIpc 需要传入 ipcMain')
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('url', text) } catch {}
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
  const getUrlCore = () => {
    try { return deps.url || require('../core/urldl') } catch { return null }
  }
  const getMediaCore = () => {
    try { return deps.media || require('../core/media') } catch { return null }
  }
  let mediaJob = null

  ipcMain.handle('url:probe', async () => {
    const core = getUrlCore()
    if (!core || typeof core.isReady !== 'function') {
      return { ok: false, engine: 'missing', error: 'urldl-core-missing', hint: 'core/urldl.js 未就绪（B06）' }
    }
    try {
      // 引擎判定：仅内置 yt-dlp / Range 直链引擎（Ghost Downloader 方案已移除）
      const ready = Boolean(core.isReady())
      let engine = ready ? 'yt-dlp' : 'missing'
      let engines = null
      if (typeof core.getEngineStatus === 'function') {
        const st = core.getEngineStatus() || {}
        engine = st.engine || (st.ready ? engine : 'missing')
        engines = { downloadEngine: st.downloadEngine || '', ytdlp: st.ytdlp || null }
      }
      return {
        ok: Boolean(ready),
        engine,
        ...(engines ? { engines } : {}),
        hint: '支持 bilibili / 抖音 / 小红书 / 微博 / 优酷 / YouTube 等站点的视频页网址',
      }
    } catch (err) {
      return { ok: false, engine: 'missing', error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('url:transcribe', async (_e, payload) => {
    const p = payload && typeof payload === 'object' ? payload : {}
    const core = getUrlCore()
    const rawInput = String(p.url || '').trim()
    // 第102轮（prompt-099）：与渲染层同一口径，先从分享文案/任意文本中提取第一个 http(s) 链接
    const url = core && typeof core.extractUrl === 'function' ? core.extractUrl(rawInput) : rawInput
    if (!url) return { ok: false, error: 'no-url', detail: '没识别到网址：请粘贴包含 http:// 或 https:// 的视频链接或分享文案。' }
    if (rawInput && url !== rawInput) log(`已从输入文本提取网址：${url.slice(0, 200)}`)
    if (!core || typeof core.isReady !== 'function') {
      return { ok: false, error: 'engine-missing', detail: 'core/urldl.js 未就绪（B06）' }
    }
    if (typeof core.looksLikeUrl === 'function' && !core.looksLikeUrl(url)) {
      return { ok: false, error: 'bad-url', detail: '这不是一个有效的网址（要以 http:// 或 https:// 开头）。' }
    }
    if (!core.isReady()) return { ok: false, error: 'engine-missing', detail: '缺少下载引擎（需要应用自带 tools/yt-dlp.exe 与 ffmpeg.exe；请到「设置 → 其他设置 → 配置系统环境」点「下载引擎」安装）。' }
    const jobId = 'url-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    const cacheKey = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)
    const cacheDir = path.join(paths.getDataDir(), '.media-cache', 'url-' + cacheKey)
    const startUrlJob = () => {
    const ctl = new AbortController()
    mediaJob = { abort: ctl, file: url, jobId, startedAt: Date.now() }
    broadcast({ type: 'start', jobId, file: url, name: url, title: '网址转写', source: 'url' })
    log(`开始网址转写 jobId=${jobId} url=` + url.slice(0, 200))
    // 立即返回启动确认；下载/转写/校对在后台执行，结果由 media:event 推送
    void (async () => {
      let dl = null
      try {
        const dlOpts = {
          signal: ctl.signal,
          cacheDir,
          wantVideo: true,
          onStage: (stage, text) => {
            broadcast({ type: 'stage', jobId, stage, text })
            log(`${stage} ${String(text || '').slice(0, 120)}`)
          },
        }
        dl = await core.downloadAudio(url, dlOpts)
        if (!dl || !dl.ok) {
          const out = { ok: false, error: (dl && dl.error) || 'download-failed', detail: String((dl && dl.detail) || '') }
          log(`下载失败 ${out.error} ${String(out.detail).slice(0, 240)}`)
          broadcast({ type: 'fail', jobId, result: out })
          return
        }
        log(`下载完成（引擎 ${dl.engine || 'yt-dlp'}${dl.cached ? '，缓存命中' : ''}${dl.douyin && dl.douyin.awemeId ? '，aweme_id=' + dl.douyin.awemeId + '，直链主机=' + (dl.douyin.host || '') : ''}${dl.connections > 1 ? '，' + dl.connections + ' 线程并行' : ''}，字节=${dl.bytes || 0}，文件=${dl.file || ''}）`)
        const media = getMediaCore()
        if (!media || typeof media.transcribeMedia !== 'function') {
          const out = { ok: false, error: 'media-core-missing', detail: 'core/media.js 缺少 transcribeMedia（B06）' }
          broadcast({ type: 'fail', jobId, result: out })
          return
        }
        // D3：真实标题透传。优先取 urldl 返回的 title（B06 修复后为真实视频标题）；为空时用 yt-dlp --get-title 兜底
        let realTitle = String(dl.title || '').trim()
        if (!realTitle) {
          realTitle = await fetchTitleFromEngine(core, url, log)
          if (realTitle) log(`已补齐真实标题：${realTitle.slice(0, 80)}`)
        }
        // 画面证据：dl.videoFile 优先；若引擎返回的 file 本身是视频容器而 videoFile 为空，用 file 兜底
        let frameMediaPath = String(dl.videoFile || '').trim()
        if (!frameMediaPath && /\.(mp4|mkv|webm|mov|m4v|flv|ts)$/i.test(String(dl.file || ''))) frameMediaPath = String(dl.file || '')
        broadcast({ type: 'stage', jobId, stage: 'title', text: `视频名：${String(realTitle || '').slice(0, 80) || '未知'}`, title: String(realTitle || '').slice(0, 160), videoTitle: String(realTitle || '').slice(0, 160), source: 'url' })
        const t = await media.transcribeMedia(dl.file, {
          title: realTitle || undefined,
          sourceUrl: url,
          frameMediaPath,
          signal: ctl.signal,
          onProgress: (stage, text) => {
            broadcast({ type: 'stage', jobId, stage, text, title: String(realTitle || '').slice(0, 160), videoTitle: String(realTitle || '').slice(0, 160), source: 'url' })
            log(`${stage} ${String(text || '').slice(0, 120)}`)
          },
        })
        let out = t
        if (t && t.ok) {
          const tTitle = String(t.title || '').trim()
          if (realTitle && (!tTitle || tTitle === 'audio')) out = { ...t, title: realTitle }
          // 与本地转写一致：网址转写同样走 AI 修正 / 型号与画面裁定后再落盘收尾
          const ipcM = deps && deps.mediaIpc
          if (ipcM && typeof ipcM.proofreadCore === 'function') {
            const pf = await ipcM.proofreadCore(dl.file, out, ctl, {
              // 画面证据优先用视频文件（分离轨时 dl.file 可能是音频，dl.videoFile 才是视频），纯音频则返回 undefined
              frameDescFn: typeof ipcM.makeFrameDescFnFor === 'function' ? ipcM.makeFrameDescFnFor(frameMediaPath || dl.file) : undefined,
              signal: ctl.signal,
            })
            if (pf && pf.canceled) {
              out = { ...out, ok: false, error: 'canceled', detail: '用户取消（已保存转写原稿，未完成 AI 修正）', canceled: true, proofread: null }
            } else if (pf && pf.ok) {
              out = { ...out, ...pf, ok: true, proofread: pf.proofread || null, ...(pf.proofreadError ? { proofreadError: pf.proofreadError } : {}) }
            } else {
              out = { ...out, proofread: null, ...(pf && pf.proofreadError ? { proofreadError: pf.proofreadError } : {}) }
            }
          }
          if (out && out.ok) {
            log(`完成 ${out.file} 段数=${out.segments} 标题=${out.title || ''}`)
            broadcast({ type: 'done', jobId, result: out })
          } else {
            log(`转写/修正失败 ${out && out.error ? out.error : ''}`)
            broadcast({ type: 'fail', jobId, result: out })
          }
        } else {
          log(`转写失败 ${(t && t.error) || ''}`)
          broadcast({ type: 'fail', jobId, result: out })
        }
      } catch (err) {
        const msg = String((err && err.message) || err)
        const canceled = /已取消|cancel|abort|Canceled|AbortError/i.test(msg) || (err && (err.name === 'CaptureAborted' || err.aborted === true))
        const out = canceled ? { ok: false, error: 'canceled', detail: '用户取消' } : { ok: false, error: 'exception', detail: msg }
        log(`异常 ${msg}`)
        broadcast({ type: 'fail', jobId, result: out })
      } finally {
        // 视频下载缓存：开关打开 → 转写结束后清除本次缓存；关闭 → 保留在 .media-cache 供下次复用
        let autoClear = false
        try { autoClear = Boolean((require('../core/settings').getAll() || {}).mediaCacheAutoClear) } catch {}
        if (autoClear && cacheDir && fs.existsSync(cacheDir)) {
          try { fs.rmSync(cacheDir, { recursive: true, force: true }); log('已自动清除视频缓存 ' + path.basename(cacheDir)) } catch {}
        } else if (dl && dl.dir && dl.dir !== cacheDir && typeof core.cleanup === 'function') {
          try { core.cleanup(dl.dir); log('已清理临时音频 ' + path.basename(dl.dir)) } catch {}
        }
        if (mediaJob && mediaJob.jobId === jobId) mediaJob = null
        transcodeQueue.finish(jobId)
      }
    })()
    }
    const enq = transcodeQueue.enqueue(jobId, startUrlJob)
    if (enq.queued) {
      log(`网址转写任务入队 jobId=${jobId} position=${enq.position} url=${url.slice(0, 160)}`)
      broadcast({ type: 'stage', stage: 'queued', text: `网址转写排队中（第 ${enq.position} 位）：${url.slice(0, 80)}`, jobId })
    }
    return { ok: true, started: true, jobId, kind: 'url', url, ...(enq.queued ? { queued: true, position: enq.position } : {}) }
  })

  ipcMain.handle('url:cancel', async () => {
    let acted = false
    let pendingCanceled = 0
    try { pendingCanceled = transcodeQueue.cancelAllPending() } catch {}
    if (mediaJob) {
      acted = true
      try { mediaJob.abort.abort() } catch {}
      broadcast({ type: 'stage', stage: 'canceled', text: '已请求取消：正在停止当前网址转写任务并清空排队…' })
      log(`用户取消网址转写（同时移除排队任务 ${pendingCanceled} 个）`)
    } else if (pendingCanceled > 0) {
      acted = true
      log(`用户取消排队中的转写任务 ${pendingCanceled} 个`)
    }
    if (!acted) return { ok: false, error: 'no-job' }
    return { ok: true, pendingCanceled }
  })

  ipcMain.handle('url:current', async () => {
    const j = mediaJob
    return {
      ok: true,
      job: j ? { jobId: j.jobId, kind: 'url', files: [j.file], total: 1, index: 1, startedAt: j.startedAt || Date.now(), batch: false } : null,
    }
  })

  return { isBusy: () => Boolean(mediaJob) || transcodeQueue.isBusy() }
}

module.exports = { registerUrlIpc }
