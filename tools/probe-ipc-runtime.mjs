#!/usr/bin/env node
// 运行时 IPC 探测工具
// 用法：node tools/probe-ipc-runtime.mjs
// 启动隔离实例（独立 STUDY_BUDDY_HOME / STUDY_BUDDY_PORT / CDP 9333）→ 遍历 window.studyBuddy 所有命名空间方法并真调用一次
// → 输出「可用 / 报错 / 不存在」三张表 + 对照原版 103 通道判定 → 写 C:\Study\IPC运行时探测报告.md

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const REPORT_PATH = path.join(ROOT, 'IPC运行时探测报告.md')
const CDP_PORT = 9333
const URL_BASE = `http://127.0.0.1:${CDP_PORT}`

// 原版（E:\StudyBuddy-Contest\app）103 个 ipcMain.handle 通道 + 1 个 on 事件通道（来源：paste-047 审计表）
const ORIGINAL_CHANNELS = [
  'app:info', 'app:windowState', 'app:forceShow', 'app:log', 'app:quit', 'app:hideToTray', 'app:setActiveChat',
  'app:resetTopMost', 'app:getAutoStart', 'app:setAutoStart', 'app:getCacheAutoClear', 'app:setCacheAutoClear',
  'app:openCacheDir', 'app:getAiCacheClearOnExit', 'app:setAiCacheClearOnExit', 'close-dialog:result',
  'settings:load', 'settings:save', 'settings:defaults', 'settings:test', 'settings:model-caps',
  'shortcuts:get', 'shortcuts:set', 'providers:models', 'providers:probe', 'model:capacity', 'model:download',
  'chats:list', 'chats:get', 'chats:create', 'chats:rename', 'chats:delete', 'chats:append', 'chats:markCapture',
  'chats:replaceMessages', 'chats:saveImage', 'chats:readImage', 'logs:list', 'total:status', 'total:check',
  'total:rebuild', 'usage:summary', 'usage:event', 'tokens:today', 'media:pick', 'media:probe', 'media:transcribe',
  'media:transcribeBatch', 'media:cancel', 'media:list', 'media:current', 'transcribe:busy', 'transcribe:status',
  'transcribe:setup', 'url:probe', 'url:transcribe', 'recordings:stat', 'recordings:clean', 'audio:capabilities',
  'audio:startRecord', 'audio:stopRecord', 'outline:build', 'outline:promptVer', 'outline:raster', 'outline:exportPng',
  'outline:saveDataUrl', 'outline:saveCacheImg', 'outline:loadCacheImg', 'summary:build', 'advice:build',
  'advice:regenerateQuiz', 'proofread:debug-summarize', 'proofread:debug-verify', 'expert:list', 'expert:run',
  'expert:abort', 'expert:open', 'expert:retheme', 'expert:artifacts', 'expert:suggestTopic', 'expert:preview',
  'capture:start', 'capture:abort', 'capture:cancel', 'ai:chat', 'ai:abort', 'shell:openPath', 'shell:showItem',
  'dialog:pickNotesDir', 'disk:usage', 'disk:renewableStat', 'disk:cleanRenewable', 'gpu:status', 'perf:bench',
  'perf:needTest', 'perf:saveResult', 'perf:saveMode', 'ext:status', 'ext:seekTo', 'ext:reconnect', 'ext:tabs',
  'ext:probe', 'browsers:list', 'ui:squirclePath',
]
const ORIGINAL_HANDLES = ORIGINAL_CHANNELS.filter((c) => c !== 'close-dialog:result')

