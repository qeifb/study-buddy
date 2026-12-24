'use strict'

// Bug51：学习成果 AI 修改（真实调用已配置模型，结构化输出校验后保存为新版本）
const fs = require('node:fs')
const path = require('node:path')
const schema = require('./schema')
const store = require('./store')
const diff = require('./diff')

const REVISE_LOCKS = new Map()
const MAX_INSTRUCTION = 1000
const MAX_DOC_CHARS = 240000
const CHAT_TIMEOUT_MS = 90000

const DOC_KEYS = {
  outline: ['nodes', 'layout', 'links'],
  summary: ['sections', 'lang', 'personalize', 'updateState', 'audio'],
  advice: ['sections', 'studyPlan', 'weakness', 'resources', 'quiz'],
  courseware: ['templateId', 'objectives', 'pages', 'interactions', 'design', 'accessibility', 'variant', 'unitPlan'],
  slides: ['theme', 'motion', 'designSystem', 'upstream', 'qa', 'audience', 'bilingual', 'slides'],
  research: ['sections', 'evidenceMatrix', 'references', 'design', 'literature', 'analysis', 'poster'],
  paper: ['mode', 'genre', 'author', 'affiliation', 'meta', 'format', 'sections', 'argumentMap', 'evidenceTable', 'references', 'aiStatement', 'blind', 'writing', 'rubric', 'annotations', 'similarity', 'aiStyle', 'outline', 'citationCheck', 'process'],
  booknotes: ['bookId', 'sections', 'highlights'],
  flashcards: ['blocks'],
  studyplan: ['blocks'],
}

const MODULE_RULE = {
  outline: 'outline 文档结构：{"nodes":[{"id":"n_xxx","type":"node","text":"...","children":[...],"origin":"source|inference|external|unstated","mastery":null,"tags":[],"note":"","attrs":{},"anchors":[]}],"layout":"tree|radial|timeline|fishbone|concept|matrix|flow","links":[{"id":"lk_xxx","from":"n_...","to":"n_...","label":"..."}]}。可增删改节点、移动层级、调整顺序/形态、增删连线。',
  summary: 'summary 文档结构：{"sections":[{"id":"sec_xxx","key":"","title":"","blocks":[{"id":"b_xxx","type":"paragraph|bullets|numbered|heading|callout|...","text":"...","attrs":{},"origin":"source|inference|external|unstated","anchors":[]}]}],"lang":"zh|en|bilingual",...}。可改写/扩写/精简/合并/拆分/新增/删除/重排小节与段落。',
  advice: 'advice 文档结构：{"sections":[...blocks...],"studyPlan":...,"weakness":...,"resources":[...],"quiz":[...]}。可修改建议正文与学习计划内容，保持结构字段合法。',
  courseware: 'courseware 文档结构：{"templateId":"","objectives":[...],"pages":[{"id":"page_x","key":"","title":"","layout":"content","blocks":[...],"notes":"","minutes":0,...}],...}。可修改页面标题、正文块与讲稿备注，保持页面顺序与字段合法。',
  slides: 'slides 文档结构：{"theme":{},"slides":[{"id":"slide_x","key":"","layout":"content","title":"","blocks":[...],"notes":"","minutes":0,...}],...}。可修改幻灯片标题、正文块与讲稿备注，保持页面顺序与字段合法。',
  research: 'research 文档结构：{"sections":[...blocks...],"evidenceMatrix":[],"references":[],...}。可修改研究正文各小节与内容块，保持结构与引用字段合法。',
  paper: 'paper 文档结构：{"mode":"coach|draft","sections":[...blocks...],"references":[],...}。可修改论文各章节正文段落，保持结构、引用与 AI 声明字段合法。',
}

function redact(text) {
  return String(text === undefined || text === null ? '' : text).replace(/sk-[A-Za-z0-9_-]{6,}/g, '***').slice(0, 200)
}

function extractText(res) {
  if (typeof res === 'string') return res
  if (!res || typeof res !== 'object') return ''
  if (res.aborted === true) return ''
  for (const k of ['reply', 'content', 'text', 'data']) {
    if (typeof res[k] === 'string') return res[k]
  }
  return ''
}

function parseJsonObject(text) {
  let s = String(text || '').trim()
  if (!s) return null
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  const slice = s.slice(a, b + 1)
  try {
    const obj = JSON.parse(slice)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
  } catch {
    return null
  }
}

function canonical(v) {
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim()
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k])
    return out
  }
  return v
}

