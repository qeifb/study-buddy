'use strict'

// 媒体日志层：日志命名/列表（沿用原已有契约）+ 媒体转写链路扩展
// （本地视频/音频 → 语音转写 → 与课程日志同构的 .md 日志，写入媒体日志目录）。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const paths = require('./paths')

// 设置里的加速档位 / GPU 档位 → transcribe.py 参数（cpu 强制 CPU，gpu 强制 DirectML，auto 自动）
function readTransOptions() {
  try {
    const s = require('./settings').getAll() || {}
    const speed = ['performance', 'balanced', 'quiet'].includes(String(s.transSpeed)) ? String(s.transSpeed) : 'balanced'
    const mode = ['auto', 'gpu', 'cpu'].includes(String(s.accelMode)) ? String(s.accelMode) : 'auto'
    const device = mode === 'gpu' ? 'dml' : mode === 'cpu' ? 'cpu' : 'auto'
    return { speed, device, mode }
  } catch {
    return { speed: 'balanced', device: 'auto', mode: 'auto' }
  }
}

const MEDIA_META_BYTES = 2048
const SAFE_NAME_MAX = 24
const RAW_MD_RE = /\.raw\.md$/i
const BAK_MD_RE = /\.bak[-\dT:.]*\.md$/i
const MEDIA_KIND_RE = /^- 类型：([^\r\n]*转写)/m
const STAMP_SUFFIX_RE = /\d{2}-\d{2} \d{6}(-\d+)?$/
const MEDIA_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.flv', '.wmv', '.webm', '.ts', '.m4v', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma'])
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.flv', '.wmv', '.webm', '.ts', '.m4v'])
const END_MARK = '<!-- @@TRANSCRIPT-END@@ -->'

function pad2(n) { return String(n).padStart(2, '0') }

