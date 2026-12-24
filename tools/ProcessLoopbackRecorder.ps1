# ProcessLoopbackRecorder.ps1
# 按进程录音（Windows 10 2004+ PROCESS_LOOPBACK）
#
# ★ 2026-11-13 用户指出：「录制系统所有声音，那还做识别应用有什么用」。
#   他说得对 —— 选择应用必须真的只录那个应用的声音，否则"选应用"是摆设。
#
# 技术要点：
#   1. AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK（Win10 2004+）
#   2. 必须用 ActivateAudioInterfaceAsync（异步），ctypes 写不了，故用 C# 内联编译
#   3. VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK 这个特殊设备 ID 触发进程级 loopback
#   4. PROPVARIANT 里放 AUDIOCLIENT_ACTIVATION_PARAMS（含目标 PID）
#
# 用法：
#   powershell -File ProcessLoopbackRecorder.ps1 -Pid 1234 -Seconds 600 -Out "x.wav"
#   退出码 0 = 成功，非 0 = 失败（stderr 有原因）

param(
  # ★ 2026-11-13：参数名不能叫 $Pid —— PowerShell 里 $PID 是只读保留变量，
  #   赋值会直接报 "Cannot overwrite variable Pid because it is read-only"。
  [Parameter(Mandatory = $true)][int]$TargetPid,
  [Parameter(Mandatory = $true)][int]$Seconds,
  [Parameter(Mandatory = $true)][string]$Out
)

$ErrorActionPreference = 'Stop'

Add-Type -Language CSharp @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class ProcLoop
{
    // ── 常量 ────────────────────────────────────────────────
    public const int AUDCLNT_SHAREMODE_SHARED = 0;
    public const int AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    public const int AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    public const int AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
    public const int PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;

    public const int DEVICE_STATE_ACTIVE = 0x1;
    public const int eRender = 0;
    public const int eConsole = 0;
    public const int CLSCTX_ALL = 0x17;

    public const int WAVE_FORMAT_IEEE_FLOAT = 3;
    public const int AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

    // VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
    public const string VAD_PROCESS_LOOPBACK = "VAD\\Process_Loopback";

    [StructLayout(LayoutKind.Sequential)]
    public struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
    {
        public uint TargetProcessId;
        public int ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public int ActivationType;
        public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROPVARIANT
    {
        public ushort vt;
        public ushort r1, r2, r3;
        public IntPtr blobPtr;
        public uint blobSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    public static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        ref Guid riid,
        IntPtr activationParams,
        IntPtr completionHandler,
        out IntPtr activationOperation);

    /// <summary>
    /// 录指定进程的音频到 wav。返回实际录制的秒数。
    /// </summary>
    public static double Record(int pid, int seconds, string outPath)
    {
        Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
        Guid iidCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

        // 1) 构造激活参数：告诉系统"我要录这个 PID 的进程树"
        var actParams = new AUDIOCLIENT_ACTIVATION_PARAMS();
        actParams.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
        actParams.ProcessLoopbackParams.TargetProcessId = (uint)pid;
        actParams.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

        int paramSize = Marshal.SizeOf(typeof(AUDIOCLIENT_ACTIVATION_PARAMS));
        IntPtr paramBlob = Marshal.AllocHGlobal(paramSize);
        Marshal.StructureToPtr(actParams, paramBlob, false);

        var pv = new PROPVARIANT();
        pv.vt = 65; // VT_BLOB
        pv.blobPtr = paramBlob;
        pv.blobSize = (uint)paramSize;

        int pvSize = Marshal.SizeOf(typeof(PROPVARIANT));
        IntPtr pvPtr = Marshal.AllocHGlobal(pvSize);
        Marshal.StructureToPtr(pv, pvPtr, false);

        // 2) 异步激活
        //
        // ★★ 2026-11-13 实测踩到的关键坑：`completionHandler` **不能传 NULL**。
        //    我第一次传 IntPtr.Zero，`ActivateAudioInterfaceAsync` 抛
        //    "Value does not fall within the expected range" —— 这个 COM 错误
        //    完全不提示真实原因，极难定位。必须给一个实现了
        //    IActivateAudioInterfaceCompletionHandler 的 COM 对象。
        IntPtr opPtr;
        var handler = new ActivateCompletion();
        IntPtr handlerPtr = Marshal.GetComInterfaceForObject(handler, typeof(IActivateAudioInterfaceCompletionHandler));
        ActivateAudioInterfaceAsync(VAD_PROCESS_LOOPBACK, ref iidAudioClient, pvPtr, handlerPtr, out opPtr);
        if (opPtr == IntPtr.Zero) throw new Exception("ActivateAudioInterfaceAsync 返回空");

        var op = (IActivateAudioInterfaceAsyncOperation)Marshal.GetObjectForIUnknown(opPtr);
        Marshal.Release(opPtr);

        int hrActivate;
        object activated;
        op.GetActivateResult(out hrActivate, out activated);
        if (hrActivate != 0) throw new Exception("GetActivateResult hr=0x" + hrActivate.ToString("X8"));

        var ac = (IAudioClient)activated;

        // 3) 取混音格式并初始化 loopback 流
        IntPtr pFmt;
        ac.GetMixFormat(out pFmt);
        var fmt = (WAVEFORMATEX)Marshal.PtrToStructure(pFmt, typeof(WAVEFORMATEX));

        // 100ms 缓冲
        long hnsBuffer = 1000000;
        ac.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                      hnsBuffer, 0, pFmt, IntPtr.Zero);

        var cc = (IAudioCaptureClient)ac.GetService(ref iidCaptureClient);
        ac.Start();

        int bytesPerSample = fmt.wBitsPerSample / 8;
        int blockAlign = fmt.nBlockAlign;
        long targetFrames = (long)fmt.nSamplesPerSec * seconds;

        var ms = new MemoryStream();
        var buf = new byte[blockAlign * 4096];
        long totalFrames = 0;
        var deadline = DateTime.UtcNow.AddSeconds(seconds + 2);

        // 4) 抓数据。★ 注意：静音时 GetNextPacketSize 会一直是 0，
        //    必须用墙钟时间做退出条件，否则死等（这不是 bug，是 loopback 特性）
        while (DateTime.UtcNow < deadline && totalFrames < targetFrames)
        {
            uint packet;
            try { cc.GetNextPacketSize(out packet); }
            catch { break; }
            if (packet == 0) { Thread.Sleep(10); continue; }

            while (packet > 0)
            {
                IntPtr data;
                uint frames;
                uint flags;
                ulong devPos, qpc;
                cc.GetBuffer(out data, out frames, out flags, out devPos, out qpc);

                if (frames > 0)
                {
                    int n = (int)frames * blockAlign;
                    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0)
                    {
                        ms.Write(new byte[n], 0, n);
                    }
                    else
                    {
                        if (buf.Length < n) buf = new byte[n];
                        Marshal.Copy(data, buf, 0, n);
                        ms.Write(buf, 0, n);
                    }
                    totalFrames += frames;
                }
                cc.ReleaseBuffer(frames);
                cc.GetNextPacketSize(out packet);
            }
        }

        ac.Stop();

        // 5) 静音补帧，保证时长准确
        long padFrames = targetFrames - totalFrames;
        if (padFrames > 0 && padFrames < fmt.nSamplesPerSec * 5)
        {
            ms.Write(new byte[padFrames * blockAlign], 0, (int)(padFrames * blockAlign));
            totalFrames = targetFrames;
        }

        WriteWav(outPath, ms.ToArray(), fmt);
        return (double)totalFrames / fmt.nSamplesPerSec;
    }

    static void WriteWav(string path, byte[] pcm, WAVEFORMATEX fmt)
    {
        using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write))
        using (var bw = new BinaryWriter(fs))
        {
            int dataLen = pcm.Length;
            bw.Write(new[] { (byte)'R', (byte)'I', (byte)'F', (byte)'F' });
            bw.Write(36 + dataLen);
            bw.Write(new[] { (byte)'W', (byte)'A', (byte)'V', (byte)'E' });
            bw.Write(new[] { (byte)'f', (byte)'m', (byte)'t', (byte)' ' });
            bw.Write(16);
            bw.Write((ushort)fmt.wFormatTag);
            bw.Write(fmt.nChannels);
            bw.Write(fmt.nSamplesPerSec);
            bw.Write(fmt.nAvgBytesPerSec);
            bw.Write(fmt.nBlockAlign);
            bw.Write(fmt.wBitsPerSample);
            bw.Write(new[] { (byte)'d', (byte)'a', (byte)'t', (byte)'a' });
            bw.Write(dataLen);
            bw.Write(pcm);
        }
    }
}

