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

并行多线程下载（本轮改进，解决首次配置模型 1.1GB 单连接太慢）：
  · 大文件（≥16MB 且服务器支持 Range）按 4MB 分片，用线程池多连接并发下载；
    分片落在 <目录>/.dlparts-<文件名>/seg-xxxxxx，逐片校验长度后按序合并，
    所以中途断网/取消后重跑能续传已完成的分片（不会重下已下好的部分）；
  · 小文件与不支持 Range 的服务器仍走单连接流式下载（复用旧断点 .part 逻辑）；
  · 所有文件共享同一个线程池（总并发 = --threads，默认 8，可用环境变量
    STUDY_DL_THREADS 覆盖），小文件与大文件分片同时进行；
  · 进度仍按「全部文件累计」上报：PROGRESS <已下字节> <总字节> <文件名>。

用法：
  python download-model.py --dest <模型目录> [--check] [--threads N]
  python download-model.py --check --dest <模型目录>     # 只检查，不下载

进度输出（主进程按行转发到界面）：
  PROGRESS <已下载字节> <总字节> <文件名>
  RETRY <说明>
  DONE <模型目录>
  ERROR <说明>
"""

import argparse
import os
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

try:
    # 被 Electron 管道捕获时统一输出 UTF-8，避免中文日志在界面上乱码
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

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

CHUNK = 1 << 20          # 单连接读块
IO_STEP = 256 * 1024     # 分片/单连接写块与进度步长
TIMEOUT = 60             # 连接超时
RETRIES = 3              # 分片/文件重试次数
BULK_MIN = 16 << 20      # ≥16MB 且支持 Range 的文件走多线程分片
SEG_BYTES = 4 << 20      # 分片大小 4MB
DEFAULT_THREADS = 8      # 默认并发连接数

# 整体进度：PROGRESS 必须报「全部文件累计」而不是当前文件。
# 踩坑经过：一开始报单文件进度，小文件每个都瞬间冲到 100%，接着 900MB 的
# fp32 又从 0% 开始 —— 而界面为了不抖动是「只前进不后退」的，于是进度条
# 永远停在 100% 不动，用户看到「100% 但还在下」，比没有进度条更糟。
_lock = threading.RLock()
_total_bytes = 0                 # 所有待下文件的总字节
_progress = {}                   # 文件名 -> 已下字节（含已有分片）
_last_emit = 0.0
_cancel = threading.Event()


def log(msg):
    with _lock:
        print(msg, flush=True)


def report(name=None, force=False):
    """报总进度（线程安全；非强制时按 0.3 秒节流）。

    ⚠️ total 未知时必须报 total=0，不能拿 got 当分母。
    2026-11-14 实测踩坑：预取文件大小时探测偶尔失败，_total_bytes 退化成 0，
    于是第一个样本直接是 100%，后面的真实样本只有 0.0002%。
    而界面为了不抖动是「只前进不后退」的，结果进度条永远卡在 100%。
    报 0 让界面显示「进度未知、已下 X MB」，这是诚实的；编一个分母才是骗人。
    """
    global _last_emit
    with _lock:
        now = time.time()
        if not force and now - _last_emit < 0.3:
            return
        _last_emit = now
        got = sum(_progress.values())
        total = _total_bytes
        if total > 0:
            log('PROGRESS %d %d %s' % (min(got, total), total, name or 'model'))
        else:
            log('PROGRESS %d 0 %s' % (got, name or 'model'))


def _add_progress(name, n):
    with _lock:
        _progress[name] = _progress.get(name, 0) + n
    report(name)


def _set_progress(name, n, force=False):
    with _lock:
        _progress[name] = n
    report(name, force=force)


def is_complete(dest):
    """五个必需文件都在且非空才算齐全（只看 onnx 会被半个文件骗过去）。"""
    missing = []
    for name in REQUIRED:
        p = os.path.join(dest, name)
        if not os.path.isfile(p) or os.path.getsize(p) <= 0:
            missing.append(name)
    return missing


def probe(url):
    """探测文件总字节数与是否支持 Range（分片并行下载的前提）。

    ⚠️ 必须用 Range GET，不能用 HEAD。
    实测 ModelScope：HEAD 返回 200，但 Content-Length 是 None，
    于是所有文件大小都算成 0、总分母为 0、进度条退化成「已下载 X MB」。
    改发 Range: bytes=0-0，从 Content-Range: bytes 0-0/1617884929 里取总长；
    同时返回 (size, range_ok)：只有 206 + Content-Range 才认为可分片。
    """
    req = urllib.request.Request(url, headers={
        'User-Agent': 'Mozilla/5.0',
        'Range': 'bytes=0-0',
    })
    with urllib.request.urlopen(req, timeout=TIMEOUT) as f:
        cr = f.headers.get('Content-Range') or ''
        ranged = False
        size = 0
        if '/' in cr:
            tail = cr.rsplit('/', 1)[1].strip()
            if tail.isdigit():
                size = int(tail)
                ranged = (getattr(f, 'status', 0) == 206)
        if not size:
            try:
                size = int(f.headers.get('Content-Length') or 0)
            except Exception:
                size = 0
        return size, ranged


def head_size(url):
    """兼容旧调用：只要文件大小。"""
    try:
        return probe(url)[0]
    except Exception:
        return 0


def download_one(url, dest, name, expect_size=0):
    """单连接下载单个文件，支持断点续传（小文件 / 不支持 Range 时使用）。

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
    if not total and name in _total_bytes_map():
        total = _total_bytes_map().get(name, 0)

    done = os.path.getsize(part) if os.path.isfile(part) else 0
    if total and done >= total:
        os.replace(part, out)
        _set_progress(name, total, force=True)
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
        # 续传起点同步进进度表（否则分片/其它文件的累计会少算这段）
        _set_progress(name, got)
        last_emit = 0.0
        with open(part, mode) as w:
            while True:
                if _cancel.is_set():
                    raise RuntimeError('已取消')
                buf = f.read(IO_STEP)
                if not buf:
                    break
                w.write(buf)
                got += len(buf)
                now = time.time()
                if now - last_emit >= 0.25:
                    last_emit = now
                    _set_progress(name, got)

    final = os.path.getsize(part)
    if total and final != total:
        raise RuntimeError('%s 大小不符：期望 %d，实际 %d' % (name, total, final))
    if not total and final <= 0:
        raise RuntimeError('%s 下载后是空文件' % name)
    os.replace(part, out)
    _set_progress(name, final or total, force=True)
    return out


