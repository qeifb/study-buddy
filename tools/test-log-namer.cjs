#!/usr/bin/env node
// v1.17.1：app/core/log-namer.js 单元测试（AI 日志命名 ≤15 字 / 离线不改名 / 失败保留原名 / Total.md 同步）
// 用法：node tools/test-log-namer.cjs   退出码：0 全过；1 有失败
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-log-namer-'))
process.env.STUDY_BUDDY_HOME = TMP_ROOT
const logNamer = require(path.join(__dirname, '..', 'app', 'core', 'log-namer.js'))
const media = require(path.join(__dirname, '..', 'app', 'core', 'media.js'))
const lessons = require(path.join(__dirname, '..', 'app', 'core', 'lessons.js'))
const tot = require(path.join(__dirname, '..', 'app', 'core', 'total-notes.js'))
const paths = require(path.join(__dirname, '..', 'app', 'core', 'paths.js'))

let pass = 0
const fails = []
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name) } else { fails.push(name); console.log('  ❌ ' + name) } }
function section(t) { console.log('\n== ' + t + ' ==') }
const cpLen = (s) => Array.from(String(s || '')).length

function freshDir(name) {
  // 真实场景日志都在数据根 data/log 下（Total.md 的 rel 以 LOG_DIR 为基准），测试目录放在其子目录
  const d = path.join(paths.getLogsDir(), name)
  fs.mkdirSync(d, { recursive: true })
  return d
}
function makeLog(dir, title, opts = {}) {
  const w = media.writeMediaLog(dir, { title, segments: [{ start: 0, text: '今天讲配色：两个颜色定风格，第三个颜色决定记忆点。' }], duration: 36, file: opts.file || 'video.mp4', video: true })
  return w.file
}

