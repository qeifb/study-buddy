'use strict'

// B15 AI 接入 · 043 · 扩展端网页答疑全链（§3.15）
// 独立后端模块：不修改 extserver / main / store / core/ai.js。
// 外部依赖（store / total-notes / 浏览器页截图 / chat / 检索）均可通过 deps 注入，
// 可用假 SSE 流与假错误响应在临时目录离线自测；接线时由主进程调用 createWebAskHandler 并交给 extserver。

const fs = require('node:fs')
const path = require('node:path')
const router = require('./router')
const aiChat = require('./ai-chat')
const websearch = require('./websearch')
const providers = require('./providers')
const chatFlowRef = require('./chat-flow')
const { stripTrailingAside } = chatFlowRef

const ASK_PURPOSE_REPLY =
  '你发了一张截图，但没说要我做什么。\n你是想让我：① 在当前网页里找到图上的内容？\n② 解释图里的信息？\n③ 根据图提问？\n告诉我一句就行（图还在，接着说即可）。'

const NO_KEY_REPLY = '还没配置 AI 模型，无法回答。到「设置 → API 设置」里填好接口地址与 Key 再试。'

const WEB_ASK_NO_EVIDENCE_WARNING =
  '——\n⚠️ 需要你自己核对：这一轮没有收到可验证的联网检索结果。涉及人名、日期、奖项、数字这类事实，请以官方来源为准。'

const CLAIMS_WEB_RE = /以下来自联网搜索|来自联网搜索|联网搜索到的|搜索结果显示|检索结果显示|我查到的资料|查到的资料显示|网上资料(显示|表明)|据公开报道|根据(网上|网络|检索)/

const THIRD_LEVEL_SYSTEM =
  '你是「学伴答疑」的学习助手。下面可能给你两样东西：①【当前网页正文】——用户此刻正在看的这一页的文字；②【联网检索结果】——应用代为检索到的网页结果。要求：①**优先依据【当前网页正文】回答**，用户问的就是这一页；②正文里能答的，直接按正文答，不许说「不知道你指哪一页」「检索结果里没有说明」这类话；③正文没覆盖时才用检索结果补充，并说明这部分来自联网；使用前先自检：检索结果和用户原问题相关吗？不相关就忽略并说没查到，再用自己的话紧扣原问题回答，不要硬套、不要大段照抄；④涉及人名/日期/数字逐字使用原文，没有的不要编；⑤不要自称或介绍检索结果里的其他产品/助手，不要附加引擎名称或「本条答案依据…」之类脚注。'

const Q_GRAB_NOTE = [
  '【未读取到题目选项】当前页面只抓到了题干，没有读到选择题选项：',
  '1. 只回复【未读取到题目选项】，并把页面里的题干原样复述出来；',
  '2. 再单独写一行：选项没抓取到 · 请把选项区域截图发给我，或确认页面已完整加载；',
  '3. 绝对不许自己写或推测任何 A/B/C/D 选项内容，也不许给出「答案：X」。',
].join('\n')

const Q_STOP = /^(是什么|为什么|怎么样|怎么|如何|哪些|哪个|是否|可以|能否|这个|那个|页面|这条|上面|下面|一下|请问|帮我|告诉|说说|讲讲|的|了|吗|呢|什么|方法|东西|意思|含义|内容|情况|时候|地方|原因|区别|关系)$/
const ASK_SUFFIX_RE = /(是什么|为什么|怎么样|怎么|如何|哪些|哪个|用什么方法|用什么|说了什么|讲了什么|什么意思|有什么|是多少|方法是什么)$/

function trimStr(v) {
  return v === undefined || v === null ? '' : String(v).trim()
}

function claimsWeb(text) {
  return CLAIMS_WEB_RE.test(String(text === undefined || text === null ? '' : text))
}

// ---------- §3.15.1 HTTP 层归一与短路 ----------

async function dispatchWebAskRequest(body, deps) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const b = body && typeof body === 'object' ? body : {}
  const question = trimStr(b.question)
  const image = b.image || null
  const log = (text) => {
    try { if (typeof d.log === 'function') d.log(text) } catch {}
  }
  const t0 = Date.now()
  const runHandler = async () => {
    const handler = d.webAskHandler
    if (typeof handler !== 'function') {
      return { status: 503, json: { ok: false, error: '应用未就绪（webAskHandler 未注册）' } }
    }
    const meta = {
      pageText: trimStr(b.pageText),
      pageTitle: trimStr(b.pageTitle),
      pageUrl: trimStr(b.pageUrl),
      host: trimStr(b.host),
      image,
      chatId: trimStr(b.chatId),
      pageBlocked: Boolean(b.pageBlocked),
      autoCaptured: Boolean(b.autoCaptured),
      captureFailed: trimStr(b.captureFailed),
      blockReason: trimStr(b.blockReason),
      silent: Boolean(b.silent),
    }
    const inst = trimStr(b.instanceId || d.instanceId || '')
    try {
      const reply = await handler(question, meta)
      const isObj = reply && typeof reply === 'object'
      const replyText = isObj ? String(reply.reply || '') : String(reply || '')
      log(`[ext/web-ask] 正文 ${meta.pageText.length} 字 · 图 ${image ? '有' : '无'} · inst=${inst} · 成功 ${Date.now() - t0}ms · 回答 ${replyText.length} 字`)
      return {
        status: 200,
        json: {
          ok: true,
          reply: replyText,
          webSearch: isObj ? Boolean(reply.webSearch) : false,
          searchEvidenced: isObj ? Boolean(reply.searchEvidenced) : false,
        },
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e)
      log(`[ext/web-ask] 正文 ${meta.pageText.length} 字 · 图 ${image ? '有' : '无'} · inst=${inst} · 失败 ${Date.now() - t0}ms · 回答 0 字`)
      return { status: 500, json: { ok: false, error: msg } }
    }
  }

  if (!question && image) {
    return { status: 200, json: { ok: true, reply: ASK_PURPOSE_REPLY, askPurpose: true } }
  }
  if (!question && !image) {
    return { status: 400, json: { ok: false, error: '问题不能为空' } }
  }
  return runHandler()
}

