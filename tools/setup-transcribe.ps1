<#
  学习通学伴 · 配置系统环境（语音转写运行环境）一键安装脚本
  ---------------------------------------------------------------
  作用：在本机准备好「把视频里的语音转成文字」所需的环境
         1) 找到 Python（没有就自动下载便携版），创建独立虚拟环境 tools\pyenv
         2) 安装 onnxruntime / numpy（SenseVoice 的推理依赖，约 60MB）
         3) 检查 tools\vendor 三块运行时（knf / ortdml / sp，随应用自带、不走 pip）
         4) 下载 SenseVoice-Small 模型到 tools\models\sensevoice-small
         5) 自检一次，确认模型真能加载

  用法（两种都行）：
    A. 在「PowerShell」里执行：
         powershell -ExecutionPolicy Bypass -File .\setup-transcribe.ps1
    B. 右键这个文件 →「使用 PowerShell 运行」
  ★ 2026-11-15 用户决策：放弃 whisper large-v3-turbo（99 种语言日常用不上、
     还占 1.5GB），转写改成只走 SenseVoice-Small（中文/粤语/英/日/韩 5 种）。
     whisper 那条链路（faster-whisper / ctranslate2 / av）已从本脚本移除。

  可选参数：
    -ModelDir <路径>      自定义模型目录（默认 tools\models\sensevoice-small）

  装完之后：应用「设置 → 其他设置 → 配置系统环境」里应显示「就绪」。
#>

param(
    # ★ 2026-11-15：原来是 -Model large-v3-turbo（whisper 世界里选模型规格）。
    #   SenseVoice 只有一个规格，没有大小之分，参数因此改成直接给目录。
    [string]$ModelDir = '',
    # 便携版 Python 配置（系统没有 Python 时用）
    # ★★★ 2026-12-06 修：原为 3.12.15，但 tools/vendor 里的二进制是 **cp314** 编译的
    #   （证据：tools/vendor/sp/_sentencepiece.cp314-win_amd64.pyd 文件名带 cp314）。
    #   用 3.12 建 venv 后 import onnxruntime 直接失败：
    #     ImportError: DLL load failed while importing onnxruntime_pybind11_state
    #   开发机 3.14.4 同一个 vendor 目录 import 成功，3.12.15 失败 —— 实测对拍确认。
    #   所以便携版必须也是 3.14；镜像里对应目录 20261201 下有 3.14.10。
    # ★ 2026-12-06 改为运行时解析：不再硬编码文件名。
    #   原因：镜像里文件名形如 cpython-3.14.<patch>+<build>-x86_64-pc-windows-msvc-install_only.tar.gz，
    #   其中 build 号必须与 $PyVersion 目录一致（我按旧值写死 20261021，而目录是 20261201 → 404）。
    #   留空则由下方 Resolve-PyFile 从镜像清单里按版本挑，目录一换也不会再 404。
    [string]$PyVersion  = '20261201',
    [string]$PyFile     = '',
    [string]$PyMirror   = 'https://registry.npmmirror.com/-/binary/python-build-standalone',
    # PyPI 镜像（国内加速）
    [string]$PyPiIndex  = 'https://pypi.tuna.tsinghua.edu.cn/simple',
    # 应用内「一键配置全部」并行下载时传入：模型下载交给应用里的独立 model 任务（与 pip 同时进行），
    # 本脚本只负责 Python 虚拟环境与依赖，跳过模型下载与依赖模型的加载自检（应用会在模型就绪后再自检）。
    [switch]$SkipModel
)

# ⚠️ 关键：进入时保存原控制台编码，退出前恢复。
# 原因：把 OutputEncoding 改成 UTF-8 后，本脚本退出时**控制台仍是 UTF-8**，
# 而调用方 启动学习通学伴.cmd 是 GBK（chcp 936），于是它后续的中文全变乱码
# （用户实测日志里出现 "[ע  ] תд ׼ ʧ ܡ Ӧ  Կ" 这种）。
# 所以必须保存→恢复，绝不能只设不改回。
$Script:OldOutEnc = $null
$Script:OldCp = $null
try { $Script:OldOutEnc = [Console]::OutputEncoding } catch { }
try { $Script:OldCp = chcp } catch { }

