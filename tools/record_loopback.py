# -*- coding: utf-8 -*-
"""
WASAPI Loopback 录音原型（零第三方依赖，仅用 Python 标准库 ctypes）

为什么要自己写：项目 pyenv 里没有 sounddevice / soundcard / pyaudio，
而沙箱不允许 pip 安装（临时目录权限被拒）。但系统自带的 WASAPI 完全能用
ctypes 直接调 —— 不引入任何依赖，也不用编译。

原理（WASAPI loopback 的核心）：
  1. 创建 IMMDeviceEnumerator
  2. 取**默认渲染设备**（扬声器）
  3. Activate IAudioClient
  4. Initialize 时把 ShareMode 设为 Shared、并指定 **AUDCLNT_STREAMFLAGS_LOOPBACK**
     （关键：这是"录系统正在播放的声音"的开关，
       它让渲染端点也能提供"输入"流 —— 不需要任何虚拟声卡）
  5. GetService(IAudioCaptureClient) → 循环 GetBuffer/ReleaseBuffer
  6. 把 32 位浮点采样写成 WAV

局限（如实记录）：
  · 录的是**整个默认输出设备**的混音（系统声音）
  · **不能按应用单独录** —— 按进程分离需要 AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
    （Win10 2004+）且要构造 PROCESS_LOOPBACK 参数结构，复杂度高一个量级；
    当前先满足"录制系统音频"，按应用选择在 UI 上标注为后续能力。
"""
import ctypes
from ctypes import wintypes, POINTER, byref, c_void_p, c_uint32, c_uint64, c_float
import os
import signal
import json
import struct
import sys
import time

# ── COM 基础 ────────────────────────────────────────────────────────────
ole32 = ctypes.WinDLL('ole32')
ole32.CoInitialize(None)

CLSCTX_ALL = 0x17
eRender = 0
eConsole = 0
AUDCLNT_SHAREMODE_SHARED = 0
AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
WAVE_FORMAT_IEEE_FLOAT = 0x0003
WAVE_FORMAT_EXTENSIBLE = 0xFFFE
KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = '{00000003-0000-0010-8000-00aa00389b71}'
AUDCLNT_BUFFERFLAGS_SILENT = 0x2


class GUID(ctypes.Structure):
    _fields_ = [('Data1', c_uint32), ('Data2', wintypes.WORD),
                ('Data3', wintypes.WORD), ('Data4', ctypes.c_ubyte * 8)]

    def __init__(self, s=None):
        super().__init__()
        if s:
            # 解析 '{00000003-0000-0010-8000-00aa00389b71}' 这种形式
            import uuid
            u = uuid.UUID(s.strip('{}'))
            self.Data1 = u.time_low
            self.Data2 = u.time_mid
            self.Data3 = u.time_hi_version
            self.Data4 = (ctypes.c_ubyte * 8)(*u.bytes[8:])


class WAVEFORMATEX(ctypes.Structure):
    _pack_ = 2
    _fields_ = [
        ('wFormatTag', wintypes.WORD), ('nChannels', wintypes.WORD),
        ('nSamplesPerSec', wintypes.DWORD), ('nAvgBytesPerSec', wintypes.DWORD),
        ('nBlockAlign', wintypes.WORD), ('wBitsPerSample', wintypes.WORD),
        ('cbSize', wintypes.WORD),
    ]


class WAVEFORMATEXTENSIBLE(ctypes.Structure):
    _pack_ = 2
    _fields_ = [
        ('Format', WAVEFORMATEX), ('Samples', wintypes.WORD),
        ('dwChannelMask', wintypes.DWORD), ('SubFormat', GUID),
    ]


def _method(ptr, index, restype, *argtypes):
    """从 COM 接口指针取第 index 个方法"""
    vtbl = ctypes.cast(ptr, POINTER(POINTER(c_void_p))).contents
    fn = ctypes.WINFUNCTYPE(restype, *argtypes)(vtbl[index])
    return fn


