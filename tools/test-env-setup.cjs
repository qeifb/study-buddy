'use strict'

// 第101轮：配置系统环境（ipc/env.js）单元测试——隔离 tools 目录 + 假子进程，不触碰真实 tools / data。
// 运行：node tools/test-env-setup.cjs
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { EventEmitter } = require('node:events')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const { registerEnvIpc, ITEM_META } = require(path.join(APP, 'ipc', 'env.js'))

let pass = 0
let fail = 0
const rows = []
function check(name, cond, detail) {
  if (cond) { pass++; rows.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; rows.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 400)) }
}

function mkTools(root) {
  const dir = path.join(root, 'tools')
  fs.mkdirSync(dir, { recursive: true })
  // 隔离 stub 脚本入口（真实执行由各用例的 spawnImpl 模拟，不会碰真实 tools）
  fs.writeFileSync(path.join(dir, 'setup-transcribe.ps1'), '# stub setup script (test only)\r\n')
  fs.writeFileSync(path.join(dir, 'download-model.py'), '# stub download script (test only)\n')
  return dir
}

function seedRuntime(tools, realTools) {
  const sp = path.join(tools, 'pyenv', 'Lib', 'site-packages')
  fs.mkdirSync(sp, { recursive: true })
  fs.mkdirSync(path.join(sp, 'onnxruntime'), { recursive: true })
  fs.mkdirSync(path.join(sp, 'numpy'), { recursive: true })
  fs.mkdirSync(path.join(tools, 'vendor', 'knf'), { recursive: true })
  fs.mkdirSync(path.join(tools, 'vendor', 'ortdml'), { recursive: true })
  fs.writeFileSync(path.join(tools, 'transcribe.py'), 'print("stub")')
  fs.mkdirSync(path.join(tools, 'pyenv', 'Scripts'), { recursive: true })
  fs.writeFileSync(path.join(tools, 'pyenv', 'Scripts', 'python.exe'), 'stub')
}

function seedModel(tools) {
  const m = path.join(tools, 'models', 'sensevoice-small')
  fs.mkdirSync(m, { recursive: true })
  fs.writeFileSync(path.join(m, 'tokens.txt'), 'a b c')
  fs.writeFileSync(path.join(m, 'am.mvn'), 'stub')
  fs.writeFileSync(path.join(m, 'model.int8.onnx'), 'stub')
}

function seedEngine(tools) {
  for (const n of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(tools, n), 'stub')
}

function makeIpc() {
  const handlers = new Map()
  return { handlers, ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) } }
}

