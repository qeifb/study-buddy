'use strict'

// GPU 状态探测（DirectML / onnxruntime）。
// 行为对齐原版 main.js:5217-5320：先查 pyenv 与 vendor/ortdml，再异步跑 Python 探测 providers，
// 显卡名异步取（nvidia-smi → WMI 兜底，带缓存，绝不阻塞主进程）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile } = require('node:child_process')
const toolsPaths = require('./tools-paths')

let machineCache = null
let machinePromise = null

function getMachineNames(execFileImpl) {
  const exec = typeof execFileImpl === 'function' ? execFileImpl : execFile
  if (machineCache) return Promise.resolve(machineCache)
  if (machinePromise) return machinePromise
  machinePromise = new Promise((resolve) => {
    const out = { cpuName: '', gpuName: '' }
    try {
      const cpu = os.cpus()[0]
      out.cpuName = String((cpu && cpu.model) || '').replace(/\s+/g, ' ').trim()
    } catch {}
    let settled = false
    let timer = null
    const done = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      machineCache = out
      machinePromise = null
      resolve(out)
    }
    const finish = (name) => {
      out.gpuName = String(name || '').trim()
      done()
    }
    try {
      exec(
        'nvidia-smi',
        ['--query-gpu=name', '--format=csv,noheader'],
        { timeout: 6000, windowsHide: true, encoding: 'utf8' },
        (err, stdout) => {
          const first = String(stdout || '').trim().split(/\r?\n/)[0]
          if (!err && first) return finish(first)
          exec(
            'powershell',
            ['-NoProfile', '-Command',
              "(Get-CimInstance Win32_VideoController | Where-Object { $_.Name -notmatch 'Virtual|Basic|Remote' } | Select-Object -First 1 -ExpandProperty Name)"],
            { timeout: 8000, windowsHide: true, encoding: 'utf8' },
            (e2, out2) => finish(e2 ? '' : String(out2 || '').trim()),
          )
        },
      )
    } catch {
      finish('')
    }
    timer = setTimeout(done, 12000)
  })
  return machinePromise
}

const GPU_SCRIPT = [
  'import json, os, sys',
  "tools = os.environ.get('STUDY_TOOLS') or ''",
  "vendor = os.path.join(tools, 'vendor', 'ortdml')",
  'if os.path.isdir(os.path.join(vendor, "onnxruntime")):',
  '    sys.path.insert(0, vendor)',
  'sys.path.insert(0, tools)',
  "out = {'dmlOk': False, 'providers': [], 'name': '', 'err': ''}",
  'try:',
  '    import onnxruntime as ort',
  "    out['providers'] = list(ort.get_available_providers())",
  "    out['dmlOk'] = 'DmlExecutionProvider' in out['providers']",
  "    out['ort'] = ort.__version__",
  "    out['from'] = str(getattr(ort, '__file__', '') or '')",
  'except Exception as e:',
  "    out['err'] = str(e)[:200]",
  'print(json.dumps(out, ensure_ascii=False))',
].join('\n')

function registerGpuIpc(deps = {}) {
  const ipcMain = deps.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new Error('registerGpuIpc 需要传入 ipcMain')
  const exec = typeof deps.execFileImpl === 'function' ? deps.execFileImpl : execFile
  const log = (text) => {
    try { if (typeof deps.appendAppLog === 'function') deps.appendAppLog('gpu', text) } catch {}
  }
  const toolsDir = () => toolsPaths.getToolsDir(typeof deps.toolsDir === 'function' ? deps.toolsDir() : deps.toolsDir)
  const namesFn = typeof deps.getMachineNames === 'function' ? deps.getMachineNames : getMachineNames

  ipcMain.handle('gpu:status', async () => {
    const tools = toolsDir()
    const pyenv = path.join(tools, 'pyenv', 'Scripts', 'python.exe')
    if (!fs.existsSync(pyenv)) {
      return { ok: false, hasNvidia: false, dllOk: false, dmlOk: false, text: '语音转写运行环境还没装，无法检测显卡' }
    }
    // 第106轮：DirectML 运行时有两个合法来源——随包 vendor/ortdml，或「安装转写环境」时 pip 装进 pyenv 的
    // onnxruntime-directml（两者都带 capi/DirectML.dll）。不再因为缺 vendor/ortdml 就判定安装包不完整而拒绝检测。
    const tmp = path.join(os.tmpdir(), 'sb-gpu-check.py')
    try {
      const staging = `${tmp}.${process.pid}.tmp`
      fs.writeFileSync(staging, GPU_SCRIPT, 'utf8')
      fs.renameSync(staging, tmp)
    } catch (err) {
      log(`写检测脚本失败：${String((err && err.message) || err)}`)
      return { ok: false, hasNvidia: false, dllOk: false, dmlOk: false, text: '检测脚本写不进临时目录，本次没有执行检测' }
    }
    return new Promise((resolve) => {
      let finished = false
      const finish = (gpuName, info, parseOk) => {
        if (finished) return
        finished = true
        const dmlOk = Boolean(info && info.dmlOk === true)
        const providers = Array.isArray(info && info.providers) ? info.providers : []
        const name = String(gpuName || '')
        let text = ''
        if (dmlOk) {
          text = (name ? `检测到 ${name}；` : '') + 'DirectML 可用，转写将使用 GPU'
        } else {
          const noDmlRuntime = !providers.length || providers.every((x) => !/dml/i.test(String(x)))
          text = noDmlRuntime
            ? '未安装 DirectML 显卡加速运行时；转写将使用 CPU（可在「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境时自动安装）'
            : '暂无发现 DirectML 可用设备；转写自动退回 CPU'
          log(`无 DirectML：providers=${providers.join('、') || '(空)'} err=${(info && info.err) || '(无)'}${parseOk === false ? ' parse=failed' : ''}`)
        }
        resolve({
          ok: true,
          hasNvidia: dmlOk,
          dllOk: dmlOk,
          dmlOk,
          installed: dmlOk,
          providers,
          ort: String((info && info.ort) || ''),
          name,
          text,
        })
      }
      try {
        exec(pyenv, [tmp], {
          timeout: 60000,
          windowsHide: true,
          env: { ...process.env, STUDY_TOOLS: tools, PYTHONIOENCODING: 'utf-8' },
        }, (err, stdout) => {
          let info = {}
          let parseOk = false
          try {
            const lines = String(stdout || '').trim().split(/\r?\n/)
            info = JSON.parse(lines[lines.length - 1] || '{}')
            parseOk = true
          } catch {}
          if (err) log(`Python 探测异常：${String((err && err.message) || err).slice(0, 200)}`)
          Promise.resolve(namesFn()).then((m) => finish(m && m.gpuName, info, parseOk)).catch(() => finish('', info, parseOk))
        })
      } catch (err) {
        log(`启动探测失败：${String((err && err.message) || err)}`)
        finish('', {}, false)
      }
    })
  })
}

module.exports = { registerGpuIpc, getMachineNames }