class IAudioClient:
    # 方法序号（IUnknown 占 0/1/2）
    GET_MIX_FORMAT = 8
    GET_BUFFER_SIZE = 5
    INITIALIZE = 3
    GET_SERVICE = 14
    START = 10
    STOP = 11

    def __init__(self, ptr):
        self.p = ptr

    def GetMixFormat(self):
        fmt = c_void_p()
        hr = _method(self.p, self.GET_MIX_FORMAT, ctypes.HRESULT, c_void_p, POINTER(c_void_p))(self.p, byref(fmt))
        if hr != 0:
            raise OSError(f'GetMixFormat hr={hr}')
        return fmt.value

    def GetBufferSize(self):
        n = c_uint32()
        hr = _method(self.p, self.GET_BUFFER_SIZE, ctypes.HRESULT, c_void_p, POINTER(c_uint32))(self.p, byref(n))
        if hr != 0:
            raise OSError(f'GetBufferSize hr={hr}')
        return n.value

    def Initialize(self, share, flags, hns_buffer, hns_period, fmt_ptr, session_id):
        hr = _method(self.p, self.INITIALIZE, ctypes.HRESULT, c_void_p, ctypes.c_int,
                     wintypes.DWORD, c_uint64, c_uint64, c_void_p, c_void_p)(
            self.p, share, flags, hns_buffer, hns_period, fmt_ptr, session_id)
        if hr != 0:
            raise OSError(f'Initialize hr=0x{hr & 0xFFFFFFFF:08X}')

    def GetService(self, iid):
        svc = c_void_p()
        hr = _method(self.p, self.GET_SERVICE, ctypes.HRESULT, c_void_p, POINTER(GUID), POINTER(c_void_p))(
            self.p, byref(iid), byref(svc))
        if hr != 0:
            raise OSError(f'GetService hr=0x{hr & 0xFFFFFFFF:08X}')
        return svc.value

    def Start(self):
        hr = _method(self.p, self.START, ctypes.HRESULT, c_void_p)(self.p)
        if hr != 0:
            raise OSError(f'Start hr=0x{hr & 0xFFFFFFFF:08X}')

    def Stop(self):
        _method(self.p, self.STOP, ctypes.HRESULT, c_void_p)(self.p)


class IAudioCaptureClient:
    GET_BUFFER = 3
    RELEASE_BUFFER = 4
    GET_NEXT_PACKET_SIZE = 5

    def __init__(self, ptr):
        self.p = ptr

    def GetBuffer(self):
        data = c_void_p()
        frames = c_uint32()
        flags = wintypes.DWORD()
        devpos = c_uint64()
        qpc = c_uint64()
        hr = _method(self.p, self.GET_BUFFER, ctypes.HRESULT, c_void_p,
                     POINTER(c_void_p), POINTER(c_uint32), POINTER(wintypes.DWORD),
                     POINTER(c_uint64), POINTER(c_uint64))(
            self.p, byref(data), byref(frames), byref(flags), byref(devpos), byref(qpc))
        if hr != 0:
            raise OSError(f'GetBuffer hr=0x{hr & 0xFFFFFFFF:08X}')
        return data.value, frames.value, flags.value

    def ReleaseBuffer(self, frames):
        _method(self.p, self.RELEASE_BUFFER, ctypes.HRESULT, c_void_p, c_uint32)(self.p, frames)

    def GetNextPacketSize(self):
        n = c_uint32()
        _method(self.p, self.GET_NEXT_PACKET_SIZE, ctypes.HRESULT, c_void_p, POINTER(c_uint32))(self.p, byref(n))
        return n.value