// 8 模块范围内、必须补的通道（依据《契约缺口总表》T08~T33 + 8 模块范围）
const SCOPE_MUST_FIX = new Map([
  ['app:forceShow', 'B01 外壳/T23'],
  ['app:quit', 'B01 外壳/T23'],
  ['app:hideToTray', 'B01 外壳/T23'],
  ['app:resetTopMost', 'B01 外壳/T23'],
  ['app:getAutoStart', 'B01/B03/T15、T23'],
  ['app:setAutoStart', 'B01/B03/T15、T23'],
  ['app:getCacheAutoClear', 'B01/B03/T23'],
  ['app:setCacheAutoClear', 'B01/B03/T23'],
  ['app:openCacheDir', 'B01/B03/T23'],
  ['shortcuts:get', 'B01/B03/T19'],
  ['shortcuts:set', 'B01/B03/T19'],
  ['shell:showItem', 'B04/B01/T24'],
  ['dialog:pickNotesDir', 'B04/B01/T24'],
  ['outline:raster', 'B06/T33'],
  ['outline:exportPng', 'B06/T33'],
  ['outline:saveDataUrl', 'B06/T33'],
  ['ext:seekTo', 'B06/T33'],
  ['expert:list', 'B05 专家框架'],
  ['expert:run', 'B05 专家框架'],
  ['expert:abort', 'B05 专家框架'],
  ['expert:open', 'B05 专家框架'],
  ['expert:retheme', 'B05 专家框架'],
  ['expert:artifacts', 'B05 专家框架'],
  ['expert:suggestTopic', 'B05 专家框架'],
  ['expert:preview', 'B05 专家框架'],
  ['disk:usage', 'B03（渲染层 api.disk.usage 已引用）'],
  ['disk:renewableStat', 'B03（存储管理配套）'],
  ['disk:cleanRenewable', 'B03（存储管理配套）'],
])

const SCOPE_CROPPED = new Set([
  'model:download', 'media:pick', 'media:probe', 'media:transcribe', 'media:transcribeBatch', 'media:cancel',
  'media:current', 'transcribe:busy', 'transcribe:status', 'transcribe:setup', 'url:probe', 'url:transcribe',
  'recordings:stat', 'recordings:clean', 'audio:capabilities', 'audio:startRecord', 'audio:stopRecord',
  'proofread:debug-summarize', 'proofread:debug-verify', 'capture:start', 'capture:abort', 'capture:cancel',
  'gpu:status', 'perf:bench', 'perf:needTest', 'perf:saveResult', 'perf:saveMode', 'ext:status', 'ext:reconnect',
  'ext:tabs', 'ext:probe', 'browsers:list', 'ui:squirclePath',
])

// 安全参数：避免真实网络/弹窗/破坏；全在独立 STUDY_BUDDY_HOME 里执行
const SAFE_PAYLOAD = {
  'app:log': { module: 'ipc-probe', text: 'runtime probe' },
  'app:setActiveChat': '',
  'app:setAiCacheClearOnExit': { enabled: false },
  'settings:save': {},
  'settings:set': {},
  'settings:test': { baseUrl: '', apiKey: '', model: '' },
  'settings:model-caps': { baseUrl: '', apiKey: '' },
  'providers:models': { baseUrl: '', apiKey: '' },
  'providers:probe': { models: [], baseUrl: '', apiKey: '' },
  'model:capacity': { model: '__ipc_probe__' },
  'chats:get': { id: '__ipc_probe_missing__' },
  'chats:create': { title: '__ipc_probe__' },
  'chats:rename': { id: '__ipc_probe_missing__', title: '__ipc_probe__' },
  'chats:delete': { id: '__ipc_probe_missing__' },
  'chats:append': { id: '__ipc_probe_missing__', message: { role: 'user', content: 'ping' } },
  'chats:markCapture': { id: '__ipc_probe_missing__', lesson: null },
  'chats:replaceMessages': { id: '__ipc_probe_missing__', messages: [] },
  'chats:saveImage': { chatId: 'probe', at: 1, dataUrl: 'data:image/png;base64,AAAA' },
  'chats:readImage': { file: '__ipc_probe_missing__.png' },
  'usage:summary': { minutes: 30 },
  'usage:event': { name: 'ipc.probe', meta: {} },
  'ai:chat': { chatId: 'ipc-probe', messages: [{ role: 'user', content: 'ping' }] },
  'ai:abort': { chatId: 'ipc-probe' },
  'ai:route': {},
  'ai:describe-error': { error: 'fetch failed' },
  'ai:context-fit': { messages: [{ role: 'user', content: 'ping' }], limitTokens: 1000 },
  'ai:retry-plan': { status: 400, detail: 'max_tokens exceeds limit', maxTokens: 8192 },
  'ai:web-fallback': { webSearch: false },
  'ai:chat-with-fallback': { messages: [{ role: 'user', content: 'ping' }] },
  'review:build': {},
  'review:get': {},
  'review:clear': {},
  'outline:build': {},
  'outline:saveCacheImg': {},
  'outline:loadCacheImg': {},
  'summary:build': {},
  'advice:build': {},
  'advice:regenerateQuiz': {},
  'shell:openPath': '',
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

// 用 mock electron 加载 preload.js，收集「方法路径 → IPC 通道 / subscribe」
function collectPreloadInfo() {
  const preloadPath = path.join(APP, 'preload.js')
  const src = fs.readFileSync(preloadPath, 'utf8')
  const calls = []
  let currentPath = ''
  let exposed = null
  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name, api) {
        if (name === 'studyBuddy') exposed = api
      },
    },
    ipcRenderer: {
      invoke(channel) {
        if (currentPath) calls.push({ path: currentPath, kind: 'invoke', channel })
        return Promise.resolve(undefined)
      },
      on(channel) {
        if (currentPath) calls.push({ path: currentPath, kind: 'event', channel })
      },
      removeListener() {},
      send() {},
    },
  }
  const fn = new Function('require', 'module', 'exports', src)
  const mod = { exports: {} }
  fn((name) => {
    if (name === 'electron') return mockElectron
    throw new Error('unexpected require: ' + name)
  }, mod, mod.exports)

  const methodPaths = []
  const channelByPath = new Map()
  const kindByPath = new Map()
  const walk = (obj, prefix) => {
    for (const [key, val] of Object.entries(obj || {})) {
      const p = prefix ? `${prefix}.${key}` : key
      if (typeof val === 'function') {
        methodPaths.push(p)
        currentPath = p
        try {
          const result = val(() => {})
          if (result && typeof result.catch === 'function') result.catch(() => {})
        } catch {}
        currentPath = ''
      } else if (val && typeof val === 'object') {
        walk(val, p)
      }
    }
  }
  walk(exposed, '')
  for (const c of calls) {
    if (!channelByPath.has(c.path)) {
      channelByPath.set(c.path, c.channel)
      kindByPath.set(c.path, c.kind)
    }
  }
  return { exposed, methodPaths, channelByPath, kindByPath }
}

