'use strict'

// 视频抽帧 + 逐帧画面观察（B06 媒体链路）
// 对齐原版导出形状：
//   extractFrames(videoPath, opts) -> {ok, frames:[{idx,ts,file(basename),path,abs,bytes}], outdir, dir, duration}
//   extractOnly(mediaPath, opts)   -> 同上（带 stop 句柄与日志心跳）
//   framesToImages(frames)         -> [{ts,url:'data:image/jpeg;base64,...'}]
//   describeFrames({chat, frames, visionModel, maxTokens, onError}) -> Promise<string>
//   describeOnly(ex, opts)         -> Promise<string>（吃 extractOnly 产物，识图后清理帧目录）
//   makeFrameDescFn({mediaPath|videoPath, chat, describeFn, ...}) -> async () => string（【mm:ss】画面：…）
//   parseFrameObservation(raw)     -> {text:[], visual:[], parsed}
//   cleanup(outdir)
// 额外保留 opts.returnObject 给 B06 内部链路拿结构化结果（observations/errors）。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

function toolsDir() {
  const cands = [
    process.env.STUDY_BUDDY_TOOLS_DIR && path.resolve(process.env.STUDY_BUDDY_TOOLS_DIR),
    process.env.STUDY_BUDDY_TOOLS && path.resolve(process.env.STUDY_BUDDY_TOOLS),
    path.join(require('./paths').getRoot(), 'tools'),
    path.resolve(__dirname, '..', '..', 'tools'),
    process.resourcesPath ? path.join(process.resourcesPath, 'tools') : '',
  ].filter(Boolean)
  for (const d of cands) { try { if (fs.existsSync(d)) return d } catch {} }
  return cands[0] || ''
}

function mmss(sec) {
  const n = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(n / 60)
  const ss = n % 60
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
}
function fmtEvidenceLine(ts, text) {
  return `【${mmss(ts)}】画面：${String(text || '').trim()}`
}

function cleanup(outdir) {
  try { if (outdir) fs.rmSync(outdir, { recursive: true, force: true }) } catch {}
}

// 仅抽帧（不调模型）：返回 {ok, frames:[{idx,ts,file(文件名),name,path,abs,bytes,reason}], outdir, dir, duration}
function extractFrames(videoPath, opts = {}) {
  return new Promise((resolve) => {
    const tools = toolsDir()
    const py = [path.join(tools, 'pyenv', 'Scripts', 'python.exe'), path.join(tools, 'pyenv', 'python.exe')].find((c) => { try { return fs.existsSync(c) } catch { return false } }) || path.join(tools, 'pyenv', 'Scripts', 'python.exe')
    const script = path.join(tools, 'vframe_extract.py')
    const outDir = opts.outdir || opts.outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sb-vframes-'))
    if (!fs.existsSync(py) || !fs.existsSync(script)) return resolve({ ok: false, error: 'vframe-runtime-missing', frames: [], outdir: outDir, dir: outDir })
    if (!videoPath || !fs.existsSync(videoPath)) return resolve({ ok: false, error: 'video-not-found', frames: [], outdir: outDir, dir: outDir })
    try { fs.mkdirSync(outDir, { recursive: true }) } catch {}
    const maxFrames = Number(opts.maxFrames) || 12
    const cp = spawn(py, [script, String(videoPath), outDir, String(maxFrames)], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
    let out = ''
    let err = ''
    let settled = false
    try { if (typeof opts._onSpawn === 'function') opts._onSpawn(cp) } catch {}
    const timer = setTimeout(() => { try { cp.kill() } catch {}; if (!settled) { settled = true; resolve({ ok: false, error: '抽帧超时', frames: [], outdir: outDir, dir: outDir }) } }, Number(opts.timeoutMs) || 180000)
    const onAbort = () => { try { cp.kill() } catch {}; if (!settled) { settled = true; resolve({ ok: false, canceled: true, error: 'canceled', frames: [], outdir: outDir, dir: outDir }) } }
    if (opts.signal) { if (opts.signal.aborted) onAbort(); else opts.signal.addEventListener('abort', onAbort, { once: true }) }
    cp.stdout.on('data', (d) => { out = (out + String(d)).slice(-200000) })
    cp.stderr.on('data', (d) => { err = (err + String(d)).slice(-3000) })
    cp.on('error', (e) => { clearTimeout(timer); if (!settled) { settled = true; resolve({ ok: false, error: String((e && e.message) || e), frames: [], outdir: outDir, dir: outDir }) } })
    cp.on('close', (code) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (code !== 0) return resolve({ ok: false, error: (err.trim().split(/\r?\n/).pop() || `抽帧退出码 ${code}`).slice(0, 240), frames: [], outdir: outDir, dir: outDir })
      let data = null
      const lines = out.trim().split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i--) { try { data = JSON.parse(lines[i]); break } catch {} }
      if (!data || !Array.isArray(data.frames)) return resolve({ ok: false, error: '抽帧输出无法解析', frames: [], outdir: outDir, dir: outDir })
      const frames = data.frames.map((f, i) => {
        const name = path.basename(String(f.file || ''))
        const abs = path.join(outDir, name)
        return { idx: f.idx || i + 1, ts: Number(f.ts) || 0, file: name, name, path: abs, abs, bytes: f.bytes || 0, reason: f.reason || '' }
      })
      resolve({ ok: true, frames, outdir: outDir, dir: outDir, duration: Number(data.duration) || 0, saved: frames.length, mode: data.mode || 'seek', raw: data })
    })
  })
}