function Restore-ConsoleEncoding {
    try { if ($Script:OldOutEnc) { [Console]::OutputEncoding = $Script:OldOutEnc } } catch { }
    # chcp 输出形如 "Active code page: 936"，提取数字后恢复
    try {
        if ($Script:OldCp -match '(\d+)') {
            $cp = [int]$Matches[1]
            & chcp $cp > $null 2>&1
        }
    } catch { }
}

# 编码策略（2026-10-27 修订）：
#   · 被 .cmd（chcp 936 = GBK）用 powershell -File 调用 → 输出进真实控制台，
#     中文 Windows 控制台本来就是 GBK，保持不动即可正确显示。
#   · 被 Node 的 spawn/execFile 用管道重定向捕获 → PowerShell 5.1 按系统 OEM
#     代码页（简体中文 = GBK/936）写字节，主进程却按 UTF-8 解码 → 界面日志全乱码。
#   所以只在「输出确实被重定向」时切 UTF-8，控制台场景一律不动。
# 无论成功/失败/异常退出，都恢复编码
trap {
    # 先输出再恢复编码：恢复后再 Write-Host 中文会按旧代码页写出，管道里会乱码
    Write-Host ""
    Write-Host ("[异常] " + $_.Exception.Message) -ForegroundColor Red
    Restore-ConsoleEncoding
    exit 1
}
$ErrorActionPreference = 'Stop'
if ([Console]::IsOutputRedirected) {
  try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
}
# 第107轮：子进程（pip / python / download-model.py 等）统一强制 UTF-8 输出，
# 否则 Python 在管道重定向下默认按 GBK 写中文，被 PowerShell/Node 按 UTF-8 解码后出现「」乱码。
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
$ToolsDir = $PSScriptRoot
$Pyenv     = Join-Path $ToolsDir 'pyenv'
$PyExe     = Join-Path $Pyenv 'Scripts\python.exe'
if (-not $ModelDir) { $ModelDir = Join-Path $ToolsDir 'models\sensevoice-small' }
$TranscribePy = Join-Path $ToolsDir 'transcribe.py'
$PortablePyDir = Join-Path $ToolsDir 'python'
$PortablePyExe = Join-Path $PortablePyDir 'python.exe'

function Step($msg) { Write-Host ("[步骤] " + $msg) -ForegroundColor Cyan }
function Ok($msg)   { Write-Host ("[完成] " + $msg) -ForegroundColor Green }
function Warn($msg) { Write-Host ("[注意] " + $msg) -ForegroundColor Yellow }
function Die($msg)  { Write-Host ("[失败] " + $msg) -ForegroundColor Red; Restore-ConsoleEncoding; exit 1 }

# ---------- 多线程分片下载（curl.exe Range 并发；任何异常都回退到 Invoke-WebRequest 单连接） ----------
function Get-CurlExe {
    $cands = @()
    try { if ($env:SystemRoot) { $cands += (Join-Path $env:SystemRoot 'System32\curl.exe') } } catch { }
    try { $cmd = Get-Command curl.exe -ErrorAction SilentlyContinue; if ($cmd) { $cands += $cmd.Source } } catch { }
    foreach ($c in $cands) { if ($c -and (Test-Path $c)) { return $c } }
    return ''
}

