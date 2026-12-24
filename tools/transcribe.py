#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""用 SenseVoice-Small 把任意音视频文件转写成带时间戳的分段文本。

★ 2026-11-15 用户决策：**放弃 whisper large-v3-turbo**。
  原话：「我现在要放弃whisper large-v3-turbo，因为99种语言对日常来说根本用不上
  还占空间，5种语言包含中英文就差不多了，中文准确率13.1%我们的流程 还有一步
  AI检测兜底还可以进一步降低」

  所以本文件现在只有一条通路：SenseVoice（zh / yue / en / ja / ko 五种语种）。
  不再有「其它语种回落 whisper」的分支 —— 检测到 5 种之外的语种时如实报错，
  而不是假装能转。

  whisper 的历史数据留在这里，供以后判断这个决定是否仍然成立：
    68.1s 中文课程语料（206 标准字）
      whisper large-v3-turbo 单条 int8    30.7s   CER 17.0%
      whisper batch8 + no_repeat_ngram    24.8s   CER 18.4%
      SenseVoice-Small int8                2.8s   CER 14.1%
    1 小时语料：whisper 单条约 25 分钟；SenseVoice 约 1.4 分钟。

用法:
    python transcribe.py <media> --out result.json [--language auto] [--device auto]

输出 JSON:
    { "ok": true, "engine": "sensevoice", "language": "zh", "duration": 950.0,
      "device": "gpu", "provider": "DmlExecutionProvider", "elapsed": 5.2,
      "segments": [{"start": 0.0, "end": 4.2, "text": "..."}], "text": "全文" }

