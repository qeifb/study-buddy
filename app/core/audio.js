'use strict'

// 系统音频录制（WASAPI loopback / 应用会话 loopback）。
// Windows 10 build 19041 起才支持按应用（AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK），
// 低版本只支持系统混音，probeCapabilities 如实返回 perApp=false。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const paths = require('./paths')

const MIN_BUILD_PER_APP = 19041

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
function pyPath() {
  const tools = toolsDir()
  // Windows 虚拟环境的 python.exe 在 pyenv\Scripts\ 下；兼容旧开发环境根目录 python.exe
  const cands = [path.join(tools, 'pyenv', 'Scripts', 'python.exe'), path.join(tools, 'pyenv', 'python.exe')]
  for (const p of cands) { try { if (fs.existsSync(p)) return p } catch {} }
  return cands[0]
}
function recordScriptPath() { return path.join(toolsDir(), 'record_loopback.py') }

function windowsBuild() {
  try {
    const v = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release()
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''))
    return m ? Number(m[3]) : 0
  } catch { return 0 }
}

function probeCapabilities() {
  const tools = toolsDir()
  const py = pyPath()
  const script = recordScriptPath()
  const exe = path.join(tools, 'ProcessLoopbackRecorder.exe')
  const build = windowsBuild()
  const platformOk = process.platform === 'win32'
  const hasPy = fs.existsSync(py)
  const hasScript = fs.existsSync(script)
  return {
    platform: process.platform,
    windows: platformOk,
    build,
    minBuildPerApp: MIN_BUILD_PER_APP,
    perApp: platformOk && build >= MIN_BUILD_PER_APP,
    systemLoopback: platformOk && hasPy && hasScript,
    supported: platformOk && hasPy && hasScript,
    tools: { dir: tools, py: hasPy, recordScript: hasScript, processRecorder: fs.existsSync(exe) },
    reason: !platformOk ? '非 Windows 平台不支持 WASAPI loopback' : (!hasPy || !hasScript ? '缺少录音运行时（请先在 设置 → 其他设置 → 安装 / 修复转写环境 配置系统环境）' : ''),
  }
}

let current = null

// 音频会话枚举（规格 5.9.4）：PowerShell + CoreAudio COM（IAudioSessionManager2）枚举默认渲染设备的进程会话。
function buildSessionScript() {
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -Language CSharp @"',
    'using System;',
    'using System.Collections.Generic;',
    'using System.Runtime.InteropServices;',
    'public class SbSessionInfo { public int pid; public string name; public string title; public int state; public double peak; }',
    'public static class SbAudioSessions {',
    '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }',
    '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDeviceEnumerator {',
    '    int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);',
    '    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);',
    '  }',
    '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDevice {',
    '    int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);',
    '  }',
    '  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionManager2 {',
    '    int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);',
    '    int RegisterSessionNotification(IntPtr SessionNotification);',
    '    int UnregisterSessionNotification(IntPtr SessionNotification);',
    '    int RegisterDuckNotification(string sessionID, IntPtr duckNotification);',
    '    int UnregisterDuckNotification(IntPtr duckNotification);',
    '  }',
    '  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionEnumerator {',
    '    int GetCount(out int SessionCount);',
    '    int GetSession(int SessionCount, out IAudioSessionControl2 Session);',
    '  }',
    '  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IAudioSessionControl2 {',
    '    int GetState(out int state);',
    '    int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);',
    '    int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid eventContext);',
    '    int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);',
    '    int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid eventContext);',
    '    int GetGroupingParam(out Guid groupingParam);',
    '    int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);',
    '    int RegisterAudioSessionNotification(IntPtr newNotifications);',
    '    int UnregisterAudioSessionNotification(IntPtr newNotifications);',
    '    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);',
    '    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);',
    '    int GetProcessId(out uint pid);',
    '    int IsSystemSoundsSession();',
    '    int SetDuckingPreference(bool optOut);',
    '  }',
    '  public static SbSessionInfo[] List() {',
    '    var list = new List<SbSessionInfo>();',
    '    try {',
    '      var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());',
    '      IMMDevice dev;',
    '      if (en.GetDefaultAudioEndpoint(0, 0, out dev) != 0 || dev == null) return list.ToArray();',
    '      var iid = typeof(IAudioSessionManager2).GUID;',
    '      object iface;',
    '      if (dev.Activate(ref iid, 23, IntPtr.Zero, out iface) != 0 || iface == null) return list.ToArray();',
    '      var mgr = (IAudioSessionManager2)iface;',
    '      IAudioSessionEnumerator enumerator;',
    '      if (mgr.GetSessionEnumerator(out enumerator) != 0 || enumerator == null) return list.ToArray();',
    '      int count = 0; enumerator.GetCount(out count);',
    '      for (int i = 0; i < count; i++) {',
    '        IAudioSessionControl2 ctl;',
    '        if (enumerator.GetSession(i, out ctl) != 0 || ctl == null) continue;',
    '        try {',
    '          int st; ctl.GetState(out st);',
    '          uint pid; ctl.GetProcessId(out pid);',
    '          string disp; ctl.GetDisplayName(out disp);',
    '          var info = new SbSessionInfo();',
    '          info.pid = (int)pid; info.state = st; info.title = disp ?? "";',
    '          try { info.name = System.Diagnostics.Process.GetProcessById(info.pid).ProcessName; } catch { info.name = ""; }',
    '          list.Add(info);',
    '        } catch { }',
    '      }',
    '    } catch { }',
    '    return list.ToArray();',
    '  }',
    '}',
    '"@',
    'try {',
    '  $rows = [SbAudioSessions]::List()',
    '  $out = @()',
    '  foreach ($r in $rows) { $out += [pscustomobject]@{ pid = $r.pid; name = $r.name; title = $r.title; state = $r.state; peak = $r.peak } }',
    '  if ($out.Count -eq 0) { "[]" } else { ConvertTo-Json -InputObject $out -Compress }',
    '} catch { "[]" }',
  ].join('\n')
}

