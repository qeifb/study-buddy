'use strict'

// B15 AI 接入 · 041 · ai:chat 纯逻辑分支（§3.8 中不依赖 core/ai.js 真实实现的部分）
// 不碰 core/ai.js / ipc/chat.js：提供可独立自测的判定、提示词组装、来源构造与回复清洗。
// core/ai.js 落地真实 chat() 后，可直接 require 本模块接入 ai:chat 主链。

// ---------- §3.8.3 / §3.8.5 输入与判定 ----------

const NO_TEXT_RE = /没有文字|无文字|未发现文字|不含文字|no text|there is no text|图片中没有/i
const ASK_PAGE_RE = /(页面|网页|这页|此页|当前页|本页).{0,6}(内容|什么|写|讲|是)|页面什么内容|网页上?(有|写)/
const HAS_URL_RE = /https?:\/\/[^\s\u4e00-\u9fa5]/i

function normalizeImage(image) {
  return typeof image === 'string' && image.length > 100 ? image : ''
}

function getUsableOcrText(ocr) {
  if (!ocr || typeof ocr !== 'object') return ''
  if (!ocr.ok) return ''
  const text = String(ocr.text || '').trim()
  if (!text || text.length < 10) return ''
  if (NO_TEXT_RE.test(text)) return ''
  return text
}

function isOcrUsable(ocr) {
  return Boolean(getUsableOcrText(ocr))
}

function lastUserContent(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i]
    if (m && m.role === 'user') {
      if (typeof m.content === 'string') return m.content
      return m.content === undefined || m.content === null ? '' : String(m.content)
    }
  }
  return ''
}

function detectAskPage(userQuestion, image) {
  return !image && ASK_PAGE_RE.test(String(userQuestion || ''))
}

function hasUrl(q) {
  return HAS_URL_RE.test(String(q || ''))
}

// ---------- 闲聊 / 身份 / 能力询问保护（普通问候不走联网检索） ----------

const SMALL_TALK_PHRASES = new Set([
  '你好', '您好', '你好呀', '你好啊', '你好哦', '你好哈', '你好哇', '同学你好', '老师你好',
  '嗨', '嗨嗨', '哈喽', '哈啰', '哈罗', 'hi', 'hii', 'hello', 'helo', 'hey', 'heyy',
  '在吗', '在不在', '在嘛', '在么', '在吗在吗',
  '早上好', '早安', '早', '上午好', '中午好', '下午好', '晚上好', '晚安', 'good morning', 'good afternoon', 'good evening', 'good night',
  '谢谢', '谢谢你', '谢谢您', '多谢', '多谢了', '感谢', '感谢你', '非常感谢', '谢啦', '谢了', 'thanks', 'thank you', 'thx', 'ty',
  '好的', '好', '好呀', '好嘞', '好吧', '好滴', '嗯', '嗯嗯', '嗯呢', '哦', '哦哦', '噢', 'ok', 'okay', 'okey', '行', '可以', '收到', '明白', '明白了', '知道了', '懂了',
  '再见', '拜拜', '拜拜了', 'bye', 'byebye', 'see you', '回头见', '下次见',
  '哈哈', '哈哈哈', '哈哈哈哈', '嘿嘿', '嘻嘻', 'hhh', 'hh',
])