def _get_default_render_device():
    """拿默认渲染设备（扬声器）的 IMMDevice 指针"""
    clsid_mmdevice = GUID('{BCDE0395-E52F-467C-8E3D-C4579291692E}')  # MMDeviceEnumerator
    iid_mmdevice_enum = GUID('{A95664D2-9614-4F35-A746-DE8DB63617E6}')  # IMMDeviceEnumerator
    enumerator = c_void_p()
    hr = ole32.CoCreateInstance(byref(clsid_mmdevice), None, CLSCTX_ALL,
                                byref(iid_mmdevice_enum), byref(enumerator))
    if hr != 0:
        raise OSError(f'CoCreateInstance hr=0x{hr & 0xFFFFFFFF:08X}')
    dev = c_void_p()
    # IMMDeviceEnumerator::GetDefaultAudioEndpoint(dwFlow, dwRole, ppEndpoint) = index 4
    hr = _method(enumerator, 4, ctypes.HRESULT, c_void_p, ctypes.c_int, ctypes.c_int, POINTER(c_void_p))(
        enumerator, eRender, eConsole, byref(dev))
    if hr != 0:
        raise OSError(f'GetDefaultAudioEndpoint hr=0x{hr & 0xFFFFFFFF:08X}')
    return dev.value


def _activate_audio_client(dev):
    iid_audioclient = GUID('{1CB9AD4C-DBFA-4c32-B178-C2F568A703B2}')
    client = c_void_p()
    # IMMDevice::Activate(iid, clsctx, params, ppInterface) = index 3
    hr = _method(dev, 3, ctypes.HRESULT, c_void_p, POINTER(GUID),
                 wintypes.DWORD, c_void_p, POINTER(c_void_p))(
        dev, byref(iid_audioclient), CLSCTX_ALL, None, byref(client))
    if hr != 0:
        raise OSError(f'Activate hr=0x{hr & 0xFFFFFFFF:08X}')
    return IAudioClient(client.value)


def _parse_format(fmt_ptr):
    """解析 WAVEFORMATEX/EXTENSIBLE，返回 (channels, rate, bits, is_float)"""
    fx = ctypes.cast(fmt_ptr, POINTER(WAVEFORMATEX)).contents
    return fx.nChannels, fx.nSamplesPerSec, fx.wBitsPerSample, fx.wFormatTag


def list_render_devices():
    """列出所有渲染设备（供 UI 展示"录哪个"）"""
    out = []
    clsid = GUID('{BCDE0395-E52F-467C-8E3D-C4579291692E}')
    iid_enum = GUID('{A95664D2-9614-4F35-A746-DE8DB63617E6}')
    enum_ptr = c_void_p()
    hr = ole32.CoCreateInstance(byref(clsid), None, CLSCTX_ALL, byref(iid_enum), byref(enum_ptr))
    if hr != 0:
        return out
    # IMMDeviceEnumerator::EnumAudioEndpoints(dwFlow, dwState, ppDevices) = index 3
    collection = c_void_p()
    hr = _method(enum_ptr, 3, ctypes.HRESULT, c_void_p, ctypes.c_int, wintypes.DWORD, POINTER(c_void_p))(
        enum_ptr, eRender, 0x1, byref(collection))  # 0x1 = DEVICE_STATE_ACTIVE
    if hr != 0:
        return out
    # IMMDeviceCollection::GetCount = 3
    count = c_uint32()
    _method(collection, 3, ctypes.HRESULT, c_void_p, POINTER(c_uint32))(collection, byref(count))
    for i in range(count.value):
        dev = c_void_p()
        # GetItem(index) = 4
        hr = _method(collection, 4, ctypes.HRESULT, c_void_p, c_uint32, POINTER(c_void_p))(collection, i, byref(dev))
        if hr != 0:
            continue
        name = _get_device_name(dev.value)
        out.append({'index': i, 'name': name, 'ptr': dev.value})
    return out


