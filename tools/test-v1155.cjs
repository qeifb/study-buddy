'use strict'

// 第102轮 v1.15.4 自动化（静态 + 后端单测）：
// prompt-099 URL 抽取/静默/真视频/抖音解析 · prompt-100 日志排序/识图守卫/统一队列/扩展嗅探 · prompt-098 文案降噪 · §4 性能门共享逻辑
// 运行：node tools/test-v1155.cjs
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const EXT = path.join(ROOT, 'extension')
let pass = 0
let fail = 0
const rows = []
function check(name, cond, detail) {
  if (cond) { pass++; rows.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; rows.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 500)) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function postJson(port, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {})
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch { resolve({ raw: b }) } })
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function main() {
  const appjs = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(APP, 'renderer', 'index.html'), 'utf8')
  const extContent = fs.readFileSync(path.join(EXT, 'content.js'), 'utf8')
  const extBg = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8')
  const extPopup = fs.readFileSync(path.join(EXT, 'popup.js'), 'utf8')
  const urldlSrc = fs.readFileSync(path.join(APP, 'core', 'urldl.js'), 'utf8')

  /* ================= §1 prompt-099 ================= */
  const urldl = require(path.join(APP, 'core', 'urldl.js'))
  const shareText = '4.38 :0pm VYm:/ 10/24 U@l.CU 弃用几千字保姆规则？ / 38行Skill深度实测 # AI 新星计划 # ai提效 # 提示词 # 抖音前沿科技首发计划  https://v.douyin.com/Pbo88RTPq08/ 复制此链接，打开Dou音搜索，直接观看视频！'
  check('099 抽取：分享文案提取第一个链接（前后中文/尾巴全角标点）', urldl.extractUrl(shareText) === 'https://v.douyin.com/Pbo88RTPq08/' && urldl.looksLikeUrl(shareText) === true, urldl.extractUrl(shareText))
  check('099 抽取：多链接只取第一个 / http:// 可用 / 无链接为空', urldl.extractUrl('看这个 https://a.example.com/v/1 还有 https://b.example.com/2') === 'https://a.example.com/v/1' && urldl.extractUrl('http://example.com/x') === 'http://example.com/x' && urldl.extractUrl('纯文字没有网址') === '' && urldl.extractUrl('   ') === '')
  check('099 抽取：链接后带全角/半角标点与换行', urldl.extractUrl('链接：https://example.com/a.mp4。\n下一行') === 'https://example.com/a.mp4' && urldl.extractUrl('（https://example.com/b?x=1&y=2）') === 'https://example.com/b?x=1&y=2')
  check('099 渲染层：isValidVideoUrl 基于抽取且含 host 校验；url-input 自动回填/无链接提示已接入', /function isValidVideoUrl\(value\)[\s\S]*?extractUrlFromText\(value\)/.test(appjs) && /maybeExtractUrlInput\(url, \{ final: false \}\)/.test(appjs) && /已从文案中提取网址：/.test(appjs) && /没识别到网址/.test(appjs))
  check('099 ipc/url：先 extractUrl 再校验，错误分类 no-url/bad-url/not-media/douyin-parse-failed', /core\.extractUrl\(rawInput\)/.test(fs.readFileSync(path.join(APP, 'ipc', 'url.js'), 'utf8')) && /no-url/.test(fs.readFileSync(path.join(APP, 'ipc', 'url.js'), 'utf8')) && /not-media/.test(appjs) && /douyin-parse-failed/.test(appjs))
  check('099 静默：Ghost Downloader 桥接已彻底移除（无 ghost-bridge.js / launchGhost / downloadWithGhost / ipc 引用）', !fs.existsSync(path.join(APP, 'core', 'ghost-bridge.js')) && !/ghost-bridge|getGhostBridge|launchGhost|downloadWithGhost/.test(urldlSrc) && !/ghost-bridge|ghostStatus/.test(fs.readFileSync(path.join(APP, 'ipc', 'url.js'), 'utf8')))
  const dlset = urldl._internal.readDownloadSettings({ downloadEngine: 'ghost-first', ghostDownloaderEnabled: true })
  check('099 设置迁移：ghost/ghost-first → auto；下载设置仅保留 downloadEngine，读取后无 ghost 字段', dlset.downloadEngine === 'auto' && urldl._internal.readDownloadSettings({}).downloadEngine === 'auto' && dlset.ghostDownloaderEnabled === undefined && dlset.ghostAutoStart === undefined, dlset)
  check('099 设置页：下载引擎设置区已整块移除（无策略下拉/无 Ghost 检测开关/无自动启动承诺）', !/set-download-engine|btn-ghost-check|set-ghost-enabled|set-ghost-autostart|Ghost Downloader|other-adv-download/.test(html) && !/下载时自动启动 Ghost/.test(html) && !/需要 Ghost 下载时会自动启动/.test(appjs) && !/set-download-engine/.test(appjs))
  check('099 真媒体校验：HTML/JSON/空文件判 not-media；mp4/ebml 魔数通过', await (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1155-'))
    try {
      const h = path.join(tmp, 'a.html'); fs.writeFileSync(h, '<!DOCTYPE html><html><body>hi</body></html>')
      const j = path.join(tmp, 'b.json'); fs.writeFileSync(j, '{"a":1}')
      const e = path.join(tmp, 'e.mp4'); fs.writeFileSync(e, '')
      const mp4 = path.join(tmp, 'c.mp4'); fs.writeFileSync(mp4, Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]))
      const r1 = await urldl.validateMediaFile(h), r2 = await urldl.validateMediaFile(j), r3 = await urldl.validateMediaFile(e), r4 = await urldl.validateMediaFile(mp4)
      return r1.ok === false && r1.error === 'not-media' && r2.ok === false && r3.ok === false && r4.ok === true
    } finally { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} }
  })())
  // 本地 HTTP 服务：Range 并行 / 不支持 Range 回落 / HTML 拒绝
  const bigSize = 5 * 1024 * 1024 + 123
  const bigBuf = Buffer.alloc(bigSize, 7)
  for (let i = 0; i < 4096; i++) bigBuf[i] = i % 251
  let rangeHits = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/range.mp4') {
      const range = req.headers.range
      if (range) {
        rangeHits++
        const m = /bytes=(\d+)-(\d+)/.exec(range); const start = Number(m[1]); const end = Math.min(bigSize - 1, Number(m[2]))
        res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${bigSize}`, 'accept-ranges': 'bytes' })
        res.end(bigBuf.subarray(start, end + 1))
      } else if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': bigSize, 'accept-ranges': 'bytes' })
        res.end()
      } else { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': bigSize }); res.end(bigBuf) }
      return
    }
    if (req.url === '/norange.mp4') {
      const b = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(2048, 1)])
      if (req.method === 'HEAD') { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': b.length }); res.end(); return }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': b.length }); res.end(b); return
    }
    if (req.url === '/page.html') {
      const b = Buffer.from('<!doctype html><html><body>not video</body></html>')
      if (req.method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html', 'content-length': b.length }); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': b.length }); res.end(b); return
    }
    if (req.url === '/dy-share') {
      const awemeHtml = `<html><script>window._ROUTER_DATA = ${JSON.stringify({ loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [{ aweme_id: '7722472265669037347', desc: '测试抖音视频标题', duration: 235034, video: { play_addr: { uri: 'v0200fg10000dclrhb7og65m70chifq0' } } }] } } } })};</script></html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(awemeHtml); return
    }
    res.writeHead(404); res.end('nf')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1155-dl-'))
    const rRange = await urldl.downloadDirect(`http://127.0.0.1:${port}/range.mp4`, { cacheDir: path.join(tmp, 'r') })
    check('099 多线程：支持 Range 的直链走并行分片（connections>1、字节一致）', rRange.ok && rRange.connections > 1 && rRange.ranges === true && rRange.bytes === bigSize && rangeHits >= 2 && fs.statSync(rRange.file).size === bigSize, { ok: rRange.ok, connections: rRange.connections, bytes: rRange.bytes, rangeHits })
    const rNo = await urldl.downloadDirect(`http://127.0.0.1:${port}/norange.mp4`, { cacheDir: path.join(tmp, 'n') })
    check('099 多线程：不支持 Range 自动回落单连接且仍下载成功', rNo.ok && rNo.connections === 1 && rNo.ranges === false && fs.existsSync(rNo.file), { ok: rNo.ok, connections: rNo.connections })
    const rHtml = await urldl.downloadDirect(`http://127.0.0.1:${port}/page.html`, { cacheDir: path.join(tmp, 'h') })
    check('099 真视频：HTML 页面在下载阶段即判 not-media，不写入成功', rHtml.ok === false && rHtml.error === 'not-media' && /网页\/非媒体/.test(rHtml.detail || ''), rHtml)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  } finally { server.close() }

  const dy = require(path.join(APP, 'core', 'douyin.js'))
  check('099 抖音：短链/视频页/分享页 aweme_id 识别', dy.extractAwemeIdFromUrl('https://v.douyin.com/Pbo88RTPq08/') === '' && dy.extractAwemeIdFromUrl('https://www.iesdouyin.com/share/video/7722472265669037347/') === '7722472265669037347' && dy.extractAwemeIdFromUrl('https://www.douyin.com/video/7722472265669037347') === '7722472265669037347' && dy.isDouyinUrl(shareText) === true && dy.isDouyinUrl('https://example.com/a.mp4') === false)
  const fakeHtml = `<html><script>window._ROUTER_DATA = ${JSON.stringify({ loaderData: { 'video_(id)/page': { videoInfoRes: { filter_list: [{ aweme_id: '1' }], item_list: [{ aweme_id: '7722472265669037347', desc: '不会玩的抖音 - 测试', duration: 235034, video: { play_addr: { uri: 'v0200fg' } } }] } } } })};</script></html>`
  const parsedDy = dy.parseSharePage(fakeHtml)
  check('099 抖音：解析 _ROUTER_DATA → item_list[0] → play 无水印直链/标题/时长', parsedDy.ok && parsedDy.awemeId === '7722472265669037347' && parsedDy.title.includes('不会玩的抖音') && /aweme\.snssdk\.com\/aweme\/v1\/play\/\?video_id=v0200fg&ratio=1080p/.test(parsedDy.playUrl) && parsedDy.durationMs === 235034, parsedDy)
  check('099 抖音：无 item_list 给出可读失败原因（需验证/登录）', (() => { const r = dy.parseSharePage(`<html><script>window._ROUTER_DATA = ${JSON.stringify({ loaderData: { x: { videoInfoRes: { item_list: [] } } } })};</script></html>`); return r.ok === false && r.error === 'douyin-parse-failed' && /验证|登录|item_list/.test(r.detail) })())
  const dyResolved = await dy.resolveDouyin('https://www.iesdouyin.com/share/video/7722472265669037347/', { fetchImpl: async (u) => ({ ok: true, url: u, text: async () => fakeHtml }) })
  check('099 抖音：resolveDouyin 移动 UA 请求分享页并解析成功', dyResolved.ok && dyResolved.awemeId === '7722472265669037347' && /snssdk/.test(dyResolved.playUrl), dyResolved)
  check('099 编排源码：downloadAudio 接入抖音解析、Range 直链、validateMediaFile、拒绝 HTML 成功路径', /isDouyinUrl\(url\)/.test(urldlSrc) && /resolveDouyin\(url/.test(urldlSrc) && /downloadDirect\(parsed\.playUrl/.test(urldlSrc) && /validateMediaFile\(r && r\.file\)/.test(urldlSrc) && /error: 'not-media'/.test(urldlSrc))

  /* ================= §2 prompt-100 ================= */
  const queue = require(path.join(APP, 'core', 'transcode-queue.js'))
  queue._reset()
  const order = []
  let release = null
  const ack1 = queue.enqueue('j1', () => { order.push('run1'); release = () => queue.finish('j1') })
  const ack2 = queue.enqueue('j2', () => { order.push('run2'); queue.finish('j2') })
  const ack1b = queue.enqueue('j1b', () => { order.push('run1b'); queue.finish('j1b') })
  check('100 队列：空闲立即启动、忙时入队返回位置、不拒绝', ack1.queued === false && ack1.position === 0 && ack2.queued === true && ack2.position === 2 && ack1b.position === 3 && queue.waitingCount() === 2 && order.join(',') === 'run1', { ack1, ack2, ack1b, order })
  release(); await sleep(5)
  check('100 队列：finish 后 FIFO 依次拉起下一条并清空', order.join(',') === 'run1,run2,run1b' && queue.isBusy() === false && queue.waitingCount() === 0, { order, busy: queue.isBusy() })
  check('100 队列：不再 busy 拒绝（media/url handler 使用 transcodeQueue.enqueue）', /transcodeQueue\.enqueue\(jobId/.test(fs.readFileSync(path.join(APP, 'ipc', 'media.js'), 'utf8')) && /transcodeQueue\.enqueue\(jobId, startUrlJob\)/.test(fs.readFileSync(path.join(APP, 'ipc', 'url.js'), 'utf8')) && !/if \(mediaJob\) return \{ ok: false, error: 'busy'/.test(fs.readFileSync(path.join(APP, 'ipc', 'media.js'), 'utf8')) && !/if \(mediaJob\) return \{ ok: false, error: 'busy'/.test(fs.readFileSync(path.join(APP, 'ipc', 'url.js'), 'utf8')))
  check('100 日志排序：三段分组 + rank 补全（开始转写[i/N]/AI 裁定/正在处理第/AI 修正：已完成/已保存 N 篇/job-failed/转写完成·段数）', /function mediaStepGroup/.test(appjs) && /开始转写\\s\*\\\[\\d\+\\\/\\d\+\\\]/.test(appjs) && /AI 裁定/.test(appjs) && /正在处理第/.test(appjs) && /AI 修正：已完成/.test(appjs) && /已保存\\s\*\\d\+\\s\*篇日志/.test(appjs) && /job-failed/.test(appjs) && /转写完成\\s\*·\\s\*段数/.test(appjs) && /function updateExtCaptureCard[\s\S]*?mediaCardEnsure\('ext-transcribe'/.test(appjs))
  const mreq = require(path.join(APP, 'core', 'model-requirements.js'))
  const gUnknown = mreq.runtimeGuard({ model: 'custom-model' }, 'vision')
  const gText = mreq.runtimeGuard({ model: 'text-only' }, 'vision', { capabilities: [{ model: 'text-only', canImage: false, canText: true }] })
  const gKnown = mreq.capabilityOf({}, 'deepseek-v4.1-flash-1214')
  check('100/103 识图：runtimeGuard 不再按主模型识图能力拦截（纯文本也可保存，带图由内置识图引擎与 providers 提示处理）；已知视觉名单可识别', gUnknown.ok === true && gText.ok === true && gKnown.canImage === true, { gUnknown, gText, gKnown })
  const vframe = require(path.join(APP, 'core', 'vframe.js'))
  const vtmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1155-vf-'))
  const vpng = path.join(vtmp, 'frame.png')
  fs.writeFileSync(vpng, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64'))
  const vres = await vframe._internal.describeFramesDetailed([{ idx: 0, ts: 6000, path: vpng, abs: vpng }], { chat: async () => ({ ok: true, reply: '识图模型未配置或未确认支持识图。请打开「设置 → API 设置」补全并测试识图模型。', visionBlocked: true, needsVisionConfig: true }) }).catch((e) => ({ error: String(e) }))
  try { fs.rmSync(vtmp, { recursive: true, force: true }) } catch {}
  // 第104轮（§19）：识图不可用时不再空手而归而是退回本地 OCR；本机未配置 OCR → local-ocr-unavailable 且提示含 vision-unavailable 说明
  check('100 识图：visionBlocked/needsVisionConfig 不再被当作有效画面观察（无本地 OCR 时明确提示）', vres && Array.isArray(vres.observations) && vres.observations.length === 0 && vres.errors && vres.errors.length === 1 && /vision-unavailable|local-ocr/.test(String(vres.errors[0].error) + ' ' + String(vres.message || vres.notice || '')), vres)
  check('100 识图：proofread 防幻觉守卫（全为配置引导 → 不写画面观察）', /guideRe = \/识图模型未配置\|未确认支持识图/.test(fs.readFileSync(path.join(APP, 'core', 'proofread.js'), 'utf8')) && /frameEvidence = ''/.test(fs.readFileSync(path.join(APP, 'core', 'proofread.js'), 'utf8')))
  check('100 扩展：网页内嗅探卡片/选择框 DOM 真正挂载 + 封面缩略图(poster/og:image) + popup 缩略图', /sb-ext-sniff/.test(extContent) && /sniffCard\.id = 'sb-ext-sniff'/.test(extContent) && /sniffChooser\.id = 'sb-ext-chooser'/.test(extContent) && /sb-ext-res-thumb/.test(extContent) && /og:image/.test(extContent) && /poster:/.test(extContent) && /res-thumb/.test(extPopup))
  check('100 扩展：popup/网页端处理入队与 perf-test-required 提示', /rr\.queued \?/.test(extPopup) && /perf-test-required/.test(extPopup) && /needTest/.test(extBg) && /message: data\.message/.test(extBg))

  /* ================= §3 prompt-098 文案降噪 ================= */
  const bodyAll = appjs + '\n' + html
  const removed = ['使用步骤：①添加资料', '模板 = 预设的产物结构', '直接输入问题即可', '放入课程记录、PDF', '先填标题并选择类型和模板', '这里只显示属于本项目的对话', '本地随手记，不会发给 AI', '以前导出、尚未登记到项目的文件', '项目：围绕一门课', '填 2 分钟，让生成的内容更贴合你', '影响生成的视角与称呼', '索引条数会在检查后显示在这里', '用于收集批注反馈', '按「主题 → 要点」重组', '一页纸复习卡：主旨', '诊断式建议：难度、易错点', '输入书名、作者或 ISBN 查找公开图书目录', '还没有对话，点右上角', '还没有产物。可点上面', '还没有笔记。记一条', '还没有项目。先在上面', '还没有学习项目，点上方', '决定例子深浅与前置知识', '名称必填；创建后项目会作为独立工作区', '选择要移入的活动项目']
  const hits = removed.filter((s) => bodyAll.includes(s))
  check('098 降噪：明确列举的冗余长句全部从源码删除（非 CSS 隐藏）', hits.length === 0, hits)
  check('098 降噪：保护正控仍在（#top-hint 隐私、AI 生成标识、AI 修改副作用、危险确认、AI 生成仅供参考）', /课程记录保存在本机；调用 AI 时会将相关片段发送给你配置的模型服务商/.test(html) && /本内容由 AI 生成，需人工核对/.test(appjs) && /将调用已配置的在线模型，结果保存为新版本/.test(appjs) && /移至系统回收站/.test(appjs) && /AI 生成内容仅供参考/.test(html))
  check('098 降噪：学习笔记保留短隐私提示（.proj-section-hint 仍存在供样式/测试）', /仅保存在本机，不会发送给 AI/.test(appjs) && /proj-section-hint/.test(appjs))

  /* ================= §4 性能门共享逻辑 ================= */
  const pr = require(path.join(APP, 'core', 'perf-runner.js'))
  const needEmpty = pr.evaluateNeedTest({})
  const needCold = pr.evaluateNeedTest({ perfTestedAt: 1, accelMode: 'auto', perfResult: { timing: 'cold', modes: [{ ok: true }] } })
  const needOk = pr.evaluateNeedTest({ perfTestedAt: 1, accelMode: 'gpu', perfResult: { timing: 'warm', modes: [{ ok: true, id: 'gpu', wall: 2 }, { ok: true, id: 'cpu', wall: 4 }], recommend: 'gpu' } })
  check('102§4 性能门：缺结果/冷计时(timing!=warm) → needTest=true；warm+modes 非空 → false', needEmpty.needTest === true && needCold.needTest === true && needOk.needTest === false && needOk.accelMode === 'gpu', { needEmpty: needEmpty.needTest, needCold: needCold.needTest, needOk: needOk.needTest, mode: needOk.accelMode })
  const best = pr.pickRecommendedMode({ modes: [{ id: 'cpu', ok: true, wall: 5 }, { id: 'gpu', ok: true, wall: 2 }] })
  const patch = pr.buildSavedPatch({ timing: 'warm', modes: [{ id: 'gpu', ok: true, wall: 2 }], recommend: 'gpu' }, { cpuName: 'c', gpuName: 'g' })
  check('102§4 性能门：推荐档选择与保存补丁含 perfTestedAt/accelMode/perfResult(timing=warm)', best === 'gpu' && patch.perfTestedAt > 0 && patch.accelMode === 'gpu' && patch.perfResult.timing === 'warm', { best, patch })
  check('102§4 渲染层：ensurePerfTested 统一守卫接入网址/本地/批量/录音停止转写；强制弹窗不可关/失败可关', /async function ensurePerfTested\(\)/.test(appjs) && (appjs.match(/await ensurePerfTested\(\)/g) || []).length >= 5 && /function openPerfModal\(opts\)/.test(appjs) && /if \(_perfForceMode && !_perfFailed\) return/.test(appjs) && /perfGateFinish\(true\)/.test(appjs) && /_perfFailed = true/.test(appjs))
  check('102§4 扩展侧：/ext/perfRun 与 /ext/perfState 接入 main + captureLesson 前强制性能门', /extServerInfo\.setPerfRunner\(extPerfRun, extPerfState\)/.test(fs.readFileSync(path.join(APP, 'main.js'), 'utf8')) && /perf-test-required/.test(fs.readFileSync(path.join(APP, 'core', 'extserver.js'), 'utf8')) && /needTest === true/.test(fs.readFileSync(path.join(APP, 'core', 'extserver.js'), 'utf8')))
  check('102§4 env:status 检测不阻塞主进程（无 detectInstallSync/execFileSync/注册表查询）', !/detectInstallSync\s*\(/.test(fs.readFileSync(path.join(APP, 'ipc', 'env.js'), 'utf8')) && !/execFileSync/.test(fs.readFileSync(path.join(APP, 'ipc', 'env.js'), 'utf8')))

  /* ================= §5 动画冲突 ================= */
  check('102§5：review 区不再对同一 pane 叠加 uiStaggerIn/uiStaggerOut（仅 pane 级 expertRunAnim）', !/if \(isReview && reviewEl\) \{\s*uiStaggerIn\(reviewEl/.test(appjs) && !/if \(reviewToReview && reviewEl\) \{\s*const panes = new Set\(\['outline-tree', 'summary-pane', 'advice-pane'\]\)\s*void uiStaggerOut\(reviewEl/.test(appjs) && /统一只由下方 pane 级 expertRunAnim 驱动进出场/.test(appjs))
  check('102§5：切换 summary/advice 不再触发导图 rAF refit；仅 map 触发', /if \(target === 'map'\) requestAnimationFrame\(\(\) => \{ if \(_raster/.test(appjs))

  console.log(`\n=== 第102轮 v1.15.5 静态+后端测试：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
