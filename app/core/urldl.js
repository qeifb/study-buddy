'use strict'

// 网址 → 媒体下载编排器：
//   - yt-dlp 后端：tools/yt-dlp.exe + ffmpeg.exe（缓存/标题/音画同步/取消不变）；
//   - 直链多线程 Range / 抖音内置解析 / HLS 由本模块内部实现，全部静默后台运行、不启动任何 GUI；
//   - 第104轮补充：已彻底移除 Ghost Downloader 方案，只保留内置 yt-dlp / Range 下载；
//   - downloadAudio 统一返回结构；保留旧导出 YTDLP_EXE,isReady,looksLikeUrl,parsePercent,downloadAudio,probeAvDurations,cleanup 兼容。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')
const paths = require('./paths')

// 第112轮：yt-dlp / python 子进程统一 UTF-8 输出（Windows 管道默认按 GBK 编码，Node 按 UTF-8 解码会出现「」乱码）；
// 同时按字节流用 StringDecoder 解码，避免多字节中文正好跨 chunk 被截断成替换字符。
function childEnv(extra) {
  return Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, extra && typeof extra === 'object' ? extra : {})
}

function toolsDir() {
  const cands = [
    process.env.STUDY_BUDDY_TOOLS && path.resolve(process.env.STUDY_BUDDY_TOOLS),
    path.join(paths.getRoot(), 'tools'),
    path.resolve(paths.APP_DIR, '..', 'tools'),
    process.resourcesPath ? path.join(process.resourcesPath, 'tools') : '',
  ].filter(Boolean)
  for (const d of cands) { try { if (fs.existsSync(d)) return d } catch {} }
  return cands[0] || ''
}
const YTDLP_EXE = path.join(toolsDir(), 'yt-dlp.exe')
const FFMPEG_EXE = path.join(toolsDir(), 'ffmpeg.exe')

function ytdlpReady() {
  try { return fs.existsSync(path.join(toolsDir(), 'yt-dlp.exe')) && fs.existsSync(path.join(toolsDir(), 'ffmpeg.exe')) } catch { return false }
}

const ENGINE_SETTINGS = ['auto', 'ytdlp']
// 旧配置里的 ghost / ghost-first 取值一律迁移为 auto（只使用应用内置静默后台引擎 yt-dlp / Range）
function normalizeEngineSetting(raw) {
  const v = String(raw === undefined || raw === null ? '' : raw).trim()
  if (v === 'ytdlp') return 'ytdlp'
  return 'auto'
}

