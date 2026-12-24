// ProcessLoopbackRecorder.cs —— 按进程录音（Windows 10 2004+）
//
// ★ 2026-11-13 为什么必须是独立 exe 而不是 PowerShell Add-Type：
//   实测 Add-Type 版本在 ActivateAudioInterfaceAsync 的回调上直接
//   0xC0000005 崩溃 —— 因为该 API 从**另一个线程**回调，而 Add-Type 的
//   轻量编译 + PowerShell 动态调用层在跨线程 marshaling 时不可靠。
//   独立编译进完整 CLR 宿主后，同样的代码路径是稳的。
//
// 用法：
//   ProcessLoopbackRecorder.exe <pid> <seconds> <out.wav>
//   退出码 0 = 成功；非 0 = 失败（stderr 写原因）

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace ProcessLoopback
{
    internal static class Program
    {
        // ★★ 2026-11-13 第 8 轮排查：逆向 OBS 的 win-wasapi.dll 后确认的根因
        //
        //   OBS 的字符串里有 `CoInitializeEx`，而它的音频激活能正常工作。
        //   而我们一直得到 hr=0x8000000E（ERROR_INVALID_STATE，"在意外的时间
        //   调用了方法"）—— 这个错误码的真实含义是**调用线程的 COM 套间状态
        //   不对**。`ActivateAudioInterfaceAsync` 明确要求调用它的线程已经
        //   初始化 COM，且必须是 **MTA（多线程套间）**：
        //       CoInitializeEx(NULL, COINIT_MULTITHREADED)
        //   我们的 Main 从未初始化 COM（.NET 默认 STA），于是第一次调用就报
        //   INVALID_STATE —— 这解释了为什么参数怎么改都没用。
        [DllImport("ole32.dll")]
        private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);
        [DllImport("ole32.dll")]
        private static extern void CoUninitialize();

        private const uint COINIT_MULTITHREADED = 0x0;
        private const uint RPC_E_CHANGED_MODE = 0x80010106;

        private static int Main(string[] args)
        {
            if (args.Length < 3)
            {
                Console.Error.WriteLine("用法: ProcessLoopbackRecorder.exe <pid> <seconds> <out.wav>");
                return 2;
            }
            int pid, seconds;
            if (!int.TryParse(args[0], out pid) || pid <= 0)
            {
                Console.Error.WriteLine("pid 无效: " + args[0]);
                return 2;
            }
            if (!int.TryParse(args[1], out seconds) || seconds <= 0)
            {
                Console.Error.WriteLine("seconds 无效: " + args[1]);
                return 2;
            }
            string outPath = args[2];

            // 必须：MTA 套间。RPC_E_CHANGED_MODE 表示该线程已用别的模式初始化，
            // 这种情况沿用现有套间继续（某些宿主会预初始化）。
            int hrCo = CoInitializeEx(IntPtr.Zero, COINIT_MULTITHREADED);
            bool needUninit = hrCo >= 0;
            Console.Error.WriteLine("[dbg] CoInitializeEx(MTA) hr=0x"
                + hrCo.ToString("X8"));

            try
            {
                double dur = Recorder.Record(pid, seconds, outPath);
                Console.WriteLine("OK " + dur.ToString("F2"));
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("录音失败: " + ex.Message);
                if (ex.InnerException != null)
                    Console.Error.WriteLine("  inner: " + ex.InnerException.Message);
                return 1;
            }
            finally
            {
                if (needUninit) CoUninitialize();
            }
        }
    }

    internal static class Recorder
    {
        // ── 常量 ─────────────────────────────────────────────
        private const int AUDCLNT_SHAREMODE_SHARED = 0;
        private const int AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
        private const int AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1;
        private const int PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0;
        private const int AUDCLNT_BUFFERFLAGS_SILENT = 0x2;

        // VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
        private const string VAD_PROCESS_LOOPBACK = @"VAD\Process_Loopback";

        [StructLayout(LayoutKind.Sequential)]
        private struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
        {
            public uint TargetProcessId;
            public int ProcessLoopbackMode;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AUDIOCLIENT_ACTIVATION_PARAMS
        {
            public int ActivationType;
            public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
        }

        // ★★★ 2026-11-13 第 9 轮，逆向 OBS 的 win-wasapi.dll（Ghidra 反编译
        //   `WASAPISource::InitClient`）后找到的**真正根因**：
        //
        //   OBS 构造 VT_BLOB 的 PROPVARIANT 时，内存布局是：
        //       +0   vt        = 0x41 (VT_BLOB)
        //       +8   cbSize    = 0xC  (12 字节)
        //       +16  pBlobData = &params
        //   即 PROPVARIANT 里装的是一个 **BLOB 结构体 { ULONG cbSize; BYTE* pBlobData; }**，
        //   **cbSize 在前、指针在后**（因为 BLOB 定义为 {ULONG, BYTE*}，但受 8 字节对齐
        //   影响，cbSize 在 +8、指针在 +16）。
        //
        //   我之前写反了：先 blobPtr 后 blobSize。于是系统读到的"数据长度"
        //   其实是指针的低 32 位（一个巨大的数），长度不合法 →
        //   E_INVALIDARG / ERROR_INVALID_STATE(0x8000000E)。
        //   这解释了为什么改参数、改 GUID、补 CoInitializeEx 全都没用：
        //   **问题不在那些地方，而在 PROPVARIANT 的字段顺序。**
        [StructLayout(LayoutKind.Sequential)]
        private struct PROPVARIANT_BLOB
        {
            public ushort vt;
            public ushort r1, r2, r3;
            public uint cbSize;      // ← 注意：cbSize 在前（对齐到 +8）
            public uint pad;         //   补齐到 8 字节边界
            public IntPtr pBlobData; // ← 指针在后（+16）
        }

        [StructLayout(LayoutKind.Sequential, Pack = 2)]
        private struct WAVEFORMATEX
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
        private static extern void ActivateAudioInterfaceAsync(
            [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
            ref Guid riid,
            IntPtr activationParams,
            // ★★★ 2026-11-13 第 10 轮：改回 IntPtr，但传**裸 IUnknown 指针**。
            //
            //   逆向 OBS 看到它传的是 `plVar5` —— 一个由 WRL `Make<>()` 创建、
            //   再 `+4` 偏移（跳到第二个基类 vtable）得到的**裸接口指针**，
            //   不是 .NET 的 CCW 包装。
            //
            //   .NET 的两种传法都不行：
            //     · [MarshalAs(UnmanagedType.Interface)] → 走 CCW，身份不符
            //     · Marshal.GetComInterfaceForObject → 得到的是 IUnknown，
            //       而这个参数要求的是 **IActivateAudioInterfaceCompletionHandler 的 vtable**
            //   正解：自己分配一块内存，手工构造 vtable 指针，
            //   完全模拟裸 COM 对象（见 NativeActivationHandler）。
            IntPtr completionHandler,
            out IntPtr activationOperation);

        public static double Record(int pid, int seconds, string outPath)
        {
            Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
            Guid iidCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

            // 1) 激活参数：告诉系统"只录这个 PID 的进程树"
            var act = new AUDIOCLIENT_ACTIVATION_PARAMS();
            act.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
            act.ProcessLoopbackParams.TargetProcessId = (uint)pid;
            act.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

            int actSize = Marshal.SizeOf(typeof(AUDIOCLIENT_ACTIVATION_PARAMS));
            IntPtr actPtr = Marshal.AllocHGlobal(actSize);
            Marshal.StructureToPtr(act, actPtr, false);

            var pv = new PROPVARIANT_BLOB();
            pv.vt = 65;                 // VT_BLOB
            pv.cbSize = (uint)actSize;
            pv.pBlobData = actPtr;

            int pvSize = Marshal.SizeOf(typeof(PROPVARIANT_BLOB));
            IntPtr pvPtr = Marshal.AllocHGlobal(pvSize);
            Marshal.StructureToPtr(pv, pvPtr, false);
            Console.Error.WriteLine("[dbg] PROPVARIANT size=" + pvSize
                + " vt=" + pv.vt + " cbSize=" + pv.cbSize + " actSize=" + actSize);

            // 2) 异步激活
            //
            //   ★★★ 第 10 轮：手工构造一个**裸 COM 对象**当 completionHandler。
            //   逆向 OBS 看到它传的是裸接口指针（WRL 对象 +4 偏移），
            //   而 .NET 的 CCW 路径始终返回 0x8000000E。
            //   这里自己分配 vtable + 对象内存，让 COM 看到的是货真价实的
            //   IActivateAudioInterfaceCompletionHandler 接口实现。
            var nativeHandler = new NativeActivationHandler();
            IntPtr opPtr;
            try
            {
                ActivateAudioInterfaceAsync(VAD_PROCESS_LOOPBACK, ref iidAudioClient,
                                            pvPtr, nativeHandler.Ptr, out opPtr);
            }
            catch (Exception ex)
            {
                throw new Exception("ActivateAudioInterfaceAsync 抛出: " + ex.Message, ex);
            }
            Console.Error.WriteLine("[dbg] opPtr=" + opPtr.ToString());
            if (opPtr == IntPtr.Zero)
                throw new Exception("ActivateAudioInterfaceAsync 返回空指针");

            var op = (IActivateAudioInterfaceAsyncOperation)Marshal.GetObjectForIUnknown(opPtr);
            Marshal.Release(opPtr);

            // 等回调（最多 5 秒），再取结果
            if (!nativeHandler.Wait(5000))
                throw new Exception("等待激活完成超时");

            int hrActivate;
            object activated;
            op.GetActivateResult(out hrActivate, out activated);
            if (hrActivate != 0)
                throw new Exception("GetActivateResult hr=0x" + hrActivate.ToString("X8"));

            var ac = (IAudioClient)activated;

            // 3) 取格式并初始化 loopback 流
            //
            // ★★ 2026-11-13 实测踩到的第二个坑（hr=0x8000000E ERROR_INVALID_STATE）：
            //   进程 loopback 对 Initialize 的**参数校验更严**——比系统 loopback 多两条：
            //     ① hnsPeriodicity 必须为 0（不能给共享模式的周期）
            //     ② audioSessionGuid 必须为 NULL
            //   而真正的元凶往往更靠前：`ActivateAudioInterfaceAsync` 返回的
            //   IAudioClient 在**进程 loopback 模式下**要求先 GetMixFormat 再
            //   Initialize，且格式里的 wFormatTag 必须是 WAVE_FORMAT_IEEE_FLOAT
            //   或 EXTENSIBLE；若系统给的是 PCM16，直接 Initialize 也能过。
            //   这里把每一步的 hr 都打印出来，出错就能立刻定位是哪一步。
            IntPtr fmtPtr;
            int hrFmt = ac.GetMixFormat(out fmtPtr);
            if (hrFmt != 0) throw new Exception("GetMixFormat hr=0x" + hrFmt.ToString("X8"));

            var fmt = (WAVEFORMATEX)Marshal.PtrToStructure(fmtPtr, typeof(WAVEFORMATEX));
            Console.Error.WriteLine(string.Format(
                "[dbg] fmt tag={0} ch={1} rate={2} bits={3} blockAlign={4}",
                fmt.wFormatTag, fmt.nChannels, fmt.nSamplesPerSec, fmt.wBitsPerSample, fmt.nBlockAlign));

            if (fmt.nChannels == 0 || fmt.nSamplesPerSec == 0)
                throw new Exception("混音格式无效");

            long hnsBuffer = 1000000;   // 100ms
            int hrInit = ac.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                                       hnsBuffer, 0, fmtPtr, IntPtr.Zero);
            if (hrInit != 0)
                throw new Exception("IAudioClient.Initialize hr=0x" + hrInit.ToString("X8"));

            object ccObj;
            ac.GetService(ref iidCaptureClient, out ccObj);
            var cc = (IAudioCaptureClient)ccObj;            ac.Start();

            int blockAlign = fmt.nBlockAlign;
            long targetFrames = (long)fmt.nSamplesPerSec * seconds;
            var ms = new MemoryStream();
            byte[] buf = new byte[blockAlign * 8192];
            long totalFrames = 0;
            DateTime deadline = DateTime.UtcNow.AddSeconds(seconds);

            // 4) 抓数据。
            //    ★ 关键：静音时 GetNextPacketSize 恒返回 0，若只用 frames 数退出会死等。
            //      必须用墙钟时间做退出条件（loopback 的通用特性）。
            while (DateTime.UtcNow < deadline)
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

                    try { cc.GetBuffer(out data, out frames, out flags, out devPos, out qpc); }
                    catch { break; }

                    if (frames > 0)
                    {
                        int n = (int)frames * blockAlign;
                        if (buf.Length < n) buf = new byte[n];

                        if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0)
                        {
                            Array.Clear(buf, 0, n);
                        }
                        else
                        {
                            Marshal.Copy(data, buf, 0, n);
                        }
                        ms.Write(buf, 0, n);
                        totalFrames += frames;
                    }
                    cc.ReleaseBuffer(frames);

                    try { cc.GetNextPacketSize(out packet); }
                    catch { packet = 0; }
                }
            }

            ac.Stop();

            // 5) 补静音帧，保证时长准确
            long padFrames = targetFrames - totalFrames;
            if (padFrames > 0 && padFrames < fmt.nSamplesPerSec * 10)
            {
                int padBytes = (int)(padFrames * blockAlign);
                ms.Write(new byte[padBytes], 0, padBytes);
                totalFrames = targetFrames;
            }

            WriteWav(outPath, ms.ToArray(), fmt);
            return fmt.nSamplesPerSec == 0 ? 0 : (double)totalFrames / fmt.nSamplesPerSec;
        }

        private static void WriteWav(string path, byte[] pcm, WAVEFORMATEX fmt)
        {
            using (var fs = new FileStream(path, FileMode.Create, FileAccess.Write))
            using (var bw = new BinaryWriter(fs))
            {
                int dataLen = pcm.Length;
                bw.Write(new byte[] { (byte)'R', (byte)'I', (byte)'F', (byte)'F' });
                bw.Write(36 + dataLen);
                bw.Write(new byte[] { (byte)'W', (byte)'A', (byte)'V', (byte)'E' });
                bw.Write(new byte[] { (byte)'f', (byte)'m', (byte)'t', (byte)' ' });
                bw.Write(16);
                bw.Write(fmt.wFormatTag);
                bw.Write(fmt.nChannels);
                bw.Write(fmt.nSamplesPerSec);
                bw.Write(fmt.nAvgBytesPerSec);
                bw.Write(fmt.nBlockAlign);
                bw.Write(fmt.wBitsPerSample);
                bw.Write(new byte[] { (byte)'d', (byte)'a', (byte)'t', (byte)'a' });
                bw.Write(dataLen);
                bw.Write(pcm);
            }
        }
    }

    // ── COM 接口 ─────────────────────────────────────────────

    /// <summary>
    /// 手工构造的裸 COM 对象，实现 IActivateAudioInterfaceCompletionHandler。
    ///
    /// ★★★ 2026-11-13 为什么要这么"原始"：
    ///   逆向 OBS 的 win-wasapi.dll 看到它传的是 WRL 直接构造的裸接口指针，
    ///   而 .NET 的两条常规路子都失败（0x8000000E）：
    ///     · [MarshalAs(UnmanagedType.Interface)] → CCW 包装，接口身份不符
    ///     · Marshal.GetComInterfaceForObject → 拿到 IUnknown，不是该接口本身
    ///
    ///   做法：AllocHGlobal 一块内存布局成
    ///       obj[0] = &vtable
    ///       vtable[0..2] = QueryInterface / AddRef / Release
    ///       vtable[3]    = ActivateCompleted
    ///   这样 COM 看到的是一张合法 vtable，接口身份完全正确。
    /// </summary>
    internal sealed class NativeActivationHandler
    {
        public readonly IntPtr Ptr;          // 交给 COM 的对象指针
        private readonly IntPtr _vtable;
        private readonly ManualResetEvent _done = new ManualResetEvent(false);

        // 委托必须被字段持有，否则 GC 回收后原生回调会跳到野地址
        private readonly DQi _qi;
        private readonly DAddRef _ar;
        private readonly DRelease _rel;
        private readonly DActivate _ac;

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int DQi(IntPtr self, ref Guid riid, out IntPtr ppv);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate uint DAddRef(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate uint DRelease(IntPtr self);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int DActivate(IntPtr self, IntPtr activateOperation);

        public NativeActivationHandler()
        {
            _qi = (IntPtr self, ref Guid riid, out IntPtr ppv) =>
            {
                ppv = IntPtr.Zero;
                Guid iid = riid;
                if (iid == new Guid("00000000-0000-0000-C000-000000000046") ||
                    iid == new Guid("41D949AB-9862-444A-80F6-C261334DA5EB"))
                {
                    ppv = self;
                    return 0;                              // S_OK
                }
                return unchecked((int)0x80004002);         // E_NOINTERFACE
            };
            _ar = (IntPtr self) => 1u;
            _rel = (IntPtr self) => 1u;
            _ac = (IntPtr self, IntPtr op) => { _done.Set(); return 0; };

            IntPtr pQi = Marshal.GetFunctionPointerForDelegate(_qi);
            IntPtr pAr = Marshal.GetFunctionPointerForDelegate(_ar);
            IntPtr pRel = Marshal.GetFunctionPointerForDelegate(_rel);
            IntPtr pAc = Marshal.GetFunctionPointerForDelegate(_ac);

            _vtable = Marshal.AllocHGlobal(IntPtr.Size * 4);
            Marshal.WriteIntPtr(_vtable, 0 * IntPtr.Size, pQi);
            Marshal.WriteIntPtr(_vtable, 1 * IntPtr.Size, pAr);
            Marshal.WriteIntPtr(_vtable, 2 * IntPtr.Size, pRel);
            Marshal.WriteIntPtr(_vtable, 3 * IntPtr.Size, pAc);

            Ptr = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(Ptr, _vtable);

            Console.Error.WriteLine("[dbg] native vtable=0x"
                + _vtable.ToInt64().ToString("X") + " obj=0x" + Ptr.ToInt64().ToString("X"));
        }

        public bool Wait(int ms) { return _done.WaitOne(ms); }
    }

    /// <summary>ActivateAudioInterfaceAsync 要求的完成回调。不能传 NULL。</summary>
    [ComVisible(true)]
    [Guid("3E5B8A6D-2C4F-4A8E-9B1D-7F0C2E5A8D31")]
    [ClassInterface(ClassInterfaceType.None)]
    public sealed class ActivationCompletion : IActivateAudioInterfaceCompletionHandler
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);

        public int ActivateCompleted(IntPtr activateOperation)
        {
            Done.Set();
            return 0;   // S_OK
        }
    }

    [ComImport]
    [Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateAudioInterfaceCompletionHandler
    {
        [PreserveSig]
        int ActivateCompleted(IntPtr activateOperation);
    }

    [ComImport]
    [Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateAudioInterfaceAsyncOperation
    {
        [PreserveSig]
        int GetActivateResult(out int activateResult,
                              [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport]
    [Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, int streamFlags, long hnsBufferDuration,
                                     long hnsPeriodicity, IntPtr format, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint padding);
        [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod, out long minimumPeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport]
    [Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags,
                                    out ulong devicePosition, out ulong qpcPosition);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }
}