// 媒体日志短名：清洗非法文件名字符、上限 24 字符（超出取前 23 字 + '…'）
function safeName(input) {
  let s = String(input === undefined || input === null ? '' : input)
  s = s.replace(/[\r\n\t]+/g, ' ')
  s = s.replace(/[\\/:*?"<>|]/g, ' ')
  s = s.replace(/\s+/g, ' ')
  s = s.trim()
  s = s.replace(/[. ]+$/g, '')
  if (!s) return '未命名'
  const chars = Array.from(s)
  if (chars.length <= SAFE_NAME_MAX) return s
  return `${chars.slice(0, SAFE_NAME_MAX - 1).join('')}…`
}

// 本地时间 MM-DD HHMMSS
function shortStamp(date) {
  const d = date instanceof Date ? date : new Date()
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
}

// <LOG_DIR>/<safeName(base)>[ <MM-DD HHMMSS>].md；同名同秒冲突追加 -2…-99
function mediaLogPath(notesDir, base, opts) {
  const dir = notesDir || paths.getLogsDir()
  const o = opts && typeof opts === 'object' ? opts : {}
  const date = o.date instanceof Date ? o.date : new Date()
  const rawBase = String(base === undefined || base === null ? '' : base).trim()
  const name = safeName(rawBase)
  const hasStamp = STAMP_SUFFIX_RE.test(rawBase) || STAMP_SUFFIX_RE.test(name)
  const stem = hasStamp ? name : `${name} ${shortStamp(date)}`
  const first = path.join(dir, `${stem}.md`)
  if (!fs.existsSync(first)) return first
  for (let i = 2; i <= 99; i++) {
    const next = path.join(dir, `${stem}-${i}.md`)
    if (!fs.existsSync(next)) return next
  }
  return path.join(dir, `${stem}-99.md`)
}

function readHead(file, maxBytes) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(maxBytes)
    const n = fs.readSync(fd, buf, 0, maxBytes, 0)
    let head = buf.slice(0, n).toString('utf8')
    if (head.charCodeAt(0) === 0xFEFF) head = head.slice(1)
    return head.replace(/\r\n/g, '\n')
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}

// 只扫媒体日志目录顶层普通 .md；跳过 .bak-* / Total.md / .raw.md；要求头含「- 类型：…转写」
function listMediaLogs(notesDir) {
  const dir = path.resolve(notesDir || paths.getLogsDir())
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return []
    throw err
  }
  const out = []
  for (const ent of entries) {
    if (!ent.isFile()) continue
    const name = ent.name
    if (!/\.md$/i.test(name)) continue
    if (name === 'Total.md') continue
    if (RAW_MD_RE.test(name) || BAK_MD_RE.test(name)) continue
    const file = path.join(dir, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      const head = readHead(file, MEDIA_META_BYTES)
      if (head === null) continue
      if (!MEDIA_KIND_RE.test(head)) continue
      const tm = head.match(/^#[ \t]+(.+)$/m)
      const dm = head.match(/^- 时长：(.+)$/m)
      const sm = head.match(/^- 转写段数：(\d+)/m)
      const srcm = head.match(/^- 来源文件：(.+)$/m)
      const fallbackTitle = name.replace(/\.md$/i, '')
      out.push({
        file, name,
        title: (tm && tm[1].trim()) || fallbackTitle,
        duration: dm ? dm[1].trim() : '',
        segments: sm ? (parseInt(sm[1], 10) || 0) : 0,
        source: srcm ? srcm[1].trim() : '',
        kind: 'media',
        mtime: stat.mtimeMs,
      })
    } catch {}
  }
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
  return out
}

// ───────────── 以下为媒体转写链路扩展 ─────────────

function toolsDir() {
  const candidates = [
    process.env.STUDY_BUDDY_TOOLS && path.resolve(process.env.STUDY_BUDDY_TOOLS),
    path.join(paths.getRoot(), 'tools'),
    path.resolve(paths.APP_DIR, '..', 'tools'),
    process.resourcesPath ? path.join(process.resourcesPath, 'tools') : '',
  ].filter(Boolean)
  for (const d of candidates) { try { if (fs.existsSync(d)) return d } catch {} }
  return candidates[0] || ''
}

function isMediaFile(file) { return MEDIA_EXTS.has(path.extname(String(file || '')).toLowerCase()) }
function isVideoFile(file) { return VIDEO_EXTS.has(path.extname(String(file || '')).toLowerCase()) }

function fmtTs(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(n / 3600)
  const m = Math.floor((n % 3600) / 60)
  const s = n % 60
  return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`
}
function fmtDuration(sec) {
  const n = Math.max(0, Number(sec) || 0)
  const total = Math.floor(n)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}:${pad2(m)}:${pad2(s)}`
  return `${pad2(m)}:${pad2(s)}`
}

function probeDurationSec(file) {
  return new Promise((resolve) => {
    const ffprobe = path.join(toolsDir(), 'ffprobe.exe')
    if (!fs.existsSync(ffprobe)) return resolve(0)
    const args = ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', String(file)]
    const cp = spawn(ffprobe, args, { windowsHide: true })
    let out = ''
    cp.stdout.on('data', (d) => { out += String(d) })
    cp.on('error', () => resolve(0))
    cp.on('close', () => { const n = parseFloat(out.trim()); resolve(Number.isFinite(n) && n > 0 ? n : 0) })
  })
}

function writeMediaLog(notesDir, opts = {}) {
  const title = safeName(opts.title || (opts.file ? path.basename(String(opts.file), path.extname(String(opts.file))) : '未命名'))
  const outFile = opts.logPath || mediaLogPath(notesDir || opts.notesDir, title, { date: opts.date })
  const dir = path.dirname(outFile)
  fs.mkdirSync(dir, { recursive: true })
  const segments = Array.isArray(opts.segments) ? opts.segments : []
  const duration = opts.duration ? fmtDuration(opts.duration) : fmtDuration(0)
  const sourceName = opts.source || (opts.file ? path.basename(String(opts.file)) : '')
  const lines = []
  lines.push(`# ${title}`)
  lines.push('')
  lines.push(`- 类型：${opts.video === false ? '音频' : '视频'}转写`)
  lines.push(`- 时长：${duration}`)
  lines.push(`- 转写段数：${segments.length}`)
  if (sourceName) lines.push(`- 来源文件：${sourceName}`)
  lines.push(`- 生成时间：${new Date().toISOString()}`)
  lines.push('')
  lines.push('## 转写稿')
  lines.push('')
  for (const seg of segments) {
    const sec = Number(seg.start !== undefined ? seg.start : seg.sec) || 0
    const text = String(seg.text || '').trim()
    if (!text) continue
    lines.push(`- [${fmtTs(sec)}] ${text}`)
  }
  lines.push('')
  lines.push(END_MARK)
  lines.push('')
  fs.writeFileSync(outFile, lines.join('\n'), 'utf8')
  return { ok: true, file: outFile, title, segments: segments.length, duration }
}

function appendFrameSection(logPath, frameSection) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return { ok: false, error: '日志不存在' }
    let body = fs.readFileSync(logPath, 'utf8')
    if (!frameSection) return { ok: true, file: logPath, appended: false }
    const text = String(frameSection).trim()
    if (!text) return { ok: true, file: logPath, appended: false }
    const marker = '<!-- @@FRAME-OBSERVATION@@ -->'
    if (body.includes(marker)) return { ok: true, file: logPath, appended: false }
    body = body.replace(END_MARK, `${marker}\n${text}\n\n${END_MARK}`)
    if (!body.includes(marker)) body += `\n${marker}\n${text}\n`
    fs.writeFileSync(logPath, body, 'utf8')
    return { ok: true, file: logPath, appended: true }
  } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
}