const SELF_ASK_RES = [
  /^(你|您)(是|叫|叫做)(谁|什么|啥|哪位|什么人|什么的)(呀|啊|呢|吧|嘛)?$/,
  /^(你|您)(是|是干嘛的|是干什么的|是做什么的|是干啥的|是做什么工作)(呀|啊|呢)?$/,
  /^(你|您)(叫|名字叫)?什么名字(呀|啊|呢)?$/,
  /^(你|您)(的)?名字(是)?什么(呀|啊|呢)?$/,
  /^(请)?(介绍|介绍下|介绍一下|说说|讲一下|讲讲|说说看)(你|你自己|一下你自己|下你自己)(自己)?(吧|呀|呗|啊)?$/,
  /^(自我介绍)(一下)?(吧|呀|呗|啊)?$/,
  /^(你|您)(能|会|可以|都|能够|可)(做|干|帮|干点|做点|帮我|帮上忙|提供|支持)?(什么|啥|哪些|些什么|什么事|点什么)(事|事情|东东|功能|呀|啊|呢|吧)?$/,
  /^(你|您)(能|会|可以|都)(帮我)?(做|干|帮)啥(呀|啊|呢)?$/,
  // 「你能帮我干什么 / 你能帮我做哪些事 / 你会些什么 / 你能为我提供什么帮助」等能力询问
  /^(那|那么)?(你|您)(都|还)?(能|会|可以|能够|可)(帮我|帮我们|帮我一下|为我们|为我们做|为我|给我|帮)?(做|干|弄|提供|支持)?(点|些)?(什么|啥|哪些|些什么|什么事|点什么|啥事|多少事)?(事|事情|东东|东西|功能|帮助|活儿|活|工作)?$/,
  /^(你|您)(最)?(擅长|精通)(做|干)?(些)?(什么|啥|哪些)(事|事情|方面|领域)?$/,
  /^(那|那么)?(你|您)(都)?(会|懂|擅长)(些)?(什么|啥|哪些)(事|事情|东西|本领|技能)?$/,
  /^(你|您)(有什么|有啥|有哪些|有哪样)(功能|作用|本领|能力|用处|用)(呀|啊|呢)?$/,
  /^(你|您)(的)?(功能|作用|能力|本领)(是什么|有哪些|呢)?$/,
  /^(怎么|怎样|如何)(用|使用|用你|使用你|操作你)(呀|啊|呢)?$/,
  /^(我)?(该|应该)?怎么(用|使用)你(呀|啊|呢)?$/,
]