// ---------- §3.15.3 网页正文命中 / 题干选项判定 ----------

function pageAnswerHits(pageText, question) {
  const t = String(pageText === undefined || pageText === null ? '' : pageText)
  const hay = t.toLowerCase()
  const q = String(question === undefined || question === null ? '' : question)
  const weights = new Map()
  const addWord = (w, weight) => {
    if (!w) return
    const prev = weights.get(w) || 0
    if (weight > prev) weights.set(w, weight)
  }
  // 英文/数字词直接作为关键词
  for (const m of q.matchAll(/[A-Za-z0-9_-]{2,}/g)) {
    const w = String(m[0] || '').toLowerCase()
    if (w && !/^\d+$/.test(w)) addWord(w, 1)
  }
  // 第104轮补充：中文问句原来按整句当一个词，几乎永远命中不了；改为先去掉疑问/指令词，
  // 核心短语（≤6 字，如「什么是机器学习」→「机器学习」）命中权重 2；长句滑窗取 3~4 字片段（权重 1）。
  const STOP_ZH = /^(什么|怎么|如何|哪些|哪个|是否|可以|能否|这个|那个|一下|请问|帮我|告诉|说说|讲讲|为什么|怎么样|有什么|是什么|干什么|做什么|有没有|我们|他们|它的|里面|上面|下面|当前|网页|页面|内容|意思|含义|区别|关系|原因|方法|东西|时候|地方|情况)$/
  const CLEAN_RE = /(是什么|什么是|为什么|怎么样|怎么|如何|哪些|哪个|是否|能否|可以|请问|帮我|告诉|说说|讲讲|一下|这个|那个|有什么|干什么|做什么|有没有|什么意思|是多少|什么叫|啥是)/g
  for (const seg of q.replace(/[^\u4e00-\u9fa5]+/g, ' ').split(/\s+/)) {
    const raw = String(seg || '').trim()
    if (!raw) continue
    let core = raw.replace(CLEAN_RE, '').trim()
    if (!core) core = raw
    if (core.length < 2) continue
    if (core.length <= 6) {
      if (!STOP_ZH.test(core) && !Q_STOP.test(core)) addWord(core, core.length >= 3 ? 2 : 1)
      continue
    }
    const wlen = core.length > 12 ? 4 : 3
    let added = 0
    for (let i = 0; i + wlen <= core.length && added < 16; i += Math.max(1, wlen - 1)) {
      const w = core.slice(i, i + wlen)
      if (STOP_ZH.test(w) || Q_STOP.test(w)) continue
      if (/^[的了吗呢吧啊呀哦是在有和与就都也还又很更最]+$/.test(w)) continue
      addWord(w, 1)
      added++
    }
  }
  let hits = 0
  for (const [w, weight] of weights) if (hay.includes(w)) hits += weight
  return hits
}

function detectStemOnly(pageText) {
  const t = String(pageText === undefined || pageText === null ? '' : pageText)
  const hasStem = /[（(]\s*[)）]|下列|以下|哪一|正确的是|错误的是|不属于|属于|表明|是指|指的是/.test(t)
  const hasOptions = /(^|[\s　，,；;])[A-DＡ-Ｄ][\s.、．)）:：]|[（(]\s*[A-DＡ-Ｄ]\s*[)）]/.test(t)
  const isChoiceQ = /[（(]\s*[)）]|下列|以下|哪一|正确的是|错误的是|不属于|属于|选项|单选|多选|【.{0,6}题】|第\s*\d+\s*题/.test(t)
  const isOpenQ = /是谁|是什么|什么是|有哪些|为什么|如何|怎样|哪一年|哪年|多少|简述|解释|含义|区别|特点|作用|意义|原因/.test(t)
  const stemOnly = hasStem && !hasOptions && isChoiceQ && !isOpenQ
  return { hasStem, hasOptions, isChoiceQ, isOpenQ, stemOnly }
}

// ---------- §3.15.4 历史注入 ----------

function isQuotable(m) {
  if (!m || typeof m.content !== 'string' || !m.content.trim()) return false
  if (m.role === 'user') return m.fromWeb === true
  if (m.role === 'assistant') {
    if (m.content.length > 1200) return false
    if (/课程日志原文|逐句转写稿/.test(m.content)) return false
    return /【网页正文摘录】|【当前网页正文】/.test(m.content)
  }
  return false
}

function buildWebAskHistory(prior) {
  const msgs = prior && Array.isArray(prior.messages) ? prior.messages : []
  return msgs
    .filter(isQuotable)
    .slice(-6)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }))
}

function buildWebAskUserMessage(question, image) {
  if (image) {
    return {
      role: 'user',
      content: [
        { type: 'text', text: question || '请在这张截图对应的网页内容里找一下相关信息。' },
        { type: 'image_url', image_url: { url: String(image) } },
      ],
    }
  }
  return { role: 'user', content: question }
}

// ---------- §3.15.3 第二级：Total.md 候选正文 ----------

function loadTotalNotes(deps) {
  if (deps && deps.totalNotes) return deps.totalNotes
  try { return require('./total-notes') } catch { return null }
}