依赖：tools/vendor（kaldi_native_fbank 特征 + onnxruntime-directml），不装 pip 包。
"""
import argparse
import json
import os
import sys
import time

# SenseVoice 模型绑定的 5 种语种（与 asr_sensevoice.SUPPORTED 一致）
SUPPORTED_LANGS = ("zh", "yue", "en", "ja", "ko")


def log(msg):
    print("[transcribe] %s" % msg, file=sys.stderr, flush=True)


def _ensure_has_audio(media):
    """检查文件是否含音频流；没有就抛出可读错误。

    2026-11-12 新增。为什么必须单独预检：
      PyAV 在 `streams.audio[0]` 遇到空元组时抛的是
      `IndexError: tuple index out of range` —— 这条信息里既没有"音频"
      也没有文件名，用户看到只会以为是程序 bug，无法判断是素材问题。
      提前判空后，能明确告诉他"这个视频没有音轨"。
    """
    try:
        import av  # noqa: PLC0415
        with av.open(media) as c:
            if not list(c.streams.audio):
                raise RuntimeError(
                    "这个文件里没有音频流（可能只有画面没有声音）。"
                    "请换一个有讲解声音的视频，或先确认原视频本身有音轨。"
                )
    except RuntimeError:
        raise
    except ImportError as exc:
        # ★ 2026-11-16 修（缺陷 AH 的连带）：缺 PyAV 时不能甩锅给用户的文件。
        #   安装脚本曾把 av 卸掉，这里就会冒出 No module named 'av'，
        #   而原提示说"可能文件损坏或编码不受支持"——用户会去怀疑自己的视频。
        raise RuntimeError(
            "系统环境不完整（缺 PyAV，无法解码音频）：%s。\n"
            "请到 设置 → 其他设置 → 配置系统环境，点击「下载引擎」一键配置后再试。" % exc
        )
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(
            "无法读取这个媒体文件的音视频流（可能文件损坏或编码不受支持）：%s" % exc
        )


# ══════════════════════════════════════════════════════════════
# 转码速度档位（2026-10-25 用户要求）
#
# 用户原话：「不要占用我运行的软件太多，但可以在不卡的情况下多占用一点…最多占用
#   空闲的cpu使用率的80%（注意是只算空闲的cpu，比如现在cpu正在使用20%，那按80%
#   来算最高仅占用64%）…做三个选项：性能优先/平衡模式/静音模式」
#
# 实测数据（12 逻辑核，60s 中文语音，whisper 时代测得，仅作线程数映射依据）：
#   threads=2  → CPU 25%,  27.0s
#   threads=4  → CPU 40%,  18.9s
#   threads=6  → CPU 55%,  16.2s
#   threads=12 → CPU 94%,  14.7s
#
# ★ 2026-11-15：现在这个档位作用在 SenseVoice 的 onnxruntime
#   intra_op_num_threads 上（原来 SenseVoice 写死 max(4, cpu//2)，
#   于是用户设「静音模式」对它完全无效 —— 又是一个"设置管不到新引擎"的坑）。
# ══════════════════════════════════════════════════════════════
SPEED_PROFILES = {
    "performance": 0.80,   # 性能优先：占用空闲 CPU 的 80%
    "balanced": 0.60,      # 平衡模式：60%（默认）
    "quiet": 0.40,         # 静音模式：40%
}


def _cpu_busy_percent(sample_ms=200):
    """读当前系统 CPU 占用率（0-100）。Windows 用 GetSystemTimes。"""
    try:
        import ctypes
        from ctypes import wintypes

        class FT(ctypes.Structure):
            _fields_ = [("lo", wintypes.DWORD), ("hi", wintypes.DWORD)]

        def iv(ft):
            return (ft.hi << 32) | ft.lo

        def read():
            i, k, u = FT(), FT(), FT()
            ctypes.windll.kernel32.GetSystemTimes(
                ctypes.byref(i), ctypes.byref(k), ctypes.byref(u)
            )
            return iv(i), iv(k), iv(u)

        i0, k0, u0 = read()
        time.sleep(sample_ms / 1000.0)
        i1, k1, u1 = read()
        idle = i1 - i0
        total = (k1 - k0) + (u1 - u0)
        if total <= 0:
            return 0.0
        return max(0.0, min(100.0, (total - idle) / total * 100.0))
    except Exception:
        return 0.0


def _pick_cpu_threads(speed, logical_cpus):
    """按「空闲占用比例」反算该用几个线程。

    设当前系统占用 U（0-100），空闲 = 100-U，
    目标总占用 T = U + (100-U) * ratio。
    再按实测映射：threads ≈ logical * T / 100（实测偏高约 8%，取保守）。
    """
    ratio = SPEED_PROFILES.get(speed, 0.60)
    busy = _cpu_busy_percent()
    target_total = busy + (100.0 - busy) * ratio
    target_total = max(10.0, target_total - 8.0)
    threads = int(round(logical_cpus * target_total / 100.0))
    threads = max(1, min(logical_cpus, threads))
    log(
        "加速档位｜%s（空闲占%d%%）｜当前CPU占用%.0f%% → 目标总占用%.0f%% → 使用 %d/%d 线程"
        % (speed, ratio * 100, busy, target_total, threads, logical_cpus)
    )
    return threads


# ══════════════════════════════════════════════════════════════
# SenseVoice 分支
# ══════════════════════════════════════════════════════════════

SENSEVOICE_DIRNAME = "sensevoice-small"


def _sensevoice_model_dir(models_dir=None):
    """找 SenseVoice 模型目录；没装就返回 None（调用方报"模型未安装"）。"""
    try:
        here = os.path.dirname(os.path.abspath(__file__))
        base = models_dir or os.path.join(here, "models")
    except Exception:
        return None
    for name in (SENSEVOICE_DIRNAME, "SenseVoice-Small"):
        d = os.path.join(base, name)
        # ★ am.mvn 必须一起判：自建前端缺它会把正常语音判成 <|nospeech|>，
        #   输出空字符串，而界面上看不出任何异常。
        if (os.path.exists(os.path.join(d, "tokens.txt"))
                and os.path.exists(os.path.join(d, "am.mvn"))
                and (os.path.exists(os.path.join(d, "model.int8.onnx"))
                     or os.path.exists(os.path.join(d, "model.fp32.onnx"))
                     or os.path.exists(os.path.join(d, "model.onnx")))):
            return d
    return None


def _provider_for_device(device):
    """--device → SenseVoice provider（单次与常驻两条路径共用同一份映射）。

    cpu            → cpu  强制 CPU
    dml / directml → dml  强制 DirectML，EP 不可用直接报错（不静默降级）
    auto           → auto 有 DirectML 且 fp32 在就用显卡，否则 CPU
    cuda           → auto 旧参数兼容（旧版本把 cuda 当 auto 用）
    环境变量 STUDY_SENSEVOICE_PROVIDER 仅对 --device auto（或未指定）生效（调试/测试用）；
    --device cpu/dml 是强制档，不被环境变量覆盖。
    """
    env = (os.environ.get("STUDY_SENSEVOICE_PROVIDER") or "").strip().lower()
    d = (device or "auto").strip().lower()
    # 强制档（cpu / dml）不可被环境变量覆盖：设置里选「仅 GPU」时必须真的走 DirectML，
    # 否则残留 STUDY_SENSEVOICE_PROVIDER=cpu 会让「仅 GPU」静默跑 CPU 且不报错。
    # 环境变量只用于 auto（或未指定）时的调试/测试。
    if d not in ("cpu", "dml", "directml"):
        if env:
            return env
    if d == "cpu":
        return "cpu"
    if d in ("dml", "directml"):
        return "dml"
    return "auto"


def _run_sensevoice(model_dir, media, language, num_threads=4, device="auto") -> tuple:
    """用 SenseVoice 转写；返回 (segments, info_dict)。

    language 为 None/'auto' 时用模型自带语种识别。
    info_dict 里的 language 是最终判定语种，调用方据此判断是否该报"不支持"。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from asr_sensevoice import SenseVoiceEngine, SUPPORTED  # noqa: PLC0415

    _ensure_has_audio(media)
    log("SenseVoice｜加载模型")
    t_load = time.time()
    # ★ 让设置里的 accelMode 真正管到 SenseVoice（映射见 _provider_for_device）：
    #   cpu → 强制 CPU；dml → 强制 DirectML；auto → 有显卡用显卡，否则 CPU。
    _prov = _provider_for_device(device)
    eng = SenseVoiceEngine(model_dir, num_threads=max(1, int(num_threads)), provider=_prov)
    log("SenseVoice｜模型就绪（%.1fs）· %s" % (time.time() - t_load, eng.provider))
    # DML 会话创建失败会自己退 CPU，这里必须如实报出来，
    # 否则用户只看到变慢、不知道为什么。
    _fb = getattr(eng, "fallback_reason", "") or ""
    if _fb:
        log("SenseVoice｜DML 不可用，已退 CPU（%s）" % _fb)
    log("SenseVoice｜解码音频")
    audio = eng.load_audio(media)
    dur = len(audio) / 16000.0
    if len(audio) == 0:
        raise RuntimeError("音频解码后是空的（文件可能没有声音）。")
    log("SenseVoice｜音频 %.1fs" % dur)

    # 无论调用方有没有指定语种，都要探测一次「是否混合语种」。
    # app/core/capture.js 默认传 --language auto；只要调用方给了具体语种就跳过探测的话，
    # 一段「中文解说 + 韩语采访」的素材会被整段按中文硬转写（实测整块判成 ko、
    # 中文部分全部音译成谚文）。所以：探测永远做，混合时一律交模型逐块自判。
    prof = eng.detect_language_profile(audio)
    mixed = bool(prof.get("mixed"))
    forced = language if (language and language not in ("auto", "")) else None
    primary = prof.get("primary")
    _prov_name = eng.provider or ""
    _is_gpu = "Dml" in _prov_name or "CUDA" in _prov_name
    _base_info = {"duration": dur, "provider": _prov_name, "device": "gpu" if _is_gpu else "cpu"}
    if primary is None:
        log("SenseVoice｜未检测到有效语音（可能是静音或纯音乐）→ 不转写")
        return [], dict(_base_info, language=None, silent=True)
    detected = forced if (forced in SUPPORTED) else primary
    if mixed:
        log("SenseVoice｜语种识别 → %s（检出多语种 %s，逐块自判）"
            % (detected or "未知", "/".join(prof.get("langs") or [])))
    else:
        log("SenseVoice｜语种识别 → %s" % (detected or "未知"))
    if detected not in SUPPORTED:
        return [], dict(_base_info, language=detected)

    def _prog(i, n, t_end):
        log("SenseVoice｜%d/%d 段 · %.0fs" % (i, n, t_end))

    segs = eng.transcribe(audio, language=("auto" if mixed else detected), on_progress=_prog)
    # ★ 2026-11-15（用户要求）：会话建起来了、推理时才失败的场景，降级发生在
    #   transcribe() 内部（见 asr_sv_onnx._run）。这里必须补一次检查，否则
    #   用户只看到变慢、日志里一个字都没有。
    _fb2 = getattr(eng, "fallback_reason", "") or ""
    if _fb2 and _fb2 != _fb:
        log("SenseVoice｜%s" % _fb2)
        _fb = _fb2
    is_gpu = "Dml" in (eng.provider or "") or "CUDA" in (eng.provider or "")
    info = {"duration": dur, "language": detected,
            "provider": eng.provider, "device": "gpu" if is_gpu else "cpu"}
    return segs, info