function parseTranscribeJson(raw, mediaPath) {
  let data = null
  try { data = JSON.parse(String(raw || '{}')) } catch {}
  const list = Array.isArray(data) ? data : (data && (data.segments || data.result || data.items)) || []
  const segs = []
  if (Array.isArray(list)) {
    for (const it of list) {
      if (!it) continue
      if (typeof it === 'string') { segs.push({ start: 0, text: it }); continue }
      const text = String(it.text || it.transcript || it.content || '').trim()
      if (!text) continue
      const start = Number(it.start !== undefined ? it.start : (it.begin !== undefined ? it.begin : it.sec)) || 0
      segs.push({ start, text })
    }
  }
  return segs
}

// ───────────── 视频帧描述器组合（vframe 抽帧 → OCR/识图 chat → B15 vision 对照） ─────────────
function loadVframe() { try { return require('./vframe') } catch { return null } }
function loadVision() { try { return require('./vision-understanding') } catch { return null } }

// 默认 chat：走 core/ai.chat（payload.image → prepareImageInput → recognizeImage/OCR 或视觉模型），与 B15 注入的 deps.chat 同形
function loadFrameChat(opts = {}) {
  if (typeof opts.chat === 'function') return opts.chat
  try {
    const ai = require('./ai')
    if (ai && typeof ai.chat === 'function') {
      const readSettings = typeof opts.readSettings === 'function' ? opts.readSettings : undefined
      const log = typeof opts.log === 'function' ? opts.log : undefined
      return (payload) => ai.chat(payload, { readSettings, log })
    }
  } catch {}
  return null
}

// 组装可供 proofread.verifyAndRepairLog frameDescFn 使用的描述器（零参调用 → 帧观察文本）
function makeVideoFrameDescriber(videoPath, opts = {}) {
  if (typeof opts.frameDescFn === 'function') return opts.frameDescFn
  const vf = loadVframe()
  if (!vf || typeof vf.makeFrameDescFn !== 'function') return null
  const chat = loadFrameChat(opts)
  if (!chat && typeof opts.describeFn !== 'function') return null
  return vf.makeFrameDescFn({
    videoPath, mediaPath: videoPath,
    chat, describeFn: opts.describeFn, visionModel: opts.visionModel,
    maxFrames: opts.maxFrames, outDir: opts.outDir, log: opts.log,
    ...(opts.vframeOpts && typeof opts.vframeOpts === 'object' ? opts.vframeOpts : {}),
  })
}

