# -*- coding: utf-8 -*-
"""视频抽帧：seek 跳帧 + 去重（纯 PyAV + numpy，无 ffmpeg 命令行）。

流程（2026-12-01 重构，两次实测教训）：
  ① 按目标时间点 seek 取候选帧（比全解码快 24~86 倍：121s 视频 102s → 1.2s）；
  ② 对候选帧做全局/局部签名 → 去重（与已保留帧比较，太像就丢）；
  ③ 去重丢多了就**从备选队列继续补**，直到凑够或候选耗尽；
  ④ 最后按目标均匀位置**保底**，保证覆盖全片（防止去重把后半段全吃掉）。
"""
import sys, os, json
import av
import numpy as np


def _sig(frame, size):
    return frame.reformat(width=size, height=size, format='gray').to_ndarray()


def _gdiff(a, b, thr=25):
    return float((np.abs(a.astype(np.int16) - b.astype(np.int16)) > thr).mean())


def _lchange(a, b, thr=80):
    ai = a.astype(np.int16); bi = b.astype(np.int16)
    core = np.abs(ai - bi) > thr
    if not core.any():
        return core
    out = core.copy()
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dy or dx:
                out &= np.abs(ai - np.roll(np.roll(bi, dy, 0), dx, 1)) > thr
    return out


def _enc(frame, width, quality):
    tw = max(2, min(width, frame.width)) // 2 * 2
    th = max(2, int(frame.height * tw / frame.width)) // 2 * 2
    e = av.CodecContext.create('mjpeg', 'w')
    e.width, e.height = tw, th
    e.pix_fmt = 'yuvj420p'
    e.options = {'quality': str(quality)}
    return b''.join(bytes(p) for p in e.encode(frame.reformat(width=tw, height=th, format='yuvj420p')))


def grab(c, st, want):
    """seek 到 want 秒，返回该处第一帧（不解全片）"""
    tb = float(st.time_base)
    try:
        c.seek(int(want / tb), stream=st)
        for f in c.decode(st):
            return f
    except Exception:
        return None
    return None


def run(src, outdir, max_frames=12, width=1152, quality=82,
        dedup=True, dedup_thr=8, local_thr=80, scene_thr=0.28):
    os.makedirs(outdir, exist_ok=True)
    with av.open(src) as c:
        st = c.streams.video[0]
        dur = float(st.duration * st.time_base) if st.duration else 0.0
    if dur <= 0:
        return {'ok': False, 'error': '无法读取时长'}

    step = dur / max_frames
    # ★★ 两阶段采样（2026-12-01 最终修正）：
    #   之前把「每格的 5 个备选」按顺序铺成一个长计划、取满 12 帧就 break，
    #   结果前 2~3 格就把配额用光 → 覆盖率只有 33~58%。
    #   正确做法：**第 1 轮每格只取 1 帧**（保证覆盖全片），
    #   第 2 轮起才对「还空着的格」补备选（处理 seek 落到同一 I 帧、或去重丢弃）。
    plan = []
    for k in (0.5, 0.2, 0.8, 0.35, 0.65):
        for i in range(max_frames):
            t = (i + k) * step
            if 0.02 < t < dur - 0.02:
                plan.append((i, t))
    # 按「轮次优先」排序：先所有 i 的 k=0.5，再 k=0.2 …
    plan.sort(key=lambda x: (list((0.5, 0.2, 0.8, 0.35, 0.65)).index(round(x[1] / step - x[0], 2)), x[0]))

    kept = []
    stats = {}
    with av.open(src) as c:
        st = c.streams.video[0]
        tb = float(st.time_base)
        seen_ts = set()
        filled = set()          # 已经取到帧的「格」编号
        for slot, want in plan:
            if len(kept) >= max_frames:
                break
            if slot in filled:
                continue        # 这一格已有帧，跳过它的备选
            f = grab(c, st, want)
            if f is None:
                continue
            ts = round(float(f.pts * tb) if f.pts is not None else want, 2)
            if ts in seen_ts:
                continue
            seen_ts.add(ts)

            s16, s128 = _sig(f, 16), _sig(f, 128)
            # 去重：与已保留帧几乎相同则跳过。
            # ★ 2026-12-01 关键修正：只看「内容相同」会把整段静态画面全丢弃，
            #   导致帧数凑不满、只能靠备选点乱跳（实测覆盖率掉到 50%）。
            #   改为双约束——**内容相同 且 时间靠得近** 才丢：
            #   间隔已经超过 min_keep_gap 的，即使画面一样也保留（它就是这段时间的代表帧）。
            if dedup and kept:
                min_keep_gap = max(1.0, dur / max(max_frames, 1) * 0.55)
                dup = any(
                    _gdiff(s16, k['s16']) * 100 < dedup_thr and abs(ts - k['ts']) < min_keep_gap
                    for k in kept
                )
                if dup:
                    stats['dup-skip'] = stats.get('dup-skip', 0) + 1
                    continue

            # 判定来源：与上一保留帧比较
            reason = 'gap'
            if kept:
                if _gdiff(s16, kept[-1]['s16']) >= scene_thr:
                    reason = 'scene'
                else:
                    for k in kept[-4:]:
                        m = _lchange(s128, k['s128'], local_thr)
                        if m.any() and 0.0005 < float(m.mean()) < 0.35:
                            g = m.reshape(16, 8, 16, 8).mean(axis=(1, 3))
                            if g.max() * 64 >= 6:
                                reason = 'local'
                                break

            buf = _enc(f, width, quality)
            if not buf:
                continue
            filled.add(slot)
            name = 'f%02d_%s.jpg' % (len(kept) + 1, ('%08.2f' % ts).replace('.', '_'))
            open(os.path.join(outdir, name), 'wb').write(buf)
            kept.append({'ts': ts, 's16': s16, 's128': s128,
                         'rec': {'idx': len(kept) + 1, 'ts': ts, 'file': name,
                                 'bytes': len(buf), 'reason': reason}})
            stats[reason] = stats.get(reason, 0) + 1

    for k in kept:
        k.pop('s16', None); k.pop('s128', None)
    frames = [k['rec'] for k in kept]
    span = (frames[-1]['ts'] - frames[0]['ts']) if len(frames) > 1 else 0
    return {'ok': True, 'src': os.path.basename(src), 'duration': round(dur, 2),
            'saved': len(frames), 'stats': stats,
            'coverage': round(span / dur, 3) if dur else 0,
            'avgGapSec': round(dur / max(len(frames), 1), 1),
            'frames': frames, 'outdir': outdir, 'mode': 'seek'}


if __name__ == '__main__':
    s = sys.argv[1]
    o = sys.argv[2] if len(sys.argv) > 2 else '_lab/frames'
    n = int(sys.argv[3]) if len(sys.argv) > 3 else 12
    print(json.dumps(run(s, o, max_frames=n), ensure_ascii=False))