def _write(out_path, payload):
    with open(out_path, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, ensure_ascii=False)


def _serve_loop(sv_dir, num_threads, device, language):
    """常驻模式：模型只加载一次，之后从 stdin 逐行读任务。

    协议（每行一个 JSON，行内不换行）：
      收到 {"media": "...", "out": "..."} → 转写 → 回 {"ok":true, ...} 或 {"ok":false,"error":...}
      收到 {"cmd": "exit"}                  → 退出

    ★ 为什么值得做：SenseVoice fp32 937MB，单次进程每次都要重载 + 建 DML 会话，
      实测 15.6s（日志「SenseVoice｜模型就绪（15.6s）」）。用户明确抱怨这一步。
      常驻后第二次起这 15.6s 归零。
    ★ 失败不影响正确性：任何异常都只回错误 JSON，不退出循环；
      调用方（capture.js）在常驻通道不可用时会自动回退到单次进程。
    """
    from asr_sensevoice import SenseVoiceEngine  # noqa: PLC0415

    log("SenseVoice｜常驻模式启动，预加载模型（只需一次）")
    t_load = time.time()
    _prov = _provider_for_device(device)
    try:
        eng = SenseVoiceEngine(sv_dir, num_threads=max(1, int(num_threads)), provider=_prov)
    except Exception as exc:  # noqa: BLE001
        # 预加载失败：明确告知，并让调用方回退单次进程（不要静默假装常驻）
        sys.stdout.write(json.dumps({"ok": False, "fatal": True,
                                    "error": "模型预加载失败: %s" % exc}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 1
    log("SenseVoice｜常驻就绪（%.1fs）· %s · 之后每次转写无需重载" % (time.time() - t_load, eng.provider))
    sys.stdout.write(json.dumps({"ok": True, "ready": True, "provider": eng.provider,
                                "load_secs": round(time.time() - t_load, 1)}, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            sys.stdout.write(json.dumps({"ok": False, "error": "任务不是合法 JSON"}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue
        if (req.get("cmd") or "") == "exit":
            break
        media = req.get("media") or ""
        out_path = req.get("out") or ""
        if not media or not out_path:
            sys.stdout.write(json.dumps({"ok": False, "error": "缺 media / out"}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue
        t0 = time.time()
        try:
            _ensure_has_audio(media)
            audio = eng.load_audio(media)
            dur = len(audio) / 16000.0
            if len(audio) == 0:
                raise RuntimeError("音频解码后是空的（文件可能没有声音）。")
            log("SenseVoice｜音频 %.1fs（复用已加载模型）" % dur)
            prof = eng.detect_language_profile(audio)
            lang = (language if (language and language not in ("auto", "")) else None) or prof.get("primary")
            segs = eng.transcribe(audio, language=lang or "auto")
            text = "".join((s.get("text") or "") for s in segs)
            ok_lang = prof.get("primary")
            payload = {"ok": True, "engine": "sensevoice", "language": ok_lang,
                       "device": "gpu" if ("Dml" in (eng.provider or "") or "CUDA" in (eng.provider or "")) else "cpu",
                       "provider": eng.provider, "duration": round(dur, 2),
                       "elapsed": round(time.time() - t0, 1),
                       "segments": segs, "text": text}
            with open(out_path, "w", encoding="utf-8") as fp:
                json.dump(payload, fp, ensure_ascii=False)
            sys.stdout.write(json.dumps({"ok": True, "segments": len(segs), "chars": len(text),
                                        "elapsed": payload["elapsed"], "out": out_path,
                                        "language": ok_lang, "duration": payload["duration"]},
                                        ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception as exc:  # noqa: BLE001
            log("SenseVoice｜常驻转写失败: %s" % str(exc)[:200])
            try:
                _write(out_path, {"ok": False, "error": "SenseVoice 转写失败: %s" % exc})
            except Exception:
                pass
            sys.stdout.write(json.dumps({"ok": False, "error": "SenseVoice 转写失败: %s" % exc}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    log("SenseVoice｜常驻进程退出")
    return 0

def main():
    ap = argparse.ArgumentParser()
    # ★ 2026-11-19：--serve 常驻模式下没有 media（任务从 stdin 来），改为可选；
    #   单次模式在下面显式校验，缺 media 仍照旧报错。
    ap.add_argument("media", nargs="?")
    ap.add_argument("--out", required=True)
    # ★ 保留 --language：capture.js 传 auto。具体值只作为「期望语种」，
    #   探测结果优先（静音素材不能被 CLI 默认的 zh 硬套成中文）。
    ap.add_argument("--language", default="auto")
    ap.add_argument("--device", default=os.environ.get("STUDY_WHISPER_DEVICE", "auto"),
                    help="cpu=强制 CPU；dml=强制 DirectML（不可用直接报错）；auto=有 DirectML 用显卡，否则 CPU（cuda 为旧别名，等价 auto）")
    ap.add_argument("--speed", default=os.environ.get("STUDY_WHISPER_SPEED", "balanced"),
                    help="转码速度: performance=占用空闲CPU的80%%, balanced=60%%, quiet=40%%")
    # 这两个参数现在没有实际作用，但必须继续接受：
    #   ① capture.js 历史上会传 --parallel
    #   ② 外部插件 / 旧脚本可能还在传，直接报 unknown argument 会让它们整条链路崩
    ap.add_argument("--parallel", default="0",
                    help="（已废弃，仅供兼容）SenseVoice 不吃 CPU+GPU 并行")
    ap.add_argument("--model-dir", default=None,
                    help="（已废弃，仅供兼容）whisper 已移除，传了也会被忽略")
    ap.add_argument("--engine", default=os.environ.get("STUDY_ASR_ENGINE", "auto"),
                    help="auto / sensevoice 均可；whisper 已移除，传 whisper 会直接报错")
    ap.add_argument("--sensevoice-dir", default=os.environ.get("STUDY_SENSEVOICE_DIR") or None)
    # ★ 2026-11-19 用户要求「每次转码都要加载 SenseVoice 模型十多秒，能不能优化」：
    #   加常驻模式。单次进程退出后模型就从内存消失，于是每次转码都重载 937MB fp32
    #   + 建 DML 会话（实测 15.6s）。--serve 下引擎只建一次，之后循环收任务。
    ap.add_argument("--serve", action="store_true",
                    help="常驻模式：从 stdin 逐行读 JSON 任务，转写结果逐个回 JSON 行")
    args = ap.parse_args()

    if args.model_dir:
        log("忽略 --model-dir（%s）：whisper 已移除，转写只走 SenseVoice" % args.model_dir)

    engine = (args.engine or "auto").strip().lower()
    if engine == "whisper":
        _write(args.out, {"ok": False,
                          "error": "whisper 引擎已在本版本移除（用户决定只用 SenseVoice）。"
                                   "请不要传 --engine whisper。"})
        return 2

    t0 = time.time()

    # ── 转码速度 → SenseVoice 线程数 ──
    logical = os.cpu_count() or 4
    speed = (args.speed or "balanced").strip().lower()
    if speed not in SPEED_PROFILES:
        speed = "balanced"
    cpu_threads = _pick_cpu_threads(speed, logical)
    if str(args.parallel or "0").strip() in ("1", "true", "True", "yes"):
        log("忽略 --parallel：SenseVoice 不分 CPU+GPU 并行（自动挑一个设备）")

    sv_dir = args.sensevoice_dir or _sensevoice_model_dir()
    if not sv_dir:
        _write(args.out, {"ok": False,
                          "error": "SenseVoice 模型未安装（tools/models/sensevoice-small）。"
                                   "请到设置页点「下载语音模型」。"})
        log("SenseVoice｜模型未安装 → 直接失败（已无 whisper 可回落）")
        return 2

    if getattr(args, "serve", False):
        return _serve_loop(sv_dir, cpu_threads, args.device, args.language)

    if not args.media:
        ap.error("单次模式必须给 media（只有 --serve 常驻模式可以省略）")

    try:
        segs, info = _run_sensevoice(sv_dir, args.media, args.language,
                                     num_threads=cpu_threads, device=args.device)
    except Exception as exc:  # noqa: BLE001
        _write(args.out, {"ok": False, "error": "SenseVoice 转写失败: %s" % exc})
        log("SenseVoice｜失败（%s）" % str(exc)[:200])
        return 3

    # 静音 / 纯音乐：明确判定「没有有效语音」，给空结果而不是当失败
    if info.get("silent"):
        result = {
            "ok": True, "engine": "sensevoice", "language": None,
            "device": info.get("device", "cpu"), "provider": info.get("provider", ""),
            "duration": round(info.get("duration", 0.0), 2),
            "elapsed": round(time.time() - t0, 1),
            "segments": [], "text": "", "silent": True,
        }
        _write(args.out, result)
        log("转写完成｜未检测到有效语音（%.1fs 音频）· %.1fs"
            % (result["duration"], result["elapsed"]))
        return 0

    lang = info.get("language")
    if lang not in SUPPORTED_LANGS:
        # ★ 这里原来是「回落 whisper」。whisper 删掉之后不能再假装能转 ——
        #   如实报错，并说清支持范围，让用户知道是语种问题而不是程序坏了。
        _write(args.out, {
            "ok": False,
            "error": "这段素材的语种是「%s」，SenseVoice 只支持中文/粤语/英文/日文/韩文"
                     "（本版本已移除 whisper，不再支持其它语种）。" % (lang or "未知"),
            "language": lang,
        })
        log("SenseVoice｜语种 %s 不在支持范围（zh/yue/en/ja/ko），本版本无 whisper 可回落" % (lang or "未知"))
        return 4

    result = {
        "ok": True,
        "engine": "sensevoice",
        "language": lang,
        "device": info.get("device", "cpu"),
        "provider": info.get("provider", ""),
        "duration": round(info.get("duration", 0.0), 2),
        "elapsed": round(time.time() - t0, 1),
        "segments": segs,
        "text": "".join(s["text"] for s in segs),
    }
    _write(args.out, result)
    log("转写完成｜%d 段 · %.1fs · SenseVoice/%s"
        % (len(segs), result["elapsed"], result["language"]))
    return 0


if __name__ == "__main__":
    # ★ 2026-11-13 用户报「转码突然报错我并没有退出」，而转写其实已经跑完，
    #   紧接着却 `转写进程退出 code=1`。根因是 `sys.exit(main())` 完全没有异常兜底，
    #   main() 里任何未捕获异常都让 Python 直接崩掉，只往 stderr 打半截 traceback，
    #   主进程 onLog 只截 200 字，真实原因全被切掉。
    #   修法：捕获所有异常，把完整 traceback 与异常消息写进输出 JSON，
    #   保证总有输出文件，避免上层误判为"没产出"。
    _out_path = None
    try:
        if "--out" in sys.argv:
            _out_path = sys.argv[sys.argv.index("--out") + 1]
    except Exception:
        _out_path = None
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as _fatal:  # noqa: BLE001
        import traceback as _tb
        _detail = _tb.format_exc()
        try:
            log("FATAL|%s: %s" % (type(_fatal).__name__, str(_fatal)[:180]))
        except Exception:
            pass
        try:
            sys.stderr.write(_detail)
            sys.stderr.flush()
        except Exception:
            pass
        if _out_path:
            try:
                import json as _json
                _json.dump(
                    {"ok": False,
                     "error": "转写异常（%s）：%s" % (type(_fatal).__name__, str(_fatal)[:300]),
                     "traceback": _detail[-1500:]},
                    open(_out_path, "w", encoding="utf-8"),
                    ensure_ascii=False,
                )
            except Exception:
                pass
        sys.exit(1)