// 视频抽帧+逐帧描述（可选接入 B15 vision.analyzeVideoVision），并写入日志对应区块。
// opts: { chat?, describeFn?, frameDescFn?, readSettings?, title?, segments?, logPath?, vision?|analyzeVision?, maxFrames?, log? }
function describeVideo(videoPath, opts = {}) {
  return (async () => {
    const vf = loadVframe()
    if (!vf || typeof vf.extractOnly !== 'function') return { ok: false, error: 'vframe-missing' }
    if (!videoPath || !fs.existsSync(videoPath)) return { ok: false, error: 'video-not-found' }
    const chat = loadFrameChat(opts)
    let framesRes = null
    let frameEvidence = ''
    let descError = ''
    if (typeof opts.frameDescFn === 'function') {
      try {
        const raw = await opts.frameDescFn()
        if (typeof raw === 'string') frameEvidence = raw.trim()
        else if (raw && typeof raw === 'object') {
          framesRes = raw
          frameEvidence = String(raw.text || (Array.isArray(raw.observations) ? raw.observations.map((o) => o.line || (o.ts !== undefined ? vf._internal.fmtEvidenceLine(o.ts, o.text || '') : '')).filter(Boolean).join('\n') : '')).trim()
        }
      } catch (e) { descError = String((e && e.message) || e) }
    } else if (chat || typeof opts.describeFn === 'function') {
      try {
        const fn = vf.makeFrameDescFn({
          videoPath, mediaPath: videoPath, chat, describeFn: opts.describeFn, visionModel: opts.visionModel,
          maxFrames: opts.maxFrames, outDir: opts.outDir, log: opts.log, returnObject: true,
        })
        const raw = await fn()
        if (raw && typeof raw === 'object') {
          framesRes = raw
          frameEvidence = String(raw.text || '').trim()
          if (raw.ok === false && !descError) descError = String(raw.error || 'frame-desc-failed')
        }
      } catch (e) { descError = String((e && e.message) || e) }
    } else {
      return { ok: false, error: 'no-describer' }
    }
    const observations = (framesRes && Array.isArray(framesRes.observations)) ? framesRes.observations : []
    const errors = (framesRes && Array.isArray(framesRes.errors)) ? framesRes.errors : []
    const frames = (framesRes && Array.isArray(framesRes.frames)) ? framesRes.frames : []
    if (!frameEvidence) {
      return { ok: false, error: descError || 'no-frame-evidence', frames, observations, errors }
    }
    // 写帧观察区块：优先 B15 upsertFrameObservation（标准区块头），失败退回 appendFrameSection
    let frameAttached = false
    if (opts.logPath && fs.existsSync(opts.logPath)) {
      const vis = loadVision()
      try {
        if (vis && typeof vis.upsertFrameObservation === 'function') { vis.upsertFrameObservation(opts.logPath, frameEvidence); frameAttached = true }
        else { const r = appendFrameSection(opts.logPath, frameEvidence); frameAttached = !!(r && r.ok) }
      } catch {
        try { const r = appendFrameSection(opts.logPath, frameEvidence); frameAttached = !!(r && r.ok) } catch {}
      }
    }
    // 可选：视频内容理解（与 B15 analyzeVideoVision 接口一致）
    let vision = null
    let visionText = ''
    let visionAttached = false
    if (opts.vision || opts.analyzeVision) {
      const vis = loadVision()
      if (vis && typeof vis.analyzeVideoVision === 'function' && chat) {
        try {
          const va = await vis.analyzeVideoVision({
            chat,
            title: opts.title || safeName(path.basename(videoPath, path.extname(videoPath))),
            segments: Array.isArray(opts.segments) ? opts.segments : [],
            frameEvidence,
            log: opts.log,
          })
          if (va && va.ok) {
            vision = va
            visionText = typeof vis.formatVisionUnderstanding === 'function' ? String(vis.formatVisionUnderstanding(va) || '') : ''
            if (opts.logPath && visionText && fs.existsSync(opts.logPath)) {
              try {
                if (typeof vis.upsertVisionUnderstanding === 'function') { vis.upsertVisionUnderstanding(opts.logPath, visionText); visionAttached = true }
                else if (typeof vis.appendVisionUnderstanding === 'function') { vis.appendVisionUnderstanding(opts.logPath, visionText); visionAttached = true }
              } catch {}
            }
          } else if (va && va.error && !descError) descError = String(va.error)
        } catch (e) { descError = String((e && e.message) || e) }
      }
    }
    return {
      ok: true, frameEvidence, text: frameEvidence, observations, frames, errors,
      frameAttached, vision, visionText, visionAttached,
      ...(descError ? { warning: descError } : {}),
    }
  })()
}

