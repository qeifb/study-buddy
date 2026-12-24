# -*- coding: utf-8 -*-
"""本地 OCR 辅助脚本（RapidOCR / onnxruntime）：把帧图里的文字抽成一行文本，仅用于术语/文字校对。
用法：python ocr_local.py <图片路径>  （PYTHONPATH 指向应用安装的隔离目录 tools/ocr_py）
输出：最后一行 JSON {"ok": true, "text": "..."} 或 {"ok": false, "error": "..."}
"""
import io
import json
import sys
import contextlib


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "no-input"}, ensure_ascii=False))
        return
    img = sys.argv[1]
    try:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            from rapidocr_onnxruntime import RapidOCR
            engine = RapidOCR()
            result, _elapse = engine(img)
        lines = []
        if result:
            for item in result:
                if not item or len(item) < 2:
                    continue
                text = str(item[1] or "").strip()
                if text:
                    lines.append(text)
        joined = " ".join(lines).strip()[:800]
        print(json.dumps({"ok": bool(joined), "text": joined}, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(exc)[:240]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
