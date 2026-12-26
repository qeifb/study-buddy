#!/usr/bin/env node
// v1.17.1：扩展/抓取转码链路日志补齐回归测试
//   1) asr-worker stderr 行缓冲转发（跨 chunk 不丢行；无 onProgress 时静默）
//   2) core/capture.transcribeAndSave 阶段序列：探测时长 → 正在转写音频… → 引擎行 → 正在写入课程日志… → 转写稿已保存…
//   3) 负控：不接 onProgress 时引擎行数为 0；失败/取消分支不写日志并发终态
// 用法：node tools/test-transcode-logs.cjs   退出码：0 全过；1 有失败
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-transcode-logs-'))
process.env.STUDY_BUDDY_HOME = TMP_ROOT
const asrWorker = require(path.join(__dirname, '..', 'app', 'core', 'asr-worker.js'))
const capture = require(path.join(__dirname, '..', 'app', 'core', 'capture.js'))

let pass = 0
const fails = []
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name) } else { fails.push(name); console.log('  ❌ ' + name) } }
function section(t) { console.log('\n== ' + t + ' ==') }

const notesDir = path.join(TMP_ROOT, 'data', 'log')
fs.mkdirSync(notesDir, { recursive: true })
const mediaFile = path.join(TMP_ROOT, 'video.mp4')
fs.writeFileSync(mediaFile, Buffer.from('fake-media-bytes'))

const origTranscribeViaWorker = asrWorker.transcribeViaWorker

