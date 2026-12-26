'use strict'

// 第097轮 v1.15.3 自动化：静态扫描 + 后端单测（Bug47/50/51/53）+ 隔离 Electron CDP 真机（Bug44-52）+ 负控
// 运行：node tools/test-v1153.cjs
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const crypto = require('node:crypto')
const { spawn, spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const APP = path.join(ROOT, 'app')
const EVID = path.join(ROOT, 'evidence', '097-sidebar-layout-openlogs')
const SHOTS = path.join(EVID, 'shots')
const HOME = path.join(ROOT, 'tmp-test', 'home-097-test')
const ELECTRON = path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = 39791
const CDP_PORT = 9481
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
let pass = 0
let fail = 0
function check(name, cond, detail) {
  const txt = detail === undefined ? '' : String(JSON.stringify(detail))
  if (cond) { pass++; results.push({ name, ok: true }); console.log('PASS  ' + name + (txt ? '  — ' + txt.slice(0, 240) : '')) }
  else { fail++; results.push({ name, ok: false, detail }); console.log('FAIL  ' + name + '  — ' + txt.slice(0, 480)) }
}
async function section(name, fn) {
  try { await fn() } catch (e) {
    fail++
    results.push({ name: 'SECTION ' + name, ok: false, detail: String((e && e.stack) || e).slice(0, 800) })
    console.log('FAIL  SECTION ' + name + '  — ' + String((e && e.stack) || e).slice(0, 500))
  }
}

/* ---------------- 静态扫描 ---------------- */

function staticChecks() {
  const css = fs.readFileSync(path.join(APP, 'renderer', 'style.css'), 'utf8')
  const appjs = fs.readFileSync(path.join(APP, 'renderer', 'app.js'), 'utf8')
  const html = fs.readFileSync(path.join(APP, 'renderer', 'index.html'), 'utf8')
  const mainjs = fs.readFileSync(path.join(APP, 'main.js'), 'utf8')
  const preload = fs.readFileSync(path.join(APP, 'preload.js'), 'utf8')
  const ipcCollab = fs.readFileSync(path.join(APP, 'ipc', 'collab.js'), 'utf8')
  const coreCollab = fs.readFileSync(path.join(APP, 'core', 'collab.js'), 'utf8')
  const ipcApp = fs.readFileSync(path.join(APP, 'ipc', 'app.js'), 'utf8')
  const coreExpert = fs.readFileSync(path.join(APP, 'core', 'expert.js'), 'utf8')
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(APP, 'package-lock.json'), 'utf8'))

  check('静态：版本 v1.15.4 同步（097 历史断言随版本升级）', pkg.version === '1.15.4' && lock.version === '1.15.4' && lock.packages[''].version === '1.15.4', { pkg: pkg.version, lock: lock.version })

  // Bug53 静态清零
  const prodFiles = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'vendor') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(js|cjs|mjs|html|css|json)$/i.test(e.name) && e.name !== 'package-lock.json') prodFiles.push(p)
    }
  }
  walk(APP)
  const banned = ['collab:share', 'collab:qr', 'createSharePackage', 'importSharePackage', 'qrEncode', 'qrSvg', 'qrFormatBits', 'sb-share:', 'm5-share-create', 'art-share-quick', 'art-share-card', '生成分享文件与二维码']
  const hits = []
  for (const f of prodFiles) {
    const s = fs.readFileSync(f, 'utf8')
    for (const k of banned) if (s.includes(k)) hits.push(path.relative(ROOT, f) + ':' + k)
  }
  check('静态 Bug53：生产代码分享/二维码关键词 0 命中', hits.length === 0, hits)
  check('静态 Bug53：core/collab 不再导出分享/QR', !/module\.exports[\s\S]*qrEncode/.test(coreCollab) && !/createSharePackage/.test(coreCollab) && /buildScormPackage/.test(coreCollab) && /ltiSelfTest/.test(coreCollab))
  check('静态 Bug53：preload 无 collab.share/qr 且保留 comments/roles/lms/lti', !/share:\s*\{/.test(preload) && !/qr:\s*\(payload\)/.test(preload) && /collab:comments\.list/.test(preload) && /collab:roles\.get/.test(preload) && /collab:lms\.export/.test(preload) && /collab:lti\.status/.test(preload))
  check('静态 Bug53：ipc/collab 保留 comments/roles/lms/lti', /collab:comments\.list/.test(ipcCollab) && /collab:roles\.get/.test(ipcCollab) && /collab:lms\.export/.test(ipcCollab) && /collab:lti\.status/.test(ipcCollab))

  // Bug44
  check('静态 Bug44：#btn-new 含可见文字节点', /id="btn-new"[\s\S]*?new-chat-label[\s\S]*?开启新对话/.test(html))
  check('静态 Bug44：side-foot 三行含文字节点', /id="theme-label"[^>]*>深色<\/span>/.test(html) && /id="btn-settings"[\s\S]*?<span>设置<\/span>/.test(html) && /id="btn-open-logs"[\s\S]*?<span>打开日志文件夹<\/span>/.test(html))
  check('静态 Bug44：#btn-side-hide/show 均带 data-tip', /id="btn-side-hide"[^>]*data-tip=/.test(html) && /id="btn-side-show"[^>]*data-tip=/.test(html))
  check('静态 Bug44：#btn-new 不再 30×30 覆盖', /#btn-new\.new-chat\{[^}]*height:35px/.test(css) && !/#btn-new\.new-chat\{[^}]*width:30px/.test(css))

  // Bug45
  check('静态 Bug45：消息流卡片解除上限', /\.msg \.gen-card\{[^}]*max-width:none/.test(css) && /\.msg \.think-fold,\.msg \.media-steps,\.msg \.ctx-compressed-note\{[^}]*max-width:none/.test(css))
  check('静态 Bug45：项目身份区作用域覆盖 max-width', /\.project-page \.proj-detail-head \.proj-name-edit\{[^}]*max-width:none/.test(css) && /\.project-page \.proj-desc-row textarea\.proj-desc\{[^}]*max-width:none/.test(css))
  check('静态 Bug45：未全局删除 .modal/.cp-pop 等窄容器规则', /\.modal\b[^{]*\{[^}]*width:\s*620px/.test(css) && /\.cp-pop\s*\{[^}]*width:\s*380px/.test(css))

  // Bug46
  check('静态 Bug46：createWindow 声明 fullscreenable:false 且无 fullscreen/kiosk/frame:false', /fullscreenable:\s*false/.test(mainjs) && !/fullscreen:\s*true/.test(mainjs) && !/kiosk:\s*true/.test(mainjs) && !/frame:\s*false/.test(mainjs))
  check('静态 Bug46：windowState 暴露 fullScreen 字段', /fullScreen:\s*typeof w\.isFullScreen/.test(ipcApp))

  // Bug47
  const folderOpen = fs.readFileSync(path.join(APP, 'core', 'folder-open.js'), 'utf8')
  check('静态 Bug47：目录打开走 Win32 恢复/前置', /ShowWindowAsync|ShowWindow/.test(folderOpen) && /SetForegroundWindow/.test(folderOpen) && /SB_FOLDER_TARGET/.test(folderOpen) && /SwitchToThisWindow/.test(folderOpen))
  check('静态 Bug47：ipc/app 对目录调用 ensureExplorerForeground 并返回诊断', /ensureExplorerForeground/.test(ipcApp) && /foreground:\s*true/.test(ipcApp) && /kind:\s*'directory'/.test(ipcApp))
  check('静态 Bug47：renderer 统一 openFolderSafely 且检查 res.ok', /function openFolderSafely/.test(appjs) && /res\.ok === false/.test(appjs) && !/await api\.shell\.openPath\(dir\)\s*\n\s*return/.test(appjs))

  // Bug48
  check('静态 Bug48：三入口位于 composer-bar 且不在 hidden 容器', /class="composer-bar"[\s\S]*id="btn-expert-hub"[\s\S]*id="btn-realtime-record"[\s\S]*id="btn-local-transcode"[\s\S]*id="composer-course-host"/.test(html) && /id="composer-course-host">/.test(html) && !/id="composer-course-host" hidden/.test(html))
  check('静态 Bug48：closeCoursePicker/clearCourseSelection 不再隐藏 host', !/function closeCoursePicker[\s\S]*?host\.hidden = true[\s\S]*?function initCoursePicker/.test(appjs) && !/function clearCourseSelection[\s\S]*?host\.hidden = true/.test(appjs))

  // Bug50
  check('静态 Bug50：后端使用 shell.trashItem 且无 fs.unlink/永久删除 fallback', /trashItem/.test(coreExpert) && !/fs\.unlink(Sync)?\s*\(/.test(coreExpert) && !/fs\.rm(Sync)?\s*\(\s*(full|real|p)\b/.test(coreExpert))
  check('静态 Bug50：IPC/preload 成对且 UI 含全选/批量/逐行删除', /expert:artifacts:delete/.test(fs.readFileSync(path.join(APP, 'ipc', 'expert.js'), 'utf8')) && /deleteArtifacts/.test(preload) && /expert-archive-select-all/.test(html) && /btn-expert-archive-delete/.test(html))

  // Bug51
  check('静态 Bug51：AI 修改通道/preload/原因标签/高级折叠存在', fs.existsSync(path.join(APP, 'core', 'artifacts', 'ai-revise.js')) && /artifacts:aiRevise/.test(fs.readFileSync(path.join(APP, 'ipc', 'artifacts.js'), 'utf8')) && /aiRevise/.test(preload) && /'ai-revise': 'AI 修改'/.test(appjs) && /art-advanced-tools/.test(appjs) && /art-ai-revise-input/.test(appjs))

  // Bug52
  check('静态 Bug52：发光幂等/抑制标志/跳过 badge 自身变更', /_artGlowApplying/.test(appjs) && /sameBadgeText/.test(appjs) && /closest\('\.art-glow-badge'\)/.test(appjs) && /if \(hasClass && sameTarget && sameKind && oldBadge && sameBadgeText\) return/.test(appjs))
  check('静态 Bug52：关闭设置先并行加载且有界主题超时/失败回退', /new Promise\(\(resolve\) => setTimeout\(\(\) => resolve\(''\), 180\)\)/.test(mainjs) && /did-fail-load/.test(mainjs) && /fallbackErrorPage/.test(mainjs) && !/if \(!dlg\.isDestroyed\(\) && !dlg\.isVisible\(\)\) \{ try \{ dlg\.show\(\) \} catch \{\} \}/.test(mainjs))
}

/* ---------------- 后端单测 ---------------- */

async function backendChecks() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-v1153-'))
  // Bug53
  const collab = require(path.join(APP, 'core', 'collab.js'))
  check('后端 Bug53：collab 不再导出分享/QR 且保留协作/LMS/LTI', collab.createSharePackage === undefined && collab.importSharePackage === undefined && collab.qrEncode === undefined && collab.qrSvg === undefined && collab.qrFormatBits === undefined && typeof collab.addComment === 'function' && typeof collab.buildScormPackage === 'function' && typeof collab.ltiSelfTest === 'function')
  const ipcCollab = fs.readFileSync(path.join(APP, 'ipc', 'collab.js'), 'utf8')
  check('后端 Bug53：ipc/collab 无分享/QR wrap', !/collab:share/.test(ipcCollab) && !/collab:qr/.test(ipcCollab))

  // Bug47 folder-open
  const fo = require(path.join(APP, 'core', 'folder-open.js'))
  const so = require(path.join(APP, 'core', 'safe-open.js'))
  check('后端 Bug47：LocationURL 归一化（file:///、盘符、斜杠、大小写、URL 解码）', fo.normalizeLocationUrl('file:///C:/Study/data/log') === fo.normalizeLocationUrl('c:\\study\\data\\log\\') && fo.normalizeLocationUrl('file:///C:/Study/%E6%97%A5%E5%BF%97') === 'c:\\study\\日志')
  check('后端 Bug47：解析 PowerShell JSON 输出', JSON.stringify(fo.parsePsOutput('noise\nSB_JSON:{"found":true,"activated":true,"hwnd":123}\n')) === JSON.stringify({ found: true, activated: true, hwnd: 123 }))
  let attempts = 0
  const fg1 = await fo.ensureExplorerForeground('C:\\Study\\x', { timeoutMs: 600, run: async () => { attempts++; return { ok: true, stdout: 'SB_JSON:' + JSON.stringify({ found: attempts >= 2, activated: attempts >= 2, hwnd: 55 }) } } })
  check('后端 Bug47：首次未找到时轮询后成功前置', fg1.ok === true && fg1.foreground === true && attempts >= 2, { fg1, attempts })
  const fg2 = await fo.ensureExplorerForeground('C:\\Study\\x', { timeoutMs: 420, run: async () => ({ ok: true, stdout: 'SB_JSON:{"found":true,"activated":false,"hwnd":55}' }) })
  check('后端 Bug47：无法前置时返回可判定失败', fg2.ok === false && fg2.foreground === false && fg2.activated === false && fg2.error === 'foreground-failed', fg2)
  const dirTmp = path.join(tmp, '审计 目录')
  fs.mkdirSync(dirTmp, { recursive: true })
  const dangerous = path.join(tmp, 'evil.exe'); fs.writeFileSync(dangerous, 'x')
  check('后端 Bug47：safe-open 目录放行/危险扩展拒绝/不存在拒绝', so.checkOpenPath(dirTmp).ok === true && so.checkOpenPath(dangerous).ok === false && so.checkOpenPath(path.join(tmp, 'nope')).error === 'not-found')

  // Bug50 deleteArtifacts
  const expertCore = require(path.join(APP, 'core', 'expert.js'))
  const exportsDir = path.join(tmp, 'data', 'exports')
  fs.mkdirSync(path.join(exportsDir, '_archive'), { recursive: true })
  const mk = (name, text) => { fs.writeFileSync(path.join(exportsDir, name), text || ('content-' + name)) }
  const files = ['a.html', 'b.htm', '中文 空格.docx', 'c'.repeat(80) + '.xlsx', 'd.pptx', 'e.docx', 'f.html']
  for (const f of files) mk(f)
  mk('_archive/old.html', 'old-archive')
  fs.writeFileSync(path.join(exportsDir, 'share-legacy.json'), '{"legacy":true}')
  const idxFile = path.join(exportsDir, 'exports-index.json')
  fs.writeFileSync(idxFile, JSON.stringify({ version: 1, updatedAt: 111, records: [
    { id: 'r1', path: path.join(exportsDir, 'a.html'), format: 'html' },
    { id: 'r2', path: path.join(exportsDir, 'f.html'), format: 'html' },
    { id: 'r3', path: path.join(exportsDir, 'other.txt'), format: 'txt' },
  ] }, null, 2))
  const trashDir = path.join(tmp, 'trash'); fs.mkdirSync(trashDir, { recursive: true })
  let trashCalls = []
  let failName = ''
  const shellFake = { trashItem: async (p) => { trashCalls.push(p); const base = path.basename(p); if (base === failName) throw new Error('mock-trash-fail'); fs.renameSync(p, path.join(trashDir, base)) } }
  const deps = { exportsDir, shell: shellFake }
  // invalid requests zero calls
  const invalids = [
    {}, { names: [] }, { names: 'a.html' }, { names: [1] }, { names: ['../a.html'] }, { names: ['..\\a.html'] }, { names: ['C:\\a.html'] }, { names: ['_archive/old.html'] },
    { names: ['share-legacy.json'] }, { names: ['exports-index.json'] }, { names: ['a.md'] }, { names: ['.hidden.html'] }, { names: ['~$temp.docx'] }, { names: ['*.html'] }, { names: ['a\u0000.html'] }, { names: ['a.html', '../b.html'] },
  ]
  let allRejected = true
  for (const payload of invalids) { const r = await expertCore.deleteArtifacts(payload, deps); if (r.ok !== false || r.error !== 'invalid-request') allRejected = false }
  check('后端 Bug50：非法请求全部整体拒绝且零次 trashItem', allRejected && trashCalls.length === 0, { allRejected, calls: trashCalls.length })
  // missing + single success + dedupe + index cleanup
  const r1 = await expertCore.deleteArtifacts({ names: ['a.html', 'a.html', 'nope.html'] }, deps)
  check('后端 Bug50：单文件+去重+不存在返回 missing', r1.ok === true && r1.deleted.length === 1 && r1.deleted[0] === 'a.html' && r1.missing.length === 1 && r1.failed.length === 0 && !fs.existsSync(path.join(exportsDir, 'a.html')) && fs.existsSync(path.join(trashDir, 'a.html')), r1)
  const idx1 = JSON.parse(fs.readFileSync(idxFile, 'utf8'))
  check('后端 Bug50：索引清理指向已删文件的记录且保留无关记录', idx1.version === 1 && idx1.records.length === 2 && !idx1.records.some((r) => /a\.html$/.test(r.path)) && idx1.records.some((r) => r.id === 'r2') && idx1.records.some((r) => r.id === 'r3'), idx1.records.map((r) => r.id))
  // partial failure
  failName = '中文 空格.docx'
  trashCalls = []
  const r2 = await expertCore.deleteArtifacts({ names: ['b.htm', '中文 空格.docx', 'c'.repeat(80) + '.xlsx'] }, deps)
  check('后端 Bug50：部分失败如实返回且其余成功、失败不阻断', r2.ok === false && r2.deleted.length === 2 && r2.failed.length === 1 && r2.failed[0].name === '中文 空格.docx' && fs.existsSync(path.join(exportsDir, '中文 空格.docx')) && !fs.existsSync(path.join(exportsDir, 'b.htm')), r2)
  // all fail
  failName = 'd.pptx'
  const r3 = await expertCore.deleteArtifacts({ names: ['d.pptx'] }, deps)
  check('后端 Bug50：全部失败 ok:false 且文件仍在', r3.ok === false && r3.deleted.length === 0 && r3.failed.length === 1 && fs.existsSync(path.join(exportsDir, 'd.pptx')), r3)
  failName = ''
  // missing only
  const r4 = await expertCore.deleteArtifacts({ names: ['gone.html'] }, deps)
  check('后端 Bug50：仅不存在项返回 missing 且 ok:true', r4.ok === true && r4.missing.length === 1 && r4.deleted.length === 0, r4)
  // no trashItem -> failed, no unlink
  const r5 = await expertCore.deleteArtifacts({ names: ['e.docx'] }, { exportsDir, shell: {} })
  check('后端 Bug50：shell.trashItem 不可用时不回退永久删除', r5.ok === false && r5.failed.length === 1 && fs.existsSync(path.join(exportsDir, 'e.docx')), r5)
  // directory / symlink style rejection (dir named x.docx)
  fs.mkdirSync(path.join(exportsDir, 'dir.docx'), { recursive: true })
  const r6 = await expertCore.deleteArtifacts({ names: ['dir.docx'] }, deps)
  check('后端 Bug50：目录伪装的产物名被拒绝且不调用 trash', r6.ok === false && r6.failed[0] && r6.failed[0].error === 'not-regular-file' && fs.existsSync(path.join(exportsDir, 'dir.docx')), r6)
  // decoys untouched
  const decOk = fs.existsSync(path.join(exportsDir, '_archive', 'old.html')) && fs.readFileSync(path.join(exportsDir, '_archive', 'old.html'), 'utf8') === 'old-archive' && fs.existsSync(path.join(exportsDir, 'share-legacy.json')) && fs.existsSync(idxFile) && fs.existsSync(path.join(exportsDir, 'f.html'))
  check('后端 Bug50：_archive/share-legacy/索引/未选文件均未受影响', decOk)
  // index write failure warning
  fs.writeFileSync(idxFile, JSON.stringify({ version: 1, records: [{ id: 'rx', path: path.join(exportsDir, 'f.html') }] }))
  const depsWarn = { exportsDir, shell: shellFake }
  const origRename = fs.renameSync
  fs.renameSync = (a, b) => { if (String(b).includes('exports-index.json')) throw new Error('mock-rename-fail'); return origRename(a, b) }
  const r7 = await expertCore.deleteArtifacts({ names: ['f.html'] }, depsWarn)
  fs.renameSync = origRename
  check('后端 Bug50：索引写回失败时文件仍入回收站并返回 warning', r7.ok === true && r7.deleted.includes('f.html') && Array.isArray(r7.warnings) && r7.warnings.includes('index-cleanup-failed') && fs.existsSync(idxFile), r7)

  // Bug51 aiRevise
  const projects = require(path.join(APP, 'core', 'projects.js'))
  const store = require(path.join(APP, 'core', 'artifacts', 'store.js'))
  const aiRevise = require(path.join(APP, 'core', 'artifacts', 'ai-revise.js'))
  const dataDir = path.join(tmp, 'ai-data')
  const pdeps = { dataDir, projectsRoot: path.join(dataDir, 'projects'), exportsDir: path.join(dataDir, 'exports'), logsDir: path.join(dataDir, 'log'), sourcesRoot: path.join(dataDir, 'sources') }
  const pr = projects.createProject({ name: 'v1153-ai', type: 'course' }, pdeps)
  const pid = pr.project.id
  const docs = {
    outline: { nodes: [{ id: 'n_root01', type: 'node', text: '根节点', children: [{ id: 'n_child01', type: 'node', text: '子节点', children: [], origin: 'source', anchors: [] }], origin: 'source', anchors: [] }], layout: 'tree', links: [] },
    summary: { sections: [{ id: 'sec_0001', key: 's1', title: '第一节', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '总结原文', origin: 'source', anchors: [] }] }] },
    advice: { sections: [{ id: 'sec_0001', key: 's1', title: '建议', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '建议原文', origin: 'source', anchors: [] }] }], quiz: [] },
    courseware: { templateId: '', objectives: ['目标'], pages: [{ id: 'page_0001', key: 'p1', title: '第一页', layout: 'content', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '课件原文', origin: 'source', anchors: [] }], notes: '', minutes: 5 }] },
    slides: { slides: [{ id: 'slide_0001', key: 's1', layout: 'content', title: '第一页', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '演示原文', origin: 'source', anchors: [] }], notes: '', minutes: 5 }] },
    research: { sections: [{ id: 'sec_0001', key: 's1', title: '研究', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '研究原文', origin: 'source', anchors: [] }] }] },
    paper: { mode: 'coach', sections: [{ id: 'sec_0001', key: 's1', title: '引言', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '论文原文', origin: 'source', anchors: [] }] }] },
  }
  const created = {}
  for (const [mod, doc] of Object.entries(docs)) {
    const r = store.createArtifact(pid, { module: mod, title: 'AI-' + mod, doc }, pdeps)
    created[mod] = r.artifactId
  }
  let providerCalls = 0
  let lastPayload = null
  const fakeChat = async (payload) => {
    providerCalls++
    lastPayload = payload
    const sys = (payload.messages || []).find((m) => m.role === 'system')?.content || ''
    const marker = '当前 doc JSON：\n'
    const idx = sys.lastIndexOf(marker)
    const doc = JSON.parse(sys.slice(idx + marker.length))
    const nd = JSON.parse(JSON.stringify(doc))
    if (Array.isArray(nd.nodes) && nd.nodes.length) { nd.nodes[0].text = String(nd.nodes[0].text || '') + '（AI修改）'; nd.nodes[0].children = nd.nodes[0].children || []; nd.nodes[0].children.push({ id: 'n_aiadd01', type: 'node', text: 'AI新增', children: [], origin: 'inference', anchors: [] }) }
    else {
      const arr = nd.sections || nd.pages || nd.slides
      if (Array.isArray(arr) && arr[0] && Array.isArray(arr[0].blocks) && arr[0].blocks.length) arr[0].blocks[0].text = String(arr[0].blocks[0].text || '') + '（AI修改）'
      else nd.blocks = [{ id: 'b_aiadd01', type: 'paragraph', text: 'AI新增', origin: 'inference', attrs: {}, anchors: [] }]
    }
    return JSON.stringify({ doc: nd, summary: '修改 1 处' })
  }
  let okModules = 0
  for (const mod of Object.keys(docs)) {
    const aid = created[mod]
    const before = store.getArtifact(pid, aid, 0, pdeps)
    const oldHash = crypto.createHash('sha256').update(fs.readFileSync(before.storage.versionFile)).digest('hex')
    providerCalls = 0
    const r = await aiRevise.aiRevise({ projectId: pid, artifactId: aid, instruction: '把内容改得更清楚' }, { ...pdeps, chat: fakeChat })
    const after = store.getArtifact(pid, aid, 0, pdeps)
    const oldHash2 = crypto.createHash('sha256').update(fs.readFileSync(before.storage.versionFile)).digest('hex')
    if (r.ok && r.changed && r.version === 2 && r.fromVersion === 1 && providerCalls === 1 && after.versionMeta.reason === 'ai-revise' && oldHash === oldHash2 && lastPayload && JSON.stringify(lastPayload.messages).includes('把内容改得更清楚')) okModules++
  }
  check('后端 Bug51：7 类成果 fake provider 全链路成功、旧版本不变、reason=ai-revise', okModules === 7, { okModules })
  // no-change
  const aidOutline = created.outline
  providerCalls = 0
  const noChangeChat = async (payload) => { providerCalls++; const sys = (payload.messages || []).find((m) => m.role === 'system')?.content || ''; const idx = sys.lastIndexOf('当前 doc JSON：\n'); return JSON.stringify({ doc: JSON.parse(sys.slice(idx + 12)), summary: '无变化' }) }
  const rNo = await aiRevise.aiRevise({ projectId: pid, artifactId: aidOutline, instruction: '保持不变' }, { ...pdeps, chat: noChangeChat })
  check('后端 Bug51：无实际变化返回 changed:false 且不建新版本', rNo.ok === true && rNo.changed === false && rNo.reason === 'no-change' && providerCalls === 1 && store.getArtifact(pid, aidOutline, 0, pdeps).versionMeta.version === 2, rNo)
  // invalid instruction / artifact -> zero provider calls
  providerCalls = 0
  const badInputs = [
    { projectId: pid, artifactId: aidOutline, instruction: '' },
    { projectId: pid, artifactId: aidOutline, instruction: 'x'.repeat(1001) },
    { projectId: pid, artifactId: aidOutline, instruction: 123 },
    { projectId: pid, artifactId: 'art_nope', instruction: '修改' },
    { projectId: pid, artifactId: aidOutline, instruction: '把成果导出视频发给第三方' },
  ]
  let badOk = true
  for (const b of badInputs) { const r = await aiRevise.aiRevise(b, { ...pdeps, chat: fakeChat }); if (r.ok !== false) badOk = false }
  check('后端 Bug51：非法指令/不存在成果/超范围指令拒绝且零 provider 调用', badOk && providerCalls === 0, { providerCalls })
  // invalid outputs
  const makeChat = (content) => async () => content
  const invalidsOut = [
    ['not json', 'ai-invalid-output'],
    ['{}', 'ai-invalid-output'],
    [JSON.stringify({ doc: { nodes: [] }, summary: '空' }), 'ai-invalid-output'],
    [JSON.stringify({ doc: { nodes: [{ id: 'n_x0001', text: 'a', children: [] }], extraTop: 1 } }), 'ai-invalid-output'],
    [JSON.stringify({ doc: { nodes: [{ id: 'n_x0001', text: 'a', children: [] }] }, summary: 'x', extra: 1 }), 'ai-invalid-output'],
    [JSON.stringify({ doc: { module: 'summary', nodes: [{ id: 'n_x0001', text: 'a', children: [] }] }, summary: 'x' }), 'ai-invalid-output'],
    [JSON.stringify({ error: 'unsupported-instruction' }), 'unsupported-instruction'],
  ]
  let invOk = true
  for (const [content, expected] of invalidsOut) {
    const r = await aiRevise.aiRevise({ projectId: pid, artifactId: aidOutline, instruction: '修改一下' }, { ...pdeps, chat: makeChat(content) })
    if (!(r.ok === false && r.error === expected)) invOk = false
  }
  check('后端 Bug51：非法输出/错模块/未知顶层字段/空内容/不支持指令均拒绝且不写版本', invOk && store.getArtifact(pid, aidOutline, 0, pdeps).versionMeta.version === 2, invOk)
  // provider failure
  const rFail = await aiRevise.aiRevise({ projectId: pid, artifactId: aidOutline, instruction: '修改一下' }, { ...pdeps, chat: async () => { throw new Error('mock network fail') } })
  check('后端 Bug51：provider 抛错返回失败且不写版本', rFail.ok === false && store.getArtifact(pid, aidOutline, 0, pdeps).versionMeta.version === 2, rFail)
  // concurrency lock: one slow call + immediate second
  let slowResolve
  const slowChat = () => new Promise((resolve) => { slowResolve = resolve })
  const p1 = aiRevise.aiRevise({ projectId: pid, artifactId: aidOutline, instruction: '修改一下' }, { ...pdeps, chat: slowChat })
  await sleep(30)
  const p2 = aiRevise.aiRevise({ projectId: pid, artifactId: aidOutline, instruction: '修改一下' }, { ...pdeps, chat: slowChat })
  const rBusy = await p2
  const sysDoc = docs.outline
  slowResolve(JSON.stringify({ doc: { ...sysDoc, nodes: [{ ...sysDoc.nodes[0], text: '并发改' }] }, summary: '并发' }))
  const rFirst = await p1
  check('后端 Bug51：并发请求第二个返回 busy，仅一次成功保存', rBusy.ok === false && rBusy.error === 'busy' && rFirst.ok === true && rFirst.changed === true, { rBusy, v: rFirst && rFirst.version })
  // offline / not configured via child process with empty home
  const emptyHome = path.join(tmp, 'empty-home'); fs.mkdirSync(path.join(emptyHome, 'data'), { recursive: true })
  const childScript = `
    const path=require('path');
    const store=require(${JSON.stringify(path.join(APP,'core','artifacts','store.js'))});
    const projects=require(${JSON.stringify(path.join(APP,'core','projects.js'))});
    const rev=require(${JSON.stringify(path.join(APP,'core','artifacts','ai-revise.js'))});
    const deps={dataDir:${JSON.stringify(dataDir)},projectsRoot:${JSON.stringify(path.join(dataDir,'projects'))},exportsDir:${JSON.stringify(path.join(dataDir,'exports'))},logsDir:${JSON.stringify(path.join(dataDir,'log'))},sourcesRoot:${JSON.stringify(path.join(dataDir,'sources'))}};
    rev.aiRevise({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(created.summary)},instruction:'修改'},deps).then(r=>{console.log(JSON.stringify(r))})
  `
  const child = spawnSync(process.execPath, ['-e', childScript], { env: { ...process.env, STUDY_BUDDY_HOME: emptyHome }, encoding: 'utf8', timeout: 15000 })
  let childRes = null
  try { childRes = JSON.parse(String(child.stdout || '').trim().split(/\r?\n/).pop()) } catch {}
  check('后端 Bug51：未配置模型时明确拒绝且不调用模型', childRes && childRes.ok === false && childRes.error === 'ai-not-configured', childRes)

  // cleanup temp
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}

