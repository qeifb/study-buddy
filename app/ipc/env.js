'use strict'

// 第101轮：配置系统环境——统一检测并由应用自带后台引擎静默下载全部系统组件
// 通道：env:status / env:setupAll / env:installItem / env:cancel；事件：env:setup-event
// 边界：不启动任何 GUI 客户端；DirectML/GPU 显卡加速开关与性能测试保持独立，不在本模块修改。
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const toolsPaths = require('./tools-paths')
const paths = require('../core/paths')

const ITEM_META = [
  { id: 'runtime', name: '语音转写运行环境', desc: 'Python 虚拟环境 + onnxruntime / numpy / kaldi_native_fbank', required: true, installable: true, sizeHint: '约 60MB（另需 Python 运行时）' },
  { id: 'model', name: 'SenseVoice 语音识别模型', desc: '安装到 tools\\models\\sensevoice-small', required: true, installable: true, sizeHint: '约 1GB' },
  { id: 'engine', name: '下载引擎 yt-dlp + ffmpeg', desc: '应用自带的命令行下载/转码组件（静默运行，无窗口）', required: true, installable: true, sizeHint: '约 120MB' },
  { id: 'ocr', name: 'OCR 引擎（可选本地）', desc: '可一键安装 RapidOCR（内置 Python 环境 + onnxruntime，中英文，纯文字校对无画面语义理解）到隔离目录 tools\\ocr_py；也支持 Tesseract（用 OCR_TESSERACT_BIN 或 SB_OCR_BIN 指向 tesseract.exe 即被检测）', required: false, installable: true, sizeHint: '约 90MB' },
]

function registerEnvIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerEnvIpc 需要传入 ipcMain')
  const spawnImpl = typeof deps.spawnImpl === 'function' ? deps.spawnImpl : spawn
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('env', text) } catch {}
  }
  const toolsDir = () => toolsPaths.getToolsDir(typeof deps.toolsDir === 'function' ? deps.toolsDir() : deps.toolsDir)
  const pathsNow = () => toolsPaths.transcribePaths(toolsDir())
  const appTools = () => path.join(path.dirname(paths.APP_DIR), 'tools')

  const exists = (p) => { try { return fs.existsSync(p) } catch { return false } }
  const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }

  function execHidden(cmd, args, opts) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawnImpl(cmd, args, Object.assign({ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, opts || {}))
      } catch (err) {
        resolve({ ok: false, code: -1, stdout: '', stderr: String((err && err.message) || err), error: String((err && err.message) || err) })
        return
      }
      let stdout = ''
      let stderr = ''
      if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => { stdout += String(d) })
      if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => { stderr += String(d) })
      const timer = setTimeout(() => { try { child.kill() } catch {} }, 3 * 3600 * 1000)
      child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, code: -1, stdout, stderr, error: String((err && err.message) || err) }) })
      child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, stdout, stderr }) })
      if (typeof opts?.onChild === 'function') { try { opts.onChild(child) } catch {} }
    })
  }

  function statusRuntime(p) {
    const sp = path.join(p.pyenv, 'Lib', 'site-packages')
    const hasPy = exists(p.py)
    const hasScript = exists(p.script)
    const hasOrt = isDir(path.join(sp, 'onnxruntime'))
    const hasOrtVendor = isDir(path.join(p.tools, 'vendor', 'ortdml', 'onnxruntime'))
    const hasNumpy = isDir(path.join(sp, 'numpy'))
    const hasKnf = isDir(path.join(p.tools, 'vendor', 'knf')) || isDir(path.join(sp, 'kaldi_native_fbank'))
    const miss = []
    if (!hasPy) miss.push('Python 虚拟环境')
    if (!hasScript) miss.push('transcribe.py')
    if (!hasOrt && !hasOrtVendor) miss.push('onnxruntime')
    if (!hasNumpy) miss.push('numpy')
    if (!hasKnf) miss.push('kaldi_native_fbank')
    return { installed: hasPy && hasScript && (hasOrt || hasOrtVendor) && hasNumpy && hasKnf, detail: miss.length ? `缺少：${miss.join('、')}` : '运行环境已就绪' }
  }

  function statusModel(p) {
    const ok = toolsPaths.isSenseVoiceDir(p.modelDir)
    return { installed: ok, detail: ok ? `模型已就绪：${p.modelDir}` : '未下载语音识别模型' }
  }

  function statusEngine(p) {
    const ytdlp = path.join(p.tools, 'yt-dlp.exe')
    const ffmpeg = path.join(p.tools, 'ffmpeg.exe')
    const ffprobe = path.join(p.tools, 'ffprobe.exe')
    const miss = []
    if (!exists(ytdlp)) miss.push('yt-dlp.exe')
    if (!exists(ffmpeg)) miss.push('ffmpeg.exe')
    if (!exists(ffprobe)) miss.push('ffprobe.exe')
    return { installed: miss.length === 0, detail: miss.length ? `缺少：${miss.join('、')}` : 'yt-dlp / ffmpeg / ffprobe 已就绪（静默命令行运行）' }
  }

  function statusOcr() {
    const p = pathsNow()
    const cands = []
    if (process.env.OCR_TESSERACT_BIN) cands.push(process.env.OCR_TESSERACT_BIN)
    if (process.env.SB_OCR_BIN) cands.push(process.env.SB_OCR_BIN)
    cands.push(path.join(p.tools, 'tesseract', 'tesseract.exe'), path.join(p.tools, 'tesseract.exe'))
    const found = cands.find((x) => exists(x))
    if (found) return { installed: true, detail: `已检测到本地 OCR 引擎：${found}` }
    // 一键安装的 RapidOCR（隔离目录 tools\ocr_py + 内置 Python 环境 + ocr_local.py）
    const ocrPy = path.join(p.tools, 'ocr_py')
    const hasRapid = isDir(path.join(ocrPy, 'rapidocr_onnxruntime'))
    const hasScript = exists(path.join(p.tools, 'ocr_local.py')) || exists(path.join(appTools(), 'ocr_local.py'))
    if (hasRapid && exists(p.py) && hasScript) {
      return { installed: true, detail: `已检测到本地 OCR 引擎：RapidOCR（内置 Python 隔离目录 ${ocrPy}，中文/英文；纯文字校对，无画面语义理解）` }
    }
    return { installed: false, detail: '未检测到本地 OCR（可选）：点右侧「安装」可一键安装 RapidOCR（约 90MB，中文/英文，纯文字校对）；也可安装 Tesseract 后用 OCR_TESSERACT_BIN / SB_OCR_BIN 指定；不影响文本层 PDF 阅读' }
  }

  function getStatus() {
    const p = pathsNow()
    const compute = {
      runtime: () => statusRuntime(p),
      model: () => statusModel(p),
      engine: () => statusEngine(p),
      ocr: () => statusOcr(),
    }
    const items = ITEM_META.map((m) => {
      let st = { installed: false, detail: '' }
      try { st = compute[m.id]() } catch (e) { st = { installed: false, detail: '检测失败：' + String((e && e.message) || e) } }
      return {
        id: m.id,
        name: m.name,
        desc: m.desc,
        required: m.required,
        installable: m.installable,
        sizeHint: m.sizeHint || '',
        installed: Boolean(st.installed),
        status: st.installed ? 'installed' : (m.required ? 'missing' : 'optional-missing'),
        detail: st.detail || '',
      }
    })
    const required = items.filter((x) => x.required)
    const summary = {
      total: items.length,
      installed: items.filter((x) => x.installed).length,
      requiredTotal: required.length,
      requiredInstalled: required.filter((x) => x.installed).length,
      ready: required.every((x) => x.installed),
      toolsDir: p.tools,
    }
    return { ok: true, items, summary, at: Date.now() }
  }

  let busy = false
  let cancelFlag = false
  let activeChild = null
  let activeCtx = { index: 0, total: 0 }

  function makeEmitter(event) {
    return (payload) => {
      const ev = Object.assign({ at: Date.now() }, payload || {})
      if (ev.type === 'item-progress' && activeCtx.total > 0) {
        const pct = Number.isFinite(Number(ev.pct)) ? Math.round(Number(ev.pct)) : null
        ev.index = activeCtx.index
        ev.total = activeCtx.total
        const label = ev.itemName || ev.message || ''
        ev.message = `正在安装 ${activeCtx.index}/${activeCtx.total} · ${label}${pct !== null ? ' ' + pct + '%' : ''}`
      }
      try {
        if (event && event.sender && !(typeof event.sender.isDestroyed === 'function' && event.sender.isDestroyed())) {
          event.sender.send('env:setup-event', ev)
        }
      } catch {}
      if (ev.type === 'item-log' || ev.type === 'log') {
        try { log(String(ev.message || '').slice(0, 500)) } catch {}
      }
    }
  }

  async function installRuntime(p, emit, onPct) {
    ensureToolsScripts(p, emit)
    if (!exists(p.setup)) return { ok: false, error: `找不到安装脚本：${p.setup}` }
    emit({ type: 'item-log', message: `启动系统环境安装脚本：${p.setup}` })
    let buf = ''
    const child = spawnImpl('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p.setup], { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    activeChild = child
    const pipe = (stream) => {
      if (!stream || typeof stream.on !== 'function') return
      stream.on('data', (d) => {
        buf += String(d)
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const raw of lines) {
          const line = raw.trim()
          if (!line) continue
          const mp = /(\d{1,3})\s*%/.exec(line)
          if (mp) onPct(Math.max(0, Math.min(100, Number(mp[1]))))
          emit({ type: 'item-log', message: line })
        }
      })
    }
    pipe(child.stdout)
    pipe(child.stderr)
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { emit({ type: 'item-log', message: '[失败] ' + String((err && err.message) || err) }); resolve(-1) })
    })
    activeChild = null
    if (buf.trim()) emit({ type: 'item-log', message: buf.trim() })
    return { ok: code === 0, error: code === 0 ? '' : `安装脚本退出码 ${code}` }
  }

  async function installModel(p, emit, onPct) {
    ensureToolsScripts(p, emit)
    if (!exists(p.py)) return { ok: false, error: '转写运行环境尚未安装，请先安装「语音转写运行环境」' }
    if (!exists(p.downloadScript)) return { ok: false, error: `缺少下载脚本：${p.downloadScript}` }
    const child = spawnImpl(p.py, [p.downloadScript, '--dest', p.modelDir], { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    activeChild = child
    let buf = ''
    let lastPct = -1
    const handleLine = (line) => {
      const m = /^PROGRESS (\d+) (\d+) (.+)$/.exec(line)
      if (m) {
        const got = Number(m[1])
        const total = Number(m[2]) || got
        const pct = total > 0 ? Math.min(100, Math.floor((got / total) * 100)) : 0
        if (pct !== lastPct) { lastPct = pct; onPct(pct) }
        emit({ type: 'item-progress', pct, received: got, total, file: m[3], message: `下载模型 ${pct}%（${m[3]}）` })
      } else {
        emit({ type: 'item-log', message: line })
      }
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (d) => {
        buf += String(d)
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const raw of lines) { const l = raw.trim(); if (l) handleLine(l) }
      })
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { const l = String(d).trim(); if (l) emit({ type: 'item-log', message: l.slice(0, 400) }) })
    }
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { emit({ type: 'item-log', message: '[失败] ' + String((err && err.message) || err) }); resolve(-1) })
    })
    activeChild = null
    if (buf.trim()) handleLine(buf.trim())
    return { ok: code === 0, error: code === 0 ? '' : `模型下载脚本退出码 ${code}` }
  }

  // 打包安装版：内置的只是脚本（*.py / *.ps1）与少量 vendor/knf、vendor/sp；大体积 exe/pyenv/模型不随包。
  // 安装前把内置脚本与 knf/sp 复制到可写 tools 目录（%LOCALAPPDATA%/study-buddy/tools），保证后续命令能直接运行。
  function copyDirTree(src, dst, emit) {
    try {
      if (!exists(src)) return
      fs.mkdirSync(dst, { recursive: true })
      for (const e of fs.readdirSync(src, { withFileTypes: true })) {
        if (e.name === '__pycache__' || /\.pyc$/i.test(e.name)) continue
        const s = path.join(src, e.name)
        const d = path.join(dst, e.name)
        if (e.isDirectory()) copyDirTree(s, d, emit)
        else {
          try {
            const need = !exists(d)
            if (!need) {
              try { if (fs.statSync(s).mtimeMs <= fs.statSync(d).mtimeMs) continue } catch {}
            }
            fs.copyFileSync(s, d)
          } catch (err) {
            try { emit({ type: 'item-log', message: `复制 ${e.name} 失败：${String((err && err.message) || err)}` }) } catch {}
          }
        }
      }
    } catch (err) {
      try { emit({ type: 'item-log', message: `复制内置目录失败：${String((err && err.message) || err)}` }) } catch {}
    }
  }

  function ensureToolsScripts(p, emit) {
    try {
      const sib = appTools()
      if (!exists(sib)) return
      let same = false
      try { same = path.resolve(sib).toLowerCase() === path.resolve(p.tools).toLowerCase() } catch {}
      if (same) return
      fs.mkdirSync(p.tools, { recursive: true })
      let copied = 0
      try {
        for (const name of fs.readdirSync(sib)) {
          if (!/\.(py|ps1)$/i.test(name)) continue
          const src = path.join(sib, name)
          const dst = path.join(p.tools, name)
          try {
            if (exists(dst)) {
              try { if (fs.statSync(src).mtimeMs <= fs.statSync(dst).mtimeMs) continue } catch {}
            }
            fs.copyFileSync(src, dst)
            copied++
          } catch {}
        }
      } catch {}
      for (const sub of [path.join('vendor', 'knf'), path.join('vendor', 'sp')]) {
        const srcSub = path.join(sib, sub)
        if (exists(srcSub)) copyDirTree(srcSub, path.join(p.tools, sub), emit)
      }
      if (copied > 0) emit({ type: 'item-log', message: `已准备内置脚本 ${copied} 个到 ${p.tools}（大体积引擎/模型按需联网下载）` })
    } catch {}
  }

  async function copyToolFile(src, dest, emit) {
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
      emit({ type: 'item-log', message: `已从应用自带工具复制：${path.basename(dest)}` })
      return true
    } catch (e) {
      emit({ type: 'item-log', message: `复制 ${path.basename(dest)} 失败：${String((e && e.message) || e)}` })
      return false
    }
  }

  // 打包版不再内置 ffmpeg/ffprobe：首次配置环境时联网下载 FFmpeg 发行包（zip），解压提取所需 exe 到 tools 目录
  async function installFfmpegBundle(p, emit, onPct, needNames) {
    const urls = [
      'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
      'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip',
    ]
    const tmpZip = path.join(p.tools, '.ffmpeg-download.zip')
    const tmpDir = path.join(p.tools, '.ffmpeg-extract')
    let got = false
    for (const url of urls) {
      if (cancelFlag) return false
      emit({ type: 'item-log', message: `从网络下载 FFmpeg：${url}` })
      try { if (exists(tmpZip)) fs.rmSync(tmpZip, { force: true }) } catch {}
      got = await downloadFile(url, tmpZip, emit, onPct)
      if (got) break
    }
    if (!got) return false
    try { if (exists(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    try { fs.mkdirSync(tmpDir, { recursive: true }) } catch {}
    let extracted = false
    try {
      const r = spawnSync('tar', ['-xf', tmpZip, '-C', tmpDir], { windowsHide: true, timeout: 240000 })
      if (r && r.status === 0) extracted = true
    } catch {}
    if (!extracted) {
      try {
        const cmd = `Expand-Archive -LiteralPath '${String(tmpZip).replace(/'/g, "''")}' -DestinationPath '${String(tmpDir).replace(/'/g, "''")}' -Force`
        const r2 = spawnSync('powershell', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 300000 })
        if (r2 && r2.status === 0) extracted = true
      } catch {}
    }
    if (extracted) {
      const wanted = new Set(needNames.map((x) => String(x).toLowerCase()))
      const found = new Set()
      const stack = [tmpDir]
      let guard = 0
      while (stack.length && found.size < wanted.size && guard++ < 5000) {
        const dir = stack.pop()
        let entries = []
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { entries = [] }
        for (const e of entries) {
          const full = path.join(dir, e.name)
          if (e.isDirectory()) { stack.push(full); continue }
          const low = e.name.toLowerCase()
          if (!wanted.has(low) || found.has(low)) continue
          try {
            fs.mkdirSync(p.tools, { recursive: true })
            fs.copyFileSync(full, path.join(p.tools, low))
            found.add(low)
            emit({ type: 'item-log', message: `已解压安装：${low}` })
          } catch {}
        }
      }
    }
    try { fs.rmSync(tmpZip, { force: true }) } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    return needNames.every((n) => exists(path.join(p.tools, n)))
  }

  async function installEngine(p, emit, onPct) {
    ensureToolsScripts(p, emit)
    const names = ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']
    const missing = names.filter((n) => !exists(path.join(p.tools, n)))
    if (!missing.length) return { ok: true, error: '' }
    const sib = appTools()
    let done = 0
    const total = missing.length
    const tick = () => { done++; onPct(Math.round((done / total) * 100)) }
    const tryCopy = async (n) => {
      const dest = path.join(p.tools, n)
      const src = path.join(sib, n)
      if (exists(src) && path.resolve(src).toLowerCase() !== path.resolve(dest).toLowerCase()) {
        const ok = await copyToolFile(src, dest, emit)
        if (ok) tick()
        return ok
      }
      return false
    }
    if (missing.includes('yt-dlp.exe')) {
      if (cancelFlag) return { ok: false, error: '已取消' }
      emit({ type: 'item-log', message: '准备安装 yt-dlp.exe…' })
      if (!(await tryCopy('yt-dlp.exe'))) {
        const ok = await downloadFile('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', path.join(p.tools, 'yt-dlp.exe'), emit, onPct)
        if (!ok) return { ok: false, error: '下载 yt-dlp.exe 失败（网络不可达）' }
        tick()
      }
    }
    const ffMissing = ['ffmpeg.exe', 'ffprobe.exe'].filter((n) => missing.includes(n))
    if (ffMissing.length) {
      const needNet = []
      for (const n of ffMissing) {
        if (cancelFlag) return { ok: false, error: '已取消' }
        emit({ type: 'item-log', message: `准备安装 ${n}…` })
        if (await tryCopy(n)) continue
        needNet.push(n)
      }
      if (needNet.length) {
        const ok = await installFfmpegBundle(p, emit, onPct, needNet)
        if (!ok) return { ok: false, error: '下载 ffmpeg/ffprobe 失败（网络不可达或解压失败），请检查网络后重试' }
        for (const n of needNet) { if (exists(path.join(p.tools, n))) tick() }
        const still = needNet.filter((n) => !exists(path.join(p.tools, n)))
        if (still.length) return { ok: false, error: '安装 ' + still.join('/') + ' 失败' }
      }
    }
    return { ok: true, error: '' }
  }

  async function installOcr(p, emit, onPct) {
    if (cancelFlag) return { ok: false, error: '已取消' }
    ensureToolsScripts(p, emit)
    const srcScript = path.join(appTools(), 'ocr_local.py')
    const dstScript = path.join(p.tools, 'ocr_local.py')
    if (exists(srcScript) && path.resolve(srcScript).toLowerCase() !== path.resolve(dstScript).toLowerCase()) {
      try { fs.mkdirSync(p.tools, { recursive: true }); fs.copyFileSync(srcScript, dstScript) } catch (e) { return { ok: false, error: '复制本地 OCR 脚本失败：' + String((e && e.message) || e) } }
    }
    if (!exists(dstScript)) return { ok: false, error: `缺少本地 OCR 脚本：${dstScript}` }
    if (!exists(p.py)) return { ok: false, error: '转写运行环境尚未安装，请先安装「语音转写运行环境」（本地 OCR 复用其中的 Python 环境）' }
    const dest = path.join(p.tools, 'ocr_py')
    if (isDir(path.join(dest, 'rapidocr_onnxruntime'))) {
      onPct(100)
      emit({ type: 'item-log', message: '本地 OCR（RapidOCR）已安装，跳过重复下载' })
      return { ok: true, error: '' }
    }
    try { fs.mkdirSync(dest, { recursive: true }) } catch {}
    emit({ type: 'item-log', message: `开始安装本地 OCR（RapidOCR，中英文，纯文字校对）到隔离目录：${dest}` })
    const args = ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-warn-script-location', '--upgrade', '--target', dest, 'rapidocr-onnxruntime']
    let child
    try {
      child = spawnImpl(p.py, args, { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) })
    } catch (e) {
      return { ok: false, error: '启动 pip 失败：' + String((e && e.message) || e) }
    }
    activeChild = child
    let buf = ''
    let errTail = ''
    let pct = 5
    const onLine = (line) => {
      const l = String(line || '').trim()
      if (!l) return
      if (errTail.length < 2000) errTail = (errTail + '\n' + l).slice(-2000)
      emit({ type: 'item-log', message: l.slice(0, 400) })
      if (/Collecting|Downloading|Using cached/i.test(l)) { pct = Math.min(85, pct + 4); onPct(pct) }
      else if (/Installing collected packages/i.test(l)) { pct = 92; onPct(pct) }
      else if (/Successfully installed/i.test(l)) { pct = 98; onPct(pct) }
    }
    const pipe = (stream) => {
      if (!stream || typeof stream.on !== 'function') return
      stream.on('data', (d) => {
        buf += String(d)
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const line of lines) onLine(line)
      })
    }
    pipe(child.stdout)
    pipe(child.stderr)
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { onLine('[失败] ' + String((err && err.message) || err)); resolve(-1) })
    })
    activeChild = null
    if (buf.trim()) onLine(buf.trim())
    if (code !== 0) {
      const why = (errTail.split(/\r?\n/).filter((x) => x.trim()).slice(-2).join(' ') || ('退出码 ' + code)).slice(0, 200)
      return { ok: false, error: '本地 OCR 安装失败（pip 退出码 ' + code + '）：' + why }
    }
    if (!isDir(path.join(dest, 'rapidocr_onnxruntime'))) return { ok: false, error: 'pip 完成但未检测到 rapidocr_onnxruntime，请检查网络/镜像后重试' }
    onPct(100)
    return { ok: true, error: '' }
  }

  async function downloadFile(url, dest, emit, onPct) {
    try {
      const res = await fetch(url, { redirect: 'follow' })
      if (!res.ok || !res.body) { emit({ type: 'item-log', message: `下载失败 HTTP ${res.status}` }); return false }
      const total = Number(res.headers.get('content-length')) || 0
      const chunks = []
      let got = 0
      for await (const chunk of res.body) {
        chunks.push(chunk)
        got += chunk.length
        if (total > 0) { const pct = Math.min(100, Math.round((got / total) * 100)); onPct(pct); if (got % (512 * 1024) < chunk.length) emit({ type: 'item-progress', pct, message: `下载 ${path.basename(dest)} ${pct}%` }) }
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const tmp = dest + '.part'
      fs.writeFileSync(tmp, Buffer.concat(chunks))
      fs.renameSync(tmp, dest)
      return true
    } catch (e) {
      emit({ type: 'item-log', message: `下载异常：${String((e && e.message) || e)}` })
      return false
    }
  }

  async function installOne(id, event) {
    const emit = makeEmitter(event)
    const p = pathsNow()
    const meta = ITEM_META.find((x) => x.id === id)
    if (!meta) return { ok: false, error: '未知的组件：' + id }
    if (!meta.installable) return { ok: false, error: `${meta.name} 为可选/状态项，无需下载` }
    let pct = 0
    const onPct = (v) => {
      const n = Math.max(0, Math.min(100, Number(v) || 0))
      if (n === pct) return
      pct = n
      emit({ type: 'item-progress', itemId: id, itemName: meta.name, pct: n, message: `正在安装 ${meta.name} ${n}%` })
    }
    let r = null
    try {
      if (id === 'runtime') r = await installRuntime(p, (e) => emit(Object.assign({ itemId: id, itemName: meta.name }, e)), onPct)
      else if (id === 'model') r = await installModel(p, (e) => emit(Object.assign({ itemId: id, itemName: meta.name }, e)), onPct)
      else if (id === 'engine') r = await installEngine(p, (e) => emit(Object.assign({ itemId: id, itemName: meta.name }, e)), onPct)
      else if (id === 'ocr') r = await installOcr(p, (e) => emit(Object.assign({ itemId: id, itemName: meta.name }, e)), onPct)
      else r = { ok: false, error: '未实现的组件：' + id }
    } catch (e) {
      r = { ok: false, error: String((e && e.message) || e) }
    }
    const st = await getStatus()
    const item = st.items.find((x) => x.id === id)
    const ok = Boolean(r && r.ok && item && item.installed)
    const error = ok ? '' : ((r && r.error) || (item && item.required && !item.installed ? '安装后仍未检测到组件' : '安装失败'))
    return { ok, id, name: meta.name, error, pct: ok ? 100 : pct, detail: item ? item.detail : '' }
  }

  ipcMain.handle('env:status', async () => {
    try { return await getStatus() } catch (e) { return { ok: false, error: String((e && e.message) || e), items: [] } }
  })

  ipcMain.handle('env:installItem', async (event, payload) => {
    const id = String((payload && payload.id) || '')
    if (busy) return { ok: false, error: '正在配置系统环境，请稍候' }
    if (!id) return { ok: false, error: '缺少组件编号' }
    busy = true
    cancelFlag = false
    activeCtx = { index: 1, total: 1 }
    try {
      const r = await installOne(id, event)
      const status = await getStatus()
      return Object.assign({}, status, { ok: r.ok, error: r.error || '', result: r })
    } finally { busy = false; activeCtx = { index: 0, total: 0 } }
  })

  ipcMain.handle('env:setupAll', async (event) => {
    if (busy) return { ok: false, error: '正在配置系统环境，请稍候' }
    busy = true
    cancelFlag = false
    const emit = makeEmitter(event)
    const startedAt = Date.now()
    const succeeded = []
    const skipped = []
    const failed = []
    try {
      const before = await getStatus()
      const required = before.items.filter((x) => x.required && x.installable)
      const total = required.length
      emit({ type: 'all-start', total, message: `开始一键配置系统环境（共 ${total} 项必需组件；DirectML 显卡加速保持独立，不在此修改）` })
      let index = 0
      for (const item of required) {
        index++
        if (cancelFlag) { failed.push({ id: item.id, name: item.name, error: '已取消' }); continue }
        if (item.installed) {
          skipped.push({ id: item.id, name: item.name })
          emit({ type: 'item-skip', itemId: item.id, itemName: item.name, index, total, message: `已安装，跳过：${item.name}` })
          continue
        }
        emit({ type: 'item-start', itemId: item.id, itemName: item.name, index, total, pct: 0, message: `正在安装 ${index}/${total} · ${item.name}…` })
        activeCtx = { index, total }
        const r = await installOne(item.id, event)
        if (r.ok) {
          succeeded.push({ id: item.id, name: item.name })
          emit({ type: 'item-done', itemId: item.id, itemName: item.name, index, total, pct: 100, message: `完成：${item.name}` })
        } else {
          failed.push({ id: item.id, name: item.name, error: r.error || '安装失败' })
          emit({ type: 'item-failed', itemId: item.id, itemName: item.name, index, total, pct: r.pct || 0, error: r.error || '安装失败', message: `失败：${item.name}（${r.error || '安装失败'}）` })
        }
      }
      const after = await getStatus()
      const optional = after.items.filter((x) => !x.required)
      for (const opt of optional) emit({ type: 'item-status', itemId: opt.id, itemName: opt.name, installed: opt.installed, status: opt.status, detail: opt.detail, message: `${opt.installed ? '已就绪' : '可选/未安装'}：${opt.name}` })
      const result = {
        ok: failed.length === 0,
        succeeded,
        skipped,
        failed,
        optional,
        summary: after.summary,
        elapsedMs: Date.now() - startedAt,
      }
      emit({ type: 'all-done', ...result, message: failed.length === 0 ? `系统环境已就绪：成功 ${succeeded.length} 项、跳过 ${skipped.length} 项` : `配置结束：成功 ${succeeded.length} 项、跳过 ${skipped.length} 项、失败 ${failed.length} 项` })
      try { log(`一键配置结束 ok=${result.ok} 成功=${succeeded.length} 跳过=${skipped.length} 失败=${failed.length} 用时=${result.elapsedMs}ms`) } catch {}
      return result
    } catch (e) {
      const msg = String((e && e.message) || e)
      emit({ type: 'all-failed', error: msg, message: '配置系统环境失败：' + msg })
      let summary = null
      try { summary = (await getStatus()).summary } catch {}
      return { ok: false, error: msg, succeeded, skipped, failed, summary }
    } finally { busy = false; activeChild = null; activeCtx = { index: 0, total: 0 } }
  })

  ipcMain.handle('env:cancel', () => {
    cancelFlag = true
    try { if (activeChild && typeof activeChild.kill === 'function') activeChild.kill() } catch {}
    return { ok: true }
  })

  return { getStatus: () => getStatus() }
}

module.exports = { registerEnvIpc, ITEM_META }