// 本地媒体转写：ffprobe 时长 → 单次 transcribe.py（SenseVoice）→ 写媒体日志。
// opts: {file, title?, notesDir?, onProgress?(stage,msg), signal?, language?, device?, timeoutMs?,
//        withFrames?|frameDescFn?|chat?|describeFn?|vision?|analyzeVision? → 视频同时抽帧+逐帧描述+可选视频理解}
function transcribeMedia(mediaPath, opts = {}) {
  return new Promise((resolve) => {
    const file = String(mediaPath || opts.file || '')
    // 规格 5.9.3 四项边界校验：file-not-found / not-a-file / empty-file / unsupported-format
    let _st = null
    try { _st = fs.statSync(file) } catch { return resolve({ ok: false, error: 'file-not-found', message: '找不到这个文件' }) }
    if (!file || !_st || !_st.isFile()) return resolve({ ok: false, error: 'not-a-file', message: '选中的不是文件（可能是文件夹）' })
    if (_st.size <= 0) return resolve({ ok: false, error: 'empty-file', message: '这个文件是 0 字节，没有内容可转写' })
    const ext = path.extname(file).toLowerCase()
    if (!MEDIA_EXTS.has(ext)) return resolve({ ok: false, error: 'unsupported-format', message: `不支持的文件格式：${ext || '（无扩展名）'}` })
    const tools = toolsDir()
    const py = [path.join(tools, 'pyenv', 'Scripts', 'python.exe'), path.join(tools, 'pyenv', 'python.exe')].find((c) => { try { return fs.existsSync(c) } catch { return false } }) || path.join(tools, 'pyenv', 'Scripts', 'python.exe')
    const script = path.join(tools, 'transcribe.py')
    const modelDir = path.join(tools, 'models', 'sensevoice-small')
    if (!fs.existsSync(py)) return resolve({ ok: false, error: `缺少语音转写运行环境：${py}（请在「设置 → 其他设置 → 安装 / 修复转写环境」配置系统环境）` })
    if (!fs.existsSync(script)) return resolve({ ok: false, error: `缺少转写脚本：${script}` })
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-media-'))
    const outJson = path.join(tmpDir, 'result.json')
    const trans = readTransOptions()
    const device = opts.device || trans.device
    const speed = opts.speed || trans.speed
    const args = [script, file, '--out', outJson, '--language', opts.language || 'auto', '--device', device, '--speed', speed]
    if (fs.existsSync(modelDir)) args.push('--sensevoice-dir', modelDir)
    // 第104轮补充：启动前已取消 → 不启动子进程
    if (opts.signal && opts.signal.aborted) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
      return resolve({ ok: false, canceled: true, error: 'canceled' })
    }
    const cp = spawn(py, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    let stderr = ''
    let stderrLine = ''
    let stopped = false
    let canceledByUser = false
    let timedOut = false
    let settled = false
    let timer = null
    const progress = (stage, msg) => { try { if (typeof opts.onProgress === 'function') opts.onProgress(stage, msg) } catch {} }
    const finishOnce = (r) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    // 取消/超时必须真正结束转写进程（Windows 直接 kill 可能遗留子进程，补 taskkill /T /F）
    const killTree = () => {
      stopped = true
      try { cp.kill() } catch {}
      try {
        if (process.platform === 'win32' && cp.pid) {
          const tk = spawn('taskkill', ['/PID', String(cp.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          tk.on('error', () => {})
        } else {
          try { cp.kill('SIGKILL') } catch {}
        }
      } catch {}
    }
    const onAbort = () => { canceledByUser = true; killTree() }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
    cp.stderr.on('data', (d) => {
      const text = String(d)
      stderr = (stderr + text).slice(-4000)
      stderrLine += text
      const lines = stderrLine.split(/\r?\n/)
      stderrLine = lines.pop() || ''
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        if (/SenseVoice｜|加速档位|模型就绪|解码音频|转写完成/.test(line)) progress('transcribe', line.slice(0, 120))
      }
    })
    timer = setTimeout(() => { timedOut = true; killTree() }, Number(opts.timeoutMs) || 30 * 60000)
    progress('probe', '探测时长')
    const isCanceledNow = () => canceledByUser || Boolean(opts.signal && opts.signal.aborted)
    const durationPromise = Promise.resolve(probeDurationSec(file)).then((d) => {
      const dur = Number(d) || 0
      if (!isCanceledNow()) progress('transcribe', `正在转写音频（SenseVoice · 设备 ${device} · 档位 ${speed}）…`)
      return dur
    }).catch(() => 0)
    // 先同步注册 close 监听：避免探测期间或早期取消时子进程已退出、close 丢失导致 Promise 永不结束（取消后任务卡死/锁不释放）
    cp.on('close', (code) => {
      // 用户取消：立即收尾（不等 ffprobe 探测结果），清理临时文件且绝不写日志
      if (isCanceledNow()) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
        return finishOnce({ ok: false, canceled: true, error: 'canceled' })
      }
      if (timedOut) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
        return finishOnce({ ok: false, error: '转写超时（已终止转写进程）' })
      }
      durationPromise.then((duration) => {
        if (isCanceledNow()) {
          try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
          return finishOnce({ ok: false, canceled: true, error: 'canceled' })
        }
        let raw = ''
        try { if (fs.existsSync(outJson)) raw = fs.readFileSync(outJson, 'utf8') } catch {}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
        if (code !== 0) return finishOnce({ ok: false, error: (stderr.trim().split(/\r?\n/).pop() || `转写进程退出码 ${code}`).slice(0, 300), duration })
        const segments = parseTranscribeJson(raw, file)
        const title = opts.title || safeName(path.basename(file, path.extname(file)))
        const isVideo = isVideoFile(file)
        // 落盘前再确认未取消：用户已取消时绝不继续写课程日志
        if (isCanceledNow()) return finishOnce({ ok: false, canceled: true, error: 'canceled' })
        progress('save', '正在写入课程日志…')
        const written = writeMediaLog(opts.notesDir || paths.getLogsDir(), {
          title, segments, duration, file, video: isVideo, source: path.basename(file),
        })
        progress('done', `转写稿已保存：${path.basename(written.file || '')}（${segments.length} 段）`)
        const done = { ok: true, file: written.file, title, duration, segments: segments.length, chars: segments.reduce((a, s) => a + String(s.text || '').length, 0), segmentList: segments }
        const wantFrames = isVideo && (opts.withFrames || typeof opts.frameDescFn === 'function' || typeof opts.chat === 'function' || typeof opts.describeFn === 'function' || opts.vision || opts.analyzeVision)
        if (!wantFrames) return finishOnce(done)
        // 视频链路：抽帧 → frameDescFn/recognizeImage 描述器 → 写画面观察区块 →（可选）B15 视频内容理解
        describeVideo(file, { ...opts, title, segments, logPath: written.file }).then((fr) => {
          if (fr && fr.ok) {
            Object.assign(done, {
              frameEvidence: fr.frameEvidence, frameText: fr.frameEvidence,
              frameObservations: fr.observations || [], frameErrors: fr.errors || [],
              frameAttached: !!fr.frameAttached,
              ...(fr.vision ? { vision: fr.vision, visionText: fr.visionText || '', visionAttached: !!fr.visionAttached } : {}),
            })
            if (fr.warning) done.frameWarning = fr.warning
          } else {
            done.frameError = (fr && fr.error) || 'frame-desc-failed'
          }
          if (isCanceledNow()) return finishOnce({ ok: false, canceled: true, error: 'canceled' })
          finishOnce(done)
        }).catch((e) => { done.frameError = String((e && e.message) || e); finishOnce(done) })
      })
    })
    cp.on('error', (e) => { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}; finishOnce({ ok: false, error: String(e && e.message || e) }) })
  })
}

const MEDIA_LOGS_DIR = paths.getLogsDir()

module.exports = {
  MEDIA_META_BYTES,
  SAFE_NAME_MAX,
  MEDIA_EXTS,
  MEDIA_LOGS_DIR,
  safeName,
  shortStamp,
  mediaLogPath,
  listMediaLogs,
  isMediaFile,
  isVideoFile,
  fmtTs,
  fmtDuration,
  probeDurationSec,
  writeMediaLog,
  appendFrameSection,
  transcribeMedia,
  makeVideoFrameDescriber,
  describeVideo,
}
