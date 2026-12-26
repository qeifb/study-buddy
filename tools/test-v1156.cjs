'use strict'
// 第103轮 v1.15.5 静态 + 后端回归测试（九节中的可脱离 Electron 验证部分）：
// §1 单模型形态（无通用/高级切换、纯文本可保存、旧高级配置迁移、路由/校验/缓存/识图提示）
// §2 配置系统环境可选入口与自动收起、全部就绪按钮文案
// §3/§4 遮罩退场兜底、单删确认框唯一关闭逻辑
// §5 自测题折叠揭示与字号（静态/CSS 断言；真机断言见 test-v1156-e2e）
// §7 书籍检索统一口径（不提供下载，仅来源网址）
// §8 HTML flex:00 auto 修复/标签不换行 + PPTX 图表刻度/页脚
// §9 readSourceMaterial 日志解析 + 开工前预检硬拒绝 + 正控生成
// 用法：node tools/test-v1156.cjs
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
let pass = 0
let fail = 0
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name) }
  else { fail++; console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 500)) }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1156-'))
const HOME = path.join(TMP, 'home')
const DATA = path.join(HOME, 'data')
const LOGS = path.join(DATA, 'log')
const EXPORTS = path.join(DATA, 'exports')
fs.mkdirSync(LOGS, { recursive: true })
fs.mkdirSync(EXPORTS, { recursive: true })
process.env.STUDY_BUDDY_HOME = HOME
process.env.STUDY_BUDDY_TOOLS_DIR = path.join(TMP, 'tools')

