# -*- coding: utf-8 -*-
"""SenseVoice-Small 离线转写引擎（onnxruntime 直跑，支持 DirectML）。

为什么不用 sherpa-onnx 的封装：sherpa 2.0.1 的轮子需要 ORT API 28，而带
DirectML 的 onnxruntime-directml 最高 1.24.4（API 24），对不上 → 传
provider="directml" 只会打一行 fallback 然后静默走 CPU。自己用 onnxruntime
直跑才能自由选 EP。底层推理在 tools/asr_sv_onnx.py。

为什么选 SenseVoice 而不是 whisper large-v3-turbo（实测，68.1s 中文课程语料，
标准答案 206 有效字）：
    whisper 单条 int8      30.7s   CER 17.0%
    whisper batch8+nr4     24.8s   CER 18.4%
    SenseVoice 自建前端     1.9s   CER 14.0%
10 分钟语料上whisper 单条 rtf 0.42、SenseVoice 0.02 —— 快 20 倍且更准。

分工（用户要求）：
  检测到中文/粤语/日/韩 → SenseVoice（原生多语种，无需外部语言识别）
  其它语言              → 由调用方回落 whisper（SenseVoice 只认这 5 种）

★ 切块策略是实测选出来的，不是拍脑袋（681.1s 语料，同一模型同一特征）：
    整段喂一次      1100 字  CER 51.55%  1360.7s   ← 模型卡在重复解码
    按能量 VAD 切 45 段  2073 字  CER 16.94%    17.0s
    固定 15s 切 46 段    2100 字  CER 15.44%   158.7s
    固定 30s 切 23 段    2107 字  CER 13.64%    34.6s
    固定 60s 切 12 段    2090 字  CER 13.11%    28.1s   ← 最优
    固定 120s 切 6 段    2015 字  CER 15.97%    38.3s
所以默认按 60 秒切，并且尽量切在静音处（见 split_windows）。
"""
import os
import sys

import numpy as np

# SenseVoice 支持的语种（与模型绑定的 5 种）
SUPPORTED = {"zh", "yue", "en", "ja", "ko"}

DEFAULT_WINDOW_SEC = 60.0     # 见模块注释里的实测表
MIXED_WINDOW_SEC = 20.0       # 混合语种时的小块（见 transcribe 里的实测说明）
WINDOW_SEARCH_SEC = 6.0       # 在边界前后各找这么久的最静处下刀


def load_audio(path, target_rate=16000):
    """用 PyAV 解码成 16k 单声道 float32。

    不用 soundfile/wave：本项目录音是 WAV float（wFormatTag=3），
    wave 模块读不了；视频容器更是只能靠 PyAV。
    """
    import av

    with av.open(path) as c:
        if not list(c.streams.audio):
            raise RuntimeError("这个文件里没有音频流（可能只有画面没有声音）。")
        s = c.streams.audio[0]
        rs = av.AudioResampler(format="s16", layout="mono", rate=target_rate)
        buf = []
        for fr in c.decode(s):
            for o in rs.resample(fr):
                buf.append(o.to_ndarray().reshape(-1))
    if not buf:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(buf).astype(np.float32) / 32768.0


def _rms_frames(audio, rate, win=0.05):
    w = int(win * rate)
    n = len(audio) // w
    if n == 0:
        return np.zeros(0, np.float64), win
    frames = audio[: n * w].reshape(n, w)
    return np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1)), win


def split_windows(audio, rate=16000, window=DEFAULT_WINDOW_SEC, search=WINDOW_SEARCH_SEC):
    """按固定时长切块，但把刀口挪到附近最安静的位置，避免切在字中间。

    为什么固定长度而不是纯 VAD：实测固定 60s 的 CER 13.11% 明显好于
    VAD 能量切分的 16.94%，因为 VAD 把长句切得太碎，每块开头都缺上下文。
    再加"找静音"只是让边界落得干净一点，块数和长度都不变。
    """
    dur = len(audio) / float(rate)
    if dur <= window:
        return [(0.0, dur)] if dur > 0 else []
    rms, fw = _rms_frames(audio, rate)
    segs = []
    start = 0.0
    while dur - start > window:
        target = start + window
        lo = target - search
        hi = min(dur - 0.2, target + search)
        cut = target
        if lo < start + 1.0:
            lo = start + 1.0
        if rms.size and hi > lo:
            i0 = int(lo / fw)
            i1 = min(rms.size, int(hi / fw))
            if i1 > i0:
                # 最静的那一帧中心作为刀口
                cut = (i0 + int(np.argmin(rms[i0:i1]))) * fw + fw / 2.0
                cut = min(max(cut, start + 1.0), hi)
        segs.append((start, cut))
        start = cut
    if dur - start > 0.2:
        segs.append((start, dur))
    return segs


def energy_chunks(audio, rate=16000, win=0.05, thr_ratio=0.12,
                  min_sil=0.35, min_len=0.6, max_len=28.0):
    """按能量切出「有声段」。保留给需要精确对照的调用方与测试用。

    ★ 不要拿它做默认切块：实测 CER 16.94%，比 split_windows 的 13.11% 差。
    """
    if len(audio) == 0:
        return []
    rms, fw = _rms_frames(audio, rate, win)
    if rms.size == 0:
        return [(0.0, len(audio) / rate)]
    peak = float(rms.max())
    if peak <= 1e-6:
        return []
    thr = peak * thr_ratio
    voiced = rms > thr
    n = len(voiced)
    segs = []
    i = 0
    while i < n:
        if not voiced[i]:
            i += 1
            continue
        j = i
        while j < n:
            if voiced[j]:
                j += 1
                continue
            k = j
            while k < n and not voiced[k]:
                k += 1
            if (k - j) * win < min_sil:
                j = k
                continue
            break
        start, end = i * win, j * win
        i = j
        if end - start < min_len:
            continue
        while end - start > max_len:
            segs.append((start, start + max_len))
            start += max_len
        segs.append((start, end))
    return segs


