'use strict'

// M5a（P2）协作 / LMS 标准包 / LTI 1.3 本地自测
// 本地评论与审阅角色、SCORM 1.2 / Common Cartridge / QTI 3.0 / xAPI / cmi5 / Caliper / H5P
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const paths = require('./paths')
const projects = require('./projects')
const schema = require('./artifacts/schema')
const store = require('./artifacts/store')
const { makeZip, readZip } = require('./zip-util')

const AI_LABEL = schema.AI_LABEL

function dataDir(deps) {
  return deps && typeof deps.dataDir === 'string' && deps.dataDir.trim() ? path.resolve(deps.dataDir.trim()) : paths.getDataDir()
}
function collabDir(deps) { return path.join(dataDir(deps), 'collab') }
function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`
  fs.writeFileSync(tmp, data)
  try { fs.renameSync(tmp, file) } catch { try { fs.rmSync(file, { force: true }) } catch {}; fs.renameSync(tmp, file) }
}
function safeId(s) { return String(s || '').replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 80) }
function escXml(s) { return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
function escHtml(s) { return escXml(s).replace(/'/g, '&#39;') }

// ---------- 本地评论 / 审阅角色 ----------

function collabFile(artifactId, deps) {
  const id = safeId(artifactId)
  if (!id) return null
  const root = path.resolve(collabDir(deps))
  const abs = path.resolve(root, `${id}.json`)
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return abs
}
function readCollab(artifactId, deps) {
  const f = collabFile(artifactId, deps)
  if (!f) return { comments: [], reviewerRole: 'self', updatedAt: null }
  const raw = projects.readJsonSafe(f, false)
  if (!raw || typeof raw !== 'object') return { comments: [], reviewerRole: 'self', updatedAt: null }
  return { comments: Array.isArray(raw.comments) ? raw.comments : [], reviewerRole: ['teacher', 'peer', 'self', 'student'].includes(raw.reviewerRole) ? raw.reviewerRole : 'self', updatedAt: Number(raw.updatedAt) || null }
}
function writeCollab(artifactId, state, deps) {
  const f = collabFile(artifactId, deps)
  if (!f) return { ok: false, error: 'invalid-artifact-id', message: '产物编号无效' }
  atomicWrite(f, JSON.stringify({ schemaVersion: 1, artifactId: safeId(artifactId), ...state, updatedAt: Date.now() }, null, 2))
  return { ok: true }
}
function listComments(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  if (!id) return { ok: false, error: 'artifact-required', message: '缺少产物编号' }
  const st = readCollab(id, deps)
  return { ok: true, artifactId: id, comments: st.comments, reviewerRole: st.reviewerRole }
}
function addComment(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  if (!id) return { ok: false, error: 'artifact-required', message: '缺少产物编号' }
  const text = String(p.text || '').trim().slice(0, 2000)
  if (!text) return { ok: false, error: 'comment-empty', message: '评论内容不能为空' }
  const st = readCollab(id, deps)
  const c = { id: `cmt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, artifactId: id, blockId: safeId(p.blockId || ''), author: String(p.author || 'user').slice(0, 40), role: ['teacher', 'peer', 'self', 'student'].includes(p.role) ? p.role : st.reviewerRole, text, createdAt: Date.now(), resolved: false }
  st.comments.push(c)
  const w = writeCollab(id, st, deps)
  return w.ok ? { ok: true, comment: c, comments: st.comments } : w
}
function resolveComment(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  const cid = String(p.commentId || p.id || '')
  if (!id || !cid) return { ok: false, error: 'missing-target', message: '缺少产物或评论编号' }
  const st = readCollab(id, deps)
  const c = st.comments.find((x) => x.id === cid)
  if (!c) return { ok: false, error: 'comment-not-found', message: '找不到该评论' }
  c.resolved = p.resolved === undefined ? true : Boolean(p.resolved)
  const w = writeCollab(id, st, deps)
  return w.ok ? { ok: true, comment: c, comments: st.comments } : w
}
function removeComment(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  const cid = String(p.commentId || p.id || '')
  if (!id || !cid) return { ok: false, error: 'missing-target', message: '缺少产物或评论编号' }
  const st = readCollab(id, deps)
  const before = st.comments.length
  st.comments = st.comments.filter((x) => x.id !== cid)
  if (st.comments.length === before) return { ok: false, error: 'comment-not-found', message: '找不到该评论' }
  const w = writeCollab(id, st, deps)
  return w.ok ? { ok: true, removed: cid, comments: st.comments } : w
}
function getReviewRole(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  if (!id) return { ok: false, error: 'artifact-required', message: '缺少产物编号' }
  const st = readCollab(id, deps)
  return { ok: true, artifactId: id, reviewerRole: st.reviewerRole, roles: ['teacher', 'peer', 'self', 'student'] }
}
function setReviewRole(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const id = safeId(p.artifactId)
  const role = String(p.role || '')
  if (!id) return { ok: false, error: 'artifact-required', message: '缺少产物编号' }
  if (!['teacher', 'peer', 'self', 'student'].includes(role)) return { ok: false, error: 'invalid-role', message: '审阅角色只能是 teacher/peer/self/student' }
  const st = readCollab(id, deps)
  st.reviewerRole = role
  const w = writeCollab(id, st, deps)
  return w.ok ? { ok: true, artifactId: id, reviewerRole: role } : w
}