// N50：列表块空壳/仅引导语检测（bullet/numbered 没有条目正文，或只有一句以冒号结尾的引导语）
function isShellListBlock(block) {
  if (!block || typeof block !== 'object') return false
  const type = String(block.type || '')
  if (type !== 'bullets' && type !== 'numbered') return false
  const attrs = block.attrs && typeof block.attrs === 'object' ? block.attrs : {}
  const items = Array.isArray(attrs.items) ? attrs.items.map((x) => String(x === undefined || x === null ? '' : x).trim()).filter(Boolean) : []
  if (items.length) return false
  const text = String(block.text || '').trim()
  if (!text) return true
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const listed = lines.filter((l) => /^([-*•·]|\d+[.、)])\s*\S/.test(l))
  if (listed.length >= 1) return false
  // 单行且以冒号结尾 → 只有引导语，没有条目正文
  if (lines.length === 1 && /[：:]\s*$/.test(lines[0])) return true
  return false
}

function findShellBlocks(doc) {
  const out = []
  for (const entry of schema.collectBlocks(doc || {})) {
    if (entry.isNode) continue
    if (isShellListBlock(entry.block)) out.push(String(entry.block.id || ''))
  }
  return out
}

function isEmptyDoc(module, doc) {
  const d = doc || {}
  if (module === 'outline') return !Array.isArray(d.nodes) || d.nodes.length === 0
  const blocks = schema.collectBlocks(d)
  if (blocks.length > 0) return false
  if (module === 'advice') return !(Array.isArray(d.quiz) && d.quiz.length) && !(Array.isArray(d.resources) && d.resources.length)
  if (module === 'courseware') return !(Array.isArray(d.pages) && d.pages.length)
  if (module === 'slides') return !(Array.isArray(d.slides) && d.slides.length)
  return true
}

function detectUnsupported(instruction) {
  const s = String(instruction || '')
  const patterns = [
    /导出(视频|音频|成片|安装包|可执行)/,
    /(访问|读取|打开|修改)(本地|外部|磁盘|系统)?文件/,
    /(发给|发送给|分享到|上传到|推送到)(第三方|他人|朋友|邮箱|网站|平台)/,
    /(联网搜索|打开网址|访问网页|爬取)/,
    /(修改|删除|清空)(其他|别的|其它)(成果|产物|项目|文件)/,
  ]
  return patterns.some((re) => re.test(s))
}

function buildMessages(module, oldDoc, instruction, analysis) {
  const rule = MODULE_RULE[module] || '保持当前文档结构合法，只修改与指令相关的内容。'
  const issues = Array.isArray(analysis && analysis.issues) ? analysis.issues.slice(0, 10) : []
  const system = [
    '你是学习成果编辑器。请根据修订指令修改当前学习成果的 doc。系统已自动完成质量分析，请先参考分析结果修正问题，再严格按用户指令修改。',
    '硬性规则：',
    '1. 只在现有 schema 允许范围内修改，保持未要求改动的内容不变；保留所有已有 id、anchors（来源引用）、origin（来源性质）与 AI 标识。',
    '2. 严禁新增当前 doc 中不存在的事实、数据、日期、型号、人名、引文或结论。需要扩写/增加页数时，只能展开已有要点、拆分或重排结构、补充解释性衔接或把既有内容改写得更清楚；当前 doc 未提及的信息写「资料未提及：……」并标 origin="unstated"，不得把推测写成确定事实。',
    '3. 新增的块/节点一律 origin="inference"、anchors=[]，不得冒充原文来源；已有块的 origin/anchors 保持不变。',
    '4. 不要输出解释、Markdown 或代码围栏，只输出一个严格 JSON 对象：{"doc": <修改后的完整 doc 对象>, "summary": "<一句通俗中文概括变化>"}。',
    '5. 只返回 doc，不要修改 title、module、artifactId 等 doc 之外的字段。',
    '6. 若指令超出学习成果编辑范围，输出 {"error":"unsupported-instruction"}。',
    '模块：' + module,
    rule,
    ...(issues.length ? [
      '自动质量分析结果（供修改时一并修正）：',
      ...issues.map((it) => `- [${String(it.dimension || 'check')}/${String(it.severity || 'medium')}] ${String(it.message || '')}${it.fixHint ? '（建议：' + String(it.fixHint) + '）' : ''}`),
    ] : []),
    '当前 doc JSON：',
    JSON.stringify(oldDoc),
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: '修订指令：' + instruction },
  ]
}