const read = (p) => fs.readFileSync(path.join(APP, p), 'utf8')
const appjs = read('renderer/app.js')
const html = read('renderer/index.html')
const css = read('renderer/style.css')
const settingsSrc = read('core/settings.js')
const router = require(path.join(APP, 'core/router.js'))
const mreq = require(path.join(APP, 'core/model-requirements.js'))
const cacheCore = require(path.join(APP, 'core/cache.js'))
const providers = require(path.join(APP, 'core/providers.js'))
const expert = require(path.join(APP, 'core/expert.js'))
const pptx = require(path.join(APP, 'core/pptx.js'))
const settings = require(path.join(APP, 'core/settings.js'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

;(async () => {
/* ================= §1 单模型形态 ================= */
{
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(APP, 'package-lock.json'), 'utf8'))
  ok('版本：app/package.json 与 package-lock 同步为 1.15.6（第104轮升版）', pkg.version === '1.15.6' && lock.version === '1.15.6' && lock.packages[''].version === '1.15.6', { pkg: pkg.version, lock: lock.version })

  const bad = /btn-mode-advanced|model-pane-advanced|adv-col-ll|adv-col-vision|set-ll-|set-vs-|model-mode-switch|btn-mode-general/
  ok('§1 DOM：index.html 无通用/高级切换与高级分栏/六个高级输入', !bad.test(html))
  ok('§1 JS：app.js 无 setModelMode/getModelMode/fillAdvancedModels/readAdvancedModels/testAdvancedGroup 残留', !/function (setModelMode|getModelMode|fillAdvancedModels|readAdvancedModels|testAdvancedGroup)|testAdvancedGroup\(/.test(appjs) && !/model-pane-advanced|btn-mode-advanced/.test(appjs))
  ok('§1 保存：collectSettingsFromForm 不再写 modelMode / advModels', !/modelMode: getModelMode|advModels: readAdvancedModels/.test(appjs) && /effectiveChatModels\(sIn\)[\s\S]{0,300}String\(s\.model/.test(appjs))
  ok('§1 设置页：仅保留主模型 + 备用 2/3 + 查可用模型 + 连接测试', /id="set-model"/.test(html) && /id="set-model-2"/.test(html) && /id="set-model-3"/.test(html) && /id="btn-list-models"/.test(html) && /id="btn-test-api"/.test(html) && !/大语言模型|识图模型/.test(html))

  const caps = [
    { model: 'multi-ok', canImage: true, canText: true },
    { model: 'text-only', canImage: false, canText: true },
    { model: 'vision-only', canImage: true, canText: false },
  ]
  const val = (s) => mreq.validateModelConfig(s, { capabilities: caps })
  ok('§1 校验：纯文本模型 deepseek-v4.1-flash 可保存', val({ model: 'deepseek-v4.1-flash' }).ok === true && val({ model: 'deepseek-v4.1-flash-1214' }).ok === true)
  ok('§1 校验：空主模型拒绝（set-model / model-required）', val({ model: '' }).ok === false && val({ model: '' }).errors[0].field === 'set-model' && val({ model: '' }).errors[0].code === 'model-required')
  ok('§1 校验：不再要求识图（text-only 备用通过、无「切到高级模式」文案）', val({ model: 'multi-ok', model2: 'text-only' }).ok === true && !/高级模式|识图/.test(JSON.stringify(val({ model: 'text-only' }))))
  ok('§1 校验：不可文字模型拒绝', val({ model: 'vision-only' }).ok === false)
  const rg = mreq.runtimeGuard({ model: 'text-only' }, 'vision', { capabilities: caps })
  ok('§1 运行时：带图请求不再提示换模型/切高级（runtimeGuard vision ok）', rg.ok === true)
  ok('§1 路由：resolveChatModels 仅返回 model/model2/model3 三键', (() => {
    const r = router.resolveChatModels({ model: 'deepseek-v4.1-flash', model2: 'b', model3: 'c', modelMode: 'advanced', advModels: { ll: { main: 'adv-main' }, vision: { main: 'adv-vl' } } })
    return Object.keys(r).sort().join(',') === 'model2,model3,primary' && r.primary === 'deepseek-v4.1-flash' && r.model2 === 'b' && r.model3 === 'c'
  })())
  ok('§1 路由：resolveVisionModelName 恒为空、resolveVisionConfig 用主模型', router.resolveVisionModelName({ modelMode: 'advanced', advModels: { vision: { main: 'adv-vl' } } }) === '' && router.resolveVisionConfig({ model: 'main-x', advModels: { vision: { main: 'adv-vl' } } }).model === 'main-x')
  ok('§1 路由：pickModelForTask(vision) 走主模型 + 备用降级链', (() => {
    const p = router.pickModelForTask('vision', { model: 'm1', model2: 'm2', model3: 'm3', modelMode: 'advanced', advModels: { vision: { main: 'vl' } } })
    return p.model === 'm1' && p.fallbacks.join(',') === 'm2,m3' && p.source === 'chat.primary'
  })())
  ok('§1 缓存：模型分级/主模型解析忽略旧 advModels', cacheCore.resolveModelTier({ model: 'general-model', modelMode: 'advanced', advModels: { ll: { main: 'adv-main' } } }, 'light').model === 'general-model')
  providers.recordVisionCapability('https://x.example/v1', 'text-only', false, 'test')
  const avail = providers.getVisionAvailability({ model: 'text-only', baseUrl: 'https://x.example/v1' }, { readSettings: () => ({ model: 'text-only', apiKey: 'sk-t' }), resolveKey: () => 'sk-t' })
  providers.resetVisionCapabilityCache()
  const notice = providers.visionUnavailableNotice(avail)
  ok('§1 识图可用性：纯文本主模型被拦截且提示与新单模型页一致（无「高级」「识图模型」字样）', avail.ok === false && avail.reason === 'no-vision-model' && /设置 → API 设置/.test(notice) && !/高级|识图模型/.test(notice), { avail, notice })
  ok('§1 提示：ai.js / providers / proofread / ai-chat 不再出现「高级模式」「高级 → 识图模型」', !/高级模式|切到「高级」|「高级」→「识图模型」|高级 → 识图模型/.test(read('core/ai.js') + read('core/providers.js') + read('core/proofread.js') + read('core/ai-chat.js') + appjs))

  // 旧高级配置迁移（隔离 settings.json）
  const sf = path.join(DATA, 'settings.json')
  fs.writeFileSync(sf, JSON.stringify({
    apiKey: 'sk-migrate-keep', keyEnc: false, baseUrl: 'https://keep.example/v1',
    model: 'qwen-plus', model2: '', model3: '', modelMode: 'advanced',
    advModels: { ll: { main: 'deepseek-v4.1-flash', b1: 'qwen4-max', b2: 'glm-5.4' }, vision: { main: 'qwen3-vl-plus' } },
  }, null, 2), 'utf8')
  settings.reload()
  const disk = JSON.parse(fs.readFileSync(sf, 'utf8'))
  const mem = settings.getAll()
  ok('§1 迁移：高级 ll 槽填入空的通用槽（model/model2/model3），apiKey/baseUrl 不丢', disk.model === 'deepseek-v4.1-flash' && disk.model2 === 'qwen4-max' && disk.model3 === 'glm-5.4' && disk.apiKey === 'sk-migrate-keep' && disk.baseUrl === 'https://keep.example/v1', { disk })
  ok('§1 迁移：内存态归一化为单模型（无 modelMode/advModels，路由取主模型）', !('modelMode' in mem) && !('advModels' in mem) && router.resolveChatModels(mem).primary === 'deepseek-v4.1-flash')
  // 不覆盖已有合法通用配置
  fs.writeFileSync(sf, JSON.stringify({ model: 'my-own-model', model2: 'my-b1', modelMode: 'advanced', advModels: { ll: { main: 'adv-main', b1: 'adv-b1', b2: 'adv-b2' } } }, null, 2), 'utf8')
  settings.reload()
  const disk2 = JSON.parse(fs.readFileSync(sf, 'utf8'))
  ok('§1 迁移：已有合法通用配置不被高级值覆盖（仅空槽补充）', disk2.model === 'my-own-model' && disk2.model2 === 'my-b1' && disk2.model3 === 'adv-b2', disk2)
}

/* ================= §2/§3/§4/§5 静态 ================= */
{
  // 第104轮补充：Ghost Downloader 已移除，可选入口仅 ocr（https 官方地址 + http/https 白名单）
  ok('§2 可选入口：ocr 有真实入口（Tesseract/Docling/MinerU），链接均为 https 官方地址，无 Ghost 入口', /ENV_OPT_LINKS|envOptionalActions/.test(appjs) && !/Ghost-Downloader-3/.test(appjs) && /github\.com\/UB-Mannheim\/tesseract\/wiki/.test(appjs) && /github\.com\/docling-project\/docling/.test(appjs) && /github\.com\/opendatalab\/MinerU/.test(appjs) && /只允许打开 http\/https 外链/.test(appjs))
  ok('§2 就绪自动关闭：all-done ok → envNotifyReady → 约 1s 后 closeSetupModal；失败保持打开并显示失败项/重试', /function envNotifyReady/.test(appjs) && /closeTimer = setTimeout[\s\S]{0,400}closeSetupModal\(\)/.test(appjs) && /if \(ev\.ok\) \{\s*envNotifyReady\(okN, skipN\)/.test(appjs) && /envClearAutoClose\(\)/.test(appjs) && /btnAll\.dataset\.mode = 'recheck'/.test(appjs) && /btnAll\.textContent = '重新检测'/.test(appjs))
  ok('§2/§17 文案：非 installable 不再追加「仅状态检测，不参与一键下载」；无「配置项」/「识图引擎」标签', !/仅状态检测，不参与一键下载/.test(appjs) && !/'配置项'/.test(appjs) && !/识图引擎/.test(appjs) && !/识图引擎/.test(read('ipc/env.js')))
  ok('§2/§17 ipc/env.js：仅保留 OCR 可选描述；ITEM_META 4 项（无 Ghost Downloader / 识图引擎）', /OCR_TESSERACT_BIN/.test(read('ipc/env.js')) && !/ghost/i.test(read('ipc/env.js')) && !/id: 'vision'/.test(read('ipc/env.js')) && (read('ipc/env.js').match(/\{ id: '(runtime|model|engine|ocr)'/g) || []).length === 4)

  ok('§3 遮罩兜底：uiLeaveMask 有 420ms 兜底收尾并取消本流程动画；退场遮罩 pointer-events:none', /setTimeout\(finish, 420\)/.test(appjs) && /mask\.dataset\.closing = '1'/.test(appjs) && /\.modal-mask\[data-closing\]\s*\{\s*pointer-events:\s*none !important;/.test(css))
  ok('§3 设置抽屉收尾：hideAllModals 与 closeDrawerModal 共用 finalizeSettingsClose', /function finalizeSettingsClose/.test(appjs) && /finalizeSettingsClose\(mask\)/.test(appjs) && /closeDrawerModal[\s\S]{0,2000}finalizeSettingsClose\(mask\)/.test(appjs))
  ok('§3 转写状态检查：checkTranscribe 去重 in-flight、runEnvSetupAll 不再 await 阻塞收尾', /_transcribeCheckPromise/.test(appjs) && /void checkTranscribe\(\)/.test(appjs))

  ok('§4 单删确认框：initModals 跳过 modal-del-chat（唯一一套关闭逻辑）', /if \(id === 'modal-del-chat'\) return/.test(appjs))
  ok('§4 单删确认框：每次打开清理上次监听/动画，失败保持打开可重试', /_delChatCleanup/.test(appjs) && /const richerFail/.test(appjs) && /okBtn\.disabled = false/.test(appjs) && /if \(busy\) return/.test(appjs))

  ok('§5 自测题：renderAdvice 用 adv-quiz 卡片 + hidden 折叠 + 看参考答案/收起答案按钮', /adv-quiz-item/.test(appjs) && /ans\.hidden = true/.test(appjs) && /'看参考答案'/.test(appjs) && /'收起答案'/.test(appjs) && /toggle\.setAttribute\('aria-expanded'/.test(appjs))
  ok('§5 字号（v1.17.2 按用户 03:05 修正：仅课程总结向学习建议看齐、全应用其余回滚原字号、主题名蓝色）', /#summary-pane \.rv-item\{font-size:15px;line-height:1\.75\}/.test(css) && /#summary-pane \.rv-term\{font-size:15px;line-height:1\.75\}/.test(css) && /#summary-pane \.rv-fix,#summary-pane \.rv-answer,#summary-pane \.rv-text,#summary-pane \.rv-q\{font-size:15px;line-height:1\.75\}/.test(css) && /#summary-pane \.rv-headline\{font-size:16px;line-height:1\.6\}/.test(css) && /\.rv-sec-title\{color:var\(--accent-text\)\}/.test(css) && /#advice-pane \.rv-sec-title\{color:var\(--accent-text\)\}/.test(css) && /--fs-body: 13px;/.test(css) && /\.adv-quiz-q\s*\{[^}]*font-size:\s*15px/.test(css) && /\.adv-quiz-a\s*\{[^}]*font-size:\s*14\.5px/.test(css))
}

/* ================= §7 书籍检索口径 ================= */
{
  const extra = read('core/books/adapters-extra.js')
  const meta = read('core/books/metadata.js')
  const booksUi = appjs.slice(appjs.indexOf('function bookOpenExternal'), appjs.indexOf('function bookToggleSelect'))
  const all = extra + meta + booksUi + html
  const forbidden = ['配置 Ctext API Key', '可直接下载', '下载并生成', '选择可下载的书籍', '可下载 N 本', '本应用不代下', '下载并生成 N 本电子书', '需到书格获取', '选择可下载图书']
  const hit = forbidden.filter((s) => all.includes(s))
  ok('§7 书籍文案：所有旧下载/API Key 口径已清除', hit.length === 0, hit)
  ok('§7 书籍文案：统一为「本应用不提供下载」+ 来源网址/在线阅读', /本应用不提供下载，请点击前往来源网址在线阅读/.test(extra) && /本应用不提供下载，请点击前往 Ctext 在线阅读/.test(extra) && /本应用不提供下载/.test(meta) && /本应用不提供下载/.test(booksUi))
  ok('§7 书籍功能：检索卡片无 book-check 复选框、不暴露生成/下载按钮，点击打开来源网址', !/book-check/.test(booksUi) && /function bookOpenExternal/.test(appjs) && /openCard\(\)/.test(booksUi) && /const btn = el\('button', 'btn book-cta', online \? '在线阅读（来源站）' : '打开来源网址'\)/.test(appjs))
  ok('§7 汇总行：可在线阅读 / 仅来源网址/书目信息（不提供下载），筛选改为 可在线阅读/仅来源网址', /找到 \$\{mainTotal\} 条图书信息：可在线阅读 \$\{onlineN\} 本 · 仅来源网址\/书目信息 \$\{catalogN\} 条（本应用不提供下载）/.test(appjs) && /<option value="online">可在线阅读<\/option>/.test(html) && /<option value="catalog">仅来源网址\/书目信息<\/option>/.test(html) && /downloadableOnly: false/.test(appjs))
  ok('§7 工具栏：bookUpdateToolbar 恒隐藏，不出现可下载/生成文案', /const bar = document\.getElementById\('book-toolbar'\)\s*\n\s*if \(bar\) bar\.hidden = true/.test(appjs) && /检索公开图书目录，提供来源网址与在线阅读入口（不提供下载）/.test(appjs))
}

/* ================= §8 HTML / PPTX ================= */
{
  const fix = expert.repairCssDecls('<html><head><style>.qk{flex:00 auto;font-size:16px}.pb{flex:11 auto}.pv{flex:00 auto}.ok{flex:0 0 auto}.pct{flex:10 0%}</style></head><body></body></html>')
  ok('§8 CSS 修复：flex:00 auto / flex:11 auto 还原为合法三值，不误伤 10 0% 与合法简写', /\.qk\{flex:0 0 auto;/.test(fix.html) && /\.pb\{flex:1 1 auto\}/.test(fix.html) && /\.pv\{flex:0 0 auto\}/.test(fix.html) && /\.ok\{flex:0 0 auto\}/.test(fix.html) && /\.pct\{flex:10 0%\}/.test(fix.html) && fix.cssFixes >= 3, fix)
  const repaired = expert.repairHtml('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>.qline{display:flex}.qk{flex:00 auto;font-size:16px}.qtxt{font-size:44px}</style></head><body><p class="qline qdrive"><span class="qk">本页问题</span><span class="qtxt">为什么同一消息可信度不同？</span></p></body></html>')
  ok('§8 HTML 修复：注入 label-nowrap 样式（.qk/.vk/.ik/.tag flex:0 0 auto + nowrap）且 html 仍完整', /data-sb="label-nowrap"/.test(repaired.html) && /\.qk,\.vk,\.ik,\.tag/.test(repaired.html) && /flex:0 0 auto!important/.test(repaired.html) && /white-space:nowrap/.test(repaired.html) && /\.qk\{flex:0 0 auto/.test(repaired.html) && repaired.labelNowrap === 1)
  const personas = read('core/expert-personas.js')
  ok('§8 提示词：LAYOUT_BLOCK 补充 flex 三值空格与标签 nowrap 约束，EXPERT_PROMPT_VER 递增到 17', /flex:0 0 auto/.test(personas) && /white-space:nowrap/.test(personas) && /flex:11 auto/.test(personas) && expert.EXPERT_PROMPT_VER === 17)

  // PPTX：图表刻度/标签/页脚/装饰条
  const spec = {
    title: '图表与页脚验收', subtitle: '', author: 'StudyBuddy', palette: 'light',
    slides: [
      { type: 'cover', title: '同一条消息，来源不同，可信度差好几档', subtitle: '示例', note: '讲稿一' },
      { type: 'chart', title: '信息来源可信度评分对比', chart: 'bar', labels: ['官方公告', '企业财报', '主流媒体', '自媒体', '匿名爆料', '论坛转帖'], values: [95, 85, 70, 45, 20, 30], seriesName: '可信度评分', unit: '分（满分100）', source: '示例数据（未实测，仅示意）', note: '讲稿二' },
      { type: 'chart', title: '趋势变化', chart: 'line', labels: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月'], values: [10, 20, 30, 40, 50, 60, 70, 80], seriesName: '指数', unit: '点', source: '示例数据', note: '讲稿三' },
    ],
  }
  const built = await pptx.buildDeck(spec)
  const api = pptx.getApi()
  const zip = await api.JSZip.loadAsync(built.buf)
  const chartXml = await zip.file('ppt/charts/chart1.xml').async('string')
  const valAx = chartXml.slice(chartXml.indexOf('<c:valAx>'), chartXml.indexOf('</c:valAx>'))
  const slide2 = await zip.file('ppt/slides/slide2.xml').async('string')
  const slide3 = await zip.file('ppt/slides/slide3.xml').async('string')
  ok('§8 PPTX 图表：数值轴刻度格式为纯数值 0（不再每刻度带「分（满分100）」）', /<c:valAx>[\s\S]*<c:numFmt formatCode="0" sourceLinked="0"\/>/.test(chartXml) && !/valAx[\s\S]*满分100/.test(valAx.replace(/<c:title>[\s\S]*?<\/c:title>/, '')))
  ok('§8 PPTX 图表：数据标签只带短单位「分」，长说明移到图表下方脚注（数据来源 + 单位说明：满分100），轴标题仅「单位：分」', /formatCode="0&quot;分&quot;"/.test(chartXml) && !/formatCode="0&quot;分（满分100）&quot;"/.test(chartXml) && /数据来源：示例数据（未实测，仅示意） · 单位说明：满分100/.test(slide2) && /单位：分/.test(chartXml) && !/单位：分（满分100）/.test(chartXml))
  ok('§8 PPTX 图表：单系列不显示图例；折线 8 类目刻度抽稀 tickLblSkip=2', !/<c:showLegend val="1"\/>/.test(chartXml) && /<c:tickLblSkip val="2"\/>/.test((await zip.file('ppt/charts/chart2.xml').async('string'))))
  const labelCount = (slide2.match(/AI Label Footer/g) || []).length
  ok('§8 PPTX 页脚：每页仅一处 AI Label Footer（无旧「学习通学伴 · 学习专家」重复文案）', labelCount === 1 && (slide3.match(/AI Label Footer/g) || []).length === 1 && !/学习通学伴 · 学习专家/.test(slide2) && /本内容由 AI 生成，需人工核对/.test(slide2) && /6 \/ 8|2 \/ 3/.test(slide2))
  const deck = await pptx.readDeck(built.buf)
  const s2 = deck.slides[1].shapes
  const ai = s2.find((s) => s.name === 'AI Label Footer')
  const pn = s2.find((s) => s.texts.some((t) => /2 \/ 3/.test(t)))
  const rightDecos = s2.filter((s) => s.name && s.name.includes('deco-rect') && s.x != null && s.x >= 12.5)
  ok('§8 PPTX 几何：AI Label Footer 在左下角页脚带内且不与页码重叠，右侧装饰竖条收短到页脚带以上', Boolean(ai) && ai.x >= 0.85 && ai.x <= 0.95 && ai.y >= 7.0 && ai.y <= 7.2 && ai.x + ai.w <= pn.x - 0.1 && rightDecos.length > 0 && rightDecos.every((d) => d.y + d.h <= 6.85), { ai, pn: pn && { x: pn.x, y: pn.y, w: pn.w }, rightDecos: rightDecos.map((d) => ({ x: d.x, y: d.y, w: d.w, h: d.h })) })
  const dc = pptx.deckChecks(deck, built.spec)
  ok('§8 PPTX 校验：deckChecks 全部通过（无重叠/字号/边界问题）', dc.every((c) => c.ok), dc.filter((c) => !c.ok))
}

/* ================= §9 素材解析与开工前预检 ================= */
{
  // 真实日志样本：结构 = # 标题 + 元信息 + ## 转写稿 + 条目 + END 标记 + --- + 转写自动修订记录
  const sample = '# 英伟达显卡美亚销量暴跌超过70%｜显卡日报11月13日\n\n- 类型：视频转写\n- 时长：02:05\n- 转写段数：2\n- 来源文件：显卡日报.mp4\n- 生成时间：2026-12-21T16:03:41.405Z\n\n## 转写稿\n\n- [00:00] 欢迎来到显卡日报今天来看看显卡大盘英伟达显卡价格普遍上涨\n- [00:57] 根据统计数据 AMD 显卡在美国亚马逊上的销量反超英伟达，英伟达显卡销量累计跌幅达到百分之七十一点四七，黄仁勋宣布辞职\n\n<!-- @@TRANSCRIPT-END@@ -->\n\n\n---\n\n## 转写自动修订记录（AI 联网核对后自动修正）\n\n修订时间：2026/12/22 00:05:14\n\n- `a m d` → `AMD`（2 处）｜原因：检索结果\n'
  const f1 = path.join(LOGS, '英伟达显卡美亚销量暴跌.md')
  fs.writeFileSync(f1, sample, 'utf8')
  const m1 = expert.readSourceMaterial(f1)
  ok('§9 解析：带 END 标记与转写自动修订记录尾部的日志读取成功（含正文、不含修订记录）', m1 && m1.chars > 80 && /英伟达显卡销量累计跌幅/.test(m1.text) && !/转写自动修订记录|a m d/.test(m1.text) && m1.title === '英伟达显卡美亚销量暴跌超过70%｜显卡日报11月13日', m1 && { chars: m1.chars, title: m1.title, text: m1.text.slice(0, 80) })

  // 真实课程日志（只读复制到隔离目录验证；不存在则跳过）
  let realCopied = 0
  try {
    const realDir = path.join(ROOT, 'data', 'log')
    const names = fs.readdirSync(realDir).filter((n) => /\.md$/.test(n) && /英伟达|长江存储/.test(n)).slice(0, 4)
    for (const n of names) {
      const dst = path.join(LOGS, n)
      fs.copyFileSync(path.join(realDir, n), dst)
      const mr = expert.readSourceMaterial(dst)
      if (mr && mr.chars > 200 && /英伟达|AMD|长江存储|闪存|海力士|显卡/.test(mr.text)) realCopied++
    }
  } catch {}
  ok('§9 解析：真实带修订记录尾部的课程日志（英伟达/长江存储）读取成功且正文相关', realCopied >= 2, { realCopied })

  // 边界格式
  const fNoTail = path.join(LOGS, 'no-tail.md')
  fs.writeFileSync(fNoTail, '# 无尾部日志\n\n## 转写稿\n\n- [00:01] 这是一段没有结束标记也没有修订记录的转写正文，用来验证兼容旧格式的解析路径。\n', 'utf8')
  const fLegacy = path.join(LOGS, 'legacy.md')
  fs.writeFileSync(fLegacy, '# 旧格式日志\n\n- 类型：视频转写\n\n这是旧格式正文，没有二级标题也没有时间戳，只有标题与正文内容，应该按整体正文读取而不是空。\n\n---\n\n## 转写自动修订记录\n- x → y\n', 'utf8')
  const fPlain = path.join(LOGS, 'plain.md')
  fs.writeFileSync(fPlain, '# 只有标题与正文\n\n正文第一段内容。\n正文第二段内容。\n', 'utf8')
  const fEmpty = path.join(LOGS, 'empty.md')
  fs.writeFileSync(fEmpty, '   \n', 'utf8')
  const mNoTail = expert.readSourceMaterial(fNoTail)
  const mLegacy = expert.readSourceMaterial(fLegacy)
  const mPlain = expert.readSourceMaterial(fPlain)
  const mEmpty = expert.readSourceMaterial(fEmpty)
  const mOver = expert.readSourceMaterial(path.join(ROOT, 'data', 'log', fs.existsSync(path.join(ROOT, 'data', 'log')) ? (fs.readdirSync(path.join(ROOT, 'data', 'log')).find((n) => /\.md$/.test(n)) || '') : ''), 50)
  ok('§9 解析边界：无尾部 / 无 END 旧格式(---) / 只有标题+正文 / 空文件 / 超长截断', mNoTail && /没有结束标记/.test(mNoTail.text) && mLegacy && /旧格式正文/.test(mLegacy.text) && /旧格式正文/.test(mLegacy.text) && mPlain && /正文第一段内容/.test(mPlain.text) && !/只有标题与正文/.test(mPlain.text) && mEmpty === null && (!mOver || (mOver.chars <= 50 && mOver.truncated === true)), { mNoTail: mNoTail && mNoTail.chars, mLegacy: mLegacy && mLegacy.chars, mPlain: mPlain && mPlain.chars, mOver: mOver && { chars: mOver.chars, truncated: mOver.truncated } })

  // common.readMaterials 同口径（经 sources.readSource/lessons.readLog）
  try {
    const common = require(path.join(APP, 'core/experts/common.js'))
    const rm = common.readMaterials([`log:${path.basename(f1)}`], { dataDir: DATA, logsDir: LOGS, sourcesRoot: path.join(DATA, 'sources') })
    ok('§9 common.readMaterials：带修订记录尾部日志读取 chars>0 且含转写正文', rm && rm.ok && rm.sources.length === 1 && rm.sources[0].chars > 80 && /英伟达显卡销量累计跌幅/.test(rm.text), rm && { ok: rm.ok, chars: rm.sources && rm.sources[0] && rm.sources[0].chars })
  } catch (e) { ok('§9 common.readMaterials：带修订记录尾部日志读取 chars>0 且含转写正文', false, String(e && e.message || e)) }

  // 开工前预检（fake chat，不触网）
  const HTML_OK = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{font-size:18px}.page{padding:24px}</style></head><body><section class="page" data-page="1"><h1>英伟达显卡日报观后感</h1><p>看完显卡日报，英伟达显卡在美亚销量暴跌超过70%，AMD份额升至47%，黄仁勋宣布辞职。这是一篇围绕视频内容的观后感。</p><p>本内容由 AI 辅助生成，经人工审校；结构与人设由 AI 生成，最终内容责任由使用者承担。</p></section></body></html>'
  let chatCalls = 0
  let lastPrompt = ''
  const chat = async (payload) => { chatCalls++; const msgs = payload.messages || []; lastPrompt = msgs.map((m) => String(m.content || '')).join('\n'); for (const ch of HTML_OK) { try { payload.onDelta && payload.onDelta(ch, 'content') } catch {} } return { ok: true, reply: HTML_OK, finishReason: 'stop', truncated: false } }
  const deps = { chat, exportsDir: EXPORTS, dataDir: DATA }

  chatCalls = 0; lastPrompt = ''
  const pos = await expert.runExpert({ expertId: 'paper', values: { topic: '总结500字观后感', source: f1, format: 'docx' } }, deps)
  ok('§9 正控：论文写作选真实结构日志可开工，提示词含视频正文（英伟达/AMD/黄仁勋），产物落盘', pos && pos.ok === true && chatCalls >= 1 && /英伟达显卡销量累计跌幅|黄仁勋/.test(lastPrompt) && /AMD/.test(lastPrompt) && Boolean(pos.path) && fs.existsSync(pos.path) && /\.docx$/.test(pos.path), { ok: pos && pos.ok, err: pos && pos.error, chatCalls, path: pos && pos.path })

  chatCalls = 0; lastPrompt = ''
  const negA = await expert.runExpert({ expertId: 'paper', values: { topic: '总结500字观后感', format: 'docx' } }, deps)
  ok('§9 负控A：未选素材+观后感题目 → 未选择日志硬拒绝（v1.17.2：no-source-log，不再区分题目类型），不调用模型、不落盘', negA && negA.ok === false && negA.error === 'no-source-log' && /未选择日志/.test(negA.message || '') && chatCalls === 0, { negA, chatCalls })

  chatCalls = 0
  const negB1 = await expert.runExpert({ expertId: 'paper', values: { topic: '课程学习总结', source: path.join(LOGS, 'not-exist.md') } }, deps)
  const emptyLog = path.join(LOGS, 'zero.md'); fs.writeFileSync(emptyLog, '   ', 'utf8')
  const negB2 = await expert.runExpert({ expertId: 'paper', values: { topic: '课程学习总结', source: emptyLog } }, deps)
  ok('§9 负控B：不存在/空日志 → material-unreadable 硬拒绝，不调用模型、不落盘', negB1 && negB1.ok === false && negB1.error === 'material-unreadable' && /读取失败或内容为空/.test(negB1.message || '') && negB2 && negB2.ok === false && negB2.error === 'material-unreadable' && chatCalls === 0, { negB1, negB2, chatCalls })

  chatCalls = 0
  const negC = await expert.runExpert({ expertId: 'paper', values: { topic: '《红楼梦》读后感', source: f1 } }, deps)
  ok('§9 负控C：题目点名《红楼梦》但素材是显卡日报 → material-mismatch 开工前拒绝，不调用模型', negC && negC.ok === false && negC.error === 'material-mismatch' && /明显无关/.test(negC.message || '') && chatCalls === 0, { negC, chatCalls })

  chatCalls = 0
  const negResearch = await expert.runExpert({ expertId: 'research', values: { topic: '大模型在 K12 教育中的应用边界' } }, deps)
  ok('§9 负控D：research 未选素材 → 未选择日志硬拒绝（v1.17.2：no-source-log）', negResearch && negResearch.ok === false && negResearch.error === 'no-source-log' && chatCalls === 0, { negResearch, chatCalls })

  chatCalls = 0
  const okCourse = await expert.runExpert({ expertId: 'courseware', values: { topic: '机器学习入门', format: 'html' } }, deps)
  ok('§9 正控（v1.17.2 按用户 03:05 修正）：courseware 未选素材同样拒绝（no-source-log，不调用模型）；下面带素材的正控仍正常', okCourse && okCourse.ok === false && okCourse.error === 'no-source-log' && chatCalls === 0, { ok: okCourse && okCourse.ok, err: okCourse && okCourse.error, chatCalls })
  chatCalls = 0; lastPrompt = ''
  const okCourse2 = await expert.runExpert({ expertId: 'courseware', values: { topic: '显卡日报解读', source: f1, format: 'html' } }, deps)
  ok('§9 回归：courseware 带修订记录尾部日志素材读取成功并进入提示词', okCourse2 && okCourse2.ok === true && /英伟达显卡销量累计跌幅|黄仁勋/.test(lastPrompt), { ok: okCourse2 && okCourse2.ok, err: okCourse2 && okCourse2.error, promptHas: /黄仁勋/.test(lastPrompt) })

  // 前端/事件侧：硬失败 message 透传
  const ipcExp = read('ipc/expert.js')
  ok('§9 前端/事件：failed 事件带 message；finalize/render 展示硬失败说明 + toast；expertErrText 覆盖三个错误码', /sendEvent\(\{ type: 'failed', runId, error: result\.error \|\| 'failed', message: result\.message \|\| '' \}\)/.test(ipcExp) && /message: d\.message \|\| ''/.test(appjs) && /hardMsg/.test(appjs) && /'material-required'/.test(appjs) && /'material-unreadable'/.test(appjs))
}

console.log('')
console.log(`=== 第103轮 v1.15.5 静态+后端测试：PASS ${pass} / FAIL ${fail} ===`)
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
})().catch((e) => { console.error(e); process.exit(1) })