// ---------- LMS 标准包 ----------

function quizOf(artifact) {
  const doc = (artifact && artifact.doc) || {}
  const out = []
  for (const q of Array.isArray(doc.quiz) ? doc.quiz : []) if (q && q.question) out.push(q)
  for (const key of ['sections', 'pages', 'slides']) {
    for (const sec of Array.isArray(doc[key]) ? doc[key] : []) {
      for (const b of Array.isArray(sec && sec.blocks) ? sec.blocks : []) {
        if (b && b.type === 'quiz' && b.text) out.push({ id: b.id, type: 'single', question: b.text, options: (b.attrs && b.attrs.options) || [], answer: (b.attrs && b.attrs.answer) || '', explanation: (b.attrs && b.attrs.explanation) || '' })
      }
    }
  }
  for (const it of Array.isArray(doc.interactions) ? doc.interactions : []) if (it && it.type === 'quiz' && it.prompt) out.push({ id: it.id, type: 'single', question: it.prompt, options: it.options || [], answer: it.answer || '', explanation: it.explanation || '' })
  return out
}
function artifactPageHtml(artifact, opts) {
  const label = (artifact.meta && artifact.meta.aiLabel) || AI_LABEL
  const title = escHtml(artifact.title || '学习内容')
  const body = (artifact.doc && artifact.doc.sections ? artifact.doc.sections.map((s) => `<h2>${escHtml(s.title || '')}</h2>${(s.blocks || []).map((b) => `<p>${escHtml(b.text || '')}</p>`).join('')}`).join('') : '')
  const quiz = quizOf(artifact)
  const quizHtml = quiz.length ? `<h2>自测题</h2><ol>${quiz.map((q) => `<li>${escHtml(q.question)}${Array.isArray(q.options) && q.options.length ? '<ul>' + q.options.map((o) => `<li>${escHtml(o)}</li>`).join('') + '</ul>' : ''}<div>答案：${escHtml(Array.isArray(q.answer) ? q.answer.join(',') : q.answer)}</div><div>解析：${escHtml(q.explanation || '')}</div></li>`).join('')}</ol>` : ''
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="ai-generated" content="true"><meta name="ai-tool" content="StudyBuddy"><meta name="ai-label" content="${escHtml(label)}"><title>${title}</title></head><body><main><h1>${title}</h1><div class="ai-label">${escHtml(label)}</div>${body}${quizHtml}<footer>${escHtml(label)} · StudyBuddy</footer></main></body></html>`
}

async function buildScormPackage(artifact, opts) {
  const a = artifact || {}
  const title = String(a.title || '课程').slice(0, 120)
  const ident = `SB_${safeId(a.artifactId) || 'course'}`
  const html = artifactPageHtml(a)
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${escXml(ident)}" version="1.0" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion><adlcp:location>metadata.xml</adlcp:location></metadata>
  <organizations default="ORG_1">
    <organization identifier="ORG_1"><title>${escXml(title)}</title>
      <item identifier="ITEM_1" identifierref="RES_1"><title>${escXml(title)}</title></item>
    </organization>
  </organizations>
  <resources>
    <resource identifier="RES_1" type="webcontent" adlcp:scormtype="sco" href="index.html"><file href="index.html"/></resource>
  </resources>
</manifest>`
  const meta = `<?xml version="1.0" encoding="UTF-8"?><lom xmlns="http://ltsc.ieee.org/xsd/LOM"><general><title><string language="zh">${escXml(title)}</string></title><description><string language="zh">${escXml(AI_LABEL)} · StudyBuddy</string></description></general></lom>`
  const buf = await makeZip([['imsmanifest.xml', manifest], ['metadata.xml', meta], ['index.html', html]])
  return { ok: true, buf, format: 'scorm', title, files: ['imsmanifest.xml', 'metadata.xml', 'index.html'], aiLabel: AI_LABEL }
}

