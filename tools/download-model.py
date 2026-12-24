#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
学习通学伴 · 语音模型按需下载（模型不随应用内置，首次使用时下载）

★ 2026-11-15 用户决策：放弃 whisper large-v3-turbo（99 种语言日常用不上、
  还占 1.5GB），转写只保留 SenseVoice-Small（中文/粤语/英/日/韩 5 种）。
  这个脚本随之改成只下 SenseVoice 需要的 5 个文件。

为什么要双源混用（实测，不是推断）——单个源都凑不齐 5 个文件：
  hf-mirror.com（csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17）
      tokens.txt             200 text/plain  ✅
      model.onnx             200 CL=937617178  ✅   ← 落盘改名 model.fp32.onnx
      model.int8.onnx        200 CL=239233841  ✅
      am.mvn                 404  ❌
      chn_jpn_yue_eng_ko_spectok.bpe.model  404  ❌
  ModelScope（iic/SenseVoiceSmall）
      am.mvn                 11203  ✅
      chn_jpn_yue_eng_ko_spectok.bpe.model   377341  ✅
      tokens.txt             404  ❌
  huggingface.co 直连 → WinError 10051 网络不可达，完全用不了。

为什么必须两个 onnx 都下：
  · model.fp32.onnx 是 DirectML 的唯一可用精度 —— int8 + DML 会进程级崩溃
    （0xC0000005，try/except 兜不住）；
  · 没有 fp32 时 asr_sv_onnx 会回落 model.onnx，DML 直接不启用；
  · model.int8.onnx 是 CPU 路径用的，比 fp32 快 14%，CER 只差 1 个点。
  所以缺任何一个都不是「还能用」，而是「少一条腿」。

用法：
  python download-model.py --dest <模型目录> [--check]
  python download-model.py --check --dest <模型目录>     # 只检查，不下载

进度输出（主进程按行转发到界面）：
  PROGRESS <已下载字节> <总字节> <文件名>
  DONE <模型目录>
  ERROR <说明>
