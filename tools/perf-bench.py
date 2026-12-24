"""
三模式性能基准测试（2026-10-26 用户需求）

用户原话：
  「以后打开应用开始转码前先出现一个弹窗，提示开始转码前先做一次性能测试，
   看3种模式哪种合适，并把测试结果展示出来和模式选择框展示出来
   并推荐用户选择哪种模式，比如你刚刚做的那个测试，结果是GPU最强，
   就在弹出页面上提示用户可以选择纯GPU模式，
   但仅仅只做推荐，用户想选择其他模式还是可以自行选择自己想要的模式，
   记住我们只做推荐不需要写不推荐的备注说明」

★ 2026-11-15 改：测的必须是用户真正会走的转写路径。
  主引擎已经是 SenseVoice（zh/en/ja/ko/yue 五种语种都走它，whisper 只在中英文
  之外的语种才用），所以性能测试必须按 SenseVoice 的三档配置测，否则测出来的
  数字与用户实际体验无关。

  三档参数与 app/core/capture.js 里 accelMode → --device 的映射对齐：
    cpu    → --device cpu   （CPUExecutionProvider + int8 模型）
    gpu    → --device dml   （强制 DirectML + fp32 模型，缺组件直接报错）
    auto   → --device auto  （有 DirectML 用显卡，否则退回 CPU）
  ★ 2026-12-15：每档走 transcribe.py --serve 常驻协议（与生产一致），
    load 单独记录、不计入 wall；正式计时前先预热一次（首轮推理/算子编译偏慢）。
    timing 字段固定为 "warm"，供 app/main.js 识别新口径、让旧冷计时缓存失效。

输出 JSON：{ ok, dur, timing, modes: [{ id, label, wall, rtf, segs, ok, load, err, engine, provider }],
            recommend, gainVsSecond, media }

用法：python _perf_bench.py <音频路径> [--out json路径]
"""
import os
import sys
import json
import time
import queue
import threading
import subprocess
import argparse


# ★ 2026-11-15：stderr 里混着两种东西 —— 真正的失败原因，和一串
#   「[transcribe] 加速档位｜balanced（空闲占60%）…」的进度日志。
#   原来直接取最后 300 字，拿到的常是进度日志的尾巴或者 traceback 中段，
#   界面就显示成半截乱码。这里优先挑带失败关键词的那一行。
_ERR_HINTS = ("失败", "错误", "Error", "error:", "Traceback", "缺少", "不可用",
              "No such", "Errno", "Exception", "超时", "not found")


def _clean_reason(raw, limit=160):
    lines = [s.strip() for s in (raw or "").replace("\r", "").split("\n")]
    lines = [s for s in lines if s]
    if not lines:
        return ""
    picked = [s for s in lines if any(h in s for h in _ERR_HINTS)]
    txt = picked[-1] if picked else lines[-1]
    if txt.startswith("[transcribe]"):
        txt = txt[len("[transcribe]"):].strip()
    return txt[:limit]


def _pump_lines(stream, sink):
    """后台逐行读管道，避免 stdout/stderr 写满导致子进程卡死。"""
    try:
        for line in iter(stream.readline, ""):
            sink(line)
    except Exception:
        pass


def _reader_queue(stream):
    """后台线程读取 stdout 行并送入队列；EOF 时放入 None 哨兵。"""
    q = queue.Queue()

    def _run():
        _pump_lines(stream, lambda line: q.put(line))
        q.put(None)

    threading.Thread(target=_run, daemon=True).start()
    return q


def _next_json(q, deadline):
    """取下一个 JSON 对象。返回 dict；超时 None；EOF False。"""
    while True:
        remain = deadline - time.time()
        if remain <= 0:
            return None
        try:
            line = q.get(timeout=remain)
        except queue.Empty:
            return None
        if line is None:
            return False
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except Exception:
            continue
        if isinstance(obj, dict):
            return obj