def _total_bytes_map():
    with _lock:
        return dict(_sizes)


_sizes = {}


def _seg_count(total):
    return (total + SEG_BYTES - 1) // SEG_BYTES


def prepare_segments(dest, name, total):
    """准备分片目录：保留已完成且长度正确的分片（续传），返回待下载任务。"""
    seg_dir = os.path.join(dest, '.dlparts-' + name)
    os.makedirs(seg_dir, exist_ok=True)
    # 清理单连接遗留的 .part：多线程按偏移写分片，不能与旧 .part 混用
    part = os.path.join(dest, name + '.part')
    if os.path.isfile(part):
        try:
            os.remove(part)
        except Exception:
            pass
    jobs = []
    done = 0
    idx = 0
    start = 0
    while start < total:
        end = min(total, start + SEG_BYTES) - 1
        expect = end - start + 1
        p = os.path.join(seg_dir, 'seg-%06d' % idx)
        ok = False
        if os.path.isfile(p):
            try:
                ok = (os.path.getsize(p) == expect)
            except Exception:
                ok = False
        if ok:
            done += expect
        else:
            if os.path.isfile(p):
                try:
                    os.remove(p)
                except Exception:
                    pass
            jobs.append({'idx': idx, 'start': start, 'end': end, 'path': p, 'expect': expect})
        idx += 1
        start = end + 1
    return seg_dir, jobs, done


def fetch_segment(url, job, name):
    """下载一个分片（Range），写完整个分片才落盘；失败按 RETRIES 重试。"""
    seg_path = job['path']
    tmp = seg_path + '.tmp'
    last_err = None
    for attempt in range(1, RETRIES + 1):
        if _cancel.is_set():
            raise RuntimeError('已取消')
        got = 0
        try:
            req = urllib.request.Request(url, headers={
                'User-Agent': 'Mozilla/5.0',
                'Range': 'bytes=%d-%d' % (job['start'], job['end']),
            })
            with urllib.request.urlopen(req, timeout=TIMEOUT) as f:
                ctype = (f.headers.get('Content-Type') or '').lower()
                if 'text/html' in ctype:
                    raise RuntimeError(
                        '%s 返回的是网页而不是文件（地址可能已失效）' % name)
                if getattr(f, 'status', 0) != 206:
                    raise RuntimeError('服务器未按分片返回（HTTP %s）' % getattr(f, 'status', '?'))
                with open(tmp, 'wb') as w:
                    while True:
                        if _cancel.is_set():
                            raise RuntimeError('已取消')
                        buf = f.read(IO_STEP)
                        if not buf:
                            break
                        w.write(buf)
                        got += len(buf)
                        _add_progress(name, len(buf))
            if got != job['expect']:
                raise RuntimeError('分片 %d 长度不符：期望 %d，实际 %d' % (job['idx'], job['expect'], got))
            os.replace(tmp, seg_path)
            return
        except Exception as e:
            last_err = e
            # 本分片已计入进度的字节要撤回（重试会重新下载这一片）
            if got:
                with _lock:
                    _progress[name] = max(0, _progress.get(name, 0) - got)
            try:
                if os.path.isfile(tmp):
                    os.remove(tmp)
            except Exception:
                pass
            if _cancel.is_set():
                raise
            if attempt < RETRIES:
                log('RETRY %s 第 %d 片 (%d/%d): %s' % (name, job['idx'], attempt, RETRIES, e))
                time.sleep(min(4, attempt * 1.5))
    raise last_err if last_err else RuntimeError('分片下载失败')