function autoAnalyzeArtifact(projectId, artifactId, artifact, deps) {
  try {
    const experts = require('../experts/index')
    if (experts && typeof experts.analyze === 'function') {
      const r = experts.analyze({ projectId, artifactId }, deps)
      if (r && r.ok) return { issues: Array.isArray(r.issues) ? r.issues : [] }
    }
  } catch {}
  try {
    const summary = require('../experts/summary')
    if (artifact && artifact.module === 'summary' && summary && typeof summary.analyze === 'function') {
      const r = summary.analyze(artifact, deps)
      if (r && r.ok) return { issues: Array.isArray(r.issues) ? r.issues : [] }
    }
  } catch {}
  return { issues: [] }
}

function walkContentItems(node, fn) {
  if (Array.isArray(node)) { for (const x of node) walkContentItems(x, fn); return }
  if (!node || typeof node !== 'object') return
  if (typeof node.id === 'string' && (Object.prototype.hasOwnProperty.call(node, 'origin') || Object.prototype.hasOwnProperty.call(node, 'anchors') || node.type === 'node')) {
    fn(node)
  }
  for (const k of Object.keys(node)) {
    if (k === 'anchors' || k === 'meta' || k === 'versionMeta') continue
    const v = node[k]
    if (v && typeof v === 'object') walkContentItems(v, fn)
  }
}

function preserveProvenance(oldDoc, newDoc) {
  const oldMap = new Map()
  const numberRe = /\d+(?:\.\d+)?%?/g
  const oldNumbers = new Set(String(JSON.stringify(oldDoc) || '').match(numberRe) || [])
  walkContentItems(oldDoc, (it) => {
    oldMap.set(it.id, { origin: it.origin, anchors: it.anchors, sourceRef: it.sourceRef, text: String(it.text || '') })
  })
  walkContentItems(newDoc, (it) => {
    const prev = oldMap.get(it.id)
    if (prev) {
      if (prev.origin !== undefined) it.origin = prev.origin
      if (prev.anchors !== undefined) it.anchors = JSON.parse(JSON.stringify(prev.anchors || []))
      if (prev.sourceRef !== undefined && Object.prototype.hasOwnProperty.call(it, 'sourceRef')) it.sourceRef = prev.sourceRef
      // 已有块被 AI 改写时：若出现原 doc 中不存在的新数字/数据，降级为推断并去掉原文来源，避免把未确认信息写成事实
      const nextText = String(it.text || '')
      if (nextText !== prev.text) {
        const addedNums = (nextText.match(numberRe) || []).filter((n) => !oldNumbers.has(n))
        if (addedNums.length) {
          if (Object.prototype.hasOwnProperty.call(it, 'origin')) it.origin = 'inference'
          if (Object.prototype.hasOwnProperty.call(it, 'anchors')) it.anchors = []
          if (Object.prototype.hasOwnProperty.call(it, 'sourceRef')) it.sourceRef = ''
        }
      }
    } else {
      // 新增内容一律按推断处理，禁止借原文来源标签把未确认信息写成事实
      if (Object.prototype.hasOwnProperty.call(it, 'origin')) it.origin = 'inference'
      if (Object.prototype.hasOwnProperty.call(it, 'anchors')) it.anchors = []
      if (Object.prototype.hasOwnProperty.call(it, 'sourceRef')) it.sourceRef = ''
    }
  })
  return newDoc
}