const SMALL_TALK_PUNCT_RE = /[\s\u3000~～!！?？.。,，、;；:：…·\-—_*=+'"“”‘’()（）\[\]【】<>《》|｜/\\]+/g
const SMALL_TALK_EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu
const SMALL_TALK_TAIL_PARTICLE_RE = /[呀啊呢吧嘛哦哈呐哇啦呗咯哟噢]+$/

function normalizeSmallTalkPart(raw) {
  let s = String(raw || '').replace(SMALL_TALK_EMOJI_RE, '').replace(SMALL_TALK_PUNCT_RE, '').trim().toLowerCase()
  for (let i = 0; i < 3; i++) s = s.replace(SMALL_TALK_TAIL_PARTICLE_RE, '')
  return s
}

function isSmallTalk(input) {
  const raw = String(input === undefined || input === null ? '' : input)
  if (!raw.trim()) return false
  const parts = raw.split(/[，,。.；;！!？?\n\r、]+/).map((x) => x.trim()).filter(Boolean)
  if (!parts.length) return false
  let any = false
  for (const part of parts) {
    const compact = normalizeSmallTalkPart(part)
    if (!compact) continue // 纯表情/纯标点片段：不影响整体判定
    const stripped = part.replace(SMALL_TALK_EMOJI_RE, '').replace(/[\s\u3000]+/g, ' ').trim().toLowerCase()
    const compactNoSpace = compact.replace(/\s+/g, '')
    const plain = stripped.replace(/[\s\u3000~～!！?？.。,，、;；:：…·\-—_*]/g, '').trim().toLowerCase()
    const isPhrase = SMALL_TALK_PHRASES.has(compact) || SMALL_TALK_PHRASES.has(compactNoSpace) || SMALL_TALK_PHRASES.has(plain) ||
      // 重复问候「你好你好」「hi hi」
      (compactNoSpace.length >= 2 && compactNoSpace.length <= 8 && /^(你好|您好|hi|hello|嗨|哈喽|谢谢|在吗)+$/.test(compactNoSpace))
    if (isPhrase) { any = true; continue }
    // 复合问候（「你好」「在吗」）后跟称谓
    if (/^(你好|您好|嗨|哈喽|hi|hello|在吗|在不在)(同学|老师|朋友|小伙伴|小助手|学伴|有人吗)$/.test(compactNoSpace)) { any = true; continue }
    if (SELF_ASK_RES.some((re) => re.test(compactNoSpace))) { any = true; continue }
    return false
  }
  return any
}

// 有效信息需求：非空（去除标点/表情/空白后仍有内容）且不是闲聊/身份/能力询问
function isInformationQuestion(input) {
  const raw = String(input === undefined || input === null ? '' : input)
  if (!raw.trim()) return false
  if (isSmallTalk(raw)) return false
  const bare = raw.replace(SMALL_TALK_EMOJI_RE, '').replace(/[\s\u3000~～!！?？.。,，、;；:：…·\-—_*=+'"“”‘’()（）\[\]【】<>《》|｜/\\]+/g, '')
  if (!bare) return false
  const compact = normalizeSmallTalkPart(raw)
  if (!compact) return false
  if (SMALL_TALK_PHRASES.has(compact)) return false
  return true
}

// 联网检索前的“值得搜吗”自检：只对确实需要实时/外部事实的问题联网，闲聊、观点评价、写作任务、常识题不瞎搜
const WEB_EXPLICIT_SEARCH_RE = /(帮我|麻烦|请)?(搜一下|搜一搜|搜索一下|搜索|查一下|查一查|查查|联网查|联网搜|上网查|百度一下|谷歌一下|google\s*一下|bing\s*一下|必应一下)/i
const WEB_TIME_RE = /(今天|今日|现在|目前|当前|最新|最近|近期|本周|这周|本月|今年|去年|昨天|明天|实时|刚刚|刚才|20\d{2}\s*年|20\d{2}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}日)/
const WEB_TIME_WORDS_RE = /(新闻|消息|动态|情况|进展|价格|行情|天气|版本|更新|发布|最新|现在|今天|实时|目前)/
const WEB_STRONG_FACT_RE = /(是谁|是哪位|哪一位|叫什么名字|什么名字|哪一年|哪年|什么时候|何时|几号|几点|几月几日|哪里|哪儿|哪个国家|哪所|多少钱|价格|股价|汇率|天气|气温|比分|赛程|冠军|得主|获奖|诺贝尔|奥斯卡|票房|销量|排名|排行榜|市值|发布时间|发售|上市|最新版本|官网|电话|地址|邮编)/
const WEB_OPINION_RE = /(牛不牛逼|牛吗|nb吗|厉害吗|强不强|强吗|好玩吗|好看吗|好听吗|值得吗|值得买吗|怎么样|香吗|靠谱吗|行不行|好不好|难吗|简单吗|有意思吗|喜欢吗|你(觉得|认为|喜欢)|在你看来|值不值|坑不坑|雷不雷)/i
const WEB_TASK_RE = /^(帮我|请|麻烦)?(总结|概括|缩写|改写|润色|翻译|出题|批改|写一篇|写个|做个|解释一下|讲解|分析一下)/

function isExplicitSearchRequest(input) {
  return WEB_EXPLICIT_SEARCH_RE.test(String(input === undefined || input === null ? '' : input))
}

function isWebWorthyQuestion(input) {
  const raw = String(input === undefined || input === null ? '' : input).trim()
  if (!raw) return false
  if (isSmallTalk(raw)) return false
  if (/https?:\/\//i.test(raw)) return true
  if (isExplicitSearchRequest(raw)) return true
  if (WEB_STRONG_FACT_RE.test(raw)) return true
  const hasTime = WEB_TIME_RE.test(raw)
  if (hasTime && WEB_TIME_WORDS_RE.test(raw)) return true
  const bare = raw.replace(/[？?。！!，,、\s]/g, '')
  if (hasTime && /^(今天|今日|现在|当前|此刻)(是|的)?(几号|几点|星期几|周几|日期|时间|几月几日)?$/.test(bare)) return true
  if (WEB_OPINION_RE.test(raw)) return false
  if (WEB_TASK_RE.test(raw)) return false
  return false
}

// §3.8.7 wantWeb / namedMetaAsk
function decideWantWeb(input) {
  const p = input && typeof input === 'object' ? input : {}
  const qsHasUrl = Boolean(p.qsHasUrl)
  const namedMetaAsk = Boolean(p.named) && Boolean(p.metaAsk) && !qsHasUrl
  const smallTalk = isSmallTalk(p.question)
  const explicitSearch = isExplicitSearchRequest(p.question)
  const worthy = isWebWorthyQuestion(p.question)
  const infoNeed = !smallTalk && (explicitSearch || (worthy && (Boolean(p.noHit) || Boolean(p.weakHit))))
  const wantWeb = !p.hasImage && !p.pageCtx && !namedMetaAsk &&
    (qsHasUrl || infoNeed) &&
    (!p.askPage || qsHasUrl || explicitSearch)
  return { namedMetaAsk, wantWeb, smallTalk, webWorthy: worthy, explicitSearch }
}

// §3.8.9 终态 noWebReason
function decideNoWebReason(input) {
  const p = input && typeof input === 'object' ? input : {}
  if (p.webSearch) return ''
  if (p.img) return 'image'
  if (p.pageCtx) return 'page'
  if (p.askPage) return 'askpage'
  return ''
}

// ---------- §3.8.5 / §3.8.7 系统提示词组装 ----------

function buildPageSystem(pageCtx) {
  const p = pageCtx && typeof pageCtx === 'object' ? pageCtx : {}
  return `【当前网页正文】（这是用户此刻正在看的网页，标题：${p.title || '(无标题)'}，地址：${p.url || ''}）\n\n${p.text || ''}\n\n【说明】上面是用户此刻正在看的网页正文，是本次回答的主要参考资料。正文里没有写到的，可以如实说明「这个页面上没有」；若用你自己的知识补充，自然说明即可。不要提课程日志。`
}

function buildPageNoTextSystem(reason) {
  const why = reason === 'no-browser-port'
    ? '浏览器没有开启调试端口（应用连不上浏览器，读不到页面文字）。'
    : '页面正文读取失败（可能是浏览器内部页，或页面还没加载完）。'
  return `【本轮没有取到当前网页的正文】\n原因：${why}\n【要求】如实告诉学生：这次没读到页面内容；请他①把页面上的文字直接贴过来，或②在浏览器里打开调试端口后重试。**不要**假装看到了页面，也不要说「这节没有日志」当作回答。`
}

function buildNoLogNote(ctx) {
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  if (c.weakHit && Array.isArray(c.picked) && c.picked.length) {
    const title = (c.picked[0] && c.picked[0].title) || ''
    return `【说明】上面附带了学生选定的《${title}》正文，可以作为参考；如果它与这个问题关系不大，不必硬从里面凑答案——可以结合下面的联网检索结果或你自己的知识来回答，并说明依据。\n`
  }
  const first = c.allCount ? '本机日志里没有检索到与这个问题直接相关的正文。\n' : '本机目前还没有保存任何日志正文。\n'
  return `【说明】${first}如果问题与课程内容无关，直接按你的知识回答即可。\n`
}

function buildUrlRetrievedSystem(input) {
  const p = input && typeof input === 'object' ? input : {}
  const retrieved = p.retrieved && typeof p.retrieved === 'object' ? p.retrieved : {}
  const ctx = p.ctx && typeof p.ctx === 'object' ? p.ctx : {}
  const weak = p.weakHit !== undefined ? Boolean(p.weakHit) : Boolean(ctx.weakHit)
  const weakNote = weak
    ? '【说明】学生选定的那篇日志与这个问题关系可能不大；下面的联网检索结果可以作为补充依据，也可以结合你自己的知识作答。\n如果希望以后主要按某一篇日志作答，可以在日志栏选定对应日志（默认「自动选择」会检索全部日志）。\n\n'
    : ''
  const urlNote = '【说明】本次以用户给出的网址抓取到的网页内容为主要参考资料。\n'
  const isUrl = retrieved.via === 'url'
  const head = weakNote +
    (isUrl ? '' : `${String(ctx.text || '')}\n\n`) +
    (isUrl ? urlNote : buildNoLogNote(ctx)) +
    '\n'
  const tail = '\n\n【说明】上面是从网络实时检索到的内容，可以作为回答依据，但回答前先自检：\n- 这些检索结果和用户原问题真的相关吗？不相关就忽略它们，直接说「没查到可靠信息」，再用自己的话回答，不要把无关结果硬套到问题上。\n- 涉及人名、日期、数字等具体事实时，以检索结果为准，不要编造检索结果里没有的内容；\n- 能用自己的话简洁总结就用自己的话，不要大段照抄检索结果；检索结果没有覆盖的地方，可以如实告知并给出你的理解。\n'
  return `${head}${String(retrieved.context || '')}${tail}`
}

function buildWebSearchSystem(input) {
  const p = input && typeof input === 'object' ? input : {}
  const ctxText = p.ctxText !== undefined ? p.ctxText : (p.ctx && p.ctx.text)
  return `${String(ctxText || '')}\n\n${buildNoLogNote(p.ctx)}【说明】系统已为你开启联网增强（enable_search），请根据实际需要决定是否检索。\n1. **不要**假装日志里有这些内容，也不要说「你还没选日志 / 请先选课」。\n2. 检索前先问自己：这个问题真的需要实时/外部信息吗？只是闲聊、观点评价、常识或能凭已有知识说明的，直接用你自己的话简洁回答，不要为了搜索而搜索。\n3. 如果这次确实检索到了内容，先判断检索结果与用户原问题是否相关：相关才用检索结果回答，并注明「以下来自联网搜索」；不相关就明确说「没查到可靠信息」，再用自己的话回答，不要把无关结果硬套到问题上。\n4. 如果这次没能真正联网检索到内容，如实说明即可，不要编造带「以下来自联网搜索」字样的内容冒充搜索结果；你仍然可以用自己已有的知识回答，只要说清楚这是你的知识而不是检索结果。\n5. 回答要始终紧扣用户的原问题；能用自己的话总结就用自己的话，不要大段照抄检索结果或跑题。`
}

// ---------- §3.8.8 追加提示词 ----------

function buildRoundNote(plain) {
  const len = Array.isArray(plain) ? plain.length : Number(plain) || 0
  if (len <= 1) return ''
  return '\n\n【本轮任务以最后一条用户消息为准】\n· 上面的对话历史可能来自**已经结束的旧话题**，它只用来承接上下文，不代表这一轮问的还是那个话题。\n· 如果最后一条用户消息换了话题（例如「这节日志讲了什么」「给我生成一份观后感」），就必须按新话题回答，不要继续回答旧话题，也不要把旧话题的结论拿来顶替新问题。\n· 不要因为历史里出现过某个词，就假定这一轮还在问那个词。\n· **历史里你自己之前的回答可能是错的**，尤其是「这一节没有提到…」「这节课的转写里没有讲…」这类拒答。\n  如果本轮提供的【课程正文】里确实有内容，就必须**推翻那句旧结论**、重新按正文回答，不要因为历史里你曾经这样说过，就再重复一遍同样的拒绝。'
}

function buildPrevRoundNote(plain) {
  const list = Array.isArray(plain) ? plain : []
  let lastUserIdx = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx <= 0) return ''
  let prevIdx = -1
  for (let i = lastUserIdx - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'user') {
      prevIdx = i
      break
    }
  }
  if (prevIdx < 0) return ''
  const pq = String((list[prevIdx] && list[prevIdx].content) || '').trim().slice(0, 200)
  if (!pq) return ''
  const pa = list
    .slice(prevIdx + 1, lastUserIdx)
    .filter((m) => m && m.role === 'assistant')
    .map((m) => String(m.content || ''))
    .join('\n')
    .trim()
    .slice(0, 200)
  return `\n\n【上一轮对话（紧挨着本轮之前的那一次）】\n· 上一轮的提问：${pq}\n${pa ? `· 你上一轮的回答开头：${pa}\n` : ''}· 如果本轮这句话是**没有具体内容的指令**（例如「回答我」「继续说」「按这个来」「就这个」「再详细点」），它的意思就是**延续上一轮那一件事**，请接着那个任务继续做，**不要**退回到更早的话题。`
}

function defaultPickPassages(transcript, query, limit) {
  const lim = Number(limit) > 0 ? Number(limit) : 14
  const q = String(query || '')
  const kw = []
  const seen = new Set()
  for (const w of (q.match(/[A-Za-z0-9_]{2,}/g) || [])) {
    const x = w.toLowerCase()
    if (!seen.has(x)) { seen.add(x); kw.push(x) }
  }
  for (const ch of q.split(/[^\u4e00-\u9fff]+/).filter(Boolean)) {
    for (let i = 0; i + 2 <= ch.length; i++) {
      const w = ch.slice(i, i + 2)
      if (!seen.has(w)) { seen.add(w); kw.push(w) }
    }
  }
  const out = []
  for (const line of String(transcript || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const low = line.toLowerCase()
    if (kw.some((w) => low.includes(w))) {
      out.push(line.trim())
      if (out.length >= lim) break
    }
  }
  return out
}

function buildPassageNote(input) {
  const p = input && typeof input === 'object' ? input : {}
  const log = (text) => {
    try { if (typeof p.log === 'function') p.log(text) } catch {}
  }
  const ocrText = String(p.ocrText || '')
  const picked = Array.isArray(p.picked) ? p.picked : []
  if (!ocrText || !picked.length) return ''
  try {
    const stem = ocrText
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && !/^[A-Da-d][\s.)）]/.test(s))
      .join('\n')
    if (typeof p.readLog !== 'function') return ''
    const lg = p.readLog(picked[0].file)
    if (!lg) return ''
    const pick = typeof p.pickPassages === 'function' ? p.pickPassages : defaultPickPassages
    const seg = pick(String(lg.transcript || ''), stem || ocrText, 14)
    if (Array.isArray(seg) && seg.length) {
      log(`[ai:passages] 命中 ${seg.length} 段`)
      return `\n\n【按题目关键词在本课正文里命中的原文片段（按原文顺序，最相关的都在里面）】\n${seg.join('\n')}\n\n（引用课程内容时以这些片段为准；正文未涉及的可结合自己的知识作答并说明。）`
    }
    log('[ai:passages] 没有命中片段')
    return ''
  } catch (e) {
    log(`[ai:passages] 出错：${String(e && e.message ? e.message : e)}`)
    return ''
  }
}