// 只抽帧（带日志心跳与 stop 句柄，成功不删帧，清理交给 describeOnly / 调用方）
function extractOnly(mediaPath, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : null
  const say = (m) => { try { if (log) log(m) } catch {} }
  say('[vframe] 抽帧识别中')
  let child = null
  let stopped = false
  const p = extractFrames(mediaPath, {
    ...opts,
    _onSpawn: (c) => {
      child = c
      if (stopped) { try { c.kill() } catch {} }
      try { if (typeof opts._onSpawn === 'function') opts._onSpawn(c) } catch {}
    },
  })
  // 取消句柄：立即终止抽帧进程并清掉本次帧目录（提供 outdir 由调用方决定）
  try {
    p.stop = () => {
      if (stopped) return
      stopped = true
      try { if (child) child.kill() } catch {}
      if (opts.outdir || opts.outDir) cleanup(opts.outdir || opts.outDir)
    }
  } catch {}
  return p
}

// 把帧读成 data URL 数组（原版形状：[{ts,url}]）
function frameToDataUrl(frame) {
  try {
    if (!frame) return ''
    if (typeof frame === 'string') {
      if (/^data:image\//i.test(frame)) return frame
      if (fs.existsSync(frame)) {
        const ext = path.extname(frame).toLowerCase()
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
        return `data:${mime};base64,${fs.readFileSync(frame).toString('base64')}`
      }
      return ''
    }
    if (typeof frame.url === 'string' && /^data:image\//i.test(frame.url)) return frame.url
    const p = frame.path || frame.abs || frame.file
    if (!p || !fs.existsSync(p)) return ''
    const ext = path.extname(p).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
    return `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`
  } catch { return '' }
}

function framesToImages(frames) {
  const list = []
  for (const f of Array.isArray(frames) ? frames : []) {
    try {
      const url = frameToDataUrl(f)
      if (!url) continue
      list.push({ ts: Number(f && f.ts) || 0, url })
    } catch {}
  }
  return list
}

// 解析识图模型对单帧的输出 → { text:[], visual:[], parsed:boolean }
// 兼容：{"text":[…],"visual":[…]}、旧格式 {"evidence":[…]}、markdown 代码块、全角引号、纯文本
function parseFrameObservation(raw, depth = 0) {
  const s = String(raw || '').trim()
  if (!s) return { text: [], visual: [], parsed: false }
  const toList = (v) => (Array.isArray(v) ? v : (v == null ? [] : [v])).map((x) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim()).filter(Boolean)
  let body = s
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(body)
  if (fence) body = fence[1].trim()
  const tryJson = (t) => {
    try {
      let j = JSON.parse(t)
      if (j && typeof j === 'object') {
        const text = toList(j.text || j.evidence || j.title || j.titles)
        const visual = toList(j.visual || j.visuals || j.scene || j.desc || j.description)
        if (text.length || visual.length) return { text, visual, parsed: true }
      }
    } catch {}
    return null
  }
  const direct = tryJson(body)
  if (direct) return direct
  const l = body.indexOf('{')
  const r = body.lastIndexOf('}')
  if (l >= 0 && r > l) {
    const j = tryJson(body.slice(l, r + 1))
    if (j) return j
  }
  if (depth < 1) {
    const inner = /["“](.+?)["”]/s.exec(body)
    if (inner) {
      const j = parseFrameObservation(inner[1], depth + 1)
      if (j.parsed) return j
    }
  }
  const parts = body.split(/\s*[\/｜|]\s*|\r?\n/).map((x) => x.replace(/^[-*•\d.、\s]+/, '').trim()).filter(Boolean)
  return { text: parts.slice(0, 6), visual: parts.length > 1 ? parts.slice(1, 4) : [], parsed: false }
}

// 第104轮（v1.15.6 §16）：逐帧识图预算按原版 6000 再 +50% = 9000，并显式关闭思考（对齐原版 enable_thinking:false）
const DEFAULT_FRAME_MAX_TOKENS = 9000
// 原版 OCR 兜底 3000 × 1.5 = 4500（仅在纯文本主模型走本地 OCR 时使用）
const OCR_FRAME_MAX_TOKENS = 4500
const THINKING_EXHAUSTED_RE = /只输出了思考过程|只产出思考|token 预算被思考耗尽|没有留下正文|reasoning[-_ ]?only|思考耗尽/i
const VISION_UNAVAILABLE_ERR_RE = /vision-unavailable|未配置可用的识图模型|no-vision-model|no-key|不支持图片|不支持图像|不支持视觉|does not support image|image input.*not supported|unknown variant.*image|multimodal/i
const LOCAL_OCR_NOTICE = '当前主模型为纯文本模型，未进行画面语义理解；以下仅为本地 OCR 提取的画面文字，用于术语/文字校对'
const LOCAL_OCR_UNAVAILABLE_MSG = 'vision-unavailable（当前主模型不支持识图，且未配置本地 OCR 引擎；本次仅按转写文本核对。可在设置配置本地 OCR 或更换支持视觉的主模型）'

const DEFAULT_FRAME_PROMPT = '请观察这张视频画面，只输出一个 JSON 对象（不要输出其它文字、不要用代码块）：{"text":["按顺序抄下画面里清晰可见的文字原文（标题/要点/术语/字幕）"],"visual":["用一句话说明画面主体或类型（如课件幻灯片、软件界面、人物演示）"]}。只写看得见的内容，不要推测、不要评价；text 与 visual 各最多 6 条。'
const SHORT_FRAME_PROMPT = '再看一眼这张视频画面：先用一句话说明画面主体或类型，再列出清晰可见的文字原文。只输出 JSON：{"text":["画面文字原文要点"],"visual":["画面主体或类型"]}，不要输出其它文字。'
const REFINED_FRAME_PROMPT = SHORT_FRAME_PROMPT
const META_DESC_RE = /未收到原图|仅收到你抄录|仅收到.{0,6}抄录|无法描述画面|无法看到图片|我未收到原/
// 识图模型未配置/不可用时的配置引导文案（不能当画面观察写入日志）
// 第102轮（prompt-100 §2）：补充覆盖「识图模型未配置或未确认支持识图…设置 → API 设置」等引导文案
const VISION_UNAVAILABLE_RE = /未配置可用的识图模型|未配置模型\s*API\s*Key|未配置可用的视觉|vision-unavailable|识图模型.*(失败|不支持)|已跳过模型调用|请打开「设置\s*→\s*AI\s*设置」|识图模型未配置|未确认支持识图|未配置.{0,8}识图|请打开「设置\s*→\s*API\s*设置」/

// 第104轮（§19）：本地 OCR 兜底（纯文字抽取，无画面语义理解）——Tesseract（OCR_TESSERACT_BIN / SB_OCR_BIN / tools/tesseract）
function findLocalOcrBin(opts = {}) {
  if (opts && typeof opts.ocrBin === 'string' && opts.ocrBin && fs.existsSync(opts.ocrBin)) return opts.ocrBin
  const cands = []
  if (process.env.OCR_TESSERACT_BIN) cands.push(process.env.OCR_TESSERACT_BIN)
  if (process.env.SB_OCR_BIN) cands.push(process.env.SB_OCR_BIN)
  const tools = toolsDir()
  if (tools) {
    cands.push(
      path.join(tools, 'tesseract', 'tesseract.exe'),
      path.join(tools, 'tesseract.exe'),
      path.join(tools, 'tesseract', 'bin', 'tesseract.exe'),
    )
  }
  for (const c of cands) {
    try { if (c && fs.existsSync(c)) return c } catch {}
  }
  return ''
}

// 一键安装的本地 OCR：RapidOCR（隔离目录 tools\ocr_py + 应用内置 Python 环境 + tools\ocr_local.py）
function findPythonOcr(opts = {}) {
  const cands = []
  if (opts && opts.pythonOcr && typeof opts.pythonOcr === 'object') cands.push(opts.pythonOcr)
  const tried = new Set()
  const dirs = [toolsDir(), path.resolve(__dirname, '..', '..', 'tools'), process.resourcesPath ? path.join(process.resourcesPath, 'tools') : ''].filter(Boolean)
  let py = ''
  let pydir = ''
  let script = ''
  for (const t of dirs) {
    if (tried.has(t)) continue
    tried.add(t)
    if (!py) {
      for (const c of [path.join(t, 'pyenv', 'Scripts', 'python.exe'), path.join(t, 'pyenv', 'python.exe')]) {
        try { if (fs.existsSync(c)) { py = c; break } } catch {}
      }
    }
    if (!pydir) {
      const d = path.join(t, 'ocr_py')
      try { if (fs.existsSync(d) && fs.statSync(d).isDirectory()) pydir = d } catch {}
    }
    if (!script) {
      const s = path.join(t, 'ocr_local.py')
      try { if (fs.existsSync(s)) script = s } catch {}
    }
  }
  for (const c of cands) {
    if (!py && c.py) py = c.py
    if (!pydir && c.pydir) pydir = c.pydir
    if (!script && c.script) script = c.script
  }
  if (!py || !pydir || !script) return null
  return { py, pydir, script }
}

function resolveFrameFilePath(frame) {
  if (!frame) return ''
  if (typeof frame === 'string') return /^data:image\//i.test(frame) ? '' : frame
  if (typeof frame === 'object') {
    if (frame.path && fs.existsSync(frame.path)) return frame.path
    if (frame.abs && fs.existsSync(frame.abs)) return frame.abs
    if (frame.file && fs.existsSync(frame.file)) return frame.file
  }
  return ''
}

async function runPythonOcrFrame(framePath, opts = {}) {
  const info = findPythonOcr(opts)
  if (!info) return { ok: false, text: '', error: 'py-ocr-unavailable' }
  const { spawn } = require('node:child_process')
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn(info.py, ['-X', 'utf8', info.script, framePath], {
        windowsHide: true,
        env: Object.assign({}, process.env, { PYTHONPATH: info.pydir, PYTHONIOENCODING: 'utf-8' }),
      })
    } catch (e) { resolve({ ok: false, text: '', error: String((e && e.message) || e).slice(0, 160) }); return }
    let out = ''
    let err = ''
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => { out += String(d) })
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => { err += String(d) })
    const timer = setTimeout(() => { try { child.kill() } catch {} }, Number(opts.ocrTimeoutMs) || 120000)
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, text: '', error: String((e && e.message) || e).slice(0, 160) }) })
    child.on('close', () => {
      clearTimeout(timer)
      let data = null
      const lines = String(out || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
      for (let i = lines.length - 1; i >= 0; i--) {
        try { const j = JSON.parse(lines[i]); if (j && typeof j === 'object') { data = j; break } } catch {}
      }
      const text = String((data && data.text) || '').replace(/\s+/g, ' ').trim().slice(0, 800)
      if (text) resolve({ ok: true, text, engine: 'rapidocr' })
      else resolve({ ok: false, text: '', error: String((data && data.error) || (err || '').trim().slice(0, 160) || 'ocr-empty') })
    })
  })
}