async function validateScorm(buf) {
  try {
    const files = await readZip(buf)
    const manifest = files.get('imsmanifest.xml') ? files.get('imsmanifest.xml').toString('utf8') : ''
    const index = files.get('index.html') ? files.get('index.html').toString('utf8') : ''
    const checks = [
      { id: 'schema', passed: /<schemaversion>1\.2<\/schemaversion>/.test(manifest), detail: 'SCORM 1.2 schema' },
      { id: 'organization', passed: /<organization\b/.test(manifest) && /<item\b/.test(manifest), detail: '组织与 item 存在' },
      { id: 'sco', passed: /adlcp:scormtype="sco"/.test(manifest), detail: 'resource 标记为 sco' },
      { id: 'href', passed: /href="index\.html"/.test(manifest) && files.has('index.html') && index.length > 50, detail: '启动文件 index.html 存在' },
      { id: 'ai-label', passed: /ai-generated/.test(index) && index.includes(AI_LABEL), detail: '页面含 AI 标识' },
    ]
    return { ok: checks.every((c) => c.passed), format: 'scorm', checks, files: Array.from(files.keys()) }
  } catch (e) { return { ok: false, error: 'zip-invalid', message: String((e && e.message) || e) } }
}

async function buildImsccPackage(artifact, opts) {
  const a = artifact || {}
  const title = String(a.title || '课程').slice(0, 120)
  const ident = `SB_${safeId(a.artifactId) || 'cc'}`
  const html = artifactPageHtml(a)
  const quiz = quizOf(a)
  const files = [['index.html', html]]
  let quizRes = ''
  if (quiz.length) {
    const qti = buildQtiXml(quiz, title)
    files.push(['assessments/quiz.xml', qti])
    quizRes = `<resource identifier="RES_QUIZ" type="imsqti_xmlv1p2/imscc_xmlv1p1/assessment"><file href="assessments/quiz.xml"/></resource>`
  }
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="${escXml(ident)}" xmlns="http://www.imsglobal.org/xsd/imsccv1p1/imscp_v1p1" xmlns:lom="http://ltsc.ieee.org/xsd/imsccv1p1/LOM/manifest" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <metadata><schema>IMS Common Cartridge</schema><schemaversion>1.1.0</schemaversion></metadata>
  <organizations><organization identifier="ORG_1"><title>${escXml(title)}</title><item identifier="ITEM_1" identifierref="RES_WEB"><title>${escXml(title)}</title></item></organization></organizations>
  <resources>
    <resource identifier="RES_WEB" type="webcontent" href="index.html"><file href="index.html"/></resource>
    ${quizRes}
  </resources>
</manifest>`
  files.push(['imsmanifest.xml', manifest])
  const buf = await makeZip(files)
  return { ok: true, buf, format: 'imscc', title, files: files.map((f) => f[0]), aiLabel: AI_LABEL }
}

async function validateImscc(buf) {
  try {
    const files = await readZip(buf)
    const manifest = files.get('imsmanifest.xml') ? files.get('imsmanifest.xml').toString('utf8') : ''
    const checks = [
      { id: 'schema', passed: /IMS Common Cartridge/.test(manifest) && /1\.1\.0/.test(manifest), detail: 'Common Cartridge 1.1.0 schema' },
      { id: 'organization', passed: /<organization\b/.test(manifest), detail: '组织存在' },
      { id: 'webcontent', passed: /type="webcontent"/.test(manifest) && files.has('index.html'), detail: 'webcontent 与 index.html 存在' },
      { id: 'ai-label', passed: (files.get('index.html') || Buffer.from('')).toString('utf8').includes(AI_LABEL), detail: '页面含 AI 标识' },
    ]
    return { ok: checks.every((c) => c.passed), format: 'imscc', checks, files: Array.from(files.keys()) }
  } catch (e) { return { ok: false, error: 'zip-invalid', message: String((e && e.message) || e) } }
}

function buildQtiXml(quiz, title) {
  const items = (Array.isArray(quiz) ? quiz : []).map((q, i) => {
    const id = `ITEM_${i + 1}_${safeId(q.id) || i + 1}`
    const type = String(q.type || 'single')
    const options = Array.isArray(q.options) ? q.options.map(String) : []
    const answer = Array.isArray(q.answer) ? q.answer.join(',') : String(q.answer === undefined || q.answer === null ? '' : q.answer)
    let interaction = ''
    let correct = ''
    if (type === 'single' || type === 'multiple' || type === 'judge') {
      const choices = options.length ? options : ['正确', '错误']
      const card = type === 'multiple' ? 'multiple' : 'single'
      const letters = type === 'judge' ? [String(answer).toLowerCase() === 'true' ? 'A' : 'B'] : String(answer).split(/[,，\s]+/).map((x) => String(x).trim().toUpperCase()).filter(Boolean)
      correct = letters.map((l) => `<qti-value>${escXml(l)}</qti-value>`).join('')
      interaction = `<qti-choice-interaction response-identifier="RESPONSE" max-choices="${type === 'multiple' ? choices.length : 1}" shuffle="false">${choices.map((o, oi) => `<qti-simple-choice identifier="${String.fromCharCode(65 + oi)}">${escXml(o)}</qti-simple-choice>`).join('')}</qti-choice-interaction>`
      void card
    } else {
      correct = `<qti-value>${escXml(answer)}</qti-value>`
      interaction = `<qti-text-entry-interaction response-identifier="RESPONSE"/>`
    }
    return `<?xml version="1.0" encoding="UTF-8"?>
<qti-assessment-item xmlns="http://www.imsglobal.org/xsd/imsqtiasi_v3p0" identifier="${escXml(id)}" title="${escXml(String(q.question || '').slice(0, 80))}" time-dependent="false" xml:lang="zh-CN">
  <qti-response-declaration identifier="RESPONSE" cardinality="${type === 'multiple' ? 'multiple' : 'single'}" base-type="${type === 'short' || type === 'case' || type === 'code' ? 'string' : 'identifier'}"><qti-correct-response>${correct}</qti-correct-response></qti-response-declaration>
  <qti-outcome-declaration identifier="SCORE" cardinality="single" base-type="float"><qti-default-value><qti-value>1</qti-value></qti-default-value></qti-outcome-declaration>
  <qti-item-body><qti-p>${escXml(q.question || '')}</qti-p>${interaction}</qti-item-body>
  <qti-feedback-inline identifier="FEEDBACK" outcome-identifier="SCORE" show-hide="show">${escXml(q.explanation || '')}</qti-feedback-inline>
  <!-- AI-Generated: true; AI-Tool: StudyBuddy; ${escXml(AI_LABEL)} -->
</qti-assessment-item>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<qti-assessment-item-bank xmlns="http://www.imsglobal.org/xsd/imsqtiasi_v3p0" title="${escXml(title || '题库')}">\n${items.join('\n')}\n</qti-assessment-item-bank>`
}
function buildQti(artifact, opts) {
  const quiz = quizOf(artifact)
  if (!quiz.length) return { ok: false, error: 'no-quiz', message: '产物中没有可导出的题目' }
  const xml = buildQtiXml(quiz, artifact.title)
  return { ok: true, format: 'qti', xml, items: quiz.length, aiLabel: AI_LABEL }
}
function validateQti(xml) {
  const s = String(xml || '')
  const items = (s.match(/<qti-assessment-item\b/g) || []).length
  const checks = [
    { id: 'items', passed: items >= 1, detail: `题目 ${items} 道` },
    { id: 'response', passed: /<qti-response-declaration\b/.test(s) && /<qti-correct-response>/.test(s), detail: 'response/correct-response 存在' },
    { id: 'body', passed: /<qti-item-body>/.test(s) && /<qti-choice-interaction|<qti-text-entry-interaction/.test(s), detail: 'item-body 与交互元素存在' },
    { id: 'ai-label', passed: s.includes('AI-Generated: true') && s.includes(AI_LABEL), detail: '含 AI 标识' },
  ]
  return { ok: checks.every((c) => c.passed), format: 'qti', items, checks }
}

function buildXapi(artifact, opts) {
  const a = artifact || {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const actor = o.actor && typeof o.actor === 'object' ? o.actor : { mbox: 'mailto:learner@studybuddy.local', name: '学习者' }
  const base = `https://studybuddy.local/xapi/activities/${encodeURIComponent(safeId(a.artifactId) || 'artifact')}`
  const now = new Date().toISOString()
  const statements = [
    { id: crypto.randomUUID(), actor, verb: { id: 'http://adlnet.gov/expapi/verbs/experienced', display: { 'zh-CN': '浏览', en: 'experienced' } }, object: { id: base, definition: { name: { 'zh-CN': String(a.title || '学习内容') }, description: { 'zh-CN': AI_LABEL } } }, timestamp: now, authority: { mbox: 'mailto:studybuddy@studybuddy.local', name: 'StudyBuddy' }, context: { extensions: { 'https://studybuddy.local/extensions/ai-generated': true } } },
    { id: crypto.randomUUID(), actor, verb: { id: 'http://adlnet.gov/expapi/verbs/completed', display: { 'zh-CN': '完成', en: 'completed' } }, object: { id: base, definition: { name: { 'zh-CN': String(a.title || '学习内容') } } }, result: { completion: true, success: true, score: { scaled: Number(o.score) || 1 } }, timestamp: now, authority: { mbox: 'mailto:studybuddy@studybuddy.local', name: 'StudyBuddy' } },
  ]
  return { ok: true, format: 'xapi', statements, contentType: 'application/json', aiLabel: AI_LABEL }
}
function validateXapi(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.statements) ? data.statements : [])
  const checks = [
    { id: 'statements', passed: list.length >= 1, detail: `语句 ${list.length} 条` },
    { id: 'required', passed: list.every((s) => s && s.id && s.actor && s.verb && s.verb.id && s.object && s.object.id), detail: '每条含 id/actor/verb/object' },
    { id: 'ai-label', passed: list.some((s) => JSON.stringify(s).includes('ai-generated') || JSON.stringify(s).includes(AI_LABEL)), detail: '含 AI 标识扩展' },
  ]
  return { ok: checks.every((c) => c.passed), format: 'xapi', count: list.length, checks }
}

