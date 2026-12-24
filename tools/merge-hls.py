#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
学习通学伴 · HLS 分段合并（直播抓取用）
================================================================
把已经下载到本地的 HLS 分段（.ts）合并成单个媒体文件，
供后续 faster-whisper 转写。

用法：
  python merge-hls.py <分段目录> <输出.ts>

原理：
  HLS（MPEG-TS）分段的 PTS/DTS 是**全局连续**的（规范要求），
  所以直接按文件名顺序二进制拼接即为完整连续流，不需要重封装。
  输出 .ts 可直接被 PyAV / faster-whisper 打开。

  实测依据（2026-11-03，Apple 公开测试流）：
    seg0 dts 900000→1438500；seg1 1440000→1978500；seg2 1980000→2518500
    三文件拼接后 PyAV 打开：1080 包、18 秒、dts 无断裂。

环境要求：仅 Python 3（不需要 PyAV）。
"""
import os
import re
import sys


def list_segments(seg_dir):
    """返回按自然数字序排列的分段文件路径列表。"""
    items = []
    for name in os.listdir(seg_dir):
        full = os.path.join(seg_dir, name)
        if not os.path.isfile(full):
            continue
        m = re.search(r"\d+", name)
        num = int(m.group(0)) if m else 10**12
        items.append((num, full, name))
    items.sort(key=lambda x: (x[0], x[2]))
    return [p for _, p, _ in items]


def merge(seg_dir, out_file):
    segs = list_segments(seg_dir)
    if not segs:
        raise SystemExit("分段目录为空，没有可合并的文件: " + seg_dir)

    # 检查第一个分段是不是 0x47 开头（MPEG-TS sync byte），给个明确报错
    with open(segs[0], "rb") as f0:
        head = f0.read(4)
    if head and head[0] != 0x47:
        raise SystemExit("分段 0 不是 MPEG-TS 格式（sync byte 缺失）: " + segs[0])

    total = 0
    with open(out_file, "wb") as out:
        for seg in segs:
            with open(seg, "rb") as f:
                while True:
                    chunk = f.read(4 * 1048576)  # 4MB 缓冲
                    if not chunk:
                        break
                    out.write(chunk)
                    total += len(chunk)

    if total <= 0:
        raise SystemExit("合并结果为空文件")
    print(f"合并完成: {len(segs)} 段 → {out_file} ({total / 1048576:.1f} MB)")


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    seg_dir = sys.argv[1]
    out_file = sys.argv[2]
    if not os.path.isdir(seg_dir):
        raise SystemExit("分段目录不存在: " + seg_dir)
    try:
        merge(seg_dir, out_file)
        return 0
    except SystemExit as e:
        print("merge-hls:", e, file=sys.stderr)
        return 1
    except Exception as e:
        print("merge-hls 失败:", e, file=sys.stderr)
        import traceback
        traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
