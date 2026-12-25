# -*- coding: utf-8 -*-
"""SenseVoice-Small 自建前端推理（onnxruntime 直跑，可接 DirectML）。

为什么要自己写这一层，而不是继续用 sherpa-onnx：
  sherpa-onnx 2.0.1 的 PyPI 轮子内置 ORT 需要 API 28（=ORT 1.32），而
  带 DirectML 的 onnxruntime-directml 最高只到 1.24.4（API 24）。两者对不上，
  传 provider="directml" 只会打一行 "DirectML is for Windows only. Fallback to
  cpu!" 然后静默回落 CPU（实测 4.32s vs 4.06s，等于没加速）。

自己用 onnxruntime 直跑就能自由挑 EP，实测（RTX 5060 Ti，SenseVoice fp32）：
    68.1s 中文课程   DML 1.22s / CPU 3.17s          → 2.6 倍，输出逐字相同
    1 小时中文课程   批量8 DML 9.74s / 批量8 CPU 222s → 19~23 倍
    1 小时 CER       DML bs8 16.29% / CPU bs8 16.96%

★ 三个必须遵守的硬约束（实测踩过的坑）：
  1. int8 模型 + DML 会进程级崩溃（0xC0000005），所以 DML 只能配 fp32 模型；
     没有 fp32 文件时一律回落 CPU。
  2. DmlExecutionProvider 出现在 get_available_providers() 里只代表 DLL 装上了，
     不代表这台机器能建会话（驱动太老 / 算子不支持 / 显存不够都会失败）。
     ★ 2026-11-15：会话创建现在有 try/except，DML 失败会退 CPUProvider + int8 模型，
     原因写进 self.fallback_reason，绝不把异常抛给上层。
  2. CTC 解码不能"跳过前 4 个 token"，必须按 id 过滤 id >= 24884 的特殊标记，
     否则首字被吃掉（实测输出变成"天我们讲解"，丢了"今"）。

依赖（都在 tools/vendor 下，不需要 pip）：
  tools/vendor/knf/kaldi_native_fbank   fbank 特征
  tools/vendor/ortdml/onnxruntime       onnxruntime-directml 1.24.4（带 DML EP）
  回退：tools/pyenv 里自带的 onnxruntime（只有 CPU EP）
"""
import os
import sys
import time

import numpy as np

# ── 常量 ────────────────────────────────────────────────────────────────
SPECIAL_MIN = 24884          # 所有 >= 此 id 的都是特殊标记（语种/情感/事件/ITN）
LANG_IDS = {"zh": 24884, "en": 24885, "yue": 24888, "ja": 24892, "ko": 24896}
DEFAULT_LANG_ID = 0
# 静音判定门限（RMS）。见 SenseVoiceOnnx.probe_lang 的说明：模型对无声输入会硬猜语种。
SILENT_RMS = 0.003          # 实测 0~5 传入后输出语种标记仍由模型自判，用 0 最稳
FRAME_SHIFT_S = 0.01         # fbank 帧移 10ms
LFR_M, LFR_N = 7, 6          # LFR：7 帧拼 1 帧，步长 6
LFR_FRAME_S = FRAME_SHIFT_S * LFR_N   # 每个 LFR 帧覆盖 60ms

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
_VENDOR = os.path.join(_HERE, "vendor")


def _ensure_vendor():
    """把 tools/vendor 下的 knf / ortdml 加进 sys.path（不存在就跳过）。"""
    for name in ("knf", "ortdml"):
        p = os.path.join(_VENDOR, name)
        if os.path.isdir(p) and p not in sys.path:
            sys.path.insert(0, p)


def _import_knf():
    _ensure_vendor()
    import kaldi_native_fbank as knf
    return knf


def _import_ort():
    """优先带 DML 的 onnxruntime-directml，没有就用普通的 onnxruntime。"""
    _ensure_vendor()
    import onnxruntime as ort
    return ort


def available_providers():
    """当前这套 onnxruntime 真正可用的 EP 列表（不含 registry 里的假条目）。"""
    try:
        ort = _import_ort()
        return list(ort.get_available_providers())
    except Exception:
        return []