async function buildCmi5(artifact, opts) {
  const a = artifact || {}
  const title = String(a.title || '课程').slice(0, 120)
  const auId = `https://studybuddy.local/cmi5/au/${safeId(a.artifactId) || 'au'}`
  const courseId = `https://studybuddy.local/cmi5/course/${safeId(a.artifactId) || 'course'}`
  const html = artifactPageHtml(a)
  const courseStructure = `<?xml version="1.0" encoding="UTF-8"?>
<courseStructure xmlns="https://w3id.org/xapi/cmi5/course/courseStructure/v1">
  <course id="${escXml(courseId)}"><title><langstring lang="zh-CN">${escXml(title)}</langstring></title><description><langstring lang="zh-CN">${escXml(AI_LABEL)} · StudyBuddy</langstring></description></course>
  <au id="${escXml(auId)}" moveOn="CompletedAndPassed"><title><langstring lang="zh-CN">${escXml(title)}</langstring></title><description><langstring lang="zh-CN">${escXml(AI_LABEL)}</langstring></description><launchMethod>AnyWindow</launchMethod><url>index.html</url></au>
</courseStructure>`
  const cmi5 = `<?xml version="1.0" encoding="UTF-8"?>
<cmi5 xmlns="https://w3id.org/xapi/cmi5/course/cmi5/v1"><title><langstring lang="zh-CN">${escXml(title)}</langstring></title><description><langstring lang="zh-CN">${escXml(AI_LABEL)} · StudyBuddy</langstring></description><lang>zh-CN</lang><masteryScore>80</masteryScore><launchParameters/><moveOn>CompletedAndPassed</moveOn></cmi5>`
  const buf = await makeZip([['courseStructure.xml', courseStructure], ['cmi5.xml', cmi5], ['index.html', html]])
  return { ok: true, buf, format: 'cmi5', auId, courseId, files: ['courseStructure.xml', 'cmi5.xml', 'index.html'], aiLabel: AI_LABEL }
}
async function validateCmi5(buf) {
  try {
    const files = await readZip(buf)
    const cs = (files.get('courseStructure.xml') || Buffer.from('')).toString('utf8')
    const cmi5 = (files.get('cmi5.xml') || Buffer.from('')).toString('utf8')
    const checks = [
      { id: 'course-structure', passed: /<courseStructure\b/.test(cs) && /<au\b/.test(cs) && /<url>index\.html<\/url>/.test(cs), detail: 'courseStructure 含 course/au/url' },
      { id: 'cmi5', passed: /<cmi5\b/.test(cmi5) && /<launchParameters/.test(cmi5), detail: 'cmi5.xml 存在' },
      { id: 'files', passed: files.has('index.html') && files.has('cmi5.xml'), detail: '启动文件齐全' },
      { id: 'ai-label', passed: (cs + cmi5).includes(AI_LABEL), detail: '含 AI 标识' },
    ]
    return { ok: checks.every((c) => c.passed), format: 'cmi5', checks, files: Array.from(files.keys()) }
  } catch (e) { return { ok: false, error: 'zip-invalid', message: String((e && e.message) || e) } }
}