def _get_device_name(dev):
    """IMMDevice::OpenPropertyStore → PKEY_Device_FriendlyName

    ★ 2026-11-13 实测崩溃修正：原来 PROPVARIANT 定义成 {vt, pad[6], val[32]}
    只有 40 字节，而真实 PROPVARIANT 在 64 位下是 **24 字节**（vt 2 + r1 6 +
    联合体 16），且 IPropertyStore::GetValue 的签名是
    (THIS, REFPROPERTYKEY, PROPVARIANT*) —— 我把 vKey 当成了额外参数，
    实际签名里**只有 3 个参数**，多传的那个 14 被当成指针写入 → access violation。
    """
    iid_store = GUID('{886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}')
    store = c_void_p()
    hr = _method(dev, 4, ctypes.HRESULT, c_void_p, wintypes.DWORD, POINTER(c_void_p))(dev, 0, byref(store))
    if hr != 0:
        return '(未知设备)'

    class PROPERTYKEY(ctypes.Structure):
        _fields_ = [('fmtid', GUID), ('pid', wintypes.DWORD)]

    class PROPVARIANT(ctypes.Structure):
        _fields_ = [('vt', ctypes.c_ushort), ('r1', ctypes.c_ushort),
                    ('r2', ctypes.c_ushort), ('r3', ctypes.c_ushort),
                    ('val', ctypes.c_void_p), ('pad', ctypes.c_void_p)]

    pkey = PROPERTYKEY()
    pkey.fmtid = GUID('{A45C254E-DF1C-4EFD-8020-67D146A850E0}')
    pkey.pid = 14
    pv = PROPVARIANT()
    # IPropertyStore::GetValue(REFPROPERTYKEY, PROPVARIANT*) = index 5，共 3 个参数
    hr = _method(store, 5, ctypes.HRESULT, c_void_p, POINTER(PROPERTYKEY), POINTER(PROPVARIANT))(
        store, byref(pkey), byref(pv))
    if hr != 0:
        return '(读取失败)'
    if pv.vt == 31 and pv.val:  # VT_LPWSTR
        try:
            return ctypes.wstring_at(pv.val)
        except Exception:
            return '(读取异常)'
    return '(不可读)'


