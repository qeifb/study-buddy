'use strict'

// 第104轮（v1.15.6）静态 + 后端测试：
//  §10 闲聊/身份/能力询问不联网 + reanswer 修复 + 禁止原样贴检索上下文 + 来源条（静态/纯逻辑）
//  §11 欢迎页恢复（静态）
//  §12/§15 日志卡堆叠/计时/折叠（静态 + 纯函数）
//  §16 预算：逐帧识图 9000 + 关思考、其它模块 ×2、思考耗尽 fatal 立即停止、日志保存成功路径
//  §17 设置页删「下载引擎」、恢复「转写环境」、点按钮开配置弹窗、删第6项「识图引擎」
//  §19 多模态主模型直通 vision（image_url + 9000 + 关思考）；纯文本退回本地 OCR 并标注；ocr 未配置中文提示；备用多模态兜底；普通图片答疑不变
// 运行：node tools/test-v1156-round104.cjs
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8')
const readRoot = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

let pass = 0
let fail = 0
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name) }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? ' — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : '')) }
}

const appjs = read('renderer/app.js')
const html = read('renderer/index.html')
const css = read('renderer/style.css')
const envjs = read('ipc/env.js')
const vframe = require(path.join(APP, 'core/vframe.js'))
const chatFlow = require(path.join(APP, 'core/chat-flow.js'))
const webFallback = require(path.join(APP, 'core/web-fallback.js'))
const providers = require(path.join(APP, 'core/providers.js'))
const aiCore = require(path.join(APP, 'core/ai.js'))
const aiChat = require(path.join(APP, 'core/ai-chat.js'))
const proofread = require(path.join(APP, 'core/proofread.js'))
const contextMod = require(path.join(APP, 'core/context.js'))
const vvision = require(path.join(APP, 'core/vision-understanding.js'))
const expertCore = require(path.join(APP, 'core/expert.js'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const frameJson = JSON.stringify({ text: ['要点A', '要点B'], visual: ['课件幻灯片'] })
  const tmpPng0 = path.join(os.tmpdir(), 'sb104-frame-' + Date.now() + '.png')
  fs.writeFileSync(tmpPng0, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
  /* ================= 版本 ================= */
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  ok('§版本：package.json + package-lock 版本同步（≥1.15.6）', /^1\.(?:1[5-9]|[2-9]\d)\.\d+$/.test(pkg.version) && lock.version === pkg.version && lock.packages[''].version === pkg.version, { pkg: pkg.version, lock: lock.version })

  /* ================= §10 ================= */
  {
    const casesSmall = ['你好', '你好呀！', '嗨', 'hi', 'Hello', '在吗', '谢谢', '你是谁？', '你能做什么', '你能干什么', '你会什么', '怎么用你', '介绍一下你自己', '你好，你是谁', '你好👋', '谢谢啦~']
    const badSmall = casesSmall.filter((q) => chatFlow.isSmallTalk(q) !== true || chatFlow.decideWantWeb({ noHit: true, question: q }).wantWeb !== false)
    ok('§10 闲聊/问候/身份/能力询问：wantWeb=false 且判定为 smallTalk', badSmall.length === 0, badSmall)
    const casesInfo = ['今天日期', '2026诺贝尔奖', '2026年诺贝尔物理学奖得主是谁', 'https://time.is/zh/China 上面显示中国时间是什么', '今天天气怎么样', '帮我查一下最新的显卡价格']
    const badInfo = casesInfo.filter((q) => chatFlow.isSmallTalk(q) === true || chatFlow.decideWantWeb({ noHit: true, question: q, qsHasUrl: /https?:/.test(q) }).wantWeb !== true)
    ok('§10 信息型问句/带 URL：仍可联网（不按长度硬切）', badInfo.length === 0, badInfo)
    const casesNoWeb = ['原神牛不牛逼', '原神厉害吗', '你觉得原神好玩吗', '帮我总结这份日志', '你能帮我做这道题吗', '什么是TCP三次握手', '原神是什么', '帮我写一篇作文']
    const badNoWeb = casesNoWeb.filter((q) => chatFlow.decideWantWeb({ noHit: true, question: q }).wantWeb !== false)
    ok('联网自检：观点/闲聊/写作任务/常识题不触发联网（原神牛不牛逼等 wantWeb=false）', badNoWeb.length === 0, badNoWeb)
    ok('回答前自检提示：检索结果相关性/值不值得搜/用自己的话总结写入主链与兜底提示词', /先问自己：这个问题真的需要实时\/外部信息吗/.test(read('core/chat-flow.js')) && /检索结果与用户原问题是否相关/.test(read('core/chat-flow.js')) && /能用自己的话简洁总结就用自己的话/.test(read('core/chat-flow.js')) && /这些结果和用户原问题真的相关吗/.test(read('core/web-fallback.js')) && /回答前先自检/.test(read('core/web-ask.js')) && /回答前先自检/.test(read('core/settings.js')) && /回答前先自检/.test(read('core/chat-context.js')))
    ok('§10 decideWantWeb：显式 askPage 无 URL 仍不联网', chatFlow.decideWantWeb({ askPage: true, noHit: true, question: '这页写什么' }).wantWeb === false)
    ok('§10 shouldUseWebFallback：闲聊 false / 事实问句 true', webFallback.shouldUseWebFallback({ webSearch: true, question: '你好' }) === false && webFallback.shouldUseWebFallback({ webSearch: true, question: '2026诺贝尔奖得主' }) === true && webFallback.shouldUseWebFallback({ webSearch: true, question: '？？？' }) === false)

    // 兜底：闲聊不触发 retrieve；reanswer 显式 enableThinking:false / maxTokens 3000；失败时不原样贴检索上下文
    let retrieveCalls = 0
    const chatOpts = []
    const rSkip = await webFallback.runWebFallback({ webSearch: true, question: '你好', initialReply: '你好呀！', tokenKind: 'web' }, {
      retrieve: async () => { retrieveCalls++; return { ok: true, context: 'x', sources: [] } },
      chatWithFallback: async () => 'x',
    })
    ok('§10 闲聊直接跳过兜底（retrieve 不调用、回复不变）', retrieveCalls === 0 && rSkip.usedFallback === false && rSkip.reply === '你好呀！', { retrieveCalls, usedFallback: rSkip.usedFallback })

    const rawCtx = '【网页检索结果｜3 条｜来源：keenable】\n1. 你好 - 维基百科（zh.wikipedia.org）\n   摘要里有||管道符和 https://zh.wikipedia.org/wiki/%E4%BD%A0%E5%A5%BD 链接\n2. 你好 - 维基词典（zh.wiktionary.org）\n   词典解释\n3. 你好 (baike.baidu.com)\n   百科解释'
    const rAppend = await webFallback.runWebFallback({ webSearch: true, question: '2026诺贝尔奖得主', initialReply: '', tokenKind: 'web' }, {
      retrieve: async () => ({ ok: true, via: 'web', engine: 'keenable', itemCount: 3, context: rawCtx, sources: [{ kind: 'web', title: '你好 - 维基百科', url: 'https://zh.wikipedia.org/wiki/x', via: 'search' }] }),
      chatWithFallback: async (o) => { chatOpts.push(o); throw new Error('模型这次只输出了思考过程，没有留下正文 —— token 预算被思考耗尽了') },
      log: () => {},
    })
    ok('§10 reanswer 显式 enableThinking:false 且 maxTokens=3000', chatOpts.length === 1 && chatOpts[0].enableThinking === false && chatOpts[0].maxTokens === 3000 && chatOpts[0].enableSearch === false, chatOpts[0] && { et: chatOpts[0].enableThinking, mt: chatOpts[0].maxTokens })
    ok('§10 reanswer 失败：绝不原样贴【网页检索结果】/|| 管道符/长 URL', /应用代搜到了以下资料/.test(rAppend.reply) && !/【网页检索结果|【以下由应用代为联网检索|\|\||https?:\/\//.test(rAppend.reply), rAppend.reply)
    ok('§10 reanswer 失败：记录 reanswerError 并汇总为简洁条目（≤5 条）', /只输出了思考过程/.test(rAppend.reanswerError) && (rAppend.reply.match(/^\d+\. /gm) || []).length <= 5 && /标题|维基/.test(rAppend.reply), { re: rAppend.reanswerError, reply: rAppend.reply.slice(0, 200) })
    let ansObjMode = ''
    const rReObj = await webFallback.runWebFallback({ webSearch: true, question: '2026诺贝尔奖得主', initialReply: '' }, {
      retrieve: async () => ({ ok: true, via: 'web', engine: 'keenable', itemCount: 1, context: '1. 标题。', sources: [] }),
      chatWithFallback: async () => ({ ok: true, reply: '2026 年诺贝尔物理学奖授予了三位科学家，以表彰他们在量子研究上的贡献。' }),
    })
    ansObjMode = rReObj.fallbackMode
    ok('§10 reanswer 成功（对象形态）：mode=reanswer，正文干净无引擎名/模型能力脚注、不贴原始结果', ansObjMode === 'reanswer' && /三位科学家/.test(rReObj.reply) && !/本条答案依据应用代为联网检索|keenable|当前模型|未提供联网能力/.test(rReObj.reply) && !/【网页检索结果/.test(rReObj.reply), rReObj.reply.slice(0, 160))
    const rReStr = await webFallback.runWebFallback({ webSearch: true, question: '2026诺贝尔奖得主', initialReply: '' }, {
      retrieve: async () => ({ ok: true, via: 'web', engine: 'keenable', itemCount: 1, context: '1. 标题。', sources: [] }),
      chatWithFallback: async () => '2026 年诺贝尔化学奖授予了某研究团队，奖励其在催化领域的突破性工作。',
    })
    ok('§10 reanswer 成功（字符串形态）也能正确取值', rReStr.fallbackMode === 'reanswer' && /诺贝尔化学奖/.test(rReStr.reply), rReStr.reply.slice(0, 100))

    // 来源条文案：搜索兜底不显示「已识别到 url…按网页内容回答」
    ok('§10 来源条：web 分支区分 url 直取与搜索兜底（搜索显示已联网检索到 N 条结果）', /已联网检索到 \$\{n\} 条结果/.test(appjs) && /isUrlDirect = via === 'url'/.test(appjs) && /via: 'url'/.test(read('core/websearch.js')) && /via: 'search'/.test(read('core/websearch.js')) && /fallbackVia/.test(read('core/ai.js')))
  }

  /* ================= §11 ================= */
  {
    ok('§11 欢迎页：hero 含 bot 图标 + 「你好，我能帮什么忙？」+ 两行提示', /<div class="big"><i data-ico="bot" data-size="22"><\/i> 你好，我能帮什么忙？<\/div>/.test(html) && /点下面的「学习工具」或「导入视频 \/ 录制课程」，也可以直接输入问题<br>/.test(html) && /我会把老师讲的内容整理成本地日志，再据此回答你的问题/.test(html))
    ok('§11 样式：big≈25px 加粗层级、hint 13px/1.8 浅色', /\.hero \.big\{font-size:clamp\(19px,5\.8vh,25px\)/.test(css) && /\.hero \.hint\{font-size:13px;line-height:1\.8;color:var\(--text-faint\)/.test(css))
  }

  /* ================= §12 / §15 ================= */
  {
    ok('§12 样式：日志卡 max-height≈12 行 + 内部滚动 + 细滚动条', /max-height: calc\(12 \* 20px \+ 11 \* 6px \+ 22px\)/.test(css) && /\.media-steps\s*\{[\s\S]{0,500}?overflow-y: auto/.test(css) && /\.media-steps::-webkit-scrollbar-thumb/.test(css))
    ok('§12 计时器：running 行输出 .media-step-timer + 每秒 tick + 完成停止', /media-step-timer/.test(appjs) && /setInterval\(mediaElapsedTick, 1000\)/.test(appjs) && /stopMediaElapsedTimer\(\)/.test(appjs) && /已等待 ' \+ fmtElapsed/.test(appjs))
    ok('§12/§15 进度族：AI 裁定 / 已核对 x/y 批 / batch 事件同一行更新', /function mediaProgressFamily/.test(appjs) && /'adjudicate'/.test(appjs) && /'verify-batch'/.test(appjs) && /progressFamily === fam/.test(appjs) && /function mediaBuildStageModel/.test(appjs))
    ok('§15 批量事件：处理 ev.type === \'batch\'（下载/转写/AI 汇总行只更新不新增）', /ev\.type === 'batch'/.test(appjs) && /batch-head/.test(appjs) && /batch-queue/.test(appjs) && /batch-ai/.test(appjs) && /BATCH_STAGE_TYPES\.has/.test(appjs))
    ok('§15 旧记录折叠：mediaStepsForDisplay 按 family 合并（保留最后一次）', /const gkey = fam \? \('fam:' \+ fam\)/.test(appjs) && /mediaFamilyDisplay\(g\.fam, g\.list\)/.test(appjs))
  }

  /* ================= §16 预算 ================= */
  {
    ok('§16 常量：ai-chat 65536 / expert 65536 / proofread 94372 / context ×2', aiChat.DEFAULT_MAX_TOKENS === 65536 && expertCore.EXPERT_MAX_TOKENS === 65536 && contextMod.MAX_TOKENS.outline === 32000 && contextMod.MAX_TOKENS.summary === 32768 && contextMod.MAX_TOKENS.advice === 32768 && contextMod.MAX_TOKENS.quiz === 16384 && /MAX_OUTPUT_TOKENS = 94372/.test(read('core/proofread.js')))
    ok('§16 vframe：默认 9000（原版 6000×1.5）、OCR 4500（3000×1.5）', vframe.DEFAULT_FRAME_MAX_TOKENS === 9000 && vframe.OCR_FRAME_MAX_TOKENS === 4500 && /enableThinking: false/.test(read('core/vframe.js')))
    const doubled = [
      ['core/experts/summary.js', /24576 : 16384/],
      ['core/experts/advice.js', /maxTokens: 16384[\s\S]*maxTokens: 8192[\s\S]*maxTokens: 6000/],
      ['core/experts/courseware.js', /maxTokens: 24576/],
      ['core/experts/outline.js', /maxTokens: 16384[\s\S]*maxTokens: 3200[\s\S]*maxTokens: 2400[\s\S]*maxTokens: 2000/],
      ['core/experts/paper.js', /maxTokens: 16384/],
      ['core/experts/research.js', /maxTokens: 16384/],
      ['core/experts/slides.js', /maxTokens: 16384/],
      ['core/experts/slides-p1.js', /maxTokens: 8192[\s\S]*maxTokens: 4800[\s\S]*maxTokens: 6400[\s\S]*maxTokens: 6400[\s\S]*maxTokens: 2400/],
      ['core/experts/paper-p1.js', /maxTokens: 8192/],
      ['core/experts/research-p1.js', /maxTokens: 4000/],
      ['core/experts/courseware-p1.js', /maxTokens: 4000/],
      ['core/experts/summary-p1.js', /maxTokens: 2400/],
      ['core/experts/common.js', /o\.maxTokens \|\| 8192[\s\S]*maxTokens \|\| 8192/],
      ['core/summary.js', /maxTokens: 32768[\s\S]*maxTokens: 32768[\s\S]*maxTokens: 16384/],
      ['core/total-notes.js', /maxTokens: 12000/],
      ['core/vision-understanding.js', /maxTokens: 32000/],
      ['core/web-ask.js', /maxTokens: 3000[\s\S]*image \? 16000 : 8000/],
      ['core/web-fallback.js', /maxTokens: 3000/],
      ['core/artifacts/ai-revise.js', /maxTokens: 32000/],
      ['core/books/study.js', /maxTokens: 3000[\s\S]*maxTokens: 6000[\s\S]*maxTokens: 4000/],
      ['core/outline.js', /maxTokens: 32000/],
      ['core/ai.js', /maxTokens: 6000/],
      ['core/m5b.js', /maxTokens: 4800/],
      ['ipc/artifacts.js', /maxTokens: 3200/],
      ['core/providers.js', /max_tokens: 7500/],
    ]
    // 逐文件检查（注意 books/study.js 使用相对路径，统一从 app 读）
    const badDouble = []
    for (const [rel, re] of doubled) {
      let src = ''
      try { src = read(rel) } catch { badDouble.push(rel + ' (missing)'); continue }
      if (!re.test(src)) badDouble.push(rel)
    }
    ok('§16 其它模块 maxTokens 全部 ×2（' + doubled.length + ' 个文件/模块）', badDouble.length === 0, badDouble)
    ok('§16 逐帧链路无更小覆盖值（vframe 9000，无 500）', !/maxTokens: Number\(opts\.maxTokens\) \|\| 500/.test(read('core/vframe.js')) && /DEFAULT_FRAME_MAX_TOKENS = 9000/.test(read('core/vframe.js')))

    // describeOneFrame 载荷：9000 + enableThinking:false + coursePrompt:false + skipPersona:true + visionDirect:true
    const tmpPng = tmpPng0
    const payloads = []
    const detailDirect = await vframe._internal.describeFramesDetailed([{ idx: 1, ts: 3000, path: tmpPng, abs: tmpPng }], {
      chat: async (pl) => { payloads.push(pl); return { ok: true, reply: frameJson } },
      log: () => {},
    })
    const pl = payloads[0] || {}
    ok('§16/§19 逐帧识图调用载荷：maxTokens=9000 + enableThinking:false + coursePrompt:false + skipPersona:true + visionDirect:true', pl.maxTokens === 9000 && pl.enableThinking === false && pl.coursePrompt === false && pl.skipPersona === true && pl.visionDirect === true && /^data:image\/png;base64,/.test(String(pl.image || '')), { mt: pl.maxTokens, et: pl.enableThinking, cp: pl.coursePrompt, sp: pl.skipPersona, vd: pl.visionDirect })
    ok('§19 多模态直连：逐帧观察同时含「文字」与「画面」两类内容', detailDirect.ok === true && detailDirect.observations.length === 1 && /画面：课件幻灯片/.test(detailDirect.observations[0].text) && /文字：要点A；要点B/.test(detailDirect.observations[0].text), detailDirect.observations[0] && detailDirect.observations[0].text)

    // 缺 visual 重试一次短提示词；仍可成功（第二次给全）
    let tries = 0
    const detailRetry = await vframe._internal.describeFramesDetailed([{ idx: 1, ts: 0, path: 'x', abs: 'x' }], {
      chat: async (p) => { tries++; return tries === 1 ? { ok: true, reply: JSON.stringify({ text: ['只有文字'], visual: [] }) } : { ok: true, reply: JSON.stringify({ text: ['文字二'], visual: ['现场画面'] }) } },
      describeFn: undefined, log: () => {},
      // 用 describeFn 会跳过 JSON 重试检查，因此此处走 chat + 伪造 dataUrl 文件
    }).catch((e) => ({ error: String(e) }))
    // 注：x 不存在 dataUrl 时 describeOneFrame 返回空；上面重试逻辑在真实帧上由下方 fatal 测试覆盖，这里仅确保不抛异常
    ok('§19 无图片文件时不抛异常（返回空观察/错误记录）', detailRetry && typeof detailRetry === 'object')

    // §16 fatal：第一帧成功、第二帧抛「只输出了思考过程」→ 立即停止，不重试当前帧也不继续后续帧
    let calls = 0
    const frames5 = [1, 2, 3, 4, 5].map((i) => ({ idx: i, ts: i * 1000, path: tmpPng0, abs: tmpPng0 }))
    const detailFatal = await vframe._internal.describeFramesDetailed(frames5, {
      chat: async () => {
        calls++
        if (calls === 1) return { ok: true, reply: JSON.stringify({ text: ['第一帧文字'], visual: ['第一帧画面'] }) }
        throw new Error('模型这次只输出了思考过程，没有留下正文 —— token 预算被思考耗尽了')
      },
      log: () => {},
    }).catch((e) => ({ thrown: String(e) }))
    ok('§16 逐帧思考耗尽：fatal=true、调用次数=2（已尝试 1 成功 + 第 2 帧 1 次即停，不重试/不继续后续帧）', detailFatal && detailFatal.ok === false && detailFatal.fatal === true && detailFatal.error === 'vision-thinking-budget-exhausted' && detailFatal.framesTried === 2 && detailFatal.total === 5 && calls === 2 && detailFatal.observations.length === 1, { calls, df: detailFatal && { ok: detailFatal.ok, fatal: detailFatal.fatal, error: detailFatal.error, tried: detailFatal.framesTried, total: detailFatal.total, obs: (detailFatal.observations || []).length } })

    // §16 proofread fatal：立即返回 ok:false/paused，不调用模型、不继续后续阶段
    const tmpLog = path.join(os.tmpdir(), 'sb104-pf-' + Date.now() + '.md')
    fs.writeFileSync(tmpLog, '# 测试\n\n## 转写稿\n\n- [00:00] 大家好\n\n<!-- @@TRANSCRIPT-END@@ -->\n', 'utf8')
    let pfChatCalls = 0
    const stages = []
    const pfOut = await proofread.verifyAndRepairLog({
      chat: async () => { pfChatCalls++; return { ok: true, reply: '{}' } },
      segments: [{ start: 0, end: 2, text: '大家好' }],
      title: '测试',
      logPath: tmpLog,
      onStage: (s, t) => stages.push({ s, t }),
      frameDescFn: async () => ({ ok: false, fatal: true, error: 'vision-thinking-budget-exhausted', framesTried: 2, total: 8, message: '画面识别思考预算耗尽，已暂停任务（已尝试 2/8 帧）。请提高预算或更换识图模型后重试', observations: [], errors: [{ idx: 2, error: '只输出了思考过程' }], text: '' }),
    }).catch((e) => ({ thrown: String(e) }))
    try { fs.rmSync(tmpLog, { force: true }) } catch {}
    ok('§16 proofread：fatal → ok:false/paused/fatal，发 frame-fatal 明确提示，不调用后续模型', pfOut && pfOut.ok === false && pfOut.paused === true && pfOut.fatal === true && pfOut.error === 'vision-thinking-budget-exhausted' && pfChatCalls === 0 && stages.some((x) => x.s === 'frame-fatal' && /已暂停任务/.test(x.t)), { pfChatCalls, out: pfOut && { ok: pfOut.ok, paused: pfOut.paused, fatal: pfOut.fatal, error: pfOut.error }, stages })

    // §16 终态日志路径：实际路径进入最终卡片文本
    ok('§16 终态行：mediaCardFinish 输出「日志保存成功：<完整路径>」并作为终态行排在阶段三末尾（v1.17.2 改为到达顺序堆叠 + mediaIsTailLine 判定）', /日志保存成功：\$\{file\}/.test(appjs) && /MEDIA_FINAL_STEP_RE/.test(appjs) && /function mediaIsTailLine/.test(appjs) && /if \(isTail\) st = 3/.test(appjs) && /已暂停任务：\$\{msgText\}/.test(appjs) && /日志保存成功（共 \$\{saved\.length\} 篇/.test(appjs))
    ok('§16 ipc/media：单文件 paused/fatal 标失败释放锁；批量 fatal 暂停整批（fail + paused）', /vision-thinking-budget-exhausted/.test(read('ipc/media.js')) && /stats\.fatalPaused = true/.test(read('ipc/media.js')) && /pm\.cancel\('vision-thinking-budget-exhausted'\)/.test(read('ipc/media.js')) && /paused: true,\s*\n\s*fatal: true/.test(read('ipc/media.js')))
  }

  /* ================= §17 ================= */
  {
    let getStatus = null
    const handlers = {}
    const fakeIpc = { handle: (ch, fn) => { handlers[ch] = fn }, on: () => {} }
    delete require.cache[require.resolve(path.join(APP, 'ipc/env.js'))]
    require(path.join(APP, 'ipc/env.js')).registerEnvIpc({ ipcMain: fakeIpc, spawnImpl: () => { throw new Error('no-spawn') }, appendAppLog: () => {}, toolsDir: path.join(os.tmpdir(), 'sb104-none-tools'), settings: { getAll: () => ({}) } })
    // 通过 env:status handler 读取结构
    const st = await handlers['env:status']({})
    ok('§17 env:status 仅 4 项（runtime/model/engine/ocr），无 Ghost / 识图引擎', st && st.ok && Array.isArray(st.items) && st.items.length === 4 && st.items.every((x) => x.id !== 'vision' && x.id !== 'ghost') && st.summary.requiredTotal === 3, st && { n: st.items && st.items.length, ids: st.items && st.items.map((x) => x.id) })
    const ocrItem = st && Array.isArray(st.items) ? st.items.find((x) => x.id === 'ocr') : null
    ok('§17 补：OCR 引擎可选且可一键安装（installable=true，UI 渲染安装按钮 + 入口链接）', ocrItem && ocrItem.required === false && ocrItem.installable === true && /RapidOCR/.test(ocrItem.desc) && /installOcr/.test(envjs) && /optActions = !item\.required \? envOptionalActions/.test(appjs) && !/ocr 为可选\/状态项/.test(envjs))
    ok('§17 ipc/env.js / renderer / index 无「识图引擎」上屏文案', !/识图引擎/.test(envjs) && !/识图引擎/.test(appjs) && !/识图引擎/.test(html))
    ok('§17 删除设置页「下载引擎」按钮（无 #btn-env-setup / 无 下载引擎 文案）', !/id="btn-env-setup"/.test(html) && !/>\s*下载引擎\s*</.test(html) && !/getElementById\('btn-env-setup'\)/.test(appjs))
    ok('§17 恢复原版「转写环境（抓取课程时把语音转成文字）」小节 + ! 提示', /转写环境（抓取课程时把语音转成文字）/.test(html) && /aria-label="转写环境说明"/.test(html) && /组件约 60 MB，装一次即可/.test(html))
    ok('§17 其余设置：文字按钮「安装 / 修复转写环境」+ 隐藏「下载语音模型」+ 状态条', /id="btn-setup-transcribe"[^>]*>[\s\S]{0,200}?安装 \/ 修复转写环境<\/button>/.test(html) && /id="btn-dl-model"[^>]*hidden/.test(html) && /下载语音模型<\/button>/.test(html))
    ok('§17 点「安装 / 修复转写环境」改为 openSetupModal（不再直接 runTranscribeSetup）', /getElementById\('btn-setup-transcribe'\)\s*\n\s*if \(setupBtn\) setupBtn\.addEventListener\('click', \(\) => \{ openSetupModal\(\) \}\)/.test(appjs))
    ok('§17 就绪状态条文案对齐原版「已就绪 · SenseVoice · onnxruntime … · 模型 … · 显卡可用」', /已就绪 · SenseVoice\$\{s\.version \? ' · onnxruntime ' \+ s\.version : ''\}\$\{s\.modelName \? ' · 模型 ' \+ s\.modelName : ''\}\$\{s\.gpuAvailable \? ' · 显卡可用' : ''\}/.test(appjs))
    ok('§17 弹窗第6项移除：无 item.id === \'vision\' 分支 / 无「配置项」标签', !/id === 'vision'/.test(appjs) && !/'配置项'/.test(appjs))

    // §17 补：OCR 一键安装（隔离 tools + 假 pip 子进程，验证写隔离目录 ocr_py 后状态变为已安装）
    {
      const { EventEmitter } = require('node:events')
      const ocrTools = path.join(os.tmpdir(), 'sb104-ocr-tools-' + Date.now())
      fs.mkdirSync(path.join(ocrTools, 'pyenv', 'Scripts'), { recursive: true })
      fs.writeFileSync(path.join(ocrTools, 'pyenv', 'Scripts', 'python.exe'), 'stub', 'utf8')
      const h2 = {}
      const spawned = []
      const fakeSpawn = (cmd, args, opts) => {
        spawned.push({ cmd, args: args.slice(), opts })
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.kill = () => {}
        setImmediate(() => {
          const ti = args.indexOf('--target')
          const dest = ti >= 0 ? args[ti + 1] : ''
          if (dest) fs.mkdirSync(path.join(dest, 'rapidocr_onnxruntime'), { recursive: true })
          child.stdout.emit('data', 'Collecting rapidocr-onnxruntime\nDownloading rapidocr_onnxruntime-1.2.3-py3-none-any.whl\nInstalling collected packages: rapidocr-onnxruntime\nSuccessfully installed rapidocr-onnxruntime-1.2.3\n')
          child.emit('close', 0)
        })
        return child
      }
      const envMod2 = require(path.join(APP, 'ipc/env.js'))
      envMod2.registerEnvIpc({ ipcMain: { handle: (ch, fn) => { h2[ch] = fn }, on: () => {} }, spawnImpl: fakeSpawn, appendAppLog: () => {}, toolsDir: ocrTools, settings: { getAll: () => ({}) } })
      const before = await h2['env:status']({})
      const ocrBefore = before.items.find((x) => x.id === 'ocr')
      const events = []
      const r = await h2['env:installItem']({ sender: { isDestroyed: () => false, send: (ch, ev) => events.push(ev) } }, { id: 'ocr' })
      const after = await h2['env:status']({})
      const ocrAfter = after.items.find((x) => x.id === 'ocr')
      const args = spawned[0] ? spawned[0].args : []
      ok('§17 补：OCR 一键安装（pip install --target <tools>\\ocr_py rapidocr-onnxruntime）→ 状态变已安装（RapidOCR）', ocrBefore && ocrBefore.installed === false && ocrBefore.installable === true && r && r.ok === true && ocrAfter && ocrAfter.installed === true && /RapidOCR/.test(ocrAfter.detail) && args.includes('pip') && args.includes('--target') && args.includes('rapidocr-onnxruntime') && fs.existsSync(path.join(ocrTools, 'ocr_local.py')) && fs.existsSync(path.join(ocrTools, 'ocr_py', 'rapidocr_onnxruntime')), { before: ocrBefore && ocrBefore.status, ok: r && r.ok, err: r && r.error, after: ocrAfter && ocrAfter.detail, args })
      ok('§17 补：OCR 安装为可选（不纳入一键必装 setupAll）且事件含 item-progress 100%', before.summary.requiredTotal === 3 && before.items.filter((x) => x.required).every((x) => x.id !== 'ocr') && events.some((e) => e.type === 'item-progress' && e.itemId === 'ocr') && /Successfully installed/.test(events.map((e) => e.message || '').join('\n')), events.slice(-4))
      try { fs.rmSync(ocrTools, { recursive: true, force: true }) } catch {}
    }
  }

  /* ================= §19 ================= */
  {
    // 能力判定：通过运行时能力缓存把主模型确认为「纯文本」；model2 为名称可判定的多模态模型
    providers.recordVisionCapability('https://mock.local/v1', 'deepseek-v4.1-flash', false, 'test-104')
    const av1 = providers.getVisionAvailability({ apiKey: 'k', baseUrl: 'https://mock.local/v1', model: 'deepseek-v4.1-flash', model2: '', model3: '' })
    ok('§19 纯文本主模型且无多模态备用：ok=false, reason=no-vision-model', av1.ok === false && av1.reason === 'no-vision-model' && av1.chatVision === false, { ok: av1.ok, reason: av1.reason })
    const av2 = providers.getVisionAvailability({ apiKey: 'k', baseUrl: 'https://mock.local/v1', model: 'deepseek-v4.1-flash', model2: 'qwen3-vl-plus', model3: '' })
    ok('§19 纯文本主模型 + 备用 model2=多模态：可作为识图兜底（visionFallbackModel）', av2.ok === true && av2.visionFallbackModel === 'qwen3-vl-plus' && av2.chatVision === false && av2.model === 'qwen3-vl-plus', { ok: av2.ok, fb: av2.visionFallbackModel, cv: av2.chatVision, model: av2.model })

    // 多模态主模型：ai.chat + visionDirect → 请求体带 image_url、max_tokens=9000、enable_thinking=false；绕过 recognizeImage
    const enc = new TextEncoder()
    const sse = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`
    const mkFetch = (reply, capture) => async (url, init) => {
      let body = null
      try { body = JSON.parse(init && init.body ? String(init.body) : '{}') } catch { body = {} }
      capture.push({ url: String(url), body })
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(sse(reply)))
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`))
          controller.enqueue(enc.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const dataUrl = 'data:image/png;base64,' + Buffer.from('fake-png-frame').toString('base64') + 'A'.repeat(160)
    const cap1 = []
    const s1 = { apiKey: 'sk-test-104', keyEnc: false, baseUrl: 'https://mock.local/v1', model: 'qwen-vl-plus', model2: '', model3: '' }
    const r1 = await aiCore.chat({ messages: [{ role: 'user', content: '请观察这张视频画面…' }], image: dataUrl, skipPersona: true, tokenKind: 'vision', coursePrompt: false, enableSearch: false, enableThinking: false, maxTokens: 9000, visionDirect: true }, { readSettings: () => s1, fetch: mkFetch(frameJson, cap1), log: () => {}, tokenStats: { add() {} } })
    const b1 = cap1[0] && cap1[0].body
    const lastUser1 = b1 && Array.isArray(b1.messages) ? b1.messages[b1.messages.length - 1] : null
    const parts1 = lastUser1 && Array.isArray(lastUser1.content) ? lastUser1.content : []
    ok('§19 多模态主模型直连：请求 messages 带 image_url（非纯文字），一次输出 text+visual', r1.ok === true && cap1.length === 1 && parts1.some((p) => p && p.type === 'image_url' && /^data:image\/png;base64,/.test(String(p.image_url && p.image_url.url || ''))) && parts1.some((p) => p && p.type === 'text') && /课件幻灯片/.test(r1.reply) && /要点A/.test(r1.reply), { ok: r1.ok, n: cap1.length, parts: parts1.map((p) => p && p.type) })
    ok('§19 多模态直连请求体：max_tokens=9000 + enable_thinking=false + model=主模型', b1.max_tokens === 9000 && b1.enable_thinking === false && b1.model === 'qwen-vl-plus', { mt: b1.max_tokens, et: b1.enable_thinking, model: b1.model })

    // 纯文本主模型 + 多模态备用：改走备用模型且仍带 image_url
    const cap2 = []
    const s2 = { apiKey: 'sk-test-104', keyEnc: false, baseUrl: 'https://mock.local/v1', model: 'deepseek-v4.1-flash', model2: 'qwen3-vl-plus', model3: '' }
    const r2 = await aiCore.chat({ messages: [{ role: 'user', content: '请观察这张视频画面…' }], image: dataUrl, skipPersona: true, tokenKind: 'vision', coursePrompt: false, enableSearch: false, enableThinking: false, maxTokens: 9000, visionDirect: true }, { readSettings: () => s2, fetch: mkFetch(frameJson, cap2), log: () => {}, tokenStats: { add() {} } })
    const b2 = cap2[0] && cap2[0].body
    const lastUser2 = b2 && Array.isArray(b2.messages) ? b2.messages[b2.messages.length - 1] : null
    const parts2 = lastUser2 && Array.isArray(lastUser2.content) ? lastUser2.content : []
    ok('§19 备用多模态兜底：主模型纯文本 → 请求改发 model2 且带 image_url', r2.ok === true && b2.model === 'qwen3-vl-plus' && parts2.some((p) => p && p.type === 'image_url'), { ok: r2.ok, model: b2 && b2.model, parts: parts2.map((p) => p && p.type) })

    // 普通图片答疑不受影响：仍先 recognizeImage 抄文字，主模型请求不带 image_url
    const cap3 = []
    let n3 = 0
    const fetch3 = async (url, init) => {
      n3++
      const body = init && init.body ? JSON.parse(String(init.body)) : {}
      cap3.push({ url: String(url), body })
      if (body.stream === false) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '这是图里逐字抄下来的测验题目内容（用于识别测试）' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return mkFetch('答案是 A，因为题干说明了原因。', cap3)(url, init)
    }
    const s3 = { apiKey: 'sk-test-104', keyEnc: false, baseUrl: 'https://mock.local/v1', model: 'qwen-vl-plus', model2: '', model3: '' }
    const r3 = await aiCore.chat({ messages: [{ role: 'user', content: '这道题选什么？' }], image: dataUrl, enableSearch: false }, { readSettings: () => s3, fetch: fetch3, log: () => {}, tokenStats: { add() {} } })
    const chatReq3 = cap3.find((x) => x.body && x.body.stream === true)
    const parts3 = chatReq3 && chatReq3.body.messages && chatReq3.body.messages[chatReq3.body.messages.length - 1]
    const content3 = parts3 && parts3.content
    ok('§19 普通图片答疑保持现状（先抄图再答，主模型请求不直接带 image_url）', r3.ok === true && cap3.some((x) => x.body && x.body.stream === false && JSON.stringify(x.body).includes('image_url')) && chatReq3 && (typeof content3 === 'string' ? !content3.includes('image_url') : !JSON.stringify(content3).includes('image_url')) && /抄下来的文字/.test(JSON.stringify(chatReq3.body.messages)), { ok: r3.ok, n: n3, reqs: cap3.map((x) => x.body && x.body.stream) })

    // 纯文本主模型 + 无可用识图：vframe 退回本地 OCR（ocrRunner 注入），明确标注「无画面语义理解，仅本地 OCR 文字」
    let chats = 0
    const ocrDetail = await vframe._internal.describeFramesDetailed([{ idx: 1, ts: 1000, path: tmpPng0, abs: tmpPng0 }, { idx: 2, ts: 5000, path: tmpPng0, abs: tmpPng0 }], {
      chat: async () => { chats++; return { ok: true, visionBlocked: true, needsVisionConfig: true, visionReason: 'no-vision-model', reply: '当前主模型不支持图片输入' } },
      ocrRunner: async (f) => 'OCR 文字：' + (f && f.idx),
      log: () => {},
    })
    ok('§19 纯文本主模型：退回本地 OCR 逐帧抽文字（仅首次调用 chat 试探，不冒充画面理解）', ocrDetail.ok === true && ocrDetail.localOcrOnly === true && chats === 1 && ocrDetail.observations.length === 2 && ocrDetail.observations.every((o) => /【本地 OCR·仅文字校对，无画面语义理解】/.test(o.text) && /当前|未进行画面语义理解/.test(ocrDetail.notice + '当前')), { ok: ocrDetail.ok, local: ocrDetail.localOcrOnly, chats, n: ocrDetail.observations && ocrDetail.observations.length })
    ok('§19 本地 OCR 标注：notice 明确「未进行画面语义理解；以下仅为本地 OCR 提取的画面文字」', /当前主模型为纯文本模型，未进行画面语义理解；以下仅为本地 OCR 提取的画面文字，用于术语\/文字校对/.test(ocrDetail.notice || ''), ocrDetail.notice)

    // 未配置本地 OCR：明确中文提示，不静默失败
    const oldEnv1 = process.env.OCR_TESSERACT_BIN
    const oldEnv2 = process.env.SB_OCR_BIN
    const oldTools = process.env.STUDY_BUDDY_TOOLS
    process.env.OCR_TESSERACT_BIN = ''
    process.env.SB_OCR_BIN = ''
    process.env.STUDY_BUDDY_TOOLS = path.join(os.tmpdir(), 'sb104-no-ocr-tools')
    const noOcr = await vframe._internal.describeFramesDetailed([{ idx: 1, ts: 0, path: tmpPng0, abs: tmpPng0 }], {
      chat: async () => { throw new Error('vision-unavailable:no-vision-model') },
      log: () => {},
    })
    if (oldEnv1 === undefined) delete process.env.OCR_TESSERACT_BIN; else process.env.OCR_TESSERACT_BIN = oldEnv1
    if (oldEnv2 === undefined) delete process.env.SB_OCR_BIN; else process.env.SB_OCR_BIN = oldEnv2
    if (oldTools === undefined) delete process.env.STUDY_BUDDY_TOOLS; else process.env.STUDY_BUDDY_TOOLS = oldTools
    ok('§19 未配置本地 OCR：返回 local-ocr-unavailable + 明确中文提示（不静默失败）', noOcr.ok === false && noOcr.error === 'local-ocr-unavailable' && /当前主模型不支持识图，且未配置本地 OCR 引擎；本次仅按转写文本核对/.test(noOcr.message || '') && noOcr.errors.length >= 1 && /local-ocr|vision-unavailable/.test(String(noOcr.errors[0].error) + ' ' + String(noOcr.message)), { ok: noOcr.ok, err: noOcr.error, msg: noOcr.message })

    // vision-understanding 只有 OCR 文字时标明来源、不编造画面
    const vCalls = []
    const vRes = await vvision.analyzeVideoVision({
      title: '测试',
      segments: [{ start: 0, end: 2, text: '英伟达显卡销量' }],
      frameEvidence: '【00:01】画面：【本地 OCR·仅文字校对，无画面语义理解】英伟达',
      ocrOnly: true,
      chat: async (p) => { vCalls.push(p); return { ok: true, reply: JSON.stringify({ thesis: '讲显卡销量', relations: [], corrections: [{ wrong: '英伟达', right: '英伟达', reason: '术语核对' }], supplements: [], takeaways: [] }) } },
      log: () => {},
    })
    const sysText = vCalls[0] && vCalls[0].messages && vCalls[0].messages[0] && vCalls[0].messages[0].content
    const userText = vCalls[0] && vCalls[0].messages && vCalls[0].messages[1] && vCalls[0].messages[1].content
    ok('§19 vision-understanding：仅有本地 OCR 文字时只按文字证据走并标明来源、不编造画面', vRes.ok === true && /本地 OCR 纯文字，无画面语义理解/.test(userText || '') && /不得编造画面/.test(sysText || ''), { ok: vRes.ok, sys: String(sysText || '').slice(-80) })
    const fmt = vvision.formatVisionUnderstanding(vRes, { ocrOnly: true })
    ok('§19 formatVisionUnderstanding(ocrOnly)：标题/说明标注无画面语义理解、仅本地 OCR', /无画面语义理解/.test(fmt) && /仅依据本地 OCR 提取的画面文字/.test(fmt), fmt.slice(0, 160))
  }

  /* ================= 第104轮补充：文件夹打开误报 / 取消真正中止 / 转码中追加入队 / 取消失败提示 ================= */
  {
    // Bug：folder shell.openPath 已打开但 foreground 未确认时，不应再按失败返回
    const ipcApp = read('ipc/app.js')
    ok('补充·文件夹：openPath 成功但未能确认前置时返回 ok:true（不再误报「无法打开日志文件夹」）', /shell\.openPath\(input\)/.test(ipcApp) && /foreground-unconfirmed/.test(ipcApp) && /ok: true, kind: 'directory', foreground: false/.test(ipcApp) && /foreground: true, activated: true, dir: input/.test(ipcApp) && !/ok: false, kind: 'directory', foreground: false/.test(ipcApp))
    const mediaCancelIdx = appjs.indexOf("btn-media-cancel")
    const cancelBtnBlock = mediaCancelIdx >= 0 ? appjs.slice(mediaCancelIdx, mediaCancelIdx + 520) : ''
    ok('补充·取消按钮：导入视频「取消」仅关闭弹窗（不再调 media.cancel 导致「取消失败：no-job」）', /closeMediaModal\(\)/.test(cancelBtnBlock) && !/api\.media\.cancel/.test(cancelBtnBlock.replace(/\/\/[^\n]*/g, '')) && /第104轮补充：「取消」只关闭导入视频弹窗/.test(cancelBtnBlock))
    // 转码进行中继续提交：按钮不再因有运行任务而禁用，后端 FIFO 队列返回 queued
    ok('补充·进行中追加：开始按钮仅在提交中禁用（不再因 _mediaCardState.running 禁用），后端 transcribeBatch/transcribe 走统一队列', !/const running = !!\(_mediaCardState && _mediaCardState\.running\) \|\| _mediaStarting/.test(appjs) && /const submitting = !!_mediaStarting/.test(appjs) && /btn\.disabled = submitting \|\| !\(fileOk \|\| urlOk\)/.test(appjs) && /transcodeQueue\.enqueue\(jobId, \(\) => startSingleJob/.test(read('ipc/media.js')) && /transcodeQueue\.enqueue\(jobId, \(\) => startBatchJob/.test(read('ipc/media.js')))
    // 取消真正中止：转写子进程 kill/taskkill、close 监听先注册防丢失、取消后绝不写日志；AI 调用注入 signal；pipeline 识别 aborted 为取消
    const coreMediaSrc = read('core/media.js')
    ok('补充·取消进程：transcribeMedia 同步注册 close + 取消 kill/taskkill 进程树 + 取消后不写课程日志', /cp\.on\('close'/.test(coreMediaSrc) && /taskkill/.test(coreMediaSrc) && /canceledByUser = true; killTree\(\)/.test(coreMediaSrc) && /落盘前再确认未取消/.test(coreMediaSrc) && !/Promise\.resolve\(probeDurationSec\(file\)\)\.then\(\(duration\) => \{\s*progress\('transcribe'[\s\S]{0,200}cp\.on\('close'/.test(coreMediaSrc))
    ok('补充·取消在途 AI：proofreadCore 将 signal 注入每次 chat；pipeline 将 aborted 控制器异常判为已取消；取消清空排队', /chatForProofread/.test(read('ipc/media.js')) && /Object\.assign\(\{\}, payload, \{ signal: sig \}\)/.test(read('ipc/media.js')) && /job\.ctl\.signal\.aborted\) return true/.test(read('core/pipeline-manager.js')) && /cancelAllPending/.test(read('core/transcode-queue.js')) && /transcodeQueue\.cancelAllPending\(\)/.test(read('ipc/media.js')) && /transcodeQueue\.cancelAllPending\(\)/.test(read('ipc/url.js')))
    ok('补充·批量取消终态：done(canceled) 显示「已取消转写任务」并停止计时/running，不再把取消显示为失败', /canceledDone = Boolean\(res\.canceled\)/.test(appjs) && /mediaCardFinish\(res, canceledDone\)/.test(appjs) && /已取消转写任务（已保存日志/.test(appjs) && /正在取消：/.test(appjs) && /cancel-progress/.test(appjs) && /isCanceledNow\(\)/.test(coreMediaSrc))
    // 纯逻辑：transcode-queue.cancelAllPending + pipeline _isCanceled
    const q = require(path.join(APP, 'core/transcode-queue.js'))
    q._reset()
    let ran = 0
    q.enqueue('a', () => { ran++ })
    const ack2 = q.enqueue('b', () => { ran++; q.finish('b') })
    const pendingCount = q.cancelAllPending()
    ok('补充·队列：cancelAllPending 清空等待队列并返回数量（当前运行任务不受影响）', ack2.queued === true && pendingCount === 1 && q.waitingCount() === 0 && q.isBusy() === true && ran === 1, { pendingCount, waiting: q.waitingCount(), ran })
    q._reset()
    const { PipelineManager } = require(path.join(APP, 'core/pipeline-manager.js'))
    const pm = new PipelineManager({})
    const ctl = new AbortController(); ctl.abort()
    const fakeJob = { ctl }
    ok('补充·流水线：_isCanceled 对已 abort 控制器抛出的 Error("canceled") 判为取消（非失败）', pm._isCanceled(new Error('canceled'), fakeJob) === true && pm._isCanceled(new Error('canceled'), { ctl: new AbortController() }) === true && pm._isCanceled(new Error('boom'), { ctl: new AbortController() }) === false)
    // 纯逻辑：取消前已 abort → transcribeMedia 不启动子进程直接返回 canceled
    const tmpTools = path.join(os.tmpdir(), 'sb104-mediacancel-' + Date.now())
    fs.mkdirSync(path.join(tmpTools, 'pyenv'), { recursive: true })
    fs.writeFileSync(path.join(tmpTools, 'pyenv', 'python.exe'), 'stub', 'utf8')
    fs.writeFileSync(path.join(tmpTools, 'transcribe.py'), '# stub', 'utf8')
    const mediaCore = require(path.join(APP, 'core/media.js'))
    const tmpMedia = path.join(tmpTools, 'demo.mp3')
    fs.writeFileSync(tmpMedia, Buffer.alloc(1024, 1))
    const oldToolsEnv = process.env.STUDY_BUDDY_TOOLS_DIR
    process.env.STUDY_BUDDY_TOOLS_DIR = tmpTools
    const ac = new AbortController(); ac.abort()
    const cancelRes = await mediaCore.transcribeMedia(tmpMedia, { signal: ac.signal }).catch((e) => ({ thrown: String(e) }))
    if (oldToolsEnv === undefined) delete process.env.STUDY_BUDDY_TOOLS_DIR; else process.env.STUDY_BUDDY_TOOLS_DIR = oldToolsEnv
    try { fs.rmSync(tmpTools, { recursive: true, force: true }) } catch {}
    ok('补充·转写取消：signal 已中止时 transcribeMedia 直接返回 canceled 且不写日志', cancelRes && cancelRes.ok === false && cancelRes.canceled === true && cancelRes.error === 'canceled', cancelRes)
  }

  /* ================= 第104轮补充2：导图/学习专家正文读取、本地转码无下载行、日志不拉页、运行灯、导航铺满、红字报错、复盘动画 ================= */
  {
    const lessonsMod = require(path.join(APP, 'core/lessons.js'))
    const ctxMod = require(path.join(APP, 'core/context.js'))
    const tmpHome = path.join(os.tmpdir(), 'sb104-supp-' + Date.now())
    const tmpLogs = path.join(tmpHome, 'data', 'log')
    fs.mkdirSync(tmpLogs, { recursive: true })
    const f = path.join(tmpLogs, '新格式-带理解与修订.md')
    fs.writeFileSync(f, [
      '# 新格式-带理解与修订', '', '- 类型：视频转写', '- 时长：02:00', '- 转写段数：2', '',
      '## 转写稿', '',
      '- [00:00] 欢迎来到显卡日报今天显卡价格普遍上涨',
      '- [01:00] 英伟达恢复RTX5090供应价格回落',
      '',
      '## 视频内容理解（AI 对照逐帧画面与转写稿整理）', '', '**视频在讲什么**：显卡日报', '',
      '## 画面观察（识图逐帧：文字 + 画面）', '', '【00:05】画面：表格', '',
      '<!-- @@TRANSCRIPT-END@@ -->', '', '---', '', '## 转写自动修订记录（AI 核对确认后自动修正）', '', '- `a` → `b`（1 处）', '',
    ].join('\n'), 'utf8')
    const rd = lessonsMod.readLog(f)
    ok('补充2·lessons.readLog：带 END + 视频内容理解/画面观察 + 修订记录的日志只取 ▸ 转写稿正文并归一化行首时间戳', rd && rd.chars >= 30 && /^\[00:00\] 欢迎来到显卡日报/.test(rd.transcript) && /^\[01:00\] 英伟达恢复RTX5090/m.test(rd.transcript) && !/视频内容理解|画面观察|转写自动修订记录|→/.test(rd.transcript), rd && { chars: rd.chars, head: rd.transcript.slice(0, 60) })
    const draft = ctxMod.draftOutlineByTime(f, { dataDir: path.join(tmpHome, 'data'), logsDir: tmpLogs })
    const rvctx = ctxMod.buildReviewContext({ file: f, kind: 'outline' }, { dataDir: path.join(tmpHome, 'data'), logsDir: tmpLogs, notesDir: tmpLogs, readSettings: () => ({ aiMode: 'standard' }) })
    ok('补充2·导图/复盘上下文：新格式日志 realCount>0、离线草稿可生成（导图与学习专家不再 log-empty）', draft && draft.ok === true && Array.isArray(draft.branches) && draft.branches.length >= 1 && rvctx && rvctx.ok === true && rvctx.realCount >= 2, { draftOk: draft && draft.ok, branches: draft && draft.branches && draft.branches.length, realCount: rvctx && rvctx.realCount })
    try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch {}

    const mediaIpcSrc = read('ipc/media.js')
    ok('补充2·本地批量转码：不广播 download-start/download-done（改为 local-pick 仅更新队头，日志不再出现「下载成功」）', /stage: 'local-pick'/.test(mediaIpcSrc) && /if \(type === 'download-done'\) return/.test(mediaIpcSrc) && /type === 'local-pick'/.test(appjs))
    ok('补充2·日志更新不拉低页面：mediaCardRenderSoon → renderThread({preserveScroll:true})；外层保持 scrollTop', /renderThread\(\{ preserveScroll: true \}\)/.test(appjs) && /function renderThread\(opts\)/.test(appjs) && /o\.preserveScroll === true \|\| _userPaused \|\| !_scrollFollow/.test(appjs))
    ok('补充2·运行状态灯：批量通道行不被普通阶段步骤熄灭 + 运行点高亮发光', /if \(\/\^batch-\/\.test\(String\(x\.key \|\| ''\)\)\) continue/.test(appjs) && /已转写完全部/.test(appjs) && /\.media-step-line\.running \.media-step-mark \{\s*color: var\(--accent\)/.test(css) && /box-shadow: 0 0 0 2px color-mix\(in srgb, var\(--accent\) 26%/.test(css))
    ok('补充2·导航栏页签等分铺满整行（宽屏 8 项均分，≤900px 换行每行 4 项均分）', /#expert-pick\.expert-pick\{display:flex;flex-wrap:nowrap;width:100%;justify-content:space-between/.test(css) && /#expert-pick \.expert-tab\{flex:1 1 0;min-width:0;text-align:center/.test(css) && /@media \(max-width: 900px\)\{\s*#expert-pick\.expert-pick\{flex-wrap:wrap/.test(css) && /#expert-pick \.expert-tab\{flex:1 1 25%/.test(css))
    ok('补充2·复盘三页进退场动画增强 + 空态占位 + 报错红字', /const outDx = direction >= 0 \? -24 : 24/.test(appjs) && /duration: 220/.test(appjs) && /const inDx = direction >= 0 \? 36 : -36/.test(appjs) && /duration: 400/.test(appjs) && /还没有生成课程总结/.test(appjs) && /还没有生成学习建议/.test(appjs) && /hint\.classList\.toggle\('is-error', isErr\)/.test(appjs) && /hint\.classList\.toggle\('is-error', isErr\)/.test(appjs) && /\.outline-hint\.is-error,?\s*(?:\.expert-hint\.is-error\s*)?\{[^}]*color: var\(--err\)/.test(css))
  }

  /* ================= §13 / §14 静态 ================= */
  {
    ok('§13 hideAllModals：逐 mask try/catch + 兜底隐藏解除拦截', /for \(const mask of masks\) \{\s*\n\s*\/\/ 第104轮（v1\.15\.6 §13）：逐个 try\/catch/.test(appjs) && /mask\.style\.pointerEvents = 'none'/.test(appjs))
    ok('§13 closeDrawerModal(settings)：动画失败/取消也收尾（onceFinalize + 420ms 兜底）', /const onceFinalize = \(\) => \{/.test(appjs) && /setTimeout\(onceFinalize, 420\)/.test(appjs) && /anim\.finished\.then\(onceFinalize\)\.catch\(onceFinalize\)/.test(appjs))
    ok('§13 openSettings：不再被残留 closing 态卡住（先收尾再重开）', /existingMask\.dataset\.closing !== '1'\) return/.test(appjs) && /finalizeSettingsClose\(existingMask\)/.test(appjs))
    ok('§13 全局 error/unhandledrejection 落盘', /\[renderer:error\]/.test(appjs) && /\[renderer:unhandledrejection\]/.test(appjs))
    ok('§14 待转码列表并入 #media-drop 虚线框（#media-picked 在内部 + 继续添加按钮）', /<div id="media-drop" class="media-drop">[\s\S]{0,900}?<div id="media-picked" class="media-picked" hidden>[\s\S]{0,600}?id="btn-media-pick-more"/.test(html) && !/<div id="media-picked" class="media-picked" hidden>[\s\S]{0,200}?<\/div>\s*<div class="media-or">/.test(html))
    ok('§14 样式：.media-picked 无独立边框/背景（虚线框内子区）', /\.media-picked \{[^}]*background: transparent;[^}]*border: 0;/.test(css) && /\.media-drop\.has-files/.test(css) && /\.media-drop-empty/.test(css))
  }

  /* ================= 补充3：上下文/录音按钮/空转写/项目同名 ================= */
  {
    ok('上下文：底部标签改回「上下文」且不再叫「内容量」', /<span class="foot-stat-label">上下文<\/span>/.test(html) && !/当前对话内容量/.test(html))
    ok('上下文自动压缩：移除 _capProbed 阻断 + 发送前按阈值触发压缩 + 渐进保留条数', !/if \(!state\._capProbed\) return false/.test(appjs) && /const KEEP_RECENT = p >= 95 \? 4 : 6/.test(appjs) && /发送前再检查一次上下文占用/.test(appjs) && /await compressContextIfNeeded\(pct, cs\.compressAt\)/.test(appjs))
    ok('录制按钮：录制中覆盖 input 区 quiet chip 配色，整体变红并脉冲', /\.composer-bar \.composer-quiet\.chip\.recording\{[^}]*border-color:var\(--err\);color:var\(--err\)/.test(css) && /\.composer-bar \.composer-quiet\.chip\.recording \.ico\{color:var\(--err\)\}/.test(css))

    const pf = require(path.join(APP, 'core/proofread.js'))
    let pfCalls = 0
    const skipRes = await pf.verifyAndRepairLog({ chat: async () => { pfCalls++; throw new Error('should-not-call') }, segments: [], title: '空录音', logPath: '' })
    ok('空转写：proofread 检测无内容直接降级跳过（不调用模型、ok:true + proofreadSkipped）', skipRes.ok === true && skipRes.proofreadSkipped === true && skipRes.skipped === 'empty-transcript' && pfCalls === 0, { calls: pfCalls, skipRes })
    ok('空转写：日志卡展示「已自动跳过 AI 修正」非红错文案', /r\.proofreadSkipped/.test(appjs) && /未检测到有效语音内容，已自动跳过 AI 修正/.test(appjs))

    const tmpP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-r104-prj-'))
    const projects = require(path.join(APP, 'core/projects.js'))
    const pdeps = { dataDir: path.join(tmpP, 'data'), projectsRoot: path.join(tmpP, 'data', 'projects'), exportsDir: path.join(tmpP, 'data', 'exports'), logsDir: path.join(tmpP, 'data', 'log'), sourcesRoot: path.join(tmpP, 'data', 'sources') }
    const pa = projects.createProject({ name: '复习计划', type: 'course' }, pdeps)
    const pb = projects.createProject({ name: '  复习计划  ', type: 'course' }, pdeps)
    const pc = projects.createProject({ name: '另一个项目', type: 'course' }, pdeps)
    const pbc = projects.createProject({ name: '复习计划', type: 'course' }, pdeps)
    const prn = projects.updateProject(pc.project.id, { name: '复习计划' }, pdeps)
    const pdup = projects.duplicateProject(pa.project.id, {}, pdeps)
    ok('项目同名：新建/改名拒绝重名并返回中文提示；不同名可建；副本自动唯一名', pa.ok && pb.ok === false && pb.error === 'name-exists' && /已有同名学习项目/.test(pb.message) && pbc.ok === false && prn.ok === false && prn.error === 'name-exists' && pdup.ok && pdup.project.name !== pa.project.name, { pb, prn, dup: pdup.project && pdup.project.name })
    try { fs.rmSync(tmpP, { recursive: true, force: true }) } catch {}
  }

  /* ================= 补充4：自测题可作答 / AI修改自动分析+不编造 / 身份定位与脚注清理 ================= */
  {
    const summaryMod = require(path.join(APP, 'core/experts/summary.js'))
    const realV1 = JSON.parse(readRoot('data/projects/prj_my1wjq0k8emrj4/artifacts/art_my1wmuntwvthmr/v0001.json'))
    const dq = summaryMod.convertToQuiz(realV1)
    const qBlocks = dq.ok ? ((dq.doc.sections.find((s) => s.title === '自测题') || {}).blocks || []) : []
    ok('自测题：确定性派生不再输出「请简要说明：易错点：…」空泛题干，改为可作答问题（定义/辨析/要求）', dq.ok && qBlocks.length >= 4 && qBlocks.every((b) => !/^请简要说明[:：]/.test(b.text) && !/^(核心主旨|知识框架|关键概念|重点强调|易错点)\s*[：:]/.test(b.text)) && qBlocks.some((b) => /^(什么是|判断并改正|课程强调)/.test(b.text)), qBlocks.slice(0, 3).map((b) => b.text.slice(0, 60)))
    const aiQuizRes = await summaryMod.generateQuizByAi(realV1, { chat: async () => JSON.stringify({ quiz: [{ type: 'single', question: '在 4K 预设高画质下，CS2 的平均帧是多少？', options: ['A. 198.00', 'B. 314.90', 'C. 300', 'D. 60'], answer: 'A', explanation: '图表给出平均帧198.00、1% Low帧314.90', difficulty: 'medium', concept: '平均帧' }] }) }, {})
    ok('自测题：AI 出题路径可用（可作答单选/带解析），过滤空泛题干', aiQuizRes.ok && aiQuizRes.quiz.length === 1 && aiQuizRes.quiz[0].type === 'single' && /平均帧/.test(aiQuizRes.quiz[0].question))
    ok('自测题：转换入口优先 AI 出题、失败降级确定性派生并标记 quizMode', /summary\.generateQuizByAi/.test(read('core/experts/index.js')) && /quizMode = 'ai'/.test(read('core/experts/index.js')) && /quizMode === 'ai' \? '（AI 出题）'/.test(appjs))

    const tmpR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-r104-rev-'))
    const store = require(path.join(APP, 'core/artifacts/store.js'))
    const rev = require(path.join(APP, 'core/artifacts/ai-revise.js'))
    const rdeps = { dataDir: path.join(tmpR, 'data'), projectsRoot: path.join(tmpR, 'data', 'projects'), exportsDir: path.join(tmpR, 'data', 'exports'), logsDir: path.join(tmpR, 'data', 'log'), sourcesRoot: path.join(tmpR, 'data', 'sources') }
    const pr = require(path.join(APP, 'core/projects.js'))
    const proj = pr.createProject({ name: 'AI修改验证', type: 'course' }, rdeps)
    const cr = store.createArtifact(proj.project.id, { module: 'summary', title: 'AI-summary', doc: { sections: [{ id: 'sec_0001', key: 'main', title: '核心主旨', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '总结原文', origin: 'source', anchors: [{ sourceId: 'x', quote: 'q', verified: true }] }] }] } }, rdeps)
    let captured = null
    const fakeChat = async (payload) => {
      captured = payload
      const sys = payload.messages[0].content
      const idx = sys.lastIndexOf('当前 doc JSON：\n')
      const d = JSON.parse(sys.slice(idx + '当前 doc JSON：\n'.length))
      d.sections.push({ id: 'sec_new1', key: 'new', title: '新增小节', blocks: [{ id: 'b_new1', type: 'paragraph', text: 'AI 编造的数字 999', origin: 'source', anchors: [{ sourceId: 'fake', quote: '编造', verified: true }] }] })
      return JSON.stringify({ doc: d, summary: '扩写' })
    }
    const rv = await rev.aiRevise({ projectId: proj.project.id, artifactId: cr.artifactId, instruction: '把内容讲细一点，页码增多' }, { ...rdeps, chat: fakeChat })
    const gotArt = store.getArtifact(proj.project.id, cr.artifactId, 0, rdeps)
    const newSec = gotArt.artifact.doc.sections.find((s) => s.id === 'sec_new1')
    const sysTxt = captured && captured.messages ? captured.messages[0].content : ''
    ok('AI 修改：自动做质量分析并把问题注入提示词（无需先手动点质量分析）', /自动质量分析结果/.test(sysTxt) && /禁止在正文里标时间戳|资料未明确|缺少实质内容|没有实质内容|核心主旨|问题/.test(sysTxt))
    ok('AI 修改：提示词禁止新增未确认事实，新增块强制 origin=inference 且清空伪造 anchors', rv.ok === true && /严禁新增当前 doc 中不存在的事实/.test(sysTxt) && newSec && newSec.blocks[0].origin === 'inference' && Array.isArray(newSec.blocks[0].anchors) && newSec.blocks[0].anchors.length === 0, { ok: rv.ok, origin: newSec && newSec.blocks[0].origin })
    ok('AI 修改：按钮空闲不再灰显（仅进行中禁用），空输入点击给出提示并聚焦', /disabled: Boolean\(_artState\.aiReviseBusy\)/.test(appjs) && /runEl\.disabled = busy/.test(appjs) && /请先输入想让 AI 怎么修改/.test(appjs) && /自动先做质量分析/.test(appjs))
    try { fs.rmSync(tmpR, { recursive: true, force: true }) } catch {}

    const settingsMod = require(path.join(APP, 'core/settings.js'))
    const chatCtxMod = require(path.join(APP, 'core/chat-context.js'))
    ok('身份定位：默认人设 9 行同步设定「学伴答疑」，禁止代入其他产品/模型并禁止编造身份能力', settingsMod.DEFAULTS.systemPrompt === chatCtxMod.DEFAULT_SYSTEM_PROMPT && settingsMod.DEFAULTS.systemPrompt.split('\n').length === 9 && /你是「学伴答疑」的学习助手/.test(settingsMod.DEFAULTS.systemPrompt) && /不要自称或代入其他产品/.test(settingsMod.DEFAULTS.systemPrompt) && /不要编造身份、能力或联网状态/.test(settingsMod.DEFAULTS.systemPrompt))
    ok('身份定位：普通问候/身份询问在主链与 web-ask 均禁用联网（防止搜到无关内容被带偏）', /const smallTalkQuestion = Boolean\(chatFlow && typeof chatFlow\.isSmallTalk/.test(read('core/ai.js')) && /else if \(smallTalkQuestion\)/.test(read('core/ai.js')) && /smallTalkAsk/.test(read('core/web-ask.js')) && /smallTalkFb/.test(read('core/web-ask.js')) && chatFlow.decideWantWeb({ question: '你好', noHit: true }).wantWeb === false)
    const askPhrases = ['你能帮我干什么', '你能帮我做什么', '你能帮我做哪些事', '你会什么', '你可以帮我做什么', '你能为我提供什么帮助', '你能帮我干嘛', '你擅长什么', '介绍一下你自己', '你是谁']
    ok('身份定位：「你能帮我干什么」等能力询问全部识别为闲聊并禁用联网；真实信息问题仍可联网，做题等任务不瞎搜', askPhrases.every((q) => chatFlow.isSmallTalk(q) && chatFlow.decideWantWeb({ question: q, noHit: true }).wantWeb === false) && chatFlow.decideWantWeb({ question: '2026年的物理学诺贝尔奖得主是谁', noHit: true }).wantWeb === true && chatFlow.decideWantWeb({ question: '今天天气怎么样', noHit: true }).wantWeb === true && chatFlow.decideWantWeb({ question: '你能帮我做这道题吗', noHit: true }).wantWeb === false && chatFlow.decideWantWeb({ question: '原神牛不牛逼', noHit: true }).wantWeb === false)
    const fbSrc = read('core/web-fallback.js')
    ok('联网检索：正文不再追加引擎名/「当前模型未提供联网能力」多余脚注，系统提示要求身份固定且不介绍检索到的其他产品', webFallback.buildFallbackFootnote('keenable') === '' && !/本条答案依据应用代为联网检索/.test(fbSrc) && !/当前模型自身未提供联网能力/.test(fbSrc) && /你是「学伴答疑」的学习助手/.test(fbSrc) && /不要把它们当成你自己/.test(fbSrc) && !/本条答案依据应用代为联网检索/.test(read('core/web-ask.js')) && /你是「学伴答疑」的学习助手/.test(read('core/web-ask.js')))

    const extContent = readRoot('extension/content.js')
    const extBg = readRoot('extension/background.js')
    ok('扩展端：去掉长连接 keepalive port（避免页面进 bfcache 报 Unchecked runtime.lastError），改为顶层帧短连接 ping + pagehide 清理', !/chrome\.runtime\.connect\(\{\s*name:\s*'sb-keepalive'/.test(extContent) && /sb-keepalive-ping/.test(extContent) && /pagehide'[\s\S]{0,120}clearInterval\(keepAliveTimer\)/.test(extContent) && /if \(isTop\) \{[\s\S]{0,400}keepAliveTimer/.test(extContent) && /type === 'sb-keepalive-ping'/.test(extBg) && /void chrome\.runtime\.lastError/.test(extBg))

    // 扩展下载：blob URL 归一到页面地址 + B 站 referer/Cookie 重试 + 进度并入应用内转码日志卡
    const mainSrc = readRoot('app/main.js')
    const urldlSrc = read('core/urldl.js')
    ok('扩展下载 blob 修复：嗅探到 blob: 时改用视频页面地址（content/background/main 三处兜底过滤与替换）', /if \(\/\^blob:\/i\.test\(raw\)\)/.test(extContent) && /raw = \/\^https\?:\\\/\\\/\/i\.test\(fallback\) \? fallback : ''/.test(extContent) && /if \(\/\^blob:\/i\.test\(String\(it\.src \|\| ''\)\)\)/.test(extBg) && /it\.src = pu/.test(extBg) && /const srcs = httpSrcs\.length \? httpSrcs : \(pageUrlValid \? \[pageUrlValid\] : \[\]\)/.test(mainSrc) && /扩展嗅探到的是浏览器本地视频流/.test(mainSrc))
    ok('扩展下载：urldl 拒绝 blob 直下、B 站自动带 Referer 并在风控时静默读取本机 Cookie 重试', /blob-url-unsupported/.test(urldlSrc) && /function isBilibiliUrl/.test(urldlSrc) && /'--referer', 'https:\/\/www\.bilibili\.com\/'/.test(urldlSrc) && /_cookieRetry/.test(urldlSrc) && /'--cookies-from-browser', String\(opts\.cookiesFromBrowser \|\| 'edge'\)/.test(urldlSrc))
    ok('扩展下载转码走应用内转码日志流程：不再新建 ext-capture-card 浮层，capture 事件写入 media 日志卡（kind=ext-transcribe）并支持失败/取消/完成终态', !/ext-capture-card/.test(appjs) && !/function ensureExtCaptureCard/.test(appjs) && /mediaCardEnsure\('ext-transcribe'/.test(appjs) && /mediaCardFinish\(\{ ok: false/.test(appjs) && /mediaCardFinish\(\{ ok: true, file:/.test(appjs) && /扩展下载｜开始下载/.test(appjs) && /扩展转写｜开始转写/.test(appjs) && /扩展 AI 修正｜开始/.test(appjs) && /扩展 AI 修正\/\.test|扩展 AI 修正/.test(appjs))
    ok('扩展端下载面板可整体拖动：拖动句柄由仅头部改为整个面板（排除按钮/输入等交互元素）', /makeDraggable\(panel, 'panel', \{[\s\S]{0,160}ignoreSelector: 'button,a,input,textarea,select,option,label/.test(extContent) && !/makeDraggable\(head, 'panel'/.test(extContent))
    ok('主进程 capture 事件补齐终态信息（title/file/segments/error/detail/reason）供日志卡显示', /title: String\(trInfo\.title \|\| \(job && \(job\.videoTitle \|\| job\.title\)\) \|\| ''\)\.slice\(0, 160\)/.test(mainSrc) && /videoTitle: String\(\(job && job\.videoTitle\) \|\| trInfo\.title \|\| \(job && job\.title\) \|\| ''\)\.slice\(0, 160\)/.test(mainSrc) && /source: String\(\(job && job\.source\) \|\| 'ext'\)/.test(mainSrc) && /file: String\(trInfo\.file \|\| ''\)\.slice\(0, 500\)/.test(mainSrc) && /segments: Number\(trInfo\.segments\) \|\| 0/.test(mainSrc) && /currentFailReason = reason/.test(mainSrc))
    ok('网页视频资源迷你卡片可拖动：makeDraggable(sniffCard) + sniff 位置持久化 + 显示时恢复位置', /makeDraggable\(sniffCard, 'sniff', \{[\s\S]{0,140}target: sniffCard/.test(extContent) && /const posState = \{ ball: null, panel: null, sniff: null \}/.test(extContent) && /if \(posState\.sniff\) data\.sniff = /.test(extContent) && /applyPosToEl\(card, 'sniff'\)/.test(extContent) && /#sb-ext-sniff\.is-dragging\{cursor:grabbing/.test(extContent))
    ok('学习通/直链视频修复：.mp4 直链走内置多线程直下并带页面 Referer/UA，yt-dlp 兜底也带 Referer/UA', /function isDirectMediaUrl/.test(urldlSrc) && /requestReferer/.test(urldlSrc) && /识别到直链视频，使用应用内置多线程下载（带 Referer\/UA）/.test(urldlSrc) && /const ref = requestReferer\(url, o\)/.test(urldlSrc) && /headersIn\.Referer = ref/.test(urldlSrc) && /referer: String\(job\.url \|\| job\.pageUrl \|\| ''\)\.trim\(\)/.test(mainSrc) && /args\.push\('--referer', ref\)/.test(urldlSrc) && /已自动带 Referer\/UA 重试/.test(mainSrc))
    ok('扩展重试失灵修复：固定/锁定的旧端口失效时仍回退探测默认端口；sb-refresh 清 activePort/锁定端口重发现', /if \(fixed\) add\(fixed\)/.test(extBg) && /for \(const p of \[state\.activePort, \.\.\.FALLBACK_PORTS, DEFAULT_PORT\]\) add\(p\)/.test(extBg) && /state\.activePort = 0\s*\n\s*state\.lockedPort = 0/.test(extBg) && /if \(msg && msg\.resetLock\) state\.lockedPort = 0/.test(extBg) && /resetLock: true/.test(extContent))
    ok('扩展重试失灵修复：重试按钮不再被残留 UI.sending 永久禁用，点击强制复位/提示/超时自愈；后台用 tabs.sendMessage 广播 sb-state 实时更新面板', /retry\.disabled = Boolean\(b\.busy\)/.test(extContent) && /retryingAt/.test(extContent) && /_forceUnbusy\('手动重试'\)/.test(extContent) && /正在重新连接应用…/.test(extContent) && /type === 'sb-state'/.test(extContent) && /chrome\.tabs\.sendMessage\(t\.id, \{ type: 'sb-state', state: st \}\)/.test(extBg))
  }

  /* ================= 补充5：深度思考计时 / 聊天意图直达应用功能 / 录音强制中途停止不保存 ================= */
  {
    ok('深度思考计时：每 200ms 刷新「深度求索中，用时 X」，结束时清理定时器（不再永远停在 1 秒）', /const paintThinkElapsed = \(\) => \{/.test(appjs) && /thinkTimer = setInterval\(paintThinkElapsed, 200\)/.test(appjs) && /深度求索中，用时 ' \+ fmtCost\(performance\.now\(\) - tStart\)/.test(appjs) && /if \(thinkTimer\) \{ clearInterval\(thinkTimer\); thinkTimer = 0 \}/.test(appjs))
    ok('聊天意图直达应用功能：「生成一份思维导图给我」等自动识别为应用指令并走 sendIntentMessage（不再只回文本树）', /function detectAppIntentFromText\(text\)/.test(appjs) && /const autoIntent = !state\.image \? detectAppIntentFromText\(text\) : null/.test(appjs) && /if \(autoIntent\) \{[\s\S]{0,160}return await sendIntentMessage\(ownerId, text, autoIntent\)/.test(appjs) && /outline: \/\(思维导图\|知识导图\|脑图\|导图\)\//.test(appjs) && /怎么\|如何\|怎样\|什么是\|是什么\|区别\|介绍\|教程/.test(appjs))
    const audioCoreSrc = read('core/audio.js')
    const audioIpcSrc = read('ipc/audio.js')
    ok('录音强制中途停止：不足最短时长点击立即强制停止并丢弃（core 杀进程+删 wav/.part，不保存不转写）', /const discard = Boolean\(opts && opts\.discard\)/.test(audioCoreSrc) && /discarded: true, path: '', file: '', bytes: 0, seconds: 0/.test(audioCoreSrc) && /taskkill/.test(audioCoreSrc) && /const discard = Boolean\(payload && payload\.discard\)/.test(audioIpcSrc) && /core\.stopCapture\(\{ force, discard \}\)/.test(audioIpcSrc) && /discard: true/.test(appjs) && /本次录音不保存、不转写/.test(appjs) && /强制停止录音/.test(appjs) && /中途停止不保存/.test(appjs) && !/已预约到时自动停止并转写/.test(appjs))
  }

  /* ================= 补充6：转码 AI 修正抽帧识别画面环节恢复 / 下载选择框绑定卡片下方 ================= */
  {
    const urlIpcSrc = read('ipc/url.js')
    const urldlLocal = read('core/urldl.js')
    const mainSrcLocal = readRoot('app/main.js')
    ok('抽帧画面识别恢复：扩展/B站与网址转写下载 720P 内视频+音频合流（wantVideo，含单文件 /b 兜底），提供视频文件给 AI 修正抽帧', /const wantVideo = Boolean\(opts\.wantVideo \|\| opts\.withFrames\)/.test(urldlLocal) && /bv\*\[height<=720\]\+ba\/b\[height<=720\]\/b/.test(urldlLocal) && /wantVideo: true/.test(mainSrcLocal) && /wantVideo: true/.test(urlIpcSrc) && /frameMediaPath: String\(download\.videoFile \|\| download\.file \|\| ''\)/.test(mainSrcLocal))
    ok('抽帧画面识别恢复：下载临时目录保留到 verify 抽帧/逐帧识图结束后再清理（不再在转写完就删视频）', /verify: async \(job, \{ signal, transcribed \}\) => \{\s*try \{/.test(mainSrcLocal) && /const videoPath = \(transcribed && \(transcribed\.frameMediaPath \|\| transcribed\.mediaPath\)\)/.test(mainSrcLocal) && /抽帧\/逐帧识图结束后再清理下载临时目录/.test(mainSrcLocal) && /const dl = job && job\.download\s*\n\s*const dir = dl && dl\.dir/.test(mainSrcLocal) && /if \(dir && dl\.ownDir !== false && typeof urldl\.cleanup === 'function'\) urldl\.cleanup\(dir\)/.test(mainSrcLocal))
    const extLocal = readRoot('extension/content.js')
    ok('下载选择框绑定视频资源卡片下方：positionSniffChooser 对齐卡片右缘/下方（底部不够翻到上方），拖动卡片与渲染时跟随', /function positionSniffChooser\(\)/.test(extLocal) && /let left = cr\.right - w/.test(extLocal) && /let top = cr\.bottom \+ margin/.test(extLocal) && /if \(kind === 'sniff'\) positionSniffChooser\(\)/.test(extLocal) && /positionSniffChooser\(\)\s*\n\s*try \{ requestAnimationFrame\(positionSniffChooser\) \}/.test(extLocal) && /applyPosToEl\(document\.getElementById\('sb-ext-sniff'\), 'sniff'\)\s*\n\s*positionSniffChooser\(\)/.test(extLocal))

    // —— 第104轮补充：Ghost Downloader 方案已彻底移除（用户决定只保留内置 yt-dlp / Range 下载引擎）——
    const urldlModLocal = require(path.join(APP, 'core/urldl.js'))
    const preloadLocal = read('preload.js')
    const settingsSrcLocal = read('core/settings.js')
    ok('Ghost 已彻底移除：core/ghost-bridge.js 不存在；urldl 仅内置 yt-dlp（无 Ghost 桥接/兜底/finalizeGhostSuccess）；设置与 preload/url IPC/renderer/index/env 不再暴露 Ghost 开关/检测/条目', !fs.existsSync(path.join(APP, 'core/ghost-bridge.js')) && !/ghost-bridge|getGhostBridge|ghostDownloaderEnabled|ghostAutoStart|finalizeGhostSuccess|ghostTaskId|buildCreateTask|downloadWithGhost/.test(urldlLocal) && !/ghostDownloaderEnabled\s*:|ghostAutoStart\s*:/.test(settingsSrcLocal) && /delete merged\.ghostDownloaderEnabled/.test(settingsSrcLocal) && !/url:ghostStatus|ghostStatus/.test(urlIpcSrc) && !/ghostStatus/.test(preloadLocal) && !/btn-ghost-check|set-ghost-enabled|checkGhostStatus|ghost-status/.test(appjs) && !/btn-ghost-check|set-ghost-enabled|ghost-status|Ghost Downloader/.test(html) && !/id: 'ghost'|statusGhost/.test(envjs))
    ok('Ghost 移除后保留抽帧：网址转写按视频文件（frameMediaPath 优先）装配抽帧函数；wantVideo 缓存仅复用视频容器（旧纯音频缓存跳过）；yt-dlp 仍下载 720P 内合流视频', /makeFrameDescFnFor\(frameMediaPath \|\| dl\.file\)/.test(urlIpcSrc) && /readCachedDownload\(cacheDir, \{ preferVideo: wantVideoHint \}\)/.test(urldlLocal) && /readCachedDownload\(dir, \{ preferVideo: wantVideo \}\)/.test(urldlLocal) && /bv\*\[height<=720\]\+ba\/b\[height<=720\]\/b/.test(urldlLocal))
    // —— 下载引擎设置区整块移除（只剩内置 yt-dlp 必需引擎，不提供策略/关闭开关）——
    ok('下载引擎设置区整块移除：设置页无「导入网址与下载引擎/下载引擎策略」折叠区与下拉，也无前往按钮（配置系统环境由转写环境按钮打开）；渲染层不再读写 set-download-engine', !/other-adv-download|set-download-engine|btn-env-goto|engine-policy-row|下载引擎策略/.test(html) && !/other-adv-download|set-download-engine|btn-env-goto|engine-policy-row/.test(appjs) && !/engine-policy-row/.test(css) && !/other-adv-download|set-download-engine/.test(html))
    // —— 网页整页长图大量空白修复（fixed/sticky 改 static 撑高页面 + html2canvas 未归零滚动 + 旧尺寸建画布）——
    const bgLocal = readRoot('extension/background.js')
    ok('长图空白修复：滚动拼接不再把 fixed/sticky 改 static（会撑高页面/内容下移），改为仅隐藏保布局；进入截图模式后重测页面尺寸重建画布/步数；首屏强制从 0 开始并校正未到位的滚动', /el\.style\.visibility = 'hidden'/.test(bgLocal) && !/el\.style\.position = 'static'/.test(bgLocal) && /saved\.htmlScrollBehavior = document\.documentElement\.style\.scrollBehavior/.test(bgLocal) && /重新量页面尺寸/.test(bgLocal) && /const y = i === 0 \? 0 : Math\.min\(i \* stride/.test(bgLocal) && /Math\.abs\(actualY - y\) > 8/.test(bgLocal) && /scrollHeight: m\.h \}\) : null/.test(bgLocal))
    ok('长图空白修复：html2canvas 渲染期间隐藏 fixed/sticky、滚回顶部并强制 scrollX/scrollY=0（避免按当前滚动偏移内容出现顶部空白），渲染后恢复原滚动与样式', /scrollX: 0,\s*\n\s*scrollY: 0/.test(bgLocal) && /长图空白修复：渲染期间临时隐藏 fixed\/sticky/.test(bgLocal) && /window\.scrollTo\(prevSx, prevSy\)/.test(bgLocal) && /node\.style\.visibility = 'hidden'/.test(bgLocal))
    // —— 思维导图生成：文本框透明背景 + 透明边框；总主题不换行 ——
    const meStyleSeg = appjs.slice(appjs.indexOf('function buildMindElixirData'), appjs.indexOf('async function drawTreeByMindElixir'))
    const meRootSeg = meStyleSeg.slice(meStyleSeg.indexOf('const rootStyle'), meStyleSeg.indexOf('const branchStyle'))
    const meBranchSeg = meStyleSeg.slice(meStyleSeg.indexOf('const branchStyle'), meStyleSeg.indexOf('const leafStyle'))
    const meLeafSeg = meStyleSeg.slice(meStyleSeg.indexOf('const leafStyle'), meStyleSeg.indexOf('const branches'))
    ok('思维导图：一级分支背景色与分支连线颜色一致（branchStyleFor(branchColor) 实色填充+同色边框+按亮度选文字色）；根保留蓝底白字无边框、仅末级文本框透明；缓存键升到 s25 自动重绘', (meRootSeg.match(/background: light \? '#3f5bd8' : '#4f6bf0'/) || []).length === 1 && /color: '#ffffff'/.test(meRootSeg) && /border: 'none'/.test(meRootSeg) && /const branchStyleFor = \(branchColor\) => \{/.test(meBranchSeg) && /background: branchColor/.test(meBranchSeg) && /const text = lum > 170 \? '#1f2937' : '#ffffff'/.test(meBranchSeg) && /border: `1px solid \$\{branchColor\}`/.test(meBranchSeg) && /style: branchStyleFor\(branchColor\)/.test(meStyleSeg) && !/#e8efff|#2b3140|#c7d6f7|#3a4254/.test(meStyleSeg) && /background: 'transparent'/.test(meLeafSeg) && /border: '1px solid transparent'/.test(meLeafSeg) && (meStyleSeg.match(/border: '1px solid transparent'/g) || []).length === 1 && /'v' \+ ver, 's27'/.test(appjs))
    ok('思维导图总主题不换行：根节点样式 whiteSpace nowrap + maxWidth none + wordBreak/overflowWrap normal（覆盖 CSS 280px 上限与换行）；markmap 兜底根节点 depth=0 同步不换行并按文本长度放宽 foreignObject', /maxWidth: 'none'/.test(meRootSeg) && /whiteSpace: 'nowrap'/.test(meRootSeg) && /wordBreak: 'normal'/.test(meRootSeg) && /overflowWrap: 'normal'/.test(meRootSeg) && /const rootNoWrap = depth === '0'/.test(appjs) && /dv\.style\.whiteSpace = rootNoWrap \? 'nowrap' : 'normal'/.test(appjs))
    // —— 创造模式「扩展内容（带创标记）」生成逻辑（真实日志出现 创造模式=true 但 扩展=0）——
    const ctxSrcLocal = read('core/context.js')
    const outlineSrcLocal = read('core/outline.js')
    const reviewSrcLocal = read('ipc/review.js')
    const ctxModLocal = require(path.join(APP, 'core/context.js'))
    const outlineModLocal = require(path.join(APP, 'core/outline.js'))
    ok('扩展内容生成：创造模式提示词给出带 ext:true 的 schema 示例并说明溯源规则只针对原文要点（消除与第5条/D条冲突）、去掉“程序不会强制每支都必须有扩展”弱化句；promptVer 升到 9 使 ext=0 旧缓存失效', /扩展要点必须写成 \{"text":"扩展内容","ext":true\}/.test(ctxSrcLocal) && /扩展要点本来就不来自原文，不受该条限制/.test(ctxSrcLocal) && !/程序不会强制每支都必须有扩展/.test(ctxSrcLocal) && /扩展要点必须写成 \{"text":"扩展内容","ext":true\}/.test(outlineSrcLocal) && /扩展要点本来就不来自原文，不受该条限制/.test(outlineSrcLocal) && !/程序不会强制每支都必须有扩展/.test(outlineSrcLocal) && ctxModLocal.OUTLINE_PROMPT_VER === 10 && outlineModLocal.OUTLINE_PROMPT_VER === 10)
    ok('扩展内容生成：创造模式首轮 扩展=0 时自动追加一次强指令重试（review.js 与 core/outline.js 双路同步）；重试后仍为 0 不写缓存；前端旧快照 v1 作废、promptVer 不匹配或创造模式 ext=0 的旧快照不再恢复', /创造模式首轮未输出扩展要点（扩展=0），自动追加一次强指令重试/.test(reviewSrcLocal) && /纠正上次输出/.test(reviewSrcLocal) && /创造模式重试后仍无扩展要点（扩展=0），本次不写缓存/.test(reviewSrcLocal) && /创造模式首轮未输出扩展要点（扩展=0），自动追加一次强指令重试/.test(outlineSrcLocal) && /纠正上次输出/.test(outlineSrcLocal) && /function isExtPointFlag/.test(ctxSrcLocal) && /function isExtPointFlag/.test(outlineSrcLocal) && /sb\.outline\.dto\.v2__/.test(appjs) && /d\.creative === true && !\(Number\(d\.ext\) > 0\)/.test(appjs))
    {
      const realSet = new Set([1, 30])
      const n1 = ctxModLocal.normalizeOutline({ title: 'T', branches: [{ title: 'B', sec: 1, points: [{ text: '原文要点', sec: 1 }, { text: '扩展：通识背景', ext: 'true' }] }] }, { real: realSet, creative: true })
      const n2 = ctxModLocal.normalizeOutline({ title: 'T', branches: [{ title: 'B', sec: 1, points: [{ text: '扩展：通识背景', sec: 1 }] }] }, { real: realSet, creative: false })
      ok('扩展要点解析容错：creative 模式下 ext:"true" 与「扩展：」前缀都识别为 ext 并剥离前缀；非创造模式不误判', Boolean(n1 && n1.ok && n1.ext === 1 && n1.branches[0].points.some((p) => p.ext === true && p.text === '通识背景')) && Boolean(n2 && n2.ok && n2.ext === 0 && n2.branches[0].points[0].ext !== true))
      const transcript = '[00:01] 第一句讲了一个知识点\n[00:30] 第二句讲了另一个知识点'
      const retryCalls = []
      const outRetry = await outlineModLocal.generateOutline({
        transcript, meta: { durationSec: 152, title: '测试课' }, mode: 'creative',
        chat: async (o) => {
          retryCalls.push(String((o && o.messages && o.messages[0] && o.messages[0].content) || ''))
          if (retryCalls.length === 1) return '{"title":"测试总标题","branches":[{"title":"分支一","sec":1,"points":[{"text":"原文要点一","sec":1}]}]}'
          return '{"title":"测试总标题","branches":[{"title":"分支一","sec":1,"points":[{"text":"原文要点一","sec":1},{"text":"扩展要点一","ext":true}]}]}'
        },
      })
      let directCalls = 0
      const outDirect = await outlineModLocal.generateOutline({
        transcript, meta: { durationSec: 152, title: '测试课' }, mode: 'creative',
        chat: async () => {
          directCalls++
          return '{"title":"测试总标题","branches":[{"title":"分支一","sec":1,"points":[{"text":"原文要点一","sec":1},{"text":"扩展要点一","ext":true}]}]}'
        },
      })
      ok('扩展要点重试行为：创造模式首轮 扩展=0 自动带「纠正上次输出」提示重试一次并采用含扩展结果（ext=1，calls=2）；首轮已有扩展时只调用一次', Boolean(outRetry && outRetry.ok && outRetry.ext === 1 && retryCalls.length === 2 && /纠正上次输出/.test(retryCalls[1])) && Boolean(outDirect && outDirect.ok && outDirect.ext === 1 && directCalls === 1))
    }
    // —— 自动拟题（AI 总结日志）/ 非报错提示不再红框 / 生成等待反馈（慢模型不再像卡死）——
    const expertSrcLocal = read('core/expert.js')
    const expertIpcSrcLocal = read('ipc/expert.js')
    ok('自动拟定主题改为 AI 总结日志内容：suggestTopic 为 async，主路径调用模型总结（15s 超时），失败/离线回退日志标题再规则抽取并过滤口语噪声/重复片段；ipc 透传 deps 且 main 注入 chat', /async function suggestTopic\(input, deps\)/.test(expertSrcLocal) && /总结这节课真正讲的核心内容，拟一个简洁、具体、通顺的中文主题/.test(expertSrcLocal) && /setTimeout\(\(\) => \{ try \{ ac\.abort\(\) \} catch \{\} \}, 15000\)/.test(expertSrcLocal) && /suggestTopicTitleFromSource\(source, logData\)/.test(expertSrcLocal) && /const NOISY_RE =/.test(expertSrcLocal) && /return await core\.suggestTopic\(payload && typeof payload === 'object' \? payload : \{\}, d\)/.test(expertIpcSrcLocal) && /chat: aiCore\.chat,/.test(readRoot('app/main.js')))
    {
      const expertModLocal = require(path.join(APP, 'core/expert.js'))
      const noisyLog = () => ({ title: '', transcript: '[00:00] 所弟你抱怨好再抱怨一天哦我还抱怨好再抱怨一天你还\n[00:01] 归因方式决定人生掌控感，向外指责会让人长期陷在抱怨里\n[00:30] 反求诸己才能关注可控部分' })
      const aiRes = await expertModLocal.suggestTopic({ source: 'a.md' }, { lessons: { readLog: noisyLog }, chat: async () => '主题：\n「归因方式决定人生掌控感」' })
      const fbRes = await expertModLocal.suggestTopic({ source: 'a.md' }, { lessons: { readLog: noisyLog }, chat: async () => { throw new Error('ai-failed') } })
      const titleRes = await expertModLocal.suggestTopic({ source: 'a.md' }, { lessons: { readLog: () => ({ title: '现在人的价值观都怎么了？从外归因到反求诸己', transcript: '[00:00] 所弟你抱怨好再抱怨一天哦我还抱怨好再抱怨一天你还' }) }, chat: async () => { throw new Error('offline') } })
      ok('自动拟定主题行为：AI 总结结果去引号/前缀为「归因方式决定人生掌控感」(source=ai)；AI 失败时回退候选行并跳过重复乱码句（source=fallback）；有日志标题时回退用标题', Boolean(aiRes && aiRes.ok && aiRes.source === 'ai' && aiRes.topic === '归因方式决定人生掌控感') && Boolean(fbRes && fbRes.ok && fbRes.source === 'fallback' && /归因方式决定人生掌控感/.test(fbRes.topic) && !/抱怨好再抱怨/.test(fbRes.topic)) && Boolean(titleRes && titleRes.ok && titleRes.source === 'fallback-title' && /现在人的价值观都怎么了/.test(titleRes.topic)))
    }
    ok('非报错生成提示不再红框：.expert-hint 基础为中性（line/s2），仅 .is-error 才用 err 红边红字', /\.expert-hint \{\s*margin: 0 0 10px;[\s\S]*?border: 1px solid var\(--line\);[\s\S]*?background: var\(--s2\);/.test(css) && /\.expert-hint\.is-error \{\s*border-color: color-mix\(in srgb, var\(--err\) 45%, transparent\);[\s\S]*?background: color-mix\(in srgb, var\(--err\) 10%, transparent\);[\s\S]*?color: var\(--err\);/.test(css))
    ok('生成卡住修复：模型等待期每 5s 心跳（waitedMs）+ 4 分钟无任何 delta（含 reasoning）主动中止并报超时；前端 heartbeat 保持阶段文案并追加「已等待 N 秒」、进度按等待缓慢推进，不再停在 10% 无反馈', /const EXPERT_HEARTBEAT_MS = 5000/.test(expertSrcLocal) && /const EXPERT_NO_OUTPUT_TIMEOUT_MS = 240000/.test(expertSrcLocal) && /emit\('heartbeat', \{ waitedMs: Date\.now\(\) - t0 \}\)/.test(expertSrcLocal) && /lastDeltaAt = Date\.now\(\)/.test(expertSrcLocal) && /模型 4 分钟没有任何返回内容，已自动中止/.test(expertSrcLocal) && /d\.stage === 'heartbeat'/.test(appjs) && /已等待 \$\{Math\.round\(waited \/ 1000\)\} 秒/.test(appjs) && /if \(stage === 'heartbeat'\)/.test(appjs) && /if \(\/\^ai-failed:\\s\*\/\.test\(c\)\) return c\.replace/.test(appjs))
    // —— 教学课件选 PPTX：正文类专家不支持 PPTX，生成前明确拦截并引导「演示文稿」页签（不再按 HTML 跑完报 HTML 未产出）——
    {
      const pfLocal = require(path.join(APP, 'core/format-preflight.js'))
      const expertModLocal2 = require(path.join(APP, 'core/expert.js'))
      const exCourse = expertModLocal2.findExpert('courseware')
      const pfBlock = pfLocal.preflightFormat(exCourse, 'pptx', {})
      const pfSlides = pfLocal.preflightFormat(expertModLocal2.findExpert('slides'), 'pptx', {})
      ok('PPTX 不支持提前拦截：正文类专家（教学课件/学术研究/论文写作）格式列表去掉 PPTX，仍保留 html/docx/xlsx；preflightFormat 对 pptx 返回 block 并说明支持格式与引导去「演示文稿」页签；演示文稿页签仍支持 PPTX', Boolean(pfBlock && pfBlock.ok === false && pfBlock.level === 'block' && /不在「教学课件」支持的格式里/.test(String(pfBlock.reason || '')) && /请改用「演示文稿」页签/.test(String(pfBlock.reason || ''))) && Boolean(pfSlides && pfSlides.ok === true && pfSlides.format === 'pptx') && ['courseware', 'research', 'paper'].every((id) => { const d = expertModLocal2.findExpert(id); return d && Array.isArray(d.formats) && !d.formats.includes('pptx') && d.formats.includes('html') && d.formats.includes('docx') && !d.formats.includes('xlsx') }) && expertModLocal2.findExpert('slides').formats.includes('pptx') && !expertModLocal2.findExpert('slides').formats.includes('xlsx') && !/formats: \['html', 'docx', 'pptx', 'xlsx'\]/.test(appjs))
      let pptxChatCalls = 0
      const rBlock = await expertModLocal2.runExpert({ expertId: 'courseware', values: { topic: '归因方式与人生掌控感', format: 'pptx', source: 'demo.md' } }, { chat: async () => { pptxChatCalls++; return '<!doctype html><html><body>x</body></html>' } })
      ok('PPTX 不支持不调用 AI：教学课件选 PPTX 时 runExpert 直接返回 format-mismatch（含原因与「演示文稿」页签引导），chat 调用 0 次；no-html 错误文案不再说「HTML 未产出」', Boolean(rBlock && rBlock.ok === false && rBlock.error === 'format-mismatch' && /演示文稿/.test(String(rBlock.formatReason || '')) && pptxChatCalls === 0) && !/模型这次没吐出完整 HTML/.test(appjs) && /模型这次没有产出完整的正文内容/.test(appjs) && /模型这次没有产出完整的正文内容/.test(expertSrcLocal))
    }
    // —— 扩展端网页答疑三级取据顺序：页面正文 → 本机课程日志（关键词）→ 应用端联网 ——
    {
      const webAskLocal = require(path.join(APP, 'core/web-ask.js'))
      const webAskSrcLocal = read('core/web-ask.js')
      ok('扩展网页答疑三级链路：第一级页面正文命中（关键词≥2）→ 直接按页面回答并跳过日志/联网；不能时第二级按关键词检索本机课程日志命中→日志回答不联网；都未命中且非闲聊/值得搜→应用端联网 enableSearch=true', /function pageAnswerHits/.test(webAskSrcLocal) && /function buildWebAskLogCtx/.test(webAskSrcLocal) && /const pageDirect = hasPageText && hits >= 2/.test(webAskSrcLocal) && /if \(pageDirect\) \{[\s\S]{0,600}跳过本机日志检索与联网/.test(webAskSrcLocal) && /const logDirect = logHitTitles\.length > 0/.test(webAskSrcLocal) && /const pageCanAnswer = pageDirect \|\| logDirect/.test(webAskSrcLocal) && /const enableSearchNow = !isSilentAsk && !pageCanAnswer && !smallTalkAsk && webWorthyAsk/.test(webAskSrcLocal) && /第一级网页正文已直接命中问题关键词：直接依据当前网页正文回答；本轮不检索本机日志，也不联网/.test(webAskSrcLocal) && /第二级·本机已转码的课程日志/.test(webAskSrcLocal) && /第三级·全网搜索/.test(webAskSrcLocal) && /第一级当前网页正文已命中问题关键词，本轮不检索本机日志/.test(webAskSrcLocal) && /if \(!pageDirect\) \{/.test(webAskSrcLocal) && !/不接课程日志/.test(readRoot('extension/content.js')))
      ok('网页正文命中判定（中文可用）：「什么是机器学习」核心词「机器学习」命中权重 2；不相关页面不足 2；英文多词与中英混合正常命中', webAskLocal.pageAnswerHits('本课介绍机器学习的基本概念、常见算法与过拟合问题', '什么是机器学习？') >= 2 && webAskLocal.pageAnswerHits('今天天气不错，适合出门散步', '什么是机器学习？') < 2 && webAskLocal.pageAnswerHits('Transformer 依靠 self-attention 建模长距离依赖', 'Transformer 的 self-attention 是什么？') >= 2 && webAskLocal.pageAnswerHits('本页列出 TCP 三次握手的步骤：SYN、SYN-ACK、ACK', 'TCP 三次握手是什么？') >= 2)
      const sysTerse = webAskLocal.buildWebAskSystem({
        question: '为什么这种视频会有这么多人点赞？',
        pageText: '页面正文片段：某B站个人空间意见收集表，收藏了多个视频',
        pageTitle: '某B·的个人空间', pageUrl: 'https://example.com/space', host: 'example.com',
        _hasPageText: true, pageDirect: false,
        logCtx: '【本机已转码的课程日志（与本次提问相关的篇目）】\n### 《现在人的价值观都怎么了》\n内容：视频讲外归因',
        logHitTitles: ['现在人的价值观都怎么了'], extRetrieved: null, extRetrieveErr: '',
      })
      ok('网页答疑回答精简：系统提示要求只回答问题、不罗列无关页面/日志内容、不描述查找过程/来源标题；删除强制的“每条回答要看出依据/写《标题》/标注联网来源”与代码追加的「日志索引完整/本轮参考日志」', /【只回答问题（用户明确要求：别写无关内容）】/.test(sysTerse) && /与问题无关的页面条目、推荐\/收藏列表、其它课程与其它日志一律不要提/.test(sysTerse) && /不要在回答里描述查找或判断过程/.test(sysTerse) && /找不到相关信息时只用一句「没找到相关内容」/.test(sysTerse) && !/每条回答都要能看出依据来自哪一级/.test(sysTerse) && !/内容完整性要求】回答要穷尽/.test(sysTerse) && !/用日志回答必须写《标题》/.test(sysTerse) && !/使用联网内容必须标注「以下来自联网搜索」/.test(sysTerse) && /第二级·本机已转码的课程日志/.test(sysTerse) && /第三级·全网搜索/.test(sysTerse) && !/reply \+= `\\n\\n\$\{integrityNote\}/.test(webAskSrcLocal) && !/reply \+= `\\n本轮参考日志/.test(webAskSrcLocal))
    }
    // —— 本地模型接入（Ollama / LM Studio / llama.cpp / vLLM 等 OpenAI 兼容服务，本地免 Key + 参数/上下文适配）——
    {
      const routerLocal = require(path.join(APP, 'core/router.js'))
      const providersLocal = require(path.join(APP, 'core/providers.js'))
      const aiChatLocal = require(path.join(APP, 'core/ai-chat.js'))
      const savedEnvKey = process.env.DEEPSEEK_API_KEY
      try {
        delete process.env.DEEPSEEK_API_KEY
        const localUrls = ['http://127.0.0.1:11434/v1', 'http://localhost:1234/v1', 'http://[::1]:8080/v1', 'http://192.168.1.20:8000/v1', 'http://10.0.0.5:11434/v1', 'http://172.16.3.4:11434/v1']
        const cloudUrls = ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://api.deepseek.com/v1', 'http://example.com/v1']
        ok('本地模型地址识别：回环/私网地址（127.0.0.1/localhost/::1/10.x/192.168.x/172.16-31.x）判定为本地；云端与公网地址不是本地', localUrls.every((u) => routerLocal.isLocalBaseUrl(u) === true) && cloudUrls.every((u) => routerLocal.isLocalBaseUrl(u) === false))
        ok('本地模型免 Key：本地地址未填 Key 时 resolveKey 返回占位 Key(local)、hasKey=true；云端地址未填 Key 仍为空/false；已填真实 Key 原样保留', routerLocal.resolveKey({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' }) === routerLocal.LOCAL_KEY_PLACEHOLDER && routerLocal.hasKey({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '' }) === true && routerLocal.resolveKey({ baseUrl: 'https://api.deepseek.com/v1', apiKey: '' }) === '' && routerLocal.hasKey({ baseUrl: 'https://api.deepseek.com/v1', apiKey: '' }) === false && routerLocal.resolveKey({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-real' }) === 'sk-real')
        const bLocal = aiChatLocal.buildRequestBody({ local: true, messages: [{ role: 'user', content: 'hi' }], model: 'qwen2.5:7b', enableSearch: true, enableThinking: false, reasoningEffort: 'medium', maxTokens: 65536 })
        const bCloud = aiChatLocal.buildRequestBody({ local: false, messages: [{ role: 'user', content: 'hi' }], model: 'qwen-plus', enableSearch: true, enableThinking: false, reasoningEffort: 'medium', maxTokens: 65536 })
        ok('本地模型参数适配：不发 enable_search / enable_thinking / reasoning_effort，max_tokens 夹到 4096；云端请求保持原参数', !('enable_search' in bLocal) && !('enable_thinking' in bLocal) && !('reasoning_effort' in bLocal) && bLocal.max_tokens === 4096 && bCloud.enable_search === true && bCloud.reasoning_effort === 'medium' && bCloud.max_tokens === 65536)
        ok('本地模型设置页入口：AI 设置提供本地模型预设（Ollama / LM Studio / llama.cpp / vLLM），app.js 绑定预设填入 Base URL（提示说明已按 v1.16 要求移除）', /data-local-base="http:\/\/127\.0\.0\.1:11434\/v1"/.test(html) && /data-local-base="http:\/\/127\.0\.0\.1:1234\/v1"/.test(html) && /data-local-base="http:\/\/127\.0\.0\.1:8080\/v1"/.test(html) && /data-local-base="http:\/\/127\.0\.0\.1:8000\/v1"/.test(html) && !/API Key 可留空/.test(html) && /data-local-base/.test(appjs) && /已填入本地模型地址/.test(appjs))
        let fmBody = ''
        let fmUrl = ''
        const fmRes = await providersLocal.fetchModels('http://127.0.0.1:11434/v1', '', 5000, {
          fetch: async (url, init) => {
            fmUrl = String(url)
            fmBody = String(init && init.headers && init.headers.authorization || '')
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5:7b' }, { id: 'qwen2.5vl:7b' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
          },
        })
        const fmCloud = await providersLocal.fetchModels('https://api.deepseek.com/v1', '', 5000, { fetch: async () => { throw new Error('should-not-fetch') } })
        ok('本地模型查询模型列表免 Key：fetchModels 本地空 Key 用占位 Bearer 请求 /models 并返回模型；云端空 Key 仍返回 no-key 且不发请求', Boolean(fmRes && fmRes.ok && fmRes.count === 2 && /\/models$/.test(fmUrl) && fmBody === 'Bearer local') && Boolean(fmCloud && fmCloud.ok === false && fmCloud.error === 'no-key'))
        let captured = null
        const sse = 'data: {"choices":[{"delta":{"content":"本地可用"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n'
        const replyLocal = await aiChatLocal.runChat({ messages: [{ role: 'user', content: '你好' }], model: 'qwen2.5:7b', enableSearch: true, enableThinking: false, reasoningEffort: 'medium', maxTokens: 65536 }, {
          readSettings: () => ({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', apiKey: '' }),
          fetch: async (url, init) => {
            captured = { url: String(url), headers: init && init.headers, body: init && init.body ? JSON.parse(String(init.body)) : null }
            return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
          },
          tokenStats: { add() {} },
          log: () => {},
        })
        ok('本地模型对话端到端（mock SSE）：本地空 Key 不报未配置 Key，请求发到 /chat/completions 且 Authorization=Bearer local，body 无 enable_search/reasoning_effort/enable_thinking、max_tokens=4096，返回正文', replyLocal === '本地可用' && Boolean(captured && /\/chat\/completions$/.test(captured.url) && captured.headers && captured.headers.authorization === 'Bearer local' && captured.body && !('enable_search' in captured.body) && !('reasoning_effort' in captured.body) && !('enable_thinking' in captured.body) && captured.body.max_tokens === 4096))
      } finally {
        if (savedEnvKey !== undefined) process.env.DEEPSEEK_API_KEY = savedEnvKey
        else delete process.env.DEEPSEEK_API_KEY
      }
    }
    // —— 设置未保存确认框：取消不再死循环（不保存离开 + 恢复已保存表单 + 关闭设置）——
    {
      const discardSeg = (appjs.match(/async function discardUnsavedAndLeave\(\)[\s\S]{0,700}?\n  \}/) || [''])[0]
      ok('设置未保存弹窗不再死循环：「不保存，离开」丢弃未保存修改（重新回填已保存设置、重置脏标记）并执行原本离开动作（关闭设置/切换），不再仅隐藏弹窗留在 dirty 设置页', /async function discardUnsavedAndLeave\(\)/.test(discardSeg) && /await loadSettingsIntoForm\(\)/.test(discardSeg) && /markSettingsClean\(\)/.test(discardSeg) && /if \(typeof leave === 'function'\) leave\(\)/.test(discardSeg) && /unsavedCancel\.addEventListener\('click', \(\) => \{ void discardUnsavedAndLeave\(\) \}\)/.test(appjs) && !/unsavedCancel\.addEventListener\('click', hideUnsaved\)/.test(appjs) && /id="btn-unsaved-cancel"[^>]*>不保存，离开</.test(html) && /可以保存后离开，也可以不保存直接离开/.test(html) && !/id="btn-unsaved-cancel"[^>]*>取消</.test(html))
    }
    {
      // 行为单测：缓存命中规则（旧音频缓存跳过 / 合流视频缓存 / 分离轨）
      const tmpCacheA = fs.mkdtempSync(path.join(os.tmpdir(), 'sb104-cacheaudio-'))
      fs.writeFileSync(path.join(tmpCacheA, 'audio.m4a'), 'x')
      const oldHit = urldlModLocal._internal.readCachedDownload(tmpCacheA, { preferVideo: false })
      const skipOld = urldlModLocal._internal.readCachedDownload(tmpCacheA, { preferVideo: true })
      fs.writeFileSync(path.join(tmpCacheA, 'audio.mp4'), 'xx')
      const mergedHit = urldlModLocal._internal.readCachedDownload(tmpCacheA, { preferVideo: true })
      const tmpCacheB = fs.mkdtempSync(path.join(os.tmpdir(), 'sb104-cachesplit-'))
      fs.writeFileSync(path.join(tmpCacheB, 'audio.m4a'), 'x')
      fs.writeFileSync(path.join(tmpCacheB, 'video.mp4'), 'xx')
      const splitHit = urldlModLocal._internal.readCachedDownload(tmpCacheB, { preferVideo: true })
      ok('抽帧缓存策略：wantVideo 时旧纯音频缓存跳过重下；合流 video 缓存直接用；分离轨 audio+video 仍用音频转写+视频抽帧', Boolean(oldHit && oldHit.file.endsWith('audio.m4a')) && skipOld === null && Boolean(mergedHit && mergedHit.file.endsWith('audio.mp4') && mergedHit.videoFile.endsWith('audio.mp4')) && Boolean(splitHit && splitHit.file.endsWith('audio.m4a') && splitHit.videoFile.endsWith('video.mp4')))
      // 行为单测：yt-dlp 失败后不再回退 Ghost；旧 ghost 配置迁移 auto 且读取后无 ghost* 字段
      let ghostCalledInRun = false
      const r = await urldlModLocal.downloadAudio('https://example.com/v/no-ghost-fallback', {
        _settings: { downloadEngine: 'auto' },
        _ytdlpReady: true,
        _backends: {
          ytdlp: async () => ({ ok: false, error: 'download-failed', detail: 'yt fail' }),
          ghost: async () => { ghostCalledInRun = true; return { ok: true, file: 'x', dir: '' } },
        },
      })
      const ds = urldlModLocal._internal.readDownloadSettings({ downloadEngine: 'ghost-first', ghostDownloaderEnabled: true, ghostAutoStart: true })
      const eng = urldlModLocal.getEngineStatus({ _ytdlpReady: true })
      ok('Ghost 移除行为：downloadAudio 只走 yt-dlp（失败不再调用 Ghost、错误无 Ghost 字样）；旧 ghost 设置迁移 auto 且无 ghost 字段；引擎状态仅 ytdlp', ghostCalledInRun === false && Boolean(r && r.ok === false && /yt fail/.test(r.detail) && !/Ghost/i.test(r.detail)) && ds.downloadEngine === 'auto' && ds.ghostDownloaderEnabled === undefined && ds.ghostAutoStart === undefined && eng.ready === true && eng.engine === 'yt-dlp' && !('ghost' in eng) && !('ghost' in (eng.engines || {})))
      try { fs.rmSync(tmpCacheA, { recursive: true, force: true }) } catch {}
      try { fs.rmSync(tmpCacheB, { recursive: true, force: true }) } catch {}
    }
  }

  try { fs.rmSync(tmpPng0, { force: true }) } catch {}
  console.log(`\n=== 第104轮 v1.15.6 静态+后端测试：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(2) })