// 分享文案/任意文本中提取第一个 http(s) 链接（与 renderer / ipc/url 同一口径）
function extractUrl(text) {
  const m = String(text === undefined || text === null ? '' : text).match(/https?:\/\/[^\s<>"'）】\)]+/i)
  if (!m) return ''
  return m[0].replace(/[.,;:!?，。；：！？)）\]】"'”’》]+$/, '')
}

function readDownloadSettings(override) {
  let s = {}
  if (override && typeof override === 'object') s = override
  else {
    try { s = require('./settings').getAll() || {} } catch { s = {} }
  }
  const rawEngine = String(s.downloadEngine === undefined || s.downloadEngine === null ? '' : s.downloadEngine)
  return { downloadEngine: normalizeEngineSetting(rawEngine) }
}

function ytdlpAvailable(opts = {}) {
  if (opts && typeof opts._ytdlpReady === 'boolean') return opts._ytdlpReady
  return ytdlpReady()
}

function isReady(opts = {}) {
  return ytdlpAvailable(opts && typeof opts === 'object' ? opts : {})
}

function getEngineStatus(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const settings = readDownloadSettings(o._settings)
  const yt = ytdlpAvailable(o)
  return {
    ready: yt,
    engine: yt ? 'yt-dlp' : 'missing',
    downloadEngine: settings.downloadEngine,
    ytdlp: { ready: yt },
  }
}

function looksLikeUrl(s) {
  const u = extractUrl(s)
  if (!u) return false
  // 需要 host 形如域名（含点）或 localhost/IP，且不含空白
  try {
    const parsed = new URL(u)
    return /^https?:$/.test(parsed.protocol) && (Boolean(parsed.hostname) && (parsed.hostname.includes('.') || parsed.hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)))
  } catch {
    return false
  }
}
function parsePercent(line) {
  const m = /(\d+(?:\.\d+)?)\s*%/.exec(String(line || ''))
  return m ? Math.max(0, Math.min(100, Number(m[1]))) : null
}
function cleanup(dir) {
  try { if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  return { ok: true }
}

const CACHE_AUDIO_EXT_RE = /\.(m4a|mp3|aac|ogg|opus|wav|flac|wma)$/i
const CACHE_VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|flv|ts|m4v|avi|3gp)$/i

// 读取 .media-cache 中已下载的缓存（同一网址复用，避免重复下载）
// opts.preferVideo：需要画面证据（wantVideo / 抽帧）时，只复用带视频容器的缓存；
// 目录里只有旧版本落下的纯音频缓存时返回 null，强制重新下载带画面的视频，避免 AI 修正一直抽不到帧。
function readCachedDownload(dir, opts) {
  try {
    const preferVideo = Boolean(opts && (opts.preferVideo || opts.wantVideo))
    const files = fs.readdirSync(dir).filter((f) => !/\.part$/i.test(f))
    const audio = files.find((f) => CACHE_AUDIO_EXT_RE.test(f))
    const video = files.find((f) => CACHE_VIDEO_EXT_RE.test(f))
    if (preferVideo && !video) return null
    // 分离轨（yt-dlp 独立轨模板 audio.* + video.*）：音频转写、视频抽帧；
    // 其余情况直接用视频容器（合流 mp4 / 直链产物自带音轨，也可覆盖旧版本的纯音频缓存）
    const stem = (f) => String(f || '').replace(/\.[^.]+$/, '').toLowerCase()
    const paired = Boolean(preferVideo && audio && video && stem(audio) === 'audio' && stem(video) === 'video')
    const pick = preferVideo ? (paired ? audio : video) : (audio || video)
    if (!pick) return null
    const file = path.join(dir, pick)
    const st = fs.statSync(file)
    if (!st.isFile() || st.size <= 0) return null
    let title = ''
    try {
      const tf = path.join(dir, 'title.txt')
      if (fs.existsSync(tf)) {
        title = fs.readFileSync(tf, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
      }
    } catch {}
    return { file, videoFile: video ? path.join(dir, video) : '', title, bytes: st.size }
  } catch {
    return null
  }
}

function probeAvDurations(audioFile, videoFile) {
  return new Promise((resolve) => {
    const tools = toolsDir()
    const script = path.join(tools, 'probe_av_duration.py')
    const py = [path.join(tools, 'pyenv', 'Scripts', 'python.exe'), path.join(tools, 'pyenv', 'python.exe')].find((c) => { try { return fs.existsSync(c) } catch { return false } }) || path.join(tools, 'pyenv', 'Scripts', 'python.exe')
    const done = (out) => {
      let audioDuration = 0
      let videoDuration = 0
      let audioStreams = 0
      let videoStreams = 0
      try {
        const j = JSON.parse(String(out || '').trim())
        const arr = Array.isArray(j) ? j : [j]
        const a = arr[0] || {}
        const v = arr[1] || {}
        audioDuration = Number(a.duration) || 0
        videoDuration = Number(v.duration) || 0
        audioStreams = Number(a.audio) || 0
        videoStreams = Number(v.video) || 0
      } catch {}
      resolve({ audioDuration, videoDuration, audioStreams, videoStreams })
    }
    if (!fs.existsSync(script) || !fs.existsSync(py)) return done('{}')
    const cp = spawn(py, [script, audioFile, videoFile], { windowsHide: true, env: childEnv() })
    let out = ''
    const outDec = new StringDecoder('utf8')
    cp.stdout.on('data', (d) => { out += outDec.write(d) })
    cp.on('error', () => done('{}'))
    cp.on('close', () => { out += outDec.end(); done(out) })
  })
}

// 画面轨单独下载（规格 11.4）：bv[height<=720]/bv，独立文件名 video.%(ext)s，不合流
function isBilibiliUrl(u) {
  const s = String(u || '')
  return /(?:^|\/\/)(?:[\w-]+\.)?bilibili\.com\//i.test(s) || /(?:^|\/\/)b23\.tv\//i.test(s)
}

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
// yt-dlp 并发与重试参数：分片/分块多连接拉满并自动重试，提升视频与直链下载速度
const YTDLP_FAST_ARGS = ['-N', '16', '--http-chunk-size', '8M', '--retries', '10', '--fragment-retries', '10', '--socket-timeout', '30']

function isDirectMediaUrl(u) {
  const s = String(u || '').trim()
  if (!/^https?:\/\//i.test(s)) return false
  try {
    const p = new URL(s)
    return /\.(mp4|m4v|webm|mov|flv|ts|m4a|mp3|aac|ogg|mkv)$/i.test(p.pathname || '')
  } catch {
    return /\.(mp4|m4v|webm|mov|flv|ts|m4a|mp3|aac|ogg|mkv)(\?|#|$)/i.test(s)
  }
}

function requestReferer(url, o) {
  const opts = o && typeof o === 'object' ? o : {}
  const h = opts.headers && typeof opts.headers === 'object' ? opts.headers : {}
  const direct = String(opts.referer || h.referer || h.Referer || h.REFERER || '').trim()
  if (direct) return direct
  try { const u = new URL(url); return u.origin + '/' } catch { return '' }
}

function downloadVideoTrack(url, dir, opts) {
  return new Promise((resolve) => {
    const tools = toolsDir()
    const ytdlp = path.join(tools, 'yt-dlp.exe')
    if (!fs.existsSync(ytdlp)) return resolve({ ok: false, error: 'engine-missing' })
    const outTpl = path.join(dir, 'video.%(ext)s')
    const args = ['-f', 'bv[height<=720]/bv', '--no-playlist', '--no-warnings', '--no-check-certificates', '--newline', '--encoding', 'utf-8', ...YTDLP_FAST_ARGS, '--ffmpeg-location', tools, '-o', outTpl]
    if (isBilibiliUrl(url)) args.push('--referer', 'https://www.bilibili.com/')
    args.push(String(url))
    const cp = spawn(ytdlp, args, { windowsHide: true, env: childEnv() })
    let err = ''
    const errDec = new StringDecoder('utf8')
    let canceled = false
    const onAbort = () => { canceled = true; try { cp.kill() } catch {} }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    cp.stderr.on('data', (d) => { err = (err + errDec.write(d)).slice(-2000) })
    cp.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }))
    cp.on('close', (code) => {
      if (canceled || (opts.signal && opts.signal.aborted)) return resolve({ ok: false, canceled: true, error: 'canceled' })
      if (code !== 0) return resolve({ ok: false, error: (err.trim().split(/\r?\n/).pop() || `yt-dlp 退出码 ${code}`).slice(0, 240) })
      let files = []
      try { files = fs.readdirSync(dir).filter((f) => /^video\.(mp4|mkv|webm|mov|flv|ts|m4v|avi|3gp)$/i.test(f)) } catch {}
      if (!files.length) return resolve({ ok: false, error: 'no-video-output' })
      resolve({ ok: true, file: path.join(dir, files[0]) })
    })
  })
}

// ───────────────────────── yt-dlp 后端（保留原实现） ─────────────────────────

function downloadWithYtdlp(url, opts = {}) {
  return new Promise((resolve) => {
    const tools = toolsDir()
    const ytdlp = path.join(tools, 'yt-dlp.exe')
    if (!ytdlpReady()) return resolve({ ok: false, error: 'engine-missing', detail: '缺少下载引擎（tools/yt-dlp.exe 或 ffmpeg.exe）' })
    const useCache = typeof opts.cacheDir === 'string' && opts.cacheDir.trim() !== ''
    const dir = useCache ? path.resolve(opts.cacheDir.trim()) : fs.mkdtempSync(path.join(os.tmpdir(), 'sb-url-'))
    if (useCache) {
      try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    }
    const stage = (s, t) => { try { if (typeof opts.onStage === 'function') opts.onStage(s, t) } catch {} }
    // wantVideo（转码/扩展下载/网址转写）：下载带画面的 720P 以内视频并合流，供 AI 修正阶段抽帧理解画面；
    // 其余仅转写场景仍可只下音频（ba/b）以节省带宽
    const wantVideo = Boolean(opts.wantVideo || opts.withFrames)
    if (useCache && opts.reuse !== false) {
      const hit = readCachedDownload(dir, { preferVideo: wantVideo })
      if (hit) {
        stage('download', (wantVideo ? '复用已缓存视频：' : '复用已缓存音频：') + path.basename(hit.file))
        return resolve({
          ok: true, file: hit.file, dir, title: hit.title,
          videoFile: hit.videoFile || '',
          avSync: { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 },
          bytes: hit.bytes, cached: true,
        })
      }
    }
    const outTpl = path.join(dir, 'audio.%(ext)s')
    // 真实视频标题：yt-dlp 下载完成后把元数据 title 写入独立文件（避免用输出模板文件名 audio 当作标题；
    // 使用 --print-to-file 会隐含 --simulate，必须配合 --no-simulate 才会真正下载）
    const titleFile = path.join(dir, 'title.txt')
    const fmtSel = wantVideo ? 'bv*[height<=720]+ba/b[height<=720]/b' : 'ba/b'
    const args = [
      '--no-playlist', '--no-warnings', '--no-check-certificates', '--encoding', 'utf-8',
      '--newline', '--no-simulate', ...YTDLP_FAST_ARGS, '--ffmpeg-location', tools,
      '--print-to-file', 'after_move:%(title)s', titleFile,
      '-f', fmtSel,
      '-o', outTpl,
    ]
    if (isBilibiliUrl(url)) args.push('--referer', 'https://www.bilibili.com/')
    else {
      const ref = requestReferer(url, opts)
      if (ref) args.push('--referer', ref)
    }
    if (opts.referer || (opts.headers && (opts.headers.referer || opts.headers.Referer))) args.push('--user-agent', BROWSER_UA)
    if (opts._cookieRetry || opts.cookiesFromBrowser) args.push('--cookies-from-browser', String(opts.cookiesFromBrowser || 'edge'))
    args.push(String(url))
    stage('download', '准备下载：' + String(url).slice(0, 120))
    const cp = spawn(ytdlp, args, { windowsHide: true, env: childEnv() })
    let stdoutBuf = ''
    let stderrTail = ''
    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    let lastPct = -1
    let canceled = false
    const onAbort = () => { canceled = true; try { cp.kill() } catch {} }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    cp.stdout.on('data', (d) => {
      stdoutBuf += outDec.write(d)
      const lines = stdoutBuf.split(/\r?\n/)
      stdoutBuf = lines.pop() || ''
      for (const l of lines) {
        const pct = parsePercent(l)
        if (pct !== null) {
          const rounded = Math.floor(pct)
          if (rounded !== lastPct) { lastPct = rounded; stage('download', `下载中 ${rounded}%`) }
        } else if (/^\[/.test(l)) stage('download', l.trim().slice(0, 160))
      }
    })
    cp.stderr.on('data', (d) => { stderrTail = (stderrTail + errDec.write(d)).slice(-3000) })
    cp.on('error', (e) => { cleanup(dir); resolve({ ok: false, error: 'download-failed', detail: String((e && e.message) || e) }) })
    cp.on('close', async (code) => {
      if (canceled) { cleanup(dir); return resolve({ ok: false, canceled: true, error: 'canceled', detail: '用户取消' }) }
      if (code !== 0) {
        const detail = (stderrTail.trim().split(/\r?\n/).pop() || `yt-dlp 退出码 ${code}`).slice(0, 300)
        cleanup(dir)
        // B 站部分视频需登录 Cookie（412/403/大会员/风控）：静默重试一次，读取本机 Edge Cookie（不弹窗）
        if (!opts._cookieRetry && isBilibiliUrl(url) && /412|403|premium|大会员|login|登录|风控|signature|签名|无法下载网页/i.test(detail)) {
          stage('download', 'B 站需要登录校验，尝试读取本机浏览器 Cookie 重试（静默）…')
          return resolve(downloadWithYtdlp(url, { ...opts, _cookieRetry: true, cookiesFromBrowser: 'edge' }))
        }
        return resolve({ ok: false, error: 'download-failed', detail })
      }
      let files = []
      try { files = fs.readdirSync(dir).filter((f) => !/\.part$/i.test(f)) } catch {}
      // 056 修回归：title.txt 是 --print-to-file 写出的元数据，不是媒体文件；
      // 只从真实音视频扩展名里选产物，避免把 title.txt 当 playable 传给 SenseVoice。
      const videoExt = /\.(mp4|mkv|webm|mov|flv|ts|m4v|avi|3gp)$/i
      const audioExt = /\.(m4a|mp3|aac|ogg|opus|wav|flac|wma)$/i
      const mediaExt = /\.(m4a|mp3|aac|ogg|opus|wav|flac|wma|mp4|mkv|webm|mov|flv|ts|m4v|avi|3gp)$/i
      const metaExt = /\.(txt|json|srt|vtt|ass|lrc|part|ytdl|description|jpg|jpeg|png|webp|nfo)$/i
      const mediaFiles = files.filter((f) => mediaExt.test(f) && !metaExt.test(f) && f !== path.basename(titleFile))
      const videoFile = mediaFiles.find((f) => videoExt.test(f)) || ''
      // 优先纯音频（非视频扩展），没有则退回视频文件（ffmpeg/SenseVoice 也能直接读）
      const playable = mediaFiles.find((f) => audioExt.test(f)) || mediaFiles.find((f) => !videoExt.test(f)) || videoFile
      if (!playable) {
        try { if (fs.existsSync(titleFile)) { /* keep title file for diagnostics */ } } catch {}
        cleanup(dir); return resolve({ ok: false, error: 'download-failed', detail: '未找到下载产物（仅发现元数据文件：' + (files.join(',') || '无').slice(0, 160) + '）' })
      }
      const file = path.join(dir, playable)
      const base = path.basename(playable, path.extname(playable))
      let realTitle = ''
      try {
        if (fs.existsSync(titleFile)) {
          realTitle = fs.readFileSync(titleFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
        }
      } catch {}
      let stat = null
      try { stat = fs.statSync(file) } catch {}
      stage('download', '下载完成')
      // 标题优先级：yt-dlp 元数据真实标题 > 输出模板名（非 audio 占位时才用）> 空
      const title = realTitle || (base && base !== 'audio' ? base : '')
      let outVideoFile = ''
      let avSync = { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 }
      if (opts.videoToo) {
        // 音画分离：另下视频轨，仅当两轨时长都 >0 且差 <1s 才返回 videoFile；否则丢弃画面证据
        stage('video', '下载画面轨…')
        const vt = await downloadVideoTrack(url, dir, opts)
        if (vt && vt.ok) {
          const dur = await probeAvDurations(file, vt.file)
          const diff = Math.abs((dur.videoDuration || 0) - (dur.audioDuration || 0))
          const okSync = dur.videoDuration > 0 && dur.audioDuration > 0 && diff < 1.0 && dur.videoStreams > 0 && dur.audioStreams > 0
          avSync = { ok: okSync, videoDuration: dur.videoDuration, audioDuration: dur.audioDuration, diff }
          if (okSync) outVideoFile = vt.file
        } else if (vt && vt.canceled) {
          return resolve({ ok: false, canceled: true, error: 'canceled', detail: '用户取消' })
        }
      }
      resolve({
        ok: true, file, dir, title,
        videoFile: outVideoFile,
        avSync,
        bytes: stat ? stat.size : 0,
        cached: false,
      })
    })
  })
}

// ───────────────────────── 结果处理 / 编排辅助 ─────────────────────────

function sanitizeDetail(text) {
  let s = String(text === undefined || text === null ? '' : text)
  s = s.replace(/\b(authorization)\s*[:=]\s*(?:Bearer\s+)?[A-Za-z0-9._~+/=-]+/gi, '$1: [redacted]')
  s = s.replace(/\b(cookie|set-cookie)\s*[:=]\s*[^｜|\r\n]+/gi, '$1: [redacted]')
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  s = s.replace(/([?&](?:token|access_token|auth|key|sign|signature|sig|pairtoken|pair_token|password|pwd)=)[^&#\s]+/gi, '$1[redacted]')
  return s
}

function truncateDetail(text, max = 600) {
  const s = sanitizeDetail(text)
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function cleanupFailedResult(result, opts) {
  if (!result || typeof result !== 'object' || !result.dir) return
  const dir = path.resolve(String(result.dir))
  const cacheDir = typeof opts.cacheDir === 'string' && opts.cacheDir.trim() ? path.resolve(opts.cacheDir.trim()) : ''
  // 绝不删除调用方共享的 cacheDir 根目录；只清理引擎自己的临时目录
  if (cacheDir && dir === cacheDir) return
  const allowedRoots = [path.resolve(os.tmpdir())]
  const safe = allowedRoots.some((root) => dir === root || dir.startsWith(root + path.sep))
  if (!safe) return
  try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

function buildFailureResult(attempts, order) {
  const label = (name) => (name === 'ytdlp' ? 'yt-dlp' : String(name || ''))
  const parts = []
  for (const name of order) {
    const a = attempts.find((x) => x.engine === name)
    if (!a) continue
    if (a.skipped) {
      parts.push(`${label(name)}: ${a.detail || a.error || '不可用'}`)
    } else {
      const r = a.result || {}
      const detail = String(r.detail || r.message || r.error || '未知错误')
      parts.push(`${label(name)}: ${detail}`)
    }
  }
  const detail = truncateDetail(parts.join(' ｜ '), 600)
  const attempted = attempts.filter((a) => !a.skipped)
  if (attempted.length === 0) {
    const single = order.length === 1 ? attempts.find((x) => x.engine === order[0]) : null
    if (single) {
      return {
        ok: false,
        error: 'engine-missing',
        ...(single.reason ? { reason: single.reason } : {}),
        detail,
        engine: single.engine,
      }
    }
    return { ok: false, error: 'engine-missing', detail }
  }
  if (order.length === 1) {
    const a = attempted[0]
    const r = a.result || {}
    return {
      ok: false,
      error: 'download-failed',
      detail,
      engine: a.engine,
      ...(r.reason ? { reason: r.reason } : {}),
    }
  }
  return { ok: false, error: 'download-failed', detail }
}

// ───────────────────────── 第102轮（prompt-099）：真媒体校验 + 原生多线程 Range 直链下载 ─────────────────────────

const MEDIA_TEXT_PREFIX_RE = /^(<!doctype|<html|<\?xml|<head|<body|\{|\[)/i

function sniffMediaKind(file) {
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(64)
    const n = fs.readSync(fd, buf, 0, 64, 0)
    fs.closeSync(fd)
    if (!n) return 'empty'
    const head = buf.subarray(0, n)
    const text = head.toString('utf8').replace(/^\uFEFF/, '').trim()
    if (MEDIA_TEXT_PREFIX_RE.test(text)) return 'text'
    if (n >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4'
    if (n >= 8) {
      const box = head.subarray(4, 8).toString('latin1')
      if (['moov', 'mdat', 'free', 'skip', 'wide', 'styp'].includes(box)) return 'mp4'
    }
    if (n >= 4 && head.subarray(0, 4).toString('latin1') === 'RIFF') return 'riff'
    if (n >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'ebml'
    if (n >= 4 && head.subarray(0, 4).toString('latin1') === 'OggS') return 'ogg'
    if (n >= 3 && head.subarray(0, 3).toString('latin1') === 'ID3') return 'mp3'
    if (n >= 4 && head.subarray(0, 4).toString('latin1') === 'fLaC') return 'flac'
    if (n >= 3 && head.subarray(0, 3).toString('latin1') === 'FLV') return 'flv'
    if (n >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'aac'
    return 'unknown'
  } catch {
    return 'error'
  }
}

function ffprobeMedia(file) {
  return new Promise((resolve) => {
    const ffprobe = path.join(toolsDir(), 'ffprobe.exe')
    if (!fs.existsSync(ffprobe)) return resolve({ ok: false, missing: true })
    try {
      const cp = spawn(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], { windowsHide: true, env: childEnv() })
      let out = ''
      const outDec = new StringDecoder('utf8')
      cp.stdout.on('data', (d) => { out += outDec.write(d) })
      cp.on('error', () => resolve({ ok: false }))
      cp.on('close', (code) => {
        if (code !== 0) return resolve({ ok: false })
        try {
          out += outDec.end()
          const j = JSON.parse(out || '{}')
          const dur = Number(j && j.format && j.format.duration) || 0
          const streams = Array.isArray(j && j.streams) ? j.streams : []
          const hasAv = streams.some((s) => s && (s.codec_type === 'audio' || s.codec_type === 'video'))
          return resolve({ ok: dur > 0 && hasAv, duration: dur, streams: streams.length })
        } catch { resolve({ ok: false }) }
      })
    } catch { resolve({ ok: false }) }
  })
}

// 统一真媒体校验：HTML/JSON/图片/空文件一律判失败（not-media），不得进入转写
async function validateMediaFile(file, opts = {}) {
  try {
    if (!file || !fs.existsSync(file)) return { ok: false, error: 'not-media', detail: '下载产物不存在' }
    const st = fs.statSync(file)
    if (!st.isFile() || st.size <= 0) return { ok: false, error: 'not-media', detail: '下载产物为空文件' }
    const kind = sniffMediaKind(file)
    if (kind === 'text') return { ok: false, error: 'not-media', detail: '下载到的是网页/非媒体文件（HTML/JSON 等），不是视频或音频' }
    if (kind === 'empty') return { ok: false, error: 'not-media', detail: '下载产物为空文件' }
    if (kind === 'unknown') {
      const pr = await ffprobeMedia(file)
      if (!pr.ok) return { ok: false, error: 'not-media', detail: '下载产物不是可播放的音视频（魔数与 ffprobe 校验均未通过）' }
    }
    return { ok: true, kind, bytes: st.size }
  } catch (e) {
    return { ok: false, error: 'not-media', detail: String((e && e.message) || e) }
  }
}

// 原生 Range 分片并行下载（等效 aria2 -x16 -s16 -k1M；不支持 Range 自动回落单连接）；纯 Node、无 GUI、无新依赖
async function downloadDirect(url, opts = {}) {
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : fetch
  const signal = opts.signal
  const stage = (s, t) => { try { if (typeof opts.onStage === 'function') opts.onStage(s, t) } catch {} }
  const useCache = typeof opts.cacheDir === 'string' && opts.cacheDir.trim() !== ''
  const dir = useCache ? path.resolve(opts.cacheDir.trim()) : fs.mkdtempSync(path.join(os.tmpdir(), 'sb-direct-'))
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const ownDir = !useCache
  const cleanupOwn = () => { if (ownDir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} } }
  const headers = Object.assign({
    'user-agent': String(opts.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'),
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
  }, opts.headers && typeof opts.headers === 'object' ? opts.headers : {})
  let file = ''
  try {
    if (signal && signal.aborted) return { ok: false, canceled: true, error: 'canceled', detail: '用户取消' }
    let size = 0
    let rangeOk = false
    let contentType = ''
    let finalUrl = url
    try {
      const hr = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', headers, signal })
      if (hr && hr.ok) {
        finalUrl = hr.url || url
        contentType = String(hr.headers.get('content-type') || '')
        size = Number(hr.headers.get('content-length')) || 0
        rangeOk = /bytes/i.test(String(hr.headers.get('accept-ranges') || ''))
      }
    } catch {}
    if (/text\/html|application\/json|text\/plain/i.test(contentType)) {
      cleanupOwn()
      return { ok: false, error: 'not-media', detail: '下载到的是网页/非媒体文件（Content-Type: ' + contentType + '）' }
    }
    let ext = '.mp4'
    if (/audio\//i.test(contentType)) ext = '.m4a'
    else if (/webm/i.test(contentType)) ext = '.webm'
    file = path.join(dir, String(opts.outName || ('media' + ext)))
    let connections = 1
    let bytes = 0
    if (rangeOk && size >= 2 * 1024 * 1024) {
      const chunkSize = 1024 * 1024
      const totalChunks = Math.ceil(size / chunkSize)
      connections = Math.min(16, totalChunks)
      const fh = await fs.promises.open(file, 'w+')
      try { await fh.truncate(size) } catch {}
      let next = 0
      let doneBytes = 0
      let lastPct = -1
      const worker = async () => {
        while (true) {
          if (signal && signal.aborted) throw Object.assign(new Error('user-aborted'), { name: 'AbortError' })
          const idx = next++
          if (idx >= totalChunks) return
          const start = idx * chunkSize
          const end = Math.min(size - 1, start + chunkSize - 1)
          let ok = false
          let lastErr = null
          for (let attempt = 0; attempt < 3 && !ok; attempt++) {
            try {
              const res = await fetchImpl(finalUrl || url, { method: 'GET', redirect: 'follow', headers: Object.assign({}, headers, { range: `bytes=${start}-${end}` }), signal })
              if (!res || (res.status !== 206 && res.status !== 200)) throw new Error('HTTP ' + (res && res.status))
              const buf = Buffer.from(await res.arrayBuffer())
              const slice = res.status === 200 && buf.length >= (end - start + 1) ? buf.subarray(start, end + 1) : buf
              await fh.write(slice, 0, slice.length, start)
              doneBytes += slice.length
              ok = true
              const pct = Math.min(100, Math.round(doneBytes / size * 100))
              if (pct !== lastPct) { lastPct = pct; stage('download', `下载中 ${pct}%（${connections} 线程 · ${Math.round(doneBytes / 1048576)}/${Math.round(size / 1048576)} MB）`) }
            } catch (e) {
              if (e && (e.name === 'AbortError' || (signal && signal.aborted))) throw Object.assign(new Error('user-aborted'), { name: 'AbortError' })
              lastErr = e
              await new Promise((r) => setTimeout(r, 250 * (attempt + 1)))
            }
          }
          if (!ok) throw new Error('分片下载失败：' + String((lastErr && lastErr.message) || lastErr))
        }
      }
      try { await Promise.all(Array.from({ length: connections }, () => worker())) } finally { try { await fh.close() } catch {} }
      const st = fs.statSync(file)
      if (size && st.size !== size) throw new Error(`下载大小不一致（期望 ${size}，实际 ${st.size}）`)
      bytes = st.size
    } else {
      connections = 1
      const res = await fetchImpl(finalUrl || url, { method: 'GET', redirect: 'follow', headers, signal })
      if (!res || !res.ok) throw new Error('HTTP ' + (res && res.status))
      contentType = String(res.headers.get('content-type') || '') || contentType
      if (/text\/html|application\/json|text\/plain/i.test(contentType)) {
        try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel() } catch {}
        cleanupOwn()
        return { ok: false, error: 'not-media', detail: '下载到的是网页/非媒体文件（Content-Type: ' + contentType + '）' }
      }
      const total = Number(res.headers.get('content-length')) || 0
      const ws = fs.createWriteStream(file)
      let got = 0
      let lastPct = -1
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader()
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (signal && signal.aborted) { try { await reader.cancel() } catch {}; throw Object.assign(new Error('user-aborted'), { name: 'AbortError' }) }
            const b = Buffer.from(value)
            if (!ws.write(b)) await new Promise((r) => ws.once('drain', r))
            got += b.length
            if (total > 0) {
              const pct = Math.min(100, Math.round(got / total * 100))
              if (pct !== lastPct) { lastPct = pct; stage('download', `下载中 ${pct}%`) }
            }
          }
          await new Promise((resolve, reject) => ws.end((err) => err ? reject(err) : resolve()))
        } catch (e) {
          try { ws.destroy() } catch {}
          throw e
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer())
        await new Promise((resolve, reject) => ws.end(buf, (err) => err ? reject(err) : resolve()))
        got = buf.length
      }
      const st = fs.statSync(file)
      if (total > 0 && st.size !== total) throw new Error(`下载大小不一致（期望 ${total}，实际 ${st.size}）`)
      bytes = st.size
    }
    stage('download', connections > 1 ? `下载完成（${connections} 线程并行 · ${bytes} 字节）` : `下载完成（单连接 · ${bytes} 字节）`)
    return { ok: true, file, dir, bytes, contentType, ranges: connections > 1, connections, title: String(opts.title || ''), videoFile: '', cached: false }
  } catch (e) {
    const canceled = Boolean((e && (e.name === 'AbortError' || /user-aborted|abort|cancel/i.test(String(e.message || '')))) || (signal && signal.aborted))
    try { if (file && fs.existsSync(file)) fs.rmSync(file, { force: true }) } catch {}
    cleanupOwn()
    return { ok: false, canceled, error: canceled ? 'canceled' : 'download-failed', detail: String((e && e.message) || e) }
  }
}

// ───────────────────────── 编排器 ─────────────────────────

async function downloadAudio(url, opts = {}) {
  if (/^blob:/i.test(String(url || '').trim())) {
    return { ok: false, error: 'blob-url-unsupported', detail: '扩展嗅探到的是浏览器本地视频流（blob:），无法直接下载；请改用视频页面地址（已被自动替换时请刷新页面重试）' }
  }
  const o = opts && typeof opts === 'object' ? opts : {}
  const stage = (s, t) => { try { if (typeof o.onStage === 'function') o.onStage(s, t) } catch {} }

  const useCache = typeof o.cacheDir === 'string' && o.cacheDir.trim() !== ''
  const cacheDir = useCache ? path.resolve(o.cacheDir.trim()) : ''
  const wantVideoHint = Boolean(o.wantVideo || o.withFrames)
  if (useCache && o.reuse !== false) {
    try { fs.mkdirSync(cacheDir, { recursive: true }) } catch {}
    // wantVideo 时只复用带视频容器的缓存（旧版纯音频缓存跳过，重新下载带画面的视频供抽帧）
    const hit = readCachedDownload(cacheDir, { preferVideo: wantVideoHint })
    if (hit) {
      stage('download', (wantVideoHint ? '复用已缓存视频：' : '复用已缓存音频：') + path.basename(hit.file))
      return {
        ok: true,
        file: hit.file,
        dir: cacheDir,
        title: hit.title,
        videoFile: hit.videoFile || '',
        avSync: { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 },
        bytes: hit.bytes,
        cached: true,
        engine: 'cache',
        warnings: [],
      }
    }
  }

  // 下载只走应用内置纯后台引擎（yt-dlp / 原生 Range 直链 / 抖音解析），不启动任何 GUI（已移除 Ghost Downloader 方案）。
  const dyMod = (() => { try { return require('./douyin') } catch { return null } })()
  const isDouyin = Boolean(dyMod && typeof dyMod.isDouyinUrl === 'function' && dyMod.isDouyinUrl(url))
  let dyFailure = null
  if (isDouyin) {
    stage('download', '识别到抖音链接，使用应用内置解析器（纯后台，不启动任何客户端）…')
    let parsed = null
    try { parsed = await dyMod.resolveDouyin(url, { fetchImpl: o.fetchImpl, timeoutMs: o.douyinTimeoutMs }) } catch (e) { parsed = { ok: false, error: 'douyin-parse-failed', detail: String((e && e.message) || e) } }
    if (parsed && parsed.ok) {
      let playHost = ''
      try { playHost = new URL(parsed.playUrl).hostname } catch {}
      stage('download', `抖音解析成功 aweme_id=${parsed.awemeId} 直链主机=${playHost} 标题=${String(parsed.title || '').slice(0, 40)}`)
      const direct = await downloadDirect(parsed.playUrl, { ...o, title: parsed.title, onStage: stage, outName: 'video.mp4', headers: { 'user-agent': dyMod.MOBILE_UA } })
      if (direct && direct.ok) {
        const val = await validateMediaFile(direct.file)
        if (val.ok) {
          return {
            ...direct,
            ok: true,
            title: parsed.title || direct.title || '',
            videoFile: '',
            engine: 'douyin',
            douyin: { awemeId: parsed.awemeId, host: playHost, durationMs: parsed.durationMs },
            cached: false,
            avSync: { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 },
            warnings: [],
          }
        }
        try { if (direct.file) fs.rmSync(direct.file, { force: true }) } catch {}
        dyFailure = { ok: false, error: 'not-media', detail: String(val.detail || '抖音下载产物不是可播放视频') }
      } else if (direct && direct.canceled) {
        return { ...direct, ok: false, error: 'canceled', detail: '用户取消' }
      } else {
        dyFailure = { ok: false, error: 'download-failed', detail: '抖音直链下载失败：' + String((direct && direct.detail) || '未知原因') }
      }
    } else {
      dyFailure = { ok: false, error: (parsed && parsed.error) || 'douyin-parse-failed', detail: String((parsed && parsed.detail) || '抖音链接解析失败') }
    }
    stage('download', '抖音专用解析/直链未成功：' + String(dyFailure.detail || dyFailure.error).slice(0, 140) + '；尝试通用引擎兜底…')
  }

  // 直链媒体（如学习通 cldisk 的 .mp4 签名链接）：优先用内置多线程 Range 直下，并带页面 Referer 与浏览器 UA，避免 yt-dlp 被 CDN 403
  if (isDirectMediaUrl(url)) {
    stage('download', '识别到直链视频，使用应用内置多线程下载（带 Referer/UA）…')
    const ref = requestReferer(url, o)
    const headersIn = o.headers && typeof o.headers === 'object' ? { ...o.headers } : {}
    if (!headersIn.referer && !headersIn.Referer && ref) headersIn.Referer = ref
    if (!headersIn['user-agent'] && !headersIn['User-Agent']) headersIn['user-agent'] = BROWSER_UA
    let direct = null
    try {
      direct = await downloadDirect(url, { ...o, onStage: stage, headers: headersIn, outName: o.outName || 'video.mp4' })
    } catch (e) {
      direct = { ok: false, error: 'download-failed', detail: String((e && e.message) || e) }
    }
    if (direct && direct.ok) {
      const val = await validateMediaFile(direct.file)
      if (val.ok) {
        stage('download', '下载完成（直链多线程）')
        return {
          ...direct,
          ok: true,
          engine: 'direct',
          title: String(o.title || direct.title || ''),
          videoFile: '',
          cached: false,
          avSync: { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 },
          warnings: [],
        }
      }
      try { if (direct.file) fs.rmSync(direct.file, { force: true }) } catch {}
      stage('download', '直链下载产物校验未通过，尝试通用引擎兜底…')
    } else if (direct && direct.canceled) {
      return { ok: false, canceled: true, error: 'canceled', detail: (direct && direct.detail) || '用户取消' }
    } else {
      cleanupFailedResult(direct, o)
      stage('download', '直链下载失败（' + String((direct && (direct.detail || direct.error)) || '未知原因').slice(0, 100) + '），尝试通用引擎兜底…')
    }
  }

  const order = ['ytdlp']
  const injected = o._backends && typeof o._backends === 'object' ? o._backends : {}
  const backends = {
    ytdlp: typeof injected.ytdlp === 'function' ? injected.ytdlp : downloadWithYtdlp,
  }
  const ytOk = ytdlpAvailable(o)
  const attempts = []

  for (const name of order) {
    if (o.signal && o.signal.aborted) {
      return { ok: false, canceled: true, error: 'canceled', detail: '用户取消' }
    }
    if (name === 'ytdlp') {
      if (!ytOk) {
        attempts.push({ engine: 'ytdlp', skipped: true, error: 'engine-missing', detail: '缺少下载引擎（tools/yt-dlp.exe 或 ffmpeg.exe）' })
        continue
      }
    }

    let r = null
    try {
      r = await backends.ytdlp(url, o)
    } catch (e) {
      r = { ok: false, error: 'download-failed', detail: String((e && e.message) || e) }
    }

    if (r && r.ok) {
      const val = await validateMediaFile(r && r.file)
      if (!val.ok) {
        cleanupFailedResult(r, o)
        attempts.push({ engine: 'ytdlp', result: { ok: false, error: 'not-media', detail: val.detail } })
        continue
      }
      return {
        ...r,
        ok: true,
        engine: 'yt-dlp',
        warnings: Array.isArray(r.warnings) ? r.warnings : [],
        cached: Boolean(r.cached),
        avSync: r.avSync || { ok: false, videoDuration: 0, audioDuration: 0, diff: 0 },
      }
    }

    // 用户主动取消
    if ((r && r.canceled) || (o.signal && o.signal.aborted)) {
      cleanupFailedResult(r, o)
      return {
        ok: false,
        canceled: true,
        error: 'canceled',
        detail: (r && r.detail) || '用户取消',
        ...(r && r.engine ? { engine: r.engine } : {}),
      }
    }

    // 清理失败引擎的临时目录
    cleanupFailedResult(r, o)
    attempts.push({ engine: name, result: r || {} })
  }

  if (isDouyin && dyFailure) {
    const extra = attempts.filter((a) => a.result && a.result.detail).map((a) => a.result.detail).join(' ｜ ')
    return {
      ok: false,
      error: dyFailure.error === 'not-media' ? 'not-media' : (dyFailure.error === 'download-failed' ? 'download-failed' : 'douyin-parse-failed'),
      detail: truncateDetail(String(dyFailure.detail || '抖音链接解析失败') + (extra ? ' ｜ 通用引擎：' + extra : ''), 600),
      engine: 'douyin',
    }
  }
  const notMedia = attempts.find((a) => a.result && a.result.error === 'not-media')
  if (notMedia) return { ok: false, error: 'not-media', detail: String(notMedia.result.detail || '下载到的是网页/非媒体文件') }
  return buildFailureResult(attempts, order)
}

module.exports = {
  YTDLP_EXE,
  isReady,
  looksLikeUrl,
  extractUrl,
  parsePercent,
  downloadAudio,
  downloadDirect,
  validateMediaFile,
  sniffMediaKind,
  probeAvDurations,
  cleanup,
  // 额外能力（向后兼容扩展）
  getEngineStatus,
  _internal: { downloadWithYtdlp, readDownloadSettings, readCachedDownload, normalizeEngineSetting },
}