async function localOcrFrame(frame, opts = {}) {
  // 允许测试注入 ocrRunner（只替代引擎调用，不改变「本地 OCR 仅抽文字」语义）
  if (typeof opts.ocrRunner === 'function') {
    try {
      const r = await opts.ocrRunner(frame, opts)
      if (typeof r === 'string') return { ok: Boolean(r.trim()), text: r.replace(/\s+/g, ' ').trim().slice(0, 800), error: r.trim() ? '' : 'ocr-empty' }
      const tx = String((r && (r.text || r.reply)) || '').replace(/\s+/g, ' ').trim().slice(0, 800)
      return { ok: Boolean(tx) && !(r && r.ok === false), text: tx, error: tx ? '' : String((r && r.error) || 'ocr-empty') }
    } catch (e) {
      return { ok: false, text: '', error: String((e && e.message) || e).slice(0, 160) }
    }
  }
  const fp = resolveFrameFilePath(frame)
  if (!fp) return { ok: false, text: '', error: 'frame-file-missing' }
  const bin = findLocalOcrBin(opts)
  if (bin) {
    const { spawn } = require('node:child_process')
    const run = (args) => new Promise((resolve) => {
      let child
      try { child = spawn(bin, args, { windowsHide: true }) } catch (e) { resolve({ ok: false, stdout: '', stderr: String((e && e.message) || e) }); return }
      let out = ''
      let err = ''
      if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => { out += String(d) })
      if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => { err += String(d) })
      const timer = setTimeout(() => { try { child.kill() } catch {} }, Number(opts.ocrTimeoutMs) || 60000)
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, stdout: out, stderr: String((e && e.message) || e) }) })
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: out, stderr: err }) })
    })
    let r = await run([fp, 'stdout', '-l', 'chi_sim+eng'])
    let text = String(r.stdout || '').replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean).join(' ').slice(0, 800)
    if (!text) {
      const r2 = await run([fp, 'stdout', '-l', 'eng'])
      const t2 = String(r2.stdout || '').replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean).join(' ').slice(0, 800)
      if (t2) { r = r2; text = t2 }
    }
    if (text) return { ok: true, text }
  }
  // 未安装/未配置 Tesseract：尝试一键安装的 RapidOCR（纯文字抽取）；仍不可用返回 local-ocr-unavailable
  const py = await runPythonOcrFrame(fp, opts)
  if (py && py.ok) return py
  const noPy = !py || py.error === 'py-ocr-unavailable'
  return { ok: false, text: '', error: bin ? 'ocr-failed' : (noPy ? 'local-ocr-unavailable' : (py.error || 'ocr-empty')) }
}