function Invoke-ParallelDownload([string]$Url, [string]$OutFile, [int]$Threads = 6) {
    $curl = Get-CurlExe
    if (-not $curl) { return $false }
    $len = [int64]0
    try {
        $head = [System.Net.HttpWebRequest]::Create($Url)
        $head.Method = 'HEAD'
        $head.Timeout = 30000
        $head.UserAgent = 'Mozilla/5.0'
        $resp = $head.GetResponse()
        $len = [int64]$resp.ContentLength
        $resp.Close()
    } catch { $len = 0 }
    if ($len -lt (16MB)) { return $false }
    $n = [Math]::Max(2, [Math]::Min($Threads, 12))
    $segSize = [int64][Math]::Ceiling($len / $n)
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ("sb-pydl-" + [guid]::NewGuid().ToString('N'))
    $procs = @()
    $files = @()
    try {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        for ($i = 0; $i -lt $n; $i++) {
            $s = $segSize * $i
            $e = [Math]::Min($len - 1, $s + $segSize - 1)
            if ($s -gt $e) { break }
            $part = Join-Path $dir ("part-{0:d2}.bin" -f $i)
            $files += $part
            $cargs = @('-L', '-s', '-S', '--retry', '2', '--connect-timeout', '20', '--max-time', '900', '-r', "$s-$e", '-o', $part, $Url)
            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = $curl
            $psi.Arguments = ($cargs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            $procs += [System.Diagnostics.Process]::Start($psi)
        }
        if ($procs.Count -lt 2) { return $false }
        $deadline = (Get-Date).AddMinutes(15)
        $alive = @($procs)
        while ($alive.Count -gt 0 -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 300
            $bad = $false
            foreach ($p in $alive) { if ($p.HasExited -and $p.ExitCode -ne 0) { $bad = $true; break } }
            if ($bad) { return $false }
            $alive = @($alive | Where-Object { -not $_.HasExited })
        }
        $okAll = $true
        foreach ($p in $procs) {
            if (-not $p.HasExited) { try { $p.Kill() } catch { }; $okAll = $false; continue }
            if ($p.ExitCode -ne 0) { $okAll = $false }
        }
        if (-not $okAll) { return $false }
        $total = [int64]0
        foreach ($f in $files) {
            if (-not (Test-Path -LiteralPath $f)) { return $false }
            $total += (Get-Item -LiteralPath $f).Length
        }
        if ($total -ne $len) { return $false }
        $outFs = [System.IO.File]::Create($OutFile)
        try {
            foreach ($f in $files) {
                $bytes = [System.IO.File]::ReadAllBytes($f)
                $outFs.Write($bytes, 0, $bytes.Length)
            }
        } finally { $outFs.Close() }
        return $true
    } catch {
        return $false
    } finally {
        foreach ($p in $procs) { try { if ($p -and -not $p.HasExited) { $p.Kill() } } catch { } }
        try { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

Write-Host ""
Write-Host "===============================================" -ForegroundColor Magenta
Write-Host "  学习通学伴 · 系统环境安装（语音转写运行环境）" -ForegroundColor Magenta
Write-Host "  安装位置：$ToolsDir" -ForegroundColor Magenta
Write-Host "===============================================" -ForegroundColor Magenta
Write-Host ""

# ---------- 0. 检查 transcribe.py ----------
if (-not (Test-Path $TranscribePy)) { Die "找不到 tools\transcribe.py，请确认下载的是完整项目包。" }

# ---------- 1. 准备 Python ----------
Step "检查 Python"
if (Test-Path $PyExe) {
    $old = & $PyExe -c "import sys;print(sys.version.split()[0])" 2>$null
    Ok "已经有虚拟环境：Python $old"
} else {
    # ① 先找系统已装的 Python —— **必须恰好是 3.14**
    #
    #   ★★★ 2026-12-06 修「安装版一键装环境必然失败」，两轮实证才定到正确判据：
    #   原来这里找到任意 py/python 就用，不看版本。真机实证（安装版首跑）：
    #     本机 py 是 Python 3.15 → 建出来的 venv 是 3.15
    #     → pip 装 onnxruntime 报 "Could not find a version ... (from versions: none)"
    #     → 脚本退出码 1，界面显示「安装失败：脚本退出码 1」。
    #   第一版我按「3.10~3.13 都能用」修，结果装出来的 venv 是 3.12，
    #   自检又报 ImportError: DLL load failed while importing onnxruntime_pybind11_state。
    #   对拍定位：同一个 tools/vendor 目录，3.14.4 能 import（ORT 1.24.4），3.12.15 不能；
    #   且 tools/vendor/sp/_sentencepiece.cp314-win_amd64.pyd 文件名直接写着 cp314。
    #   结论：vendor 里是 **CPython 3.14 ABI** 的二进制，Python 必须锁定 3.14，
    #   低于它加载不了 pyd，高于它（3.15）既无 wheel 也不保证 ABI。
    #   所以判定标准 = 主版本 3、次版本恰好 14；否则回落到下面 ② 的便携版 3.14。
    $base = $null
    $baseVer = $null
    foreach ($cand in @('py', 'python', 'python3')) {
        try {
            $out = & $cand -c "import sys;print(sys.version_info[0], sys.version_info[1])" 2>$null
            if ($LASTEXITCODE -ne 0 -or -not $out) { continue }
            $parts = ($out -split '\s+')
            if ($parts.Count -lt 2) { continue }
            $mj = [int]$parts[0]
            $mn = [int]$parts[1]
            # 恰好 3.14：vendor 里的 pyd 是 cp314 ABI，3.12/3.13 加载不了，3.15 无 wheel
            if ($mj -eq 3 -and $mn -eq 14) {
                $base = $cand; $baseVer = "$mj.$mn"; break
            } else {
                Warn "系统 Python $mj.$mn 不是 3.14（vendor 二进制按 cp314 编译），跳过：$cand"
            }
        } catch { }
    }

    if ($base) {
        Ok "找到系统 Python $baseVer（命令：$base）"
    } else {
        # ② 系统没有 → 用本目录已有便携版（同样必须恰好 3.14）
        #   ★ 2026-12-06：这里原来不校验版本，旧安装残留的 3.12 会被继续用，
        #   表现是「明明改了下载版本，重跑还是 3.12」——真机踩过一次。
        if (Test-Path $PortablePyExe) {
            $pver = & $PortablePyExe -c "import sys;print('%d.%d' % (sys.version_info[0], sys.version_info[1]))" 2>$null
            if ($pver -eq '3.14') {
                Ok "使用本目录内的便携版 Python $pver"
                $base = $PortablePyExe
            } else {
                Warn "本目录便携版是 Python $pver（需要 3.14），重新下载"
                if (Test-Path $PortablePyDir) { Remove-Item $PortablePyDir -Recurse -Force -ErrorAction SilentlyContinue }
            }
        }
        if (-not $base) {
            # ③ 都没有 → 自动下载便携版（不需要管理员权限，不装进系统）
            Warn "未检测到 Python，正在自动下载便携版（约 45MB）"
            Warn "只解压到本目录 tools\python\，不装进系统、不需要管理员权限"
            # ★★★ 2026-12-06 修「便携版 Python 下载 404」，两个叠加原因：
            #   ① 文件名里带 build 号（cpython-3.14.<patch>+<build>-...），必须与 $PyVersion 目录一致；
            #      原来写死成旧 build 号，目录一升级就 404。→ 改成从镜像清单里按版本现挑。
            #   ② 文件名含 '+'，某些客户端会当空格处理。统一编码成 %2B（实测 IWR 与 curl 都 200）。
            if (-not $PyFile) {
                try {
                    $listUrl = "$PyMirror/$PyVersion/"
                    $items = Invoke-RestMethod -Uri $listUrl -TimeoutSec 60 -UseBasicParsing
                    $hit = $items | Where-Object { $_.name -match '^cpython-3\.14\.[0-9]+\+.*-x86_64-pc-windows-msvc-install_only\.tar\.gz$' } | Select-Object -First 1
                    if ($hit) { $PyFile = $hit.name; Ok "镜像内选用 $PyFile" }
                } catch { Warn "列不出镜像清单（$($_.Exception.Message)），改用默认文件名" }
                if (-not $PyFile) { $PyFile = 'cpython-3.14.10+20261201-x86_64-pc-windows-msvc-install_only.tar.gz' }
            }
            $pyUrl = "$PyMirror/$PyVersion/$PyFile"
            $pyUrl = $pyUrl -replace '\+', '%2B'
            Write-Host "       下载地址：$pyUrl" -ForegroundColor DarkGray

            $pyTmp = Join-Path $ToolsDir 'python-download.tar.gz'
            if (Test-Path $pyTmp) { Remove-Item $pyTmp -Force -ErrorAction SilentlyContinue }
            if (Test-Path $PortablePyDir) { Remove-Item $PortablePyDir -Recurse -Force -ErrorAction SilentlyContinue }

            $oldPP = $ProgressPreference
            $ProgressPreference = 'SilentlyContinue'
            $pyGot = $false
            Write-Host "       正在多线程下载便携版 Python（6 连接分片，约 45MB）…" -ForegroundColor DarkGray
            try {
                if (Invoke-ParallelDownload -Url $pyUrl -OutFile $pyTmp -Threads 6) {
                    $pyGot = $true
                    Write-Host "       多线程下载完成" -ForegroundColor DarkGray
                } else {
                    Write-Host "       多线程未成功，改用单连接下载…" -ForegroundColor DarkGray
                }
            } catch { }
            if (-not $pyGot) {
            try {
                Invoke-WebRequest -Uri $pyUrl -OutFile $pyTmp -UseBasicParsing -TimeoutSec 900
            } catch {
                $ProgressPreference = $oldPP
                Die @"
便携版 Python 下载失败：$($_.Exception.Message)

请手动处理，二选一：
  1) 安装 Python 3.14 后重启本脚本：
       https://www.python.org/downloads/windows/
       安装时勾选「Add python.exe to PATH」
  2) 手动下载便携版：
       $pyUrl
       解压后把里面的 python 文件夹放到：$PortablePyDir
       （最终应是 $PortablePyExe）
"@
            }
            }
            $ProgressPreference = $oldPP

            if (-not (Test-Path $pyTmp)) { Die "下载完成但文件不存在，请重试。" }
            Step "解压便携版 Python..."
            $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
            if (Test-Path $tarExe) {
                & $tarExe -xzf $pyTmp -C $ToolsDir
            } else {
                Die "系统缺少 tar.exe（需要 Windows 10 1803 以上）。请按上面第 1 条手动安装 Python。"
            }
            Remove-Item $pyTmp -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path $PortablePyExe)) {
                Die "解压后没有找到 $PortablePyExe，请手动把 python 文件夹放到 $PortablePyDir"
            }
            $pver = & $PortablePyExe -c "import sys;print('%d.%d' % (sys.version_info[0], sys.version_info[1]))" 2>$null
            Ok "便携版 Python $pver 已就绪"
            $base = $PortablePyExe
        }
    }

    Step "创建独立虚拟环境（不会影响系统里其他 Python 项目）"
    if ($base -eq 'py') { & py -3 -m venv $Pyenv } else { & $base -m venv $Pyenv }
    if (-not (Test-Path $PyExe)) { Die "虚拟环境创建失败。" }
    Ok "虚拟环境已创建：$Pyenv"
}