def _kill_quiet(proc):
    try:
        if proc.stdin:
            proc.stdin.write(json.dumps({"cmd": "exit"}) + "\n")
            proc.stdin.flush()
    except Exception:
        pass
    try:
        proc.wait(timeout=5)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _bench_one(py, tp, media, sv_dir, device, speed, timeout, out_json, warm_json):
    """跑一档：常驻进程加载一次模型，预热一次后测正式单次转写耗时（不含加载）。"""
    cmd = [py, tp, "--serve", "--out", out_json,
           "--language", "auto", "--device", device, "--speed", speed]
    if sv_dir:
        cmd += ["--sensevoice-dir", sv_dir]
    result = {"wall": 0.0, "segs": 0, "ok": False, "engine": "", "provider": "",
              "load": 0.0, "err": "失败"}
    proc = None
    try:
        proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
        )
        q = _reader_queue(proc.stdout)
        err_lines = []
        threading.Thread(target=_pump_lines, args=(proc.stderr, err_lines.append), daemon=True).start()

        # 1) 等 ready 行（provider/load_secs），最多 120 秒（与单档 timeout 取小）
        ready = _next_json(q, time.time() + min(120, max(1, int(timeout))))
        if ready is None:
            result["err"] = "模型加载超时"
            return result
        if ready is False:
            result["err"] = _clean_reason("".join(err_lines)) or "(无输出)"
            return result
        if not ready.get("ok") or not ready.get("ready"):
            result["err"] = _clean_reason(str(ready.get("error") or "")) or "模型预加载失败"
            return result
        result["load"] = round(float(ready.get("load_secs") or 0), 1)
        ready_provider = str(ready.get("provider") or "")
        result["provider"] = ready_provider

        # 2) 预热一次（丢弃）：首轮推理会包含 DML 首次编译/缓存开销
        try:
            proc.stdin.write(json.dumps({"media": media, "out": warm_json}, ensure_ascii=False) + "\n")
            proc.stdin.flush()
        except Exception as exc:
            result["err"] = "写入常驻进程失败: %s" % str(exc)[:100]
            return result
        warm_resp = _next_json(q, time.time() + max(1, int(timeout)))
        if warm_resp is None:
            result["err"] = "预热超时"
            return result
        if warm_resp is False:
            result["err"] = _clean_reason("".join(err_lines)) or "(无输出)"
            return result
        if not warm_resp.get("ok"):
            result["err"] = _clean_reason(str(warm_resp.get("error") or "")) or "预热失败"
            return result
        err_lines.clear()

        # 3) 正式计时：发任务 → 收到结果行（不含模型加载）
        t0 = time.time()
        try:
            proc.stdin.write(json.dumps({"media": media, "out": out_json}, ensure_ascii=False) + "\n")
            proc.stdin.flush()
        except Exception as exc:
            result["err"] = "写入常驻进程失败: %s" % str(exc)[:100]
            return result
        resp = _next_json(q, time.time() + max(1, int(timeout)))
        result["wall"] = round(time.time() - t0, 1)
        if resp is None:
            result["err"] = "超时"
            return result
        if resp is False:
            result["err"] = _clean_reason("".join(err_lines)) or "(无输出)"
            return result
        if not resp.get("ok"):
            result["err"] = str(resp.get("error") or "转写失败")[:160]
            return result

        try:
            with open(out_json, encoding="utf-8") as fh:
                j = json.load(fh)
            result["ok"] = bool(j.get("ok"))
            result["segs"] = len(j.get("segments") or [])
            result["engine"] = str(j.get("engine") or "")
            result["provider"] = str(j.get("provider") or ready_provider)
            if result["ok"]:
                result["err"] = ""
            else:
                result["err"] = str(j.get("error") or "转写失败")[:160]
        except Exception as exc:
            result["err"] = str(exc)[:120]
        return result
    except Exception as exc:
        result["err"] = str(exc)[:150]
        return result
    finally:
        if proc is not None:
            _kill_quiet(proc)
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    if stream:
                        stream.close()
                except Exception:
                    pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("media")
    ap.add_argument("--out", required=True)
    ap.add_argument("--model-dir", default="")
    ap.add_argument("--speed", default="balanced")
    ap.add_argument("--timeout", type=int, default=900)
    args = ap.parse_args()

    here = os.path.dirname(os.path.abspath(__file__))
    tp = os.path.join(here, "transcribe.py")
    py = sys.executable

    # ★ 2026-11-15：whisper 已删除，模型目录只可能是 SenseVoice 那个。
    #   main.js 传来的 --model-dir 是 pickModelDir() 的结果（现在指向 sensevoice-small），
    #   这里只把它当 SenseVoice 目录用，不再有 whisper 的 large-v3-turbo 默认值。
    sv_dir = (args.model_dir or "").strip()

    # 音频时长
    dur = 0.0
    try:
        import av
        with av.open(args.media) as c:
            if c.duration:
                dur = float(c.duration) / av.time_base
    except Exception:
        pass

    # ★ 2026-12-15 改：与生产常驻路径（asr-worker.js → transcribe.py --serve）一致。
    #   每档启一个常驻进程：模型只加载一次（load 单独记录，不计入 wall），
    #   先预热一次（首轮 DML 推理/算子编译偏慢），再测正式单次转写耗时。
    #   三档映射：cpu → provider=cpu（int8 模型）；gpu → provider=dml（强制 DirectML，
    #   缺组件直接失败不静默降级）；auto → provider=auto（有 DirectML 用显卡，否则 CPU）。
    MODES = [
        ("cpu", "仅 CPU", "cpu"),
        ("gpu", "仅 GPU", "dml"),
        ("parallel", "自动分配", "auto"),
    ]

    results = []
    for mid, label, device in MODES:
        # 进度输出（main.js 用 /=== (.+?) ===/ 解析成「正在测 XX…」）
        sys.stdout.write("=== %s ===\n" % label)
        sys.stdout.flush()
        out_json = os.path.join(os.environ.get("TEMP", "."), "sb-perf-%s-%d.json" % (mid, os.getpid()))
        warm_json = os.path.join(os.environ.get("TEMP", "."), "sb-perf-%s-%d-warm.json" % (mid, os.getpid()))
        for tmp in (out_json, warm_json):
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:
                pass
        r = _bench_one(py, tp, args.media, sv_dir, device, args.speed, args.timeout, out_json, warm_json)
        sys.stdout.write("=== %s 完成（%.1fs） ===\n" % (label, r["wall"]))
        sys.stdout.flush()
        for tmp in (out_json, warm_json):
            try:
                if os.path.exists(tmp):
                    os.remove(tmp)
            except Exception:
                pass
        wall = r["wall"]
        results.append({
            "id": mid,
            "label": label,
            "wall": round(wall, 1),
            "rtf": round(wall / dur, 4) if dur > 0 else 0,
            "segs": r["segs"],
            "ok": r["ok"],
            "engine": r["engine"],
            "provider": r["provider"],
            "load": r["load"],
            "err": r["err"],
        })

    # ── 推荐逻辑：按实测去掉失败项，取最快（速度优先，语义不变） ──
    # ★ 2026-12-06 补 recGpu：推荐**仍然只看耗时**（用户原话「推荐最快的」），
    #   但必须如实告诉界面「这一档实测到底跑在显卡上还是 CPU 上」。
    #   起因（已真机复现）：拿不到 fp32 模型时，「仅 GPU」档会在
    #   asr_sv_onnx.py 的 use_dml 条件处静默回落 CPU，而 int8 比 fp32 快 ——
    #   于是它跑得比纯 CPU 档还快、把「推荐」拿走，引擎列却写着 CPU，
    #   用户应用后以为在用显卡，实际全程 CPU。
    #   注意：**不按「有没有 GPU 档」去改变推荐结果** —— 那样会在 GPU 更慢的
    #   机器上推荐一个更慢的模式（实测 cpu 13.9s vs 有 DML 的 14.2s），
    #   等于用「看起来更快」换「实际更慢」，是更严重的说谎。
    def _on_gpu(row):
        # 判据与渲染层 isGpuProv（app/renderer/app.js）保持同一份名单，
        # 否则将来接 OpenVINO/CoreML/ROCm 会出现「表格说显卡、结论说回落」的分叉。
        _p = str(row.get("provider") or "").lower()
        return any(k in _p for k in ("dml", "cuda", "rocm", "openvino", "coreml"))

    good = [r for r in results if r["ok"]]
    recommend = ""
    gain = 0.0
    rec_gpu = False
    if good:
        fast = min(good, key=lambda r: r["wall"])
        recommend = fast["id"]
        # 推荐的那一档实测用的什么执行设备（不是「本机有没有显卡」）
        rec_gpu = _on_gpu(fast)
        # 相对第二快省多少
        others = [r for r in good if r["id"] != fast["id"]]
        seconds = sorted([r["wall"] for r in others])
        gain = round(seconds[0] - fast["wall"], 1) if seconds else 0.0

    out = {
        "ok": bool(good),
        "dur": round(dur, 1),
        # 2026-12-15：计时口径 = warm（模型加载后、预热一次后的单次转写耗时）
        "timing": "warm",
        "modes": results,
        "recommend": recommend,
        "gainVsSecond": gain,
        # 被推荐那一档实测是否真跑在加速设备上；false = 它其实跑在 CPU 上
        "recGpu": rec_gpu,
        "media": os.path.basename(args.media),
        # 2026-11-15：素材换成真实语音后 segs 应大于 0。若为 0 说明这一档
        # 的音频根本没转出内容（语种判错 / 模型异常），不能再当"正常"糊过去。
        "note": ("素材为真实语音（%s）。segs 为 0 表示该档没转出内容，建议重测。"
                 % os.path.basename(args.media)) if good else "",
    }
    # ★ 2026-11-15：三档全失败时，界面原来只显示「测试失败：原因未知」，
    #   因为 ok=false 却没有 err 字段。这里把最快失败的那条原因提上来，
    #   并按「素材读不了 / 模型没装 / 转写内核起不来」粗分类，方便界面给人话。
    if not good:
        reasons = [m["err"] for m in results if m.get("err")]
        out["err"] = reasons[0] if reasons else "三种模式都没测出结果"
        low = out["err"].lower()
        if ("no such file" in low) or ("errno 2" in low) or ("无法读取" in out["err"]):
            out["errKind"] = "media"
        elif ("模型" in out["err"]) or ("model" in low) or (".onnx" in low):
            out["errKind"] = "model"
        else:
            out["errKind"] = "engine"
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