async function describeOneFrame(frame, opts = {}) {
  const describeFn = typeof opts.describeFn === 'function' ? opts.describeFn : null
  if (describeFn) {
    const r = await describeFn(frame, opts)
    if (typeof r === 'string') return r.trim()
    return String((r && (r.text || r.description || r.reply)) || '').trim()
  }
  const chat = typeof opts.chat === 'function' ? opts.chat : null
  if (chat) {
    const dataUrl = frameToDataUrl(frame)
    if (!dataUrl) return ''
    const prompt = opts.prompt || DEFAULT_FRAME_PROMPT
    const payload = {
      messages: [{ role: 'user', content: prompt }],
      image: dataUrl,
      enableSearch: false,
      // §16：默认 9000（原版 6000 × 1.5）并显式关闭思考（对齐原版 enable_thinking:false、coursePrompt:false、skipPersona:true）
      enableThinking: false,
      coursePrompt: false,
      skipPersona: true,
      tokenKind: 'vision',
      maxTokens: Number(opts.maxTokens) || DEFAULT_FRAME_MAX_TOKENS,
      temperature: 0.2,
      // §19：多模态主模型直连视觉模型，绕过 ai.js prepareImageInput 的 OCR-first 短路
      visionDirect: true,
    }
    if (opts.visionModel) payload.model = opts.visionModel
    if (opts.signal) payload.signal = opts.signal
    const r = await chat(payload)
    if (typeof r === 'string') return r.trim()
    if (r && r.ok === false) throw new Error(String(r.error || 'chat-failed'))
    // 第102轮（prompt-100 §2）：运行时防线拦截（visionBlocked/needsVisionConfig）不得当作有效画面观察
    if (r && (r.visionBlocked === true || r.needsVisionConfig === true)) {
      throw new Error('vision-unavailable' + (r.visionReason ? ':' + String(r.visionReason) : ''))
    }
    return String((r && (r.reply || r.text || r.content || (r.message && r.message.content))) || '').trim()
  }
  return ''
}

