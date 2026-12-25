'use strict'

// 系统环境（语音转写运行环境）与语音模型管理（原版 main.js:7604-7840、5884）：
// transcribe:status / transcribe:setup / transcribe:busy / model:download
// 事件：transcribe:setup-log（安装日志流）、model:download:event（模型下载进度）
const fs = require('node:fs')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const toolsPaths = require('./tools-paths')

function registerTranscribeIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerTranscribeIpc 需要传入 ipcMain')
  const exec = typeof deps.execFileImpl === 'function' ? deps.execFileImpl : execFile
  const spawnImpl = typeof deps.spawnImpl === 'function' ? deps.spawnImpl : spawn
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('transcribe', text) } catch {}
  }
  const toolsDir = () => toolsPaths.getToolsDir(typeof deps.toolsDir === 'function' ? deps.toolsDir() : deps.toolsDir)
  const isBusy = () => {
    try { return typeof deps.isTranscribing === 'function' ? Boolean(deps.isTranscribing()) : false } catch { return false }
  }
  const pathsNow = () => toolsPaths.transcribePaths(toolsDir())

  async function probeAsrEnv(pyPath, tools, attempts = [60000, 30000]) {
    const code = [
      'import json, os, sys',
      "tools = os.environ.get('STUDY_TOOLS') or ''",
      "sys.path.insert(0, os.path.join(tools, 'vendor', 'knf'))",
      "sys.path.insert(0, os.path.join(tools, 'vendor', 'ortdml'))",
      'sys.path.insert(0, tools)',
      "out = {'missing': []}",
      'import importlib',
      'for _name, _key in (("onnxruntime", "ort"), ("numpy", "numpy"), ("kaldi_native_fbank", "knf")):',
      '    try:',
      '        _m = importlib.import_module(_name)',
      '        out[_key] = str(getattr(_m, "__version__", "ok"))',
      '        if _key == "ort":',
      '            out["eps"] = list(_m.get_available_providers())',
      '    except Exception as _e:',
      '        out["missing"].append(_name)',
      '        out[_key + "Err"] = str(_e)[:200]',
      'print(json.dumps(out))',
    ].join('\n')
    const env = { ...process.env, STUDY_TOOLS: tools, PYTHONIOENCODING: 'utf-8' }
    for (let i = 0; i < attempts.length; i++) {
      const info = await new Promise((resolve) => {
        exec(pyPath, ['-c', code], { timeout: attempts[i], windowsHide: true, env }, (err, stdout, stderr) => {
          if (err) {
            log(`探测转写依赖失败 attempt=${i + 1}/${attempts.length} timeoutMs=${attempts[i]} stderr=${String(stderr || '').trim().slice(0, 300) || '(空)'}`)
            return resolve(null)
          }
          try {
            const lines = String(stdout || '').trim().split(/\r?\n/)
            resolve(JSON.parse(lines[lines.length - 1] || '{}'))
          } catch {
            resolve(null)
          }
        })
      })
      if (info) return info
      if (i < attempts.length - 1) await new Promise((r) => setTimeout(r, 800))
    }
    return null
  }

  let setupProc = null
  let downloadProc = null

  ipcMain.handle('transcribe:busy', () => ({ ok: true, busy: isBusy() }))

  ipcMain.handle('transcribe:status', async () => {
    const p = pathsNow()
    const model = toolsPaths.isSenseVoiceDir(p.modelDir)
    const out = {
      tools: p.tools,
      py: fs.existsSync(p.py),
      script: fs.existsSync(p.script),
      setup: fs.existsSync(p.setup),
      model,
      modelMissing: !model,
      canDownloadModel: fs.existsSync(p.py) && fs.existsSync(p.downloadScript),
      modelDir: p.modelDir,
      modelName: path.basename(p.modelDir || ''),
      version: '',
      eps: [],
      ok: false,
    }
    if (out.py) {
      const envInfo = await probeAsrEnv(p.py, p.tools)
      if (envInfo) {
        out.version = String(envInfo.ort || '')
        out.eps = Array.isArray(envInfo.eps) ? envInfo.eps : []
        out.numpy = String(envInfo.numpy || '')
        out.knf = String(envInfo.knf || '')
        out.missing = Array.isArray(envInfo.missing) ? envInfo.missing : []
        out.envErr = String(envInfo.ortErr || envInfo.numpyErr || envInfo.knfErr || '')
      } else {
        out.missing = ['onnxruntime', 'numpy', 'kaldi_native_fbank']
      }
    }
    out.gpuAvailable = out.eps.includes('DmlExecutionProvider')
    out.ok = Boolean(out.py && out.script && out.model && out.version && (out.missing || []).length === 0)
    return out
  })

  ipcMain.handle('transcribe:setup', async (event) => {
    if (setupProc) return { ok: false, error: '安装已经在进行中，请等它跑完。' }
    const p = pathsNow()
    if (!fs.existsSync(p.setup)) {
      return { ok: false, error: `找不到安装脚本：${p.setup}\n请确认 tools\\setup-transcribe.ps1 还在。` }
    }
    log(`启动 ${p.setup}`)
    const send = (line) => {
      try {
        if (event && event.sender && !(typeof event.sender.isDestroyed === 'function' && event.sender.isDestroyed())) {
          event.sender.send('transcribe:setup-log', line)
        }
      } catch {}
      try { log(String(line).slice(0, 500)) } catch {}
    }
    let child
    try {
      child = spawnImpl('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p.setup], { cwd: p.tools, windowsHide: true })
    } catch (err) {
      const msg = `[失败] 启动 PowerShell 出错：${(err && err.message) || err}`
      send(msg)
      return { ok: false, code: -1, error: msg }
    }
    setupProc = child
    const pipe = (stream) => {
      if (!stream || typeof stream.on !== 'function') return
      stream.on('data', (buf) => {
        String(buf).split(/\r?\n/).forEach((l) => { if (l.trim()) send(l) })
      })
    }
    pipe(child.stdout)
    pipe(child.stderr)
    const code = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c))
      child.on('error', (err) => { send(`[失败] 启动 PowerShell 出错：${(err && err.message) || err}`); resolve(-1) })
    })
    setupProc = null
    log(`结束 code=${code}`)
    return { ok: code === 0, code }
  })

  ipcMain.handle('model:download', async (event) => {
    if (downloadProc) return { ok: false, error: '模型正在下载中，请等它跑完。' }
    const p = pathsNow()
    if (!fs.existsSync(p.py)) {
      return { ok: false, error: '系统环境还没配置（缺语音转写运行环境），请先在「配置系统环境」点击「下载引擎」一键配置。' }
    }
    if (!fs.existsSync(p.downloadScript)) {
      return { ok: false, error: '缺少下载脚本：' + p.downloadScript }
    }
    const send = (type, extra) => {
      try {
        if (event && event.sender && !(typeof event.sender.isDestroyed === 'function' && event.sender.isDestroyed())) {
          event.sender.send('model:download:event', Object.assign({ type }, extra || {}))
        }
      } catch {}
    }
    log(`开始 ${p.modelDir}`)
    return new Promise((resolve) => {
      let lastPct = -1
      let child
      try {
        child = exec(
          p.py,
          [p.downloadScript, '--dest', p.modelDir],
          { timeout: 3 * 3600 * 1000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }) },
          (err, stdout, stderr) => {
            downloadProc = null
            if (err) {
              const msg = String(stderr || (err && err.message) || '').slice(-1500)
              log(`失败 ${msg}`)
              send('failed', { text: msg })
              resolve({ ok: false, error: msg })
            } else {
              log('完成')
              send('done', { text: '模型下载完成' })
              resolve({ ok: true, modelDir: p.modelDir })
            }
          },
        )
      } catch (err) {
        const msg = String((err && err.message) || err)
        send('failed', { text: msg })
        return resolve({ ok: false, error: msg })
      }
      downloadProc = child
      try {
        let buf = ''
        if (child && child.stdout) {
          child.stdout.on('data', (chunk) => {
            buf += String(chunk)
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() || ''
            for (const raw of lines) {
              const line = raw.trim()
              if (!line) continue
              const m = /^PROGRESS (\d+) (\d+) (.+)$/.exec(line)
              if (!m) { log(line); continue }
              const got = Number(m[1])
              const total = Number(m[2]) || got
              const pct = total > 0 ? Math.min(100, Math.floor((got / total) * 100)) : 0
              if (pct !== lastPct) {
                lastPct = pct
                send('progress', { pct, got, total, file: m[3] })
              }
            }
          })
        }
      } catch {}
    })
  })
}

module.exports = { registerTranscribeIpc }