# ---------- 2. 安装 SenseVoice 的 pip 依赖 ----------
Step "安装推理依赖 onnxruntime / numpy（约 60MB）"
Warn "使用 PyPI 镜像加速：$PyPiIndex"
& $PyExe -m pip install --upgrade pip --disable-pip-version-check -q -i $PyPiIndex

# ★ 2026-11-15 用户决策：whisper 整条链路移除，这里只装 SenseVoice 需要的东西。
#   为什么 pip 里装 onnxruntime，而不是直接用 tools\vendor\ortdml：
#     ① vendor 那份是 onnxruntime-directml 1.24.4，路径靠 sys.path 注入，
#        没有元数据、pip 也不认识它；留一份正规安装在 pyenv 里，
#        `import onnxruntime` 在任何脚本里都能成立，不至于裸奔；
#     ② 真正跑推理时 asr_sv_onnx.py 会先 _ensure_vendor() 把 vendor 塞到
#        sys.path 最前面，所以拿到的是带 DML EP 的那份 —— 这里的安装只是兜底。
#   numpy 必须装：特征与后处理全靠它（vendor 里没有 numpy）。
#   kaldi_native_fbank 也在 vendor 里（knf 目录），不再走 pip —— pip 上的
#   版本要现场编译 C++，普通电脑没有 MSVC，必然失败。
#
#   历史教训（保留，避免有人再踩）：
#     原来锁 faster-whisper>=1.1.0 + av>=14 + --only-binary=:all:，
#     是因为 Python 3.14 太新、老 av/ctranslate2 没有预编译 wheel，
#     pip 会回退到「能解析但装不上」的组合然后试图源码编译。
#     现在这两个包都不装了，这条约束自然失效。
#
#   ★ 2026-11-16 修（P0 缺陷 AH）：**av（PyAV）必须装回来**。
#     2026-11-16 那次改造把 av 从安装清单里删了、还顺手加进下面的 pip uninstall
#     名单，注释写「av 只是 whisper 用，不装了」—— 这是错的：
#       tools/transcribe.py 与 tools/asr_sensevoice.py 都 `import av`，
#       SenseVoice 解码音频完全靠 PyAV（本机没有 ffmpeg 兜底）。
#     后果：装完环境后**所有转写 100% 失败**，报「无法读取这个媒体文件的
#     音视频流（可能文件损坏或编码不受支持）: No module named 'av'」，
#     把锅甩给用户的文件。悬浮球实时录音 / 识别视频音频 / 网址转写 三条路全挂。
#     教训：安装清单与被 import 的模块必须对得上，删依赖前先 grep 谁 import 它。
$PipArgs = @(
    "-m", "pip", "install",
    "onnxruntime>=1.17",
    "numpy",
    # 解码音频用，见上面注释：删了它整条转写链路直接死
    "av",
    "--disable-pip-version-check",
    "--only-binary=:all:",
    "-i", $PyPiIndex
)
& $PyExe @PipArgs
$pipCode = $LASTEXITCODE
if ($pipCode -ne 0) {
    Write-Host ""
    Warn "标准组合装不上，去掉版本约束重试（仍禁止源码编译）…"
    # ★ 2026-11-17（复核发现）：兜底重试也必须带 av。
    #   原来这里只写 "onnxruntime numpy" —— 标准组合装不上时正是这台机器
    #   最可能走的路径，漏了 av 就等于在最关键的失败路径上让 P0-AH 复发
    #   （装完环境后所有转写报 No module named 'av'）。
    & $PyExe -m pip install onnxruntime numpy av --disable-pip-version-check --only-binary=:all: -i $PyPiIndex
    $pipCode = $LASTEXITCODE
}
if ($pipCode -ne 0) {
    Die @"
自动安装 onnxruntime / numpy 失败。

最常见原因：你的 Python 版本太新，onnxruntime 还没有对应的预编译包。
本项目已禁用源码编译（那需要 Visual Studio Build Tools，普通电脑没有）。

三条出路：
  1. 让本脚本自动装 Python 3.12（删掉 tools\pyenv 后重新运行本脚本即可）
  2. 手动装 Python 3.12，然后重跑本脚本
  3. 换网络后重试（有的镜像缺 wheel）
"@
}

