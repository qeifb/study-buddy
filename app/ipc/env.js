'use strict'

// 第101轮：配置系统环境——统一检测并由应用自带后台引擎静默下载全部系统组件
// 通道：env:status / env:setupAll / env:installItem / env:cancel；事件：env:setup-event
// 边界：不启动任何 GUI 客户端；DirectML/GPU 显卡加速开关与性能测试保持独立，不在本模块修改。
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { pipeline } = require('node:stream/promises')
const { spawn, spawnSync } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')
const toolsPaths = require('./tools-paths')
const paths = require('../core/paths')

// 第107轮：逐行读取子进程输出。
// 用 StringDecoder 处理跨 chunk 的多字节 UTF-8 字符——直接用 String(d) 时，中文若正好被 64KB 管道分块截断，
// 会被解成 U+FFFD「」乱码；stdout/stderr 还必须各用一个 reader，避免两路输出交叉拼接把半行切乱。
function makeLineReader(onLine) {
  const dec = new StringDecoder('utf8')
  let buf = ''
  const emitLine = (raw) => {
    const line = String(raw == null ? '' : raw).replace(/\r$/, '').trim()
    if (line) onLine(line)
  }
  return {
    feed(chunk) {
      try {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
        buf += dec.write(b)
      } catch {}
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() || ''
      for (const l of lines) emitLine(l)
    },
    flush() {
      try { buf += dec.end() } catch {}
      const rest = buf
      buf = ''
      for (const l of rest.split(/\r?\n/)) emitLine(l)
    },
  }
}

