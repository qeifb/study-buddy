'use strict'

// 浏览器发现与连接（仅发现用户自己以 --remote-debugging-port 启动的浏览器；
// 绝不拉起、不关闭任何浏览器，也不创建独立 profile）。
// 供 page-shot / capture 使用：knownDebugPorts 取调试端口，attachToBrowser 取 CDP 入口。

const { execFile } = require('node:child_process')
const path = require('node:path')

const BROWSER_NAMES = ['msedge.exe', 'chrome.exe', 'brave.exe', 'chromium.exe']

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir
  return root ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
}

function runPowerShellJson(script, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([])
        const raw = String(stdout || '').trim()
        if (!raw) return resolve([])
        try {
          const parsed = JSON.parse(raw)
          return resolve(Array.isArray(parsed) ? parsed : [parsed])
        } catch {
          return resolve([])
        }
      },
    )
  })
}

function extractPort(commandLine) {
  const m = /--remote-debugging-port=(\d+)/i.exec(String(commandLine || ''))
  const n = m ? Number(m[1]) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}

function extractProfileDir(commandLine) {
  const m = /--user-data-dir=(?:"([^"]+)"|([^\s]+))/i.exec(String(commandLine || ''))
  if (!m) return ''
  return String(m[1] || m[2] || '').replace(/^["']|["']$/g, '')
}

async function probeDebugPort(port) {
  if (!port) return null
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

async function listDebugPortProcesses() {
  const nameFilter = BROWSER_NAMES.map((n) => `Name='${n}'`).join(' OR ')
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    `Get-CimInstance Win32_Process -Filter "${nameFilter}" |`,
    "  Where-Object { $_.CommandLine -and $_.CommandLine -match '--remote-debugging-port=(\\d+)' } |",
    '  Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress',
  ].join('\n')
  return runPowerShellJson(script)
}

async function listBrowsers() {
  const procs = await listDebugPortProcesses()
  const byPort = new Map()
  for (const p of procs) {
    const port = extractPort(p.CommandLine)
    if (!port || byPort.has(port)) continue
    byPort.set(port, { proc: p, port, profileDir: extractProfileDir(p.CommandLine) })
  }
  const candidates = Array.from(byPort.values())
  const probes = await Promise.all(candidates.map((c) => probeDebugPort(c.port)))
  const out = []
  for (let i = 0; i < candidates.length; i++) {
    const ver = probes[i]
    if (!ver) continue
    const c = candidates[i]
    const browserName = String(c.proc.Name || 'browser').replace(/\.exe$/i, '')
    out.push({
      id: `cdp:${c.port}`,
      label: `${browserName}（调试端口 ${c.port}）`,
      detail: ver.Browser || '',
      ready: true,
      port: c.port,
      profileDir: c.profileDir || '',
      tabs: [],
    })
  }
  return out
}

async function attachToBrowser(browserId) {
  const m = /^cdp:(\d+)$/.exec(String(browserId || ''))
  if (!m) throw new Error('这个浏览器没有开启调试端口，无法抓取。')
  const port = Number(m[1])
  const ver = await probeDebugPort(port)
  if (!ver) throw new Error(`连不上端口 ${port}，浏览器可能已关闭。`)
  return { port, wsUrl: ver.webSocketDebuggerUrl || '', browser: ver.Browser || '' }
}

module.exports = {
  listBrowsers,
  attachToBrowser,
  // 供内部测试/复用；对外面保持与原契约一致的两个主入口
  _internal: { extractPort, extractProfileDir, probeDebugPort, listDebugPortProcesses },
}