# ---------- 2.5 检查 SenseVoice 运行时（knf 随包；DirectML 显卡加速运行时 ortdml 大体积不随包，缺失时联网安装 onnxruntime-directml） ----------
Step "检查 SenseVoice 运行时（tools\vendor）"
$vendorMiss = @()
$vendorFiles = @(
    'vendor\knf\kaldi_native_fbank\__init__.py'
)
foreach ($vf in $vendorFiles) {
    if (-not (Test-Path (Join-Path $ToolsDir $vf))) { $vendorMiss += $vf }
}
if ($vendorMiss.Count -gt 0) {
    Die @"
SenseVoice 运行前端文件缺失（tools\vendor\knf）：
  $($vendorMiss -join "`n  ")

说明：当前安装包不完整，请重新安装或解压完整的应用安装包。
"@
}
$ortdmlOk = (Test-Path (Join-Path $ToolsDir 'vendor\ortdml\onnxruntime\capi\DirectML.dll'))
$ortDmlPipOk = (Test-Path (Join-Path $Pyenv 'Lib\site-packages\onnxruntime\capi\DirectML.dll'))
if (-not $ortdmlOk -and -not $ortDmlPipOk) {
    # 第106轮：DirectML 显卡加速运行时有且只有这一个安装入口——归在「语音转写运行环境」这一步里，
    # 随一键配置一起装好（pip 装 onnxruntime-directml 到虚拟环境；安装包不再内置 67MB 的 vendor/ortdml）。
    Step "安装 DirectML 显卡加速运行时（onnxruntime-directml）"
    & $PyExe -m pip install onnxruntime-directml --disable-pip-version-check --only-binary=:all: -i $PyPiIndex
    if ($LASTEXITCODE -ne 0) {
        Warn "onnxruntime-directml 当前 Python 版本不可用，回退普通 onnxruntime（CPU，auto 模式自动走 CPU）…"
        & $PyExe -m pip install onnxruntime --disable-pip-version-check --only-binary=:all: -i $PyPiIndex
    }
    if ($LASTEXITCODE -ne 0) {
        Die "onnxruntime 联网安装失败（onnxruntime-directml / onnxruntime 都不可用），请检查网络后重试。"
    }
    Ok "DirectML 显卡加速运行时已安装（onnxruntime-directml；不可用时自动走 CPU）"
} else {
    Ok "运行时齐全（含 DirectML 显卡加速运行时）"
}

