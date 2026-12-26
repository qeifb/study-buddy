'use strict'

// 数据类导出（M2b / 导出 P0）：CSV / Anki CSV / Anki apkg / BibTeX / RIS
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const schema = require('../artifacts/schema')
const aiLabel = require('../ai-label')

function collectAllBlocks(doc) {
  return schema.collectBlocks(doc || {}).map((e) => e.block)
}

function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v)
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

function renderCsv(artifact) {
  const a = artifact || {}
  const blocks = collectAllBlocks(a.doc)
  const rows = [['序号', '类型', '内容性质', '内容']]
  blocks.forEach((b, i) => {
    rows.push([String(i + 1), String(b.type || 'paragraph'), String(b.origin || ''), String(b.text || '').replace(/\r?\n/g, ' / ')])
  })
  return '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

function collectFlashcards(artifact) {
  const a = artifact || {}
  const doc = a.doc || {}
  const cards = []
  for (const b of collectAllBlocks(doc)) {
    if (b.type === 'flashcard') {
      const back = b.attrs && (b.attrs.back || b.attrs.answer)
      cards.push({ front: String(b.text || ''), back: String(back || ''), source: String(b.origin || '') })
    }
    if (b.attrs && typeof b.attrs === 'object') {
      for (const c of Array.isArray(b.attrs.flashcards) ? b.attrs.flashcards : []) {
        if (c && c.front) cards.push({ front: String(c.front), back: String(c.back || ''), source: 'outline-node' })
      }
      for (const q of Array.isArray(b.attrs.quiz) ? b.attrs.quiz : []) {
        if (q && q.question) cards.push({ front: String(q.question), back: [q.answer, q.explanation].filter(Boolean).join('\n'), source: String(q.sourceRef || 'outline-node') })
      }
    }
  }
  for (const q of Array.isArray(doc.quiz) ? doc.quiz : []) {
    const ans = Array.isArray(q.answer) ? q.answer.join('、') : (q.answer !== undefined && q.answer !== null ? String(q.answer) : '')
    const back = [ans, q.explanation].filter(Boolean).join('\n')
    cards.push({ front: String(q.question || ''), back, source: String(q.sourceRef || '') })
  }
  return cards.filter((c) => c.front.trim())
}

function renderAnkiCsv(artifact) {
  const manual = aiLabel.isManualArtifact(artifact)
  const cards = collectFlashcards(artifact)
  const tag = manual ? '' : 'AI-Generated StudyBuddy'
  const lines = ['#separator:Comma', '#html:false', '#notetype:Basic', '#tags column:4', '#columns:Front,Back,Source,Tags']
  for (const c of cards) {
    lines.push([c.front, c.back, c.source, tag].map(csvCell).join(','))
  }
  if (!cards.length) {
    lines.push(['（本产物没有记忆卡或自测题）', '', '', tag].map(csvCell).join(','))
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

function renderBibtex(artifact) {
  const a = artifact || {}
  const manual = aiLabel.isManualArtifact(a)
  const meta = aiLabel.labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  const refs = Array.isArray(a.doc && a.doc.references) ? a.doc.references : []
  const out = manual ? [`% 导出学习成果：${a.title || ''}`, ''] : [`% ${meta.label} · ${meta.tool} v${meta.version} · ${meta.generatedAt}`, `% 导出产物：${a.title || ''}`, '']
  let n = 0
  for (const r of refs) {
    if (!r || typeof r !== 'object') continue
    n++
    const type = String(r.type || 'misc').toLowerCase().replace(/[^a-z]/g, '') || 'misc'
    const key = String(r.key || r.id || `ref${n}`).replace(/[^A-Za-z0-9_-]/g, '')
    const authors = Array.isArray(r.authors) ? r.authors.join(' and ') : String(r.authors || r.author || '')
    const fields = [
      ['title', r.title],
      ['author', authors],
      ['year', r.year],
      ['journal', r.journal],
      ['booktitle', r.booktitle],
      ['publisher', r.publisher],
      ['doi', r.doi],
      ['url', r.url],
      ['note', r.note],
    ].filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    out.push(`@${type}{${key},`)
    for (const [k, v] of fields) out.push(`  ${k} = {${String(v).replace(/[{}]/g, '')}},`)
    out.push('}')
    out.push('')
  }
  if (!n) out.push('% 本产物未包含结构化参考文献条目')
  return out.join('\n')
}

function renderRis(artifact) {
  const a = artifact || {}
  const manual = aiLabel.isManualArtifact(a)
  const meta = aiLabel.labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  const refs = Array.isArray(a.doc && a.doc.references) ? a.doc.references : []
  const out = manual ? [] : [`N1  - ${meta.label} (${meta.tool} v${meta.version})`, '']
  for (const r of refs) {
    if (!r || typeof r !== 'object') continue
    const RIS_TYPE = { article: 'JOUR', journal: 'JOUR', book: 'BOOK', inproceedings: 'CPAPER', conference: 'CPAPER', thesis: 'THES', report: 'RPRT', webpage: 'ELEC', misc: 'GEN' }
    const rawType = String(r.risType || r.type || 'gen').toLowerCase()
    const type = RIS_TYPE[rawType] || String(r.risType || r.type || 'GEN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'GEN'
    out.push(`TY  - ${type}`)
    if (r.title) out.push(`TI  - ${r.title}`)
    const authors = Array.isArray(r.authors) ? r.authors : (r.authors ? [r.authors] : (r.author ? [r.author] : []))
    for (const au of authors) out.push(`AU  - ${au}`)
    if (r.year) out.push(`PY  - ${r.year}`)
    if (r.journal) out.push(`JO  - ${r.journal}`)
    if (r.publisher) out.push(`PB  - ${r.publisher}`)
    if (r.doi) out.push(`DO  - ${r.doi}`)
    if (r.url) out.push(`UR  - ${r.url}`)
    if (r.note) out.push(`N1  - ${r.note}`)
    out.push('ER  - ', '')
  }
  return out.join('\n')
}

// Anki apkg（最小可用结构：collection.anki2 + media），使用 Electron 内置 node:sqlite
async function renderAnkiApkg(artifact) {
  const manual = aiLabel.isManualArtifact(artifact)
  const cards = collectFlashcards(artifact)
  let DatabaseSync
  try { ({ DatabaseSync } = require('node:sqlite')) } catch { return { ok: false, error: 'sqlite-unavailable', message: '当前运行时不支持 node:sqlite，无法生成 apkg' } }
  if (!cards.length) return { ok: false, error: 'no-cards', message: '本产物没有记忆卡或自测题，无法生成 Anki 牌组' }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-anki-'))
  const dbFile = path.join(tmpDir, 'collection.anki2')
  const now = Date.now()
  const modelId = 1600000000001
  const deckId = 1600000000002
  const models = {
    [modelId]: {
      id: modelId, name: 'StudyBuddy Basic', type: 0, mod: Math.floor(now / 1000), usn: -1, sortf: 0, did: deckId,
      tmpls: [{ name: 'Card 1', ord: 0, qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr id=answer>{{Back}}' }],
      flds: [{ name: 'Front', ord: 0 }, { name: 'Back', ord: 1 }],
      css: '.card{font-family:system-ui,"Microsoft YaHei",sans-serif;font-size:18px;color:#1f2328;background:#fff}',
      latexPre: '', latexPost: '', tags: [], vers: [],
    },
  }
  const decks = { [deckId]: { id: deckId, name: manual ? 'StudyBuddy 记忆卡' : 'StudyBuddy AI 生成', mod: Math.floor(now / 1000), usn: -1, desc: manual ? '手动创建' : '本内容由 AI 生成，需人工核对', conf: 1, extendNew: 10, extendRev: 50, collapsed: false, browserCollapsed: false, newToday: [0, 0], revToday: [0, 0], lrnToday: [0, 0], timeToday: [0, 0] } }
  const db = new DatabaseSync(dbFile)
  try {
    db.exec(`CREATE TABLE col (id integer primary key, crt integer not null, mod integer not null, scm integer not null, ver integer not null, dty integer not null, usn integer not null, ls integer not null, conf text not null, models text not null, decks text not null, dconf text not null, tags text not null);`)
    db.exec(`CREATE TABLE notes (id integer primary key, guid text not null, mid integer not null, mod integer not null, usn integer not null, tags text not null, flds text not null, sfld integer not null, csum integer not null, flags integer not null, data text not null);`)
    db.exec(`CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null, ord integer not null, mod integer not null, usn integer not null, type integer not null, queue integer not null, due integer not null, ivl integer not null, factor integer not null, reps integer not null, lapses integer not null, left integer not null, odue integer not null, odid integer not null, flags integer not null, data text not null);`)
    const insCol = db.prepare('INSERT INTO col (id,crt,mod,scm,ver,dty,usn,ls,conf,models,decks,dconf,tags) VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?)')
    insCol.run(Math.floor(now / 1000), now, now, 11, 0, 0, 0, JSON.stringify({}), JSON.stringify(models), JSON.stringify(decks), JSON.stringify({ 1: { id: 1, name: 'Default', maxTaken: 60, autoplay: true, timer: 0, replayq: true, mod: 0, usn: 0, new: { bury: true, delays: [1, 10], initialFactor: 2500, ints: [1, 4, 7], order: 1, perDay: 20 }, rev: { bury: true, ease4: 1.3, ivlFct: 1, maxIvl: 36500, perDay: 100 }, lapse: { delays: [10], leechAction: 1, leechFails: 8, minInt: 1, mult: 0 } } }), JSON.stringify({}))
    const insNote = db.prepare('INSERT INTO notes (id,guid,mid,mod,usn,tags,flds,sfld,csum,flags,data) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    const insCard = db.prepare('INSERT INTO cards (id,nid,did,ord,mod,usn,type,queue,due,ivl,factor,reps,lapses,left,odue,odid,flags,data) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    let i = 0
    for (const c of cards) {
      i++
      const nid = now + i
      const flds = `${c.front}\x1f${c.back}`
      const guid = `sb${now.toString(36)}${i}`.slice(0, 10)
      const csum = (() => { let h = 0; for (const ch of c.front) h = (h * 31 + ch.codePointAt(0)) % 4294967296; return h })()
      insNote.run(nid, guid, modelId, Math.floor(now / 1000), -1, manual ? ' ' : ' AI-Generated StudyBuddy ', flds, c.front, csum, 0, '')
      insCard.run(nid + 1000, nid, deckId, 0, Math.floor(now / 1000), -1, 0, 0, i, 0, 0, 0, 0, 0, 0, 0, 0, '')
    }
  } finally {
    db.close()
  }
  const JSZip = (() => {
    const vendorDir = path.join(__dirname, '..', '..', 'vendor', 'pptx')
    const src = fs.readFileSync(path.join(vendorDir, 'jszip.js'), 'utf8')
    const mod = { exports: {} }
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__dirname', src)(mod, mod.exports, require, vendorDir)
    return mod.exports.default || mod.exports
  })()
  const zip = new JSZip()
  zip.file('collection.anki2', fs.readFileSync(dbFile))
  zip.file('media', '{}')
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  return { ok: true, buf, cards: cards.length }
}

// Quizlet 兼容 CSV（Term,Definition 两列；首行注释含 AI 标识）
function renderQuizletCsv(artifact) {
  const a = artifact || {}
  const manual = aiLabel.isManualArtifact(a)
  const cards = collectFlashcards(a)
  const meta = aiLabel.labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  const lines = manual ? ['# 手动创建 · 学习成果记忆卡', 'Term,Definition'] : [`# AI-Generated: true; AI-Tool: StudyBuddy; ${meta.label}`, 'Term,Definition']
  for (const c of cards) lines.push([c.front.replace(/\r?\n/g, ' '), c.back.replace(/\r?\n/g, ' ')].map(csvCell).join(','))
  if (!cards.length) lines.push(['（本产物没有记忆卡或自测题）', ''].map(csvCell).join(','))
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

// 结构化 JSON 导出（ArtifactDoc 真源 + AI 标识）
function renderArtifactJson(artifact) {
  const a = artifact || {}
  const manual = aiLabel.isManualArtifact(a)
  const meta = aiLabel.labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  if (manual) return JSON.stringify({ aiGenerated: false, source: '手动创建', exportedAt: new Date().toISOString(), artifact: a }, null, 2)
  return JSON.stringify({
    aiGenerated: true,
    aiTool: meta.tool,
    aiVersion: meta.version,
    aiLabel: meta.label,
    exportedAt: new Date().toISOString(),
    artifact: a,
  }, null, 2)
}

function htmlEsc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// 学习计划 PDF 的 HTML 源（由主进程 renderPdf 转 PDF）
function renderPlanPdfHtml(artifact) {
  const a = artifact || {}
  const manual = aiLabel.isManualArtifact(a)
  const meta = aiLabel.labelMeta({ title: a.title, module: a.module, artifactId: a.artifactId })
  const plan = a.doc && a.doc.studyPlan && typeof a.doc.studyPlan === 'object' ? a.doc.studyPlan : null
  if (!plan || !Array.isArray(plan.days) || !plan.days.length) return { ok: false, error: 'no-plan', message: '还没有学习计划，请先生成学习计划' }
  const typeLabel = { learn: '学习', review: '复习', quiz: '自测', mock: '模考', rest: '复盘', error: '错题回顾' }
  const parts = []
  parts.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">')
  parts.push(manual ? `<meta name="ai-generated" content="false">` : `<meta name="ai-generated" content="true"><meta name="ai-tool" content="StudyBuddy"><meta name="ai-version" content="${htmlEsc(meta.version)}"><meta name="ai-label" content="${htmlEsc(meta.label)}">`)
  parts.push(`<title>${htmlEsc(plan.title || a.title || '学习计划')}</title>`)
  parts.push('<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;color:#1f2328;padding:28px;line-height:1.55}h1{font-size:22px;margin:0 0 6px}h2{font-size:15px;margin:18px 0 6px;color:#3b55d9}.meta{color:#5b6570;font-size:12px;margin-bottom:14px}.day{border:1px solid #d9e0ea;border-radius:8px;padding:10px 12px;margin-bottom:10px;break-inside:avoid}.day h3{font-size:14px;margin:0 0 6px}.task{font-size:13px;margin:3px 0}.done{color:#067647}.todo{color:#1f2328}.foot{margin-top:18px;font-size:11px;color:#66707a;border-top:1px solid #d9e0ea;padding-top:8px}</style></head><body>')
  parts.push(`<h1>${htmlEsc(plan.title || '学习计划')}</h1>`)
  parts.push(`<div class="meta">考试日期：${htmlEsc(plan.examDate || '—')} · 计划天数：${plan.days.length} 天 · 每日 ${Number(plan.dailyMinutes) || 0} 分钟 · 进度 ${(plan.progress && plan.progress.done) || 0}/${(plan.progress && plan.progress.total) || 0}</div>`)
  for (const day of plan.days) {
    parts.push(`<div class="day"><h3>第 ${Number(day.index) || 1} 天 · ${htmlEsc(day.date)}（${htmlEsc(day.weekday || '')}）· ${Number(day.minutes) || 0} 分钟</h3>`)
    for (const t of Array.isArray(day.tasks) ? day.tasks : []) {
      parts.push(`<div class="task ${t.done ? 'done' : 'todo'}">${t.done ? '✓' : '○'} [${htmlEsc(typeLabel[t.type] || t.type)}] ${htmlEsc(t.title)}（${Number(t.minutes) || 0} 分钟）</div>`)
    }
    parts.push('</div>')
  }
  parts.push(`<div class="foot">${manual ? 'StudyBuddy' : htmlEsc(meta.label)} · StudyBuddy v${htmlEsc(meta.version)} · ${htmlEsc(meta.generatedAt)}</div>`)
  parts.push('</body></html>')
  return { ok: true, html: parts.join('\n') }
}

module.exports = {
  collectAllBlocks,
  collectFlashcards,
  renderCsv,
  renderAnkiCsv,
  renderBibtex,
  renderRis,
  renderAnkiApkg,
  renderQuizletCsv,
  renderArtifactJson,
  renderPlanPdfHtml,
}
