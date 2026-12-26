'use strict'

// M2c 离线单测：学习者画像 / 双角色 / 缓存键与模型分级路由 / settings.modelTiers
// 运行：node tools/test-m2c.cjs（临时 STUDY_BUDDY_HOME，不触碰 C:\Study\data）

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-m2c-test-'))
const DATA = path.join(ROOT, 'data')
fs.mkdirSync(DATA, { recursive: true })
process.env.STUDY_BUDDY_HOME = ROOT

const profile = require('../app/core/profile')
const cache = require('../app/core/cache')
const settings = require('../app/core/settings')

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`PASS  ${name}${detail ? '  — ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  — ' + detail : ''}`) }
}

;(async () => {
  const deps = { dataDir: DATA }

  // ---------- 画像 ----------
  const p0 = profile.getProfile(deps)
  check('profile: 默认空画像 role=null', p0.role === null && p0.schemaVersion === 1 && p0.language === 'zh-CN' && p0.goals.length === 0)
  const s1 = profile.setProfile({ role: 'student', stage: '本科', major: '计算机', goals: ['期末复习', '考研', '期末复习'], level: '基础' }, deps)
  check('profile: 保存学生画像并去重 goals', s1.ok && s1.profile.role === 'student' && s1.profile.goals.length === 2 && s1.profile.updatedAt > 0)
  const p1 = profile.getProfile(deps)
  check('profile: 读取持久化', p1.role === 'student' && p1.stage === '本科' && p1.major === '计算机')
  const s2 = profile.setProfile({ role: 'teacher', level: '教师备课', goals: '备课，命题' }, deps)
  check('profile: 切换教师角色 + 字符串 goals 归一化', s2.ok && s2.profile.role === 'teacher' && s2.profile.goals.join(',') === '备课,命题')
  const sBad = profile.setProfile({ role: 'admin' }, deps)
  check('profile: 非法角色归一化为 null', sBad.ok && sBad.profile.role === null)

  const sumStudent = profile.summarizeForPrompt({ role: 'student', stage: '本科', major: '计算机', goals: ['考研'], level: '零基础', language: 'zh-CN' })
  const sumTeacher = profile.summarizeForPrompt({ role: 'teacher', stage: '高中', major: '物理', goals: ['备课'], level: '教师备课', language: 'en' })
  const sumDefault = profile.summarizeForPrompt(profile.emptyProfile())
  check('profile: 三种画像提示摘要明显不同', sumStudent.includes('学生') && sumStudent.includes('零基础') && sumTeacher.includes('教师') && sumTeacher.includes('物理') && sumTeacher.includes('en') && sumDefault === '')
  check('profile: profileHash 随画像变化', profile.profileHash({ role: 'student', level: '基础' }) !== profile.profileHash({ role: 'student', level: '进阶' }) && profile.profileHash({ role: 'student', level: '基础' }) === profile.profileHash({ role: 'student', level: '基础' }))

  const m1 = profile.recordMastery('监督学习', 0.8, deps)
  const m2 = profile.recordMastery('监督学习', 0.4, deps)
  check('profile: 掌握度记录与滑动平均', m1.ok && m2.ok && Math.abs(m2.profile.mastery['监督学习'] - 0.64) < 0.001, JSON.stringify(m2.profile.mastery))
  check('profile: 非法掌握度拒绝', profile.recordMastery('', 0.5, deps).ok === false && profile.recordMastery('x', 'bad', deps).ok === false)
  const eb = profile.addErrorBook({ question: '什么是过拟合？', wrong: '训练误差大', right: '训练好测试差', concept: '过拟合' }, deps)
  check('profile: 错题本添加', eb.ok && eb.profile.errorBook.length === 1 && eb.profile.errorBook[0].resolved === false)
  const ebRes = profile.resolveErrorBook(eb.profile.errorBook[0].id, deps)
  check('profile: 错题标记已解决', ebRes.ok && ebRes.profile.errorBook[0].resolved === true)
  check('profile: 清空画像恢复默认', (() => { const r = profile.clearProfile(deps); const p = profile.getProfile(deps); return r.ok && p.role === null && p.stage === '' && Object.keys(p.mastery).length === 0 && p.errorBook.length === 0 })())

  // 损坏 profile.json 自动备份
  fs.writeFileSync(profile.profileFile(deps), '{broken', 'utf8')
  const pAfterCorrupt = profile.getProfile(deps)
  const bak = fs.readdirSync(DATA).filter((n) => /^profile\.json\.corrupt-\d+\.bak$/.test(n))
  check('profile: 损坏文件自动备份并回退空画像', pAfterCorrupt.role === null && bak.length === 1)

  // ---------- 缓存与模型分级 ----------
  const base = { sourceHash: 'sha256:abc', promptVer: 16, templateId: 'summary-onepage', profileHash: 'pf1', model: 'm1', module: 'summary' }
  const k0 = cache.computeCacheKey(base)
  check('cache: 相同输入 key 稳定', k0 === cache.computeCacheKey({ ...base }))
  check('cache: sourceHash 变化即失效', cache.computeCacheKey({ ...base, sourceHash: 'sha256:def' }) !== k0)
  check('cache: promptVer 变化即失效', cache.computeCacheKey({ ...base, promptVer: 17 }) !== k0)
  check('cache: templateId 变化即失效', cache.computeCacheKey({ ...base, templateId: 'summary-cornell' }) !== k0)
  check('cache: profileHash 变化即失效', cache.computeCacheKey({ ...base, profileHash: 'pf2' }) !== k0)
  check('cache: model 变化即失效', cache.computeCacheKey({ ...base, model: 'm2' }) !== k0)
  check('cache: module 变化即失效', cache.computeCacheKey({ ...base, module: 'outline' }) !== k0)

  const logs = []
  const cdeps = { dataDir: DATA, log: (t) => logs.push(t) }
  let calls = 0
  const compute = async () => { calls++; return { text: '生成结果 ' + calls } }
  const r1 = await cache.withCache(base, compute, cdeps)
  const r2 = await cache.withCache(base, compute, cdeps)
  check('cache: 首次未命中计算并写入', r1.ok && r1.hit === false && calls === 1 && r2.value.text === '生成结果 1')
  check('cache: 重复生成命中缓存不重复计算', r2.ok && r2.hit === true && calls === 1)
  check('cache: 命中/未命中写日志', logs.some((l) => l.includes('[cache] 未命中')) && logs.some((l) => l.includes('[cache] 命中')) && logs.some((l) => l.includes('[cache] 写入')))
  const r3 = await cache.withCache({ ...base, promptVer: 17 }, compute, cdeps)
  check('cache: promptVer 变更后重新计算（旧缓存自然失效）', r3.hit === false && calls === 2)
  check('cache: getCached/setCached 直接读写', cache.getCached(k0, cdeps).hit === true && cache.setCached('manualkey', { a: 1 }, cdeps).ok && cache.getCached('manualkey', cdeps).value.a === 1)
  // 损坏缓存文件 → 备份并当未命中
  fs.writeFileSync(cache.cacheFile(k0, cdeps), '{bad', 'utf8')
  const miss = cache.getCached(k0, cdeps)
  const cbak = fs.readdirSync(cache.cacheRoot(cdeps)).filter((n) => /\.corrupt-\d+\.bak$/.test(n))
  check('cache: 损坏缓存备份并当未命中', miss.hit === false && cbak.length === 1)
  check('cache: clearCache 清空', cache.clearCache(cdeps).ok && fs.readdirSync(cache.cacheRoot(cdeps)).filter((n) => n.endsWith('.json')).length === 0)
  check('cache: token 估算（中文/英文）', cache.estimateTokens('监督学习') === 4 && cache.estimateTokens('abcdefgh') === 2 && cache.estimateTokens('') === 0)

  const tier1 = cache.resolveModelTier({ model: 'main-model', modelTiers: { light: 'light-model', strong: 'strong-model' } }, 'light')
  const tier2 = cache.resolveModelTier({ model: 'main-model', modelTiers: { light: '', strong: '' } }, 'strong')
  const tier3 = cache.resolveModelTier({ model: 'general-model', modelMode: 'advanced', advModels: { ll: { main: 'adv-main' } } }, 'light')
  check('cache: 模型分级路由 light/strong 生效', tier1.model === 'light-model' && tier1.fellBack === false && tier1.tier === 'light')
  check('cache: 空配置回退主模型并标记 fellBack', tier2.model === 'main-model' && tier2.fellBack === true)
  check('cache: 第103轮单模型形态忽略旧 advModels，回退主模型', tier3.model === 'general-model' && tier3.fellBack === true)

  // ---------- settings.modelTiers（隔离 HOME） ----------
  const saved = settings.setMany({ modelTiers: { light: '  qwen-plus ', strong: 'deepseek-v4.1-flash-1214' } })
  const all = settings.getAll()
  check('settings: modelTiers 保存并 trim 归一化', saved && all.modelTiers && all.modelTiers.light === 'qwen-plus' && all.modelTiers.strong === 'deepseek-v4.1-flash-1214', JSON.stringify(all.modelTiers))
  settings.setMany({ modelTiers: { light: 123, strong: null } })
  const all2 = settings.getAll()
  check('settings: modelTiers 非法值回退空串', all2.modelTiers.light === '' && all2.modelTiers.strong === '')

  // ---------- 第082轮：真实 ai.chat 中止终态 / 联网兜底中止 / 复盘取消（B1/H1/M1） ----------
  const aiCore = require('../app/core/ai')
  const { registerChatIpc } = require('../app/ipc/chat')
  const reviewIpc = require('../app/ipc/review')
  const enc = new TextEncoder()
  const sseFrame = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
  const testSettings = { apiKey: 'sk-test-082', baseUrl: 'https://mock.local/v1', model: 'mock-model' }
  const aiOpts = (fetchImpl, extra) => ({ readSettings: () => testSettings, fetch: fetchImpl, log: () => {}, tokenStats: { add() {} }, ...(extra || {}) })
  const partialFetch = async (url, init) => {
    const signal = init && init.signal
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(sseFrame('前半段回答')))
        const fail = () => { try { controller.error(abortError()) } catch {} }
        if (signal) {
          if (signal.aborted) fail()
          else signal.addEventListener('abort', fail, { once: true })
        }
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  {
    const ext = new AbortController()
    const p = aiCore.chat({ messages: [{ role: 'user', content: '你好' }], skipPersona: true, enableSearch: false, signal: ext.signal }, aiOpts(partialFetch))
    setTimeout(() => { try { ext.abort() } catch {} }, 30)
    let r = null
    let threw = null
    try { r = await p } catch (e) { threw = e }
    check('B1 ai.chat 外部 signal 中止返回 ok:true/aborted:true/reply 含前半段（无 ReferenceError）', !threw && r && r.ok === true && r.aborted === true && String(r.reply).includes('前半段回答') && Array.isArray(r.context) && typeof r.contextChars === 'number', threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, reply: r && r.reply }))
  }
  {
    const handlers = {}
    const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn } }
    const chatAi = {
      chat: (p, o) => aiCore.chat(p, { ...(o || {}), readSettings: () => testSettings, fetch: partialFetch, log: () => {}, tokenStats: { add() {} } }),
      abortAiChat: aiCore.abortAiChat,
    }
    registerChatIpc({ ipcMain, store: {}, ai: chatAi, tokenStats: { read: () => ({}) }, appendAppLog: () => {}, getWindow: () => null })
    const p = handlers['ai:chat']({}, { chatId: 'c-082', messages: [{ role: 'user', content: '你好' }], skipPersona: true, enableSearch: false })
    setTimeout(() => { try { handlers['ai:abort']({}, { chatId: 'c-082' }) } catch {} }, 30)
    const r = await p
    check('B1 ipc/chat chatId+abortAiChat 级联返回 aborted:true 且保留部分回答', r && r.ok === true && r.aborted === true && String(r.reply).includes('前半段回答'), JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, error: r && r.error, reply: r && r.reply }))
  }
  {
    const fullFetch = async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(sseFrame('主模型完整回答。')))
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 10 } })}\n\n`))
          controller.enqueue(enc.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const ext = new AbortController()
    let retrieveCalls = 0
    const retrieve = async () => {
      retrieveCalls++
      if (retrieveCalls === 1) return { ok: false, error: 'pre-retrieve-miss' }
      setTimeout(() => { try { ext.abort() } catch {} }, 20)
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError())
        if (ext.signal.aborted) onAbort()
        else ext.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
    let r = null
    let threw = null
    try {
      r = await aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }], signal: ext.signal }, aiOpts(fullFetch, { retrieve }))
    } catch (e) { threw = e }
    check('H1 主模型完成后兜底检索期间中止 → aborted:true 且无兜底附录', !threw && r && r.ok === true && r.aborted === true && String(r.reply).includes('主模型完整回答') && !String(r.reply).includes('以下由应用代为联网检索'), threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, usedFallback: r && r.usedFallback, reply: String(r && r.reply).slice(0, 80) }))
  }
  {
    const ext = new AbortController()
    const fetchImpl = async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(sseFrame('主模型完整回答2。')))
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`))
          controller.enqueue(enc.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const opts = aiOpts(fetchImpl, { onDelta: (text) => { if (String(text).includes('主模型完整回答2')) { try { ext.abort() } catch {} } }, retrieve: async () => ({ ok: false, error: 'miss' }) })
    let r = null
    let threw = null
    try {
      r = await aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }], signal: ext.signal }, opts)
    } catch (e) { threw = e }
    check('H1 主模型流刚结束瞬间 abort → aborted:true 且无兜底附录', !threw && r && r.ok === true && r.aborted === true && String(r.reply).includes('主模型完整回答2') && !String(r.reply).includes('以下由应用代为联网检索'), threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, reply: String(r && r.reply).slice(0, 60) }))
  }
  {
    // M1：复盘取消时 chat 返回 {ok:true,aborted:true} → outline/summary/advice 均返回 canceled
    const logDir = path.join(DATA, 'log')
    fs.mkdirSync(logDir, { recursive: true })
    const logFile = path.join(logDir, 'lesson-082.md')
    const logBody = '[00:00] 监督学习需要带标签的数据。\n\n[05:00] 正则化可以缓解过拟合。'
    fs.writeFileSync(logFile, `# 测试课程\n\n${logBody}\n`, 'utf8')
    const meta = { file: logFile, title: '测试课程', course: '机器学习', kind: 'course', duration: '10:00', durationSec: 600, segments: 2, mtime: Date.now() }
    const mkDeps = (chatFn, signal) => ({
      dataDir: DATA,
      notesDir: logDir,
      logsDir: logDir,
      readLog: () => ({ title: '测试课程', course: '机器学习', kind: 'course', duration: '10:00', durationSec: 600, segments: 2, transcript: logBody }),
      readLogMeta: () => meta,
      listLogs: () => [meta],
      chat: chatFn,
      hasKey: () => true,
      readSettings: () => ({ aiMode: 'standard', model: 'mock-model', apiKey: 'sk-test-082' }),
      _reviewSignal: signal,
      log: () => {},
      appendAppLog: () => {},
    })
    for (const [name, fn] of [['outline', reviewIpc.buildOutline], ['summary', reviewIpc.buildSummary], ['advice', reviewIpc.buildAdvice]]) {
      const ctl = new AbortController()
      const chatFn = async () => { ctl.abort(); return { ok: true, aborted: true, reply: '{"branches":[],"sections":[],"summary":[],"advice":[]}' } }
      const r = await fn({ file: logFile, force: true }, mkDeps(chatFn, ctl.signal))
      check(`M1 复盘 ${name} 在 _reviewSignal abort + chat 返回 aborted 终态时返回 canceled`, r && r.ok === false && r.error === 'canceled', JSON.stringify({ ok: r && r.ok, error: r && r.error, detail: r && r.detail }))
    }
    // 中-1：coerceChatText 先判 aborted 再判 ok===false
    check('M1 coerceChatText 遇 {ok:false,aborted:true} 抛 canceled 而非上游 error', (() => { try { reviewIpc.coerceChatText({ ok: false, aborted: true, error: 'upstream-x' }); return false } catch (e) { return String(e && e.message) === 'canceled' } })())
    // 中-1：summary/advice 首答非 JSON + 重试 aborted → canceled（不是 parse-failed）
    for (const [name, fn] of [['summary', reviewIpc.buildSummary], ['advice', reviewIpc.buildAdvice]]) {
      const ctl = new AbortController()
      let calls = 0
      const chatFn = async () => {
        calls++
        if (calls === 1) return 'not-json-at-all'
        ctl.abort()
        return { ok: true, aborted: true, reply: '{"summary":{},"advice":{}}' }
      }
      const r = await fn({ file: logFile, force: true }, mkDeps(chatFn, ctl.signal))
      check(`M1 复盘 ${name} 首答非 JSON + 重试 aborted → canceled（非 parse-failed）`, r && r.ok === false && r.error === 'canceled' && calls === 2, JSON.stringify({ ok: r && r.ok, error: r && r.error, calls }))
    }
  }
  // ---------- 第083轮：中-3 中止判据以真实信号为准；低-1 慢检索可中止；低-2 web-ask 兜底不追加附录；低-4 chat-with-fallback 契约 ----------
  {
    const fullFetchClaim = async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(sseFrame('以下来自联网搜索：主模型完整回答。')))
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`))
          controller.enqueue(enc.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const runM3 = async (retrieveImpl) => {
      const ext = new AbortController()
      let r = null
      let threw = null
      try {
        r = await aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }], signal: ext.signal }, aiOpts(fullFetchClaim, { retrieve: retrieveImpl(ext) }))
      } catch (e) { threw = e }
      return { r, threw, ext }
    }
    const mkRetrieve = (errOrResult, callsToThrow) => (ext) => {
      let n = 0
      return async () => {
        n++
        if (n < callsToThrow) return { ok: false, error: 'pre-miss' }
        if (errOrResult === 'ok-false') return { ok: false, error: 'timeout' }
        throw errOrResult
      }
    }
    // ① 无 abort + retrieve 抛 AbortError(timeout) → 不返回 aborted:true，告警照常追加
    {
      const { r, threw } = await runM3(mkRetrieve(Object.assign(new Error('timeout'), { name: 'AbortError' }), 2))
      check('中-3 无 abort + retrieve 抛 AbortError(timeout) → 不误判 aborted:true 且照常追加无证据告警', !threw && r && r.ok === true && r.aborted !== true && r.warningAdded === true && String(r.reply).includes('需要你自己核对'), threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, warningAdded: r && r.warningAdded }))
    }
    // ③ TimeoutError / ECONNRESET / {ok:false} → 正常告警
    for (const [label, err] of [['TimeoutError', Object.assign(new Error('timed out'), { name: 'TimeoutError' })], ['ECONNRESET', new Error('read ECONNRESET')], ['ok:false', 'ok-false']]) {
      const { r, threw } = await runM3(mkRetrieve(err, 2))
      check(`中-3 ${label} 按普通过错处理：照常追加无证据告警`, !threw && r && r.ok === true && r.aborted !== true && r.warningAdded === true, threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, warningAdded: r && r.warningAdded }))
    }
    // ② 真实 abort → aborted:true 且无附录
    {
      const retrieve = (ext) => { let n = 0; return async () => { n++; if (n < 2) return { ok: false, error: 'pre-miss' }; setTimeout(() => { try { ext.abort() } catch {} }, 20); await new Promise((resolve, reject) => { const onAbort = () => reject(abortError()); if (ext.signal.aborted) onAbort(); else ext.signal.addEventListener('abort', onAbort, { once: true }) }) } }
      const { r, threw } = await runM3(retrieve)
      check('中-3 真实 abort → aborted:true 且无兜底附录', !threw && r && r.ok === true && r.aborted === true && !String(r.reply).includes('以下由应用代为联网检索'), threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, reply: String(r && r.reply).slice(0, 60) }))
    }
    // ④ 内部 Error('用户已停止生成') 且 signal.aborted → aborted:true
    {
      const retrieve = (ext) => { let n = 0; return async () => { n++; if (n < 2) return { ok: false, error: 'pre-miss' }; ext.abort(); throw new Error('用户已停止生成') } }
      const { r, threw } = await runM3(retrieve)
      check('中-3 内部 Error(用户已停止生成) 且 signal.aborted → aborted:true', !threw && r && r.ok === true && r.aborted === true, threw ? String(threw.message) : JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted }))
    }
    // 低-1：永不 resolve 的预检索，abort 后 <300ms 返回 aborted:true；不 abort 时照常等待
    {
      const ext = new AbortController()
      const slowRetrieve = () => new Promise(() => {})
      const t0 = Date.now()
      const p = aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }], signal: ext.signal }, aiOpts(fullFetchClaim, { retrieve: slowRetrieve }))
      setTimeout(() => { try { ext.abort() } catch {} }, 50)
      let r = null
      try { r = await p } catch {}
      const ms = Date.now() - t0
      check('低-1 预检索永不 resolve，abort 后 <300ms 返回 aborted:true 且无附录', r && r.ok === true && r.aborted === true && ms < 300 && !String(r.reply).includes('以下由应用代为联网检索'), `ms=${ms}`)
    }
    {
      const ext = new AbortController()
      let calls = 0
      const retrieve = () => { calls++; if (calls === 1) return { ok: false, error: 'pre-miss' }; setTimeout(() => { try { ext.abort() } catch {} }, 50); return new Promise(() => {}) }
      const t0 = Date.now()
      let r = null
      try { r = await aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }], signal: ext.signal }, aiOpts(fullFetchClaim, { retrieve })) } catch {}
      const ms = Date.now() - t0
      check('低-1 兜底检索永不 resolve，abort 后 <300ms 返回 aborted:true 且无附录', r && r.ok === true && r.aborted === true && ms < 300 && !String(r.reply).includes('以下由应用代为联网检索'), `ms=${ms}`)
    }
    {
      let calls = 0
      const retrieve = () => { calls++; if (calls === 1) return { ok: false, error: 'pre-miss' }; return new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'slow-miss' }), 120)) }
      const t0 = Date.now()
      let r = null
      try { r = await aiCore.chat({ messages: [{ role: 'user', content: '请整理 https://example.org/page 的内容' }] }, aiOpts(fullFetchClaim, { retrieve })) } catch {}
      const ms = Date.now() - t0
      check('低-1 不 abort 时照常等待检索返回（不提前结束）', r && r.ok === true && r.aborted !== true && ms >= 100, `ms=${ms}`)
    }
  }
  {
    // 低-2：web-ask 插件兜底补答遇中止不追加附录
    const webAsk = require('../app/core/web-ask')
    const baseInput = { question: '问题', reply: '主模型回答', modelSearched: false, appInjected: false, pageCanAnswer: false, isSilentAsk: false, log: () => {} }
    const retrieve = async () => ({ ok: true, context: '检索上下文', engine: 'mock', sources: [{ title: 'x' }] })
    const r1 = await webAsk.runWebAskPluginFallback(baseInput, { retrieve, chat: async () => ({ ok: true, aborted: true, reply: 'x' }), log: () => {} })
    check('低-2 web-ask 兜底 chat 返回 aborted → 返回 aborted 终态且不追加附录', r1 && r1.aborted === true && r1.fallbackUsed === false && r1.appInjected === false && !String(r1.reply).includes('以下由应用代为联网检索'), JSON.stringify({ aborted: r1 && r1.aborted, fallbackUsed: r1 && r1.fallbackUsed, hasAppendix: String(r1 && r1.reply).includes('以下由应用代为联网检索') }))
    const r2 = await webAsk.runWebAskPluginFallback(baseInput, { retrieve, chat: async () => { throw new Error('aborted') }, log: () => {} })
    check('低-2 web-ask 兜底 chat 抛 aborted → 返回 aborted 终态且不追加附录', r2 && r2.aborted === true && r2.fallbackUsed === false && !String(r2.reply).includes('以下由应用代为联网检索'), JSON.stringify({ aborted: r2 && r2.aborted, fallbackUsed: r2 && r2.fallbackUsed, hasAppendix: String(r2 && r2.reply).includes('以下由应用代为联网检索') }))
  }
  {
    // 低-4：ai:chat-with-fallback 不再把 aborted 终态当成功文本
    const { registerAiIpc } = require('../app/ipc/ai')
    const h = {}
    registerAiIpc({ ipcMain: { handle: (ch, fn) => { h[ch] = fn } }, appendAppLog: () => {}, chat: async () => ({ ok: true, aborted: true, reply: '部分回答' }), settings: { getAll: () => ({ apiKey: 'sk-test-083', model: 'mock' }) } })
    const r = await h['ai:chat-with-fallback']({}, { messages: [{ role: 'user', content: 'hi' }] })
    check('低-4 ai:chat-with-fallback 遇 aborted 终态返回 aborted 标记且 reply 为字符串', r && r.ok === true && r.aborted === true && typeof r.reply === 'string' && r.reply === '部分回答', JSON.stringify(r))
  }
  {
    // 低-5：视觉配置引导（prepared.blocked）分支在信号已中止时返回 aborted 终态而非 ok:true 引导
    const ctl = new AbortController()
    ctl.abort()
    const img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    let r = null
    try {
      r = await aiCore.chat({ messages: [{ role: 'user', content: '看图' }], image: img, signal: ctl.signal, skipPersona: true, enableSearch: false }, aiOpts(async () => { throw new Error('should-not-fetch') }, { readSettings: () => ({ ...testSettings, model: 'qwen-plus' }) }))
    } catch {}
    check('低-5 prepared.blocked 分支在 signal 已中止时返回 aborted:true（不返回 ok:true 配置引导）', r && r.ok === true && r.aborted === true && !r.visionBlocked, JSON.stringify({ ok: r && r.ok, aborted: r && r.aborted, visionBlocked: r && r.visionBlocked }))
  }

  console.log(`\n=== M2c 单测：${pass} PASS / ${fail} FAIL ===`)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(fail ? 1 : 0)
})().catch((e) => {
  console.error('TEST ERROR', e)
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch {}
  process.exit(2)
})