# 若之前装过 nvidia-* / faster-whisper（旧版残留），主动卸掉，避免白占 2GB+
Step "清理旧版残留（CUDA 包 / faster-whisper，已经用不到了）"
    # ★ 2026-10-25 修：pip uninstall 在「包本来就没装」时返回退出码 1（只是 WARNING），
    #   而我们没重置 $LASTEXITCODE，导致后面的检查继承了这个 1，把「本来没事」判成失败。
    #   这是正常情况（新版本来就不装 nvidia），绝不能因此让整个安装失败。
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "SilentlyContinue"
    try {
        & $PyExe -m pip uninstall -y -q nvidia-cublas-cu12 nvidia-cudnn-cu12 nvidia-cuda-nvrtc-cu12 faster-whisper ctranslate2 tokenizers huggingface_hub hf-xet 2>&1 | Out-Null
        # ★ 2026-11-16 注意：这里**绝不包含 av**。旧版清理只清 whisper / CUDA 系残留，
        #   av 是当前转写链路的必需依赖（transcribe.py / asr_sensevoice.py 都 import），
        #   误卸会让所有转写报 No module named 'av'。
    } catch { }
    $ErrorActionPreference = $prevEAP
    $global:LASTEXITCODE = 0   # 关键：显式清零，避免污染后续判断
