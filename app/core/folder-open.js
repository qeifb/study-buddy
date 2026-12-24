'use strict'

// Bug47：打开目录后恢复并前置已有资源管理器窗口（零依赖：系统 PowerShell + Win32 API）
// 目标路径只通过环境变量 SB_FOLDER_TARGET 传入，不拼接到命令字符串。

function normalizeLocationUrl(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw).trim()
  if (!s) return ''
  try { s = decodeURIComponent(s) } catch {}
  s = s.replace(/^file:\/{2,}/i, '')
  if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1)
  s = s.replace(/\//g, '\\')
  s = s.replace(/\\+$/g, '')
  if (!s) return ''
  try { s = require('node:path').win32.normalize(s) } catch {}
  return s.replace(/\\+$/g, '').toLowerCase()
}

const PS_SCRIPT = String.raw`$ErrorActionPreference = 'SilentlyContinue'
$target = $env:SB_FOLDER_TARGET
function Normalize-Url([string]$u) {
  if (-not $u) { return '' }
  $s = $u.Trim()
  try { $s = [System.Uri]::UnescapeDataString($s) } catch {}
  if ($s -match '(?i)^file:/{2,}') { $s = $s -replace '(?i)^file:/{2,}', '' }
  if ($s -match '^/[A-Za-z]:') { $s = $s.Substring(1) }
  $s = $s -replace '/', '\'
  $s = $s.TrimEnd('\')
  try { $s = [System.IO.Path]::GetFullPath($s) } catch {}
  return $s.TrimEnd('\').ToLowerInvariant()
}
$want = Normalize-Url $target
$found = $false
$activated = $false
$hwndOut = 0
try {
  $shellApp = New-Object -ComObject Shell.Application
  foreach ($w in @($shellApp.Windows())) {
    $url = ''
    try { $url = [string]$w.LocationURL } catch {}
    if (-not $url) { continue }
    if ((Normalize-Url $url) -ne $want) { continue }
    $found = $true
    $h = [IntPtr]::Zero
    try { $h = [IntPtr][int64]$w.HWND } catch {}
    if ($h -eq [IntPtr]::Zero) { continue }
    $hwndOut = [int64]$h
    if (-not ('SbNative' -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SbNative {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
"@
    }
    $iconic = [SbNative]::IsIconic($h)
    if ($iconic) { [void][SbNative]::ShowWindowAsync($h, 9) }
    [void][SbNative]::ShowWindowAsync($h, 5)
    [void][SbNative]::BringWindowToTop($h)
    [void][SbNative]::SwitchToThisWindow($h, $true)
    [void][SbNative]::SetForegroundWindow($h)
    Start-Sleep -Milliseconds 150
    $fg = [SbNative]::GetForegroundWindow()
    $vis = [SbNative]::IsWindowVisible($h)
    $stillIconic = [SbNative]::IsIconic($h)
    if ($vis -and (-not $stillIconic) -and ($fg -eq $h)) { $activated = $true }
    break
  }
} catch {}
Write-Output ("SB_JSON:" + (@{ found = $found; activated = $activated; hwnd = $hwndOut } | ConvertTo-Json -Compress))`

function parsePsOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line.startsWith('SB_JSON:')) continue
    try {
      const obj = JSON.parse(line.slice('SB_JSON:'.length))
      return { found: Boolean(obj && obj.found), activated: Boolean(obj && obj.activated), hwnd: Number(obj && obj.hwnd) || 0 }
    } catch {}
  }
  return null
}

function runPowerShell(script, targetDir, timeoutMs) {
  return new Promise((resolve) => {
    let cp
    try { cp = require('node:child_process') } catch { resolve({ ok: false, error: 'spawn-unavailable' }); return }
    let out = ''
    let err = ''
    let done = false
    let child
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r) } }
    const timer = setTimeout(() => {
      try { if (child) child.kill() } catch {}
      finish({ ok: false, error: 'timeout' })
    }, Math.max(300, Number(timeoutMs) || 1500))
    try {
      child = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', '-'], {
        env: Object.assign({}, process.env, { SB_FOLDER_TARGET: String(targetDir || '') }),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) { finish({ ok: false, error: String((e && e.message) || e) }); return }
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    child.on('error', (e) => finish({ ok: false, error: String((e && e.message) || e) }))
    child.on('close', () => finish({ ok: true, stdout: out, stderr: err }))
    try { child.stdin.write(script); child.stdin.end() } catch {}
  })
}

async function ensureExplorerForeground(dir, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const target = String(dir || '')
  if (!target) return { ok: false, foreground: false, activated: false, error: 'missing-dir' }
  if (process.platform !== 'win32' && !o.force) return { ok: true, foreground: true, activated: true, note: 'non-win32' }
  const runner = typeof o.run === 'function' ? o.run : runPowerShell
  const total = Math.max(400, Number(o.timeoutMs) || 3200)
  const deadline = Date.now() + total
  let last = { found: false, activated: false, hwnd: 0 }
  let attempts = 0
  while (attempts < 8) {
    attempts++
    let r = null
    try { r = await runner(PS_SCRIPT, target, 2000) } catch (e) { r = { ok: false, error: String((e && e.message) || e) } }
    if (r && r.ok) {
      const parsed = parsePsOutput(r.stdout)
      if (parsed) {
        last = parsed
        if (parsed.found && parsed.activated) return { ok: true, foreground: true, activated: true, hwnd: parsed.hwnd || 0, attempts }
      }
    }
    if (Date.now() >= deadline) break
    await new Promise((res) => setTimeout(res, 140))
  }
  return { ok: false, foreground: false, activated: Boolean(last.activated), found: Boolean(last.found), hwnd: last.hwnd || 0, attempts, error: 'foreground-failed' }
}

module.exports = { normalizeLocationUrl, parsePsOutput, PS_SCRIPT, runPowerShell, ensureExplorerForeground }