;(async () => {
  section('一、sanitizeAiLogTitle 清洗与长度')
  ok(logNamer.sanitizeAiLogTitle('第三个颜色决定记忆点') === '第三个颜色决定记忆点', '10 字中文标题原样保留')
  const t15 = '一二三四五六七八九十一二三四五'
  ok(cpLen(t15) === 15 && logNamer.sanitizeAiLogTitle(t15) === t15, '恰好 15 字保留不截断')
  const t16 = '一二三四五六七八九十一二三四五六'
  const s16 = logNamer.sanitizeAiLogTitle(t16)
  ok(cpLen(s16) === 15 && s16 === t16.slice(0, 15), '16 字截为前 15 字')
  ok(logNamer.sanitizeAiLogTitle('“AI 输入框的六个细节”') === 'AI 输入框的六个细节', '中文弯引号成对剥离')
  ok(logNamer.sanitizeAiLogTitle('《配色三色记忆点》') === '配色三色记忆点', '书名号成对剥离')
  ok(logNamer.sanitizeAiLogTitle('"前端换皮与换骨"') === '前端换皮与换骨', '英文双引号成对剥离')
  ok(logNamer.sanitizeAiLogTitle('配色/三色:记忆*点?') === '配色 三色 记忆 点', '非法字符 \\ / : * ? 替换为空格并合并')
  ok(logNamer.sanitizeAiLogTitle('日志标题.md') === '日志标题', '尾部 .md 去掉')
  ok(logNamer.sanitizeAiLogTitle('标题第一行\n第二行解释') === '标题第一行', '多行只取首行')
  ok(logNamer.sanitizeAiLogTitle('思考过程：先分析一下\n\n配色三色记忆点') === '配色三色记忆点', '剥离“思考过程：”段后取正文首行')
  ok(logNamer.sanitizeAiLogTitle('<think>分析很多字</think>\n配色三色记忆点') === '配色三色记忆点', '剥离 <think> 标签段')
  ok(logNamer.sanitizeAiLogTitle('```text\n配色三色记忆点\n```') === '配色三色记忆点', '剥离 Markdown 代码块')
  ok(logNamer.sanitizeAiLogTitle('') === '' && logNamer.sanitizeAiLogTitle('   \n  ') === '', '空串/空白返回空串')
  ok(logNamer.sanitizeAiLogTitle('Total') === '' && logNamer.sanitizeAiLogTitle('total.md') === '', '保留名 Total 拒绝')
  ok(logNamer.sanitizeAiLogTitle('foo.raw') === '' && logNamer.sanitizeAiLogTitle('x.bak-2026') === '', '保留后缀 .raw/.bak 拒绝')
  const emoji = logNamer.sanitizeAiLogTitle('🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨🎨')
  ok(cpLen(emoji) === 15 && !/[\ud800-\udbff]$/.test(emoji), 'emoji 16 个截到 15 个且不切坏代理对')
  ok(cpLen(logNamer.sanitizeAiLogTitle('abcdefghijklmnopqrstuvwxyz')) === 15, '纯英文 26 字符截到 15')
  ok(logNamer.sanitizeAiLogTitle('配色三色记忆点...') === '配色三色记忆点', '去掉结尾的点')
  ok(logNamer.sanitizeAiLogTitle('# 配色三色记忆点') === '配色三色记忆点', '去掉 Markdown 标题前缀')

  section('二、generateAiLogTitle 调用契约')
  let captured = null
  const fakeChat = async (payload) => { captured = payload; return { ok: true, text: '“配色三色记忆点”' } }
  const gen = await logNamer.generateAiLogTitle({ chat: fakeChat, transcript: '讲配色', summary: '摘要', oldTitle: '就你会玩' })
  ok(gen.ok && gen.title === '配色三色记忆点', 'AI 返回带引号标题被清洗为 配色三色记忆点')
  ok(captured && captured.skipPersona === true && captured.enableSearch === false && captured.enableThinking === false && captured.maxTokens === 200, '调用参数 skipPersona:true / enableSearch:false / enableThinking:false / maxTokens:200')
  ok(captured && /不超过 15 个字符/.test(JSON.stringify(captured.messages)), 'prompt 明确不超过 15 个字符')
  const genErr = await logNamer.generateAiLogTitle({ chat: async () => { throw new Error('timeout') }, transcript: 'x' })
  ok(!genErr.ok && /timeout/.test(genErr.error), 'chat 抛错返回 ok:false 不抛')
  const genEmpty = await logNamer.generateAiLogTitle({ chat: async () => ({ ok: true, text: '   ' }), transcript: 'x' })
  ok(!genEmpty.ok && genEmpty.error === 'empty-title', 'AI 返回空串返回 ok:false empty-title')
  const genNo = await logNamer.generateAiLogTitle({ chat: null, transcript: 'x' })
  ok(!genNo.ok && genNo.error === 'no-chat', '无 chat 返回 no-chat')
  const genFail = await logNamer.generateAiLogTitle({ chat: async () => ({ ok: false, error: 'quota' }), transcript: 'x' })
  ok(!genFail.ok && genFail.error === 'quota', 'chat 返回 ok:false 透传错误')

  section('三、renameLogFile 真实改名与 Total.md 同步')
  const d1 = freshDir('rename-basic')
  const old1 = makeLog(d1, '就你会玩')
  const before1 = path.basename(old1)
  const r1 = logNamer.renameLogFile({ logPath: old1, newTitle: '配色三色记忆点' })
  ok(r1.ok && r1.renamed && r1.title === '配色三色记忆点', '改名成功返回 renamed:true title=配色三色记忆点')
  ok(r1.file === path.join(d1, '配色三色记忆点.md') && fs.existsSync(r1.file) && !fs.existsSync(old1), '新名存在且旧名不存在')
  const body1 = fs.readFileSync(r1.file, 'utf8')
  ok(body1.startsWith('# 配色三色记忆点\n'), '日志 H1 标题同步为新名')
  ok(body1.includes('## 转写稿') && body1.includes('第三个颜色决定记忆点'), '正文转写稿内容保留')
  ok(path.basename(old1) !== path.basename(r1.file), '旧视频名不再作为日志文件名（' + before1 + ' → ' + path.basename(r1.file) + '）')

  section('四、伴随 .raw.md 与 Total.md 条目')
  const d2 = freshDir('rename-raw-total')
  const old2 = makeLog(d2, '就你会玩')
  fs.writeFileSync(old2.replace(/\.md$/, '.raw.md'), '# 就你会玩\n原始稿', 'utf8')
  const relOld2 = tot.absToRel(old2)
  const relNew2 = tot.absToRel(path.join(d2, '液态玻璃组件库.md'))
  tot.upsertEntry({ rel: relOld2, title: '就你会玩', chapterId: '', duration: '00:36', segments: 1, time: '', kind: 'media', summary: '旧的摘要内容保留' })
  const r2 = logNamer.renameLogFile({ logPath: old2, newTitle: '液态玻璃组件库' })
  ok(r2.ok && r2.renamed, '改名成功')
  ok(fs.existsSync(path.join(d2, '液态玻璃组件库.raw.md')) && !fs.existsSync(old2.replace(/\.md$/, '.raw.md')), '伴随 .raw.md 跟随改名为新名.raw.md')
  const rt = tot.readTotal()
  const eNew = rt.entries.find((e) => e.rel === relNew2)
  const eOld = rt.entries.find((e) => e.rel === relOld2)
  ok(Boolean(eNew) && !eOld, 'Total.md 旧条目移除、新条目 rel=' + relNew2)
  ok(eNew && eNew.title === '液态玻璃组件库' && eNew.summary === '旧的摘要内容保留', 'Total.md 新条目 title 更新且摘要保留')

  section('五、同名冲突与长度上限')
  const d3 = freshDir('rename-conflict')
  const old3 = makeLog(d3, '就你会玩')
  fs.writeFileSync(path.join(d3, '配色三色记忆点.md'), '# 已存在', 'utf8')
  const r3 = logNamer.renameLogFile({ logPath: old3, newTitle: '配色三色记忆点' })
  ok(r3.ok && r3.title === '配色三色记忆点-2' && cpLen(r3.title) <= 15, '同名已存在追加 -2，主名仍 ≤15')
  ok(fs.existsSync(path.join(d3, '配色三色记忆点.md')) && fs.existsSync(path.join(d3, '配色三色记忆点-2.md')), '已存在的同名文件未被覆盖')
  const d4 = freshDir('rename-conflict-long')
  const old4 = makeLog(d4, '就你会玩')
  const longTitle = '一二三四五六七八九十一二三四五'
  fs.writeFileSync(path.join(d4, longTitle + '.md'), '# 已存在', 'utf8')
  const r4 = logNamer.renameLogFile({ logPath: old4, newTitle: longTitle })
  ok(r4.ok && cpLen(r4.title) <= 15 && r4.title.endsWith('-2'), '15 字标题冲突追加 -2 时截短主名（' + r4.title + '，长度 ' + cpLen(r4.title) + '）')
  const r5 = logNamer.renameLogFile({ logPath: r4.file, newTitle: r4.title })
  ok(r5.ok && r5.unchanged, '改回同名返回 unchanged:true 不动文件')
  ok(logNamer.renameLogFile({ logPath: path.join(d4, '不存在.md'), newTitle: '新名' }).ok === false, '不存在的日志返回 ok:false')
  ok(logNamer.renameLogFile({ logPath: old4 === r4.oldFile ? path.join(d4, 'x.md') : r4.file, newTitle: 'Total' }).ok === false, '非法保留名返回 ok:false')

  section('六、maybeRenameLog：标准/创造/离线/失败')
  const d5 = freshDir('maybe')
  let chatCalls = 0
  const countingChat = async () => { chatCalls++; return { ok: true, text: 'AI 输入框六个细节' } }
  const old5 = makeLog(d5, '就你会玩')
  const stages5 = []
  const off = await logNamer.maybeRenameLog({ chat: countingChat, logPath: old5, title: '就你会玩', summary: 's', settings: { aiMode: 'offline', apiKey: 'k', baseUrl: 'https://x' }, onStage: (s, t) => stages5.push(s + ':' + t) })
  ok(off.skipped === 'offline' && off.offline === true && chatCalls === 0, '离线模式：skipped=offline、chat 调用 0 次')
  ok(fs.existsSync(old5) && path.basename(old5).startsWith('就你会玩'), '离线模式：原文件名不变')
  ok(stages5.length === 0, '离线模式：不发出任何重命名阶段文案')
  const std = await logNamer.maybeRenameLog({ chat: countingChat, logPath: old5, title: '就你会玩', summary: 's', settings: { aiMode: 'standard', apiKey: 'k', baseUrl: 'https://x' }, onStage: (s, t) => stages5.push(s + ':' + t) })
  ok(std.ok && std.renamed && std.title === 'AI 输入框六个细节' && chatCalls === 1, '标准模式：调用 AI 一次并改名为 AI 输入框六个细节')
  ok(stages5.some((x) => x.startsWith('rename-start:正在总结日志内容进行文档重命名')) && stages5.some((x) => x.startsWith('rename-done:AI 已重命名日志：AI 输入框六个细节')), '阶段文案：正在总结日志内容进行文档重命名… → AI 已重命名日志：…')
  const old5b = makeLog(d5, '就你会玩2')
  const cr = await logNamer.maybeRenameLog({ chat: async () => ({ ok: true, text: '创造模式日志名' }), logPath: old5b, title: '就你会玩2', summary: 's', settings: { aiMode: 'creative', apiKey: 'k', baseUrl: 'https://x' } })
  ok(cr.ok && cr.renamed && cr.title === '创造模式日志名', '创造模式：同样启用 AI 命名')
  const old5c = makeLog(d5, '就你会玩3')
  const noKey = await logNamer.maybeRenameLog({ chat: countingChat, logPath: old5c, title: '就你会玩3', summary: 's', settings: { aiMode: 'standard', apiKey: '', baseUrl: 'https://api.example.com' } })
  ok(!noKey.ok && noKey.error === 'ai-unavailable' && fs.existsSync(old5c) && chatCalls === 1, '无 API Key：不调用 AI、保留原名')
  const old5d = makeLog(d5, '就你会玩4')
  const fail = await logNamer.maybeRenameLog({ chat: async () => { throw new Error('timeout') }, logPath: old5d, title: '就你会玩4', summary: 's', settings: { aiMode: 'standard', apiKey: 'k', baseUrl: 'https://x' } })
  ok(!fail.ok && fail.renameSkipped === true && fs.existsSync(old5d), 'AI 异常：renameSkipped:true 且原文件仍在')
  const old5e = makeLog(d5, '就你会玩5')
  const emptyT = await logNamer.maybeRenameLog({ chat: async () => ({ ok: true, text: '   ' }), logPath: old5e, title: '就你会玩5', summary: 's', settings: { aiMode: 'standard', apiKey: 'k', baseUrl: 'https://x' } })
  ok(!emptyT.ok && emptyT.renameSkipped === true && fs.existsSync(old5e), 'AI 返回空标题：保留原名')

  section('七、默认 settings（不传 settings 时读 settings 真源）')
  const d6 = freshDir('default-settings')
  const old6 = makeLog(d6, '就你会玩')
  // 测试临时根下无 settings.json → getAll 默认 aiMode=standard；但无 Key 时不应调用 AI
  let chatCalls6 = 0
  const def = await logNamer.maybeRenameLog({ chat: async () => { chatCalls6++; return { ok: true, text: '不应发生' } }, logPath: old6, title: '就你会玩', summary: 's' })
  ok(def.ok === false && fs.existsSync(old6) && chatCalls6 === 0, '无 settings 且无 Key：不调用 AI、保留原名')
  ok(logNamer.normalizeMode('offline') === 'offline' && logNamer.normalizeMode('creative') === 'creative' && logNamer.normalizeMode('standard') === 'standard' && logNamer.normalizeMode(undefined) === 'standard', 'normalizeMode 口径正确')

  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch {}
  console.log('\n=== test-log-namer 汇总 ===')
  console.log('  ' + pass + ' 通过 / ' + fails.length + ' 失败（共 ' + (pass + fails.length) + ' 项）')
  if (fails.length) { console.log('  失败项：'); fails.forEach((f) => console.log('   - ' + f)); process.exit(1) }
  process.exit(0)
})().catch((e) => { console.error('测试异常：', e); try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch {}; process.exit(1) })