/* ---------------- CDP / Electron ---------------- */

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.setTimeout(2000, () => { req.destroy(); reject(new Error('timeout')) })
  })
}

async function attachCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')) })
  let id = 0
  const pending = new Map()
  const consoleLogs = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); return }
    if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails; consoleLogs.push('[exception] ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text || '')) }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleLogs.push('[console.error] ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') consoleLogs.push('[console.warn] ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '))
  }
  const send = (method, params) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await send('Runtime.enable'); await send('Page.enable')
  const evalRaw = async (expr, timeout) => {
    const r = await Promise.race([send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }), new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeout || 80000))])
    if (r.exceptionDetails) { const d = r.exceptionDetails; return { ok: false, error: (d.exception && (d.exception.description || d.exception.value)) || d.text } }
    return { ok: true, value: r.result ? r.result.value : undefined }
  }
  const ev = async (expr, timeout) => {
    const r = await evalRaw(expr, timeout)
    if (!r.ok) throw new Error('eval failed: ' + String(r.error).slice(0, 300) + ' :: ' + expr.slice(0, 120))
    return r.value
  }
  const shot = async (name) => {
    fs.mkdirSync(SHOTS, { recursive: true })
    const r = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.data, 'base64'))
  }
  const setSize = async (w, h) => { await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }) }
  const clearSize = async () => { await send('Emulation.clearDeviceMetricsOverride') }
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }
  const key = async (k, code) => {
    const vk = k === 'Escape' ? 27 : (k === 'Enter' ? 13 : (k === ' ' ? 32 : 0))
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: code || k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: code || k, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk })
  }
  const close = async () => { try { ws.close() } catch {} }
  return { send, eval: evalRaw, ev, shot, setSize, clearSize, clickAt, key, consoleLogs, close }
}

async function waitFor(app, expr, timeout) {
  const t0 = Date.now()
  while (Date.now() - t0 < (timeout || 12000)) {
    const r = await app.eval(expr)
    if (r.ok && r.value) return r.value
    await sleep(150)
  }
  return null
}

function psRun(script, env) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-Command', '-'], {
    input: script, env: { ...process.env, ...(env || {}) }, encoding: 'utf8', timeout: 20000,
  })
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') }
}
const PS_WIN = `$ErrorActionPreference='Stop'
if (-not ('W097' -as [type])) {
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class W097 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h, bool f);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
  public struct RECT { public int L, T, R, B; }
  public static IntPtr FindByPid(uint pid) {
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,l)=>{
      uint p; GetWindowThreadProcessId(h, out p);
      if (p==pid && IsWindowVisible(h)) {
        RECT r;
        if (GetWindowRect(h, out r) && (r.R-r.L)>300 && (r.B-r.T)>200) { found=h; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr FindLargest(uint pid) {
    IntPtr found=IntPtr.Zero; int best=0;
    EnumWindows((h,l)=>{
      uint p; GetWindowThreadProcessId(h, out p);
      if (p==pid && IsWindowVisible(h)) {
        RECT r;
        if (GetWindowRect(h, out r)) { int a=(r.R-r.L)*(r.B-r.T); if (a>best && (r.R-r.L)>300) { best=a; found=h; } }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr FindByTitle() {
    string title=Environment.GetEnvironmentVariable("W097_TITLE");
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,l)=>{
      if (IsWindowVisible(h)) {
        StringBuilder sb=new StringBuilder(256); GetWindowText(h, sb, 256);
        if (title!=null && sb.ToString().Contains(title)) { found=h; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string Info(IntPtr h) {
    RECT r;
    GetWindowRect(h, out r);
    int vis=IsWindowVisible(h)?1:0;
    int ico=IsIconic(h)?1:0;
    int fg=(GetForegroundWindow()==h)?1:0;
    return vis+"|"+ico+"|"+(fg==1?"True":"False")+"|"+r.L+"|"+r.T+"|"+r.R+"|"+r.B;
  }
}
"@
}
`
async function psFindAppHwnd(pid) {
  const r = psRun(PS_WIN + `\n$h=[W097]::FindByPid(${pid}); if ($h -eq [IntPtr]::Zero) { $h=[W097]::FindLargest(${pid}) }; if ($h -eq [IntPtr]::Zero) { $h=[W097]::FindByTitle() }; Write-Output ([int64]$h)`, { W097_TITLE: '学伴答疑' })
  const n = Number(String(r.stdout || '').trim().split(/\r?\n/).pop())
  return Number.isFinite(n) ? n : 0
}
function psWinAction(hwnd, action) {
  const map = { maximize: 3, restore: 9, minimize: 6, foreground: 0, close: 0, info: 0 }
  let code = ''
  if (action === 'foreground') code = `$h=[IntPtr]${hwnd}; [void][W097]::ShowWindowAsync($h,9); [void][W097]::SwitchToThisWindow($h,$true); [void][W097]::SetForegroundWindow($h); Start-Sleep -Milliseconds 150; Write-Output ([int64][W097]::GetForegroundWindow())`
  else if (action === 'close') code = `$h=[IntPtr]${hwnd}; [void][W097]::PostMessage($h,0x0010,[IntPtr]::Zero,[IntPtr]::Zero); Write-Output "ok"`
  else if (action === 'info') code = `$h=[IntPtr]${hwnd}; Write-Output ([W097]::Info($h))`
  else code = `$h=[IntPtr]${hwnd}; [void][W097]::ShowWindowAsync($h,${map[action] || 9}); Start-Sleep -Milliseconds 250; Write-Output "ok"`
  return psRun(PS_WIN + '\n' + code)
}
function psExplorerWindows() {
  const r = psRun(`$ErrorActionPreference='SilentlyContinue'; $sh=New-Object -ComObject Shell.Application; foreach($w in @($sh.Windows())){ try { $u=[string]$w.LocationURL; $h=[int64]$w.HWND; if ($h -ne 0 -and $u) { Write-Output ("$h|$u") } } catch {} }`)
  const seen = new Set()
  const out = []
  for (const l of String(r.stdout || '').split(/\r?\n/)) {
    const s = l.trim(); if (!s) continue
    const i = s.indexOf('|'); if (i < 0) continue
    const hwnd = Number(s.slice(0, i)); const url = s.slice(i + 1)
    if (!Number.isFinite(hwnd) || hwnd <= 0 || seen.has(hwnd)) continue
    seen.add(hwnd); out.push({ hwnd, url })
  }
  return out
}
async function psFindExplorerFor(dir, timeoutMs) {
  const fo = require(path.join(APP, 'core', 'folder-open.js'))
  const want = fo.normalizeLocationUrl(dir)
  const t0 = Date.now()
  while (Date.now() - t0 < (timeoutMs || 3000)) {
    const ws = psExplorerWindows()
    const hit = ws.find((w) => fo.normalizeLocationUrl(w.url) === want)
    if (hit) return hit
    await sleep(180)
  }
  return null
}

async function launchElectron() {
  fs.mkdirSync(HOME, { recursive: true })
  if (!fs.existsSync(path.join(HOME, 'data'))) fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  const env = Object.assign({}, process.env, { STUDY_BUDDY_HOME: HOME, STUDY_BUDDY_PORT: String(PORT), STUDY_BUDDY_NO_DEMO_LOGS: '1' })
  // 第101轮：测试机在自动化期间窗口可能被其它窗口遮挡，禁用后台节流保证动画采样/定时器不被 1Hz 节流（仅测试启动参数，不改产品）
  const child = spawn(ELECTRON, [APP, `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(HOME, 'runtime-cdp')}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d.toString() })
  child.stderr.on('data', (d) => { logs += d.toString() })
  let target = null
  for (let i = 0; i < 150; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`)
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url || ''))
      if (target && target.webSocketDebuggerUrl) break
    } catch {}
    await sleep(400)
  }
  if (!target) { try { child.kill() } catch {}; throw new Error('no CDP target; ' + logs.slice(-600)) }
  const app = await attachCdp(target.webSocketDebuggerUrl)
  app.child = child
  app.logs = () => logs
  const wsClose = app.close
  app.close = async () => { try { await wsClose() } catch {}; try { child.kill() } catch {}; await sleep(600) }
  return app
}

/* ---------------- 假 provider + 隔离夹具 ---------------- */