def record_wav(out_path, seconds=5, verbose=True):
    """录默认输出设备（系统声音）到 wav"""
    dev = _get_default_render_device()
    client = _activate_audio_client(dev)
    fmt_ptr = client.GetMixFormat()
    ch, rate, bits, tag = _parse_format(fmt_ptr)
    if verbose:
        print(f'[loopback] 设备格式: {ch}ch {rate}Hz {bits}bit tag={tag}')

    # 100ms 缓冲
    hns_buffer = 1_000_000  # 100ms（100ns 单位）
    client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                      hns_buffer, 0, fmt_ptr, None)
    buf_size = client.GetBufferSize()

    iid_capture = GUID('{C8ADBD64-E71E-48a0-A4DE-185C395CD317}')
    cap = IAudioCaptureClient(client.GetService(iid_capture))
    client.Start()

    float_bytes = 4 if bits == 32 else 2
    total_frames = 0
    target_frames = int(rate * seconds)
    # ★★★ 批25 P0 修复：不再全程攒内存，改为边录边写 <out>.part
    #
    #   原实现 `pcm = bytearray()` + 最后一次性写盘，实测代价：
    #     48000Hz/2ch/32bit × 2 小时 = **2,637 MB 内存**（OOM 高概率）
    #     且录音期间磁盘上【无任何文件】→ 崩溃/强杀/断电 = 已录内容全丢
    #   改后：内存恒定（1 MB 缓冲），崩溃时 <out>.part 里是可恢复的音频。
    writer = _StreamingWavWriter(out_path, ch, rate, bits)
    t0 = time.time()

    # ★★★ 2026-11-14 支持「优雅停止」：
    #   用户要能随时点「停止并转写」提前结束 2 小时的录音。
    #   而 SIGKILL 不给收尾机会（文件会是空的），所以这里监听两种信号：
    #     · SIGINT (Ctrl+C) —— 简单的
    #     · **监听一个 stop 文件**：主进程创建它，本脚本每轮循环检查一次。
    #       这是 Windows 下最可靠的跨进程通知方式（不依赖信号语义）。
    #   收到任一信号后跳出循环、照常写 wav。
    stop_file = os.environ.get('SB_RECORD_STOP_FILE', '')
    _stop = {'flag': False}

    def _on_sig(_sig, _frm):
        _stop['flag'] = True
    try:
        signal.signal(signal.SIGINT, _on_sig)
        signal.signal(signal.SIGTERM, _on_sig)
    except Exception:
        pass

    try:
        # ★ 关键修正（实测踩到）：loopback 在**没有声音播放**时不产生任何数据包 ——
        #   GetNextPacketSize 永远返回 0。若循环条件只看 total_frames，就会死等。
        #   正解：用**墙钟时间**做终止条件，静音期间也照常按时间退出并补静音帧。
        deadline = t0 + seconds
        # 最短录音保护：以**循环真正开始抓数据的时刻**为基准，而不是 t0。
        # ★ 实测教训：t0 在音频客户端初始化之前就记录了，Initialize/Start
        #   本身要几百毫秒，等进入循环时 time.time()-t0 早已超过 0.6s，
        #   于是"最短保护"形同虚设，立刻响应停止 → 0 帧。
        loop_start = time.time()
        MIN_RECORD_SEC = 0.8
        while time.time() < deadline:
            # ★★★ 2026-11-14 实测修正：停止信号**必须在取完当前这批数据之后**才判断。
            #
            #   原来的顺序是「先查停止 → 再取数据」，于是录 1 秒就停时，
            #   主进程立刻创建停止文件，脚本第一轮就 break 出循环 ——
            #   **一帧音频都没抓到**，wav 只有 44 字节的头部（等于空文件）。
            #   用户看到的是"录音未保存：record-failed"。
            #
            #   正解：先尝试取数据（非阻塞），把已经到达的数据收进来，
            #   然后再检查停止信号。这样即使只录 0.5 秒，也能拿到那 0.5 秒。
            packet = cap.GetNextPacketSize()
            if packet > 0:
                while packet > 0:
                    data, frames, flags = cap.GetBuffer()
                    if frames:
                        nbytes = frames * ch * float_bytes
                        if flags & AUDCLNT_BUFFERFLAGS_SILENT:
                            writer.write(b'\x00' * nbytes)
                        else:
                            writer.write(ctypes.string_at(data, nbytes))
                        total_frames += frames
                    cap.ReleaseBuffer(frames)
                    packet = cap.GetNextPacketSize()
                    if time.time() >= deadline:
                        break
            else:
                # 没有数据时短暂休眠，避免空转烧 CPU
                time.sleep(0.01)

            # 取完数据后再判断停止 —— 保证已到达的音频不会丢
            #
            # ★ 2026-11-14 补充：**启动后至少录 0.5 秒再响应停止**。
            #   实测发现：音频客户端 Initialize/Start 本身要几百毫秒，
            #   用户若立刻点停止，停止文件在循环第一轮就已存在，
            #   于是拿不到任何数据帧、wav 只有 44 字节头部。
            #   这个保护确保"最短录音"是有内容的。
            elapsed_so_far = time.time() - loop_start
            if elapsed_so_far < MIN_RECORD_SEC:
                continue
            if _stop['flag']:
                if verbose:
                    print('[loopback] 收到停止信号，提前收尾', flush=True)
                break
            if stop_file:
                try:
                    if os.path.exists(stop_file):
                        if verbose:
                            print('[loopback] 检测到停止文件，提前收尾', flush=True)
                        break
                except Exception:
                    pass
        # 静音补帧只在"跑满整个时长"时做；提前停止就不补（否则会补出几分钟静音）
        if total_frames < target_frames and time.time() >= deadline:
            pad = (target_frames - total_frames) * ch * float_bytes
            writer.write(b'\x00' * pad)
            total_frames = target_frames
    except BaseException:
        # ★ 批25：任何异常（设备拔出 / Ctrl+C / OOM 前兆）都保住已录内容。
        #   abort() 会尽力回填长度让 .part 可播放，然后**保留**它。
        try:
            writer.abort()
        except Exception:
            pass
        raise
    finally:
        client.Stop()

    # ★ 批25：收尾时回填长度并原子改名（数据早就在 .part 里了）
    final_path = writer.finalize()

    if verbose:
        dur = total_frames / rate if rate else 0
        print(f'[loopback] 录制 {dur:.2f}s，{total_frames} 采样帧（{rate}Hz，非视频帧） → {out_path}')
    return {'ok': True, 'path': final_path, 'partial': final_path != out_path,
            'seconds': round(total_frames / rate, 2),
            'channels': ch, 'rate': rate, 'bits': bits}