function observationTextFromParsed(rawText, parsed) {
  if (parsed && parsed.parsed) {
    const parts = []
    if (parsed.visual.length) parts.push(`画面：${parsed.visual.join('；')}`)
    if (parsed.text.length) parts.push(`文字：${parsed.text.join('；')}`)
    const joined = parts.join('｜').replace(/\s+/g, ' ').trim()
    if (joined) return joined
  }
  return String(rawText || '').replace(/\s+/g, ' ').trim()
}

// 内部：逐帧识图，返回结构化结果 {ok, observations, text, errors, fatal?, localOcrOnly?}
async function describeFramesDetailed(frames, opts = {}) {
  const list = Array.isArray(frames) ? frames : []
  if (!list.length) return { ok: true, observations: [], text: '', errors: [], skipped: 'no-frames', framesTried: 0, total: 0 }
  if (typeof opts.describeFn !== 'function' && typeof opts.chat !== 'function' && opts.localOcrOnly !== true) {
    return { ok: true, observations: [], text: '', errors: [], skipped: 'no-describer', framesTried: 0, total: list.length }
  }
  const log = (m) => { try { if (typeof opts.log === 'function') opts.log(String(m)) } catch {} }
  const observations = []
  const errors = []
  let localOcrMode = opts.localOcrOnly === true
  let framesTried = 0
  const buildText = () => observations.map((o) => o.line || fmtEvidenceLine(o.ts, o.text)).join('\n')

  for (let fi = 0; fi < list.length; fi++) {
    const f = list[fi]
    if (opts.signal && opts.signal.aborted) break
    framesTried = fi + 1
    // 纯文本主模型：本地 OCR 纯文字（无画面语义理解），明确标注来源
    if (localOcrMode) {
      const ocr = await localOcrFrame(f, opts)
      if (ocr.ok) {
        const t = `【本地 OCR·仅文字校对，无画面语义理解】${ocr.text}`
        observations.push({
          idx: f.idx, ts: Number(f.ts) || 0,
          file: f.path || f.abs || f.file || '',
          text: t, description: t,
          localOcr: true,
          line: fmtEvidenceLine(f.ts, t),
        })
      } else {
        errors.push({ idx: f.idx, ts: Number(f.ts) || 0, error: `local-ocr-${ocr.error || 'failed'}` })
      }
      continue
    }
    let lastErr = ''
    let done = false
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const useOpts = (attempt === 0) ? opts : { ...opts, prompt: SHORT_FRAME_PROMPT }
        const raw = await describeOneFrame(f, useOpts)
        const text = String(raw || '').replace(/\s+/g, ' ').trim()
        if (!text) { lastErr = 'empty-description'; continue }
        if (typeof opts.describeFn !== 'function') {
          if (VISION_UNAVAILABLE_ERR_RE.test(text)) {
            // 纯文本主模型 / 无可用识图模型 → 切到本地 OCR（只抽文字，明确标注无画面理解）
            lastErr = 'vision-unavailable'
            localOcrMode = true
            log('[vframe] 未配置可用识图模型（或主模型为纯文本）→ 退回本地 OCR 抽取画面文字（仅文字校对，无画面语义理解）')
            break
          }
          if (META_DESC_RE.test(text)) {
            if (attempt === 0) { lastErr = 'meta-description'; continue }
            lastErr = 'meta-description'; continue
          }
        }
        const parsed = parseFrameObservation(text)
        const obsText = observationTextFromParsed(text, parsed)
        if (!obsText) { lastErr = 'empty-observation'; continue }
        // 多模态直连：要求同时具备文字与画面两类内容；缺 visual 时重试一次短提示词
        if (typeof opts.describeFn !== 'function' && parsed.parsed && !parsed.visual.length && attempt === 0) {
          lastErr = 'missing-visual'
          continue
        }
        observations.push({
          idx: f.idx, ts: Number(f.ts) || 0,
          file: f.path || f.abs || f.file || '',
          text: obsText, description: obsText,
          ocrText: parsed.parsed ? parsed.text : [],
          visual: parsed.parsed ? parsed.visual : [],
          parsed: Boolean(parsed.parsed),
          line: fmtEvidenceLine(f.ts, obsText),
        })
        done = true
      } catch (e) {
        const em = String((e && e.message) || e || 'describe-failed')
        // §16：思考预算耗尽/只输出思考过程 → 立即致命停止：不重试当前帧、不继续后续帧、不静默继续
        if (THINKING_EXHAUSTED_RE.test(em)) {
          errors.push({ idx: f.idx, ts: Number(f.ts) || 0, error: em.slice(0, 200) })
          const textNow = buildText()
          log(`[vframe] 画面识别思考预算耗尽，立即停止（已尝试 ${framesTried}/${list.length} 帧）`)
          return {
            ok: false, fatal: true, error: 'vision-thinking-budget-exhausted',
            message: `画面识别思考预算耗尽，已暂停任务（已尝试 ${framesTried}/${list.length} 帧）。请提高预算或更换识图模型后重试`,
            framesTried, total: list.length, observations, errors, text: textNow,
          }
        }
        if (VISION_UNAVAILABLE_ERR_RE.test(em)) {
          lastErr = em.slice(0, 200)
          if (typeof opts.describeFn !== 'function' && opts.ocrFallback !== false) {
            localOcrMode = true
            log('[vframe] 识图不可用（' + em.slice(0, 80) + '）→ 退回本地 OCR 抽取画面文字（仅文字校对，无画面语义理解）')
          }
          break
        }
        lastErr = em.slice(0, 200)
      }
    }
    if (!done) {
      if (localOcrMode) {
        // 当前帧改走本地 OCR（本轮识图不可用 / 视觉模型被拦截）
        const ocr = await localOcrFrame(f, opts)
        if (ocr.ok) {
          const t = `【本地 OCR·仅文字校对，无画面语义理解】${ocr.text}`
          observations.push({
            idx: f.idx, ts: Number(f.ts) || 0,
            file: f.path || f.abs || f.file || '',
            text: t, description: t,
            localOcr: true,
            line: fmtEvidenceLine(f.ts, t),
          })
        } else {
          errors.push({ idx: f.idx, ts: Number(f.ts) || 0, error: `local-ocr-${ocr.error || 'failed'}` })
        }
      } else {
        errors.push({ idx: f.idx, ts: Number(f.ts) || 0, error: lastErr || 'describe-failed' })
      }
    }
  }
  const text = buildText()
  if (localOcrMode) {
    if (!observations.length) {
      // 本地 OCR 未配置/不可用：给出明确中文提示，不静默失败、不把空结果当成功
      if (!errors.length) errors.push({ idx: 0, ts: 0, error: 'local-ocr-unavailable' })
      const onlyUnavailable = errors.every((e) => /local-ocr|vision-unavailable/i.test(String(e.error || '')))
      return {
        ok: false, fatal: false, localOcrOnly: true,
        error: onlyUnavailable ? 'local-ocr-unavailable' : 'local-ocr-failed',
        message: onlyUnavailable
          ? LOCAL_OCR_UNAVAILABLE_MSG
          : '当前主模型为纯文本模型，且本地 OCR 未能从画面提取文字；本次仅按转写文本核对。可在设置配置本地 OCR 或更换支持视觉的主模型',
        notice: onlyUnavailable ? LOCAL_OCR_UNAVAILABLE_MSG : LOCAL_OCR_NOTICE,
        framesTried, total: list.length, observations: [], errors, text: '',
      }
    }
    return { ok: true, fatal: false, localOcrOnly: true, notice: LOCAL_OCR_NOTICE, framesTried, total: list.length, observations, text, errors }
  }
  return { ok: true, fatal: false, framesTried, total: list.length, observations, text, errors }
}