function buildCaliper(artifact, opts) {
  const a = artifact || {}
  const o = opts && typeof opts === 'object' ? opts : {}
  const id = `https://studybuddy.local/caliper/${safeId(a.artifactId) || 'artifact'}`
  const sensor = 'https://studybuddy.local/sensor'
  const now = new Date().toISOString()
  const events = [
    { '@context': 'http://purl.imsglobal.org/ctx/caliper/v1p2', id: `urn:uuid:${crypto.randomUUID()}`, type: 'ViewEvent', actor: o.actor || { id: 'https://studybuddy.local/users/learner', type: 'Person' }, action: 'Viewed', object: { id, type: 'DigitalResource', name: String(a.title || '学习内容'), description: AI_LABEL }, eventTime: now, edApp: { id: sensor, type: 'SoftwareApplication' }, session: { id: 'https://studybuddy.local/sessions/1', type: 'Session' } },
    { '@context': 'http://purl.imsglobal.org/ctx/caliper/v1p2', id: `urn:uuid:${crypto.randomUUID()}`, type: 'AssessmentEvent', actor: o.actor || { id: 'https://studybuddy.local/users/learner', type: 'Person' }, action: 'Completed', object: { id, type: 'Assessment', name: String(a.title || '学习内容') }, generated: { id: `${id}/attempt/1`, type: 'Attempt', assignable: { id, type: 'Assessment' }, duration: 'PT10M' }, eventTime: now, edApp: { id: sensor, type: 'SoftwareApplication' } },
  ]
  return { ok: true, format: 'caliper', events, sensorId: sensor, aiLabel: AI_LABEL }
}
function validateCaliper(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.events) ? data.events : [])
  const checks = [
    { id: 'events', passed: list.length >= 1, detail: `事件 ${list.length} 条` },
    { id: 'context', passed: list.every((e) => e && e['@context'] && e.type && e.actor && e.action && e.object && e.eventTime), detail: '每条含 @context/type/actor/action/object/eventTime' },
    { id: 'ai-label', passed: list.some((e) => JSON.stringify(e).includes(AI_LABEL)), detail: '含 AI 标识' },
  ]
  return { ok: checks.every((c) => c.passed), format: 'caliper', count: list.length, checks }
}