function buildImageNote(input) {
  const p = input && typeof input === 'object' ? input : {}
  const img = p.img
  const ocrText = p.ocrText
  if (img && ocrText) {
    return '\n\n【关于这张图片】学生发来一张图，上面那段文字是从图里逐字抄下来的（可能是测验题、课件、板书）。请优先参考【课程正文】和这段抄下来的文字作答（它们是你的主要参考资料；正文未涉及的可结合自己的知识补充并说明）；抄写可能有错别字，遇到明显对不上的词按读音/字形找正文里的同类词。如果图里是题目，先写题号和答案（字母后面建议补上选项原文），再简要说明理由；不要标时间戳。'
  }
  if (img && !ocrText) {
    return '\n\n【关于这张图片】学生随问题发来一张图。请结合图片内容回答。如果图和本课日志无关，就直接就图分析，不要硬扯课程内容。如果图里是题目（选择题/判断题），请把每道题的正确答案和理由都告诉他。不要输出「[无时间戳]」这类占位标记，也不要硬加时间戳。'
  }
  return ''
}

// ---------- §3.8.7 / §3.8.9 来源 ----------

function pickedToSources(picked, named) {
  const list = Array.isArray(picked) ? picked : []
  const auto = !named
  return list.map((p) => ({
    title: p.title,
    chapterId: p.chapterId,
    file: p.file,
    duration: p.duration,
    kind: p.kind || 'course',
    course: p.course || '',
    segments: p.segments || 0,
    auto,
  }))
}