function buildWebAskLogCtx(question, deps) {
  const log = (text) => {
    try { if (deps && typeof deps.log === 'function') deps.log(text) } catch {}
  }
  const out = { logCtx: '', logHitTitles: [], logTried: false, candidatesCount: 0, bodiesCount: 0 }
  try {
    const tot = loadTotalNotes(deps)
    if (!tot || typeof tot.buildIndexText !== 'function') return out
    const idx = tot.buildIndexText({ maxChars: 20000 })
    if (!idx || !idx.ok || !idx.count) return out
    out.logTried = true
    const cands = typeof tot.pickCandidates === 'function' ? (tot.pickCandidates(question, 3) || []) : []
    const bodies = []
    for (const cand of cands) {
      if (!cand || typeof tot.readBody !== 'function') continue
      try {
        const b = tot.readBody(cand.rel, 12000)
        if (b && b.ok) bodies.push(b)
      } catch {}
    }
    out.candidatesCount = cands.length
    out.bodiesCount = bodies.length
    out.logHitTitles = bodies.map((x) => x.title || '')
    log(`[web-ask:ctx] 候选 ${cands.length} 篇：${cands.map((c) => (c && (c.title || c.rel)) || '').filter(Boolean).join(' / ') || '(无)'}；展开正文 ${bodies.length} 篇；问题=${String(question || '').slice(0, 40)}`)
    if (bodies.length) {
      const blocks = bodies.map((x) => {
        const bodyText = x.text !== undefined ? x.text : (x.transcript || '')
        const unverified = x.unverified ? `\n\n【这篇里 AI 怀疑是转写错误的写法（未自动修正，仅供参考）】\n读到下列写法时，按「可能是转写错误」理解，不要当成事实；需要规范写法时优先用同一篇的画面观察（逐帧文字+画面内容）。\n${String(x.unverified).slice(0, 1200)}` : ''
        return `### 《${x.title || ''}》\n${bodyText}${unverified}`
      })
      out.logCtx = [
        '【本机已转码的课程日志（与本次提问相关的篇目）】',
        `说明：下面是代码按问题关键词筛出的候选，共 ${bodies.length} 篇。索引共 ${idx.count} 篇。`,
        '',
        ...blocks,
      ].join('\n')
    } else {
      out.logCtx = `【本机已转码的课程日志｜与本问题无关】\n本机共有 ${idx.count} 篇转码日志，但按本次问题的关键词筛选后，没有一篇与之相关。\n**请忽略本机日志**：不要在回答里提及任何课程、日期、文件名或日志内容，因为那些都与当前问题无关。若需要日志，请先明确说明「本机日志里没有相关内容」。`
    }
  } catch (e) {
    log(`[web-ask] 读 Total.md 索引失败：${String(e && e.message ? e.message : e)}`)
  }
  return out
}

// ---------- §3.15.4 网页答疑 system 组装 ----------