// 原版形状：describeFrames({chat, frames, visionModel, maxTokens, onError}) -> Promise<string>
// 兼容 B06 旧调用：(framesArray, opts) 也返回文本字符串（结构化请用 _internal.describeFramesDetailed）
async function describeFrames(input, maybeOpts) {
  const opts = (Array.isArray(input) ? (maybeOpts || {}) : (input || {}))
  const rawFrames = Array.isArray(input) ? input : (opts.frames || [])
  const frames = rawFrames.map((f) => {
    if (typeof f === 'string') return { ts: 0, file: f, path: f, abs: f }
    if (!f || typeof f !== 'object') return { ts: 0 }
    if (f.url && !f.path && !f.abs && !f.file) return { ...f, ts: Number(f.ts) || 0 }
    return { ...f, ts: Number(f.ts) || 0 }
  })
  const detail = await describeFramesDetailed(frames, opts)
  if (detail.errors && detail.errors.length && typeof opts.onError === 'function') {
    try { opts.onError(new Error(detail.errors[0].error || 'describe-failed')) } catch {}
  }
  return detail.text || ''
}

// 原版形状：describeOnly(ex, opts) -> Promise<string>（吃 extractOnly 的产物；识图后清理帧目录）
async function describeOnly(ex, opts = {}) {
  const log = opts.log
  const say = (m) => { try { if (log) log(m) } catch {} }
  if (!ex || !ex.ok || !Array.isArray(ex.frames) || !ex.frames.length) {
    say('[vframe] 画面识别跳过：无可用帧')
    return ''
  }
  const dir = ex.outdir || ex.dir || ''
  const frames = ex.frames.map((f) => {
    if (!f || typeof f !== 'object') return { ts: 0 }
    const filePath = f.path || f.abs || (f.file && path.isAbsolute(f.file) ? f.file : (dir && (f.file || f.name) ? path.join(dir, f.file || f.name) : (f.file || '')))
    return { ...f, path: filePath, abs: filePath, file: filePath }
  })
  if (typeof opts.chat !== 'function' && typeof opts.describeFn !== 'function') {
    say('[vframe] 画面识别 0 字（未提供 chat，无法识图）')
    if (!opts.keepFrames) cleanup(dir)
    return ''
  }
  try {
    const detail = await describeFramesDetailed(frames, opts)
    const text = detail.text || ''
    say('[vframe] 画面识别 ' + String(text).length + ' 字')
    if (typeof opts.onDetail === 'function') { try { opts.onDetail(detail) } catch {} }
    return String(text)
  } catch (e) {
    say('[vframe] 画面识别异常 ' + String((e && e.message) || e))
    return ''
  } finally {
    if (!opts.keepFrames) cleanup(dir)
  }
}