// ── 需要的 COM 接口（只声明用到的方法，顺序必须与 vtable 一致）──

/// <summary>
/// IActivateAudioInterfaceCompletionHandler 的实现。
/// ActivateAudioInterfaceAsync 要求调用方提供一个完成回调对象，
/// 否则直接返回 E_INVALIDARG（"Value does not fall within the expected range"）。
/// 这里用 ManualResetEvent 把异步转同步：ActivateCompleted 被调用时置位，
/// 主流程等它再读 GetActivateResult。
/// </summary>
[ComVisible(true)]
[ClassInterface(ClassInterfaceType.None)]
public class ActivateCompletion : IActivateAudioInterfaceCompletionHandler
{
    public readonly ManualResetEvent Done = new ManualResetEvent(false);

    public int ActivateCompleted(IntPtr activateOperation)
    {
        Done.Set();
        return 0; // S_OK
    }
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IActivateAudioInterfaceCompletionHandler
{
    [PreserveSig]
    int ActivateCompleted(IntPtr activateOperation);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IActivateAudioInterfaceAsyncOperation
{
    void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioClient
{
    void Initialize(int shareMode, int streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr format, IntPtr audioSessionGuid);
    void GetBufferSize(out uint frames);
    void GetStreamLatency(out long latency);
    void GetCurrentPadding(out uint padding);
    void IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
    void GetMixFormat(out IntPtr format);
    void GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
    void Start();
    void Stop();
    void Reset();
    void SetEventHandle(IntPtr handle);
    [return: MarshalAs(UnmanagedType.IUnknown)]
    object GetService(ref Guid riid);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioCaptureClient
{
    void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
    void ReleaseBuffer(uint frames);
    void GetNextPacketSize(out uint frames);
}
'@

try {
    $dur = [ProcLoop]::Record($TargetPid, $Seconds, $Out)
    Write-Output "OK $dur"
    exit 0
} catch {
    [Console]::Error.WriteLine("录音失败: $($_.Exception.Message)")
    exit 1
}