async function listAudioSessions(opts = {}) {
  const cap = probeCapabilities()
  if (!cap.platform) {
    return { ok: true, sessions: [], cap, note: '当前平台不支持音频会话枚举' }
  }
  const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 8000
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    let cp = null
    try {
      cp = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', buildSessionScript()], { windowsHide: true })
    } catch (e) {
      return resolve({ ok: false, error: 'session-enumeration-failed', detail: String((e && e.message) || e), sessions: [], cap })
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { cp.kill() } catch {}
      resolve({ ok: false, error: 'session-enumeration-timeout', detail: `音频会话枚举超时（${timeoutMs}ms）`, sessions: [], cap })
    }, timeoutMs)
    cp.stdout.on('data', (d) => { out += String(d) })
    cp.stderr.on('data', (d) => { err += String(d) })
    cp.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: false, error: 'session-enumeration-failed', detail: String((e && e.message) || e), sessions: [], cap })
    })
    cp.on('close', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      let sessions = []
      try {
        const txt = out.trim()
        if (txt) {
          const parsed = JSON.parse(txt)
          const arr = Array.isArray(parsed) ? parsed : [parsed]
          sessions = arr.filter((x) => x && typeof x === 'object').map((x) => ({
            pid: Number(x.pid) || 0,
            name: String(x.name || ''),
            title: String(x.title || ''),
            state: ['inactive', 'active', 'expired'][Number(x.state) || 0] || 'inactive',
            peak: Number(x.peak) || 0,
          }))
        }
      } catch {}
      resolve({ ok: true, sessions, cap, ...(err.trim() ? { warning: err.trim().slice(0, 200) } : {}) })
    })
  })
}

const MIN_RECORD_SECONDS = 30