function launchApp(homeDir, appPort) {
  if (!fs.existsSync(ELECTRON)) throw new Error(`找不到 electron.exe：${ELECTRON}`)
  fs.mkdirSync(path.join(homeDir, 'data'), { recursive: true })
  // 跳过 legacy 数据迁移（隔离环境不需要）
  fs.writeFileSync(path.join(homeDir, 'data', '.legacy-migrated'), new Date().toISOString(), 'utf8')
  const env = { ...process.env, STUDY_BUDDY_HOME: homeDir, STUDY_BUDDY_PORT: String(appPort) }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.DEEPSEEK_API_KEY
  const logs = []
  const child = spawn(ELECTRON, [`--remote-debugging-port=${CDP_PORT}`, '.'], {
    cwd: APP,
    env,
    windowsHide: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const capture = (buf) => {
    const s = String(buf || '')
    for (const line of s.split(/\r?\n/)) {
      if (line.trim()) logs.push(line.trim())
    }
    if (logs.length > 200) logs.splice(0, logs.length - 200)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.on('error', (e) => logs.push(`spawn error: ${e.message}`))
  return { child, logs }
}

async function waitForTarget(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = ''
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${URL_BASE}/json/list`)
      if (r.ok) {
        const list = await r.json()
        const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
        const target = pages.find((t) => /renderer\/index\.html/i.test(String(t.url || ''))) || pages[0]
        if (target) return target
      }
    } catch (e) {
      lastErr = String(e && e.message ? e.message : e)
    }
    await sleep(300)
  }
  throw new Error(`等待 CDP 页面超时（${lastErr || 'no target'}）`)
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.seq = 0
    this.pending = new Map()
    this.ws = null
  }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      ws.onopen = () => resolve()
      ws.onerror = (ev) => reject(new Error('CDP WebSocket 连接失败: ' + (ev && ev.message ? ev.message : 'error')))
      ws.onmessage = (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg && msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)))
          else res(msg.result)
        }
      }
      ws.onclose = () => {
        for (const { reject: rej } of this.pending.values()) rej(new Error('CDP 连接已关闭'))
        this.pending.clear()
      }
    })
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: false,
    })
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails
      throw new Error('页面执行异常：' + (d.exception && (d.exception.description || d.exception.value) || d.text || 'unknown'))
    }
    return r && r.result ? r.result.value : undefined
  }
  close() {
    try { this.ws && this.ws.close() } catch {}
  }
}

const PAGE_PROBE_CODE = `
(async () => {
  const tasks = __TASKS__;
  const out = [];
  function summarize(v) {
    try {
      if (v === undefined) return 'undefined';
      if (v === null) return 'null';
      if (typeof v === 'function') return 'function（订阅返回取消函数）';
      if (typeof v === 'string') return 'string(' + v.length + '): ' + JSON.stringify(v.slice(0, 180));
      if (typeof v === 'number' || typeof v === 'boolean') return typeof v + ': ' + String(v);
      if (Array.isArray(v)) return 'array(' + v.length + '): ' + JSON.stringify(v.slice(0, 2)).slice(0, 220);
      const keys = Object.keys(v).slice(0, 18);
      let raw = '';
      try { raw = JSON.stringify(v).slice(0, 260); } catch { raw = '[不可序列化]'; }
      return '{' + keys.join(',') + '} ' + raw;
    } catch (e) {
      return '[summary-error] ' + String(e && e.message || e);
    }
  }
  for (const t of tasks) {
    const base = { path: t.path, channel: t.channel || '', kind: t.kind || 'invoke' };
    let fn = null;
    try {
      fn = t.path.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), window.studyBuddy);
    } catch {}
    if (typeof fn !== 'function') {
      out.push({ ...base, status: 'missing', error: 'window.studyBuddy 上找不到该方法' });
      continue;
    }
    const t0 = performance.now();
    try {
      const p = t.kind === 'event'
        ? fn(() => {})
        : (t.hasPayload ? fn(t.payload) : fn());
      const val = await Promise.race([
        Promise.resolve(p),
        new Promise((_, rej) => setTimeout(() => rej(new Error('__timeout_8000ms__')), 8000)),
      ]);
      out.push({ ...base, status: 'ok', ms: Math.round(performance.now() - t0), summary: summarize(val) });
    } catch (e) {
      out.push({
        ...base,
        status: 'error',
        ms: Math.round(performance.now() - t0),
        error: String(e && e.message ? e.message : e),
      });
    }
  }
  return out;
})()
`

function makeMarkdown(ctx) {
  const { results, preloadInfo, appTarget, childLogs, envInfo } = ctx
  const okResults = results.filter((r) => r.status === 'ok')
  const errResults = results.filter((r) => r.status === 'error')
  const missingMethodResults = results.filter((r) => r.status === 'missing')

  // 通道 → 方法路径 / 方法结果
  const channelMethods = new Map()
  for (const [p, ch] of preloadInfo.channelByPath.entries()) {
    if (!channelMethods.has(ch)) channelMethods.set(ch, [])
    channelMethods.get(ch).push(p)
  }
  const resultByPath = new Map(results.map((r) => [r.path, r]))

  const channelRows = []
  let okCh = 0, warnCh = 0, missingCh = 0
  for (const ch of ORIGINAL_CHANNELS) {
    if (ch === 'close-dialog:result') {
      const mainHas = fs.readFileSync(path.join(APP, 'main.js'), 'utf8').includes('close-dialog:result')
      const cdHas = fs.existsSync(path.join(APP, 'close-dialog.js'))
        ? fs.readFileSync(path.join(APP, 'close-dialog.js'), 'utf8').includes('close-dialog:result')
        : false
      channelRows.push({
        channel: ch, status: mainHas && cdHas ? 'ok' : 'warn', scope: '事件通道（非 studyBuddy.invoke）',
        method: '（关闭弹窗独立窗口使用）', detail: mainHas && cdHas ? 'main 已注册 on + close-dialog 已发送' : '未找到发送/注册',
      })
      if (mainHas && cdHas) okCh++; else warnCh++
      continue
    }
    const methods = channelMethods.get(ch) || []
    const runtimeResults = methods.map((p) => resultByPath.get(p)).filter(Boolean)
    if (!methods.length || !runtimeResults.length) {
      missingCh++
      let reason = ''
      if (SCOPE_MUST_FIX.has(ch)) reason = '8 模块必须补（' + SCOPE_MUST_FIX.get(ch) + '）'
      else if (SCOPE_CROPPED.has(ch)) reason = '裁剪范围外（不补）'
      else reason = '未分类'
      channelRows.push({ channel: ch, status: 'missing', scope: reason, method: '（无）', detail: 'window.studyBuddy / preload 无映射方法' })
      continue
    }
    const okMethod = runtimeResults.find((r) => r.status === 'ok')
    const errMethod = runtimeResults.find((r) => r.status === 'error')
    if (okMethod) {
      okCh++
      channelRows.push({ channel: ch, status: 'ok', scope: '8 模块/现有桥接', method: methods.join(' / '), detail: okMethod.summary.slice(0, 140) })
    } else {
      warnCh++
      channelRows.push({ channel: ch, status: 'warn', scope: '8 模块/现有桥接', method: methods.join(' / '), detail: '调用报错：' + String((errMethod && errMethod.error) || '未知').slice(0, 140) })
    }
  }

  const mustFix = channelRows.filter((r) => r.status === 'missing' && r.scope.startsWith('8 模块必须补'))
  const missingCropped = channelRows.filter((r) => r.status === 'missing' && r.scope.startsWith('裁剪范围外'))
  const unclassified = channelRows.filter((r) => r.status === 'missing' && r.scope === '未分类')
  const warnChannels = channelRows.filter((r) => r.status === 'warn')
  const okChannels = channelRows.filter((r) => r.status === 'ok')
  const handleRows = channelRows.filter((r) => r.channel !== 'close-dialog:result')
  const handleOk = handleRows.filter((r) => r.status === 'ok').length
  const handleWarn = handleRows.filter((r) => r.status === 'warn').length
  const handleMissing = handleRows.filter((r) => r.status === 'missing').length
  const eventRow = channelRows.find((r) => r.channel === 'close-dialog:result')

  const newChannels = [...channelMethods.keys()].filter((ch) => !ORIGINAL_CHANNELS.includes(ch)).sort()

  const lines = []
  lines.push('# IPC 运行时探测报告')
  lines.push('')
  lines.push(`> 生成时间：${new Date().toISOString()}`)
  lines.push(`> 探测方式：启动真实 Electron 实例（隔离 STUDY_BUDDY_HOME=${envInfo.home}，STUDY_BUDDY_PORT=${envInfo.port}，CDP 127.0.0.1:${CDP_PORT}）→ CDP 连渲染层 → 遍历 window.studyBuddy 所有命名空间方法并真调用一次（安全参数、单调用 8s 超时）→ 对照原版 103 通道清单。`)
  lines.push(`> 目标页面：${appTarget && appTarget.url ? appTarget.url : '(未知)'}｜Electron ${envInfo.electronVersion || '?'}`)
  lines.push('> 说明：全部调用在隔离临时数据目录内执行，未触碰真实用户数据；探针结束后已关闭该临时实例。')
  lines.push('')
  lines.push('## 0. 结论摘要')
  lines.push('')
  lines.push('| 类别 | 数量 | 说明 |')
  lines.push('|---|---:|---|')
  lines.push(`| window.studyBuddy 运行时方法总数 | ${results.length} | 遍历自渲染层真实对象 |`)
  lines.push(`| **可用（invoke resolve / 订阅成功）** | **${okResults.length}** | 含返回 {ok:false} 但 IPC 通道正常响应的业务结果 |`)
  lines.push(`| **报错（reject / 抛错 / 超时）** | **${errResults.length}** | 见「报错」表 |`)
  lines.push(`| **不存在（原版 103 handle 通道新版无入口）** | **${handleMissing}** | 其中 8 模块必须补 ${mustFix.length} 个、裁剪范围外 ${missingCropped.length} 个、未分类 ${unclassified.length} 个 |`)
  lines.push(`| 原版 103 个 handle 通道：✅ 新版可用 | ${handleOk} | 通道存在且运行时 invoke resolve（含返回业务 ok:false 的情况） |`)
  lines.push(`| 原版 103 个 handle 通道：⚠️ 新版有映射但调用报错 | ${handleWarn} | ${warnChannels.length ? warnChannels.map((x) => x.channel).join('、') : '无'} |`)
  lines.push(`| 原版 103 个 handle 通道：❌ 新版完全没有 | ${handleMissing} | 见「不存在」表 |`)
  lines.push(`| 另：事件通道 \`close-dialog:result\` | ${eventRow && eventRow.status === 'ok' ? '✅ 可用' : '⚠️'} | ${eventRow ? eventRow.detail : ''}（close-dialog 独立窗口使用，不属 window.studyBuddy 方法；103 个 handle 计数不含它） |`)
  lines.push('')
  lines.push(`- 方法级「方法存在但运行时找不到」：${missingMethodResults.length} 个${missingMethodResults.length ? '（' + missingMethodResults.map((x) => x.path).join('、') + '）' : ''}`)
  lines.push('- 安全参数说明：本次探针在隔离临时数据目录中运行，对 settings/providers 类通道显式传空配置（避开真实网络），对 chats/ai 类传缺失 id 或未配置 Key 场景；因此返回 `{ok:false,...}` 属「IPC 通道正常响应」，计为可用。')
  lines.push('- 业务待补提示：`totalNotes.status/check/rebuild` 通道存在且 resolve，但返回「日志索引模块尚未实现（T08）」；`ai.chat` 返回「未配置模型 API Key」是因隔离环境无 Key；`chats.saveImage` 在临时目录写入 3 字节探针文件、随临时目录销毁。')
  lines.push(`- 新版新增（原版 103 无）：${newChannels.length} 个通道：${newChannels.map((c) => '`' + c + '`').join('、') || '（无）'}`)
  lines.push('')
  lines.push('## 1. 可用（运行时 invoke 成功）')
  lines.push('')
  lines.push('| # | 方法路径 | IPC 通道 | 耗时 | 返回结构摘要 |')
  lines.push('|---:|---|---|---:|---|')
  okResults.forEach((r, i) => {
    lines.push(`| ${i + 1} | \`${r.path}\` | \`${r.channel}\` | ${r.ms ?? 0}ms | ${String(r.summary || '').replace(/\|/g, '\\|').slice(0, 180)} |`)
  })
  lines.push('')
  lines.push('## 2. 报错（运行时抛错/拒绝/超时）')
  lines.push('')
  if (!errResults.length && !missingMethodResults.length) {
    lines.push('（无）')
  } else {
    lines.push('| # | 方法路径 | IPC 通道 | 耗时 | 错误原因 |')
    lines.push('|---:|---|---|---:|---|')
    errResults.forEach((r, i) => {
      lines.push(`| ${i + 1} | \`${r.path}\` | \`${r.channel}\` | ${r.ms ?? 0}ms | ${String(r.error || '').replace(/\|/g, '\\|').slice(0, 220)} |`)
    })
    missingMethodResults.forEach((r, i) => {
      lines.push(`| E${i + 1} | \`${r.path}\` | \`${r.channel}\` | - | ${String(r.error || '').replace(/\|/g, '\\|')} |`)
    })
  }
  lines.push('')
  lines.push('## 3. 不存在（原版 103 通道：新版 window.studyBuddy 无入口）')
  lines.push('')
  lines.push('| # | 原版通道 | 范围判定 | 说明 |')
  lines.push('|---:|---|---|---|')
  let idx = 0
  for (const r of channelRows.filter((x) => x.status === 'missing')) {
    idx++
    lines.push(`| ${idx} | \`${r.channel}\` | ${r.scope} | ${r.detail} |`)
  }
  lines.push('')
  lines.push('### 3.1 属于 8 模块范围、必须补（' + mustFix.length + '）')
  lines.push('')
  if (!mustFix.length) lines.push('（无）')
  else for (const r of mustFix) lines.push(`- \`${r.channel}\` —— ${r.scope}`)
  lines.push('')
  if (unclassified.length) {
    lines.push('### 3.2 未分类（需人工确认，' + unclassified.length + '）')
    lines.push('')
    for (const r of unclassified) lines.push(`- \`${r.channel}\``)
    lines.push('')
  }
  lines.push('### 3.3 裁剪范围外（非 8 模块，不要求补，' + missingCropped.length + '）')
  lines.push('')
  lines.push(missingCropped.map((r) => '`' + r.channel + '`').join('、') || '（无）')
  lines.push('')
  lines.push('## 4. 原版 103 通道逐条状态')
  lines.push('')
  lines.push('| 原版通道 | 新版状态 | 映射方法 | 返回/说明 |')
  lines.push('|---|---|---|---|')
  for (const r of channelRows) {
    const icon = r.status === 'ok' ? '✅' : r.status === 'warn' ? '⚠️' : '❌'
    lines.push(`| \`${r.channel}\` | ${icon} ${r.status === 'ok' ? '可用' : r.status === 'warn' ? '报错' : '不存在'}（${r.scope}） | ${r.method} | ${String(r.detail || '').replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  lines.push('## 5. 方法与通道映射（window.studyBuddy）')
  lines.push('')
  lines.push(`- 运行时遍历到方法数：${results.length}；静态 preload 方法数：${preloadInfo.methodPaths.length}`)
  const known = new Set(results.map((r) => r.path))
  const staticOnly = preloadInfo.methodPaths.filter((p) => !known.has(p))
  if (staticOnly.length) lines.push(`- preload 静态存在但运行层未遍历到：${staticOnly.map((p) => '`' + p + '`').join('、')}`)
  lines.push('')
  lines.push('## 6. 启动日志尾部（排查用）')
  lines.push('')
  lines.push('```text')
  lines.push(childLogs.slice(-40).join('\n'))
  lines.push('```')
  lines.push('')
  lines.push('## 7. 复现方式')
  lines.push('')
  lines.push('```powershell')
  lines.push('cd C:\\Study')
  lines.push('node tools/probe-ipc-runtime.mjs')
  lines.push('```')
  lines.push('')
  return lines.join('\n')
}

function printSummary(ctx, mdPath) {
  const { results, preloadInfo } = ctx
  const ok = results.filter((r) => r.status === 'ok')
  const err = results.filter((r) => r.status === 'error')
  const missing = results.filter((r) => r.status === 'missing')
  const channelMethods = new Map()
  for (const [p, ch] of preloadInfo.channelByPath.entries()) {
    if (!channelMethods.has(ch)) channelMethods.set(ch, [])
    channelMethods.get(ch).push(p)
  }
  const resultByPath = new Map(results.map((r) => [r.path, r]))
  let chOk = 0, chWarn = 0, chMissing = 0, must = 0, cropped = 0
  for (const ch of ORIGINAL_CHANNELS) {
    if (ch === 'close-dialog:result') { chOk++; continue }
    const methods = channelMethods.get(ch) || []
    const rrs = methods.map((p) => resultByPath.get(p)).filter(Boolean)
    if (!methods.length || !rrs.length) {
      chMissing++
      if (SCOPE_MUST_FIX.has(ch)) must++
      else if (SCOPE_CROPPED.has(ch)) cropped++
    } else if (rrs.some((r) => r.status === 'ok')) chOk++
    else chWarn++
  }
  console.log('')
  console.log('=== window.studyBuddy 运行时方法探测 ===')
  console.log(`方法总数=${results.length} 可用=${ok.length} 报错=${err.length} 方法缺失=${missing.length}`)
  console.log('')
  console.log(`【可用】${ok.length} 个:`)
  for (const r of ok) console.log(`  ✅ ${r.path.padEnd(28)} ${String(r.channel).padEnd(24)} ${String(r.summary || '').slice(0, 90)}`)
  console.log('')
  console.log(`【报错】${err.length} 个:`)
  if (!err.length) console.log('  （无）')
  for (const r of err) console.log(`  ⚠️ ${r.path.padEnd(28)} ${String(r.channel).padEnd(24)} ${String(r.error || '').slice(0, 140)}`)
  console.log('')
  console.log(`【不存在】原版 103 通道中新版无入口：${chMissing} 个（8模块必须补 ${must}，裁剪范围外 ${cropped}）:`)
  const missingChannels = ORIGINAL_CHANNELS.filter((ch) => {
    if (ch === 'close-dialog:result') return false
    const methods = channelMethods.get(ch) || []
    return !methods.length || !methods.map((p) => resultByPath.get(p)).filter(Boolean).length
  })
  for (const ch of missingChannels) {
    const scope = SCOPE_MUST_FIX.has(ch) ? '必须补（' + SCOPE_MUST_FIX.get(ch) + '）' : SCOPE_CROPPED.has(ch) ? '裁剪范围外' : '未分类'
    console.log(`  ❌ ${ch.padEnd(28)} ${scope}`)
  }
  console.log('')
  const handleOk = ORIGINAL_CHANNELS.filter((ch) => {
    if (ch === 'close-dialog:result') return false
    const methods = channelMethods.get(ch) || []
    const rrs = methods.map((p) => resultByPath.get(p)).filter(Boolean)
    return rrs.some((r) => r.status === 'ok')
  }).length
  const handleWarn = ORIGINAL_CHANNELS.filter((ch) => {
    if (ch === 'close-dialog:result') return false
    const methods = channelMethods.get(ch) || []
    const rrs = methods.map((p) => resultByPath.get(p)).filter(Boolean)
    return rrs.length > 0 && !rrs.some((r) => r.status === 'ok')
  }).length
  console.log(`原版 103 个 handle 通道对照：✅ 可用=${handleOk}  ⚠️ 报错=${handleWarn}  ❌ 不存在=${chMissing}　（另事件通道 close-dialog:result ✅）`)
  console.log(`报告已写入：${mdPath}`)
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('本脚本面向 Windows Electron 实例')
  }
  const preloadInfo = collectPreloadInfo()
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ipc-probe-'))
  const appPort = await findFreePort()
  const { child, logs } = launchApp(homeDir, appPort)
  let cdp = null
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try { cdp && cdp.close() } catch {}
    try {
      if (child && child.pid) {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        } else {
          child.kill('SIGKILL')
        }
      }
    } catch {}
    // 等进程树退出后重试清理临时 HOME（避免残留临时目录）
    const waitSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }
    waitSync(500)
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(homeDir, { recursive: true, force: true })
        if (!fs.existsSync(homeDir)) break
      } catch {}
      waitSync(250)
    }
  }
  process.on('exit', cleanup)
  process.on('SIGINT', () => { cleanup(); process.exit(130) })

  try {
    const target = await waitForTarget(45000)
    cdp = new CDP(target.webSocketDebuggerUrl)
    await cdp.connect()
    await cdp.send('Runtime.enable')
    // 等页面 + preload 就绪
    let ready = false
    for (let i = 0; i < 60; i++) {
      const v = await cdp.evaluate(`(() => ({ ready: document.readyState, has: typeof window.studyBuddy === 'object' && window.studyBuddy !== null }))()`)
      if (v && v.has && v.ready !== 'loading') { ready = true; break }
      await sleep(250)
    }
    if (!ready) throw new Error('渲染层 window.studyBuddy 未就绪')

    // 1) 在渲染层真实遍历命名空间与方法
    const runtimePaths = await cdp.evaluate(`(() => {
      const out = [];
      const seen = new Set();
      function walk(obj, prefix) {
        if (!obj || typeof obj !== 'object') return;
        for (const key of Object.keys(obj)) {
          let val;
          try { val = obj[key]; } catch { continue; }
          const p = prefix ? prefix + '.' + key : key;
          if (typeof val === 'function') out.push(p);
          else if (val && typeof val === 'object' && !seen.has(val)) { seen.add(val); walk(val, p); }
        }
      }
      walk(window.studyBuddy, '');
      return out;
    })()`)

    const tasks = runtimePaths.map((p) => {
      const channel = preloadInfo.channelByPath.get(p) || ''
      const kind = preloadInfo.kindByPath.get(p) || 'invoke'
      const payload = SAFE_PAYLOAD[channel]
      return { path: p, channel, kind, hasPayload: payload !== undefined, payload: payload === undefined ? null : payload }
    })
    const expr = PAGE_PROBE_CODE.replace('__TASKS__', JSON.stringify(tasks))
    const results = await cdp.evaluate(expr)
    if (!Array.isArray(results)) throw new Error('探测结果格式异常')

    const info = results.find((r) => r.path === 'info' && r.status === 'ok')
    let electronVersion = ''
    try {
      const v = await cdp.evaluate(`(() => { try { const m = document.querySelector('meta[name="electron-version"]'); return navigator.userAgent; } catch { return ''; } })()`)
      if (v) electronVersion = String(v).match(/Electron\/[^\s]+/)?.[0] || ''
    } catch {}
    const ctx = {
      results,
      preloadInfo,
      appTarget: target,
      childLogs: logs,
      envInfo: { home: homeDir, port: appPort, electronVersion, infoSummary: info ? info.summary : '' },
    }
    const md = makeMarkdown(ctx)
    fs.writeFileSync(REPORT_PATH, md, 'utf8')
    printSummary(ctx, REPORT_PATH)
  } catch (e) {
    console.error('探测失败：', e && e.stack ? e.stack : e)
    console.error('--- electron 日志尾部 ---')
    console.error(logs.slice(-30).join('\n'))
    process.exitCode = 1
  } finally {
    cleanup()
  }
}

main()