class SenseVoiceEngine:
    """SenseVoice 识别器（对外 API 与旧 sherpa 版保持一致）。

    provider:
      "auto"  → 有 DirectML 且 fp32 模型在，就用显卡，否则 CPU（默认）
      "dml"   → 强制显卡，不可用直接报错，不静默降级
      "cpu"   → 强制 CPU
    """

    def __init__(self, model_dir, num_threads=8, use_itn=True, provider="auto", batch_size=8):
        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        from asr_sv_onnx import SenseVoiceOnnx

        self.model_dir = model_dir
        self.num_threads = num_threads
        self.use_itn = use_itn
        self.batch_size = batch_size
        self._impl = SenseVoiceOnnx(
            model_dir, provider=provider, num_threads=num_threads,
            batch_size=batch_size, use_itn=use_itn,
        )
        self.provider = self._impl.provider
        # ★ 2026-11-15：DML 会话创建失败时 asr_sv_onnx 会自己退 CPU，
        #   原因放在 fallback_reason 里，调用方据此在日志里如实告知用户。
        self.fallback_reason = getattr(self._impl, "fallback_reason", "") or ""

    # ── 兼容旧接口 ──
    def load_audio(self, path, rate=16000):
        return load_audio(path, target_rate=rate)

    def probe_lang(self, audio_slice):
        return self._impl.probe_lang(audio_slice)

    def detect_language_profile(self, audio, probe_sec=8.0, rate=16000):
        """语种画像：{'primary': 主语言, 'langs': [...], 'mixed': bool}。

        ★ 为什么需要 mixed（实测 qa/_rec/live.wav「中文解说 + 韩语采访」）：
          只用单一主语言硬转写，另一语种的段落会被音译成同语种混杂文字。
          mixed=True 时调用方应逐块自判语种。
        做法：首/中/尾各采一段各自解码，看模型自己吐的语种标记。
        """
        n = len(audio) / float(rate)
        if n < 1.0:
            tag = self.probe_lang(audio)
            return {"primary": tag, "langs": [tag] if tag else [], "mixed": False}
        span = min(probe_sec, max(2.0, n * 0.34))
        spots = [0.0, max(0.0, n * 0.45 - span / 2), max(0.0, n - span)]
        votes = []
        for s in spots:
            tag = self.probe_lang(audio[int(s * rate): int((s + span) * rate)])
            if tag:
                votes.append(tag)
        if not votes:
            return {"primary": None, "langs": [], "mixed": False}
        langs = []
        for t in votes:
            if t not in langs:
                langs.append(t)
        best, best_n = None, -1
        for t in langs:
            c = votes.count(t)
            if c > best_n:
                best, best_n = t, c
        return {"primary": best, "langs": langs, "mixed": len(langs) > 1}

    def detect_language(self, audio, probe_sec=8.0, rate=16000):
        return self.detect_language_profile(audio, probe_sec, rate).get("primary")

    def transcribe(self, audio, rate=16000, language="auto", on_progress=None,
                   window=None, chunks=None):
        """整段音频 → [{start, end, text, lang}]。

        language:
          "auto" → 混合语种：改用小块（MIXED_WINDOW_SEC），让每块自己判语种
          具体语种 → 用常规 60s 块

        ★ 为什么混合语种必须换小块（实测 qa/_rec/live.wav，60s 中文解说+韩语采访）：
          整段 60s 一次性喂进去，模型给整块只吐一个语种标记，实测整块被判成
          ko，中文解说部分被韩语音译成谚文——内容全废。切成 3×20s 后前两块
          判 zh、后一块判 ko，中韩各自正确。
        """
        if chunks:
            segs = chunks
        else:
            w = window or (MIXED_WINDOW_SEC if language in ("auto", None) else DEFAULT_WINDOW_SEC)
            segs = split_windows(audio, rate, w)
        if not segs:
            return []
        feats = self._impl.frontend.prepare(audio)
        if feats.shape[0] == 0:
            return []
        return self._impl.transcribe_feats(feats, segs, on_progress=on_progress)


def model_dir_candidates(models_dir):
    return [os.path.join(models_dir, "sensevoice-small"),
            os.path.join(models_dir, "SenseVoice-Small")]


def find_model_dir(models_dir):
    """在 tools/models 下找可用的 SenseVoice 目录（需要 tokens.txt + am.mvn + onnx）。"""
    for d in model_dir_candidates(models_dir):
        has_onnx = (os.path.exists(os.path.join(d, "model.int8.onnx"))
                    or os.path.exists(os.path.join(d, "model.fp32.onnx"))
                    or os.path.exists(os.path.join(d, "model.onnx")))
        if has_onnx and os.path.exists(os.path.join(d, "tokens.txt")) \
                and os.path.exists(os.path.join(d, "am.mvn")):
            return d
    return None