def finish_parallel_file(dest, name, total, seg_dir):
    """按序号合并分片为最终文件，校验总长度后原子替换到位。"""
    need = _seg_count(total)
    present = []
    try:
        names = os.listdir(seg_dir)
    except Exception:
        names = []
    for i in range(need):
        p = os.path.join(seg_dir, 'seg-%06d' % i)
        if not os.path.isfile(p):
            raise RuntimeError('%s 缺少分片 %d/%d' % (name, i, need))
        present.append(p)
    part = os.path.join(dest, name + '.part')
    with open(part, 'wb') as out:
        for p in present:
            with open(p, 'rb') as r:
                shutil.copyfileobj(r, out, 4 << 20)
    size = os.path.getsize(part)
    if size != total:
        raise RuntimeError('%s 合并后大小不符：期望 %d，实际 %d' % (name, total, size))
    out_path = os.path.join(dest, name)
    os.replace(part, out_path)
    shutil.rmtree(seg_dir, ignore_errors=True)
    _set_progress(name, total, force=True)
    return out_path


def default_threads():
    for key in ('STUDY_DL_THREADS', 'STUDY_BUDDY_DL_THREADS'):
        v = os.environ.get(key)
        if v and v.strip().isdigit():
            n = int(v.strip())
            if 1 <= n <= 32:
                return n
    return DEFAULT_THREADS


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dest', required=True, help='模型落盘目录')
    ap.add_argument('--check', action='store_true', help='只检查是否齐全，不下载')
    ap.add_argument('--threads', type=int, default=0, help='并发连接数（默认 8，可用环境变量 STUDY_DL_THREADS 覆盖）')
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

    global _total_bytes, _sizes, _progress, _last_emit
    _cancel.clear()
    _last_emit = 0.0
    threads = args.threads if args.threads and args.threads > 0 else default_threads()
    threads = max(1, min(32, threads))
    todo = [(u, n) for (u, n) in FILES if n in missing]

    # 探测大小 + 是否支持分片（并行探测，最多 5 个连接，避免串行等待）
    plans = []
    try:
        with ThreadPoolExecutor(max_workers=max(1, min(5, len(todo)))) as pex:
            def _do_probe(pair):
                url, name = pair
                try:
                    size, ranged = probe(url)
                except Exception as e:
                    log('WARN 探测 %s 失败：%s' % (name, e))
                    size, ranged = 0, False
                return {'url': url, 'name': name, 'size': size, 'ranged': ranged}
            plans = list(pex.map(_do_probe, todo))
    except Exception as e:
        log('ERROR 探测下载源失败：%s' % e)
        return 1

    with _lock:
        _sizes = {p['name']: max(0, p['size']) for p in plans}
        _total_bytes = sum(_sizes.values())
        _progress = {}

    seg_dirs = {}
    for p in plans:
        name, total = p['name'], p['size']
        if total >= BULK_MIN and p['ranged'] and threads > 1:
            seg_dir, jobs, done = prepare_segments(dest, name, total)
            seg_dirs[name] = (seg_dir, total)
            with _lock:
                _progress[name] = done
            p['mode'] = 'parallel'
            p['jobs'] = jobs
            if jobs:
                resume_txt = ('（续传：已有 %d 片，剩余 %d 片）' % (_seg_count(total) - len(jobs), len(jobs))) if done > 0 else ''
                log('多线程下载 %s：%.1f MB，%d 个分片 / %d 并发%s' % (name, total / 1048576.0, len(jobs), threads, resume_txt))
            else:
                log('分片已全部就绪：%s（%.1f MB）' % (name, total / 1048576.0))
        else:
            p['mode'] = 'single'
            if total >= BULK_MIN and threads > 1 and not p['ranged']:
                log('下载源不支持分片，改单连接下载 %s（%.1f MB）' % (name, total / 1048576.0))

    n_parallel = sum(1 for p in plans if p['mode'] == 'parallel')
    log('开始下载模型文件：共 %d 个（%.1f MB）%s' % (
        len(plans), _total_bytes / 1048576.0,
        ('，其中 %d 个大文件多线程分片下载（并发 %d）' % (n_parallel, threads)) if n_parallel else ''))
    report('model', force=True)

    with ThreadPoolExecutor(max_workers=threads) as ex:
        file_futs = {}
        for p in plans:
            if p['mode'] == 'single':
                file_futs[p['name']] = [ex.submit(download_one, p['url'], dest, p['name'], p['size'] or 0)]
        for p in plans:
            if p['mode'] == 'parallel':
                file_futs[p['name']] = [ex.submit(fetch_segment, p['url'], job, p['name']) for job in p.get('jobs', [])]

        for p in plans:
            name = p['name']
            futs = file_futs.get(name, [])
            try:
                for fut in futs:
                    fut.result()
            except Exception as e:
                _cancel.set()
                for f in futs:
                    f.cancel()
                log('ERROR 下载 %s 失败：%s' % (name, e))
                return 1
            if p['mode'] == 'parallel':
                seg_dir, total = seg_dirs[name]
                try:
                    finish_parallel_file(dest, name, total, seg_dir)
                except Exception as e:
                    log('ERROR 合并 %s 失败：%s' % (name, e))
                    return 1
            log('OK ' + name)
            report(name, force=True)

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
        _cancel.set()
        log('ERROR 已取消')
        os._exit(130)