async function buildH5p(artifact, opts) {
  const a = artifact || {}
  const quiz = quizOf(a)
  const title = String(a.title || '互动练习').slice(0, 120)
  const h5pJson = { title, language: 'zh', mainLibrary: 'H5P.QuestionSet', embeddedTypes: [], license: 'U', authors: [{ name: 'StudyBuddy' }], changes: [], extraTitle: title, aiGenerated: true, aiLabel: AI_LABEL }
  const qSource = quiz.length ? quiz : [{ question: '请回顾本内容的核心要点。', options: ['已掌握', '需复习'], answer: 'A', explanation: '来自学习内容' }]
  const questions = qSource.map((q, i) => {
    const opts = Array.isArray(q.options) && q.options.length ? q.options : ['正确', '错误']
    const ansStr = String(Array.isArray(q.answer) ? q.answer.join(',') : q.answer).toUpperCase()
    const answers = opts.map((o, oi) => {
      return { text: `<div>${escHtml(o)}</div>`, correct: ansStr.includes(String.fromCharCode(65 + oi)), tipsAndFeedback: { tip: '', chosenFeedback: '', notChosenFeedback: '' } }
    })
    return {
      library: 'H5P.MultiChoice 1.16',
      params: { question: `<p>${escHtml(q.question)}</p>`, answers, overallFeedback: { onWrong: escHtml(q.explanation || ''), onCorrect: '回答正确' } },
      metadata: { title: `题目 ${i + 1}`, license: 'U', authors: [{ name: 'StudyBuddy' }], changes: [] },
      subContentId: crypto.randomUUID(),
    }
  })
  const content = { intro: `<p>${escHtml(title)} · ${escHtml(AI_LABEL)}</p>`, questions, overallFeedback: { onWrong: '', onCorrect: '' }, progressText: '题目 @current/@max', scoreBarLabel: '得分', a11yCheck: '回答正确' }
  const readme = `H5P 结构包：h5p.json + content/content.json + metadata.json。\n说明：${AI_LABEL}。\n注意：完整可运行 H5P 需目标平台（如 Moodle / H5P.org）提供 H5P.QuestionSet / H5P.MultiChoice 库；本包提供标准结构、题目与答案，供导入后由平台补全库。\n`
  const buf = await makeZip([['h5p.json', JSON.stringify(h5pJson, null, 2)], ['content/content.json', JSON.stringify(content, null, 2)], ['metadata.json', JSON.stringify({ title, license: 'U', authors: ['StudyBuddy'], aiLabel: AI_LABEL }, null, 2)], ['README.txt', readme]])
  return { ok: true, buf, format: 'h5p', title, questions: questions.length, files: ['h5p.json', 'content/content.json', 'metadata.json', 'README.txt'], aiLabel: AI_LABEL }
}
async function validateH5p(buf) {
  try {
    const files = await readZip(buf)
    const hj = files.get('h5p.json') ? JSON.parse(files.get('h5p.json').toString('utf8')) : null
    const cj = files.get('content/content.json') ? JSON.parse(files.get('content/content.json').toString('utf8')) : null
    const checks = [
      { id: 'h5p-json', passed: Boolean(hj && hj.title && hj.mainLibrary), detail: 'h5p.json 含 title/mainLibrary' },
      { id: 'content-json', passed: Boolean(cj && Array.isArray(cj.questions) && cj.questions.length >= 1), detail: `content.json 题目 ${cj && cj.questions ? cj.questions.length : 0} 道` },
      { id: 'ai-label', passed: Boolean(hj && hj.aiGenerated === true && (files.get('README.txt') || Buffer.from('')).toString('utf8').includes(AI_LABEL)), detail: '含 AI 标识' },
    ]
    return { ok: checks.every((c) => c.passed), format: 'h5p', checks, files: Array.from(files.keys()) }
  } catch (e) { return { ok: false, error: 'zip-invalid', message: String((e && e.message) || e) } }
}