async function aiRevise(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const d = deps && typeof deps === 'object' ? deps : {}
  const projectId = String(p.projectId || '')
  const artifactId = String(p.artifactId || '')
  const instructionRaw = p.instruction
  if (typeof instructionRaw !== 'string') return { ok: false, error: 'invalid-instruction', message: '修改要求需为文字' }
  const instruction = instructionRaw.trim()
  if (!instruction) return { ok: false, error: 'invalid-instruction', message: '请输入想怎么修改当前学习成果' }
  if (instruction.length > MAX_INSTRUCTION) return { ok: false, error: 'invalid-instruction', message: '修改要求过长（最多 1000 字）' }
  if (!store.validArtifactId(artifactId)) return { ok: false, error: 'invalid-artifact-id', message: '产物编号无效' }
  if (detectUnsupported(instruction)) return { ok: false, error: 'unsupported-instruction', message: '这类修改超出当前学习成果编辑范围，内容未变' }

  const lockKey = projectId + ':' + artifactId
  if (REVISE_LOCKS.has(lockKey)) return { ok: false, error: 'busy', message: '正在修改中，请稍候' }
  REVISE_LOCKS.set(lockKey, true)
  let timeoutId = 0
  try {
    const cur = store.getArtifact(projectId, artifactId, 0, d)
    if (!cur || !cur.ok) return { ok: false, error: (cur && cur.error) || 'not-found', message: (cur && cur.message) || '产物不存在' }
    const artifact = cur.artifact
    const module = String(artifact.module || '')
    if (!DOC_KEYS[module]) return { ok: false, error: 'unsupported-module', message: '该成果类型暂不支持 AI 修改' }
    const oldDoc = schema.normalizeDoc(module, artifact.doc || {})
    const currentVersion = Number(cur.meta && cur.meta.latestVersion) || Number(cur.versionMeta && cur.versionMeta.version) || 0
    const docJson = JSON.stringify(oldDoc)
    if (docJson.length > MAX_DOC_CHARS) return { ok: false, error: 'doc-too-large', message: '当前成果内容较大，暂不支持一键修改，请先精简内容' }

    let chatFn = typeof d.chat === 'function' ? d.chat : null
    let settings = {}
    if (!chatFn) {
      let ai = null
      try { ai = require('../ai') } catch { ai = null }
      if (!ai || typeof ai.chat !== 'function') return { ok: false, error: 'ai-unavailable', message: 'AI 服务未就绪，暂不能修改' }
      try { settings = typeof ai.readSettings === 'function' ? (ai.readSettings() || {}) : {} } catch { settings = {} }
      if (String(settings.aiMode || '') === 'offline') return { ok: false, error: 'ai-offline', message: '当前为离线模式，暂不能修改' }
      if (typeof ai.hasKey === 'function' && !ai.hasKey(settings)) return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，暂不能修改' }
      chatFn = ai.chat
    }

    // 用户点「让 AI 修改」时自动做质量分析，把问题一并交给模型修正（无需先手动点「质量分析」）
    const analysis = autoAnalyzeArtifact(projectId, artifactId, artifact, d)
    const messages = buildMessages(module, oldDoc, instruction, analysis)
    // N51：超时不仅要外层 race 返回，还要中止底层 AI 请求（AbortSignal 透传给 ai.chat）
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    let timedOut = false
    const timeoutMs = Number(d.chatTimeoutMs) > 0 ? Math.max(20, Number(d.chatTimeoutMs)) : CHAT_TIMEOUT_MS
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true
        try { if (ac) ac.abort() } catch {}
        resolve({ ok: false, error: 'ai-timeout' })
      }, timeoutMs)
    })
    // N51：模型原始返回落盘（产物目录 ai-revise-last-raw.json），便于失败后排查与重试
    const saveRaw = (code, raw) => {
      try {
        const dir = store.artifactDir(projectId, artifactId, d)
        fs.mkdirSync(dir, { recursive: true })
        const file = path.join(dir, 'ai-revise-last-raw.json')
        fs.writeFileSync(file, JSON.stringify({ at: Date.now(), error: code || '', module, instruction: instruction.slice(0, 200), raw: String(raw === undefined || raw === null ? '' : raw).slice(0, 40000) }, null, 2))
        return file
      } catch { return '' }
    }
    let res = null
    try {
      res = await Promise.race([
        Promise.resolve(chatFn({
          messages,
          maxTokens: 32000,
          temperature: 0.3,
          coursePrompt: false,
          tokenKind: 'artifact-revise',
          skipPersona: true,
          enableSearch: false,
          signal: ac ? ac.signal : undefined,
        })),
        timeout,
      ])
    } catch (e) {
      if (timedOut || (ac && ac.signal && ac.signal.aborted)) return { ok: false, error: 'ai-timeout', message: 'AI 修改超时，内容未变，请稍后重试' }
      return { ok: false, error: 'ai-failed', message: 'AI 调用失败：' + redact(e && e.message ? e.message : e) }
    }
    if (res && typeof res === 'object' && res.error === 'ai-timeout') return { ok: false, error: 'ai-timeout', message: 'AI 修改超时，内容未变，请稍后重试' }
    if (timedOut || (ac && ac.signal && ac.signal.aborted)) return { ok: false, error: 'ai-timeout', message: 'AI 修改超时，内容未变，请稍后重试' }
    if (res && typeof res === 'object') {
      if (res.aborted === true) return { ok: false, error: 'aborted', message: '已取消修改，内容未变' }
      if (res.ok === false) return { ok: false, error: 'ai-failed', message: 'AI 调用失败：' + redact(res.error || '未知错误') }
    }
    const text = extractText(res)
    if (!text.trim()) {
      const rawSaved = saveRaw('ai-empty-output', text)
      return { ok: false, error: 'ai-empty-output', message: 'AI 返回为空，内容未变（已保留原始返回，可重试）', rawSaved }
    }
    const obj = parseJsonObject(text)
    if (!obj) {
      const rawSaved = saveRaw('ai-invalid-output', text)
      return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改无法应用，内容未变（已保留原始返回，可重试）', rawSaved }
    }
    if (obj.error === 'unsupported-instruction') return { ok: false, error: 'unsupported-instruction', message: '模型认为这条修改要求超出学习成果编辑范围（例如要求导出/联网/改其他文件）。可换一种更具体的改法，如「把第 2 节拆细一点，每个要点补一个例子」' }
    for (const k of Object.keys(obj)) {
      if (k !== 'doc' && k !== 'summary') {
        const rawSaved = saveRaw('ai-invalid-output', text)
        return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改无法应用，内容未变（已保留原始返回，可重试）', rawSaved }
      }
    }
    if (!obj.doc || typeof obj.doc !== 'object' || Array.isArray(obj.doc)) {
      const rawSaved = saveRaw('ai-invalid-output', text)
      return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改无法应用，内容未变（已保留原始返回，可重试）', rawSaved }
    }
    if (obj.doc.module !== undefined && obj.doc.module !== module) {
      const rawSaved = saveRaw('ai-invalid-output', text)
      return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改无法应用，内容未变（已保留原始返回，可重试）', rawSaved }
    }
    const allowed = new Set(DOC_KEYS[module])
    for (const k of Object.keys(obj.doc)) {
      if (k === 'module') continue
      if (!allowed.has(k)) {
        const rawSaved = saveRaw('ai-invalid-output', text)
        return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改无法应用，内容未变（已保留原始返回，可重试）', rawSaved }
      }
    }
    const newDoc = schema.normalizeDoc(module, obj.doc)
    preserveProvenance(oldDoc, newDoc)
    if (isEmptyDoc(module, newDoc)) {
      const rawSaved = saveRaw('ai-invalid-output', text)
      return { ok: false, error: 'ai-invalid-output', message: 'AI 返回的修改为空，内容未变（已保留原始返回，可重试）', rawSaved }
    }
    // N50：空壳/仅引导语的列表块（如 bullets 只有「补充易错点：」没有条目）→ 可读失败并保留原始返回
    const oldShells = findShellBlocks(oldDoc)
    const newShells = findShellBlocks(newDoc)
    if (newShells.length > oldShells.length) {
      const rawSaved = saveRaw('ai-empty-shell', text)
      return {
        ok: false,
        error: 'ai-empty-shell',
        message: `AI 返回的列表只有引导语、缺少条目正文（${newShells.slice(0, 3).join('、')}），内容未变（已保留原始返回，可重试）`,
        shellBlocks: newShells,
        rawSaved,
      }
    }
    if (JSON.stringify(canonical(oldDoc)) === JSON.stringify(canonical(newDoc))) {
      return { ok: true, changed: false, version: currentVersion, reason: 'no-change', summary: '内容没有变化' }
    }
    const dres = diff.diffDocs(oldDoc, newDoc)
    const s = dres.summary || {}
    const parts = []
    if (s.added) parts.push('新增 ' + s.added + ' 项')
    if (s.removed) parts.push('删除 ' + s.removed + ' 项')
    if (s.modified) parts.push('修改 ' + s.modified + ' 项')
    if (s.moved) parts.push('调整顺序 ' + s.moved + ' 项')
    const summary = parts.length ? parts.join('、') : '已按指令修改'
    const input = { ...artifact, doc: newDoc, model: String(settings.model || artifact.model || '') }
    const saved = store.saveVersion(projectId, input, {
      reason: 'ai-revise',
      editor: 'ai',
      parentVersion: currentVersion,
      note: ('AI 修改：' + instruction).slice(0, 180),
    }, d)
    if (!saved || !saved.ok) return { ok: false, error: (saved && saved.error) || 'save-failed', message: (saved && saved.message) || '保存新版本失败，内容未变' }
    return { ok: true, changed: true, version: saved.version, fromVersion: currentVersion, summary, artifact: saved.artifact, versionMeta: saved.versionMeta, versions: saved.meta ? saved.meta.versions : undefined }
  } catch (e) {
    return { ok: false, error: 'exception', message: 'AI 修改失败：' + redact(e && e.message ? e.message : e) }
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
    REVISE_LOCKS.delete(lockKey)
  }
}

module.exports = { aiRevise, buildMessages, parseJsonObject, canonical, isEmptyDoc, detectUnsupported, DOC_KEYS, isShellListBlock, findShellBlocks, preserveProvenance, autoAnalyzeArtifact }