# ── 前端：fbank → LFR → CMVN ───────────────────────────────────────────
def read_mvn(path):
    """解析 am.mvn 里的 AddShift / Rescale 两个 560 维向量。

    am.mvn 是 kaldi 文本格式，数字之间混着 <Nnet> <Splice> 之类的关键字，
    以及 [ ] 括号，所以不能按下标硬取，得逐个试 float。
    """
    with open(path, encoding="utf-8") as f:
        t = f.read().split()

    def nums_after(keyword, count):
        # ★ 必须从 '[' 之后取：行首还有 <LearnRateCoef> 0 两个 token，
        #   直接 +1 往下会先吃到那个 0，整段数字错位一位（实测导致特征量级
        #   从 ~1 变成 ~1.8e4，模型全判 <|nospeech|>，输出空字符串）。
        i = t.index(keyword)
        lb = t.index("[", i)
        out = []
        for x in t[lb + 1:]:
            try:
                out.append(float(x))
            except ValueError:
                continue
            if len(out) >= count:
                break
        if len(out) != count:
            raise RuntimeError("am.mvn 解析失败：%s 只取到 %d/560 维" % (keyword, len(out)))
        return np.array(out, np.float32)

    return nums_after("<AddShift>", 560), nums_after("<Rescale>", 560)


def compute_fbank(audio, rate=16000, knf=None):
    """整段音频 → [T, 80] fbank。整段一次算，比逐块建 OnlineFbank 快得多。"""
    knf = knf or _import_knf()
    o = knf.FbankOptions()
    o.frame_opts.samp_freq = rate
    o.frame_opts.dither = 0.0          # 确定性：同一段音频必须每次特征一致
    o.frame_opts.preemph_coeff = 0.97
    o.frame_opts.window_type = "povey"
    o.frame_opts.snip_edges = False
    o.frame_opts.frame_shift_ms = 10.0
    o.frame_opts.frame_length_ms = 25.0
    o.mel_opts.num_bins = 80
    o.use_energy = False
    f = knf.OnlineFbank(o)
    f.accept_waveform(rate, audio)
    f.input_finished()
    n = f.num_frames_ready
    if n == 0:
        return np.zeros((0, 80), np.float32)
    return np.array([f.get_frame(i) for i in range(n)], np.float32)


def apply_lfr(m, m_=LFR_M, n_=LFR_N):
    """[T,80] → [T',560]：每帧拼接前后共 7 帧，步长 6。"""
    if m.shape[0] == 0:
        return np.zeros((0, m.shape[1] * m_), np.float32)
    pad = (m_ - 1) // 2
    m = np.pad(m, ((pad, pad), (0, 0)), mode="edge")
    L = (m.shape[0] - m_ + n_) // n_
    if L <= 0:
        return np.zeros((0, m.shape[1] * m_), np.float32)
    out = np.zeros((L, m.shape[1] * m_), np.float32)
    for i in range(L):
        out[i] = m[i * n_: i * n_ + m_].reshape(-1)
    return out


class FeatFrontend:
    """整段音频只提一次特征，之后按时间区间切 LFR 帧。

    为什么按 LFR 帧切而不是逐块重新提特征：
      1. 逐块建 OnlineFbank 是主要耗时（1 小时 222 块占 7.4s）；
      2. 整段算完再切，块的边界天然带着正确的上下文，不会因为 edge padding
         在每块开头生出一小段假特征。
    """

    def __init__(self, mvn_path, rate=16000):
        self.rate = rate
        self.shift, self.scale = read_mvn(mvn_path)

    def prepare(self, audio):
        fb = compute_fbank(audio, self.rate)
        lfr = apply_lfr(fb)
        if lfr.shape[0] == 0:
            return np.zeros((0, 560), np.float32)
        return ((lfr + self.shift) * self.scale).astype(np.float32)

    def slice_frames(self, feats, start_sec, end_sec):
        """按秒切 LFR 帧区间（帧率 = 1/0.06s），至少 1 帧。"""
        a = max(0, int(start_sec / LFR_FRAME_S))
        b = min(feats.shape[0], int(end_sec / LFR_FRAME_S))
        if b <= a:
            b = min(feats.shape[0], a + 1)
        return feats[a:b]