;(async () => {
  section('一、asr-worker stderr 行缓冲转发（跨 chunk 不丢行）')
  const lines = []
  asrWorker._internal.state.current = { onProgress: (stage, text) => lines.push(stage + '|' + text) }
  asrWorker._internal.state.errBuf = ''
  // 故意把一行拆成 3 个 chunk + 两行粘在一个 chunk
  asrWorker._internal.handleStderrChunk('[transcribe] 加速档位｜平衡（空闲占0%）｜当前CPU占用5% → 使用 8 线程\nSenseVoice｜')
  asrWorker._internal.handleStderrChunk('加载模型\nSenseVoice｜模型就绪（2.1s）· DirectML · SenseVoice｜解码音频\nSense')
  asrWorker._internal.handleStderrChunk('Voice｜音频 36.0s（复用已加载模型）\nSenseVoice｜常驻就绪（1.0s）· 之后每次转写无需重载\n转写完成｜1 段 · 12.3s · SenseVoice/DirectML\n')
  ok(lines.length === 6, '6 条引擎行全部被转发（实际 ' + lines.length + ' 条）')
  ok(lines.some((x) => x.includes('SenseVoice｜模型就绪')), '含 SenseVoice｜模型就绪')
  ok(lines.some((x) => x.includes('SenseVoice｜解码音频')), '含 SenseVoice｜解码音频')
  ok(lines.some((x) => x.includes('转写完成｜')), '含 转写完成｜')
  ok(lines.some((x) => x.includes('加速档位｜')), '含 加速档位｜')
  ok(lines.every((x) => x.startsWith('transcribe|')), '全部走 stage=transcribe')
  // 无当前 job（onProgress 为空）时静默丢弃、不抛错
  asrWorker._internal.state.current = null
  let threw = false
  try { asrWorker._internal.handleStderrChunk('SenseVoice｜模型就绪（2.1s）\n') } catch { threw = true }
  ok(!threw && lines.length === 6, '无当前 job 时静默丢弃（负控：不再新增转发）')
  // 负控：job 没有 onProgress 函数 → 不转发
  asrWorker._internal.state.current = {}
  asrWorker._internal.handleStderrChunk('SenseVoice｜解码音频\n')
  ok(lines.length === 6, '负控：job 无 onProgress 时引擎行数为 0 增量')
  asrWorker._internal.state.current = null
  ok(!asrWorker._internal.ENGINE_LOG_RE.test('普通无关日志行'), '负控：无关 stderr 行不匹配 ENGINE_LOG_RE')

  section('二、capture.transcribeAndSave 阶段序列（worker 成功路径）')
  const events = []
  asrWorker.transcribeViaWorker = async (file, opts) => {
    // 模拟真实 worker：stderr 行经 onProgress 回调转发，随后返回成功结果
    try { opts.onProgress('transcribe', 'SenseVoice｜模型就绪（2.1s）· DirectML · SenseVoice') } catch {}
    try { opts.onProgress('transcribe', 'SenseVoice｜解码音频') } catch {}
    try { opts.onProgress('transcribe', '转写完成｜1 段 · 12.3s · SenseVoice/DirectML') } catch {}
    return { ok: true, segments: 1, chars: 12, text: '今天讲配色', segmentList: [{ start: 0, text: '今天讲配色' }], duration: 36, engine: 'sensevoice-worker' }
  }
  const r1 = await capture.transcribeAndSave({ mediaPath: mediaFile, title: '就你会玩', notesDir, onProgress: (stage, text) => events.push(stage + '|' + text) })
  ok(r1.ok === true && fs.existsSync(r1.file), '转写成功并写出日志文件')
  const texts = events.map((x) => x.split('|')[1])
  ok(events[0] === 'probe|探测时长', '第 1 条为 probe|探测时长（实际：' + events[0] + '）')
  ok(/^transcribe\|正在转写音频（SenseVoice · 设备 .+ · 档位 .+）…$/.test(events[1] || ''), '第 2 条为 正在转写音频（SenseVoice · 设备 … · 档位 …）…')
  ok(texts.includes('SenseVoice｜模型就绪（2.1s）· DirectML · SenseVoice') && texts.includes('SenseVoice｜解码音频') && texts.some((t) => t.startsWith('转写完成｜')), '中间含 3 条内置引擎日志（模型就绪/解码音频/转写完成）')
  const iSave = texts.indexOf('正在写入课程日志…')
  const iDone = texts.findIndex((t) => t.startsWith('转写稿已保存：'))
  ok(iSave > 1 && iDone > iSave, '顺序：正在写入课程日志… → 转写稿已保存…')
  ok(/^转写稿已保存：.+（1 段）$/.test(texts[iDone] || ''), '终态文案含文件名与段数（' + texts[iDone] + '）')
  const engineCount = texts.filter((t) => /^SenseVoice｜|^转写完成｜/.test(t)).length
  ok(engineCount === 3, '成功路径引擎日志共 3 条（实际 ' + engineCount + '）')

  section('三、负控：不接 onProgress / worker 不转发引擎行')
  const events2 = []
  asrWorker.transcribeViaWorker = async () => ({ ok: true, segments: 1, chars: 4, text: 'abc', segmentList: [{ start: 0, text: 'abc' }], duration: 10, engine: 'sensevoice-worker' })
  const r2 = await capture.transcribeAndSave({ mediaPath: mediaFile, title: '负控', notesDir, onProgress: (stage, text) => events2.push(stage + '|' + text) })
  const engine2 = events2.filter((x) => /\|(SenseVoice｜|转写完成｜)/.test(x)).length
  ok(r2.ok === true && engine2 === 0, '负控：worker 不转发时引擎日志数=0（证明断言能抓到日志缺失）')
  ok(events2.some((x) => x === 'probe|探测时长') && events2.some((x) => x.startsWith('save|转写稿已保存：')) && !events2.some((x) => x.startsWith('done|')), '负控：框架阶段（探测/保存）仍在，仅引擎行缺失；且不发 stage=done（避免提前结束日志卡）')
  const r2b = await capture.transcribeAndSave({ mediaPath: mediaFile, title: '无回调', notesDir })
  ok(r2b.ok === true, '不传 onProgress 也能正常完成（回调缺失不抛错）')

  section('四、失败路径：不写日志且发转写失败终态')
  const beforeFiles = fs.readdirSync(notesDir).slice()
  const events3 = []
  asrWorker.transcribeViaWorker = async () => ({ ok: false, error: 'SenseVoice 转写失败: 音频解码失败' })
  const r3 = await capture.transcribeAndSave({ mediaPath: mediaFile, title: '失败样例', notesDir, onProgress: (stage, text) => events3.push(stage + '|' + text) })
  ok(r3.ok === false, '失败时返回 ok:false')
  const afterFiles = fs.readdirSync(notesDir)
  ok(afterFiles.length === beforeFiles.length, '失败时不写日志文件')
  ok(events3.some((x) => /^transcribe\|转写失败：/.test(x)), '失败时发 transcribe|转写失败：… 终态（' + events3[events3.length - 1] + '）')

  section('五、取消路径：发已取消终态、抛 CaptureAborted、不写日志')
  const events4 = []
  const ac = new AbortController()
  asrWorker.transcribeViaWorker = async () => { ac.abort(); return { ok: false, canceled: true, error: 'canceled' } }
  let abortedErr = null
  try {
    await capture.transcribeAndSave({ mediaPath: mediaFile, title: '取消样例', notesDir, signal: ac.signal, onProgress: (stage, text) => events4.push(stage + '|' + text) })
  } catch (e) { abortedErr = e }
  ok(abortedErr && (abortedErr.name === 'CaptureAborted' || abortedErr.aborted === true), '取消时抛 CaptureAborted')
  ok(events4.some((x) => x === 'transcribe|已取消转写任务'), '取消时发 已取消转写任务 终态')
  ok(fs.readdirSync(notesDir).length === beforeFiles.length, '取消时不写日志文件')

  asrWorker.transcribeViaWorker = origTranscribeViaWorker
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch {}
  console.log('\n=== test-transcode-logs 汇总 ===')
  console.log('  ' + pass + ' 通过 / ' + fails.length + ' 失败（共 ' + (pass + fails.length) + ' 项）')
  if (fails.length) { console.log('  失败项：'); fails.forEach((f) => console.log('   - ' + f)); process.exit(1) }
  process.exit(0)
})().catch((e) => { console.error('测试异常：', e); try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch {}; process.exit(1) })
