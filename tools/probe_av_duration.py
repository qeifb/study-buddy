# -*- coding: utf-8 -*-
"""读取媒体文件的时长与流类型（音画同步校验用）。
输出 JSON：{"file":..., "duration":秒, "video":0/1, "audio":0/1}
失败输出 {"file":..., "error":...}；任何异常都不抛给调用方（fwv 只取最后一行 JSON）。
"""
import sys, os, json, av

def probe(p):
    o = {"file": os.path.basename(p)}
    try:
        with av.open(p) as c:
            o["duration"] = round(float(c.duration / av.time_base), 3) if c.duration else 0
            o["video"] = sum(1 for s in c.streams if s.type == "video")
            o["audio"] = sum(1 for s in c.streams if s.type == "audio")
    except Exception as e:
        o["error"] = str(e)[:160]
    return o

if __name__ == "__main__":
    out = [probe(p) for p in sys.argv[1:] if p]
    sys.stdout.write(json.dumps(out, ensure_ascii=False))