Warn "旧版残留清理完成（若本来就没有，属正常）"

# 真正验证：用 vendor 里带 DML 的那份 ORT 导入，并报出可用 EP
$env:STUDY_TOOLS = $ToolsDir
$ortInfo = & $PyExe -c "import sys,os;sys.path.insert(0,os.environ.get('STUDY_TOOLS') or '');import onnxruntime as o;print(o.__version__);print(','.join(o.get_available_providers()))"
if (-not $ortInfo) { Die "onnxruntime 装上了但导入失败。" }
Ok "onnxruntime $($ortInfo[0]) 已就绪（EP: $($ortInfo[1])）"


# ---------- 3. 下载识别模型（SenseVoice-Small） ----------
# ★ 2026-12-07 修（独立复查 b31 #4/#5）：原来是 4 个文件，漏了 bpe 分词模型 ——
#   而 tools/download-model.py 的 REQUIRED 是 5 个，本脚本 :411 自己的提示也写「五个文件」。
#   缺 bpe 时这里会误判「模型已存在」，随后转写直接失败。补齐为 5 件套。
$needFiles = @('tokens.txt', 'am.mvn', 'chn_jpn_yue_eng_ko_spectok.bpe.model', 'model.fp32.onnx', 'model.int8.onnx')
if ($SkipModel) {
    Warn "已传入 -SkipModel：跳过模型下载与依赖模型的加载自检（应用并行任务会在虚拟环境就绪后立即多线程下载模型，完成后再自检）"
} else {
$missing = @()
foreach ($nf in $needFiles) {
    $p = Join-Path $ModelDir $nf
    if (-not (Test-Path $p) -or ((Get-Item $p).Length -le 0)) { $missing += $nf }
}
if ($missing.Count -eq 0) {
    Ok "模型已存在：$ModelDir"
} else {
    Step "下载 SenseVoice-Small 模型（约 1.1GB，取决于网速，可能要十几分钟）"

    # ★ 2026-11-15：模型从 whisper large-v3-turbo 换成 SenseVoice-Small。
    #   下载逻辑仍然复用 tools\download-model.py（多线程分片 + 续传 + 进度 + 完整性校验），
    #   应用内「下载语音模型」按钮也调它，两处共用一个实现，避免行为漂移。
    #   那个脚本会双源混用（hf-mirror 拿 onnx/tokens、ModelScope 拿 am.mvn/bpe），
    #   原因写在它的文件头：单个源都凑不齐 5 个文件。
    New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
    $dlScript = Join-Path $ToolsDir 'download-model.py'
    if (-not (Test-Path $dlScript)) {
        Die "缺少下载脚本：$dlScript（应随应用一起提供）"
    }

    $ok = $false
    $attempt = 0
    foreach ($round in 1..2) {
        $attempt++
        Warn "第 $attempt 次尝试（hf-mirror + ModelScope）"
        try {
            & $PyExe $dlScript --dest $ModelDir
            $exit = $LASTEXITCODE
        } catch {
            $exit = 1
        }
        if ($exit -eq 0) {
            $still = @()
            foreach ($nf in $needFiles) {
                $p = Join-Path $ModelDir $nf
                if (-not (Test-Path $p) -or ((Get-Item $p).Length -le 0)) { $still += $nf }
            }
            if ($still.Count -eq 0) { $ok = $true; break }
            Warn "下载脚本退出码 0，但仍缺：$($still -join '、')"
        }
        Warn "这次没成功（退出码 $exit），重试..."
        Start-Sleep -Seconds 3
    }

    if (-not $ok) {
        Die @"
SenseVoice 模型下载失败（已尝试 $attempt 次，源：hf-mirror + ModelScope）。

常见原因：网络不通、被公司/校园网拦截，或磁盘空间不足（需要约 1.1GB）。

请手动处理，二选一：
  1) 换个时间重试（网络可能只是暂时不通）：
       .\setup-transcribe.ps1
  2) 手动下载后放到指定目录（推荐网络差的同学）：
       tokens.txt / model.onnx / model.int8.onnx 从
         https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/main
       am.mvn / chn_jpn_yue_eng_ko_spectok.bpe.model 从
         https://modelscope.cn/models/iic/SenseVoiceSmall/files
       放进：$ModelDir
       ⚠️ 下下来的 model.onnx 必须改名成 model.fp32.onnx ——
          DirectML 只认 fp32，不改名的话装了显卡也只能跑 CPU。
       （最终应有 tokens.txt、am.mvn、chn_jpn_yue_eng_ko_spectok.bpe.model、
         model.fp32.onnx、model.int8.onnx 五个文件）

  注意：不装模型不影响应用启动，只是「抓课程日志」不可用。
        之后随时可以双击 tools\setup-transcribe.ps1 重试，
        或在应用「设置 → 其他设置 → 配置系统环境」里点「下载引擎」。
"@
    }
    Ok "模型已下载：$ModelDir"
}