def ctc_decode(ids, tokens):
    """CTC 贪心解码 + 剔除特殊标记，返回 (文本, 首个特殊标记)。

    去重规则是"相邻相同合并"（CTC 的标准做法），不是"全局去重"。
    ▁ 是 sentencepiece 的词边界标记，直接换成空格再压缩连续空格即可；
    实测与 sentencepiece.decode() 逐字一致（same=True，CER 都是 14.08%），
    所以生产上不需要再依赖 sentencepiece 库。
    """
    dedup = []
    prev = -1
    for v in ids:
        i = int(v)
        if i != 0 and i != prev:
            dedup.append(i)
        prev = i
    first_tag = ""
    pieces = []
    for i in dedup:
        if i >= SPECIAL_MIN:
            if not first_tag:
                first_tag = tokens[i] if i < len(tokens) else ""
            continue
        pieces.append(tokens[i] if i < len(tokens) else "")
    text = "".join(pieces).replace("▁", " ")
    text = " ".join(text.split())
    return text, first_tag


def tag_to_lang(tag):
    """'<|zh|>' → 'zh'；不是语种标记返回 None。"""
    if not tag or not tag.startswith("<|") or not tag.endswith("|>"):
        return None
    body = tag[2:-2]
    return body if body in LANG_IDS else None


