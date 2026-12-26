param(
  [Parameter(Mandatory=$true)][string]$Action,
  [int]$ProcId = 0,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$X2 = 0,
  [int]$Y2 = 0,
  [int]$Wheel = 0,
  [string]$Text = '',
  [string]$Out = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class SBInput104 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public struct RECT { public int L, T, R, B; }
  public struct POINT { public int X, Y; }
}
"@
[void][SBInput104]::SetProcessDPIAware()

function Get-TargetWindow {
  if ($ProcId -gt 0) {
    $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
    if ($p) { $p.Refresh(); if ($p.MainWindowHandle -ne [IntPtr]::Zero) { return $p.MainWindowHandle } }
  }
  $cands = Get-Process | Where-Object { $_.MainWindowTitle -match 'StudyBuddy|学伴' -or $_.ProcessName -match 'electron' } | Sort-Object StartTime -Descending
  foreach ($c in $cands) { if ($c.MainWindowHandle -ne [IntPtr]::Zero) { return $c.MainWindowHandle } }
  return [IntPtr]::Zero
}

function Get-Metrics($h) {
  $wr = New-Object SBInput104+RECT
  $cr = New-Object SBInput104+RECT
  $pt = New-Object SBInput104+POINT
  [void][SBInput104]::GetWindowRect($h, [ref]$wr)
  [void][SBInput104]::GetClientRect($h, [ref]$cr)
  $pt.X = 0; $pt.Y = 0
  [void][SBInput104]::ClientToScreen($h, [ref]$pt)
  return @{
    winX = $wr.L; winY = $wr.T; winW = ($wr.R - $wr.L); winH = ($wr.B - $wr.T);
    clientX = $pt.X; clientY = $pt.Y; clientW = $cr.R; clientH = $cr.B
  }
}

function Focus-Window($h) {
  try { [void][SBInput104]::ShowWindow($h, 9) } catch {}
  try { [void][SBInput104]::BringWindowToTop($h) } catch {}
  try { [void][SBInput104]::SetForegroundWindow($h) } catch {}
  Start-Sleep -Milliseconds 120
}

try {
  switch ($Action) {
    'info' {
      $h = Get-TargetWindow
      if ($h -eq [IntPtr]::Zero) { Write-Output '{"ok":false,"error":"no-window"}'; exit 0 }
      $m = Get-Metrics $h
      $fg = ([SBInput104]::GetForegroundWindow() -eq $h)
      $vis = [SBInput104]::IsWindowVisible($h)
      $obj = @{ ok = $true; hwnd = [int64]$h; visible = $vis; foreground = $fg; metrics = $m }
      Write-Output ($obj | ConvertTo-Json -Compress -Depth 5)
    }
    'focus' {
      $h = Get-TargetWindow
      Focus-Window $h
      Write-Output '{"ok":true}'
    }
    'click' {
      $h = Get-TargetWindow
      Focus-Window $h
      $m = Get-Metrics $h
      $px = $m.clientX + $X
      $py = $m.clientY + $Y
      [void][SBInput104]::SetCursorPos($px, $py)
      Start-Sleep -Milliseconds 70
      [SBInput104]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      [SBInput104]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Write-Output (ConvertTo-Json -Compress @{ ok = $true; px = $px; py = $py })
    }
    'rightclick' {
      $h = Get-TargetWindow
      Focus-Window $h
      $m = Get-Metrics $h
      $px = $m.clientX + $X
      $py = $m.clientY + $Y
      [void][SBInput104]::SetCursorPos($px, $py)
      Start-Sleep -Milliseconds 70
      [SBInput104]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      [SBInput104]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
      Write-Output (ConvertTo-Json -Compress @{ ok = $true; px = $px; py = $py })
    }
    'move' {
      $h = Get-TargetWindow
      $m = Get-Metrics $h
      [void][SBInput104]::SetCursorPos($m.clientX + $X, $m.clientY + $Y)
      Write-Output '{"ok":true}'
    }
    'wheel' {
      $h = Get-TargetWindow
      Focus-Window $h
      $m = Get-Metrics $h
      [void][SBInput104]::SetCursorPos($m.clientX + $X, $m.clientY + $Y)
      Start-Sleep -Milliseconds 60
      [SBInput104]::mouse_event(0x0800, 0, 0, $Wheel, [UIntPtr]::Zero)
      Write-Output (ConvertTo-Json -Compress @{ ok = $true; wheel = $Wheel })
    }
    'key' {
      $h = Get-TargetWindow
      Focus-Window $h
      [System.Windows.Forms.SendKeys]::SendWait($Text)
      Write-Output '{"ok":true}'
    }
    'paste' {
      $h = Get-TargetWindow
      Focus-Window $h
      Set-Clipboard -Value $Text
      Start-Sleep -Milliseconds 80
      [System.Windows.Forms.SendKeys]::SendWait('^v')
      Write-Output '{"ok":true}'
    }
    'rawpaste' {
      Set-Clipboard -Value $Text
      Start-Sleep -Milliseconds 80
      [System.Windows.Forms.SendKeys]::SendWait('^v')
      Write-Output '{"ok":true}'
    }
    'rawkey' {
      [System.Windows.Forms.SendKeys]::SendWait($Text)
      Write-Output '{"ok":true}'
    }
    'drag' {
      $h = Get-TargetWindow
      Focus-Window $h
      $m = Get-Metrics $h
      $sx = $m.clientX + $X; $sy = $m.clientY + $Y
      $ex = $m.clientX + $X2; $ey = $m.clientY + $Y2
      [void][SBInput104]::SetCursorPos($sx, $sy)
      Start-Sleep -Milliseconds 80
      [SBInput104]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      for ($i = 1; $i -le 12; $i++) {
        $nx = [int]($sx + ($ex - $sx) * $i / 12)
        $ny = [int]($sy + ($ey - $sy) * $i / 12)
        [void][SBInput104]::SetCursorPos($nx, $ny)
        Start-Sleep -Milliseconds 25
      }
      [SBInput104]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Write-Output '{"ok":true}'
    }
    'shot' {
      $h = Get-TargetWindow
      if ($h -eq [IntPtr]::Zero) { Write-Output '{"ok":false,"error":"no-window"}'; exit 0 }
      $m = Get-Metrics $h
      $w = [Math]::Max(1, $m.winW); $ht = [Math]::Max(1, $m.winH)
      $bmp = New-Object System.Drawing.Bitmap($w, $ht)
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($m.winX, $m.winY, 0, 0, (New-Object System.Drawing.Size($w, $ht)))
      $dir = Split-Path -Parent $Out
      if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose()
      Write-Output (ConvertTo-Json -Compress @{ ok = $true; file = $Out; w = $w; h = $ht; winX = $m.winX; winY = $m.winY; clientX = $m.clientX; clientY = $m.clientY })
    }
    default { Write-Output (ConvertTo-Json -Compress @{ ok = $false; error = 'unknown-action' }); exit 1 }
  }
} catch {
  Write-Output (ConvertTo-Json -Compress @{ ok = $false; error = ('' + $_.Exception.Message) })
  exit 1
}

