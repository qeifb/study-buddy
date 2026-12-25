'use strict'

// 第102轮（§4）：性能测试强制门共享逻辑（与 ipc/perf.js 同一口径），供扩展侧 /ext/perfState /ext/perfRun 复用。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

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

function evaluateNeedTest(sRaw) {
  const s = sRaw && typeof sRaw === 'object' ? sRaw : {}
  const hasResult = Boolean(
    s.perfTestedAt
    && s.accelMode
    && s.perfResult
    && s.perfResult.timing === 'warm'
    && Array.isArray(s.perfResult.modes)
    && s.perfResult.modes.length > 0,
  )
  const result = s.perfResult && typeof s.perfResult === 'object'
    ? { ...s.perfResult, ...(s.perfResult.recommend !== undefined ? { recommend: normalizeRecommend(s.perfResult.recommend) } : {}) }
    : null
  return {
    needTest: !hasResult,
    accelMode: normalizeAccelMode(s.accelMode || ''),
    testedAt: s.perfTestedAt || 0,
    result,
  }
}

function fail(msg) { return { ok: false, error: msg, err: msg } }

// 跑三模式基准（与 ipc/perf.js 的 perf:bench 等价；只读 tools，不触碰 GPU 独立设置）
function runBench(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const tools = o.toolsDir
  const exec = o.execFile
  const log = typeof o.log === 'function' ? o.log : () => {}
  const pyenv = path.join(tools, 'pyenv', 'Scripts', 'python.exe')
  if (!fs.existsSync(pyenv)) return Promise.resolve(fail('语音转写运行环境还没装好（缺少 tools/pyenv），请在「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境'))
  const benchPy = path.join(tools, 'perf-bench.py')
  if (!fs.existsSync(benchPy)) return Promise.resolve(fail('缺少 tools/perf-bench.py'))
  if (typeof o.isBusy === 'function' && o.isBusy()) return Promise.resolve(fail('正在转码中，现在测出来的耗时不准确。请等这一节转码完成后再做性能测试。'))
  // 第106轮：性能测试语音素材可为 wav / flac / ogg（安装包只带体积最小的 .ogg），按顺序取第一个存在的
  let speech = ''
  for (const n of ['perf-speech-120s.wav', 'perf-speech-120s.flac', 'perf-speech-120s.ogg']) {
    const p = path.join(tools, n)
    if (fs.existsSync(p)) { speech = p; break }
  }
  if (!speech) return Promise.resolve(fail('缺少性能测试素材 tools/perf-speech-120s.ogg（可在「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境）'))
  const stamp = Date.now()
  const media = path.join(os.tmpdir(), `sb-perf-media-${stamp}${path.extname(speech) || '.wav'}`)
  const outJson = path.join(os.tmpdir(), `sb-perf-out-${stamp}.json`)
  const cleanup = () => { for (const f of [media, outJson]) { try { fs.rmSync(f, { force: true }) } catch {} } }
  try { fs.copyFileSync(speech, media) } catch (err) { cleanup(); return Promise.resolve(fail('测试音频准备失败：' + String((err && err.message) || err))) }
  if (typeof o.onStage === 'function') { try { o.onStage('开始测试三种模式（约 1~3 分钟）…') } catch {} }
  const modelArg = typeof o.pickModelDir === 'function' ? o.pickModelDir() : path.join(tools, 'models', 'sensevoice-small')
  const speed = String(o.speed || 'balanced')
  return new Promise((resolve) => {
    try {
      exec(pyenv, [benchPy, media, '--out', outJson, '--model-dir', modelArg, '--speed', speed], { timeout: 3600000, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1' } }, (bErr, _out, bErrText) => {
        let data = null
        try { if (fs.existsSync(outJson)) data = JSON.parse(fs.readFileSync(outJson, 'utf8')) } catch {}
        cleanup()
        if (!data || typeof data !== 'object') {
          const msg = '基准测试失败：' + String((bErrText || '') + ((bErr && bErr.message) || '')).slice(-220)
          try { log(msg) } catch {}
          return resolve(fail(msg))
        }
        data.ok = Boolean(data.ok)
        if (typeof data.recGpu !== 'boolean') data.recGpu = data.recGpu !== false
        if (data.recommend !== undefined) data.recommend = normalizeRecommend(data.recommend)
        if (data.mode !== undefined) data.mode = normalizeAccelMode(data.mode)
        if (data.ok && data.timing !== 'warm') return resolve(fail('性能测试脚本版本过旧（缺少热态计时口径），请更新 tools/perf-bench.py 后重试'))
        resolve(data)
      })
    } catch (err) {
      cleanup()
      resolve(fail('启动性能测试失败：' + String((err && err.message) || err)))
    }
  })
}

function pickRecommendedMode(result) {
  const r = result && typeof result === 'object' ? result : {}
  let rec = r.recommend
  if (rec && typeof rec === 'object') rec = rec.mode
  rec = String(rec === undefined || rec === null ? '' : rec).trim().toLowerCase()
  if (rec) return normalizeAccelMode(rec)
  const modes = Array.isArray(r.modes) ? r.modes : []
  let best = null
  for (const m of modes) {
    if (!m || !m.ok) continue
    const wall = Number(m.wall !== undefined ? m.wall : (m.seconds !== undefined ? m.seconds : m.time))
    if (!best || (Number.isFinite(wall) && wall < best.wall)) best = { id: normalizeAccelMode(m.id || m.mode || m.key || 'cpu'), wall }
  }
  return best ? best.id : 'cpu'
}

function buildSavedPatch(result, names, modeOverride) {
  const r = result && typeof result === 'object' ? result : {}
  const accelMode = normalizeAccelMode(modeOverride || pickRecommendedMode(r) || 'auto')
  const rawRec = r.recommend
  return {
    perfTestedAt: Date.now(),
    accelMode,
    perfResult: {
      dur: Number(r.dur || 0),
      timing: String(r.timing || ''),
      modes: Array.isArray(r.modes) ? r.modes : [],
      recommend: rawRec !== undefined && rawRec !== '' ? normalizeRecommend(rawRec) : accelMode,
      gainVsSecond: Number(r.gainVsSecond || 0),
      recGpu: !(r.recGpu === false),
      note: String(r.note || ''),
      cpuName: (names && names.cpuName) || '',
      gpuName: (names && names.gpuName) || '',
    },
  }
}

module.exports = { evaluateNeedTest, runBench, pickRecommendedMode, buildSavedPatch, normalizeAccelMode, normalizeRecommend }