function buildEarlySources(input) {
  const p = input && typeof input === 'object' ? input : {}
  if (p.pageCtx) {
    const pc = p.pageCtx
    return [{ kind: 'web', url: pc.url || '', host: pc.host || '', title: pc.title || '' }]
  }
  const ctx = p.ctx && typeof p.ctx === 'object' ? p.ctx : {}
  return pickedToSources(ctx.picked || [], Boolean(ctx.named))
}

function buildWebContextSources(pageCtx, ctx) {
  if (pageCtx) {
    const pc = pageCtx
    return [{
      kind: 'web',
      url: String(pc.url || ''),
      host: String(pc.host || ''),
      title: String(pc.title || ''),
      auto: false,
    }]
  }
  const c = ctx && typeof ctx === 'object' ? ctx : {}
  return pickedToSources(c.picked || [], Boolean(c.named))
}

// ---------- §3.8.9 失败/中止分支判定 ----------

function classifyChatFailure(input) {
  const p = input && typeof input === 'object' ? input : {}
  const em = String(p.message !== undefined ? p.message : p.error !== undefined ? p.error : '')
  const isTimeout = /due to timeout|请求超时|timed?\s*out/i.test(em)
  const isAbort = !isTimeout && (Boolean(p.signalAborted) || /aborted|AbortError|The user aborted/i.test(em))
  if (isAbort) {
    return { kind: 'abort', isTimeout: false, isAbort: true, message: em }
  }
  if (p.webSearch) {
    const isTagOnly = /只返回了联网搜索过程|检索标签/.test(em)
    const reply = isTagOnly
      ? '本机日志里没有相关内容，这次联网搜索也没来得及给出答案正文（模型只跑了检索）。\n\n可以把问题问得更具体一些（例如指明题号、关键词或人名）再试一次。'
      : `本机日志里没有相关内容，联网搜索这一步也失败了：${em.slice(0, 200)}`
    return {
      kind: 'web-failed',
      isTimeout,
      isAbort: false,
      isTagOnly,
      reply,
      webSearch: true,
      degraded: false,
      degradeReason: isTagOnly ? 'search-tag-only' : 'search-failed',
      message: em,
    }
  }
  return {
    kind: 'call-failed',
    isTimeout,
    isAbort: false,
    degraded: true,
    degradeReason: em.slice(0, 200),
    message: em,
  }
}