function startCapture(opts = {}) {
  return new Promise((resolve) => {
    const cap = probeCapabilities()
    if (!cap.supported) return resolve({ ok: false, error: 'audio-unsupported', message: cap.reason })
    if (current) return resolve({ ok: false, error: 'busy', message: '已有录音在进行' })
    const outPath = String(opts.outPath || opts.out || '').trim()
    if (!outPath) return resolve({ ok: false, error: 'no-out-path' })
    try { fs.mkdirSync(path.dirname(outPath), { recursive: true }) } catch {}
    const seconds = Number(opts.seconds) > 0 ? Math.min(7200, Number(opts.seconds)) : 3600
    // 按应用录制：传入 processId/pid/targetPid 时走 ProcessLoopbackRecorder.exe（Win10 2004+ 进程树 loopback）
    const targetPid = Number(opts.processId || opts.pid || opts.targetPid) || 0
    const procExe = path.join(toolsDir(), 'ProcessLoopbackRecorder.exe')
    const stopFile = outPath + '.stop'
    try { fs.rmSync(stopFile, { force: true }) } catch {}
    let child = null
    if (targetPid > 0) {
      if (cap.build < MIN_BUILD_PER_APP) return resolve({ ok: false, error: 'per-app-unsupported', message: `按应用录制需 Windows 10 2004 (build ${MIN_BUILD_PER_APP}) 及以上，当前 build=${cap.build}` })
      if (!fs.existsSync(procExe)) return resolve({ ok: false, error: 'process-recorder-missing', message: '缺少 ProcessLoopbackRecorder.exe' })
      child = spawn(procExe, [String(targetPid), String(seconds), outPath], { windowsHide: true })
    } else {
      // record_loopback.py 支持 SB_RECORD_STOP_FILE：stopCapture 创建该文件后，脚本会优雅收尾 finalize/改名；
      // 直接 kill 会丢失 .part 里的缓冲或来不及把 .part 改名为 .wav（B01 051 报告 44B WAV 缺陷根因之一）。
      child = spawn(pyPath(), [recordScriptPath(), 'record', String(seconds), outPath], {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', SB_RECORD_STOP_FILE: stopFile },
      })
    }
    const cp = child
    const job = { cp, outPath, stopFile, seconds, startedAt: Date.now(), log: [], result: null, exited: false, code: null, exitResolvers: [] }
    current = job
    const onLog = (t) => { try { if (typeof opts.onLog === 'function') opts.onLog(String(t || '').slice(0, 300)) } catch {} }
    const onData = (buf) => {
      const s = String(buf)
      job.log.push(s)
      for (const l of s.split(/\r?\n/)) {
        if (l.includes('RESULT ')) {
          try { job.result = JSON.parse(l.slice(l.indexOf('RESULT ') + 7)) } catch {}
        }
      }
      onLog(s.trim().slice(0, 200))
    }
    cp.stdout.on('data', onData)
    cp.stderr.on('data', onData)
    let stderrTail = ''
    cp.stderr.on('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-800) })
    const finishExit = () => {
      job.exited = true
      // 按 PID 的 ProcessLoopbackRecorder.exe 不输出 RESULT；异常退出时记录明确错误，避免 startCapture 误报成功
      if (!job.result && job.code !== 0) {
        job.result = { ok: false, error: `录音进程退出 code=${job.code}`, detail: stderrTail.trim().slice(0, 300) }
      }
      try { fs.rmSync(stopFile, { force: true }) } catch {}
      const list = job.exitResolvers.splice(0)
      for (const r of list) { try { r() } catch {} }
    }
    cp.on('error', (e) => { job.result = { ok: false, error: String((e && e.message) || e) }; finishExit() })
    cp.on('close', (code) => { job.code = code; finishExit() })
    setTimeout(() => {
      if (job.exited && job.result && job.result.ok === false) {
        if (current === job) current = null
        return resolve({ ok: false, error: job.result.error || 'record-failed', message: `${job.result.error || '录音启动失败'}${job.result.detail ? '：' + job.result.detail : ''}`, detail: job.result.detail || '' })
      }
      resolve({ ok: true, path: outPath, seconds, background: true, pid: cp.pid, startedAt: job.startedAt, minSeconds: MIN_RECORD_SECONDS })
    }, 650)
  })
}

// 给只有 44B 头（静音环境 loopback 无数据包且提前停止未补帧）的 WAV 补静音帧，
// 使其成为可播放的非空 WAV；有真实 PCM 时不改动。
function padSilenceWav(file, targetSeconds) {
  try {
    if (!fs.existsSync(file)) return 0
    let buf = fs.readFileSync(file)
    if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf.length
    const byteRate = buf.readUInt32LE(28)
    const dataBytes = Math.max(0, buf.length - 44)
    const targetBytes = Math.max(1, Math.round((Number(targetSeconds) || 0.8) * (byteRate || 384000)))
    if (dataBytes >= targetBytes) return buf.length
    const padLen = targetBytes - dataBytes
    const out = Buffer.concat([buf, Buffer.alloc(padLen)])
    out.writeUInt32LE(36 + targetBytes, 4)
    const dataTag = out.indexOf(Buffer.from('data', 'ascii'), 12)
    if (dataTag >= 0) out.writeUInt32LE(targetBytes, dataTag + 4)
    fs.writeFileSync(file, out)
    return out.length
  } catch { return 0 }
}

function stopCapture(opts = {}) {
  return new Promise((resolve) => {
    const job = current
    if (!job) return resolve({ ok: false, error: 'no-recording', path: '' })
    const force = Boolean(opts && opts.force)
    const discard = Boolean(opts && opts.discard)
    const elapsed = Math.max(0, (Date.now() - job.startedAt) / 1000)
    // 强制中途停止：立即杀录制进程并删除录音文件（含 .part），不保存、不转写、不写日志
    if (discard) {
      const cleanupDiscard = () => {
        if (current === job) current = null
        try { if (job.stopFile) fs.rmSync(job.stopFile, { force: true }) } catch {}
        try { if (job.outPath && fs.existsSync(job.outPath)) fs.rmSync(job.outPath, { force: true }) } catch {}
        try {
          const part = String(job.outPath || '') + '.part'
          if (job.outPath && fs.existsSync(part)) fs.rmSync(part, { force: true })
        } catch {}
        resolve({ ok: true, canceled: true, discarded: true, path: '', file: '', bytes: 0, seconds: 0 })
      }
      if (job.exited) { cleanupDiscard(); return }
      let settled = false
      const onExit = () => { if (!settled) { settled = true; cleanupDiscard() } }
      job.exitResolvers.push(onExit)
      try { job.cp.kill() } catch {}
      try {
        if (process.platform === 'win32' && job.cp && job.cp.pid) {
          // 用异步 spawn 结束进程树，避免 spawnSync 在部分环境下阻塞事件循环导致停止 Promise 迟迟不返回
          const k = spawn('taskkill', ['/PID', String(job.cp.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          try { k.on('error', () => {}) } catch {}
        }
      } catch {}
      setTimeout(() => { try { job.cp.kill('SIGKILL') } catch {}; onExit() }, 1500)
      return
    }
    // 权威最短时长拦截：不足 30 秒且非强制停止时，不写 stop 文件、不杀进程、不 finalize，录音继续
    if (!force && !job.exited && elapsed < MIN_RECORD_SECONDS) {
      return resolve({
        ok: false, error: 'record-too-short',
        minSeconds: MIN_RECORD_SECONDS,
        elapsed: Math.round(elapsed * 100) / 100,
        remaining: Math.round((MIN_RECORD_SECONDS - elapsed) * 100) / 100,
        path: job.outPath,
      })
    }
    const finish = () => {
      current = null
      try { if (job.stopFile) fs.rmSync(job.stopFile, { force: true }) } catch {}
      // 优先 RESULT 里的最终路径；否则 outPath；若进程被强杀只留下 .part 则抢救改名
      let pathOut = (job.result && job.result.path) || job.outPath
      if (!fs.existsSync(pathOut)) {
        const part = job.outPath + '.part'
        if (fs.existsSync(part)) {
          try { fs.renameSync(part, job.outPath); pathOut = job.outPath } catch { pathOut = part }
        }
      }
      let bytes = 0
      try { if (fs.existsSync(pathOut)) bytes = fs.statSync(pathOut).size } catch {}
      let seconds = job.result && job.result.seconds ? Number(job.result.seconds) : 0
      let padded = false
      if (bytes > 0 && bytes <= 44) {
        // 静音环境 loopback 无数据包：按实际录制时长（脚本至少录 0.8s）补静音，保证 WAV 非空可播放
        const elapsed = Math.max(0.8, Math.min(job.seconds || 3600, (Date.now() - job.startedAt) / 1000 - 0.15))
        const target = Math.max(0.8, seconds > 0 ? seconds : elapsed)
        const nb = padSilenceWav(pathOut, target)
        if (nb > bytes) { bytes = nb; seconds = target; padded = true }
      }
      if (!seconds && bytes > 44) seconds = Math.round((Date.now() - job.startedAt) / 100) / 10
      resolve({
        ok: bytes > 44,
        path: pathOut,
        file: pathOut,
        bytes,
        seconds: Math.round(seconds * 100) / 100,
        partial: !!(job.result && job.result.partial),
        paddedSilence: padded,
        error: bytes > 44 ? '' : ((job.result && job.result.error) || '未生成录音文件'),
      })
    }
    if (job.exited) return finish()
    // 1) 优雅停止：创建 stop 文件，record_loopback.py 每轮检测后 finalize 并改名（不丢缓冲）
    if (job.stopFile) { try { fs.writeFileSync(job.stopFile, 'stop', 'utf8') } catch {} }
    let done = false
    const onExit = () => { if (!done) { done = true; finish() } }
    job.exitResolvers.push(onExit)
    const timer = setTimeout(() => {
      if (done) return
      // 2) 兜底：超时仍未退出才强杀，并抢救 .part
      try { job.cp.kill() } catch {}
      setTimeout(onExit, 350)
    }, 4000)
    if (timer.unref) { try { timer.unref() } catch {} }
  })
}

function isRecording() { return Boolean(current) }

function getRecordingInfo() {
  const job = current
  if (!job) return null
  return {
    startedAt: Number(job.startedAt) || Date.now(),
    outPath: job.outPath || '',
    minSeconds: MIN_RECORD_SECONDS,
    elapsed: Math.max(0, Math.round(((Date.now() - (Number(job.startedAt) || Date.now())) / 1000) * 100) / 100),
  }
}

module.exports = { MIN_BUILD_PER_APP, MIN_RECORD_SECONDS, probeCapabilities, startCapture, stopCapture, isRecording, getRecordingInfo, listAudioSessions, buildSessionScript, _internal: { pyPath, recordScriptPath, windowsBuild } }