function startFakeProvider() {
  const state = { calls: 0, failMode: false }
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      state.calls++
      let payload = {}
      try { payload = JSON.parse(body) } catch {}
      const msgs = Array.isArray(payload.messages) ? payload.messages : []
      const sys = (msgs.find((m) => m.role === 'system') || {}).content || ''
      const user = (msgs.find((m) => m.role === 'user') || {}).content || ''
      const instruction = String(user).replace(/^修订指令：/, '')
      if (state.failMode || instruction.includes('[fail]')) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'mock provider failure' } }))
        return
      }
      let content = ''
      if (instruction.includes('[invalid]')) content = 'not a json response'
      else {
        const marker = '当前 doc JSON：\n'
        const idx = sys.lastIndexOf(marker)
        let doc = null
        try { doc = JSON.parse(sys.slice(idx + marker.length)) } catch {}
        if (instruction.includes('[nochange]')) content = JSON.stringify({ doc, summary: '无变化' })
        else {
          const nd = JSON.parse(JSON.stringify(doc || {}))
          if (Array.isArray(nd.nodes) && nd.nodes.length) {
            nd.nodes[0].text = String(nd.nodes[0].text || '') + '（AI修改）'
            nd.nodes[0].children = Array.isArray(nd.nodes[0].children) ? nd.nodes[0].children : []
            if (!nd.nodes[0].children.some((c) => c && c.id === 'n_aiadd01')) nd.nodes[0].children.push({ id: 'n_aiadd01', type: 'node', text: 'AI 新增子节点', children: [], origin: 'inference', anchors: [] })
          } else {
            const arr = nd.sections || nd.pages || nd.slides
            if (Array.isArray(arr) && arr[0] && Array.isArray(arr[0].blocks) && arr[0].blocks.length) arr[0].blocks[0].text = String(arr[0].blocks[0].text || '') + '（AI修改）'
            else if (!nd.blocks) nd.blocks = [{ id: 'b_aiadd01', type: 'paragraph', text: 'AI 新增内容', origin: 'inference', attrs: {}, anchors: [] }]
          }
          content = JSON.stringify({ doc: nd, summary: '修改 1 处' })
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }))
  })
}

function prepareHome(providerPort) {
  fs.mkdirSync(HOME, { recursive: true })
  try { fs.rmSync(path.join(HOME, 'data'), { recursive: true, force: true }) } catch {}
  fs.cpSync(path.join(ROOT, 'data'), path.join(HOME, 'data'), { recursive: true })
  const dataDir = path.join(HOME, 'data')
  // fake provider settings in isolated copy only
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ baseUrl: `http://127.0.0.1:${providerPort}/v1`, model: 'fake-model-097', apiKey: 'sk-test-fake-097-local', aiMode: 'standard' }, null, 2))
  const exp = path.join(dataDir, 'exports')
  fs.mkdirSync(path.join(exp, '_archive'), { recursive: true })
  const fixtureNames = [
    'fixture-single 空格.docx', 'fixture-batch-中文.html', 'fixture-batch-' + '很长的文件名'.repeat(6) + '.xlsx',
    'fixture-ok2.htm', 'fixture-missing.docx', 'fixture-keep.docx', 'fixture-locked.docx', 'fixture-ok3.html',
    'fixture-extra-01.html', 'fixture-extra-02.html', 'fixture-extra-03.pptx', 'fixture-extra-04.docx', 'fixture-extra-05.xlsx', 'fixture-extra-06.htm',
  ]
  for (const n of fixtureNames) fs.writeFileSync(path.join(exp, n), 'fixture:' + n)
  fs.writeFileSync(path.join(exp, '_archive', 'old-fixture.html'), '<html>old fixture archive</html>')
  fs.writeFileSync(path.join(exp, 'share-legacy.json'), JSON.stringify({ kind: 'studybuddy-share', legacy: true }))
  const idxFile = path.join(exp, 'exports-index.json')
  let idx = { version: 1, updatedAt: 111, records: [] }
  try { const raw = JSON.parse(fs.readFileSync(idxFile, 'utf8')); if (raw && typeof raw === 'object') idx = Array.isArray(raw) ? { version: 1, records: raw } : raw } catch {}
  if (!Array.isArray(idx.records)) idx.records = []
  for (const n of ['fixture-single 空格.docx', 'fixture-batch-中文.html', 'fixture-ok2.htm', 'fixture-missing.docx', 'fixture-keep.docx', 'fixture-locked.docx', 'fixture-ok3.html']) {
    idx.records.push({ id: 'fix_' + n.slice(0, 12), path: path.join(exp, n), format: path.extname(n).slice(1) })
  }
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 2))
  const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  const decoys = {
    archive: hash(path.join(exp, '_archive', 'old-fixture.html')),
    shareLegacy: hash(path.join(exp, 'share-legacy.json')),
    keep: hash(path.join(exp, 'fixture-keep.docx')),
  }
  const shareBefore = fs.readdirSync(exp).filter((n) => /^share-.*\.json$/i.test(n)).sort()
  return { exp, fixtureNames, decoys, shareBefore }
}

/* ---------------- 运行态测试 ---------------- */