class _StreamingWavWriter:
    """边录边写的 WAV 写入器（批25 新增，替代「全程攒内存再一次性写」）。

    为什么需要：
      原实现把整个录音的 PCM 攒在 bytearray 里，最后一次性写盘。
      实测代价：48000Hz/2ch/32bit 下 2 小时 = **2,637 MB 内存**，
      且录音期间磁盘上【没有任何文件】——进程一崩（OOM/强杀/断电）全部归零。

    本类的保证：
      · 内存恒定（只保留一个 flush 缓冲）
      · 录音期间数据就在 `<out>.part` 里
      · `finalize()` 回填长度字段后原子改名为 `<out>`
      · 崩溃时 `<out>.part` 是**可播放的**（头里长度字段是按需回填的，
        即便没回填，多数解码器也能按实际字节数读到末尾）

    格式支持：
      · 32bit → IEEE float (wFormatTag=3)，手写 RIFF（wave 模块不支持 float）
      · 16bit → PCM (wFormatTag=1)，也手写，保持两条路径结构一致
    """

    HEADER_SIZE = 44          # 标准 WAV 头：RIFF(12) + fmt(24) + data(8)
    # 256 KB ≈ 0.68 秒的 48k/2ch/32bit 音频。
    # ★ 实测调优：原 1 MB(≈2.7s) 时，第 5 秒强杀只能救回 2.74 秒；
    #   降到 256 KB 后救回约 4.7 秒（详见批次25 负控记录）。
    FLUSH_BYTES = 256 << 10

    def __init__(self, path, ch, rate, bits):
        self.path = path
        self.part_path = path + '.part'
        self.ch = ch
        self.rate = rate
        self.bits = bits
        self.block_align = ch * (4 if bits == 32 else 2)
        self.byte_rate = rate * self.block_align
        self._buf = bytearray()
        self._data_bytes = 0
        self._closed = False
        self._f = open(self.part_path, 'wb')
        self._write_header(0)      # 先写占位长度，finalize 时回填

    def _write_header(self, data_len):
        f = self._f
        f.seek(0)
        f.write(b'RIFF')
        f.write(struct.pack('<I', 36 + data_len))
        f.write(b'WAVEfmt ')
        fmt_tag = 3 if self.bits == 32 else 1
        f.write(struct.pack('<IHHIIHH', 16, fmt_tag, self.ch, self.rate,
                            self.byte_rate, self.block_align, self.bits))
        f.write(b'data')
        f.write(struct.pack('<I', data_len))
        # 回到写数据的位置
        f.seek(self.HEADER_SIZE)

    def write(self, b):
        """写一段 PCM。攒够 FLUSH_BYTES 就落盘。"""
        if self._closed:
            return
        self._buf.extend(b)
        self._data_bytes += len(b)
        if len(self._buf) >= self.FLUSH_BYTES:
            self._f.write(bytes(self._buf))
            self._f.flush()          # ★ 关键：flush 让数据真的到磁盘
            del self._buf[:]
            # ★ 批25：每次 flush 后顺手回填长度字段。
            #   代价只有一次 seek+8 字节写，换来「.part 在任何时刻都是自洽 WAV」——
            #   实测强杀后 data_len_field=0 时，虽然 PyAV 能容错解码，
            #   但有些严格解码器（含部分 WAV 编辑器）会拒绝或只读 0 秒。
            try:
                pos = self._f.tell()
                self._write_header(self._data_bytes)
                self._f.seek(pos)
                self._f.flush()
            except Exception:
                pass

    def finalize(self):
        """收尾：写完剩余数据 → 回填长度 → 原子改名。

        失败时不抛（尽力保住已写的 .part），由调用方决定怎么报。
        """
        if self._closed:
            return self.part_path
        self._closed = True
        ok = False
        try:
            if self._buf:
                self._f.write(bytes(self._buf))
                del self._buf[:]
            self._f.flush()
            os.fsync(self._f.fileno())    # 确保落到磁盘，不是只到 OS 缓冲
            self._write_header(self._data_bytes)
            self._f.flush()
            os.fsync(self._f.fileno())
            ok = True
        finally:
            try:
                self._f.close()
            except Exception:
                pass
        if ok:
            os.replace(self.part_path, self.path)   # ★ 原子改名
            return self.path
        return self.part_path

    def abort(self):
        """异常退出：关文件但**保留 .part**（那是用户已录的内容）。"""
        if self._closed:
            return
        self._closed = True
        try:
            if self._buf:
                self._f.write(bytes(self._buf))
                del self._buf[:]
            self._f.flush()
            # 尽力回填长度，让 .part 可播放
            try:
                self._write_header(self._data_bytes)
                self._f.flush()
            except Exception:
                pass
        except Exception:
            pass
        finally:
            try:
                self._f.close()
            except Exception:
                pass