"""

import argparse
import os
import sys
import time
import urllib.error
import urllib.request

# ── 下载源 ───────────────────────────────────────────────────────────────
# (远端地址, 落盘文件名)。
# ⚠️ hf-mirror 的文件叫 model.onnx，但本项目内部约定叫 model.fp32.onnx
#   （asr_sv_onnx.py 先找 model.fp32.onnx 再回落 model.onnx）。
#   不改名的话 DML 永远不启用，用户装了显卡却只能跑 CPU —— 静默降级最难查。
HF_BASE = ('https://hf-mirror.com/csukuangfj/'
           'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/')
MS_BASE = 'https://modelscope.cn/models/iic/SenseVoiceSmall/resolve/master/'

FILES = [
    (HF_BASE + 'tokens.txt', 'tokens.txt'),
    (MS_BASE + 'am.mvn', 'am.mvn'),
    (MS_BASE + 'chn_jpn_yue_eng_ko_spectok.bpe.model',
     'chn_jpn_yue_eng_ko_spectok.bpe.model'),
    (HF_BASE + 'model.onnx', 'model.fp32.onnx'),
    (HF_BASE + 'model.int8.onnx', 'model.int8.onnx'),
]

# 齐全判据：五个文件都在且非空。只看 onnx 会被「少了 am.mvn」骗过去，
# 那种情况下模型把正常语音判成 <|nospeech|>、输出空字符串，界面看不出异常。
REQUIRED = [name for _url, name in FILES]

# 大文件（进度分母靠它们），用来给用户一个「还要多久」的直觉
BIG_FILES = ('model.fp32.onnx', 'model.int8.onnx')

CHUNK = 1 << 20          # 1MB 一块，够细的进度
TIMEOUT = 60             # 连接超时
RETRIES = 3              # 单文件重试次数

# 整体进度：PROGRESS 必须报「全部文件累计」而不是当前文件。
# 踩坑经过：一开始报单文件进度，小文件每个都瞬间冲到 100%，接着 900MB 的
# fp32 又从 0% 开始 —— 而界面为了不抖动是「只前进不后退」的，于是进度条
# 永远停在 100% 不动，用户看到「100% 但还在下」，比没有进度条更糟。
_total_bytes = 0         # 所有待下文件的总字节
_done_bytes = 0          # 已完成的文件字节（不含正在下的）


def log(msg):
    print(msg, flush=True)


def emit_progress(file_done, file_size, name):
    """报总进度。file_done 是当前文件已下字节，file_size 是它的大小。

    ⚠️ total 未知时必须报 total=0，不能拿 got 当分母。
    2026-11-14 实测踩坑：预取文件大小时 HEAD 偶尔失败，_total_bytes 退化成 0，
    于是第一个样本直接是 100%，后面的真实样本只有 0.0002%。
    而界面为了不抖动是「只前进不后退」的，结果进度条永远卡在 100%。
    报 0 让界面显示「进度未知、已下 X MB」，这是诚实的；编一个分母才是骗人。
    """
    got = _done_bytes + file_done
    total = _total_bytes
    if total <= 0:
        log('PROGRESS %d 0 %s' % (got, name))
        return
    log('PROGRESS %d %d %s' % (min(got, total), total, name))


def is_complete(dest):
    """五个必需文件都在且非空才算齐全（只看 onnx 会被半个文件骗过去）。"""
    missing = []
    for name in REQUIRED:
        p = os.path.join(dest, name)
        if not os.path.isfile(p) or os.path.getsize(p) <= 0:
            missing.append(name)
    return missing


def head_size(url):
    """取文件总字节数。

    ⚠️ 必须用 Range GET，不能用 HEAD。
    实测 ModelScope：HEAD 返回 200，但 Content-Length 是 None，
    于是所有文件大小都算成 0、总分母为 0、进度条退化成「已下载 X MB」。
    改发 Range: bytes=0-0，从 Content-Range: bytes 0-0/1617884929 里取总长。
    """
    req = urllib.request.Request(url, headers={
        'User-Agent': 'Mozilla/5.0',
        'Range': 'bytes=0-0',
    })
    with urllib.request.urlopen(req, timeout=TIMEOUT) as f:
        cr = f.headers.get('Content-Range') or ''
        # 形如 "bytes 0-0/937617178"
        if '/' in cr:
            tail = cr.rsplit('/', 1)[1].strip()
            if tail.isdigit():
                return int(tail)
        return int(f.headers.get('Content-Length') or 0)


def download_one(url, dest, name, expect_size=0):
    """下载单个文件，支持断点续传。

    ⚠️ 必须校验 Content-Type：服务器在路径写错时仍返回 200 + HTML，
    只看状态码会把一个 12KB 的网页存成 onnx，直到加载模型才报
    'Unable to open file'，排查成本很高。
    """
    out = os.path.join(dest, name)
    part = out + '.part'

    total = 0
    try:
        total = head_size(url)
    except Exception:
        total = 0
    if not total and expect_size:
        total = expect_size

    done = os.path.getsize(part) if os.path.isfile(part) else 0
    if total and done >= total:
        os.replace(part, out)
        emit_progress(total, total, name)
        return out

    headers = {'User-Agent': 'Mozilla/5.0'}
    if done:
        headers['Range'] = 'bytes=%d-' % done
        log('RESUME %s from %d' % (name, done))

    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=TIMEOUT) as f:
        ctype = (f.headers.get('Content-Type') or '').lower()
        if 'text/html' in ctype:
            raise RuntimeError(
                '%s 返回的是网页而不是文件（地址可能已失效）：%s' % (name, url))
        if f.status == 200:
            done = 0          # 服务器忽略了 Range，只能从头来
        mode = 'ab' if done else 'wb'
        got = done
        t0 = time.time()
        last_emit = 0.0
        with open(part, mode) as w:
            while True:
                buf = f.read(CHUNK)
                if not buf:
                    break
                w.write(buf)
                got += len(buf)
                now = time.time()
                # 每 0.3 秒报一次，避免刷屏
                if now - last_emit >= 0.3:
                    last_emit = now
                    emit_progress(got, total, name)
                # 12MB/s 以上还继续就是正常，低于这个速度不做特殊处理
                _ = t0

    final = os.path.getsize(part)
    if total and final != total:
        raise RuntimeError('%s 大小不符：期望 %d，实际 %d' % (name, total, final))
    if not total and final <= 0:
        raise RuntimeError('%s 下载后是空文件' % name)
    os.replace(part, out)
    emit_progress(total or final, total or final, name)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dest', required=True, help='模型落盘目录')
    ap.add_argument('--check', action='store_true', help='只检查是否齐全，不下载')
    args = ap.parse_args()

    dest = os.path.abspath(args.dest)
    missing = is_complete(dest)
    if args.check:
        if missing:
            log('MISSING ' + ','.join(missing))
            return 1
        log('OK ' + dest)
        return 0

    if not missing:
        log('OK 已齐全：' + dest)
        log('DONE ' + dest)
        return 0

    try:
        os.makedirs(dest, exist_ok=True)
    except Exception as e:
        log('ERROR 建目录失败：%s' % e)
        return 1

    global _total_bytes, _done_bytes
    todo = [(u, n) for (u, n) in FILES if n in missing]
    sizes = {}
    for url, name in todo:
        try:
            sizes[name] = head_size(url)
        except Exception:
            sizes[name] = 0
    _total_bytes = sum(sizes.values())
    _done_bytes = 0

    for url, name in todo:
        before = sizes.get(name, 0)
        last_err = None
        for attempt in range(1, RETRIES + 1):
            try:
                download_one(url, dest, name, before)
                last_err = None
                break
            except Exception as e:
                last_err = e
                log('RETRY %s (%d/%d): %s' % (name, attempt, RETRIES, e))
                time.sleep(2)
        if last_err is not None:
            log('ERROR 下载 %s 失败：%s' % (name, last_err))
            return 1
        # 这个文件完成：把它整份大小计入已完成
        _done_bytes += sizes.get(name, 0)
        emit_progress(0, 0, name)

    still = is_complete(dest)
    if still:
        log('ERROR 下载后仍缺文件：' + ','.join(still))
        return 1
    log('DONE ' + dest)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log('ERROR 已取消')
        sys.exit(130)