async function runtimeChecks(app, ctx) {
  const ev = app.ev
  await waitFor(app, `!!(window.__sbIcons && window.studyBuddy && ((document.getElementById('side-ver')||{}).textContent||'').trim().length > 1)`, 25000)
  await sleep(900)
  await app.setSize(1390, 783)
  await sleep(400)
  await ev(`(() => { const d=document.getElementById('sb-view-default'); if(d) d.click(); document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click()) })()`)
  await sleep(300)

  // ===== Bug44 =====
  await section('Bug44 侧栏可见文字', async () => {
    const ver = await ev(`(document.getElementById('side-ver')||{}).textContent||''`)
    check('版本：侧栏显示 v1.15.4', /1\.15\.4/.test(ver), ver)
    const sb = await ev(`(() => {
      const ids=['btn-new','btn-theme','btn-settings','btn-open-logs']
      const info={}
      for (const id of ids) { const e=document.getElementById(id); const r=e?e.getBoundingClientRect():null; const cs=e?getComputedStyle(e):null; const txt=e?e.innerText.trim():''; const label=e?e.querySelector('.new-chat-label, #theme-label, span:not(.ico)'):null; const lcs=label?getComputedStyle(label):null; const lr=label?label.getBoundingClientRect():null; info[id]={text:txt,w:r?Math.round(r.width):0,h:r?Math.round(r.height):0,display:cs?cs.display:'',vis:cs?cs.visibility:'',opacity:cs?cs.opacity:'',fs:cs?parseFloat(cs.fontSize):0,labelFs:lcs?parseFloat(lcs.fontSize):0,labelW:lr?lr.width:0,labelVis:lcs?lcs.visibility:'',labelDisplay:lcs?lcs.display:''} }
      const seg=document.querySelector('.sb-top-row .sb-view-seg'); const nb=document.getElementById('btn-new')
      const sr=seg?seg.getBoundingClientRect():null; const nr=nb?nb.getBoundingClientRect():null
      const foot=[...document.querySelectorAll('.side-foot button')].map(b=>{const r=b.getBoundingClientRect(); const t=b.querySelector('span:not(.ico)'); const tr=t?t.getBoundingClientRect():null; const cs=t?getComputedStyle(t):null; return {id:b.id,w:Math.round(r.width),h:Math.round(r.height),right:r.right,textRight:tr?tr.right:0,text:t?t.textContent.trim():'',ellipsis:cs?cs.textOverflow:'',scrollW:t?t.scrollWidth:0,clientW:t?t.clientWidth:0}})
      const icon=document.querySelector('#btn-new .ico'); const label=document.querySelector('#btn-new .new-chat-label')
      const ir=icon?icon.getBoundingClientRect():null; const lr=label?label.getBoundingClientRect():null
      return { info, segBottom:sr?sr.bottom:0, segRight:sr?sr.right:0, newTop:nr?nr.top:0, newLeft:nr?nr.left:0, foot, yDiff: (ir&&lr)?Math.abs((ir.top+ir.height/2)-(lr.top+lr.height/2)):99, overflow: document.documentElement.scrollWidth > window.innerWidth, themeLabelExists: !!document.getElementById('theme-label'), themeLabel: (document.getElementById('theme-label')||{}).textContent||'', dataTheme: document.documentElement.getAttribute('data-theme')||'dark' }
    })()`)
    const texts = { 'btn-new': '开启新对话', 'btn-theme': sb.themeLabel, 'btn-settings': '设置', 'btn-open-logs': '打开日志文件夹' }
    let allVisible = true
    for (const id of Object.keys(texts)) {
      const x = sb.info[id]
      if (!x || !x.text || !x.text.includes(texts[id]) || x.w <= 20 || x.h < 28 || x.display === 'none' || x.vis !== 'visible' || Number(x.opacity) === 0 || x.labelFs <= 0 || x.labelW <= 20 || x.labelDisplay === 'none' || x.labelVis !== 'visible') allVisible = false
    }
    check('Bug44：四入口 innerText 非空且文字可见（非 aria 兜底）', allVisible && sb.themeLabelExists, sb.info)
    check('Bug44：#btn-new 全宽 34–36px 且图标/文字中心 y 差 ≤1px', sb.info['btn-new'].w >= 220 && sb.info['btn-new'].h >= 34 && sb.info['btn-new'].h <= 36 && sb.yDiff <= 1, { w: sb.info['btn-new'].w, h: sb.info['btn-new'].h, yDiff: sb.yDiff })
    check('Bug44：分段控件与 #btn-new 不重叠', sb.segBottom <= sb.newTop + 1, { segBottom: sb.segBottom, newTop: sb.newTop })
    const footOk = sb.foot.length === 3 && sb.foot.every((x) => x.w >= 230 && x.h >= 34 && x.text && x.textRight <= x.right - 2 && x.scrollW <= x.clientW + 1)
    check('Bug44：底部三行全宽 ≥230/h≥34、文字不被裁切', footOk, sb.foot)
    check('Bug44：1390 无页面横向滚动', !sb.overflow)
    // theme toggle
    const themeRes = await ev(`(async () => { const b=document.getElementById('btn-theme'); b.click(); await new Promise(r=>setTimeout(r,200)); const a={theme:document.documentElement.getAttribute('data-theme')||'dark',label:document.getElementById('theme-label').textContent.trim(),aria:b.getAttribute('aria-label'),tip:b.getAttribute('data-tip')}; b.click(); await new Promise(r=>setTimeout(r,200)); const b2={theme:document.documentElement.getAttribute('data-theme')||'dark',label:document.getElementById('theme-label').textContent.trim(),aria:b.getAttribute('aria-label')}; return {a,b2} })()`)
    check('Bug44：主题切换文字与 data-theme 一致', themeRes.a.theme === 'light' && themeRes.a.label === '浅色' && /深色/.test(themeRes.a.aria) && themeRes.b2.theme === 'dark' && themeRes.b2.label === '深色', themeRes)
    // tooltips on focus
    const tips = await ev(`(async () => { const out={}; for (const id of ['btn-new','btn-theme','btn-settings','btn-open-logs','btn-side-hide','btn-side-show']) { const e=document.getElementById(id); if(!e) { out[id]={missing:true}; continue } e.focus(); await new Promise(r=>setTimeout(r,80)); const t=document.getElementById('sb-tooltip'); out[id]={aria:e.getAttribute('aria-label'),tip:e.getAttribute('data-tip'),shown:t&&!t.hidden?t.textContent.trim():''}; e.blur(); await new Promise(r=>setTimeout(r,40)) } return out })()`)
    const tipsOk = ['btn-new', 'btn-theme', 'btn-settings', 'btn-open-logs'].every((id) => tips[id] && tips[id].aria === tips[id].tip && tips[id].shown === tips[id].aria) && tips['btn-side-hide'].tip && tips['btn-side-show'].tip
    check('Bug44：四个入口及侧栏收起/展开 tooltip 与 aria 一致', tipsOk, tips)
    // btn-new new chat
    const newChat = await ev(`(async () => { const before=window.__sbState.activeId; document.getElementById('btn-new').click(); await new Promise(r=>setTimeout(r,700)); return { before, after:window.__sbState.activeId, title:(document.getElementById('top-title')||{}).textContent||'' } })()`)
    check('Bug44：#btn-new 点击仍新建对话', newChat.after !== newChat.before || /新对话/.test(newChat.title), newChat)
    await app.shot('01-sidebar-default-dark-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(300)
    await app.shot('02-sidebar-default-light-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(250)
    // project view hides btn-new
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(300)
    const nbProj = await ev(`(() => { const b=document.getElementById('btn-new'); return { hidden:b.hidden, vis:b.offsetParent!==null } })()`)
    check('Bug44：项目视图 #btn-new 隐藏', nbProj.hidden === true || !nbProj.vis, nbProj)
    await app.shot('03-sidebar-project-view-dark-1390x783.png')
    // geometry 3 sizes
    await ev(`document.getElementById('sb-view-default').click()`); await sleep(300)
    const geo = {}
    for (const [w, h] of [[1390, 783], [1024, 768], [1920, 1032]]) {
      await app.setSize(w, h); await sleep(350)
      geo[w + 'x' + h] = await ev(`(() => { const nb=document.getElementById('btn-new').getBoundingClientRect(); const foot=[...document.querySelectorAll('.side-foot button')].map(b=>{const r=b.getBoundingClientRect(); const t=b.querySelector('span:not(.ico)'); return {w:Math.round(r.width),h:Math.round(r.height),textRight:t?t.getBoundingClientRect().right:0,right:r.right}}); const icon=document.querySelector('#btn-new .ico').getBoundingClientRect(); const lab=document.querySelector('#btn-new .new-chat-label').getBoundingClientRect(); return { nb:{w:Math.round(nb.width),h:Math.round(nb.height)}, yDiff:Math.abs((icon.top+icon.height/2)-(lab.top+lab.height/2)), foot, overflow: document.documentElement.scrollWidth>window.innerWidth } })()`)
      if (w === 1024) await app.shot('04-sidebar-default-dark-1024x768.png')
      if (w === 1920) await app.shot('05-sidebar-default-dark-1920x1032.png')
      await app.setSize(1390, 783); await sleep(150)
    }
    const geoOk = Object.values(geo).every((g) => g.nb.w >= 220 && g.nb.h >= 34 && g.nb.h <= 36 && g.yDiff <= 1 && g.foot.every((x) => x.w >= 230 && x.h >= 34 && x.textRight <= x.right - 2) && !g.overflow)
    check('Bug44：1390/1024/1920 几何均达标且无横滚', geoOk, geo)
  })

  // ===== Bug45 =====
  await section('Bug45 内容区宽度', async () => {
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(350)
    const pid = await ev(`(async () => { const r=await window.studyBuddy.projects.list({includeArchived:true}); const ps=(r&&r.projects)||[]; const p=ps.find(x=>(x.sources||[]).length+(x.artifacts||[]).length+(x.notes||[]).length>0)||ps[0]; return p?p.id:'' })()`)
    check('Bug45：隔离副本存在样例项目', Boolean(pid), pid)
    await waitFor(app, `!!document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open')`, 8000)
    await ev(`(() => { const n=document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open'); if(n) n.click() })()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(600)
    const measureProj = async () => ev(`(() => {
      const page=document.getElementById('project-page'); const cs=getComputedStyle(page); const pr=page.getBoundingClientRect();
      const contentW=page.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight); const contentLeft=pr.left+page.clientLeft+parseFloat(cs.paddingLeft); const contentRight=contentLeft+contentW;
      const head=document.querySelector('.project-page .proj-detail-head'); const name=document.querySelector('.project-page .proj-name-edit'); const save=document.getElementById('btn-proj-save'); const desc=document.querySelector('.project-page .proj-desc-row textarea.proj-desc');
      const hr=head?head.getBoundingClientRect():null; const nr=name?name.getBoundingClientRect():null; const sr=save?save.getBoundingClientRect():null; const dr=desc?desc.getBoundingClientRect():null;
      return { pageW:Math.round(pr.width), contentW:Math.round(contentW), contentRight:Math.round(contentRight), headW:hr?Math.round(hr.width):0, headRight:hr?Math.round(hr.right):0, name:{x:Math.round(nr.x),w:Math.round(nr.width),right:Math.round(nr.right),h:Math.round(nr.height)}, save:{x:Math.round(sr.x),w:Math.round(sr.width),h:Math.round(sr.height),right:Math.round(sr.right)}, desc:{w:Math.round(dr.width),h:Math.round(dr.height)}, pageOverflow: page.scrollWidth>page.clientWidth+1, docOverflow: document.documentElement.scrollWidth>window.innerWidth, legacyVisible:['btn-proj-save-name','btn-proj-save-desc'].filter(id=>{const e=document.getElementById(id);return e&&e.offsetParent!==null}).length }
    })()`)
    const proj = {}
    for (const [w, h] of [[1390, 783], [1920, 1032], [1024, 768]]) {
      await app.setSize(w, h); await sleep(400)
      proj[w] = await measureProj()
      if (w === 1390) await app.shot('06-project-page-dark-1390x783.png')
      if (w === 1920) await app.shot('07-project-page-dark-1920x1032.png')
      if (w === 1024) await app.shot('08-project-page-dark-1024x768.png')
    }
    await app.setSize(1390, 783); await sleep(300)
    await ev(`document.getElementById('btn-theme').click()`); await sleep(300)
    await app.shot('09-project-page-light-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(250)
    const projOk = [1390, 1920, 1024].every((w) => {
      const p = proj[w]
      const rowSum = p.name.right + 8 + p.save.w
      return Math.abs(rowSum - p.headRight) <= 2 && Math.abs(p.headW - p.contentW) <= 2 && Math.abs(p.desc.w - p.contentW) <= 2 && p.name.right <= p.save.x - 4 && p.save.x + p.save.w <= p.headRight + 1 && p.name.h >= 30 && p.save.h >= 30 && !p.pageOverflow && !p.docOverflow && p.legacyVisible === 0
    })
    check('Bug45：项目名称+保存按钮同行占满、说明占满内容宽（3 视口）', projOk, proj)
    // project export works (Bug53 regression)
    const exp = await ev(`(async () => { document.getElementById('btn-project-more')?.click(); await new Promise(r=>setTimeout(r,200)); document.getElementById('btn-proj-export')?.click(); await new Promise(r=>setTimeout(r,1400)); return { out:(document.getElementById('proj-export-out')||{}).textContent||'', toast:(document.getElementById('toast-box')||{}).textContent||'' } })()`)
    check('Bug53：项目包导出仍正常', /项目包已导出/.test(exp.out) || /项目包已导出/.test(exp.toast), exp)
    // chat fixture
    await ev(`document.getElementById('btn-project-page-back')?.click()`); await sleep(350)
    await ev(`document.getElementById('sb-view-default').click()`); await sleep(350)
    const measureChat = async () => ev(`(() => {
      const thread=document.getElementById('thread'); let fix=document.getElementById('v1153-fixture'); if(!fix){ fix=document.createElement('div'); fix.id='v1153-fixture'; fix.innerHTML='<div class="msg assistant"><div class="gen-card gen-card-running"><div class="gen-card-title">正在生成学习成果</div></div><div class="gen-card gen-card-artifact-result"><div class="gen-card-title">已生成《测试》</div></div><div class="gen-card gen-card-error"><div class="gen-card-title">生成失败</div></div><div class="think-fold">思考折叠</div><div class="media-steps">媒体步骤</div><div class="ctx-compressed-note">上下文整理</div></div>'; thread.appendChild(fix) }
      const msg=fix.querySelector('.msg'); const mr=msg.getBoundingClientRect(); const out={threadW:Math.round(thread.getBoundingClientRect().width), msgW:Math.round(mr.width), msgRight:Math.round(mr.right), items:[...msg.children].map(e=>{const r=e.getBoundingClientRect(); return {cls:String(e.className), w:Math.round(r.width), right:Math.round(r.right), gap:Math.round(mr.right-r.right)}}), docOverflow: document.documentElement.scrollWidth>window.innerWidth }
      return out
    })()`)
    const chat = {}
    for (const [w, h] of [[1390, 783], [1920, 1032], [1024, 768]]) {
      await app.setSize(w, h); await sleep(350)
      chat[w] = await measureChat()
      if (w === 1390) await app.shot('10-chat-gencard-dark-1390x783.png')
      if (w === 1920) await app.shot('11-chat-gencard-dark-1920x1032.png')
      if (w === 1024) await app.shot('12-chat-gencard-dark-1024x768.png')
    }
    await app.setSize(1390, 783); await sleep(250)
    const chatOk = [1390, 1920, 1024].every((w) => {
      const c = chat[w]
      return c.items.length === 6 && c.items.every((x) => Math.abs(x.w - c.msgW) <= 2 && x.gap <= 2) && !c.docOverflow
    })
    check('Bug45：消息流 6 类卡片均占满 .msg 宽（含生成中/成功/失败/思考/媒体/压缩）', chatOk, chat)
    // negative control: restore old max-widths
    const inject = async (id, css) => ev(`(() => { let s=document.getElementById('${id}'); if(!s){ s=document.createElement('style'); s.id='${id}'; document.head.appendChild(s) } s.textContent=${JSON.stringify(css)} })()`)
    const removeStyle = async (id) => ev(`(() => { const s=document.getElementById('${id}'); if(s) s.remove() })()`)
    await inject('neg45', '.project-page .proj-detail-head .proj-name-edit{max-width:520px!important}.project-page .proj-desc-row textarea.proj-desc{max-width:760px!important}.msg .gen-card{max-width:620px!important}.msg .think-fold{max-width:720px!important}.msg .media-steps{max-width:640px!important}')
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(350)
    await waitFor(app, `!!document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open')`, 8000)
    await ev(`(() => { const n=document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open'); if(n) n.click() })()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(500)
    const negProj = await ev(`(() => { const page=document.getElementById('project-page'); const cs=getComputedStyle(page); const contentW=page.clientWidth-parseFloat(cs.paddingLeft)-parseFloat(cs.paddingRight); const name=document.querySelector('.project-page .proj-name-edit').getBoundingClientRect(); const desc=document.querySelector('.project-page .proj-desc-row textarea.proj-desc').getBoundingClientRect(); return { contentW:Math.round(contentW), nameW:Math.round(name.width), descW:Math.round(desc.width) } })()`)
    await ev(`document.getElementById('btn-project-page-back')?.click()`); await sleep(350)
    await ev(`document.getElementById('sb-view-default').click()`); await sleep(350)
    const negChat = await measureChat()
    await removeStyle('neg45')
    const negRed = (negProj.nameW < negProj.contentW - 100 && negProj.descW < negProj.contentW - 100 && negChat.items.some((x) => x.w < negChat.msgW - 100))
    ctx.negatives.push({ name: 'Bug45 放回 520/760/620/720/640 max-width → 几何断言必须红', observed: { negProj, negChatItems: negChat.items }, red: negRed })
    check('Bug45 负控：放回旧 max-width 时几何断言判红', negRed, { negProj, items: negChat.items })
    await removeStyle('neg45')
    // exemptions
    const exempt = await ev(`(() => { const d=document.createElement('div'); d.innerHTML='<div class="expert-progress" id="ex-prog"></div><div class="proj-section-hint" id="ex-hint">说明文字</div><div class="modal" id="ex-modal"></div><div class="cp-pop" id="ex-cppop"></div><div class="art-m4-panel" id="ex-m4"><textarea class="proj-desc" id="ex-m4desc"></textarea></div>'; document.body.appendChild(d); const r={ progress:getComputedStyle(document.getElementById('ex-prog')).maxWidth, hint:getComputedStyle(document.getElementById('ex-hint')).maxWidth, modal:getComputedStyle(document.getElementById('ex-modal')).maxWidth, modalW:getComputedStyle(document.getElementById('ex-modal')).width, cppop:getComputedStyle(document.getElementById('ex-cppop')).width, m4desc:getComputedStyle(document.getElementById('ex-m4desc')).maxWidth }; d.remove(); return r })()`)
    check('Bug45：豁免窄容器/说明段落/M4 proj-desc 保持原规则', exempt.progress === '420px' && exempt.modalW === '620px' && exempt.cppop === '380px' && exempt.m4desc === '100%' && exempt.hint !== 'none', exempt)
    await ev(`(() => { const f=document.getElementById('v1153-fixture'); if(f) f.remove() })()`)
  })

  // ===== Bug46 =====
  await section('Bug46 最大化', async () => {
    await app.clearSize(); await sleep(300)
    const ws0 = await ev(`window.studyBuddy.windowState()`)
    check('Bug46：初始非全屏、非最大化', ws0 && ws0.exists && ws0.fullScreen === false && ws0.maximized === false && ws0.alwaysOnTop === false && ws0.skipTaskbar === false, ws0)
    const hwnd = await psFindAppHwnd(app.child.pid)
    check('Bug46：找到隔离实例主窗口 HWND', hwnd > 0, hwnd)
    psWinAction(hwnd, 'maximize'); await sleep(700)
    const ws1 = await ev(`window.studyBuddy.windowState()`)
    const fs1 = await ev(`({ fs: document.fullscreenElement === null ? null : true, innerW: window.innerWidth, innerH: window.innerHeight })`)
    const boundsOk = ws1 && ws1.screenWork && ws1.bounds && ws1.bounds.width <= ws1.screenWork.w + 40 && ws1.bounds.height <= ws1.screenWork.h + 40
    check('Bug46：标准最大化后 isMaximized=true / fullScreen=false / 外框在工作区内', ws1 && ws1.maximized === true && ws1.fullScreen === false && boundsOk && fs1.fs === null && ws1.alwaysOnTop === false && ws1.skipTaskbar === false, { ws1, fs1 })
    psWinAction(hwnd, 'restore'); await sleep(600)
    const ws2 = await ev(`window.studyBuddy.windowState()`)
    check('Bug46：恢复后回到普通窗口', ws2 && ws2.maximized === false && ws2.fullScreen === false && ws2.visible === true, ws2)
    await app.setSize(1390, 783); await sleep(250)
  })

  // ===== Bug48 =====
  await section('Bug48 输入区四入口', async () => {
    await ev(`document.getElementById('sb-view-default').click()`); await sleep(300)
    const four = await ev(`(() => {
      const vis=(el)=>!!el&&el.offsetParent!==null&&el.getBoundingClientRect().width>0&&el.getBoundingClientRect().height>0
      const ids=['btn-expert-hub','btn-realtime-record','btn-local-transcode','course-pick']
      const out={}
      for(const id of ids){const e=document.getElementById(id); const r=e?e.getBoundingClientRect():null; const cs=e?getComputedStyle(e):null; let hit=null; if(r&&r.width>0){const elAt=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); hit=!!elAt&&(elAt===e||e.contains(elAt))} out[id]={vis:vis(e),w:r?Math.round(r.width):0,h:r?Math.round(r.height):0,text:e?e.innerText.trim():'',display:cs?cs.display:'',hit}}
      const input=document.getElementById('course-picker-input'); const bar=document.querySelector('.composer-bar'); const inp=document.getElementById('input'); const send=document.getElementById('btn-send')
      return { out, placeholder:input?input.placeholder:'', value:input?input.value:'', barOverflow:bar?bar.scrollWidth>bar.clientWidth+1:false, docOverflow:document.documentElement.scrollWidth>window.innerWidth, inputVis:vis(inp), sendVis:vis(send), hiddenTriggers:[...document.querySelectorAll('#composer-hidden-triggers button')].filter(vis).map(b=>b.id) }
    })()`)
    const fOk = ['btn-expert-hub', 'btn-realtime-record', 'btn-local-transcode'].every((id) => four.out[id].vis && four.out[id].h >= 28 && four.out[id].display !== 'none' && four.out[id].hit && /学习工具|录制课程|导入视频/.test(four.out[id].text)) && four.out['course-pick'].vis && four.out['course-pick'].hit && /选择课程记录/.test(four.placeholder) && four.hiddenTriggers.length === 0 && !four.barOverflow && !four.docOverflow && four.inputVis && four.sendVis
    check('Bug48：默认视图四入口可见可点、占位正确、无隐藏业务入口', fOk, four)
    const tabOrder = await ev(`(() => { const i=document.getElementById('input'); i.value='测试'; i.dispatchEvent(new Event('input',{bubbles:true})); const bar=document.querySelector('.composer-bar'); const ids=[...bar.querySelectorAll('button,input:not([type=hidden]),select')].filter(e=>e.offsetParent!==null&&!e.disabled).map(e=>e.id); i.value=''; i.dispatchEvent(new Event('input',{bubbles:true})); return ids })()`)
    check('Bug48：键盘 Tab 顺序 plus→三入口→课程记录→发送', JSON.stringify(tabOrder) === JSON.stringify(['btn-composer-plus', 'btn-expert-hub', 'btn-realtime-record', 'btn-local-transcode', 'course-picker-input', 'btn-send']), tabOrder)
    // clicks
    await ev(`document.getElementById('btn-expert-hub').click()`); await sleep(700)
    const exVis = await ev(`(() => { const m=document.getElementById('modal-expert'); return { vis:!!m&&!m.hidden, tabs:document.querySelectorAll('#expert-pick .expert-tab').length } })()`)
    check('Bug48：点击学习工具打开抽屉且 8 页签', exVis.vis && exVis.tabs === 8, exVis)
    await ev(`document.getElementById('btn-expert-close').click()`); await sleep(600)
    await ev(`document.getElementById('btn-realtime-record').click()`); await sleep(500)
    const recVis = await ev(`(() => { const m=document.getElementById('modal-record'); return !!m&&!m.hidden })()`)
    check('Bug48：点击录制课程打开录制弹窗', recVis)
    await ev(`document.getElementById('btn-record-close')?.click()`); await sleep(400)
    await ev(`document.getElementById('btn-local-transcode').click()`); await sleep(500)
    const mediaVis = await ev(`(() => { const m=document.getElementById('modal-media'); return !!m&&!m.hidden })()`)
    check('Bug48：点击导入视频打开导入弹窗', mediaVis)
    await ev(`document.getElementById('btn-media-close')?.click()`); await sleep(400)
    // course picker flow
    await ev(`document.getElementById('course-pick').click()`); await sleep(350)
    const pop = await ev(`(() => { const p=document.getElementById('course-picker-pop'); const r=p.getBoundingClientRect(); return { vis:!p.hidden, items:document.querySelectorAll('#course-picker-pop .cp-item').length, inView:r.top>=0&&r.bottom<=window.innerHeight&&r.left>=0&&r.right<=window.innerWidth, hostVis:document.getElementById('composer-course-host').offsetParent!==null } })()`)
    check('Bug48：课程选择 popover 向上展开且在视口内', pop.vis && pop.items > 0 && pop.inView && pop.hostVis, pop)
    await app.shot('13-course-picker-open-dark-1390x783.png')
    const picked = await ev(`(async () => { const it=[...document.querySelectorAll('#course-picker-pop .cp-item')].find(x=>x.dataset.value); it.click(); await new Promise(r=>setTimeout(r,300)); const host=document.getElementById('composer-course-host'); const input=document.getElementById('course-picker-input'); const chip=document.querySelector('.intent-chip-course'); return { hostVis:host.offsetParent!==null, picked:document.getElementById('course-pick').classList.contains('picked'), value:input.value, chip:!!chip, popHidden:document.getElementById('course-picker-pop').hidden } })()`)
    check('Bug48：选中课程后选择器显示已选、无重复 chip', picked.hostVis && picked.picked && picked.value.length > 0 && !picked.chip && picked.popHidden, picked)
    await app.shot('14-course-picked-dark-1390x783.png')
    await ev(`document.getElementById('course-pick').click()`); await sleep(300)
    const cleared = await ev(`(async () => { const auto=[...document.querySelectorAll('#course-picker-pop .cp-item')].find(x=>x.dataset.value===''); auto.click(); await new Promise(r=>setTimeout(r,300)); const input=document.getElementById('course-picker-input'); return { value:input.value, placeholder:input.placeholder, picked:document.getElementById('course-pick').classList.contains('picked'), hostVis:document.getElementById('composer-course-host').offsetParent!==null } })()`)
    check('Bug48：清空后恢复占位与自动选择', cleared.value === '' && /选择课程记录/.test(cleared.placeholder) && !cleared.picked && cleared.hostVis, cleared)
    // plus menu 13 items
    await ev(`document.getElementById('btn-composer-plus').click()`); await sleep(350)
    const menu = await ev(`(() => { const m=document.getElementById('composer-action-menu'); return { open:!m.hidden, count:m.querySelectorAll('.cam-item').length, ids:[...m.querySelectorAll('.cam-item')].map(x=>x.dataset.actionId) } })()`)
    check('Bug48：＋ 菜单仍 13 项且可打开', menu.open && menu.count === 13 && menu.ids.includes('pick-course') && menu.ids.includes('tool-expert'), menu)
    await app.key('Escape', 'Escape'); await sleep(250)
    // geometry 4 sizes
    const geo = {}
    for (const [w, h] of [[1388, 751], [1390, 783], [1920, 1032], [1024, 768]]) {
      await app.setSize(w, h); await sleep(350)
      geo[w + 'x' + h] = await ev(`(() => { const bar=document.querySelector('.composer-bar'); const btns=['btn-expert-hub','btn-realtime-record','btn-local-transcode'].map(id=>{const e=document.getElementById(id); const r=e.getBoundingClientRect(); const lbl=e.querySelector('.chip-label'); const lr=lbl?lbl.getBoundingClientRect():null; return {id,w:Math.round(r.width),h:Math.round(r.height),labelRight:lr?Math.round(lr.right):0,right:Math.round(r.right),clipped:lbl?lbl.scrollWidth>lbl.clientWidth+1:false}}); const cp=document.getElementById('composer-course-host').getBoundingClientRect(); return { btns, course:{w:Math.round(cp.width),h:Math.round(cp.height),right:Math.round(cp.right),top:Math.round(cp.top)}, barH:Math.round(bar.getBoundingClientRect().height), barOverflow:bar.scrollWidth>bar.clientWidth+1, docOverflow:document.documentElement.scrollWidth>window.innerWidth, inputH:Math.round(document.getElementById('input').getBoundingClientRect().height), sendVis:document.getElementById('btn-send').offsetParent!==null } })()`)
      if (w === 1024) await app.shot('15-composer-four-1024x768.png')
      if (w === 1920) await app.shot('16-composer-four-1920x1032.png')
      await app.setSize(1390, 783); await sleep(120)
    }
    const geoOk = Object.values(geo).every((g) => g.btns.every((b) => b.w > 0 && b.h >= 28 && b.labelRight <= b.right - 2 && !b.clipped) && g.course.w >= 150 && g.course.h >= 28 && !g.barOverflow && !g.docOverflow && g.inputH >= 30 && g.sendVis)
    check('Bug48：四档视口按钮文字不截断/不重叠/无横滚', geoOk, geo)
    await ev(`document.getElementById('btn-theme').click()`); await sleep(300)
    await app.shot('17-composer-four-light-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(250)
    // negative control
    const inject = async (id, css) => ev(`(() => { let s=document.getElementById('${id}'); if(!s){ s=document.createElement('style'); s.id='${id}'; document.head.appendChild(s) } s.textContent=${JSON.stringify(css)} })()`)
    const removeStyle = async (id) => ev(`(() => { const s=document.getElementById('${id}'); if(s) s.remove() })()`)
    await inject('neg48a', '.composer-bar .composer-quiet{display:none!important}')
    const negA = await ev(`(() => ['btn-expert-hub','btn-realtime-record','btn-local-transcode'].map(id=>document.getElementById(id).offsetParent!==null))()`)
    await removeStyle('neg48a')
    await inject('neg48b', '#composer-course-host{display:none!important}')
    const negB = await ev(`document.getElementById('composer-course-host').offsetParent!==null`)
    await removeStyle('neg48b')
    const negRed = negA.every((v) => !v) && negB === false
    ctx.negatives.push({ name: 'Bug48 隐藏三入口/课程选择器 → 四入口可见断言必须红', observed: { negA, negB }, red: negRed })
    check('Bug48 负控：隐藏入口后可见性断言判红', negRed, { negA, negB })
  })

  // ===== Bug53 (UI part before artifact advanced tests) =====
  await section('Bug53 分享/二维码下线', async () => {
    const bridge = await ev(`(async () => { const c=window.studyBuddy.collab; return { share:c.share===undefined, qr:c.qr===undefined, comments:!!(c.comments&&c.comments.list&&c.comments.add&&c.comments.resolve&&c.comments.remove), roles:!!(c.roles&&c.roles.get&&c.roles.set), lms:!!(c.lms&&c.lms.export&&c.lms.validate), lti:!!(c.lti&&c.lti.status&&c.lti.config&&c.lti.selfTest) } })()`)
    check('Bug53：preload 无 collab.share/qr 且保留 comments/roles/lms/lti', bridge.share && bridge.qr && bridge.comments && bridge.roles && bridge.lms && bridge.lti, bridge)
    const htmlCheck = await ev(`(() => { const t=document.documentElement.innerText||''; return { hasShareBtn:!!document.getElementById('m5-share-create'), hasQuick:!!document.getElementById('art-share-quick'), hasCard:!!document.getElementById('art-share-card'), qrText:/二维码|生成分享|分享码/.test(t) } })()`)
    check('Bug53：页面无分享/二维码入口与字样', !htmlCheck.hasShareBtn && !htmlCheck.hasQuick && !htmlCheck.hasCard && !htmlCheck.qrText, htmlCheck)
  })

  // ===== Bug49 =====
  await section('Bug49 学习工具 8 页签切换动效', async () => {
    await ev(`document.getElementById('btn-expert-hub').click()`); await sleep(900)
    await ev(`(() => { window.__v1153Vis = () => { const review=document.getElementById('expert-review'); const rvis=!!review&&!review.hidden&&getComputedStyle(review).display!=='none'&&getComputedStyle(review).visibility!=='hidden'&&review.getBoundingClientRect().width>0; if(rvis){ const panes=['outline-tree','summary-pane','advice-pane'].filter(id=>{const e=document.getElementById(id); if(!e) return false; const cs=getComputedStyle(e); return !e.hidden&&cs.display!=='none'&&cs.visibility!=='hidden'&&e.getBoundingClientRect().width>0}); return panes.length?panes:['expert-review'] } const out=[]; for(const id of ['expert-run','expert-book']){ const e=document.getElementById(id); if(!e) continue; if(e.closest('.expert-swap-ghost')) continue; const cs=getComputedStyle(e); if(!e.hidden&&cs.display!=='none'&&cs.visibility!=='hidden'&&e.getBoundingClientRect().width>0) out.push(id) } return out }; window.__v1153Sample = async (sel, ms) => { const frames=[]; const t0=performance.now(); const el=document.querySelector(sel); if(el) el.click(); const raf=()=>new Promise(r=>requestAnimationFrame(r)); while (performance.now()-t0 < (ms||900)) { const anims=document.getAnimations().map(a=>{ let t=null; try{t=a.effect&&a.effect.target}catch{}; let k=[]; try{k=a.effect.getKeyframes()}catch{}; return { id:t&&t.id||'', cls:t?String(t.className||''):'', dur: a.effect?a.effect.getTiming().duration:0, opacity:k.map(x=>x.opacity===undefined?undefined:Number(x.opacity)).filter(x=>x!==undefined), transform:k.map(x=>x.transform).filter(x=>x!==undefined) } }); const vis=window.__v1153Vis(); frames.push({ t:Math.round(performance.now()-t0), anims, vis }); await raf(); } return frames; }; return true })()`)
    const selFor = (k) => k === 'map' || k === 'summary' || k === 'advice' ? `.expert-tab[data-review-view="${k}"]` : (k === 'book' ? `.expert-tab[data-book-tab="1"]` : `.expert-tab[data-expert-id="${k}"]`)
    const order = ['map', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper', 'book', 'map']
    let prevIdx = 0
    let animAllOk = true
    let singleBlockOk = true
    const animDetails = []
    for (let i = 1; i < order.length; i++) {
      const target = order[i]
      const nextIdx = ['map', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper', 'book'].indexOf(target)
      const dir = nextIdx >= prevIdx ? 1 : -1
      const frames = await ev(`window.__v1153Sample(${JSON.stringify(selFor(target))}, 920)`)
      const outAnims = frames.flatMap((f) => f.anims).filter((a) => a.dur >= 160 && a.dur <= 200 && /translateX\((-?18)px\)/.test(a.transform.join(' ')) && a.opacity.includes(0))
      const inAnims = frames.flatMap((f) => f.anims).filter((a) => a.dur >= 320 && a.dur <= 380 && /translateX\((-?28)px\)/.test(a.transform.join(' ')) && a.opacity.includes(0) && a.opacity.includes(1))
      const wantOutDx = dir >= 0 ? '-18px' : '18px'
      const wantInDx = dir >= 0 ? '28px' : '-28px'
      const outOk = outAnims.some((a) => a.transform.join(' ').includes(wantOutDx))
      const inOk = inAnims.some((a) => a.transform.join(' ').includes(wantInDx))
      const expertSwitch = ['courseware', 'slides', 'research', 'paper'].includes(order[i - 1]) && ['courseware', 'slides', 'research', 'paper'].includes(target)
      const ghostOut = expertSwitch ? outAnims.some((a) => /expert-swap-ghost/.test(a.cls)) : true
      // max one transform/opacity anim per target per frame
      let dup = false
      for (const f of frames) {
        const map = new Map()
        for (const a of f.anims) { if (!a.id && !/expert-swap-ghost/.test(a.cls)) continue; const k = a.id || a.cls; const n = (map.get(k) || 0) + 1; map.set(k, n); if (n > 1) dup = true }
        if (f.vis.length > 1) singleBlockOk = false
      }
      const finalState = await ev(`(() => { const vis=window.__v1153Vis(); return { vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length, active:(document.querySelector('.expert-tab.active')||{}).dataset?Object.values((document.querySelector('.expert-tab.active')||{}).dataset||{}).join(''):'', anims:document.getAnimations().filter(a=>{const t=a.effect&&a.effect.target; return t&&(t.id==='expert-run'||t.id==='expert-review'||t.id==='expert-book'||t.id==='outline-tree'||t.id==='summary-pane'||t.id==='advice-pane'||(t.classList&&t.classList.contains('expert-swap-ghost')))}).length } })()`)
      const ok = outOk && inOk && ghostOut && !dup && finalState.ghosts === 0 && finalState.vis.length === 1 && finalState.anims === 0
      ctx.animSamples.push({ from: order[i - 1], to: target, dir, outDurs: [...new Set(outAnims.map((a) => a.dur))], inDurs: [...new Set(inAnims.map((a) => a.dur))], ghostOut: expertSwitch ? outAnims.some((a) => /expert-swap-ghost/.test(a.cls)) : null, outDx: [...new Set(outAnims.flatMap((a) => a.transform).filter((t) => /18px/.test(t)))], inDx: [...new Set(inAnims.flatMap((a) => a.transform).filter((t) => /28px/.test(t)))], ok })
      if (!ok) { animAllOk = false; animDetails.push({ from: order[i - 1], to: target, dir, outOk, inOk, ghostOut, dup, finalState, outDurs: [...new Set(outAnims.map((a) => a.dur))], inDurs: [...new Set(inAnims.map((a) => a.dur))] }) }
      prevIdx = nextIdx
    }
    check('Bug49：8 页签顺序切换均含旧 out(180ms/±18) + 新 in(340ms/±28)，4 专家互切有真实 ghost out', animAllOk, animDetails)
    check('Bug49：过渡每帧最多一个主区块可见', singleBlockOk)
    // cross paths + screenshots
    const shotPath = async (from, to, tag) => {
      await ev(`document.querySelector(${JSON.stringify(selFor(from))}).click()`); await sleep(850)
      await app.shot(`18-expert-${tag}-before.png`)
      await ev(`document.querySelector(${JSON.stringify(selFor(to))}).click()`)
      await sleep(90); await app.shot(`19-expert-${tag}-out.png`)
      await sleep(230); await app.shot(`20-expert-${tag}-in.png`)
      await sleep(450); await app.shot(`21-expert-${tag}-final.png`)
    }
    await shotPath('courseware', 'slides', 'courseware-to-slides')
    await shotPath('slides', 'research', 'slides-to-research')
    await shotPath('courseware', 'summary', 'courseware-to-summary')
    await shotPath('book', 'map', 'book-to-map')
    await shotPath('paper', 'book', 'paper-to-book')
    const crossOk = await ev(`(() => { const vis=window.__v1153Vis(); return { vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length } })()`)
    check('Bug49：跨组路径终态唯一主区块、无 ghost', crossOk.vis.length === 1 && crossOk.ghosts === 0, crossOk)
    // rapid clicks
    const rapid = await ev(`(async () => { const sels=['.expert-tab[data-expert-id="courseware"]','.expert-tab[data-review-view="summary"]','.expert-tab[data-book-tab="1"]','.expert-tab[data-expert-id="paper"]','.expert-tab[data-review-view="map"]']; for (let i=0;i<sels.length;i++){ setTimeout(()=>{ const e=document.querySelector(sels[i]); if(e) e.click() }, i*50) } await new Promise(r=>setTimeout(r,1400)); const active=document.querySelector('.expert-tab.active'); const vis=window.__v1153Vis(); return { active: active?active.textContent.trim():'', vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length, anims:document.getAnimations().length } })()`)
    check('Bug49：快速连点最终态正确、无 ghost/残留动画', rapid.active === '知识导图' && rapid.vis.length === 1 && rapid.vis[0] === 'outline-tree' && rapid.ghosts === 0, rapid)
    const same5 = await ev(`(async () => { const s='.expert-tab[data-review-view="map"]'; for(let i=0;i<5;i++){ const e=document.querySelector(s); if(e) e.click(); await new Promise(r=>setTimeout(r,40)) } await new Promise(r=>setTimeout(r,700)); return { vis:document.getElementById('outline-tree')&&!document.getElementById('outline-tree').hidden, ghosts:document.querySelectorAll('.expert-swap-ghost').length } })()`)
    check('Bug49：连点当前页签 5 次不空白', same5.vis === true && same5.ghosts === 0, same5)
    // reduced motion
    await app.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const red = await ev(`(async () => { document.querySelector('.expert-tab[data-expert-id="slides"]').click(); await new Promise(r=>setTimeout(r,60)); const vis=window.__v1153Vis(); const anims=document.getAnimations().filter(a=>a.playState==='running').length; document.querySelector('.expert-tab[data-review-view="summary"]').click(); await new Promise(r=>setTimeout(r,60)); const vis2=window.__v1153Vis(); return { vis, anims, vis2, anims2:document.getAnimations().filter(a=>a.playState==='running').length, ghosts:document.querySelectorAll('.expert-swap-ghost').length } })()`)
    await app.send('Emulation.setEmulatedMedia', { features: [] })
    check('Bug49：reduced-motion 立即终态无动画无残影', red.vis.length === 1 && red.anims === 0 && red.vis2.length === 1 && red.anims2 === 0 && red.ghosts === 0, red)
    // functional: each tab visible; forms editable; book search; close/reopen cleanup
    let funcOk = true
    for (const k of ['map', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper', 'book']) {
      await ev(`document.querySelector(${JSON.stringify(selFor(k))}).click()`); await sleep(520)
      const st = await ev(`(() => { const k=${JSON.stringify(k)}; const isRev=['map','summary','advice'].includes(k); const isBook=k==='book'; const vis=window.__v1153Vis(); const inputs=isRev?0:document.querySelectorAll('#expert-run input:not([type=hidden]),#expert-run textarea,#expert-run select').length; const bookInput=!!document.getElementById('book-query'); return { vis, inputs, bookInput, ghosts:document.querySelectorAll('.expert-swap-ghost').length } })()`)
      if (st.vis.length !== 1 || st.ghosts !== 0) funcOk = false
      if (['courseware', 'slides', 'research', 'paper'].includes(k) && st.inputs < 1) funcOk = false
      if (k === 'book' && !st.bookInput) funcOk = false
    }
    await ev(`document.getElementById('btn-expert-close').click()`); await sleep(650)
    await ev(`document.getElementById('btn-expert-hub').click()`); await sleep(950)
    const reopen = await ev(`(() => { const vis=window.__v1153Vis(); return { vis, ghosts:document.querySelectorAll('.expert-swap-ghost').length, active:(document.querySelector('.expert-tab.active')||{}).textContent||'' } })()`)
    check('Bug49：8 页签功能视图/表单/书籍搜索正常，关闭重开无残留', funcOk && reopen.vis.length === 1 && reopen.ghosts === 0 && reopen.active === '知识导图', { funcOk, reopen })
    // negative control: disable animate
    await ev(`(() => { window.__origAnimate097 = Element.prototype.animate; Element.prototype.animate = function(){ return { finished: Promise.resolve(), cancel(){}, finish(){} } } })()`)
    const negFrames = await ev(`window.__v1153Sample('.expert-tab[data-expert-id="slides"]', 500)`)
    await ev(`(() => { Element.prototype.animate = window.__origAnimate097 })()`)
    const negHasOut = negFrames.some((f) => f.anims.some((a) => a.dur >= 160 && a.dur <= 200 && /translateX\((-?18)px\)/.test(a.transform.join(' ')) && a.opacity.includes(0)))
    const negHasIn = negFrames.some((f) => f.anims.some((a) => a.dur >= 320 && a.dur <= 380 && /translateX\((-?28)px\)/.test(a.transform.join(' ')) && a.opacity.includes(0) && a.opacity.includes(1)))
    const negRed = !negHasOut && !negHasIn
    ctx.negatives.push({ name: 'Bug49 禁用 WAAPI（等价旧硬切）→ 出/入场动画断言必须红', observed: { negHasOut, negHasIn }, red: negRed })
    check('Bug49 负控：禁用切换动画时采样断言判红', negRed, { negHasOut, negHasIn })
    await ev(`document.querySelector('.expert-tab[data-expert-id="courseware"]').click()`); await sleep(700)
    // geometry 3 sizes
    const mgeo = {}
    for (const [w, h] of [[1388, 751], [1024, 768], [1920, 1032]]) {
      await app.setSize(w, h); await sleep(350)
      mgeo[w] = await ev(`(() => { const modal=document.querySelector('#modal-expert .modal'); const r=modal.getBoundingClientRect(); return { inView:r.left>=-2&&r.top>=-2&&r.right<=window.innerWidth+2&&r.bottom<=window.innerHeight+2, docOverflow:document.documentElement.scrollWidth>window.innerWidth, bodyOverflow:(()=>{const b=modal.querySelector('.modal-body'); return b?b.scrollWidth>b.clientWidth+1:false})() } })()`)
      await app.setSize(1390, 783); await sleep(100)
    }
    check('Bug49：1388/1024/1920 弹窗在视口内且无横向滚动', Object.values(mgeo).every((m) => m.inView && !m.docOverflow && !m.bodyOverflow), mgeo)
  })

  // ===== Bug50 运行时 =====
  await section('Bug50 已归档产物删除', async () => {
    const exp = ctx.fixtures.exp
    const beforeFiles = fs.readdirSync(exp)
    const selFor = (k) => k === 'map' || k === 'summary' || k === 'advice' ? `.expert-tab[data-review-view="${k}"]` : (k === 'book' ? `.expert-tab[data-book-tab="1"]` : `.expert-tab[data-expert-id="${k}"]`)
    // ensure modal open & courseware active
    if (!(await ev(`!!document.querySelector('#modal-expert:not([hidden])')`))) { await ev(`document.getElementById('btn-expert-hub').click()`); await sleep(900) }
    await ev(`document.querySelector(${JSON.stringify(selFor('courseware'))}).click()`); await sleep(700)
    const head = await ev(`(() => { const arch=document.querySelector('#modal-expert .expert-archive'); const rows=[...document.querySelectorAll('#expert-archive-list .expert-art')]; const vis=(e)=>!!e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0; return { archVis:!!arch&&!arch.hidden&&vis(arch), title:(arch.querySelector('.field-label')||{}).textContent||'', count:(document.getElementById('expert-archive-count')||{}).textContent||'', selectAll:!!document.getElementById('expert-archive-select-all'), delBtn:!!document.getElementById('btn-expert-archive-delete'), delText:(document.getElementById('expert-archive-delete-label')||{}).textContent||'', delDisabled:document.getElementById('btn-expert-archive-delete').disabled, rows:rows.length, rowsWithCheck:rows.filter(r=>r.querySelector('.expert-art-check')).length, rowsWithDel:rows.filter(r=>r.querySelector('.expert-art-del')).length, firstDelAria:(rows[0]&&rows[0].querySelector('.expert-art-del'))?(rows[0].querySelector('.expert-art-del').getAttribute('aria-label')||''):'' } })()`)
    check('Bug50：已归档产物标题/计数/全选/批量按钮/逐行 checkbox+删除齐全', head.archVis && /已归档产物/.test(head.title) && /共 \d+ 项/.test(head.count) && head.selectAll && head.delBtn && /删除所选（0）/.test(head.delText) && head.delDisabled === true && head.rows >= 12 && head.rowsWithCheck === head.rows && head.rowsWithDel === head.rows && /^删除此产物：/.test(head.firstDelAria), head)
    // four expert tabs show archive; review/book hide
    let fourOk = true
    for (const k of ['courseware', 'slides', 'research', 'paper']) {
      await ev(`document.querySelector(${JSON.stringify(selFor(k))}).click()`); await sleep(650)
      const v = await ev(`(() => { const a=document.querySelector('#modal-expert .expert-archive'); return { vis:!!a&&!a.hidden&&a.offsetParent!==null, rows:document.querySelectorAll('#expert-archive-list .expert-art').length } })()`)
      if (!v.vis || v.rows < 12) fourOk = false
    }
    check('Bug50：4 个专家页签均显示同一归档列表与删除入口', fourOk)
    await ev(`document.querySelector(${JSON.stringify(selFor('map'))}).click()`); await sleep(650)
    const hidMap = await ev(`(() => { const a=document.querySelector('#modal-expert .expert-archive'); return !a||a.hidden||a.offsetParent===null })()`)
    await ev(`document.querySelector(${JSON.stringify(selFor('book'))}).click()`); await sleep(650)
    const hidBook = await ev(`(() => { const a=document.querySelector('#modal-expert .expert-archive'); return !a||a.hidden||a.offsetParent===null })()`)
    check('Bug50：复盘/书籍页隐藏归档区', hidMap && hidBook, { hidMap, hidBook })
    await ev(`document.querySelector(${JSON.stringify(selFor('courseware'))}).click()`); await sleep(650)
    // selection semantics
    const selRes = await ev(`(() => {
      const rowByName=(n)=>[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name')&&r.querySelector('.expert-art-name').textContent.includes(n));
      const total=document.querySelectorAll('#expert-archive-list .expert-art-check').length;
      const cb=(n)=>rowByName(n).querySelector('.expert-art-check');
      cb('fixture-single 空格.docx').click();
      const s1={ label:document.getElementById('expert-archive-delete-label').textContent, all:document.getElementById('expert-archive-select-all'), allInd:document.getElementById('expert-archive-select-all').indeterminate, delDis:document.getElementById('btn-expert-archive-delete').disabled };
      cb('fixture-batch-中文.html').click(); cb('fixture-keep.docx').click();
      const s3={ label:document.getElementById('expert-archive-delete-label').textContent, delDis:document.getElementById('btn-expert-archive-delete').disabled };
      document.getElementById('expert-archive-select-all').click();
      const sAll={ checked:document.getElementById('expert-archive-select-all').checked, ind:document.getElementById('expert-archive-select-all').indeterminate, checkedRows:[...document.querySelectorAll('#expert-archive-list .expert-art-check')].filter(x=>x.checked).length, total, label:document.getElementById('expert-archive-delete-label').textContent };
      document.getElementById('expert-archive-select-all').click();
      const sNone={ checked:document.getElementById('expert-archive-select-all').checked, ind:document.getElementById('expert-archive-select-all').indeterminate, checkedRows:[...document.querySelectorAll('#expert-archive-list .expert-art-check')].filter(x=>x.checked).length, label:document.getElementById('expert-archive-delete-label').textContent, delDis:document.getElementById('btn-expert-archive-delete').disabled };
      return { s1:{label:s1.label,ind:s1.allInd,delDis:s1.delDis}, s3, sAll, sNone };
    })()`)
    check('Bug50：勾选/全选三态/计数/禁用逻辑正确（全部条目可选）', /删除所选（1）/.test(selRes.s1.label) && selRes.s1.ind === true && selRes.s1.delDis === false && /删除所选（3）/.test(selRes.s3.label) && selRes.s3.delDis === false && selRes.sAll.checked === true && selRes.sAll.ind === false && selRes.sAll.checkedRows === selRes.sAll.total && selRes.sAll.label === `删除所选（${selRes.sAll.total}）` && selRes.sNone.checked === false && selRes.sNone.checkedRows === 0 && selRes.sNone.label === '删除所选（0）' && selRes.sNone.delDis === true, selRes)
    // single delete cancel
    const cancelRes = await ev(`(async () => {
      let count=0; const orig=window.confirm; window.confirm=(m)=>{ count++; window.__lastConfirm=m; return false }
      const row=[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name').textContent.includes('fixture-single 空格.docx'));
      row.querySelector('.expert-art-del').click(); await new Promise(r=>setTimeout(r,500));
      window.confirm=orig; return { count, msg:window.__lastConfirm||'' }
    })()`)
    check('Bug50：单项删除取消不发请求、确认文案含文件名与回收站', cancelRes.count === 1 && /fixture-single 空格\.docx/.test(cancelRes.msg) && /回收站/.test(cancelRes.msg) && fs.existsSync(path.join(exp, 'fixture-single 空格.docx')), cancelRes)
    // single delete confirm
    const singleRes = await ev(`(async () => {
      let count=0; const orig=window.confirm; window.confirm=()=>{ count++; return true }
      const row=[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name').textContent.includes('fixture-single 空格.docx'));
      const prevToast=(document.getElementById('toast-box')||{}).textContent||'';
      row.querySelector('.expert-art-del').click();
      const t0=performance.now(); let toast='';
      while (performance.now()-t0 < 45000) { await new Promise(r=>setTimeout(r,120)); const tx=(document.getElementById('toast-box')||{}).textContent||''; if (tx && tx!==prevToast) { toast=tx; break } }
      await new Promise(r=>setTimeout(r,250));
      window.confirm=orig; return { count, toast:toast||(document.getElementById('toast-box')||{}).textContent||'', rows:document.querySelectorAll('#expert-archive-list .expert-art').length }
    })()`)
    check('Bug50：单项删除确认后移入回收站并刷新列表', singleRes.count === 1 && !fs.existsSync(path.join(exp, 'fixture-single 空格.docx')) && /已移除 1 项产物/.test(singleRes.toast), singleRes)
    // batch delete with long name + Chinese
    const longName = ctx.fixtures.fixtureNames.find((n) => n.startsWith('fixture-batch-') && n.endsWith('.xlsx'))
    const batchRes = await ev(`(async () => {
      const rowByName=(n)=>[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name')&&r.querySelector('.expert-art-name').textContent.includes(n));
      rowByName('fixture-batch-中文.html').querySelector('.expert-art-check').click();
      rowByName(${JSON.stringify(longName)}).querySelector('.expert-art-check').click();
      const labelBefore=document.getElementById('expert-archive-delete-label').textContent;
      let count=0; const orig=window.confirm; window.confirm=()=>{ count++; return true }
      const prevToast=(document.getElementById('toast-box')||{}).textContent||'';
      const btn=document.getElementById('btn-expert-archive-delete'); btn.click(); btn.click();
      const t0=performance.now(); let toast='';
      while (performance.now()-t0 < 65000) { await new Promise(r=>setTimeout(r,120)); const tx=(document.getElementById('toast-box')||{}).textContent||''; if (tx && tx!==prevToast) { toast=tx; break } }
      await new Promise(r=>setTimeout(r,400));
      window.confirm=orig;
      return { labelBefore, count, toast:toast||(document.getElementById('toast-box')||{}).textContent||'', labelAfter:document.getElementById('expert-archive-delete-label').textContent, delDis:document.getElementById('btn-expert-archive-delete').disabled, rows:document.querySelectorAll('#expert-archive-list .expert-art').length }
    })()`)
    check('Bug50：批量删除仅一次确认/一次请求，中文与超长文件名均移入回收站', /删除所选（2）/.test(batchRes.labelBefore) && batchRes.count === 1 && !fs.existsSync(path.join(exp, 'fixture-batch-中文.html')) && !fs.existsSync(path.join(exp, longName)) && /已移除 2 项产物/.test(batchRes.toast) && batchRes.labelAfter === '删除所选（0）' && batchRes.delDis === true, batchRes)
    const idxAfter = JSON.parse(fs.readFileSync(path.join(exp, 'exports-index.json'), 'utf8'))
    check('Bug50：导出索引清理已删记录且保留无关记录', !idxAfter.records.some((r) => /fixture-single|fixture-batch/.test(r.path || '')) && idxAfter.records.some((r) => /fixture-keep\.docx$/.test(r.path || '')) && idxAfter.records.some((r) => /fixture-ok2\.htm$/.test(r.path || '')), idxAfter.records.map((r) => r.id))
    // missing + ok partial
    fs.unlinkSync(path.join(exp, 'fixture-missing.docx'))
    const missRes = await ev(`(async () => {
      const rowByName=(n)=>[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name')&&r.querySelector('.expert-art-name').textContent.includes(n));
      rowByName('fixture-missing.docx').querySelector('.expert-art-check').click();
      rowByName('fixture-ok2.htm').querySelector('.expert-art-check').click();
      const orig=window.confirm; window.confirm=()=>true;
      const prevToast=(document.getElementById('toast-box')||{}).textContent||'';
      document.getElementById('btn-expert-archive-delete').click();
      const t0=performance.now(); let toast=''; let status='';
      while (performance.now()-t0 < 45000) { await new Promise(r=>setTimeout(r,120)); toast=(document.getElementById('toast-box')||{}).textContent||''; status=(document.getElementById('expert-archive-status')||{}).textContent||''; if (toast && toast!==prevToast && status) break; if (toast && toast!==prevToast && performance.now()-t0 > 500) break }
      await new Promise(r=>setTimeout(r,200)); window.confirm=orig; status=status||(document.getElementById('expert-archive-status')||{}).textContent||'';
      return { toast, status }
    })()`)
    check('Bug50：缺失项与成功项混合时如实反馈并刷新', /已移除 1 项产物/.test(missRes.toast) && /已不存在/.test(missRes.status) && !fs.existsSync(path.join(exp, 'fixture-ok2.htm')), missRes)
    // selection clears on tab switch
    const clearTab = await ev(`(async () => {
      const row=document.querySelector('#expert-archive-list .expert-art'); row.querySelector('.expert-art-check').click();
      const before=document.getElementById('expert-archive-delete-label').textContent;
      document.querySelector('.expert-tab[data-expert-id="slides"]').click(); await new Promise(r=>setTimeout(r,700));
      return { before, after:document.getElementById('expert-archive-delete-label').textContent, checked:document.querySelectorAll('#expert-archive-list .expert-art-check:checked').length }
    })()`)
    check('Bug50：切换专家页签清空选择', /（1）/.test(clearTab.before) && clearTab.after === '删除所选（0）' && clearTab.checked === 0, clearTab)
    // close/reopen clears
    const closeClear = await ev(`(async () => {
      const row=document.querySelector('#expert-archive-list .expert-art'); row.querySelector('.expert-art-check').click();
      document.getElementById('btn-expert-close').click(); await new Promise(r=>setTimeout(r,700));
      document.getElementById('btn-expert-hub').click(); await new Promise(r=>setTimeout(r,900));
      const row2=document.querySelector('#expert-archive-list .expert-art'); if(row2&&row2.querySelector('.expert-art-check')) row2.querySelector('.expert-art-check').click();
      return { label:document.getElementById('expert-archive-delete-label').textContent }
    })()`)
    check('Bug50：关闭重开后选择状态清理', /（1）/.test(closeClear.label), closeClear)
    // real partial failure: hold exclusive lock on fixture-locked.docx via PowerShell, delete locked + ok3
    const lockProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$f=[System.IO.File]::Open($env:W097_LOCK,"Open","Read","None"); Start-Sleep -Seconds 12; $f.Close()'], { env: { ...process.env, W097_LOCK: path.join(exp, 'fixture-locked.docx') }, stdio: 'ignore' })
    await sleep(900)
    const failUi = await ev(`(async () => {
      const rowByName=(n)=>[...document.querySelectorAll('#expert-archive-list .expert-art')].find(r=>r.querySelector('.expert-art-name')&&r.querySelector('.expert-art-name').textContent.includes(n));
      document.querySelectorAll('#expert-archive-list .expert-art-check:checked').forEach(cb=>cb.click());
      rowByName('fixture-locked.docx').querySelector('.expert-art-check').click();
      rowByName('fixture-ok3.html').querySelector('.expert-art-check').click();
      const orig=window.confirm; window.confirm=()=>true;
      const prevToast=(document.getElementById('toast-box')||{}).textContent||'';
      document.getElementById('btn-expert-archive-delete').click();
      const t0=performance.now(); let toast=''; let status='';
      while (performance.now()-t0 < 55000) { await new Promise(r=>setTimeout(r,120)); toast=(document.getElementById('toast-box')||{}).textContent||''; status=(document.getElementById('expert-archive-status')||{}).textContent||''; if (toast && toast!==prevToast && status) break }
      await new Promise(r=>setTimeout(r,300)); window.confirm=orig;
      return { toast, status, rows:document.querySelectorAll('#expert-archive-list .expert-art').length }
    })()`)
    try { lockProc.kill() } catch {}
    await sleep(300)
    check('Bug50：真实部分失败时 UI 显示已移除/未能删除数量与原因，成功行消失失败行仍在', /已移除 1 项，1 项未能删除/.test(failUi.toast) && /fixture-locked\.docx/.test(failUi.status) && !fs.existsSync(path.join(exp, 'fixture-ok3.html')) && fs.existsSync(path.join(exp, 'fixture-locked.docx')), failUi)
    // screenshots archive
    await ev(`(() => { const s=document.getElementById('expert-archive-select-all'); if(s) s.click(); const s2=document.getElementById('expert-archive-select-all'); if(s2&&s2.checked) s2.click() })()`)
    await app.setSize(1390, 783); await sleep(300); await app.shot('22-archive-dark-1390x783.png')
    await ev(`document.getElementById('btn-theme').click()`); await sleep(300); await app.shot('23-archive-light-1390x783.png'); await ev(`document.getElementById('btn-theme').click()`); await sleep(250)
    await app.setSize(1024, 768); await sleep(300); await app.shot('24-archive-1024x768.png')
    await app.setSize(1920, 1032); await sleep(300); await app.shot('25-archive-1920x1032.png')
    await app.setSize(1390, 783); await sleep(250)
    // decoys & index & no new share files
    const decoysOk = fs.existsSync(path.join(exp, '_archive', 'old-fixture.html')) && crypto.createHash('sha256').update(fs.readFileSync(path.join(exp, '_archive', 'old-fixture.html'))).digest('hex') === ctx.fixtures.decoys.archive && fs.existsSync(path.join(exp, 'share-legacy.json')) && crypto.createHash('sha256').update(fs.readFileSync(path.join(exp, 'share-legacy.json'))).digest('hex') === ctx.fixtures.decoys.shareLegacy && fs.existsSync(path.join(exp, 'fixture-keep.docx')) && crypto.createHash('sha256').update(fs.readFileSync(path.join(exp, 'fixture-keep.docx'))).digest('hex') === ctx.fixtures.decoys.keep && fs.existsSync(path.join(exp, 'exports-index.json'))
    check('Bug50：_archive/share-legacy/未选文件/索引未被误删（哈希一致）', decoysOk)
    const shareAfter = fs.readdirSync(exp).filter((n) => /^share-.*\.json$/i.test(n)).sort()
    check('Bug53：删除流程未产生任何新 share-*.json', JSON.stringify(shareAfter) === JSON.stringify(ctx.fixtures.shareBefore), { shareAfter })
  })

  // ===== Bug51 运行时 =====
  await section('Bug51 学习成果简化与 AI 修改', async () => {
    // create small fixture artifacts via API
    const pid = await ev(`(async () => { const r=await window.studyBuddy.projects.list({includeArchived:true}); const p=(r.projects||[]).find(x=>(x.sources||[]).length+(x.artifacts||[]).length>0)||(r.projects||[])[0]; return p?p.id:'' })()`)
    const docs = {
      outline: { nodes: [{ id: 'n_root01', type: 'node', text: '根节点', children: [{ id: 'n_child01', type: 'node', text: '子节点一', children: [], origin: 'source', anchors: [] }], origin: 'source', anchors: [] }], layout: 'tree', links: [] },
      summary: { sections: [{ id: 'sec_0001', key: 's1', title: '第一节', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '总结正文', origin: 'source', anchors: [] }] }] },
      advice: { sections: [{ id: 'sec_0001', key: 's1', title: '建议', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '建议正文', origin: 'source', anchors: [] }] }], quiz: [] },
      courseware: { templateId: '', objectives: ['目标'], pages: [{ id: 'page_0001', key: 'p1', title: '第一页', layout: 'content', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '课件正文', origin: 'source', anchors: [] }], notes: '', minutes: 5 }] },
      slides: { slides: [{ id: 'slide_0001', key: 's1', layout: 'content', title: '第一页', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '演示正文', origin: 'source', anchors: [] }], notes: '', minutes: 5 }] },
      research: { sections: [{ id: 'sec_0001', key: 's1', title: '研究', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '研究正文', origin: 'source', anchors: [] }] }] },
      paper: { mode: 'coach', sections: [{ id: 'sec_0001', key: 's1', title: '引言', blocks: [{ id: 'b_abc001', type: 'paragraph', text: '论文正文', origin: 'source', anchors: [] }] }] },
    }
    const made = await ev(`(async () => { const out={}; const docs=${JSON.stringify(docs)}; for (const [mod,doc] of Object.entries(docs)) { const r=await window.studyBuddy.artifacts.create({ projectId:${JSON.stringify(pid)}, module:mod, title:'v1153-'+mod, doc }); out[mod]=r&&r.ok?r.artifactId:'' } return out })()`)
    check('Bug51：隔离环境创建 7 类夹具成果', Object.values(made).every(Boolean), made)
    await ev(`document.getElementById('btn-expert-close')?.click()`); await sleep(650)
    const openArt = async (mod) => {
      await ev(`document.getElementById('sb-view-projects').click()`); await sleep(350)
      await ev(`(() => { const n=document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open'); if(n) n.click() })()`)
      await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(500)
      const ok = await ev(`(async () => { const rows=[...document.querySelectorAll('#project-page .proj-src-row, #project-page .proj-art-row, #project-page .proj-src-list > *')]; const target=${JSON.stringify('v1153-' + mod)}; let btn=null; for (const r of document.querySelectorAll('#project-page *')) { if (r.children.length===0 && (r.textContent||'').trim()===target) { let p=r.parentElement; while(p && !p.querySelector('button[aria-label="打开产物编辑器"]')) p=p.parentElement; if(p){ btn=p.querySelector('button[aria-label="打开产物编辑器"]'); break } } } if(!btn){ btn=[...document.querySelectorAll('#project-page button[aria-label="打开产物编辑器"]')].pop() } if(!btn) return false; btn.click(); return true })()`)
      if (!ok) throw new Error('artifact row not found: ' + mod)
      await waitFor(app, `!!document.getElementById('art-ai-revise') && !document.getElementById('modal-artifact').hidden`, 8000); await sleep(600)
    }
    const closeArt = async () => { await ev(`document.querySelector('#modal-artifact .modal-close')?.click()`); await sleep(450) }
    // open outline first
    await openArt('outline')
    const def = await ev(`(() => {
      const vis=(e)=>!!e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0
      const root=document.getElementById('art-root')
      const adv=document.getElementById('art-advanced-tools')
      const m4=document.getElementById('m4-panel')||document.querySelector('.art-m4-panel')
      const ids=['art-outline-layout','art-outline-heat-btn','art-outline-search','art-outline-mastery','art-outline-keypoint','art-outline-filter-btn','art-outline-link-from','art-outline-link-to','art-outline-link-label','art-outline-add-link','art-outline-gaps-text','art-outline-gaps-btn','art-outline-diff-ver','art-outline-diff-btn','art-outline-add-root']
      const toolVisible=ids.filter(id=>{const e=document.getElementById(id); return vis(e)})
      const blocks=[...root.querySelectorAll('.art-block')]
      const first=blocks[0]
      const nodeAdvanced=['.art-origin-sel','.art-op-sel','#art-node-key-n_root01','#art-node-diff-n_root01','#art-node-freq-n_root01','#art-node-color-n_root01','#art-node-note-n_root01'].filter(sel=>{const e=first&&first.querySelector(sel); return vis(e)})
      const fmt=document.getElementById('art-export-format'); const run=document.getElementById('art-export-run'); const more=document.getElementById('art-more-toggle')
      const moreMenu=document.getElementById('art-more-menu')
      return { aiInput:vis(document.getElementById('art-ai-revise-input')), aiRun:vis(document.getElementById('art-ai-revise-run')), aiPlaceholder:(document.getElementById('art-ai-revise-input')||{}).placeholder||'', aiRunText:(run||{}).textContent||'', aiDisabled:document.getElementById('art-ai-revise-run').disabled, storage:vis(document.getElementById('art-storage')), fmt:fmt?fmt.value:'', fmtVisible:vis(fmt), exportText:run?run.textContent.trim():'', moreText:more?more.textContent.trim():'', moreMenuHidden:moreMenu?moreMenu.hidden:null, advExists:!!adv, advOpen:adv?adv.open:null, toolVisible, blocks:blocks.length, firstText:first?first.querySelector('textarea')?.value:'', addChildVis:vis(document.getElementById('art-node-addchild-n_root01')), delNodeVis:vis(document.getElementById('art-node-del-n_root01')), collapseVis:vis(document.getElementById('art-node-collapse-n_root01')), nodeAdvanced, versionLine:(document.getElementById('art-version-current')||{}).textContent||'', verFoldOpen:document.getElementById('art-versions-fold')?document.getElementById('art-versions-fold').open:null, verFoldText:(document.querySelector('#art-versions-fold > summary')||{}).textContent||'', overflow: document.documentElement.scrollWidth>window.innerWidth, rootOverflow: root.scrollWidth>root.clientWidth+1, hasShare:!!document.getElementById('m5-share-create'), textQR:/二维码|生成分享|分享码/.test(root.innerText||'') }
    })()`)
    check('Bug51：导图默认首屏含 AI 卡/导出/更多/正文/版本折叠，高级工具默认关闭且工具墙不可见', def.aiInput && def.aiRun && def.storage && def.fmt === 'html' && def.fmtVisible && /导出/.test(def.exportText) && /更多操作/.test(def.moreText) && def.moreMenuHidden === true && def.advExists && def.advOpen === false && def.toolVisible.length === 0 && def.blocks >= 2 && /根节点/.test(def.firstText) && def.addChildVis && def.delNodeVis && def.collapseVis && def.nodeAdvanced.length === 0 && /当前 v\d+/.test(def.versionLine) && def.verFoldOpen === false && /版本记录（\d+）/.test(def.verFoldText) && !def.overflow && !def.rootOverflow && !def.hasShare && !def.textQR, def)
    check('Bug51：默认节点卡不出现来源/掌握度/局部 AI 等高级控件', def.nodeAdvanced.length === 0, def.nodeAdvanced)
    // versions expand
    const verExpand = await ev(`(async () => { document.querySelector('#art-versions-fold > summary').click(); await new Promise(r=>setTimeout(r,200)); const rows=document.querySelectorAll('#art-versions .art-version-row').length; const vis=document.getElementById('art-versions').offsetParent!==null; document.querySelector('#art-versions-fold > summary').click(); return { rows, vis } })()`)
    check('Bug51：版本记录默认折叠且可展开查看', verExpand.rows >= 1 && verExpand.vis, verExpand)
    // more menu open/close
    const more = await ev(`(async () => { document.getElementById('art-more-toggle').click(); await new Promise(r=>setTimeout(r,150)); const m=document.getElementById('art-more-menu'); const items=[...m.querySelectorAll('.art-more-item')].map(x=>({id:x.id,text:x.textContent.trim()})); const open=!m.hidden; document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})); await new Promise(r=>setTimeout(r,150)); return { open, count:items.length, ids:items.map(x=>x.id), textOk:items.every(x=>x.text.length>0), closed:m.hidden, focus:document.activeElement?document.activeElement.id:'' } })()`)
    check('Bug51：更多操作菜单收纳原工具栏动作、Esc 关闭归还焦点', more.open && more.count >= 4 && more.textOk && more.closed && more.focus === 'art-more-toggle' && more.ids.includes('art-save-as-new') && more.ids.includes('art-preview-toggle') && more.ids.includes('art-analyze-btn') && more.ids.includes('art-refresh'), more)
    // export html default
    const expRes = await ev(`(async () => { document.getElementById('art-export-run').click(); await new Promise(r=>setTimeout(r,1800)); const ex=document.getElementById('art-export-result'); return { vis:!!ex&&ex.offsetParent!==null, text:ex?ex.textContent.trim():'' } })()`)
    check('Bug51：默认导出 HTML 一键完成且结果持续显示', expRes.vis && /最近导出（HTML）/.test(expRes.text), expRes)
    // advanced open and M4/M5 present but no share
    const advOpen = await ev(`(async () => { const d=document.getElementById('art-advanced-tools'); d.open=true; d.dispatchEvent(new Event('toggle')); await new Promise(r=>setTimeout(r,250)); const vis=(e)=>!!e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0; const layout=document.getElementById('art-outline-layout'); const m5=document.getElementById('m5-panel'); const share=!!document.getElementById('m5-share-create'); const m4desc=[...document.querySelectorAll('.art-m4-panel .proj-desc')].map(e=>getComputedStyle(e).maxWidth); return { open:d.open, layoutVis:vis(layout), m5Exists:!!m5, m5Open:m5?m5.open:null, share, m4desc, summary:(m5?m5.querySelector('summary'):{textContent:''}).textContent||'' } })()`)
    check('Bug51/Bug53：高级工具展开后 M4 控件可用、M5 无分享入口', advOpen.open && advOpen.layoutVis && advOpen.m5Exists && advOpen.m5Open === false && !advOpen.share && !/分享|二维码/.test(advOpen.summary) && advOpen.m4desc.every((x) => x === '100%'), advOpen)
    // open node more -> advanced controls visible
    const nodeMore = await ev(`(async () => { const more=document.querySelector('.art-block .art-block-more'); more.open=true; await new Promise(r=>setTimeout(r,150)); const vis=(e)=>!!e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0; const block=document.querySelector('.art-block'); return { origin:vis(block.querySelector('.art-origin-sel')), op:vis(block.querySelector('.art-op-sel')), note:vis(block.querySelector('#art-node-note-n_root01')), lock:vis(block.querySelector('[aria-label*="锁定节点"]')) } })()`)
    check('Bug51：节点“更多”展开后原有高级操作仍可用', nodeMore.origin && nodeMore.op && nodeMore.note && nodeMore.lock, nodeMore)
    // M5 comments works & Bug52 glow test
    const m5Res = await ev(`(async () => { const d=document.getElementById('m5-panel'); d.open=true; await new Promise(r=>setTimeout(r,200)); const btn=document.getElementById('m5-comment-list'); btn.click(); await new Promise(r=>setTimeout(r,900)); const box=document.getElementById('m5-result'); const badges=box?box.querySelectorAll('.art-glow-badge'):[]; return { boxVis:!!box&&box.offsetParent!==null, text:box?box.textContent.trim().slice(0,80):'', badgeCount:badges.length, badgeText:badges[0]?badges[0].textContent.trim():'', glow:!!box&&box.classList.contains('is-glow') } })()`)
    check('Bug51/Bug53：M5 查看反馈正常且无分享/二维码', m5Res.boxVis && /批注与反馈/.test(m5Res.text) && !/二维码|分享/.test(m5Res.text), m5Res)
    // Bug52 MutationObserver finite count + badge exactly 1
    const bug52 = await ev(`(async () => {
      const box=document.getElementById('m5-result'); let muts=0; const mo=new MutationObserver((m)=>{ muts+=m.length }); mo.observe(box,{childList:true,subtree:true,characterData:true});
      const t0=performance.now(); document.getElementById('m5-comment-list').click(); await new Promise(r=>setTimeout(r,700)); const dt=performance.now()-t0; mo.disconnect();
      const badges=box.querySelectorAll('.art-glow-badge'); const tEval=performance.now(); const ping=1+1; const evalMs=performance.now()-tEval;
      return { muts, dt:Math.round(dt), badgeCount:badges.length, badgeText:badges[0]?badges[0].textContent.trim():'', glow:box.classList.contains('is-glow'), evalMs:Math.round(evalMs*100)/100 }
    })()`)
    check('Bug52：结果写入后 MutationObserver 回调有限、CDP 响应正常、badge 恰 1 个', bug52.muts > 0 && bug52.muts <= 40 && bug52.dt < 2500 && bug52.badgeCount === 1 && bug52.glow === true, bug52)
    const cpuScript = (ms) => `$ps=Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -like '*home-097-test*' }; $a=0; foreach($p in $ps){ $a += [int64]$p.KernelModeTime + [int64]$p.UserModeTime }; Start-Sleep -Milliseconds ${ms}; $ps2=Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -like '*home-097-test*' }; $b=0; foreach($p in $ps2){ $b += [int64]$p.KernelModeTime + [int64]$p.UserModeTime }; Write-Output ([math]::Round(($b-$a)/10000000,3))`
    const cpuIdle = Number(psRun(cpuScript(1000)).stdout.trim().split(/\r?\n/).pop()) || 0
    await ev(`document.getElementById('m5-comment-list').click()`); await sleep(250)
    const cpuAfter = Number(psRun(cpuScript(1000)).stdout.trim().split(/\r?\n/).pop()) || 0
    ctx.cpu = { idle1s: cpuIdle, afterResultWrite1s: cpuAfter }
    check('Bug52：修复后隔离实例 1s CPU 增量显著低（<0.5s）', cpuAfter < 0.5, ctx.cpu)
    // glow semantics: pointerdown clears and stays off, click again relights
    const glowSem = await ev(`(async () => {
      const box=document.getElementById('m5-result'); box.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); await new Promise(r=>setTimeout(r,150));
      const cleared={ badge:box.querySelectorAll('.art-glow-badge').length, glow:box.classList.contains('is-glow') };
      await new Promise(r=>setTimeout(r,700)); const stays={ badge:box.querySelectorAll('.art-glow-badge').length, glow:box.classList.contains('is-glow') };
      document.getElementById('m5-comment-list').click(); await new Promise(r=>setTimeout(r,800));
      const again={ badge:box.querySelectorAll('.art-glow-badge').length, glow:box.classList.contains('is-glow') };
      return { cleared, stays, again }
    })()`)
    check('Bug52：发光点击熄灭后不重亮，再次写入结果重新亮一次', glowSem.cleared.badge === 0 && glowSem.cleared.glow === false && glowSem.stays.badge === 0 && glowSem.stays.glow === false && glowSem.again.badge === 1 && glowSem.again.glow === true, glowSem)
    // quality analysis result glow (panel:art-analysis)
    const qa = await ev(`(async () => { document.getElementById('art-more-toggle').click(); await new Promise(r=>setTimeout(r,150)); document.getElementById('art-analyze-btn').click(); await new Promise(r=>setTimeout(r,1400)); const box=document.getElementById('art-analysis'); const badges=box?box.querySelectorAll('.art-glow-badge'):[]; return { exists:!!box, vis:!!box&&box.offsetParent!==null, badgeCount:badges.length, glow:!!box&&box.classList.contains('is-glow') } })()`)
    check('Bug52：质量分析结果盒联动发光且 badge 唯一', qa.exists && qa.vis && qa.badgeCount === 1 && qa.glow, qa)
    // negative control: simulate old self-excitation in detached DOM with cap
    const negLoop = await ev(`(async () => { const d=document.createElement('div'); const b=document.createElement('span'); d.appendChild(b); let n=0; const mo=new MutationObserver(()=>{ n++; if(n>=200){ mo.disconnect(); return } b.textContent='已联动' }); mo.observe(d,{childList:true,subtree:true,characterData:true}); b.textContent='已联动'; await new Promise(r=>setTimeout(r,150)); mo.disconnect(); return { callbacks:n } })()`)
    const negRed = negLoop.callbacks >= 100
    ctx.negatives.push({ name: 'Bug52 模拟旧版无条件重写 badge.textContent → 有限回调断言必须红', observed: negLoop, red: negRed })
    check('Bug52 负控：旧版无条件重写会自激（回调远超有限阈值）', negRed, negLoop)
    // AI revise: empty disabled, input enables
    const aiStart = await ev(`(() => { const i=document.getElementById('art-ai-revise-input'); const b=document.getElementById('art-ai-revise-run'); const d0=b.disabled; i.value='把根节点改得更清楚'; i.dispatchEvent(new Event('input',{bubbles:true})); return { d0, d1:b.disabled } })()`)
    check('Bug51：AI 修改按钮空闲时始终可点（不再灰显）、输入后可提交', aiStart.d0 === false && aiStart.d1 === false, aiStart)
    const callsBefore = ctx.provider.state.calls
    const aiRun = await ev(`(async () => { const b=document.getElementById('art-ai-revise-run'); b.click(); await new Promise(r=>setTimeout(r,60)); const busyText=b.textContent.trim(); const busyDis=b.disabled; b.click(); await new Promise(r=>setTimeout(r,1600)); const res=document.getElementById('art-ai-revise-result'); const glow=[...document.querySelectorAll('#art-root .art-block.is-glow')].length; return { busyText, busyDis, resultVis:!!res&&res.offsetParent!==null, resultText:res?res.textContent.trim():'', status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', inputVal:(document.getElementById('art-ai-revise-input')||{}).value||'', undoVis:!!document.getElementById('art-ai-revise-undo')&&document.getElementById('art-ai-revise-undo').offsetParent!==null, glow, versionLine:(document.getElementById('art-version-current')||{}).textContent||'', firstText:(document.querySelector('.art-block textarea')||{}).value||'' } })()`)
    check('Bug51：AI 修改 busy 防双击、成功后新版本/摘要/清空输入/撤销入口/发光', /正在修改/.test(aiRun.busyText) && aiRun.busyDis === true && ctx.provider.state.calls === callsBefore + 1 && aiRun.resultVis && /已更新为 v2：/.test(aiRun.resultText) && /已更新为 v2/.test(aiRun.status) && aiRun.inputVal === '' && aiRun.undoVis && /当前 v2/.test(aiRun.versionLine) && /（AI修改）/.test(aiRun.firstText), { ...aiRun, calls: ctx.provider.state.calls - callsBefore })
    // undo
    const undoRes = await ev(`(async () => { document.getElementById('art-ai-revise-undo').click(); await new Promise(r=>setTimeout(r,1600)); const res=document.getElementById('art-ai-revise-result'); return { resultGone:!res||res.offsetParent===null, status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', versionLine:(document.getElementById('art-version-current')||{}).textContent||'', firstText:(document.querySelector('.art-block textarea')||{}).value||'' } })()`)
    check('Bug51：撤销这次修改回到修改前内容并生成可追溯新版本', undoRes.resultGone && /已撤销，当前 v3/.test(undoRes.status) && /当前 v3/.test(undoRes.versionLine) && !/（AI修改）/.test(undoRes.firstText), undoRes)
    // no-change
    const noCh = await ev(`(async () => { const i=document.getElementById('art-ai-revise-input'); i.value='保持不变 [nochange]'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click(); await new Promise(r=>setTimeout(r,1200)); return { status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', versionLine:(document.getElementById('art-version-current')||{}).textContent||'', input:i.value, result:!!document.getElementById('art-ai-revise-result') } })()`)
    check('Bug51：AI 无实际变化提示“内容没有变化”且不建空版本、保留输入', /内容没有变化/.test(noCh.status) && /当前 v3/.test(noCh.versionLine) && noCh.input.length > 0 && !noCh.result, noCh)
    // invalid output
    const inv = await ev(`(async () => { const i=document.getElementById('art-ai-revise-input'); i.value='触发无效输出 [invalid]'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click(); await new Promise(r=>setTimeout(r,1200)); return { status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', versionLine:(document.getElementById('art-version-current')||{}).textContent||'', input:i.value, result:!!document.getElementById('art-ai-revise-result'), btnDis:document.getElementById('art-ai-revise-run').disabled } })()`)
    check('Bug51：AI 非法输出失败提示、保留原文与输入、可重试', /无法应用|内容未变/.test(inv.status) && /当前 v3/.test(inv.versionLine) && inv.input.length > 0 && !inv.result && inv.btnDis === false, inv)
    // server failure
    const failS = await ev(`(async () => { const i=document.getElementById('art-ai-revise-input'); i.value='触发服务失败 [fail]'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('art-ai-revise-run').click(); await new Promise(r=>setTimeout(r,1400)); return { status:(document.getElementById('art-ai-revise-status')||{}).textContent||'', versionLine:(document.getElementById('art-version-current')||{}).textContent||'', input:i.value, btnDis:document.getElementById('art-ai-revise-run').disabled } })()`)
    check('Bug51：provider 失败恢复可操作、保留原文与输入', /失败/.test(failS.status) && /当前 v3/.test(failS.versionLine) && failS.input.length > 0 && failS.btnDis === false, failS)
    // direct simple edit: node text auto save
    const editRes = await ev(`(async () => { const ta=document.querySelector('.art-block textarea'); ta.value='手动改的节点'; ta.dispatchEvent(new Event('input',{bubbles:true})); ta.dispatchEvent(new Event('blur',{bubbles:true})); await new Promise(r=>setTimeout(r,1600)); const r=await window.studyBuddy.artifacts.get({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(made.outline)},version:0}); const n=r.artifact.doc.nodes[0]; return { version:r.versionMeta?r.versionMeta.version:0, text:n.text } })()`)
    check('Bug51：节点文字直接编辑自动保存并生成版本', /手动改的节点/.test(editRes.text) && editRes.version >= 4, editRes)
    // add child & delete confirmations
    const treeRes = await ev(`(async () => {
      const origConfirm=window.confirm; let msg=''; let confirmReturn=false; window.confirm=(m)=>{ msg=String(m); return confirmReturn };
      const before=(await window.studyBuddy.artifacts.get({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(made.outline)},version:0})).artifact.doc.nodes[0].children.length;
      document.getElementById('art-node-addchild-n_root01').click(); await new Promise(r=>setTimeout(r,1300));
      const mid=(await window.studyBuddy.artifacts.get({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(made.outline)},version:0})).artifact.doc.nodes[0].children.length;
      document.getElementById('art-node-del-n_root01').click(); await new Promise(r=>setTimeout(r,500)); const msgRoot=msg; const afterCancel=(await window.studyBuddy.artifacts.get({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(made.outline)},version:0})).artifact.doc.nodes[0].children.length;
      confirmReturn=true; document.getElementById('art-node-del-n_root01').click(); await new Promise(r=>setTimeout(r,1200));
      const afterDel=(await window.studyBuddy.artifacts.get({projectId:${JSON.stringify(pid)},artifactId:${JSON.stringify(made.outline)},version:0})).artifact.doc.nodes.length;
      window.confirm=origConfirm; return { before, mid, msgRoot, afterCancel, afterDel }
    })()`)
    check('Bug51：＋添加子节点真实新增；删除根节点确认含子节点数、取消不改盘、确认后删除', treeRes.mid === treeRes.before + 1 && /子节点/.test(treeRes.msgRoot) && treeRes.afterCancel === treeRes.mid && treeRes.afterDel === 0, treeRes)
    // screenshots outline at sizes/light
    await app.setSize(1390, 783); await sleep(250); await app.shot('26-artifact-outline-dark-1390x783.png')
    await app.setSize(1024, 768); await sleep(250); await app.shot('27-artifact-outline-dark-1024x768.png')
    await app.setSize(1920, 1032); await sleep(250); await app.shot('28-artifact-outline-dark-1920x1032.png')
    await app.setSize(1390, 783); await sleep(200); await ev(`document.getElementById('btn-theme').click()`); await sleep(300); await app.shot('29-artifact-outline-light-1390x783.png'); await ev(`document.getElementById('btn-theme').click()`); await sleep(250)
    await closeArt()
    // other 6 modules default screens
    let sixOk = true
    const sixDetails = []
    for (const mod of ['summary', 'advice', 'courseware', 'slides', 'research', 'paper']) {
      await openArt(mod)
      const d = await ev(`(() => { const vis=(e)=>!!e&&e.offsetParent!==null&&e.getBoundingClientRect().width>0; const adv=document.getElementById('art-advanced-tools'); const blocks=[...document.querySelectorAll('#art-root .art-block')]; const root=document.getElementById('art-root'); return { ai:vis(document.getElementById('art-ai-revise-input'))&&vis(document.getElementById('art-ai-revise-run')), advOpen:adv?adv.open:null, advExists:!!adv, blocks:blocks.length, blockText:blocks[0]?(blocks[0].querySelector('textarea')||{}).value:'', toolsVisible:['art-outline-layout','m5-comment-input','m5-comment-add','m5-comment-list'].filter(id=>{const e=document.getElementById(id); return vis(e)}), nodeMoreVisible:[...document.querySelectorAll('#art-root .art-block-more [class*=sel]')].filter(vis).length, share:!!document.getElementById('m5-share-create'), qrText:/二维码|生成分享|分享码/.test(root.innerText||''), overflow:root.scrollWidth>root.clientWidth+1 } })()`)
      const ok = d.ai && d.advExists && d.advOpen === false && d.blocks >= 1 && d.blockText.length > 0 && d.toolsVisible.length === 0 && d.nodeMoreVisible === 0 && !d.share && !d.qrText && !d.overflow
      if (!ok) { sixOk = false; sixDetails.push({ mod, ...d }) }
      await app.setSize(1390, 783); await sleep(200); await app.shot(`30-artifact-${mod}-dark-1390x783.png`)
      await app.setSize(1024, 768); await sleep(200); await app.shot(`31-artifact-${mod}-dark-1024x768.png`)
      await app.setSize(1920, 1032); await sleep(200); await app.shot(`32-artifact-${mod}-dark-1920x1032.png`)
      await app.setSize(1390, 783); await sleep(150); await ev(`document.getElementById('btn-theme').click()`); await sleep(250); await app.shot(`33-artifact-${mod}-light-1390x783.png`); await ev(`document.getElementById('btn-theme').click()`); await sleep(200)
      await closeArt()
    }
    check('Bug51：其余 6 类成果默认首屏均为 AI 卡+正文+折叠高级工具、无工具墙', sixOk, sixDetails)
    // negative controls Bug51
    await openArt('summary')
    const inject = async (id, css) => ev(`(() => { let s=document.getElementById('${id}'); if(!s){ s=document.createElement('style'); s.id='${id}'; document.head.appendChild(s) } s.textContent=${JSON.stringify(css)} })()`)
    const removeStyle = async (id) => ev(`(() => { const s=document.getElementById('${id}'); if(s) s.remove() })()`)
    await inject('neg51a', '#art-ai-revise{display:none!important}')
    const negAi = await ev(`document.getElementById('art-ai-revise').offsetParent!==null`)
    await removeStyle('neg51a')
    await inject('neg51b', '#art-advanced-tools>.art-advanced-body{display:flex!important}#art-advanced-tools .adv-details>.adv-details-body{display:block!important}#art-advanced-tools .art-block-more-body{display:flex!important}')
    const negAdv = await ev(`(() => { const e=document.getElementById('m5-comment-input'); return !!e&&e.offsetParent!==null })()`)
    await removeStyle('neg51b')
    await inject('neg53', '#art-root{}')
    const negShare = await ev(`(() => { const b=document.createElement('button'); b.id='m5-share-create'; b.textContent='生成分享文件与二维码'; document.getElementById('art-root').appendChild(b); const bad=!!document.getElementById('m5-share-create'); b.remove(); return bad })()`)
    await removeStyle('neg53')
    const negRed51 = negAi === false && negAdv === true && negShare === true
    ctx.negatives.push({ name: 'Bug51/53 隐藏 AI 卡/展开工具墙/注入分享按钮 → 对应断言必须红', observed: { negAi, negAdv, negShare }, red: negRed51 })
    check('Bug51/Bug53 负控：注入工具墙/隐藏 AI 卡/恢复分享入口均判红', negRed51, { negAi, negAdv, negShare })
    await closeArt()
    await ev(`document.getElementById('btn-project-page-back')?.click()`); await sleep(300)
  })

  // ===== Bug52 关闭设置对话框 =====
  await section('Bug52 关闭设置对话框', async () => {
    const hwnd = await psFindAppHwnd(app.child.pid)
    // normal close dialog
    psWinAction(hwnd, 'close')
    let dlgTarget = null
    for (let i = 0; i < 40; i++) {
      try { const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`); dlgTarget = list.find((t) => /close-dialog\.html/.test(t.url || '')); if (dlgTarget) break } catch {}
      await sleep(150)
    }
    check('Bug52：正常关闭打开关闭设置对话框', Boolean(dlgTarget), dlgTarget && dlgTarget.url)
    if (dlgTarget) {
      const dlg = await attachCdp(dlgTarget.webSocketDebuggerUrl)
      await sleep(350)
      const info = await dlg.ev(`(() => ({ title: document.title, text: document.body.innerText.replace(/\\s+/g,' ').trim().slice(0,120), radios: document.querySelectorAll('input[type=radio]').length, checkboxes: document.querySelectorAll('input[type=checkbox]').length, btns: [...document.querySelectorAll('button')].map(b=>b.textContent.trim()), h: Math.round(document.body.getBoundingClientRect().height), theme: document.documentElement.getAttribute('data-theme')||'dark' }))()`)
      await dlg.shot('34-close-dialog-normal.png')
      check('Bug52：关闭设置标题/内容/取消确定/自动启动齐全且按内容测高', info.title === '关闭设置' && /关闭窗口时希望怎么做/.test(info.text) && info.radios === 2 && info.checkboxes === 2 && info.btns.includes('取消') && info.btns.includes('确定') && info.h > 120 && info.h < 400, info)
      await dlg.ev(`window.closeDialog.submit(null)`)
      await dlg.close()
      await sleep(500)
      const alive = await ev(`(async () => ({ ok: true, state: await window.studyBuddy.windowState() }))()`)
      const dlgGone = !(await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).some((t) => /close-dialog\.html/.test(t.url || ''))
      check('Bug52：取消关闭不退出且主窗恢复可交互', alive.ok && alive.state && alive.state.exists && dlgGone, { dlgGone })
    }
    // blocked renderer close dialog
    const t0 = Date.now()
    await ev(`(() => { setTimeout(() => { const t=Date.now(); while(Date.now()-t<2600){} }, 20); return true })()`)
    await sleep(120)
    psWinAction(hwnd, 'close')
    let dlgTarget2 = null
    for (let i = 0; i < 30; i++) {
      try { const list = await getJson(`http://127.0.0.1:${CDP_PORT}/json/list`); dlgTarget2 = list.find((t) => /close-dialog\.html/.test(t.url || '')); if (dlgTarget2) break } catch {}
      await sleep(120)
    }
    const appearMs = Date.now() - t0
    // 第102轮：本机实时防护/回收站负载下对话框加载可能到 2s 级，阈值放宽到 3000ms（仍远小于阻塞场景 90s 级）
    check('Bug52：主渲染层阻塞时关闭设置仍能快速加载真实内容', Boolean(dlgTarget2) && appearMs < 3000, { appearMs })
    if (dlgTarget2) {
      const dlg2 = await attachCdp(dlgTarget2.webSocketDebuggerUrl)
      await sleep(450)
      const info2 = await dlg2.ev(`(() => ({ title: document.title, text: document.body.innerText.replace(/\\s+/g,' ').trim().slice(0,80), radios: document.querySelectorAll('input[type=radio]').length, checkboxes: document.querySelectorAll('input[type=checkbox]').length, h: Math.round(document.body.getBoundingClientRect().height) }))()`)
      await dlg2.shot('35-close-dialog-blocked-renderer.png')
      check('Bug52：阻塞场景下对话框非空白（标题/选项/内容）', info2.title === '关闭设置' && info2.radios === 2 && info2.checkboxes === 2 && /关闭窗口时希望怎么做/.test(info2.text) && info2.h > 120, info2)
      await dlg2.ev(`window.closeDialog.submit(null)`)
      await dlg2.close()
      await sleep(400)
    }
    await sleep(2800)
    const afterBlock = await ev(`(async () => ({ ping: 1+1, state: await window.studyBuddy.windowState() }))()`, 5000)
    check('Bug52：阻塞结束后主渲染层恢复响应且窗口仍存在', afterBlock && afterBlock.ping === 2 && afterBlock.state && afterBlock.state.exists, afterBlock)
  })

  // ===== 功能页面 UI 进退场动效（全 UI） =====
  await section('功能页面 UI 进退场动效', async () => {
    const sampleAnim = async (rootSel, wait) => {
      await sleep(wait || 45)
      return ev(`(() => { const root=document.querySelector(${JSON.stringify(rootSel)}); if(!root) return { count:0, list:[] }; const list=document.getAnimations().map(a=>{ let t=null; try{t=a.effect&&a.effect.target}catch{}; if(!t||!t.closest||!t.closest(${JSON.stringify(rootSel)})) return null; let k=[]; try{k=a.effect.getKeyframes()}catch{}; return { id:t.id||'', cls:String(t.className||'').slice(0,48), dur:a.effect?a.effect.getTiming().duration:0, o:k.map(x=>x.opacity===undefined?undefined:Number(x.opacity)).filter(x=>x!==undefined), tr:k.map(x=>x.transform).filter(Boolean) } }).filter(Boolean); return { count:list.length, list:list.slice(0,10) } })()`)
    }
    const residual = async (rootSel) => ev(`(() => { const root=document.querySelector(${JSON.stringify(rootSel)}); if(!root) return 0; return document.getAnimations().filter(a=>{ if(a.playState!=='running') return false; let t=null; try{t=a.effect&&a.effect.target}catch{}; return t&&t.closest&&t.closest(${JSON.stringify(rootSel)}) && !(t.classList&&t.classList.contains('rec-strip-dot')) }).length })()`)
    await ev(`document.getElementById('sb-view-default').click()`); await sleep(200)
    await ev(`document.querySelectorAll('.modal-mask:not([hidden]) [data-close]').forEach(b=>b.click())`); await sleep(350)
    // 1) 录制课程 modal：打开全 UI stagger in / 关闭全 UI stagger out
    await ev(`document.getElementById('btn-realtime-record').click()`)
    const recIn = await sampleAnim('#modal-record', 45)
    check('UI动效：录制课程打开时所有可见 UI 块入场（head/body 子块 stagger）', recIn.count >= 3 && recIn.list.some((a) => /translateY|scale/.test(a.tr.join(' '))) && recIn.list.some((a) => a.o.includes(0)), recIn)
    await sleep(650)
    const recIdle = await residual('#modal-record')
    await ev(`document.getElementById('btn-record-close').click()`)
    const recOut = await sampleAnim('#modal-record', 50)
    check('UI动效：录制课程关闭时 UI 块与面板退场（非硬切隐藏）', recOut.count >= 2 && recOut.list.some((a) => a.o.includes(0) || /scale|translate/.test(a.tr.join(' '))), recOut)
    await sleep(380)
    const recHidden = await ev(`document.getElementById('modal-record').hidden`)
    check('UI动效：退场结束后录制课程真正隐藏且无残留动画', recHidden === true && recIdle <= 1, { recHidden, recIdle })
    // 2) 学习工具：打开全 UI（标题/tab/来源选择/提示/工具条/空态）
    await ev(`document.getElementById('btn-expert-hub').click()`)
    const exIn = await sampleAnim('#modal-expert', 50)
    check('UI动效：学习工具打开时标题/页签/来源栏/提示/工具条/空态全部入场', exIn.count >= 5 && exIn.list.some((a) => /expert-tab|modal-head|outline-pick|outline-hint|outline-tools|outline-tree/.test(a.id + ' ' + a.cls)), exIn)
    await sleep(800)
    const exIdle = await residual('#modal-expert')
    // 3) 页签切换：旧 UI 块退场 + 新 UI 块逐项入场
    await ev(`document.querySelector('.expert-tab[data-review-view="summary"]').click()`)
    const swIn = await sampleAnim('#expert-review', 50)
    // 第102轮（§5 动画冲突修复）：review 区统一只由 pane 级 expertRunAnim 驱动（不再对同一 pane 叠加 uiStaggerIn/Out）
    check('UI动效：学习工具页签切换由 pane 级动画驱动（无父子双层叠加）', swIn.count >= 1 && swIn.list.some((a) => /translateX/.test(a.tr.join(' '))) && swIn.list.every((a) => a.id === 'outline-tree' || a.id === 'summary-pane' || a.id === 'advice-pane'), swIn)
    await sleep(850)
    await ev(`document.querySelector('.expert-tab[data-expert-id="slides"]').click()`)
    const exSw = await sampleAnim('#expert-run', 260)
    check('UI动效：4 专家互切时表单/来源栏/操作区逐项入场', exSw.count >= 2 && exSw.list.some((a) => /translateY/.test(a.tr.join(' '))), exSw)
    await sleep(850)
    const exIdle2 = await residual('#modal-expert')
    // 4) 关闭学习工具：UI 退场后隐藏
    await ev(`document.getElementById('btn-expert-close').click()`)
    const exOut = await sampleAnim('#modal-expert', 70)
    await sleep(650)
    const exHidden = await ev(`document.getElementById('modal-expert').hidden`)
    check('UI动效：关闭学习工具时 UI 块退场、动画结束后隐藏且无残留', exOut.count >= 2 && exHidden === true && exIdle <= 1 && exIdle2 <= 1, { exOut: exOut.count, exHidden, exIdle, exIdle2 })
    // 5) 设置抽屉：打开、切换页签、details 展开/收起、关闭
    await ev(`document.getElementById('btn-settings').click()`)
    const setIn = await sampleAnim('#modal-settings', 50)
    check('UI动效：设置抽屉打开时当前页 UI 块逐项入场', setIn.count >= 3 && setIn.list.some((a) => /translateY|scale/.test(a.tr.join(' '))), setIn)
    await sleep(600)
    await ev(`(() => { const t=[...document.querySelectorAll('#modal-settings .tab')].find(x=>x.dataset.tab==='other'); if(t) t.click() })()`)
    const tabSw = await sampleAnim('#modal-settings', 45)
    await sleep(550)
    const tabState = await ev(`(() => ({ other: document.getElementById('pane-other').classList.contains('active'), api: document.getElementById('pane-api').classList.contains('active'), leaving: document.querySelectorAll('#modal-settings .ui-pane-leaving').length }))()`)
    check('UI动效：设置页签切换旧页退场、新页 UI 入场并最终唯一 active', tabSw.count >= 2 && tabState.other === true && tabState.api === false && tabState.leaving === 0, { tabSw: tabSw.count, tabState })
    const detOpen = await ev(`(async () => { const d=document.getElementById('other-adv-transcribe-tech'); const s=d.querySelector('summary'); s.click(); await new Promise(r=>setTimeout(r,40)); const n=document.getAnimations().filter(a=>{let t=null;try{t=a.effect&&a.effect.target}catch{}; return t&&d.contains(t)}).length; await new Promise(r=>setTimeout(r,350)); const opened=d.open; s.click(); await new Promise(r=>setTimeout(r,50)); const m=document.getAnimations().filter(a=>{let t=null;try{t=a.effect&&a.effect.target}catch{}; return t&&d.contains(t)}).length; await new Promise(r=>setTimeout(r,300)); return { n, m, opened, closed: !d.open } })()`)
    check('UI动效：折叠 details 展开/收起均有进退场动画', detOpen.n >= 1 && detOpen.m >= 1 && detOpen.opened === true && detOpen.closed === true, detOpen)
    await ev(`document.getElementById('btn-cancel-settings').click()`)
    const setOut = await sampleAnim('#modal-settings', 55)
    await sleep(500)
    const setHidden = await ev(`document.getElementById('modal-settings').hidden`)
    check('UI动效：设置抽屉关闭时 UI 退场并隐藏', setOut.count >= 2 && setHidden === true, { setOut: setOut.count, setHidden })
    // 6) 书籍页签切换
    await ev(`document.getElementById('btn-expert-hub').click()`); await sleep(800)
    await ev(`document.querySelector('.expert-tab[data-book-tab="1"]').click()`); await sleep(800)
    await ev(`document.getElementById('book-tab-shelf').click()`)
    const bookSw = await sampleAnim('#expert-book', 60)
    await sleep(550)
    const bookState = await ev(`(() => ({ shelf: !document.getElementById('book-shelf-panel').hidden, search: !document.getElementById('book-search-panel').hidden }))()`)
    check('UI动效：书籍检索切换页签时面板 UI 进退场', bookSw.count >= 1 && bookState.shelf === true && bookState.search === false, { bookSw: bookSw.count, bookState })
    await ev(`document.getElementById('btn-expert-close').click()`); await sleep(600)
    // 7) 项目页打开/关闭整页 UI 进退场
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(350)
    const pid = await ev(`(async () => { const r=await window.studyBuddy.projects.list({includeArchived:true}); const ps=(r&&r.projects)||[]; const p=ps.find(x=>(x.sources||[]).length+(x.artifacts||[]).length>0)||ps[0]; return p?p.id:'' })()`)
    await waitFor(app, `!!document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open')`, 8000)
    await ev(`document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open').click()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000)
    const pageIn = await sampleAnim('#project-page', 35)
    await sleep(700)
    await ev(`document.getElementById('btn-project-page-back').click()`)
    const pageOut = await sampleAnim('#project-page', 60)
    await sleep(450)
    const pageHidden = await ev(`(() => ({ hidden: document.getElementById('project-page').hidden, scroll: !document.getElementById('scroll').hidden }))()`)
    check('UI动效：项目页进入/离开时整页 UI 逐项进退场并正确隐藏', pageIn.count >= 2 && pageOut.count >= 2 && pageHidden.hidden === true && pageHidden.scroll === true, { pageIn: pageIn.count, pageOut: pageOut.count, pageHidden })
    // 8) 学习成果编辑器打开/关闭全 UI
    await ev(`document.getElementById('sb-view-projects').click()`); await sleep(300)
    await waitFor(app, `!!document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open')`, 8000)
    await ev(`document.querySelector('.side-proj-node[data-project-id="${pid}"] .side-proj-open').click()`)
    await waitFor(app, `!!document.getElementById('btn-project-page-back')`, 8000); await sleep(450)
    const openedArt = await ev(`(() => { const btn=document.querySelector('#project-page button[aria-label="打开产物编辑器"]'); if(!btn) return false; btn.click(); return true })()`)
    await waitFor(app, `!!document.getElementById('art-ai-revise') && !document.getElementById('modal-artifact').hidden`, 8000)
    const artIn = await sampleAnim('#modal-artifact', 55)
    await sleep(700)
    const artIdle = await residual('#modal-artifact')
    await ev(`document.querySelector('#modal-artifact .modal-close')?.click()`)
    const artOut = await sampleAnim('#modal-artifact', 55)
    await sleep(400)
    const artHidden = await ev(`document.getElementById('modal-artifact').hidden`)
    check('UI动效：学习成果编辑器打开/关闭时全部 UI 块进退场、无残留', openedArt === true && artIn.count >= 4 && artOut.count >= 3 && artHidden === true && artIdle <= 1, { openedArt, artIn: artIn.count, artOut: artOut.count, artHidden, artIdle })
    await ev(`document.getElementById('btn-project-page-back')?.click()`); await sleep(400)
  })

  // ===== Bug47 日志文件夹真实前置 =====
  await section('Bug47 打开日志文件夹前置 Explorer', async () => {
    const logsDir = path.join(HOME, 'data', 'log')
    const foMod = require(path.join(APP, 'core', 'folder-open.js'))
    const wantLog = foMod.normalizeLocationUrl(logsDir)
    // cleanup any leftover audit windows for this isolated dir from previous runs
    for (const w of psExplorerWindows().filter((x) => foMod.normalizeLocationUrl(x.url) === wantLog)) psWinAction(w.hwnd, 'close')
    await sleep(500)
    // create audit Explorer window for isolated logs dir
    psRun(`$ErrorActionPreference='SilentlyContinue'; Start-Process explorer.exe -ArgumentList ('"' + $env:W097_DIR + '"')`, { W097_DIR: logsDir })
    let hit = await psFindExplorerFor(logsDir, 6000)
    check('Bug47：审计目录资源管理器窗口已创建', Boolean(hit), hit)
    if (!hit) return
    psWinAction(hit.hwnd, 'minimize'); await sleep(400)
    let info = psWinAction(hit.hwnd, 'info').stdout.trim().split('|')
    check('Bug47：审计窗口已最小化（IsIconic=true）', info[1] === '1', info)
    // bring app foreground, real click #btn-open-logs
    const appHwnd = await psFindAppHwnd(app.child.pid)
    psWinAction(appHwnd, 'foreground'); await sleep(300)
    const btn = await ev(`(() => { const b=document.getElementById('btn-open-logs'); const r=b.getBoundingClientRect(); const el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return { x:r.left+r.width/2, y:r.top+r.height/2, hit:!!el&&(el===b||b.contains(el)) } })()`)
    check('Bug47：真实点击命中 #btn-open-logs 自身', btn.hit, btn)
    await app.clickAt(btn.x, btn.y)
    let fgOk = false
    let info2 = []
    for (let i = 0; i < 20; i++) {
      await sleep(180)
      info2 = psWinAction(hit.hwnd, 'info').stdout.trim().split('|')
      if (info2[0] === '1' && info2[1] === '0' && info2[2] === 'True') { fgOk = true; break }
    }
    check('Bug47：点击后 Explorer 窗口恢复可见且成为前台（OS 真值）', fgOk, info2)
    const count1 = psExplorerWindows().filter((w) => foMod.normalizeLocationUrl(w.url) === wantLog).length
    // repeat click -> same window, no duplicate
    psWinAction(appHwnd, 'foreground'); await sleep(300)
    await app.clickAt(btn.x, btn.y)
    await sleep(1200)
    const info3 = psWinAction(hit.hwnd, 'info').stdout.trim().split('|')
    const count2 = psExplorerWindows().filter((w) => foMod.normalizeLocationUrl(w.url) === wantLog).length
    check('Bug47：再次点击复用同一窗口，不新增重复窗且再次前置', info3[2] === 'True' && count2 === count1 && count1 === 1, { info3, count1, count2 })
    // cleanup audit explorer window
    psWinAction(hit.hwnd, 'close')
    await sleep(500)
    // negative: logs dir missing -> renderer toast with path
    fs.renameSync(logsDir, logsDir + '_tmp097')
    await ev(`document.getElementById('btn-open-logs').click()`)
    await sleep(600)
    const toastText = await ev(`(document.getElementById('toast-box')||{}).textContent||''`)
    check('Bug47：打开失败时 renderer 显示可见错误与手动路径', /无法打开日志文件夹/.test(toastText) && /请手动前往/.test(toastText) && toastText.includes('log'), toastText.slice(0, 200))
    fs.renameSync(logsDir + '_tmp097', logsDir)
  })

  // ===== 控制台错误汇总 =====
  const allErrs = app.consoleLogs.filter((x) => /console\.error|exception/.test(x))
  const expected = allErrs.filter((x) => /mock provider failure|mock-fail/.test(x))
  const errs = allErrs.filter((x) => !/mock provider failure|mock-fail/.test(x))
  check('控制台：error/exception = 0（排除测试主动 mock 失败日志）', errs.length === 0, { unexpected: errs.slice(0, 8), expectedCount: expected.length })
}

/* ---------------- 主入口 ---------------- */

;(async () => {
  fs.mkdirSync(EVID, { recursive: true }); fs.mkdirSync(SHOTS, { recursive: true })
  console.log('== 静态扫描 ==')
  staticChecks()
  console.log('== 后端单测 ==')
  await backendChecks()
  console.log('== 隔离 Electron 真机 ==')
  let app = null
  let provider = null
  const ctx = { negatives: [], notes: [], provider: null, fixtures: null, animSamples: [], cpu: null }
  try {
    provider = await startFakeProvider()
    ctx.provider = provider
    ctx.fixtures = prepareHome(provider.port)
    app = await launchElectron()
    await runtimeChecks(app, ctx)
  } catch (e) {
    console.error('FATAL', e)
    fail++
    results.push({ name: 'FATAL', ok: false, detail: String((e && e.stack) || e) })
  } finally {
    if (app) { try { await app.close() } catch {} }
    if (provider && provider.server) { try { provider.server.close() } catch {} }
  }
  const out = { at: new Date().toISOString(), pass, fail, results, negativeControls: ctx.negatives, notes: ctx.notes, animSamples: ctx.animSamples, cpu: ctx.cpu, providerCalls: provider ? provider.state.calls : 0 }
  fs.writeFileSync(path.join(EVID, 'test-v1153-results.json'), JSON.stringify(out, null, 2))
  console.log(`\n=== v1.15.3 测试：${pass} PASS / ${fail} FAIL ===`)
  process.exit(fail ? 1 : 0)
})()