// ---------- §3.8.9 回复清洗：stripTs / fixTimestamps / stripTrailingAside ----------

function stripTs(input) {
  let s = String(input === undefined || input === null ? '' : input)
  // 1) 括号/方括号/【】形态时间戳（含区间），连同前导空格/制表一起删
  s = s.replace(/[ \t]*[（(\[［【]\s*\d{1,3}:\d{2}(?::\d{2})?(?:\s*[-–—~～至]\s*\d{1,3}:\d{2}(?::\d{2})?)?\s*[)）\]］】]/g, '')
  // 2) （含 01:02 / 02:03 …）列表
  s = s.replace(/[（(][^）)]*含[^）)]*\d{1,3}:\d{2}[^）)]*[）)]/g, '')
  // 3) 逐行清理
  s = s
    .split('\n')
    .map((line) => {
      let l = line.replace(/^[ \t]+|[ \t]+$/g, '')
      l = l.replace(/^-[ \t]+(?=\S)/, '')
      l = l.replace(/[ \t]{2,}/g, ' ')
      l = l.replace(/[ \t]+([，。；、！？])/g, '$1')
      return l
    })
    .join('\n')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s
}

function fixTimestamps(text, logText, deps) {
  const src = String(text === undefined || text === null ? '' : text)
  const real = new Set()
  for (const line of String(logText === undefined || logText === null ? '' : logText).split(/\r?\n/)) {
    const m = line.match(/^\[(\d{1,3}):(\d{2})\]/)
    if (m) real.add(Number(m[1]) * 60 + Number(m[2]))
  }
  if (!real.size || !src) return src
  const sorted = Array.from(real).sort((a, b) => a - b)
  const fmt = (sec) => `[${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}]`
  const snap = (sec) => {
    if (real.has(sec)) return sec
    let best = null
    let bestDiff = Infinity
    for (const r of sorted) {
      const diff = Math.abs(r - sec)
      if (diff < bestDiff) {
        bestDiff = diff
        best = r
      }
    }
    return best !== null && bestDiff <= 5 ? best : null
  }
  let fixed = 0
  let dropped = 0
  const re = /[[［【(（]\s*(\d{1,3}):(\d{2})(?:\s*[-–—~～至]\s*(\d{1,3}):(\d{2}))?\s*[\]］】)）]/g
  const outLines = []
  for (const line of src.split('\n')) {
    let had = false
    let newLine = line.replace(re, (...args) => {
      had = true
      const full = args[0]
      const s1 = Number(args[1]) * 60 + Number(args[2])
      const hasRange = args[3] !== undefined && args[4] !== undefined
      const s2 = hasRange ? Number(args[3]) * 60 + Number(args[4]) : null
      const candidates = s2 !== null ? [s1, s2] : [s1]
      for (const c of candidates) {
        const snapped = snap(c)
        if (snapped !== null) {
          if (!hasRange && snapped === s1) return full
          if (snapped !== c) fixed++
          return fmt(snapped)
        }
      }
      dropped++
      return ''
    })
    if (!had) {
      outLines.push(line)
      continue
    }
    newLine = newLine.replace(/(\[\d{1,3}:\d{2}\])(?:\s*\[\d{1,3}:\d{2}\])+/g, '$1')
    const leftover = newLine
      .replace(/\[\d{1,3}:\d{2}\]/g, '')
      .replace(/[\s，。；、！？,.;!?\-–—~～:：()（）\[\]【】［］]/g, '')
    if (!leftover) continue
    outLines.push(newLine)
  }
  const result = outLines.join('\n')
  try {
    if (deps && typeof deps.log === 'function') {
      deps.log(`[ts-check] 时间戳校验：修正 ${fixed} 处，删除 ${dropped} 处无出处标记（注：上屏前仍会统一删除全部时间戳）`)
    }
  } catch {}
  return result
}

