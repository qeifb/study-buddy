'use strict'

// 三模式性能基准与加速模式设置（原版 main.js:5356-5559 perf:bench/needTest/saveResult/saveMode + perf:event）。
// 全异步 execFile，绝不阻塞主进程；真实调用 tools/pyenv + tools/perf-bench.py。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const toolsPaths = require('./tools-paths')
const { getMachineNames } = require('./gpu')

// perf-bench.py 的 recommend 可能是 'parallel'（自动分配），UI 加速模式只认 auto/gpu/cpu；
// IPC 侧统一把 parallel / 空值归一化为 auto，保证 settings.accelMode 与设置页读回一致。
function normalizeAccelMode(raw) {
  const v = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase()
  if (!v || v === 'parallel') return 'auto'
  return v
}

function normalizeRecommend(rec) {
  if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
    return rec.mode !== undefined ? { ...rec, mode: normalizeAccelMode(rec.mode) } : rec
  }
  return normalizeAccelMode(rec)
}

function probePython(exec, pyexe, timeout = 20000) {
  return new Promise((resolve) => {
    exec(
      pyexe,
      ['-c', 'import sys,encodings;print(sys.version.split()[0])'],
      { timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } },
      (err, stdout, stderr) => {
        if (!err) return resolve({ ok: true, ver: String(stdout || '').trim() })
        const raw = String(stderr || '') || String((err && err.message) || '')
        const detail = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 3).join(' / ')
        resolve({ ok: false, code: err && err.code, detail: detail.slice(0, 400) || '(无输出)' })
      },
    )
  })
}

function registerPerfIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerPerfIpc 需要传入 ipcMain')
  const exec = typeof deps.execFileImpl === 'function' ? deps.execFileImpl : execFile
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('perf', text) } catch {}
  }
  const toolsDir = () => toolsPaths.getToolsDir(typeof deps.toolsDir === 'function' ? deps.toolsDir() : deps.toolsDir)
  const settings = deps.settings || null
  const readSettings = () => {
    try {
      if (settings && typeof settings.getAll === 'function') return settings.getAll() || {}
      if (typeof deps.readSettings === 'function') return deps.readSettings() || {}
    } catch {}
    return {}
  }
  const writeSettings = (patch) => {
    try {
      if (settings && typeof settings.setMany === 'function') return settings.setMany(patch)
      if (typeof deps.writeSettings === 'function') return deps.writeSettings(patch)
    } catch (err) {
      throw err
    }
    return patch
  }
  const namesFn = typeof deps.getMachineNames === 'function' ? deps.getMachineNames : getMachineNames
  const isBusy = () => {
    try { return typeof deps.isTranscribing === 'function' ? Boolean(deps.isTranscribing()) : false } catch { return false }
  }
  const sendEvent = (event, payload) => {
    try {
      if (typeof deps.broadcastPerfEvent === 'function') deps.broadcastPerfEvent(payload)
      else if (event && event.sender && !(typeof event.sender.isDestroyed === 'function' && event.sender.isDestroyed())) {
        event.sender.send('perf:event', payload)
      }
    } catch {}
  }
  const fail = (msg) => ({ ok: false, error: msg, err: msg })

  ipcMain.handle('perf:needTest', async () => {
    try {
      const s = readSettings()
      const hasResult = Boolean(
        s.perfTestedAt
        && s.accelMode
        && s.perfResult
        && s.perfResult.timing === 'warm'
        && Array.isArray(s.perfResult.modes)
        && s.perfResult.modes.length > 0,
      )
      const names = await namesFn()
      const result = s.perfResult && typeof s.perfResult === 'object'
        ? { ...s.perfResult, ...(s.perfResult.recommend !== undefined ? { recommend: normalizeRecommend(s.perfResult.recommend) } : {}) }
        : null
      return {
        ok: true,
        needTest: !hasResult,
        accelMode: normalizeAccelMode(s.accelMode || ''),
        testedAt: s.perfTestedAt || 0,
        result,
        cpuName: (names && names.cpuName) || '',
        gpuName: (names && names.gpuName) || '',
      }
    } catch (err) {
      return { ok: false, needTest: true, err: String((err && err.message) || err), error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('perf:saveResult', async (_e, payload) => {
    try {
      const p = payload && typeof payload === 'object' ? payload : {}
      const names = await namesFn()
      const rawRec = p.result && p.result.recommend
      const modeSource = p.accelMode !== undefined ? p.accelMode : (p.mode !== undefined ? p.mode : rawRec)
      const accelMode = normalizeAccelMode(modeSource || 'auto')
      const patch = {
        perfTestedAt: Date.now(),
        accelMode,
        perfResult: {
          dur: Number((p.result && p.result.dur) || 0),
          timing: String((p.result && p.result.timing) || ''),
          modes: Array.isArray(p.result && p.result.modes) ? p.result.modes : [],
          recommend: rawRec !== undefined && rawRec !== '' ? normalizeRecommend(rawRec) : accelMode,
          gainVsSecond: Number((p.result && p.result.gainVsSecond) || 0),
          recGpu: !(p.result && p.result.recGpu === false),
          note: String((p.result && p.result.note) || ''),
          cpuName: (names && names.cpuName) || '',
          gpuName: (names && names.gpuName) || '',
        },
      }
      writeSettings(patch)
      return { ok: true, ...patch }
    } catch (err) {
      return fail(String((err && err.message) || err))
    }
  })

  ipcMain.handle('perf:saveMode', async (_e, mode) => {
    try {
      const raw = mode && typeof mode === 'object' ? mode.mode : mode
      const v = normalizeAccelMode(raw || 'auto')
      writeSettings({ accelMode: v })
      return { ok: true, accelMode: v }
    } catch (err) {
      return fail(String((err && err.message) || err))
    }
  })

  ipcMain.handle('perf:bench', async (event, opts) => {
    const tools = toolsDir()
    const pyenv = path.join(tools, 'pyenv', 'Scripts', 'python.exe')
    if (!fs.existsSync(pyenv)) return fail('语音转写运行环境还没装好（缺少 tools/pyenv），请在「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境')
    const benchPy = path.join(tools, 'perf-bench.py')
    if (!fs.existsSync(benchPy)) return fail('缺少 tools/perf-bench.py')
    if (isBusy()) return fail('正在转码中，现在测出来的耗时不准确。请等这一节转码完成后再做性能测试。')

    const pyProbe = await probePython(exec, pyenv)
    if (!pyProbe.ok) return fail('语音转写运行环境起不来（python.exe 无法启动）：' + pyProbe.detail)

    const stamp = Date.now()
    const speech = typeof toolsPaths.pickPerfSpeech === 'function'
      ? toolsPaths.pickPerfSpeech(tools)
      : path.join(tools, 'perf-speech-120s.wav')
    const media = path.join(os.tmpdir(), `sb-perf-media-${stamp}${path.extname(speech) || '.wav'}`)
    const outJson = path.join(os.tmpdir(), `sb-perf-out-${stamp}.json`)
    const cleanup = () => {
      for (const f of [media, outJson]) {
        try { fs.rmSync(f, { force: true }) } catch {}
      }
    }
    if (!fs.existsSync(speech)) return fail('缺少性能测试素材 tools/perf-speech-120s.ogg（可在「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境）')
    try {
      fs.copyFileSync(speech, media)
    } catch (err) {
      cleanup()
      return fail('测试音频准备失败：' + String((err && err.message) || err))
    }

    sendEvent(event, { kind: 'start', text: '性能测试：开始测试三种模式（约 1~3 分钟）…' })
    sendEvent(event, { kind: 'stage', text: '开始测试三种模式（约 1~3 分钟）…' })

    const modelArg = typeof deps.pickModelDir === 'function' ? deps.pickModelDir() : toolsPaths.pickModelDir(tools)
    const speed = String((opts && opts.speed) || 'balanced')

    return new Promise((resolve) => {
      let child = null
      try {
        child = exec(
          pyenv,
          [benchPy, media, '--out', outJson, '--model-dir', modelArg, '--speed', speed],
          { timeout: 3600000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1' } },
          (bErr, _out, bErrText) => {
            let data = null
            try {
              if (fs.existsSync(outJson)) data = JSON.parse(fs.readFileSync(outJson, 'utf8'))
            } catch {}
            cleanup()
            if (!data || typeof data !== 'object') {
              const msg = '基准测试失败：' + String((bErrText || '') + ((bErr && bErr.message) || '')).slice(-220)
              log(msg)
              return resolve(fail(msg))
            }
            data.ok = Boolean(data.ok)
            if (typeof data.recGpu !== 'boolean') data.recGpu = data.recGpu !== false
            if (data.recommend !== undefined) data.recommend = normalizeRecommend(data.recommend)
            if (data.mode !== undefined) data.mode = normalizeAccelMode(data.mode)
            if (data.ok && data.timing !== 'warm') {
              return resolve(fail('性能测试脚本版本过旧（缺少热态计时口径），请更新 tools/perf-bench.py 后重试'))
            }
            resolve(data)
          },
        )
      } catch (err) {
        cleanup()
        return resolve(fail('启动性能测试失败：' + String((err && err.message) || err)))
      }
      try {
        if (child && child.stdout) {
          child.stdout.on('data', (d) => {
            const s = String(d)
            const m = s.match(/=== (.+?) ===/)
            if (m) {
              const label = m[1]
              sendEvent(event, { kind: 'stage', text: /完成/.test(label) ? label : `正在测 ${label}…` })
            }
          })
        }
      } catch {}
    })
  })
}

module.exports = { registerPerfIpc, probePython, normalizeAccelMode, normalizeRecommend }