function buildWebAskSystem(input) {
  const p = input && typeof input === 'object' ? input : {}
  const pageText = String(p.pageText || '')
  const pageTitle = String(p.pageTitle || '')
  const pageUrl = String(p.pageUrl || '')
  const host = String(p.host || '')
  const hasPageText = p._hasPageText !== undefined
    ? Boolean(p._hasPageText)
    : Boolean(pageText.trim()) && !p.pageBlocked
  const logTitles = Array.isArray(p.logHitTitles) ? p.logHitTitles : []
  const logCtx = String(p.logCtx || '')
  const segDesc = String(p.segDesc || '')
  const segCount = Number(p.segCount) || 0
  const qGrabNote = p.qGrabNote !== undefined ? String(p.qGrabNote || '') : ''
  const extRetrieved = p.extRetrieved || null
  const extRetrieveErr = String(p.extRetrieveErr || '')
  const hasImage = Boolean(p.hasImage || p.image)

  const parts = []
  parts.push('你是「学伴答疑」的学习助手，不要自称其他产品、模型或助手，不要附加来源引擎或模型联网能力说明。')
  parts.push('回答前先自检：检索/参考内容与用户原问题真的相关吗？无关就忽略并如实说没查到，不要硬套；回答始终紧扣原问题，能用自己的话简洁总结就用自己的话，不要大段照抄。')
  parts.push('')
  parts.push('【只回答问题（用户明确要求：别写无关内容）】')
  parts.push('· 只回答用户这一句问的内容：先给结论，简短直接；与问题无关的页面条目、推荐/收藏列表、其它课程与其它日志一律不要提，不要把网页或日志整段罗列出来。')
  parts.push('· 不要在回答里描述查找或判断过程：不要写「页面里写的是……」「页面没有给出……」「页面和本地日志里都没有……」「本轮参考日志」「本轮依据《…》」「第几级」等过程话；不要罗列来源文件名、日志标题或日志索引状态；用户没问来源就不要主动写来源。')
  parts.push('· 找不到相关信息时只用一句「没找到相关内容」，不要展开解释页面缺什么、日志有没有；不要主动加免责声明、核对提示、学习建议或延伸话题；用户没要求时不要分很多小节或长篇背景介绍，一般 1~3 句或几条要点答完即可。')
  parts.push('')
  parts.push('你在回答用户的问题。回答依据按下面的三级顺序取值（仅用于你内部决定依据，不要把判断过程写进给用户的回答）。')
  parts.push('')
  parts.push('【三级取据顺序（内部顺序，必须按顺序判断、不许跳级，但不要把顺序说出来）】')
  parts.push('1. 第一级·当前网页正文：用户此刻正在看的页面，就是本次最主要的依据。页面里能答的，直接按页面内容回答，不要扯到别处。')
  parts.push('2. 第二级·本机已转码的课程日志：只有当网页正文答不了、或页面正文里确实没有相关内容时，才用与问题相关的课程日志作答；提炼成结论直接回答，不要在回答里罗列日志标题/文件名或时间戳。')
  parts.push('3. 第三级·全网搜索：前两级都没有答案时，才使用联网检索；用自己的话简洁总结联网结果，没有搜到就如实说没搜到，不许编造。')
  parts.push('')
  parts.push('只在用户问题需要时给出直接相关的要点；不要因为页面或日志里有列表就整页列全，不要补充用户没问的内容。')
  parts.push('')
  parts.push('【输出格式（必须遵守）】只输出纯文本，不用任何 Markdown（*、**、#、反引号、[]()、|、--- 全部禁止）；需要分点时用「1. 2. 」或「· 」，能一句话答完就用一句话。')
  parts.push('【高亮标记（面板会把它渲染成彩色，务必按此写）】小标题用【】、关键结论用「」，一段最多一两处，不做普通引用。')
  parts.push('')
  parts.push('【最重要的约束】')
  parts.push('· 优先依据网页正文回答；本轮已启用联网增强时不要说「我无法联网」「我不能联网搜索」，但也不要解释联网过程或附加来源脚注。')
  parts.push('【题目类问题】看不到题目原文或选项不完整时，不要编造「第N题」「题目：…」「选项：A. …」「答案：…」，直接说没读到完整题目并请用户补截图或确认页面已加载；开放性问题（是谁/是什么/为什么/如何/哪一年/多少）照常直接回答，不要拒绝；没有可靠依据就说没找到，不编造。')
  if (hasImage) {
    parts.push('【本轮已收到用户上传的截图】用户消息里会带识图模型转写的文字/画面描述；请直接依据截图内容与网页正文回答，绝不要声称“没有收到截图/没有上传截图/看不到图片”或让用户重新上传。若截图转写为空，就按网页正文回答并如实说明截图里没读出文字。')
  } else {
    parts.push('【禁止虚构素材来源】不许说「根据您发送的截图/图片/上传的内容/之前的材料」，本轮确实收到图或正文里有对应文字时才能这么说，否则说「没有收到截图」。')
  }
  if (qGrabNote) {
    parts.push('')
    parts.push(qGrabNote)
  }
  parts.push('')
  parts.push(`【当前网页】标题：${pageTitle || '(无标题)'}`)
  parts.push(`网址：${pageUrl || '(未知)'}`)
  parts.push(`站点：${host || '(未知)'}`)
  parts.push('【网页正文】')
  parts.push(pageText || '（这个页面抓不到文字内容）')
  parts.push('【本级判定】')
  if (p.pageDirect === true) {
    parts.push('第一级网页正文已直接命中问题关键词：直接依据当前网页正文回答；本轮不检索本机日志，也不联网。')
  } else if (logTitles.length) {
    parts.push((hasPageText ? '网页正文命中不足；' : '网页正文不可用；') + '本机课程日志已按问题关键词命中：请提炼相关日志内容直接回答问题，本轮不联网；不要在回答里写日志标题或查找过程。')
  } else if (hasPageText) {
    parts.push('网页正文可用，先按它回答；找不到再往下一级。')
  } else {
    parts.push('网页正文不可用（页面没抓到文字），请直接进入第二级，不要在回答里反复强调页面空。')
  }
  parts.push('')
  parts.push(logCtx || '【本机已转码的课程日志】\n（还没有任何转码日志，或 Total.md 索引尚未建立）')
  if (segCount > 0) {
    parts.push('')
    parts.push(`【当前网页的分段截图识别结果｜共 ${segCount} 段】`)
    parts.push(segDesc || '（识别未完成）')
  }
  parts.push('')
  if (extRetrieved && extRetrieved.ok) {
    parts.push(`【第三级 · 联网检索结果】\n${String(extRetrieved.context || '')}`)
  } else {
    const reason = extRetrieveErr ? `（原因：${extRetrieveErr}）` : ''
    parts.push(`【第三级 · 联网检索没有拿到结果】${reason}`)
    parts.push('如果前两级（网页正文、课程日志）里也找不到答案，只用一句话说「没找到相关内容」，绝对不许用通用知识拼一个像样的答案冒充检索结果。')
    parts.push('另外：**不要罗列**上面出现过的课程名、文件名或日志标题，也不要把它们当成用户的问题（例如写成「关于某某两门课」「《X》和《Y》分别讲了什么」）。用户问的是当前网页里的内容，你只针对他这一句提问作答；确实没找到就只说一句没找到，然后停止。')
  }
  parts.push('')
  parts.push('· 直接回答用户问的内容；不要在回答末尾另写「顺带说明」「顺带说一句」「转写说明」等针对转写稿的附注或更正清单，也不要附加查找过程、来源清单、日志标题或索引状态。')
  return parts.join('\n')
}

// ---------- §3.15.2 分段式整页截图 ----------

function fileToDataUrl(file) {
  try {
    if (!file || !fs.existsSync(file)) return ''
    const buf = fs.readFileSync(file)
    const base = path.basename(String(file)).toLowerCase()
    const mime = /\.jpe?g$/.test(base) ? 'image/jpeg' : 'image/png'
    return `data:${mime};base64,${buf.toString('base64')}`
  } catch {
    return ''
  }
}