const ASIDE_TRIGGER_RE = /顺带说明|顺带说一句|转写说明|本条答案依据应用代为联网检索|以上是应用实时检索到的真实结果|以下由应用代为联网检索|需要你自己核对/
const ASIDE_TITLE_RE = /^(?:#{1,6}\s*)?(?:\*\*|__)?(?:顺带说明|顺带说一句|转写说明|补充说明|说明|备注|订正|更正|校对|供你核对)/
const ASIDE_LIST_RE = /^[-*]\s*(?:\*\*|__)?(?:顺带说明|顺带说一句|转写说明|补充说明|说明|备注|订正|更正|校对|供你核对)/
const ASIDE_CORRECTION_RE = /应为|应是|更像是|识别误差|转写误差|可能有误|供你核对|把.{0,12}听错|听错/
const FOOTNOTE_PROTECTED_RE = /^(?:（本条答案依据应用代为联网检索|（以上是应用实时检索到的真实结果|【以下由应用代为联网检索|⚠️\s*需要你自己核对|——\s*(?:\n|\r\n)?\s*(?:【以下由应用代为联网检索|⚠️\s*需要你自己核对))/

function isProtectedBlock(block) {
  return FOOTNOTE_PROTECTED_RE.test(String(block || '').trim())
}

function isAsideBlock(block) {
  const t = String(block || '').trim()
  if (!t) return false
  if (ASIDE_TRIGGER_RE.test(t)) return true
  if (ASIDE_TITLE_RE.test(t)) return true
  if (ASIDE_LIST_RE.test(t)) return true
  if (t.length < 400 && ASIDE_CORRECTION_RE.test(t) && /^[-*#（(【]/.test(t)) return true
  return false
}

function stripTrailingAside(input) {
  const original = String(input === undefined || input === null ? '' : input)
  if (!ASIDE_TRIGGER_RE.test(original)) return original

  // 屏蔽代码围栏，保证围栏内文本不被当作附注删除
  const fences = []
  const masked = original.replace(/```[\s\S]*?```/g, (m) => {
    fences.push(m)
    return `\u0000FENCE${fences.length - 1}\u0000`
  })

  const blocks = masked.split(/\n\s*\n/)
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (isProtectedBlock(b)) continue
    if (isAsideBlock(b)) {
      blocks.splice(i, 1)
      continue
    }
    break
  }
  let result = blocks.join('\n\n')
  if (result.trim()) {
    result = result.replace(/\n{3,}/g, '\n\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  }
  if (!result || !result.trim()) return original
  for (let i = 0; i < fences.length; i++) {
    result = result.split(`\u0000FENCE${i}\u0000`).join(fences[i])
  }
  return result
}

function cleanFinalReply(reply, logTexts, deps) {
  const text = String(reply === undefined || reply === null ? '' : reply)
  const logs = Array.isArray(logTexts) ? logTexts.join('\n') : String(logTexts || '')
  const fixed = logs ? fixTimestamps(text, logs, deps) : text
  const stripped = stripTs(fixed)
  return stripTrailingAside(stripped)
}

module.exports = {
  NO_TEXT_RE,
  ASK_PAGE_RE,
  HAS_URL_RE,
  normalizeImage,
  getUsableOcrText,
  isOcrUsable,
  lastUserContent,
  detectAskPage,
  hasUrl,
  isSmallTalk,
  isInformationQuestion,
  isWebWorthyQuestion,
  isExplicitSearchRequest,
  decideWantWeb,
  decideNoWebReason,
  buildPageSystem,
  buildPageNoTextSystem,
  buildNoLogNote,
  buildUrlRetrievedSystem,
  buildWebSearchSystem,
  buildRoundNote,
  buildPrevRoundNote,
  defaultPickPassages,
  buildPassageNote,
  buildImageNote,
  pickedToSources,
  buildEarlySources,
  buildWebContextSources,
  classifyChatFailure,
  stripTs,
  fixTimestamps,
  stripTrailingAside,
  cleanFinalReply,
}