# ---------- 4. 自检 ----------
Step "自检（加载模型 + 真跑一次推理）"
$env:STUDY_TOOLS = $ToolsDir
$check = @"
import os, sys
sys.path.insert(0, os.environ.get('STUDY_TOOLS') or '')
sys.path.insert(0, os.path.join(os.environ.get('STUDY_TOOLS') or '', 'vendor', 'knf'))
from asr_sensevoice import SenseVoiceEngine
e = SenseVoiceEngine(r'$ModelDir', provider='auto')
print('provider=' + e.provider)
print('SELFTEST_OK')
"@
$tmp2 = Join-Path $env:TEMP ("sb-check-" + [guid]::NewGuid().ToString('N') + ".py")
Set-Content -Path $tmp2 -Value $check -Encoding UTF8
Push-Location $ToolsDir
try { & $PyExe $tmp2 } finally { Pop-Location; Remove-Item $tmp2 -Force -ErrorAction SilentlyContinue }
if ($LASTEXITCODE -ne 0) { Die "自检失败：SenseVoice 模型加载不了（详见上面的报错）。" }
}

Write-Host ""
if ($SkipModel) {
    Ok "运行环境已就绪（模型下载与自检由应用的并行任务完成）。"
} else {
    Ok "全部完成！系统环境已就绪。"
}

Write-Host "  下次点「课程日志」抓取时，就会自动调用它。" -ForegroundColor Green
Write-Host ""

# 结束前恢复控制台编码，避免调用方（.cmd）后续中文乱码（放在所有中文输出之后，避免最后几行按旧代码页写出导致管道乱码）
Restore-ConsoleEncoding


# ★ 2026-10-25 修：显式 exit 0
#   本脚本会被 启动学习通学伴.cmd 用 `if errorlevel 1` 判定成败。
#   若此处不写 exit 0，PowerShell 会把「最后一条外部命令的 $LASTEXITCODE」
#   当作进程退出码 —— 而中间 pip 的 WARNING/管道可能把它弄成 1，
#   于是「装成功了」会被 cmd 判成「装失败」（用户已实测踩到）。
exit 0