// 兼容原版 page-shot（{segments:[{dataUrl}]}）与 B06 新版（{files:[{file}]}，需转 base64）
function extractSegmentImageUrls(res) {
  let segs = null
  if (Array.isArray(res)) segs = res
  else if (res && Array.isArray(res.segments)) segs = res.segments
  else if (res && Array.isArray(res.files)) segs = res.files
  if (!segs || !segs.length) return []
  const urls = []
  for (const s of segs) {
    if (!s) continue
    let u = ''
    if (typeof s === 'string') {
      if (/^data:image\//i.test(s)) u = s
      else if (/^https?:\/\//i.test(s)) u = s
      else u = fileToDataUrl(s)
    } else {
      if (typeof s.dataUrl === 'string' && s.dataUrl) u = s.dataUrl
      else if (typeof s.url === 'string' && /^data:image\//i.test(s.url)) u = s.url
      else if (typeof s.file === 'string' && s.file) u = fileToDataUrl(s.file)
      else if (typeof s.url === 'string' && /^https?:\/\//i.test(s.url)) u = s.url
    }
    if (u) urls.push(u)
    if (urls.length >= 6) break
  }
  return urls
}

async function collectSegmentShots(pageUrl, deps, log) {
  const d = deps && typeof deps === 'object' ? deps : {}
  // 依赖可注入；未注入时懒加载 core/page-shot 与 core/browsers（与主进程直接组件解耦）
  let pageShot = d.pageShot || null
  if (!pageShot) {
    try { pageShot = require('./page-shot') } catch { pageShot = null }
  }
  if (!pageShot || typeof pageShot.captureSegments !== 'function') {
    log('[web-ask] 分段截图跳过：没有可用的浏览器调试端口')
    return []
  }
  let ports = []
  try {
    if (typeof d.listBrowsers === 'function') ports = await d.listBrowsers()
    else {
      const bl = require('./browsers')
      ports = bl && typeof bl.listBrowsers === 'function' ? await bl.listBrowsers() : []
    }
  } catch { ports = [] }
  const arr = Array.isArray(ports)
    ? ports
    : (Array.isArray(ports && ports.browsers) ? ports.browsers : (ports && ports.port ? [ports] : []))
  const first = arr.length ? arr[0] : null
  const port = typeof first === 'object' && first ? Number(first.port) : Number(first)
  if (!port) {
    log('[web-ask] 分段截图跳过：没有可用的浏览器调试端口')
    return []
  }
  try {
    const opts = { port, tabUrl: pageUrl, url: pageUrl, maxSegments: 6 }
    if (d.pageShotDir) opts.outputDir = d.pageShotDir
    const res = await pageShot.captureSegments(opts)
    const urls = extractSegmentImageUrls(res)
    if (!urls.length) {
      log(`[web-ask] 分段式整页截图失败：${String((res && res.error) || '没有分段')}`)
      return []
    }
    log(`[web-ask] 分段式整页截图成功：${urls.length} 段（页高 ${(res && (res.pageHeight || res.height)) || '?'}px）`)
    return urls
  } catch (e) {
    log(`[web-ask] 分段式整页截图失败：${String(e && e.message ? e.message : e)}`)
    return []
  }
}

async function recognizeSegments(shotUrls, deps, log) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const parts = []
  if (!shotUrls || !shotUrls.length) return ''
  try {
    const recognize = typeof d.recognizeImage === 'function'
      ? d.recognizeImage
      : (img) => providers.recognizeImage(img, { fetch: d.fetch, readSettings: d.readSettings, resolveKey: d.resolveKey })
    for (let i = 0; i < shotUrls.length && i < 6; i++) {
      try {
        const r = await recognize(shotUrls[i])
        const dt = trimStr((r && (r.text || r.reply)) || '')
        if (dt) parts.push(`— 第 ${i + 1} 段 —\n${dt}`)
      } catch {}
    }
    if (parts.length) log(`[web-ask] 分段识图完成：${parts.length} 段有内容，共 ${parts.join('\n\n').length} 字`)
    else log('[web-ask] 分段识图完成：0 段有内容，共 0 字')
  } catch (e) {
    log(`[web-ask] 分段识图异常：${String(e && e.message ? e.message : e)}`)
  }
  return parts.join('\n\n')
}

// ---------- §3.15.4 / §3.15.5 完整性附注 ----------

function buildIntegrityNote(ck) {
  if (!ck || !ck.check) return ''
  const i2 = ck.integrity || {}
  const miss = Array.isArray(i2.missing) ? i2.missing.length : 0
  const orph = Array.isArray(i2.orphans) ? i2.orphans.length : 0
  if (ck.repaired && ck.repaired.added) return `（本次已补齐 ${ck.repaired.added} 篇日志索引）`
  if (i2.clean) return `（日志索引完整：${i2.total || 0} 篇）`
  return `（日志索引待处理：本地有 ${miss} 篇未进索引、索引里多出 ${orph} 条）`
}

// ---------- §3.11.2 web-ask 插件兜底 ----------

async function runWebAskPluginFallback(input, deps) {
  const p = input && typeof input === 'object' ? input : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const log = typeof p.log === 'function' ? p.log : (text) => { try { if (typeof d.log === 'function') d.log(text) } catch {} }
  let reply = String(p.reply === undefined || p.reply === null ? '' : p.reply)
  let appInjected = Boolean(p.appInjected)
  let extModelSearched = Boolean(p.modelSearched)
  let fallbackUsed = false
  let answered = false

  let smallTalkFb = false
  try { smallTalkFb = Boolean(chatFlowRef && typeof chatFlowRef.isSmallTalk === 'function' && chatFlowRef.isSmallTalk(p.question)) } catch {}
  if (!p.isSilentAsk && !extModelSearched && !appInjected && !p.pageCanAnswer && !smallTalkFb) {
    log('[web-ask] 模型未回传检索过程 → 启动插件兜底（keyless 多引擎）')
    const retrieveFn = typeof d.retrieve === 'function' ? d.retrieve : websearch.retrieve
    let fb = null
    try {
      fb = await retrieveFn(String(p.question || ''))
    } catch (e) {
      log(`[web-ask] 插件兜底异常 ${String(e && e.message ? e.message : e).slice(0, 120)}`)
    }
    if (fb && fb.ok) {
      appInjected = true
      fallbackUsed = true
      log(`[web-ask] 插件兜底成功 via=${fb.engine || fb.via || ''} tried=${JSON.stringify(fb.tried || [])}`)
      const pagePart = p.hasPageText ? `【当前网页正文】\n${String(p.pageText || '').slice(0, 6000)}\n\n` : ''
      const fbMsgs = [
        { role: 'system', content: THIRD_LEVEL_SYSTEM },
        {
          role: 'user',
          content: `${pagePart}【联网检索结果】\n${String(fb.context || '').slice(0, 8000)}\n\n【用户问题】\n${String(p.question || '')}`,
        },
      ]
      let ans = null
      try {
        ans = await d.chat({ messages: fbMsgs, maxTokens: 3000, coursePrompt: false, skipPersona: true, enableSearch: false, model: undefined })
        if (ans && typeof ans === 'object') {
          if (ans.ok === false) throw new Error(String(ans.error || ans.message || 'chat-failed'))
          if (ans.aborted === true) throw Object.assign(new Error('aborted'), { __sbUserAbort: true })
        }
        const t = stripTrailingAside(String(ans === undefined || ans === null ? '' : ans).trim())
        if (t.length >= 20) {
          reply = t
          answered = true
          log(`[web-ask] 插件兜底补答成功 ${t.length} 字`)
        }
      } catch (e) {
        const msg = String(e && e.message ? e.message : e)
        const signal = d.signal || p.signal || null
        const isAbort = Boolean((signal && signal.aborted) || (ans && ans.aborted === true) || msg === 'aborted' || msg === 'canceled' || (e && e.__sbUserAbort === true))
        if (isAbort) {
          log('[web-ask] 插件兜底补答被中止，不追加兜底附录')
          return { reply: stripTrailingAside(reply), appInjected: false, modelSearched: extModelSearched, fallbackUsed: false, answered: false, aborted: true }
        }
        log(`[web-ask] 插件兜底补答失败：${msg.slice(0, 100)}`)
      }
      if (!answered) {
        reply = `${stripTrailingAside(reply)}\n\n——\n【以下由应用联网检索】\n${String(fb.context || '')}\n\n（以上是应用实时检索到的结果，供核对。）`
      }
    } else if (fb) {
      log(`[web-ask] 插件兜底失败 tried=${JSON.stringify(fb.tried || [])}`)
    }
  }
  return { reply, appInjected, modelSearched: extModelSearched, fallbackUsed, answered }
}

// ---------- §3.15.2~§3.15.6 完整 handler ----------

function createWebAskHandler(deps) {
  const baseDeps = deps && typeof deps === 'object' ? deps : {}
  let lastAutoChatId = ''
  return async function webAskHandler(question, metaInput) {
    const d = baseDeps
    const meta = metaInput && typeof metaInput === 'object' ? { ...metaInput } : {}
    const logs = []
    const log = (text) => {
      logs.push(text)
      try { if (typeof d.log === 'function') d.log(text) } catch {}
    }
    const readSettings = () => {
      try {
        if (typeof d.readSettings === 'function') return d.readSettings() || {}
        const s = require('./settings')
        if (typeof s.readSettings === 'function') return s.readSettings() || {}
        if (typeof s.getAll === 'function') return s.getAll() || {}
      } catch {}
      return {}
    }
    const hasKeyFn = typeof d.hasKey === 'function' ? d.hasKey : (() => {
      try { return router.hasKey(readSettings()) } catch { return false }
    })
    const getActiveChat = typeof d.getActiveChat === 'function' ? d.getActiveChat : () => (d.activeChatId || '')
    meta.chatId = meta.chatId || getActiveChat()
    let webChatId = trimStr(meta.chatId)
    const q = String(question === undefined || question === null ? '' : question)
    const pageText = String(meta.pageText === undefined || meta.pageText === null ? '' : meta.pageText)
    const pageTitle = String(meta.pageTitle === undefined || meta.pageTitle === null ? '' : meta.pageTitle)
    const pageUrl = String(meta.pageUrl === undefined || meta.pageUrl === null ? '' : meta.pageUrl)
    const host = String(meta.host === undefined || meta.host === null ? '' : meta.host)
    const image = meta.image || null
    // 截图提问能力预检：主模型不支持视觉且未配置独立识图模型时，直接返回清晰配置引导，
    // 不调用非视觉模型（避免模型自称“并没有上传截图/没有收到截图”误导用户）。
    let visionCheck = null
    let visionBlocked = false
    let visionNotice = ''
    if (image) {
      try {
        visionCheck = providers.getVisionAvailability(readSettings(), {
          resolveKey: (s) => router.resolveKey(s && typeof s === 'object' ? s : readSettings()),
        })
        visionBlocked = Boolean(visionCheck && !visionCheck.ok)
        if (visionBlocked) visionNotice = providers.visionUnavailableNotice(visionCheck)
      } catch {
        visionCheck = null
        visionBlocked = false
      }
    }
    const pageBlocked = Boolean(meta.pageBlocked)
    const isSilentAsk = Boolean(meta.silent) || /请静默识别当前网页截图/.test(q)

    log(`[web-ask:page] 正文=${pageText.trim().length} 字 blocked=${pageBlocked} reason=${meta.blockReason || '-'} 标题=${pageTitle.slice(0, 40)} iframe=${JSON.stringify({})}`)

    // 无 Key 早退（带图也不触发识别）
    if (!hasKeyFn()) {
      return NO_KEY_REPLY
    }

    // 分段式整页截图（仅非静默、无图、抓取失败/页面被拦；静默与带图绝不触发）
    let segShots = []
    let segDesc = ''
    if (!image && !meta.silent && !isSilentAsk && (meta.captureFailed || pageBlocked)) {
      segShots = await collectSegmentShots(pageUrl, d, log)
      if (segShots.length) segDesc = await recognizeSegments(segShots, d, log)
    }

    const hasPageText = Boolean(pageText.trim()) && !pageBlocked
    const hits = hasPageText ? pageAnswerHits(pageText, q) : 0
    // 第一级：当前网页正文能否直接回答用户问题（问题关键词命中 ≥ 2）
    const pageDirect = hasPageText && hits >= 2

    // 第二级：页面正文不能直接回答时，才按问题关键词检索本机已转码课程日志；页面能答时不触发日志检索
    let logInfo
    if (pageDirect) {
      log('[web-ask:ctx] 第一级网页正文命中（hits=' + hits + '）→ 跳过本机日志检索与联网')
      logInfo = {
        logCtx: '【本机已转码的课程日志】\n（第一级当前网页正文已命中问题关键词，本轮不检索本机日志；请直接依据网页正文回答，不要提到日志、不要联网。）',
        logHitTitles: [],
        logTried: false,
        candidatesCount: 0,
        bodiesCount: 0,
      }
    } else {
      logInfo = buildWebAskLogCtx(q, { ...d, log })
    }
    const logCtx = logInfo.logCtx
    const logHitTitles = logInfo.logHitTitles
    const logDirect = logHitTitles.length > 0

    const stem = detectStemOnly(pageText)
    const qGrabNote = stem.stemOnly ? Q_GRAB_NOTE : ''
    // 页面正文能答 或 本机课程日志关键词命中 → 不联网；两者都未命中才允许应用端联网（并受闲聊/是否值得搜索闸门约束）
    const pageCanAnswer = pageDirect || logDirect
    const extNeedWeb = false // 应用前置检索关闭；保留开关语义

    const sys = buildWebAskSystem({
      question: q,
      pageText,
      pageTitle,
      pageUrl,
      host,
      pageBlocked,
      _hasPageText: hasPageText,
      pageAnswerHits: hits,
      pageDirect,
      logCtx,
      logHitTitles,
      segDesc,
      segCount: segShots.length,
      qGrabNote,
      extRetrieved: null,
      extRetrieveErr: '',
      hasImage: Boolean(image),
    })

    const messages = [{ role: 'system', content: sys }]
    let prior = null
    if (webChatId) {
      try {
        if (typeof d.getChat === 'function') prior = d.getChat(webChatId)
        else {
          const st = d.store || require('./store').store
          if (st && typeof st.getChat === 'function') prior = st.getChat(webChatId)
        }
      } catch {}
    }
    if (prior) {
      const turns = buildWebAskHistory(prior)
      if (turns.length) {
        for (const t of turns) messages.push(t)
        log(`[web-ask] 注入会话历史 ${turns.length} 轮`)
      }
    }
    messages.push(buildWebAskUserMessage(q, image))

    // 调用前完整性检查（第一级网页正文已能直接回答时不触发日志索引检查）
    let integrityNote = ''
    if (!pageDirect) {
      try {
        let tr = d.totalRefresh || null
        if (!tr) {
          try { tr = require('./total-refresh') } catch {}
        }
        if (tr && typeof tr.checkBeforeAsk === 'function') {
          const waSettings = readSettings()
          // v1.17.1：离线模式不调 AI 补摘要（不传 chat，仅检查完整性）
          const waOffline = String(waSettings && waSettings.aiMode || '') === 'offline'
          const ck = await tr.checkBeforeAsk({
            chat: waOffline ? undefined : (d.runtimeChat || d.chat),
            settings: waSettings,
            say: (stage, text) => log(`[web-ask:total] ${text}`),
          })
          integrityNote = buildIntegrityNote(ck)
        }
      } catch (e) {
        log(`[web-ask:total] 检查失败：${String(e && e.message ? e.message : e)}`)
      }
    }

    const webAskMaxTokens = image ? 16000 : 8000
    let smallTalkAsk = false
    try { smallTalkAsk = Boolean(chatFlowRef && typeof chatFlowRef.isSmallTalk === 'function' && chatFlowRef.isSmallTalk(q)) } catch {}
    let webWorthyAsk = true
    try { webWorthyAsk = !chatFlowRef || typeof chatFlowRef.isWebWorthyQuestion !== 'function' || chatFlowRef.isWebWorthyQuestion(q) } catch { webWorthyAsk = true }
    const enableSearchNow = !isSilentAsk && !pageCanAnswer && !smallTalkAsk && webWorthyAsk
    const state = { channel: 'web-ask' }
    const callChat = typeof d.chat === 'function'
      ? d.chat
      : (opts) => aiChat.runChat(opts, {
        fetch: d.fetch,
        readSettings,
        resolveKey: d.resolveKey,
        log: (t) => log(t),
        tokenStats: d.tokenStats,
        sleep: d.sleep,
        AbortSignal: d.AbortSignal,
      })

    let reply
    if (visionBlocked) {
      reply = visionNotice
      log(`[web-ask] 未配置可用的识图模型（reason=${(visionCheck && visionCheck.reason) || 'no-vision-model'}，当前模型=${(visionCheck && visionCheck.chatPrimary) || '-'}），已跳过模型调用并返回配置引导`)
    } else {
      try {
        log(`[web-ask] 开始调模型 图=${image ? '有' : '无'} maxTokens=${webAskMaxTokens}`)
        const t0 = Date.now()
        try {
          reply = await callChat({
            messages,
            ...(image ? { image } : {}),
            maxTokens: webAskMaxTokens,
            coursePrompt: false,
            enableSearch: enableSearchNow,
            model: undefined,
            enableThinking: false,
          })
          log(`[web-ask] 模型返回 ${Date.now() - t0}ms 字数 ${String(reply === undefined || reply === null ? '' : reply).length}`)
        } catch (e) {
          const em = String(e && e.message ? e.message : e)
          const thinkingOnly = /只输出了思考过程|token 预算被思考耗尽了|没有留下正文|没有返回任何内容/.test(em)
          if (!thinkingOnly) throw e
          log(`[web-ask] 思考耗尽正文为空，用 ${webAskMaxTokens * 2} tokens 重试一次`)
          reply = await callChat({
            messages,
            ...(image ? { image } : {}),
            maxTokens: webAskMaxTokens * 2,
            coursePrompt: false,
            enableSearch: enableSearchNow,
            model: undefined,
            enableThinking: false,
          })
        }
      } catch (e) {
        throw e
      }
    }

    reply = stripTrailingAside(String(reply === undefined || reply === null ? '' : reply))

    // 静默识别：不写回、不加附注、不联网、不证据检查
    if (isSilentAsk) {
      log(`[web-ask] 静默识别完成 ${reply.length} 字（未写回会话）src=${meta.silent ? 'flag' : 'text'}`)
      return reply
    }

    // 第104轮补充（用户反馈）：回答只给直接答案，不再在正文末尾追加「日志索引完整：N 篇 / 本轮参考日志：《…》」等无关信息

    let extModelSearched = false
    try {
      extModelSearched = typeof d.getLastSearchEvidence === 'function'
        ? Boolean(d.getLastSearchEvidence())
        : Boolean(aiChat.getLastSearchEvidence())
    } catch {}
    let appInjected = false

    if (!isSilentAsk && !visionBlocked && !image && !extModelSearched && !appInjected && !pageCanAnswer) {
      const fbRes = await runWebAskPluginFallback({
        question: q,
        pageText,
        hasPageText,
        reply,
        modelSearched: extModelSearched,
        appInjected,
        pageCanAnswer,
        isSilentAsk,
        log,
      }, { ...d, retrieve: d.retrieve || websearch.retrieve, chat: callChat, log })
      reply = fbRes.reply
      appInjected = fbRes.appInjected
    }

    const evidenced = Boolean(appInjected || extModelSearched)
    if (claimsWeb(reply) && !evidenced) {
      reply += `\n\n${WEB_ASK_NO_EVIDENCE_WARNING}`
      log('[web-ask] 警告：声称联网但无检索证据 → 已追加核对提示')
    }

    // 写回会话（在所有 reply 加工之后）
    // 第112轮：应用里还没有打开/创建任何会话时（例如刚启动停在「新对话」空页），自动新建一个会话写回，
    // 避免扩展端答疑只在网页面板里出现、应用内「还没有对话」完全看不到记录。
    try {
      const store = d.store || require('./store').store
      let targetChatId = webChatId
      if (targetChatId && store && typeof store.getChat === 'function') {
        try { if (!store.getChat(targetChatId)) targetChatId = '' } catch { targetChatId = '' }
      }
      if (!targetChatId && lastAutoChatId && store && typeof store.getChat === 'function') {
        try { if (store.getChat(lastAutoChatId)) targetChatId = lastAutoChatId } catch {}
      }
      if (!targetChatId && store && typeof store.createChat === 'function') {
        try {
          const created = store.createChat({ title: '网页答疑' })
          targetChatId = created && created.id ? String(created.id) : ''
          if (targetChatId) {
            lastAutoChatId = targetChatId
            log(`[web-ask] 应用内没有当前会话，已自动新建会话 ${targetChatId} 写回答疑`)
          }
        } catch (e) {
          log(`[web-ask] 自动新建会话失败：${String(e && e.message ? e.message : e)}`)
        }
      }
      if (targetChatId) {
        const now = Date.now()
        if (store && typeof store.appendMessage === 'function') {
          store.appendMessage({
            id: targetChatId,
            message: {
              role: 'user',
              content: String(q || '（截图提问）'),
              at: now,
              fromWeb: true,
              webUrl: pageUrl,
              webTitle: pageTitle,
            },
          })
          store.appendMessage({
            id: targetChatId,
            message: {
              role: 'assistant',
              content: String(reply || ''),
              at: now + 1,
              context: [{ kind: 'web', url: pageUrl, host, title: pageTitle }],
            },
          })
        }
        if (typeof d.sendExternalAppend === 'function') d.sendExternalAppend(targetChatId)
        else if (d.win && d.win.webContents && typeof d.win.webContents.send === 'function') {
          d.win.webContents.send('chats:externalAppend', { chatId: targetChatId })
        }
      }
    } catch (e) {
      log(`[web-ask] 写回会话失败：${String(e && e.message ? e.message : e)}`)
    }

    return {
      reply,
      webSearch: Boolean(appInjected || extModelSearched),
      searchEvidenced: Boolean(evidenced),
    }
  }
}

module.exports = {
  ASK_PURPOSE_REPLY,
  NO_KEY_REPLY,
  WEB_ASK_NO_EVIDENCE_WARNING,
  THIRD_LEVEL_SYSTEM,
  Q_GRAB_NOTE,
  dispatchWebAskRequest,
  pageAnswerHits,
  detectStemOnly,
  isQuotable,
  buildWebAskHistory,
  buildWebAskUserMessage,
  buildWebAskLogCtx,
  buildWebAskSystem,
  buildIntegrityNote,
  collectSegmentShots,
  recognizeSegments,
  runWebAskPluginFallback,
  createWebAskHandler,
  claimsWeb,
}