// 抽取+识别顺序组合（原版形状：返回 async () => string；兼容零参 proofread.frameDescFn）
// opts: { mediaPath|videoPath|videoFile|frameMediaPath|getVideoPath, chat, describeFn, visionModel, maxFrames, log, outDir,
//         returnObject?: true → 返回结构化 {ok,frames,observations,text,errors}（B06 内部链路用） }
function makeFrameDescFn(opts = {}) {
  const resolveVideo = () => {
    if (typeof opts.getVideoPath === 'function') { try { return opts.getVideoPath() || '' } catch {} }
    return opts.videoPath || opts.mediaPath || opts.videoFile || opts.frameMediaPath || ''
  }
  const fn = async (videoPathOrFrames, extra = {}) => {
    const args = { ...opts, ...(extra && typeof extra === 'object' ? extra : {}) }
    const asObject = !!args.returnObject
    let detail = null
    let ownedDir = ''
    let framesForReturn = []
    try {
      if (Array.isArray(videoPathOrFrames)) {
        const frames = videoPathOrFrames.map((f) => (typeof f === 'string' ? { ts: 0, file: f, path: f, abs: f } : (f && typeof f === 'object' ? { ...f, ts: Number(f.ts) || 0 } : { ts: 0 })))
        detail = await describeFramesDetailed(frames, args)
        framesForReturn = frames
      } else {
        const explicit = typeof videoPathOrFrames === 'string' && videoPathOrFrames ? videoPathOrFrames : ''
        const vp = explicit || resolveVideo()
        let ex = null
        if (vp && fs.existsSync(vp)) {
          ex = await extractOnly(vp, args)
          if (!ex.ok || !ex.frames || !ex.frames.length) {
            try { if (typeof args.log === 'function') args.log('[vframe] 抽帧失败 ' + String((ex && ex.error) || '无帧')) } catch {}
            if (ex && ex.outdir && !args.keepFrames) cleanup(ex.outdir)
            return asObject ? { ok: false, error: (ex && ex.error) || 'vframe-no-frames', frames: [], observations: [], text: '', errors: [] } : ''
          }
          ownedDir = ex.outdir || ex.dir || ''
          framesForReturn = ex.frames
          const frames = ex.frames.map((f) => ({ ...f, path: f.path || f.abs || path.join(ownedDir, f.file || f.name || ''), abs: f.abs || f.path || path.join(ownedDir, f.file || f.name || ''), file: f.file }))
          detail = await describeFramesDetailed(frames, args)
        } else if (Array.isArray(args.frames)) {
          framesForReturn = args.frames
          detail = await describeFramesDetailed(args.frames, args)
        } else {
          return asObject ? { ok: false, error: 'vframe-no-frames', frames: [], observations: [], text: '', errors: [] } : ''
        }
      }
      const text = (detail && detail.text) || ''
      try { if (typeof args.log === 'function' && text) args.log('[vframe] 画面识别 ' + String(text).length + ' 字') } catch {}
      if (asObject) {
        return {
          ok: !(detail && detail.ok === false),
          frames: framesForReturn,
          observations: (detail && detail.observations) || [],
          text,
          errors: (detail && detail.errors) || [],
          ...(detail && detail.skipped ? { skipped: detail.skipped } : {}),
          ...(detail && detail.fatal ? { fatal: true } : {}),
          ...(detail && detail.error ? { error: detail.error } : {}),
          ...(detail && detail.message ? { message: detail.message } : {}),
          ...(detail && detail.notice ? { notice: detail.notice } : {}),
          ...(detail && detail.localOcrOnly ? { localOcrOnly: true } : {}),
          framesTried: Number(detail && detail.framesTried) || 0,
          total: Number(detail && detail.total) || framesForReturn.length,
        }
      }
      return String(text || '')
    } finally {
      if (ownedDir && !args.keepFrames) cleanup(ownedDir)
    }
  }
  fn.videoPath = resolveVideo()
  return fn
}

module.exports = {
  makeFrameDescFn, extractOnly, extractFrames, describeOnly, framesToImages, describeFrames, cleanup, parseFrameObservation,
  DEFAULT_FRAME_MAX_TOKENS, OCR_FRAME_MAX_TOKENS, THINKING_EXHAUSTED_RE, LOCAL_OCR_NOTICE, LOCAL_OCR_UNAVAILABLE_MSG,
  findLocalOcrBin, findPythonOcr, localOcrFrame, describeOneFrame,
  _internal: { fmtEvidenceLine, mmss, frameToDataUrl, describeFramesDetailed },
}