# ── 引擎 ───────────────────────────────────────────────────────────────
class SenseVoiceOnnx:
    """SenseVoice-Small ONNX 推理，支持 DML / CPU 与批量。

    provider:
      "dml"  → 只走 DirectML，不可用就抛错（不静默降级，避免"以为在用显卡"）
      "cpu"  → 只走 CPU
      "auto" → 有 DML 且模型是 fp32 就用 DML，否则 CPU
    """

    def __init__(self, model_dir, provider="auto", num_threads=8, batch_size=8, use_itn=True):
        self.model_dir = model_dir
        self.num_threads = num_threads
        self.batch_size = max(1, int(batch_size or 1))
        self.use_itn = use_itn

        tokens_path = os.path.join(model_dir, "tokens.txt")
        mvn_path = os.path.join(model_dir, "am.mvn")
        for p in (tokens_path, mvn_path):
            if not os.path.exists(p):
                raise RuntimeError("SenseVoice 自建前端缺文件：%s" % p)
        with open(tokens_path, encoding="utf-8") as f:
            self.tokens = [ln.rstrip("\n").split(" ")[0] for ln in f]

        fp32 = os.path.join(model_dir, "model.fp32.onnx")
        int8 = os.path.join(model_dir, "model.int8.onnx")
        if not os.path.exists(fp32):
            fp32 = os.path.join(model_dir, "model.onnx")

        want_dml = provider in ("dml", "directml", "auto")
        # ★ 2026-12-15（用户批准的修复方案）：dml / directml 是「仅 GPU」强制作战，
        #   任何一步不满足都必须报错，不允许静默退到 CPU；auto 才允许自动回落。
        self._force_dml = provider in ("dml", "directml")
        eps = available_providers()
        self.dml_available = "DmlExecutionProvider" in eps

        if self._force_dml and not self.dml_available:
            raise RuntimeError(
                "DirectML 不可用：当前 onnxruntime 只提供 %s。"
                "需要 onnxruntime-directml 运行时（tools/vendor/ortdml 或安装转写环境时 pip 安装的 onnxruntime-directml）——"
                "请到「设置 → 其他设置 → 安装 / 修复转写环境」重新配置系统环境" % (eps or ["无"])
            )
        if self._force_dml and not os.path.exists(fp32):
            raise RuntimeError(
                "DirectML 强制模式需要 fp32 模型：%s 不存在（int8 + DML 会崩溃，不能启用显卡）" % fp32
            )

        # ★ int8 + DML 会进程级崩溃，所以 DML 只在 fp32 模型存在时才启用
        use_dml = bool(self.dml_available and want_dml and os.path.exists(fp32))
        model = fp32 if use_dml else (int8 if os.path.exists(int8) else fp32)
        if not os.path.exists(model):
            raise RuntimeError("SenseVoice 模型文件缺失：%s" % model)

        ort = _import_ort()
        so = ort.SessionOptions()
        so.intra_op_num_threads = int(num_threads)
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        # ★ 2026-11-15：DML 会话创建可能失败（驱动太老、算子不支持、显存不足）。
        #   get_available_providers() 里有 DML 只代表 DLL 装上了，不代表能真跑。
        #   失败时必须自己退回 CPUProvider + int8 模型，否则异常会一路抛到
        #   transcribe.py 的 except，engine=auto 下再回落 whisper —— 而 whisper
        #   若已被移除，转写就直接不可用了（用户只看到一句 "faster_whisper 未安装"）。
        self.fallback_reason = ""
        self.sess = None
        _dml_not_effective = False
        if use_dml:
            try:
                self.providers_tried = ["DmlExecutionProvider", "CPUExecutionProvider"]
                self.sess = ort.InferenceSession(model, sess_options=so, providers=self.providers_tried)
                got = list(self.sess.get_providers())
                if "DmlExecutionProvider" not in got:
                    # 不抛错但也没落到 DML 上，等于白搭，明确记下来
                    self.fallback_reason = "DML 未生效（实际 EP=%s）" % ",".join(got)
                    _dml_not_effective = True
            except Exception as exc:  # noqa: BLE001
                self.fallback_reason = "%s: %s" % (type(exc).__name__, str(exc)[:200])
                if self._force_dml:
                    raise RuntimeError(
                        "DirectML 会话创建失败（强制 GPU 模式不降级）：%s" % self.fallback_reason
                    ) from exc
                self.sess = None
        if _dml_not_effective and self._force_dml:
            raise RuntimeError(
                "DirectML 未生效，实际执行 provider=%s（强制 GPU 模式不降级）" % (self.fallback_reason or "")
            )
        if self.sess is None:
            # 退 CPU。能用 int8 就用 int8（CPU 上比 fp32 快 14%，CER 只差 1 个点）。
            cpu_model = int8 if os.path.exists(int8) else fp32
            if not os.path.exists(cpu_model):
                raise RuntimeError("SenseVoice 模型文件缺失：%s" % cpu_model)
            so_cpu = ort.SessionOptions()
            so_cpu.intra_op_num_threads = int(num_threads)
            so_cpu.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            self.providers_tried = ["CPUExecutionProvider"]
            self.sess = ort.InferenceSession(cpu_model, sess_options=so_cpu, providers=self.providers_tried)
            model = cpu_model
            if not self.fallback_reason and want_dml:
                # 只有「本来想用显卡、结果发现没有」才算兜底。
                # 用户主动选 CPU（provider="cpu"）时 want_dml 为假，不该报这句，
                # 否则日志会误导成「DML 坏了」，而其实是他自己选的。
                self.fallback_reason = "本机无 DirectML，按设计走 CPU"
        self.provider = self.sess.get_providers()[0]
        self.model_path = model
        self.frontend = FeatFrontend(mvn_path)
        self.rate = 16000

        # ★ 2026-11-15（用户要求）：上面的 try/except 只兜住「建会话」阶段。
        #   真实世界的失败形态往往是「会话建起来了，一推理就崩」——驱动太老、
        #   显卡不支持某个算子、DLL 与系统不兼容。那时异常会一路冒泡到
        #   transcribe.py 的 except，整次转写直接失败，而 CPU 明明能跑。
        #   所以这里记下「当前是不是真 DML 会话」，供 _run 做推理级兜底。
        self._cpu_model_path = int8 if os.path.exists(int8) else fp32
        self._dml_session = bool(
            use_dml and self.sess is not None
            and "DmlExecutionProvider" in (self.sess.get_providers() or [])
        )
        self.session_rebuilt = False

    # ── 推理 ──
    def _feed(self, feat3d, lengths, lang_id=DEFAULT_LANG_ID):
        n = feat3d.shape[0]
        return {
            "x": feat3d,
            "x_length": np.array(lengths, np.int32),
            "language": np.array([lang_id] * n, np.int32),
            "text_norm": np.array([1 if self.use_itn else 0] * n, np.int32),
        }

    def _rebuild_cpu_session(self):
        """推理阶段降级用：就地重建一个纯 CPU 会话（优先 int8，快且小）。"""
        ort = _import_ort()
        cpu_model = self._cpu_model_path
        if not os.path.exists(cpu_model):
            raise RuntimeError("SenseVoice 模型文件缺失：%s" % cpu_model)
        so_cpu = ort.SessionOptions()
        so_cpu.intra_op_num_threads = int(self.num_threads)
        so_cpu.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(
            cpu_model, sess_options=so_cpu, providers=["CPUExecutionProvider"]
        )
        self.provider = self.sess.get_providers()[0]
        self.model_path = cpu_model
        self.session_rebuilt = True

    def _run(self, feed):
        """所有推理的唯一入口：DML 推理失败 → 就地退 CPU 并重试一次。

        ★ 用户 2026-11-15 要求：如果下载了组件之后系统仍然用不了显卡，
          就默认降到 CPU，并如实提示
          「DLL组件疑似与系统不兼容调用失败，自动切换CPU转码」。
        ★ 只在「当前确实是 DML 会话」时兜底：用户主动选 CPU 时不吞异常，
          否则真正的 bug 会被静默吃掉。
        """
        try:
            return self.sess.run(None, feed)[0]
        except Exception as exc:  # noqa: BLE001
            if not self._dml_session:
                raise
            if getattr(self, "_force_dml", False):
                raise RuntimeError(
                    "DirectML 推理失败（强制 GPU 模式不降级）：%s: %s"
                    % (type(exc).__name__, str(exc)[:200])
                ) from exc
            detail = "%s: %s" % (type(exc).__name__, str(exc)[:200])
            self._dml_session = False
            self.fallback_reason = (
                "DLL组件疑似与系统不兼容调用失败，自动切换CPU转码（真实错误：%s）" % detail
            )
            self._rebuild_cpu_session()
            return self.sess.run(None, feed)[0]

    def transcribe_feats(self, feats, chunks, on_progress=None):
        """在已提好的特征上按 chunks 推理，返回 [{start,end,text,lang}]。"""
        if feats.shape[0] == 0 or not chunks:
            return []
        out = []
        bs = self.batch_size
        total = len(chunks)
        for i in range(0, total, bs):
            group = chunks[i: i + bs]
            pieces = []
            lengths = []
            maxT = 1
            for (s, e) in group:
                p = self.frontend.slice_frames(feats, s, e)
                pieces.append(p)
                lengths.append(max(1, p.shape[0]))
                maxT = max(maxT, p.shape[0])
            arr = np.zeros((len(pieces), maxT, pieces[0].shape[1]), np.float32)
            for k, p in enumerate(pieces):
                arr[k, : p.shape[0]] = p
            logits = self._run(self._feed(arr, lengths))
            for k, (s, e) in enumerate(group):
                L = lengths[k]
                text, tag = ctc_decode(logits[k, :L].argmax(-1), self.tokens)
                if text:
                    out.append({"start": round(s, 2), "end": round(e, 2),
                                "text": text, "lang": tag_to_lang(tag)})
            if on_progress:
                on_progress(min(i + bs, total), total, 0.0)
        return out

    def probe_lang(self, audio_slice):
        """对一小段音频解码，返回模型自己判出的语种标记（不塞 language 强制）。

        ★ 2026-11-15：静音/近静音必须先挡掉。实测纯静音（rms=0）喂进去，模型照样
          吐 `<|zh|>` —— 它对无声输入会硬猜一个语种。之前 0.2s 静音测试因此
          返回 zh 而不是 None，把「静音素材」误判成中文课。
          门限取 SILENT_RMS=0.003：实测真实中文课 rms=0.1737、中韩混合解说
          rms=0.0988，都远高于它；纯静音是 0。
        """
        if audio_slice is None or len(audio_slice) < self.rate * 0.1:
            return None
        arr_f = np.asarray(audio_slice, dtype=np.float32)
        if float(np.sqrt(np.mean(arr_f.astype(np.float64) ** 2))) < SILENT_RMS:
            return None
        feats = self.frontend.prepare(audio_slice)
        if feats.shape[0] < 2:
            return None
        arr = feats[None]
        logits = self._run(self._feed(arr, [feats.shape[0]]))
        _, tag = ctc_decode(logits[0].argmax(-1), self.tokens)
        return tag_to_lang(tag)