def _write_wav_float32(path, data, ch, rate):
    """写 IEEE float32 WAV（wave 模块不支持 format=3）"""
    n = len(data)
    block_align = ch * 4
    byte_rate = rate * block_align
    with open(path, 'wb') as f:
        f.write(b'RIFF')
        f.write(struct.pack('<I', 36 + n))
        f.write(b'WAVEfmt ')
        f.write(struct.pack('<IHHIIHH', 16, 3, ch, rate, byte_rate, block_align, 32))
        f.write(b'data')
        f.write(struct.pack('<I', n))
        f.write(data)


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'list'
    if cmd == 'list':
        ds = list_render_devices()
        print(f'渲染设备 {len(ds)} 个：')
        for d in ds:
            print(f"  [{d['index']}] {d['name']}")
    elif cmd == 'probe':
        # 只测能否初始化 loopback（不真正录）
        dev = _get_default_render_device()
        client = _activate_audio_client(dev)
        fmt = client.GetMixFormat()
        ch, rate, bits, tag = _parse_format(fmt)
        print(f'默认渲染设备: {ch}ch {rate}Hz {bits}bit')
        client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
                          1_000_000, 0, fmt, None)
        print(f'loopback 初始化成功，缓冲区 {client.GetBufferSize()} 帧')
        iid = GUID('{C8ADBD64-E71E-48a0-A4DE-185C395CD317}')
        client.GetService(iid)
        print('IAudioCaptureClient 获取成功 → 可以录音')
    elif cmd == 'record':
        secs = float(sys.argv[2]) if len(sys.argv) > 2 else 3
        out = sys.argv[3] if len(sys.argv) > 3 else 'loopback_test.wav'
        # ★ 批27：输出**合法 JSON**（原来 print(dict) 是 Python repr 单引号，
        #   主进程无法 JSON.parse，导致 partial 字段整个丢失）。
        #   加 RESULT 前缀便于主进程从混杂日志里定位这一行。
        _r = record_wav(out, secs)
        print('RESULT ' + json.dumps(_r, ensure_ascii=False), flush=True)
