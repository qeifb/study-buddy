'use strict'

// 第101轮 v1.15.4 自动化（静态 + 后端单测）：
// C2 更名清零 / C3 配置系统环境入口与高级区清理 / N50 空壳检测 / N51 失败态与超时中止
// 运行：node tools/test-v1154.cjs
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
let pass = 0
let fail = 0
const rows = []
function check(name, cond, detail) {
  if (cond) { pass++; rows.push({ name, ok: true }); console.log('PASS  ' + name) }
  else { fail++; rows.push({ name, ok: false, detail }); console.log('FAIL  ' + name + ' — ' + String(detail === undefined ? '' : JSON.stringify(detail)).slice(0, 500)) }
}

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'vendor') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(js|cjs|mjs|html|css|ps1|py)$/i.test(e.name)) out.push(p)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const html = fs.readFileSync(path.join(APP, 'renderer', 'index.html'), 'utf8')
  const appjs = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
  const css = fs.readFileSync(path.join(APP, 'renderer', 'style.css'), 'utf8')
  const preload = fs.readFileSync(path.join(APP, 'preload.js'), 'utf8')
  const envjs = fs.readFileSync(path.join(APP, 'ipc', 'env.js'), 'utf8')
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(APP, 'package-lock.json'), 'utf8'))

  /* ---------- 静态：版本 / 更名 / 入口 ---------- */
  check('静态：版本 v1.15.4 同步', pkg.version === '1.15.4' && lock.version === '1.15.4' && lock.packages[''].version === '1.15.4', { pkg: pkg.version, lock: lock.version })

  const files = []
  walk(APP, files)
  walk(path.join(ROOT, 'tools'), files)
  const oldHits = []
  for (const f of files) {
    if (/test-/.test(path.basename(f))) continue // 测试脚本自身可包含旧词做断言
    const s = fs.readFileSync(f, 'utf8')
    if (/语音转文字环境|转写环境/.test(s)) oldHits.push(path.relative(ROOT, f))
  }
  check('静态 C2：app/ 与 tools/ 生产源码无「语音转文字环境/转写环境」旧文案', oldHits.length === 0, oldHits)
  check('静态 C2：index.html 显示「配置系统环境」与「下载引擎」主按钮', /class="ui-section-title">配置系统环境</.test(html) && /id="btn-env-setup"[^>]*>[\s\S]*?<span>下载引擎<\/span>/.test(html) && /aria-label="配置系统环境"/.test(html))
  check('静态 C2：旧 ID btn-setup-transcribe / modal-setup 保留兼容', /id="btn-setup-transcribe"/.test(html) && /id="modal-setup"/.test(html))
  check('静态 C3：面板列出 overall/items/日志/一键/重试/关闭', ['env-overall', 'env-items', 'env-log-details', 'setup-log', 'setup-result', 'btn-env-retry-failed', 'btn-env-setup-all', 'btn-close-setup'].every((id) => html.includes(`id="${id}"`)))
  check('静态 C3：下载引擎设置区整块移除（仅内置 yt-dlp 必需引擎，无策略下拉/关闭开关，也无 Ghost 检测开关）', !/other-adv-download|set-download-engine|btn-ghost-check|set-ghost-enabled|set-ghost-autostart|btn-env-goto/.test(html) && !/Ghost Downloader/.test(html) && !/engine-policy-row/.test(css))
  check('静态 C3：配置系统环境入口保留（转写环境按钮打开 setup 弹窗，弹窗含一键配置）', /id="btn-setup-transcribe"/.test(html) && /id="modal-setup"/.test(html) && /id="btn-env-setup-all"/.test(html))
  check('静态 C3：env IPC 5 通道与 preload 成对', ['env:status', 'env:setupAll', 'env:installItem', 'env:cancel'].every((c) => envjs.includes(`'${c}'`)) && /env:\s*\{[\s\S]*?status:[\s\S]*?setupAll:[\s\S]*?installItem:[\s\S]*?cancel:[\s\S]*?onEvent/.test(preload) && /env:setup-event/.test(envjs))
  check('静态 C3：一键流程不触碰 GPU/DirectML（env.js 无 accelMode/chk-accel/gpu 写入）', !/accelMode|chk-accel|set-gpu|gpu:/.test(envjs))
  check('静态 C3：渲染层实现一键/单项/重试/事件处理', /function runEnvSetupAll/.test(appjs) && /function runEnvInstallItem/.test(appjs) && /function handleEnvEvent/.test(appjs) && /function refreshEnvPanel/.test(appjs) && /btn-env-retry-failed/.test(appjs) && /item-failed/.test(appjs) && /item-skip/.test(appjs))
  check('静态 N51：失败清 lastStatus + 重试按钮 + 错误码', /_artState\.lastStatus = ''/.test(appjs) && /art-ai-revise-retry/.test(appjs) && /artAiReviseErrorLabel/.test(appjs) && /错误码：/.test(appjs) && /aiReviseFailed/.test(appjs))
  check('静态 N51：ai-revise 透传 AbortSignal 并落盘原始返回', /AbortController/.test(fs.readFileSync(path.join(APP, 'core', 'artifacts', 'ai-revise.js'), 'utf8')) && /signal: ac \? ac\.signal/.test(fs.readFileSync(path.join(APP, 'core', 'artifacts', 'ai-revise.js'), 'utf8')) && /ai-revise-last-raw\.json/.test(fs.readFileSync(path.join(APP, 'core', 'artifacts', 'ai-revise.js'), 'utf8')))
  check('静态 N52/N53/N54：样式修复块存在（flex-wrap 开关/页签换行/标题省略/脚注/矮视口/autoCollapse DIP）', /\.feature-switch-row\{display:flex;flex-wrap:wrap/.test(css) && /#expert-pick\.expert-pick\{flex-wrap:wrap/.test(css) && /\.project-page-title\{flex:1 1 auto;min-width:0;white-space:nowrap/.test(css) && /\.foot-note \.foot-hint-center\{flex:1 1 200px/.test(css) && /@media \(max-height: 520px\)/.test(css) && /autoCollapseDipMetrics/.test(appjs) && /src=\$\{m\.src\}/.test(appjs))
  check('静态 N54：设置切页签重置滚动位置', /切页签后把滚动容器回到顶部/.test(appjs) && /body\.scrollTop = 0/.test(appjs))

  /* ---------- 后端：N50 / N51 ---------- */
  const schema = require(path.join(APP, 'core', 'artifacts', 'schema.js'))
  const b1 = schema.normalizeBlock({ id: 'b_x0001', type: 'bullets', text: '', items: ['要点一', '要点二'], origin: 'inference' })
  check('N50：normalizeBlock 保留未知块级字段 items 并回填 text', Array.isArray(b1.attrs.items) && b1.attrs.items.length === 2 && /要点一/.test(b1.text))
  const b2 = schema.normalizeBlock({ id: 'b_x0002', type: 'bullets', text: '补充易错点：', attrs: { items: ['A', 'B'] } })
  check('N50：normalizeBlock 已有 attrs.items 且 text 有值时保持原样', b2.attrs.items.length === 2 && b2.text === '补充易错点：')

  const projects = require(path.join(APP, 'core', 'projects.js'))
  const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
  const rev = require(path.join(APP, 'core', 'artifacts', 'ai-revise.js'))
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1154-'))
  try {
    const dataDir = path.join(tmp, 'data')
    const pdeps = { dataDir, projectsRoot: path.join(dataDir, 'projects'), exportsDir: path.join(dataDir, 'exports'), logsDir: path.join(dataDir, 'log'), sourcesRoot: path.join(dataDir, 'sources') }
    const pr = projects.createProject({ name: 'v1154-ai', type: 'course' }, pdeps)
    const pid = pr.project.id
    const adviceDoc = {
      sections: [
        { id: 'sec_0001', key: 'plan', title: '复习路线', blocks: [{ id: 'b_plan01', type: 'paragraph', text: '第一阶段 2 小时', origin: 'source', anchors: [] }] },
      ],
      quiz: [],
    }
    const art = store.createArtifact(pid, { module: 'advice', title: 'advice', doc: adviceDoc }, pdeps)
    const aid = art.artifactId
    const baseDoc = (extraBlocks) => ({
      sections: [
        { id: 'sec_0001', key: 'plan', title: '复习路线', blocks: [{ id: 'b_plan01', type: 'paragraph', text: '第一阶段 1.5 小时', origin: 'source', anchors: [] }, ...extraBlocks] },
      ],
      quiz: [],
    })
    // 1) 空壳 bullets（仅引导语）→ ai-empty-shell，不写版本，原始返回落盘
    const shellChat = async () => JSON.stringify({ doc: baseDoc([{ id: 'b_shell01', type: 'bullets', text: '补充易错点（时间片轮转，素材未涉及，属通用操作系统知识）：', attrs: {}, origin: 'inference', anchors: [] }]), summary: '修改' })
    const rShell = await rev.aiRevise({ projectId: pid, artifactId: aid, instruction: '把第一阶段改成1.5小时并补充一条时间片轮转易错点' }, { ...pdeps, chat: shellChat })
    check('N50：只有引导语的 bullets 空壳被判失败（ai-empty-shell）且不写版本', rShell.ok === false && rShell.error === 'ai-empty-shell' && /缺少条目正文/.test(rShell.message || '') && store.getArtifact(pid, aid, 0, pdeps).versionMeta.version === 1, rShell)
    let rawFile = ''
    try { rawFile = fs.readFileSync(rShell.rawSaved, 'utf8') } catch {}
    check('N50/N51：模型原始返回已落盘 ai-revise-last-raw.json', /ai-revise-last-raw\.json$/.test(String(rShell.rawSaved || '')) && /补充易错点/.test(rawFile) && /ai-empty-shell/.test(rawFile), rShell.rawSaved)
    // 2) items 放在块级未知字段 → normalize 保留并成功
    const itemsChat = async () => JSON.stringify({ doc: baseDoc([{ id: 'b_shell02', type: 'bullets', text: '', items: ['时间片轮转：时间片过小导致上下文切换开销增大', '时间片过大退化为先来先服务'], origin: 'inference', anchors: [] }]), summary: '修改' })
    const rItems = await rev.aiRevise({ projectId: pid, artifactId: aid, instruction: '补充时间片轮转易错点' }, { ...pdeps, chat: itemsChat })
    check('N50：items 在块级未知字段时保留进 attrs 且不再判空壳，成功保存新版本', rItems.ok === true && rItems.changed === true && rItems.version === 2, rItems)
    // 3) 超时：AbortSignal 传给 chatFn 并在超时后 abort
    let gotSignal = null
    let aborted = false
    const slowChat = (payload) => {
      gotSignal = payload && payload.signal
      return new Promise((resolve) => {
        if (gotSignal) gotSignal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, error: 'aborted' }) })
      })
    }
    const t0 = Date.now()
    const rTo = await rev.aiRevise({ projectId: pid, artifactId: aid, instruction: '改成 1.6 小时' }, { ...pdeps, chat: slowChat, chatTimeoutMs: 120 })
    check('N51：ai-timeout 超时后通过 AbortSignal 中止底层请求并返回 ai-timeout', rTo.ok === false && rTo.error === 'ai-timeout' && gotSignal && typeof gotSignal.aborted === 'boolean' && aborted === true && Date.now() - t0 < 5000, { err: rTo.error, hasSignal: !!gotSignal, aborted, ms: Date.now() - t0 })
    check('N51：超时失败不写版本', store.getArtifact(pid, aid, 0, pdeps).versionMeta.version === 2)
    // 4) 非法 JSON 也落盘原始返回
    const badChat = async () => 'this is not json but model raw output 12345'
    const rBad = await rev.aiRevise({ projectId: pid, artifactId: aid, instruction: '改一下' }, { ...pdeps, chat: badChat })
    let badRaw = ''
    try { badRaw = fs.readFileSync(rBad.rawSaved, 'utf8') } catch {}
    check('N51：非法输出失败带可读错误且原始返回落盘', rBad.ok === false && rBad.error === 'ai-invalid-output' && /model raw output 12345/.test(badRaw), rBad)
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }

  console.log(`\n=== 第101轮 v1.15.4 静态+后端测试：PASS ${pass} / FAIL ${fail} ===`)
  process.exit(fail ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