const ITEM_META = [
  { id: 'runtime', name: '语音转写运行环境', desc: 'Python 虚拟环境 + onnxruntime（含 DirectML 显卡加速运行时）/ numpy / kaldi_native_fbank', required: true, installable: true, sizeHint: '约 60MB（另需 Python 运行时；含 DirectML 显卡加速）' },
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

  // 下载统一走 Electron net.fetch（自动沿用 Windows 系统代理/代理软件）；纯 Node 测试环境回退全局 fetch。
  let _netFetch
  function electronNetFetch() {
    if (_netFetch !== undefined) return _netFetch
    _netFetch = null
    try {
      const electron = require('electron')
      if (electron && electron.net && typeof electron.net.fetch === 'function') _netFetch = electron.net.fetch.bind(electron.net)
    } catch {}
    return _netFetch
  }
  function doFetch(url, init) {
    const nf = electronNetFetch()
    if (nf) return nf(url, init)
    return globalThis.fetch(url, init)
  }
  // 兼容 Node/Electron 两种响应体：Web ReadableStream（getReader）或异步迭代器
  async function* bodyChunks(body) {
    if (!body) return
    if (typeof body.getReader === 'function') {
      const reader = body.getReader()
      try {
        while (true) {
          const r = await reader.read()
          if (!r || r.done) break
          if (r.value) yield Buffer.isBuffer(r.value) ? r.value : Buffer.from(r.value)
        }
      } finally { try { reader.releaseLock() } catch {} }
    } else {
      for await (const chunk of body) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    }
  }
  function cancelBody(body) {
    try { if (body && typeof body.cancel === 'function') Promise.resolve(body.cancel()).catch(() => {}) } catch {}
  }
  // 读取系统代理（供 yt-dlp 子进程使用；net.fetch 会自动处理，但外部 exe 需要显式 --proxy）
  async function proxyFor(url) {
    try {
      const electron = require('electron')
      const sess = electron && electron.session && electron.session.defaultSession
      if (!sess || typeof sess.resolveProxy !== 'function') return ''
      const rule = String((await sess.resolveProxy(url)) || '')
      for (const part of rule.split(';')) {
        const m = /^\s*(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+([^\s;]+)/i.exec(part)
        if (!m) continue
        const kind = m[1].toUpperCase()
        if (kind === 'PROXY' || kind === 'HTTPS') return 'http://' + m[2]
        if (kind === 'SOCKS5') return 'socks5://' + m[2]
        return 'socks4://' + m[2]
      }
    } catch {}
    return ''
  }
  function fileLooksValid(file, opts = {}) {
    try {
      const st = fs.statSync(file)
      if (!st.isFile() || st.size < Number(opts.minBytes || 1)) return false
      if (opts.pe || opts.zip) {
        const fd = fs.openSync(file, 'r')
        try {
          const b = Buffer.alloc(4)
          fs.readSync(fd, b, 0, 4, 0)
          if (opts.pe && !(b[0] === 0x4d && b[1] === 0x5a)) return false
          if (opts.zip && !(b[0] === 0x50 && b[1] === 0x4b)) return false
        } finally { fs.closeSync(fd) }
      }
      return true
    } catch { return false }
  }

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
    // DirectML 显卡加速运行时：随包 vendor/ortdml，或安装转写环境时 pip 安装到 pyenv 的 onnxruntime-directml（两处都有 capi/DirectML.dll）
    const hasDml = exists(path.join(p.tools, 'vendor', 'ortdml', 'onnxruntime', 'capi', 'DirectML.dll'))
      || exists(path.join(sp, 'onnxruntime', 'capi', 'DirectML.dll'))
    const miss = []
    if (!hasPy) miss.push('Python 虚拟环境')
    if (!hasScript) miss.push('transcribe.py')
    if (!hasOrt && !hasOrtVendor) miss.push('onnxruntime')
    if (!hasNumpy) miss.push('numpy')
    if (!hasKnf) miss.push('kaldi_native_fbank')
    const detail = miss.length
      ? `缺少：${miss.join('、')}`
      : (hasDml ? '运行环境已就绪（含 DirectML 显卡加速运行时）' : '运行环境已就绪（仅 CPU；可在配置时自动安装 DirectML 显卡加速运行时）')
    return { installed: hasPy && hasScript && (hasOrt || hasOrtVendor) && hasNumpy && hasKnf, hasDml, detail }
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
  const activeChildren = new Set()
  const activeAborts = new Set()
  let activeCtx = { index: 0, total: 0 }
  let itemCtx = new Map() // 并行一键配置：itemId -> { index, total, itemName }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  function trackChild(child) {
    try { if (child && typeof child.kill === 'function') activeChildren.add(child) } catch {}
  }
  function untrackChild(child) {
    try { activeChildren.delete(child) } catch {}
  }
  function newAbort() {
    const ctl = new AbortController()
    activeAborts.add(ctl)
    return ctl
  }
  function doneAbort(ctl) {
    try { activeAborts.delete(ctl) } catch {}
  }
  // 结束子进程树（Windows 下 PyInstaller/yt-dlp 等会再派生一层同名子进程，只 kill 父进程会留下孤儿占住管道导致暂停卡住）
  function killChildTree(child) {
    if (!child) return
    const pid = Number(child.pid || 0)
    if (process.platform === 'win32' && pid > 0) {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }) } catch {}
    }
    try { if (typeof child.kill === 'function') child.kill() } catch {}
  }
  // 并行任务取消：杀掉所有正在跑的子进程树，并中断所有进行中的网络下载
  function abortEverything() {
    for (const ctl of Array.from(activeAborts)) { try { ctl.abort() } catch {} }
    activeAborts.clear()
    for (const child of Array.from(activeChildren)) { killChildTree(child) }
    activeChildren.clear()
  }

  function makeEmitter(event) {
    return (payload) => {
      const ev = Object.assign({ at: Date.now() }, payload || {})
      if (ev.type === 'item-progress') {
        const pct = Number.isFinite(Number(ev.pct)) ? Math.round(Number(ev.pct)) : null
        const meta = ev.itemId ? itemCtx.get(ev.itemId) : null
        const c = meta || (activeCtx.total > 0 ? activeCtx : null)
        if (c) {
          ev.index = c.index
          ev.total = c.total
          const label = ev.itemName || ev.message || ''
          ev.message = `正在安装 ${c.index}/${c.total} · ${label}${pct !== null ? ' ' + pct + '%' : ''}`
        }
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

  async function installRuntime(p, emit, onPct, opts) {
    ensureToolsScripts(p, emit)
    if (!exists(p.setup)) return { ok: false, error: `找不到安装脚本：${p.setup}` }
    emit({ type: 'item-log', message: `启动系统环境安装脚本：${p.setup}` })
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p.setup]
    // 并行一键配置时：模型下载交给独立的 model 任务（与 pip 安装同时进行），脚本里跳过模型与自检
    if (opts && opts.skipModel) args.push('-SkipModel')
    // 统一 UTF-8：PYTHONUTF8/PYTHONIOENCODING 让脚本里的 pip / python 子进程输出 UTF-8（避免按 GBK 写出被按 UTF-8 解码成乱码）
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' })
    const child = spawnImpl('powershell', args, { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    trackChild(child)
    let directMlNotified = false
    const onLine = (line) => {
      const mp = /(\d{1,3})\s*%/.exec(line)
      if (mp) onPct(Math.max(0, Math.min(100, Number(mp[1]))))
      emit({ type: 'item-log', message: line })
      // DirectML 运行时安装完成后立即同步「已安装」状态（不必等脚本最后一行收尾）
      if (!directMlNotified && /DirectML 显卡加速运行时已安装|运行时齐全（含 DirectML 显卡加速运行时）/.test(line)) {
        directMlNotified = true
        emit({ type: 'item-status', itemId: 'runtime', itemName: '语音转写运行环境', installed: true, status: 'installed', detail: 'DirectML 显卡加速运行时已安装（正在收尾）', message: 'DirectML 显卡加速运行时已安装' })
      }
    }
    const outR = makeLineReader(onLine)
    const errR = makeLineReader(onLine)
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => outR.feed(d))
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => errR.feed(d))
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { emit({ type: 'item-log', message: '[失败] ' + String((err && err.message) || err) }); resolve(-1) })
    })
    untrackChild(child)
    outR.flush()
    errR.flush()
    return { ok: code === 0, error: code === 0 ? '' : (cancelFlag ? '已取消' : `安装脚本退出码 ${code}`) }
  }

  async function installModel(p, emit, onPct) {
    ensureToolsScripts(p, emit)
    if (!exists(p.py)) return { ok: false, error: '转写运行环境尚未安装，请先安装「语音转写运行环境」' }
    if (!exists(p.downloadScript)) return { ok: false, error: `缺少下载脚本：${p.downloadScript}` }
    // 统一 UTF-8 输出，避免中文进度行在管道里按 GBK 解码成乱码
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' })
    const child = spawnImpl(p.py, [p.downloadScript, '--dest', p.modelDir], { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    trackChild(child)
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
    const outR = makeLineReader(handleLine)
    const errR = makeLineReader((line) => emit({ type: 'item-log', message: line.slice(0, 400) }))
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => outR.feed(d))
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => errR.feed(d))
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { emit({ type: 'item-log', message: '[失败] ' + String((err && err.message) || err) }); resolve(-1) })
    })
    untrackChild(child)
    outR.flush()
    errR.flush()
    return { ok: code === 0, error: code === 0 ? '' : (cancelFlag ? '已取消' : `模型下载脚本退出码 ${code}`) }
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
          // 第106轮：*.ogg（性能测试语音素材）随脚本一起复制到可写 tools 目录
          if (!/\.(py|ps1|ogg|flac|wav)$/i.test(name)) continue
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

  // yt-dlp 接管大文件下载：走系统代理、多片段并发、分块 HTTP 下载（单文件也尽量拉满连接）
  async function downloadViaYtdlp(ytdlpExe, url, dest, emit, onPct, label) {
    const dir = path.dirname(dest)
    try { fs.mkdirSync(dir, { recursive: true }) } catch {}
    const prefix = `.ytdl-${process.pid}-${Date.now()}`
    const cleanupTemp = () => {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.startsWith(prefix + '.')) { try { fs.rmSync(path.join(dir, f), { force: true }) } catch {} }
        }
      } catch {}
    }
    const outTpl = path.join(dir, `${prefix}.%(ext)s`)
    const args = [
      '--no-playlist', '--no-part', '--no-warnings', '--no-check-certificates',
      '--newline', '--no-simulate',
      '--retries', '10', '--fragment-retries', '10', '--socket-timeout', '30',
      '--http-chunk-size', '8M', '-N', '16',
      '-o', outTpl,
    ]
    const proxy = await proxyFor(url)
    if (proxy) args.push('--proxy', proxy)
    args.push(String(url))
    emit({ type: 'item-log', message: `由 yt-dlp 接管下载 ${label}${proxy ? '（经系统代理）' : ''}，多连接并发拉满…` })
    return await new Promise((resolve) => {
      let child
      try {
        child = spawnImpl(ytdlpExe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        emit({ type: 'item-log', message: `启动 yt-dlp 失败：${String((e && e.message) || e)}` })
        return resolve(false)
      }
      trackChild(child)
      let lastPct = -1
      let errTail = ''
      const onLine = (line) => {
        const m = /(\d+(?:\.\d+)?)%/.exec(line)
        if (m) {
          const pct = Math.max(0, Math.min(100, Number(m[1]) || 0))
          const rounded = Math.round(pct)
          if (rounded !== lastPct) { lastPct = rounded; try { onPct(rounded) } catch {} }
          return
        }
        if (/error/i.test(line) || /^ERROR/i.test(line)) errTail = (errTail + ' ' + line).slice(-400)
        if (/^\[download\]\s+Destination:/i.test(line)) emit({ type: 'item-log', message: line.slice(0, 200) })
      }
      const outR = makeLineReader(onLine)
      const errR = makeLineReader(onLine)
      if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => outR.feed(d))
      if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => errR.feed(d))
      child.on('error', (e) => {
        untrackChild(child)
        cleanupTemp()
        emit({ type: 'item-log', message: `yt-dlp 启动异常：${String((e && e.message) || e)}` })
        resolve(false)
      })
      child.on('close', (code) => {
        untrackChild(child)
        outR.flush()
        errR.flush()
        if (cancelFlag) { cleanupTemp(); return resolve(false) }
        if (code !== 0) {
          cleanupTemp()
          emit({ type: 'item-log', message: `yt-dlp 下载 ${label} 失败（退出码 ${code}）：${(errTail.trim() || '网络不可达').slice(0, 200)}` })
          return resolve(false)
        }
        let produced = ''
        try {
          const files = fs.readdirSync(dir).filter((f) => f.startsWith(prefix + '.') && !/\.part$/i.test(f))
          for (const f of files) {
            const full = path.join(dir, f)
            try { if (!produced || fs.statSync(full).size > fs.statSync(produced).size) produced = full } catch {}
          }
        } catch {}
        if (!produced) {
          cleanupTemp()
          emit({ type: 'item-log', message: `yt-dlp 已退出但未找到输出文件（${label}）` })
          return resolve(false)
        }
        try {
          try { fs.rmSync(dest, { force: true }) } catch {}
          fs.renameSync(produced, dest)
          cleanupTemp()
          try { onPct(100) } catch {}
          resolve(true)
        } catch (e) {
          cleanupTemp()
          emit({ type: 'item-log', message: `保存 ${label} 失败：${String((e && e.message) || e)}` })
          try { fs.rmSync(produced, { force: true }) } catch {}
          resolve(false)
        }
      })
    })
  }

  // 打包版不再内置 ffmpeg/ffprobe：首次配置环境时联网下载单个可执行文件。
  // 优先走 npmmirror 国内镜像的 ffmpeg-static 6.1.1 单文件压缩包（每个约 29MB，8 连接 Range 很快，gzip 解压即 exe）；
  // 全部失败再回退 gyan.dev / GitHub / 镜像站的 FFmpeg 大 zip 解压方案。
  // 注意：不再用 yt-dlp 下载 ffmpeg —— 单文件只能单连接串行分块，PyInstaller 子进程在部分代理网络下还会卡死。
  const FFMPEG_GZ_SOURCES = {
    'ffmpeg.exe': [
      'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.1.1/ffmpeg-win32-x64.gz',
      'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffmpeg-win32-x64.gz',
    ],
    'ffprobe.exe': [
      'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.1.1/ffprobe-win32-x64.gz',
      'https://registry.npmmirror.com/-/binary/ffmpeg-static/b6.0/ffprobe-win32-x64.gz',
    ],
  }

  async function installExeFromGz(p, name, url, emit, onPct) {
    const dest = path.join(p.tools, name)
    const tmpGz = path.join(p.tools, `.${name}.download.gz`)
    const tmpExe = dest + '.part'
    try {
      try { if (exists(tmpGz)) fs.rmSync(tmpGz, { force: true }) } catch {}
      try { if (exists(tmpExe)) fs.rmSync(tmpExe, { force: true }) } catch {}
      const got = await downloadFile(url, tmpGz, emit, onPct, { label: name })
      if (!got) return false
      let magic = ''
      try {
        const fd = fs.openSync(tmpGz, 'r')
        try { const b = Buffer.alloc(2); fs.readSync(fd, b, 0, 2, 0); magic = b.toString('hex') } finally { fs.closeSync(fd) }
      } catch {}
      if (magic !== '1f8b') { emit({ type: 'item-log', message: `${name} 压缩包校验失败，尝试下一个下载源…` }); return false }
      emit({ type: 'item-log', message: `正在解压 ${name}…` })
      await pipeline(fs.createReadStream(tmpGz), zlib.createGunzip(), fs.createWriteStream(tmpExe))
      if (!fileLooksValid(tmpExe, { minBytes: 1024 * 1024, pe: true })) {
        emit({ type: 'item-log', message: `${name} 解压校验失败，尝试下一个下载源…` })
        return false
      }
      try { fs.rmSync(dest, { force: true }) } catch {}
      fs.renameSync(tmpExe, dest)
      emit({ type: 'item-log', message: `已安装：${name}` })
      return true
    } catch (e) {
      if (!cancelFlag) emit({ type: 'item-log', message: `${name} 下载/解压失败：${String((e && e.message) || e)}` })
      return false
    } finally {
      try { if (exists(tmpGz)) fs.rmSync(tmpGz, { force: true }) } catch {}
      try { if (exists(tmpExe)) fs.rmSync(tmpExe, { force: true }) } catch {}
    }
  }

  async function installFfmpegBundle(p, emit, onPct, needNames) {
    const targets = needNames.slice()
    // 阶段 1：npmmirror 单文件 gz（速度快、无需解压整包）
    for (let i = 0; i < targets.length; i++) {
      const name = targets[i]
      if (exists(path.join(p.tools, name))) continue
      const base = (i / targets.length) * 100
      const span = 100 / targets.length
      const urls = FFMPEG_GZ_SOURCES[name] || []
      for (const url of urls) {
        if (cancelFlag) return false
        emit({ type: 'item-log', message: `下载 ${name}：${url}` })
        const ok = await installExeFromGz(p, name, url, emit, (pct) => { try { onPct(base + span * (Number(pct) || 0) / 100) } catch {} })
        if (ok) break
      }
    }
    if (targets.every((n) => exists(path.join(p.tools, n)))) { try { onPct(100) } catch {}; return true }
    if (cancelFlag) return false
    // 阶段 2：回退整包 zip 解压
    const fallbackPct = (pct) => { try { onPct(Math.min(100, Number(pct) || 0)) } catch {} }
    const urls = [
      'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
      'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip',
      'https://ghproxy.net/https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip',
      'https://ghfast.top/https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip',
    ]
    const tmpZip = path.join(p.tools, '.ffmpeg-download.zip')
    const tmpDir = path.join(p.tools, '.ffmpeg-extract')
    for (const url of urls) {
      if (cancelFlag) return false
      emit({ type: 'item-log', message: `下载 FFmpeg：${url}` })
      try { if (exists(tmpZip)) fs.rmSync(tmpZip, { force: true }) } catch {}
      let got = await downloadFile(url, tmpZip, emit, fallbackPct, { label: 'ffmpeg' })
      if (got && !fileLooksValid(tmpZip, { minBytes: 1024 * 1024, zip: true })) {
        emit({ type: 'item-log', message: 'FFmpeg 压缩包校验失败，尝试下一个下载源…' })
        try { fs.rmSync(tmpZip, { force: true }) } catch {}
        got = false
      }
      if (!got) continue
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
              if (!fileLooksValid(full, { minBytes: 100 * 1024, pe: true })) {
                emit({ type: 'item-log', message: `跳过无效文件：${low}` })
                continue
              }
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
      const done = needNames.every((n) => exists(path.join(p.tools, n)))
      if (done) { try { onPct(100) } catch {}; return true }
      emit({ type: 'item-log', message: '当前下载源的 FFmpeg 包不可用，尝试下一个下载源…' })
    }
    return false
  }

  async function installEngine(p, emit, onPct) {
    ensureToolsScripts(p, emit)
    const names = ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']
    const missing = names.filter((n) => !exists(path.join(p.tools, n)))
    if (!missing.length) return { ok: true, error: '' }
    const sib = appTools()
    const tryCopy = async (n) => {
      const dest = path.join(p.tools, n)
      const src = path.join(sib, n)
      if (exists(src) && path.resolve(src).toLowerCase() !== path.resolve(dest).toLowerCase()) {
        return await copyToolFile(src, dest, emit)
      }
      return false
    }
    const need = { ytdlp: false, ffmpeg: [] }
    if (missing.includes('yt-dlp.exe')) {
      emit({ type: 'item-log', message: '准备安装 yt-dlp.exe…' })
      if (!(await tryCopy('yt-dlp.exe'))) need.ytdlp = true
    }
    for (const n of ['ffmpeg.exe', 'ffprobe.exe']) {
      if (!missing.includes(n)) continue
      emit({ type: 'item-log', message: `准备安装 ${n}…` })
      if (!(await tryCopy(n))) need.ffmpeg.push(n)
    }
    if (!need.ytdlp && !need.ffmpeg.length) return { ok: true, error: '' }
    if (cancelFlag) return { ok: false, error: '已取消' }

    // 先装 yt-dlp（下载引擎本体），再下载 ffmpeg（应用内置 net.fetch 8 连接分片），按权重合成同一进度条
    const wYt = need.ytdlp ? (need.ffmpeg.length ? 20 : 100) : 0
    const wFf = need.ffmpeg.length ? 100 - wYt : 0
    const prog = { yt: 0, ff: 0 }
    let lastPct = -1
    const setProg = (k, frac) => {
      const f = Math.max(0, Math.min(1, Number(frac) || 0))
      prog[k] = Math.max(prog[k], f)
      const val = Math.round(prog.yt * wYt + prog.ff * wFf)
      if (val > lastPct) { lastPct = val; onPct(val) }
    }
    const ytdlpDest = path.join(p.tools, 'yt-dlp.exe')
    if (need.ytdlp) {
      const urls = [
        'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
        'https://ghfast.top/https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
        'https://ghproxy.net/https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe',
      ]
      let ok = false
      for (const url of urls) {
        if (cancelFlag) return { ok: false, error: '已取消' }
        emit({ type: 'item-log', message: `优先下载 yt-dlp.exe：${url}` })
        const got = await downloadFile(url, ytdlpDest, emit, (pct) => setProg('yt', pct / 100), { label: 'yt-dlp.exe' })
        if (got && fileLooksValid(ytdlpDest, { minBytes: 1024 * 1024, pe: true })) { ok = true; break }
        if (got) emit({ type: 'item-log', message: 'yt-dlp.exe 校验失败（不是有效的可执行文件），尝试备用下载源…' })
        try { fs.rmSync(ytdlpDest, { force: true }) } catch {}
      }
      if (!ok) return { ok: false, error: cancelFlag ? '已取消' : '下载 yt-dlp.exe 失败（网络不可达或下载源异常）' }
      setProg('yt', 1)
    }
    if (need.ffmpeg.length) {
      const ok = await installFfmpegBundle(p, emit, (pct) => setProg('ff', pct / 100), need.ffmpeg)
      if (!ok) return { ok: false, error: cancelFlag ? '已取消' : '下载 ffmpeg/ffprobe 失败（网络不可达或解压失败），请检查网络后重试' }
      setProg('ff', 1)
      const still = need.ffmpeg.filter((n) => !exists(path.join(p.tools, n)))
      if (still.length) return { ok: false, error: '安装 ' + still.join('/') + ' 失败' }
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
      child = spawnImpl(p.py, args, { cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }) })
    } catch (e) {
      return { ok: false, error: '启动 pip 失败：' + String((e && e.message) || e) }
    }
    trackChild(child)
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
    const outR = makeLineReader(onLine)
    const errR = makeLineReader(onLine)
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', (d) => outR.feed(d))
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', (d) => errR.feed(d))
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { onLine('[失败] ' + String((err && err.message) || err)); resolve(-1) })
    })
    untrackChild(child)
    outR.flush()
    errR.flush()
    if (code !== 0) {
      if (cancelFlag) return { ok: false, error: '已取消' }
      const why = (errTail.split(/\r?\n/).filter((x) => x.trim()).slice(-2).join(' ') || ('退出码 ' + code)).slice(0, 200)
      return { ok: false, error: '本地 OCR 安装失败（pip 退出码 ' + code + '）：' + why }
    }
    if (!isDir(path.join(dest, 'rapidocr_onnxruntime'))) return { ok: false, error: 'pip 完成但未检测到 rapidocr_onnxruntime，请检查网络/镜像后重试' }
    onPct(100)
    return { ok: true, error: '' }
  }

  // 单连接流式下载（服务器不支持分片或分片失败时回退）；边下边写盘，不把大文件整块放内存
  async function downloadSingleStream(url, dest, emit, onPct, label) {
    const ctl = newAbort()
    const tmp = dest + '.part'
    let idleTimer = null
    const armIdle = (ms) => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => { try { ctl.abort() } catch {} }, ms)
    }
    try {
      armIdle(45000)
      const res = await doFetch(url, { redirect: 'follow', signal: ctl.signal })
      if (!res.ok || !res.body) { cancelBody(res.body); emit({ type: 'item-log', message: `下载失败 HTTP ${res.status}（${label}）` }); return false }
      const total = Number(res.headers.get('content-length')) || 0
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const fh = await fs.promises.open(tmp, 'w')
      let got = 0
      let lastAt = 0
      try {
        for await (const chunk of bodyChunks(res.body)) {
          armIdle(45000)
          if (cancelFlag) throw new Error('已取消')
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          await fh.write(buf)
          got += buf.length
          const now = Date.now()
          if (total > 0 && now - lastAt >= 180) {
            lastAt = now
            onPct(Math.min(100, Math.round((got / total) * 100)))
          }
        }
      } finally {
        if (idleTimer) clearTimeout(idleTimer)
        try { await fh.close() } catch {}
      }
      if (total > 0 && got !== total) {
        emit({ type: 'item-log', message: `下载不完整：${label}（${got}/${total} 字节）` })
        try { fs.rmSync(tmp, { force: true }) } catch {}
        return false
      }
      fs.renameSync(tmp, dest)
      onPct(100)
      return true
    } catch (e) {
      if (idleTimer) clearTimeout(idleTimer)
      if (!cancelFlag) emit({ type: 'item-log', message: `下载异常：${String((e && e.message) || e)}` })
      // 暂停/取消或异常中断时清掉未完成的临时文件
      try { fs.rmSync(tmp, { force: true }) } catch {}
      return false
    } finally { if (idleTimer) clearTimeout(idleTimer); doneAbort(ctl) }
  }

  // 多连接分片下载：文件按 ~2MB 分片，8 个并发 Range 连接各写各自偏移；任一分片失败/空闲超时重试 4 次
  async function downloadRangeParallel(url, tmp, total, emit, onPct, label) {
    const workers = 8
    const chunkSize = Math.max(1024 * 1024, Math.min(8 * 1024 * 1024, Math.ceil(total / (workers * 2))))
    const jobs = []
    for (let start = 0; start < total; start += chunkSize) jobs.push({ start, end: Math.min(total, start + chunkSize) - 1 })
    try {
      const fd = fs.openSync(tmp, 'w')
      try { fs.ftruncateSync(fd, total) } finally { fs.closeSync(fd) }
    } catch (e) {
      emit({ type: 'item-log', message: `创建临时文件失败：${String((e && e.message) || e)}` })
      return false
    }
    let nextIdx = 0
    let got = 0
    let lastAt = 0
    let lastReported = -1
    let failed = false
    const emitPct = (value) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(value) || 0)))
      if (pct > lastReported) { lastReported = pct; onPct(pct) }
    }
    const bump = (n) => {
      got = Math.max(0, got + n)
      const now = Date.now()
      if (got >= total || now - lastAt >= 180) {
        lastAt = now
        emitPct((got / total) * 100)
      }
    }
    const worker = async () => {
      let fh = null
      try { fh = await fs.promises.open(tmp, 'r+') } catch { failed = true; return }
      try {
        while (!failed && !cancelFlag) {
          const i = nextIdx++
          if (i >= jobs.length) break
          const job = jobs[i]
          let ok = false
          for (let attempt = 1; attempt <= 4 && !ok && !failed && !cancelFlag; attempt++) {
            const ctl = newAbort()
            let idleTimer = null
            const armIdle = () => {
              if (idleTimer) clearTimeout(idleTimer)
              idleTimer = setTimeout(() => { try { ctl.abort() } catch {} }, 30000)
            }
            let attemptGot = 0
            try {
              armIdle()
              const res = await doFetch(url, { redirect: 'follow', headers: { Range: `bytes=${job.start}-${job.end}` }, signal: ctl.signal })
              if (res.status !== 206) { cancelBody(res.body); throw new Error('HTTP ' + res.status) }
              let pos = job.start
              for await (const chunk of bodyChunks(res.body)) {
                armIdle()
                if (failed || cancelFlag) throw new Error('已取消')
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
                if (!buf.length) continue
                await fh.write(buf, 0, buf.length, pos)
                pos += buf.length
                attemptGot += buf.length
                bump(buf.length)
              }
              if (pos !== job.end + 1) throw new Error('分片未下完')
              ok = true
            } catch (e) {
              // 失败分片重试前扣回本次已计入的进度，避免重试把进度虚增到 100%
              if (attemptGot) bump(-attemptGot)
              if (cancelFlag) break
              if (attempt >= 4) {
                failed = true
                emit({ type: 'item-log', message: `分片下载失败：${label} 第 ${i + 1}/${jobs.length} 片（${String((e && e.message) || e)}）` })
              } else {
                await sleep(500 * attempt)
              }
            } finally { if (idleTimer) clearTimeout(idleTimer); doneAbort(ctl) }
          }
          if (!ok) { failed = true; break }
        }
      } finally { try { await fh.close() } catch {} }
    }
    await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, () => worker()))
    if (failed || cancelFlag) return false
    try { return fs.statSync(tmp).size === total } catch { return false }
  }

  async function downloadFile(url, dest, emit, onPct, opts = {}) {
    const label = opts.label || path.basename(dest)
    const tmp = dest + '.part'
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    try { fs.rmSync(tmp, { force: true }) } catch {}
    // 1) 探测总长与是否支持 Range 分片
    let total = 0
    let rangeOk = false
    const pctl = newAbort()
    try {
      const res = await doFetch(url, { redirect: 'follow', headers: { Range: 'bytes=0-0' }, signal: pctl.signal })
      const cr = res.headers.get('content-range') || ''
      const m = /\/(\d+)\s*$/.exec(cr)
      if (res.status === 206 && m) {
        total = Number(m[1]) || 0
        rangeOk = total > 0
      } else if (res.ok) {
        const cl = Number(res.headers.get('content-length')) || 0
        if (res.status === 200 && cl > 0) total = cl
      } else {
        cancelBody(res.body)
        emit({ type: 'item-log', message: `下载失败 HTTP ${res.status}（${label}）` })
        return false
      }
      cancelBody(res.body)
    } catch (e) {
      if (!cancelFlag) emit({ type: 'item-log', message: `探测下载源失败：${String((e && e.message) || e)}` })
    } finally { doneAbort(pctl) }
    if (cancelFlag) return false
    // 2) 大文件优先多连接分片
    if (rangeOk && total >= 4 * 1024 * 1024) {
      emit({ type: 'item-log', message: `多线程下载 ${label}（${(total / 1048576).toFixed(1)} MB，8 连接分片）` })
      const ok = await downloadRangeParallel(url, tmp, total, emit, onPct, label)
      if (ok) {
        try { fs.renameSync(tmp, dest); onPct(100); return true } catch (e) { emit({ type: 'item-log', message: `写入 ${label} 失败：${String((e && e.message) || e)}` }); return false }
      }
      try { fs.rmSync(tmp, { force: true }) } catch {}
      if (cancelFlag) return false
      emit({ type: 'item-log', message: `多线程下载未成功，改用单连接重试 ${label}…` })
    }
    // 3) 回退：单连接流式下载
    return downloadSingleStream(url, dest, emit, onPct, label)
  }

  async function runInstall(id, emit, onPct, opts) {
    const p = pathsNow()
    if (id === 'runtime') return installRuntime(p, emit, onPct, opts)
    if (id === 'model') return installModel(p, emit, onPct)
    if (id === 'engine') return installEngine(p, emit, onPct)
    if (id === 'ocr') return installOcr(p, emit, onPct)
    return { ok: false, error: '未实现的组件：' + id }
  }

  async function installOne(id, event) {
    const emit = makeEmitter(event)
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
      r = await runInstall(id, (e) => emit(Object.assign({ itemId: id, itemName: meta.name }, e)), onPct)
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

  // 并行一键配置时，脚本以 -SkipModel 跳过了模型下载与自检；模型就绪后在这里做一次真实加载自检
  async function selfTestRuntime(p, emit, itemId, itemName) {
    if (!exists(p.py)) return { ok: false, error: '自检失败：找不到 Python 虚拟环境' }
    const pyCode = [
      'import os, sys',
      'sys.path.insert(0, os.environ.get("STUDY_TOOLS") or "")',
      'sys.path.insert(0, os.path.join(os.environ.get("STUDY_TOOLS") or "", "vendor", "knf"))',
      'from asr_sensevoice import SenseVoiceEngine',
      'e = SenseVoiceEngine(os.environ.get("SB_MODEL_DIR") or "", provider="auto")',
      'print("provider=" + str(e.provider))',
      'print("SELFTEST_OK")',
    ].join('\n')
    let child
    try {
      child = spawnImpl(p.py, ['-c', pyCode], {
        cwd: p.tools, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { STUDY_TOOLS: p.tools, SB_MODEL_DIR: p.modelDir, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
      })
    } catch (e) {
      return { ok: false, error: '自检失败：' + String((e && e.message) || e) }
    }
    trackChild(child)
    let out = ''
    let errTail = ''
    const outDec = new StringDecoder('utf8')
    const errDec = new StringDecoder('utf8')
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (d) => { try { out = (out + outDec.write(Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8'))).slice(-4000) } catch {} })
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { try { errTail = (errTail + errDec.write(Buffer.isBuffer(d) ? d : Buffer.from(String(d), 'utf8'))).slice(-1500) } catch {} })
    }
    const exitCode = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', () => resolve(-1))
    })
    untrackChild(child)
    try { out += outDec.end() } catch {}
    try { errTail += errDec.end() } catch {}
    emit({ type: 'item-log', itemId, itemName, message: '[自检] ' + (out.trim() || errTail.trim() || ('退出码 ' + exitCode)).slice(-600) })
    if (exitCode === 0 && /SELFTEST_OK/.test(out)) return { ok: true }
    return { ok: false, error: '自检失败：SenseVoice 模型加载不了（详见安装日志）' }
  }

  ipcMain.handle('env:installItem', async (event, payload) => {
    const id = String((payload && payload.id) || '')
    if (busy) return { ok: false, error: '正在配置系统环境，请稍候' }
    if (!id) return { ok: false, error: '缺少组件编号' }
    busy = true
    cancelFlag = false
    itemCtx = new Map()
    activeCtx = { index: 1, total: 1 }
    try {
      const r = await installOne(id, event)
      const status = await getStatus()
      return Object.assign({}, status, { ok: r.ok, error: r.error || '', result: r })
    } finally { busy = false; activeCtx = { index: 0, total: 0 }; activeChildren.clear(); activeAborts.clear() }
  })

  // 并行一键配置：runtime（Python venv + pip）、model（多线程分片下载，venv 一出现就开始）、
  // engine（yt-dlp + ffmpeg 并行多连接下载）三项同时进行，总耗时取最慢的一项；
  // DirectML 显卡加速开关仍保持独立，不在此修改。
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
      itemCtx = new Map(required.map((it, i) => [it.id, { index: i + 1, total, itemName: it.name }]))
      activeCtx = { index: 0, total: 0 }
      emit({ type: 'all-start', total, message: `开始并行配置系统环境（共 ${total} 项必需组件，将同时下载；DirectML 显卡加速保持独立，不在此修改）` })

      const pending = []
      for (const item of required) {
        const c = itemCtx.get(item.id)
        if (item.installed) {
          skipped.push({ id: item.id, name: item.name })
          emit({ type: 'item-skip', itemId: item.id, itemName: item.name, index: c.index, total, message: `已安装，跳过：${item.name}` })
        } else {
          pending.push(item)
        }
      }
      const p = pathsNow()
      const pendingIds = new Set(pending.map((x) => x.id))
      const needParallelModel = pendingIds.has('runtime') && pendingIds.has('model')

      const settle = (item, r) => {
        const c = itemCtx.get(item.id)
        if (r && r.ok) {
          succeeded.push({ id: item.id, name: item.name })
          emit({ type: 'item-done', itemId: item.id, itemName: item.name, index: c.index, total, pct: 100, message: `完成：${item.name}` })
        } else {
          failed.push({ id: item.id, name: item.name, error: (r && r.error) || '安装失败' })
          emit({ type: 'item-failed', itemId: item.id, itemName: item.name, index: c.index, total, pct: (r && r.pct) || 0, error: (r && r.error) || '安装失败', message: `失败：${item.name}（${(r && r.error) || '安装失败'}）` })
        }
      }

      let runtimeSettled = false
      let releaseModel = null
      const modelGate = new Promise((resolve) => { releaseModel = resolve })

      // pre 可选：在安装本体前先做前置等待（model 等 runtime 建出虚拟环境）；返回 {ok:false,error} 则直接判失败
      const runTask = async (item, pre) => {
        const c = itemCtx.get(item.id)
        emit({ type: 'item-start', itemId: item.id, itemName: item.name, index: c.index, total, pct: 0, message: `正在安装 ${c.index}/${total} · ${item.name}…` })
        let pct = 0
        const onPct = (v) => {
          const n = Math.max(0, Math.min(100, Number(v) || 0))
          if (n === pct) return
          pct = n
          emit({ type: 'item-progress', itemId: item.id, itemName: item.name, pct: n, message: `正在安装 ${item.name} ${n}%` })
        }
        let r = null
        try {
          if (typeof pre === 'function') {
            const pr = await pre()
            if (pr && pr.ok === false) r = pr
          }
          if (!r) {
            r = await runInstall(item.id, (e) => emit(Object.assign({ itemId: item.id, itemName: item.name }, e)), onPct, { skipModel: needParallelModel && item.id === 'runtime' })
          }
        } catch (e) {
          r = { ok: false, error: String((e && e.message) || e) }
        }
        // 第108轮：暂停（env:cancel）导致的非成功结果统一归为「已取消」，供界面显示为已暂停而非失败
        if (cancelFlag && r && !r.ok) r = Object.assign({}, r, { error: '已取消' })
        let ok = false
        let error = ''
        try {
          const stRes = await getStatus()
          const cur = stRes.items.find((x) => x.id === item.id)
          ok = Boolean(r && r.ok && cur && cur.installed)
          error = ok ? '' : ((r && r.error) || (cur && cur.required && !cur.installed ? '安装后仍未检测到组件' : '安装失败'))
        } catch (e) {
          error = (r && r.error) || String((e && e.message) || e)
        }
        return { ok, error, pct: ok ? 100 : pct }
      }

      const taskRuntime = async () => {
        const item = pending.find((x) => x.id === 'runtime')
        if (!item) { runtimeSettled = true; return }
        let r = { ok: false, error: '安装失败', pct: 0 }
        try {
          r = await runTask(item)
          runtimeSettled = true
          if (r.ok && needParallelModel) {
            const mr = await modelGate
            if (mr && mr.ok) {
              const stt = await selfTestRuntime(p, emit, item.id, item.name)
              if (!stt.ok) r = { ok: false, error: stt.error || '自检失败', pct: 90 }
              else emit({ type: 'item-log', itemId: item.id, itemName: item.name, message: '[完成] 自检通过：SenseVoice 模型加载正常' })
            }
          }
        } catch (e) {
          runtimeSettled = true
          r = { ok: false, error: String((e && e.message) || e), pct: 0 }
        }
        settle(item, r)
      }

      const taskModel = async () => {
        const item = pending.find((x) => x.id === 'model')
        if (!item) { if (releaseModel) releaseModel({ ok: false }); return }
        let r = null
        try {
          r = await runTask(item, async () => {
            if (exists(p.py)) return null
            emit({ type: 'item-log', itemId: item.id, itemName: item.name, message: '等待并行任务创建 Python 虚拟环境后立即开始下载模型…' })
            const deadline = Date.now() + 20 * 60 * 1000
            while (!cancelFlag && !exists(p.py) && !runtimeSettled && Date.now() < deadline) await sleep(400)
            if (cancelFlag) return { ok: false, error: '已取消' }
            if (!exists(p.py)) {
              return { ok: false, error: runtimeSettled ? '转写运行环境未就绪（缺少 Python 虚拟环境），无法下载模型' : '等待 Python 虚拟环境超时' }
            }
            return null
          })
        } catch (e) {
          r = { ok: false, error: String((e && e.message) || e), pct: 0 }
        } finally {
          try { if (releaseModel) releaseModel(r || { ok: false }) } catch {}
        }
        settle(item, r || { ok: false, error: '安装失败', pct: 0 })
      }

      const taskEngine = async () => {
        const item = pending.find((x) => x.id === 'engine')
        if (!item) return
        let r = null
        try { r = await runTask(item) } catch (e) { r = { ok: false, error: String((e && e.message) || e), pct: 0 } }
        settle(item, r || { ok: false, error: '安装失败', pct: 0 })
      }

      const pTasks = [taskRuntime(), taskModel(), taskEngine()]
      for (const item of pending) {
        if (['runtime', 'model', 'engine'].includes(item.id)) continue
        pTasks.push((async () => { const r = await runTask(item); settle(item, r) })())
      }
      await Promise.all(pTasks)

      succeeded.sort((a, b) => (itemCtx.get(a.id).index - itemCtx.get(b.id).index))
      failed.sort((a, b) => (itemCtx.get(a.id).index - itemCtx.get(b.id).index))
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
    } finally {
      busy = false
      activeChildren.clear()
      activeAborts.clear()
      activeCtx = { index: 0, total: 0 }
      itemCtx = new Map()
    }
  })

  ipcMain.handle('env:cancel', () => {
    cancelFlag = true
    abortEverything()
    return { ok: true }
  })

  return { getStatus: () => getStatus(), _internal: { downloadFile, downloadViaYtdlp, proxyFor, fileLooksValid, installFfmpegBundle } }
}

module.exports = { registerEnvIpc, ITEM_META }