function makeEvent(events) {
  const event = { sender: { send: (ch, ev) => events.push({ ch, ev }), isDestroyed: () => false } }
  return event
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // 第104轮补充：Ghost Downloader 方案已移除 → 3 必装 + 1 可选（OCR 可一键安装 RapidOCR）
  check('env.js：ITEM_META 4 项（3 必装 + 1 可选 OCR；无 Ghost Downloader / 识图引擎）', ITEM_META.length === 4 && ITEM_META.filter((x) => x.required && x.installable).length === 3 && ITEM_META.filter((x) => !x.required && x.installable).length === 1 && ITEM_META.find((x) => x.id === 'ocr').installable === true && !ITEM_META.some((x) => x.id === 'vision') && !ITEM_META.some((x) => x.id === 'ghost'), ITEM_META.map((x) => x.id + ':' + x.installable))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-env-'))
  const originalEnv = process.env.STUDY_BUDDY_TOOLS_DIR
  try {
    /* ---------- 1. 空 tools：全部未就绪 ---------- */
    const t1 = mkTools(path.join(tmp, 't1'))
    process.env.STUDY_BUDDY_TOOLS_DIR = t1
    {
      const { ipcMain, handlers } = makeIpc()
      registerEnvIpc({ ipcMain, spawnImpl: () => { throw new Error('不应启动子进程') }, settings: { getAll: () => ({ model: 'vision-main' }) } })
      const st = await handlers.get('env:status')()
      const byId = Object.fromEntries(st.items.map((x) => [x.id, x]))
      check('env:status 空目录：运行时/模型/下载引擎均 missing', st.ok && byId.runtime.status === 'missing' && byId.model.status === 'missing' && byId.engine.status === 'missing')
      // 第104轮补充：配置系统环境仅 4 项（3 必装 + 1 可选 OCR），Ghost Downloader 与识图引擎均已移除
      check('env:status 空目录：可选 OCR 项正确，且仅 4 项（无 Ghost / 识图引擎）', byId.ocr.status === 'optional-missing' && st.items.length === 4 && byId.ghost === undefined && byId.vision === undefined)
      check('env:status summary：ready=false 0/3，toolsDir 指向隔离目录', st.summary.ready === false && st.summary.requiredTotal === 3 && st.summary.requiredInstalled === 0 && path.resolve(st.summary.toolsDir) === path.resolve(t1))
      const bad = await handlers.get('env:installItem')(makeEvent([]), { id: 'ghost' })
      check('env:installItem：已移除的 ghost 按未知项拒绝安装', bad.ok === false && /未知/.test(bad.error), bad.error)
      const unknown = await handlers.get('env:installItem')(makeEvent([]), { id: 'nope' })
      check('env:installItem：未知项拒绝', unknown.ok === false && /未知/.test(unknown.error), unknown.error)
    }

    /* ---------- 2. 全部已装：一键跳过不重复下载 ---------- */
    {
      const t2 = mkTools(path.join(tmp, 't2'))
      seedRuntime(t2)
      seedModel(t2)
      seedEngine(t2)
      process.env.STUDY_BUDDY_TOOLS_DIR = t2
      const { ipcMain, handlers } = makeIpc()
      let spawnN = 0
      registerEnvIpc({ ipcMain, spawnImpl: () => { spawnN++; throw new Error('不应启动子进程') }, settings: { getAll: () => ({}) } })
      const events = []
      const r = await handlers.get('env:setupAll')(makeEvent(events))
      check('env:setupAll 已装：succeeded=0 skipped=3 failed=0 ok=true', r.ok && r.succeeded.length === 0 && r.skipped.length === 3 && r.failed.length === 0, r)
      check('env:setupAll 已装：未启动任何子进程（不重复下载）', spawnN === 0, spawnN)
      const types = events.map((e) => e.ev.type)
      // 第104轮补充：4 项 → 3 必装跳过(item-skip×3) + 1 可选状态(item-status×1)
      check('env:setupAll 已装：事件含 all-start/item-skip×3/item-status×1/all-done', types.filter((x) => x === 'item-skip').length === 3 && types.filter((x) => x === 'item-status').length === 1 && types.includes('all-start') && types.includes('all-done'), types)
      check('env:setupAll 已装：all-done message 提示已就绪', /系统环境已就绪/.test(events.find((e) => e.ev.type === 'all-done').ev.message), events.find((e) => e.ev.type === 'all-done').ev.message)
    }

    /* ---------- 3. 全缺失 + 假安装器全部成功 ---------- */
    {
      const t3 = mkTools(path.join(tmp, 't3'))
      process.env.STUDY_BUDDY_TOOLS_DIR = t3
      const spawnLog = []
      const { ipcMain, handlers } = makeIpc()
      const spawnImpl = (cmd, args) => {
        spawnLog.push({ cmd, args })
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.killed = false
        child.kill = () => { child.killed = true }
        setTimeout(() => {
          if (args[0] === '-NoProfile') {
            // runtime：setup-transcribe.ps1（stub）——在隔离 tools 里生成运行环境
            seedRuntime(t3)
            child.stdout.emit('data', Buffer.from('[步骤] 检查 Python\r\n[完成] 运行环境（stub）\r\n安装进度 100%\r\n'))
            child.emit('close', 0)
          } else if (String(args[0] || '').endsWith('download-model.py')) {
            const dest = args[args.indexOf('--dest') + 1]
            fs.mkdirSync(dest, { recursive: true })
            child.stdout.emit('data', Buffer.from('PROGRESS 50 100 tokens.txt\n'))
            for (const [n, c] of [['tokens.txt', 'a b'], ['am.mvn', 'stub'], ['model.int8.onnx', 'stub']]) fs.writeFileSync(path.join(dest, n), c)
            child.stdout.emit('data', Buffer.from('PROGRESS 100 100 model.int8.onnx\n'))
            child.stdout.emit('data', Buffer.from('DONE\n'))
            child.emit('close', 0)
          } else if (args[0] === '-c') {
            // 并行配置：模型就绪后由主进程做的加载自检
            child.stdout.emit('data', Buffer.from('provider=cpu\nSELFTEST_OK\n'))
            child.emit('close', 0)
          } else {
            child.emit('close', 1)
          }
        }, 15)
        return child
      }
      registerEnvIpc({ ipcMain, spawnImpl, settings: { getAll: () => ({}) }, appendAppLog: () => {} })
      const st0 = await handlers.get('env:status')()
      check('env:status 隔离空目录（未预置）：3 项必需均未装', st0.summary.requiredInstalled === 0 && st0.summary.ready === false)
      const events = []
      const r = await handlers.get('env:setupAll')(makeEvent(events))
      check('env:setupAll 缺失：安装 3 项全部成功（runtime/model/engine）', r.ok && r.succeeded.length === 3 && r.failed.length === 0, r)
      const types = events.map((e) => e.ev.type)
      check('env:setupAll 缺失：事件流含 item-start×3 / item-progress / item-log / item-done×3', types.filter((x) => x === 'item-start').length === 3 && types.filter((x) => x === 'item-done').length === 3 && types.includes('item-progress') && types.includes('item-log'), types)
      check('env:setupAll 缺失：进度事件文案形如「正在安装 N/总 · 名称 …%」', events.some((e) => e.ev.type === 'item-progress' && /正在安装 \d\/3 · .+ \d+%/.test(e.ev.message || '')), events.filter((e) => e.ev.type === 'item-progress').map((e) => e.ev.message).slice(0, 4))
      check('env:installItem 后 toolsDir 实际落盘：pyenv/vendor/model/引擎文件', fs.existsSync(path.join(t3, 'pyenv', 'Scripts', 'python.exe')) && fs.existsSync(path.join(t3, 'models', 'sensevoice-small', 'model.int8.onnx')) && fs.existsSync(path.join(t3, 'yt-dlp.exe')) && fs.existsSync(path.join(t3, 'ffmpeg.exe')) && fs.existsSync(path.join(t3, 'ffprobe.exe')))
      const st1 = await handlers.get('env:status')()
      check('env:setupAll 完成后 env:status：ready=true 3/3', st1.summary.ready === true && st1.summary.requiredInstalled === 3, st1.summary)
      const logEv = events.filter((e) => e.ev.type === 'item-log').map((e) => e.ev.message).join('\n')
      check('env:setupAll 日志包含安装脚本输出与引擎复制日志', /检查 Python/.test(logEv) && /复制：yt-dlp\.exe/.test(logEv), logEv.slice(0, 200))
      // 第105轮补充：并行下载——runtime 脚本带 -SkipModel，模型由独立任务并行下载，三项同时进行
      const runtimeCall = spawnLog.find((x) => Array.isArray(x.args) && x.args[0] === '-NoProfile')
      check('env:setupAll 并行：runtime 脚本带 -SkipModel（模型下载交给独立任务并行）', Boolean(runtimeCall && runtimeCall.args.includes('-SkipModel')), runtimeCall && runtimeCall.args)
      const evs = events.map((e) => e.ev)
      const firstDoneIdx = evs.findIndex((e) => e.type === 'item-done')
      const startsBeforeDone = evs.slice(0, firstDoneIdx < 0 ? evs.length : firstDoneIdx).filter((e) => e.type === 'item-start').length
      check('env:setupAll 并行：首个完成事件前已同时启动 ≥2 项', startsBeforeDone >= 2, evs.map((e) => e.type))
      const modelStartIdx = evs.findIndex((e) => e.type === 'item-start' && e.itemId === 'model')
      const runtimeDoneIdx = evs.findIndex((e) => e.type === 'item-done' && e.itemId === 'runtime')
      check('env:setupAll 并行：model 任务在 runtime 完成前启动（并发进行）', modelStartIdx >= 0 && runtimeDoneIdx >= 0 && modelStartIdx < runtimeDoneIdx, { modelStartIdx, runtimeDoneIdx })
      check('env:setupAll 并行：模型就绪后执行加载自检并记录「自检通过」', spawnLog.some((x) => x.args && x.args[0] === '-c') && /自检通过/.test(logEv), spawnLog.map((x) => (x.args || [])[0]))
    }

    /* ---------- 4. 单项失败不中断 + 重试成功 ---------- */
    {
      const t4 = mkTools(path.join(tmp, 't4'))
      process.env.STUDY_BUDDY_TOOLS_DIR = t4
      seedRuntime(t4) // 运行环境已装 → skip
      seedEngine(t4) // 下载引擎已装 → skip
      let modelFail = true
      const { ipcMain, handlers } = makeIpc()
      const spawnImpl = (cmd, args) => {
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => {}
        setTimeout(() => {
          if (modelFail) {
            modelFail = false
            child.stderr.emit('data', Buffer.from('模拟断网：下载源不可达\n'))
            child.emit('close', 1)
          } else {
            const dest = args[args.indexOf('--dest') + 1]
            fs.mkdirSync(dest, { recursive: true })
            for (const [n, c] of [['tokens.txt', 'a b'], ['am.mvn', 'stub'], ['model.int8.onnx', 'stub']]) fs.writeFileSync(path.join(dest, n), c)
            child.stdout.emit('data', Buffer.from('PROGRESS 100 100 model.int8.onnx\n'))
            child.emit('close', 0)
          }
        }, 15)
        return child
      }
      registerEnvIpc({ ipcMain, spawnImpl, settings: { getAll: () => ({}) } })
      const events = []
      const r1 = await handlers.get('env:setupAll')(makeEvent(events))
      check('env:setupAll 单项失败：model 失败但其它已装项照常跳过，整体 ok=false', r1.ok === false && r1.failed.length === 1 && r1.failed[0].id === 'model' && r1.skipped.length === 2 && /退出码/.test(r1.failed[0].error), r1)
      check('env:setupAll 单项失败：有 item-failed 事件且带 error', events.some((e) => e.ev.type === 'item-failed' && e.ev.itemId === 'model' && /退出码/.test(e.ev.error || '')))
      const evAll = events.find((e) => e.ev.type === 'all-done').ev
      check('env:setupAll 单项失败：终态汇总含失败 1 项与系统环境未就绪文案', evAll.ok === false && evAll.failed.length === 1 && /失败 1 项/.test(evAll.message), evAll.message)
      const stFail = await handlers.get('env:status')()
      check('env:status 失败后：ready=false，model 仍缺', stFail.summary.ready === false && stFail.items.find((x) => x.id === 'model').installed === false)
      // 单项重试（等价于面板重试失败项）
      const ev2 = []
      const r2 = await handlers.get('env:installItem')(makeEvent(ev2), { id: 'model' })
      check('env:installItem 单项重试 model：成功并返回最新 items/summary', r2.ok === true && r2.result.ok === true && Array.isArray(r2.items) && r2.summary.ready === true, r2.error)
      // 重跑一键：全部跳过
      const ev3 = []
      const r3 = await handlers.get('env:setupAll')(makeEvent(ev3))
      check('重跑 env:setupAll：全部跳过（skipped=3 succeeded=0）', r3.ok && r3.skipped.length === 3 && r3.succeeded.length === 0, r3)
    }

    /* ---------- 5. 并发锁 + 取消 ---------- */
    {
      const t5 = mkTools(path.join(tmp, 't5'))
      process.env.STUDY_BUDDY_TOOLS_DIR = t5
      let killed = false
      let closeCb = null
      const { ipcMain, handlers } = makeIpc()
      const spawnImpl = () => {
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => { killed = true; setTimeout(() => { if (closeCb) closeCb(1) }, 10) }
        child.on('close', (c) => { closeCb = () => {} })
        const origOn = child.on.bind(child)
        child.on = (ev, fn) => { if (ev === 'close') closeCb = fn; return origOn(ev, fn) }
        return child
      }
      registerEnvIpc({ ipcMain, spawnImpl, settings: { getAll: () => ({}) } })
      const p = handlers.get('env:setupAll')(makeEvent([]))
      await sleep(30)
      const busyRes = await handlers.get('env:installItem')(makeEvent([]), { id: 'model' })
      check('并发保护：setupAll 运行中 installItem 返回忙', busyRes.ok === false && /请稍候/.test(busyRes.error), busyRes.error)
      const busy2 = await handlers.get('env:setupAll')(makeEvent([]))
      check('并发保护：setupAll 运行中重复调用返回忙', busy2.ok === false && /请稍候/.test(busy2.error), busy2.error)
      const c = handlers.get('env:cancel')()
      await sleep(60)
      const r = await p
      check('env:cancel：终止子进程并释放忙锁', c.ok === true && killed === true && r.ok === false, { killed, r })
      const after = await handlers.get('env:status')()
      check('取消后 env:status 仍可调用', after.ok === true)
    }

    /* ---------- 6. Node 多连接分片下载（_internal.downloadFile） ---------- */
    {
      const http = require('node:http')
      const payload = Buffer.alloc(6 * 1024 * 1024 + 321)
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xFF
      let maxActive = 0
      let active = 0
      let rangeCount = 0
      const srv = http.createServer((req, res) => {
        const rng = req.headers.range
        if (rng && String(rng).startsWith('bytes=')) {
          rangeCount++
          const m = /^bytes=(\d+)-(\d*)$/.exec(String(rng))
          const s = Number(m[1])
          const e = m[2] ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1
          const chunk = payload.slice(s, e + 1)
          active++
          if (active > maxActive) maxActive = active
          res.on('close', () => { active-- })
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${s}-${e}/${payload.length}`,
            'Content-Length': String(chunk.length),
          })
          let off = 0
          const step = () => {
            if (res.destroyed) return
            if (off >= chunk.length) { res.end(); return }
            res.write(chunk.slice(off, off + 256 * 1024))
            off += 256 * 1024
            setTimeout(step, 4)
          }
          step()
        } else {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) })
          res.end(payload)
        }
      })
      await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
      const port = srv.address().port
      const t6dir = path.join(tmp, 't6')
      fs.mkdirSync(t6dir, { recursive: true })
      const { ipcMain: ipc6 } = makeIpc()
      const mod6 = registerEnvIpc({ ipcMain: ipc6, spawnImpl: () => { throw new Error('不应启动子进程') }, settings: { getAll: () => ({}) }, toolsDir: t6dir })
      const dest = path.join(t6dir, 'big.bin')
      const logs = []
      const pcts = []
      const ok1 = await mod6._internal.downloadFile(`http://127.0.0.1:${port}/big.bin`, dest, (ev) => logs.push(ev), (v) => pcts.push(v), { label: 'big.bin' })
      const same1 = ok1 && fs.existsSync(dest) && fs.readFileSync(dest).equals(payload)
      check('downloadFile 多连接分片：文件完整一致 + 服务端观测到并发连接 ≥2', same1 && maxActive >= 2 && rangeCount >= 3, { ok1, same1, maxActive, rangeCount })
      check('downloadFile 多连接分片：进度单调到 100 且日志含「多线程下载」', pcts.length > 0 && pcts[pcts.length - 1] === 100 && logs.some((e) => /多线程下载/.test(e.message || '')), { tail: pcts.slice(-3) })

      // 不支持 Range 的服务器 → 自动回退单连接流式下载
      let rangeReqs = 0
      const srv2 = http.createServer((req, res) => {
        if (req.headers.range) rangeReqs++
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) })
        res.end(payload)
      })
      await new Promise((resolve) => srv2.listen(0, '127.0.0.1', resolve))
      const port2 = srv2.address().port
      const dest2 = path.join(t6dir, 'big2.bin')
      const ok2 = await mod6._internal.downloadFile(`http://127.0.0.1:${port2}/big2.bin`, dest2, () => {}, () => {}, { label: 'big2.bin' })
      const same2 = ok2 && fs.existsSync(dest2) && fs.readFileSync(dest2).equals(payload)
      check('downloadFile 回退：服务器不支持 Range 时单连接下载成功', same2, { ok2, same2, rangeReqs })
      try { srv.close() } catch {}
      try { srv2.close() } catch {}
    }
  } finally {
    if (originalEnv === undefined) delete process.env.STUDY_BUDDY_TOOLS_DIR
    else process.env.STUDY_BUDDY_TOOLS_DIR = originalEnv
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }

  console.log(`\n=== 第101轮 配置系统环境单元测试：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