// ---------- LTI 1.3 本地自测（RS256 / JWKS / OIDC 登录 / AGS，不保存平台密码） ----------

function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '') }
function b64urlDecode(s) { const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : ''; return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64') }

function ltiConfigFile(deps) { return path.join(collabDir(deps), 'lti-config.json') }
function getLtiConfig(deps) {
  const raw = projects.readJsonSafe(ltiConfigFile(deps), false)
  const c = raw && typeof raw === 'object' ? raw : {}
  return { ok: true, config: { issuer: String(c.issuer || ''), clientId: String(c.clientId || ''), deploymentId: String(c.deploymentId || ''), targetLinkUri: String(c.targetLinkUri || ''), platformJwksUrl: String(c.platformJwksUrl || ''), updatedAt: Number(c.updatedAt) || null }, note: '仅保存公开配置（issuer/clientId/deploymentId/公钥地址），不保存平台密码或私钥' }
}
function saveLtiConfig(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const cur = getLtiConfig(deps).config
  const next = {
    issuer: String(p.issuer !== undefined ? p.issuer : cur.issuer).slice(0, 300),
    clientId: String(p.clientId !== undefined ? p.clientId : cur.clientId).slice(0, 120),
    deploymentId: String(p.deploymentId !== undefined ? p.deploymentId : cur.deploymentId).slice(0, 120),
    targetLinkUri: String(p.targetLinkUri !== undefined ? p.targetLinkUri : cur.targetLinkUri).slice(0, 300),
    platformJwksUrl: String(p.platformJwksUrl !== undefined ? p.platformJwksUrl : cur.platformJwksUrl).slice(0, 300),
    updatedAt: Date.now(),
  }
  atomicWrite(ltiConfigFile(deps), JSON.stringify({ schemaVersion: 1, ...next }, null, 2))
  return { ok: true, config: next }
}
function signJwtRS256(claims, privateKey, header) {
  const h = { alg: 'RS256', typ: 'JWT', kid: 'sb-local-key', ...(header || {}) }
  const input = `${b64url(JSON.stringify(h))}.${b64url(JSON.stringify(claims))}`
  const sig = crypto.sign('RSA-SHA256', Buffer.from(input), privateKey)
  return `${input}.${b64url(sig)}`
}
function verifyJwtRS256(token, publicKey) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return { ok: false, error: 'malformed' }
  const [h, p, s] = parts
  const valid = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, b64urlDecode(s))
  if (!valid) return { ok: false, error: 'bad-signature' }
  try { return { ok: true, header: JSON.parse(b64urlDecode(h).toString('utf8')), claims: JSON.parse(b64urlDecode(p).toString('utf8')) } } catch { return { ok: false, error: 'bad-json' } }
}
function publicJwk(publicKey, kid) {
  const jwk = publicKey.export({ format: 'jwk' })
  return { kty: 'RSA', kid: kid || 'sb-local-key', use: 'sig', alg: 'RS256', n: jwk.n, e: jwk.e }
}
function ltiSelfTest(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const cfg = getLtiConfig(deps).config
  const issuer = String(p.issuer || cfg.issuer || 'https://local-lms.example')
  const clientId = String(p.clientId || cfg.clientId || 'studybuddy-local-client')
  const deploymentId = String(p.deploymentId || cfg.deploymentId || 'deployment-1')
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const now = Math.floor(Date.now() / 1000)
  const nonce = p.nonce || crypto.randomBytes(8).toString('hex')
  const state = p.state || crypto.randomBytes(8).toString('hex')
  const claims = { iss: issuer, aud: clientId, sub: 'user-local-1', exp: now + 300, iat: now, nonce, deployment_id: deploymentId, 'https://purl.imsglobal.org/spec/lti/claim/message_type': 'LtiResourceLinkRequest', 'https://purl.imsglobal.org/spec/lti/claim/version': '1.3.0', 'https://purl.imsglobal.org/spec/lti/claim/target_link_uri': p.targetLinkUri || cfg.targetLinkUri || 'https://studybuddy.local/lti/launch' }
  const token = signJwtRS256(claims, privateKey)
  const verified = verifyJwtRS256(token, publicKey)
  const jwks = { keys: [publicJwk(publicKey, 'sb-local-key')] }
  const tampered = `${token.slice(0, -4)}AAAA`
  const badVerify = verifyJwtRS256(tampered, publicKey)
  const login = { issuer, clientId, targetLinkUri: claims['https://purl.imsglobal.org/spec/lti/claim/target_link_uri'], loginHint: 'user-local-1', state, nonce, responseType: 'id_token', responseMode: 'form_post', scope: 'openid' }
  const agsScore = { userId: 'user-local-1', activityId: 'https://studybuddy.local/lti/activity/1', scoreGiven: Number(p.score) || 0.9, scoreMaximum: 1, timestamp: new Date().toISOString(), comment: AI_LABEL }
  const checks = [
    { id: 'jwt-sign-verify', passed: verified.ok === true, detail: verified.ok ? 'RS256 签名与验签通过' : '验签失败' },
    { id: 'jwt-alg', passed: verified.ok && verified.header.alg === 'RS256', detail: 'header.alg = RS256' },
    { id: 'claims', passed: verified.ok && verified.claims.iss === issuer && verified.claims.aud === clientId && verified.claims.deployment_id === deploymentId && verified.claims.nonce === nonce, detail: 'iss/aud/deployment_id/nonce 匹配' },
    { id: 'tamper-reject', passed: badVerify.ok === false, detail: '篡改令牌验签被拒绝（负控）' },
    { id: 'jwks', passed: jwks.keys.length === 1 && jwks.keys[0].kty === 'RSA' && Boolean(jwks.keys[0].n && jwks.keys[0].e), detail: 'JWKS 含 RSA 公钥参数' },
    { id: 'oidc-login', passed: Boolean(login.loginHint && login.state && login.nonce && login.clientId && login.scope.includes('openid')), detail: 'OIDC 第三方登录参数齐全' },
    { id: 'ags-score', passed: Boolean(agsScore.userId && agsScore.activityId && agsScore.scoreGiven <= agsScore.scoreMaximum), detail: 'AGS 成绩回传结构有效' },
  ]
  return { ok: checks.every((c) => c.passed), format: 'lti13', checks, jwks, login, agsScore, note: '本地自测（本地生成密钥与 RS256 令牌）；真实平台试点需 LMS 管理员配置工具公钥/JWKS 与 deployment_id，本应用不保存平台密码' }
}

module.exports = {
  AI_LABEL,
  listComments, addComment, resolveComment, removeComment, getReviewRole, setReviewRole,
  buildScormPackage, validateScorm,
  buildImsccPackage, validateImscc,
  buildQti, validateQti, buildQtiXml,
  buildXapi, validateXapi,
  buildCmi5, validateCmi5,
  buildCaliper, validateCaliper,
  buildH5p, validateH5p,
  getLtiConfig, saveLtiConfig, signJwtRS256, verifyJwtRS256, publicJwk, ltiSelfTest,
}
