'use strict'

// B15 Total.md 维护编排层（对齐原版 core/total-refresh.js 行为规格，独立实现）
// total-notes = 数据层（不调 AI）；本文件 = 何时调 AI、调几次、失败如何降级。

const fs = require('node:fs')
const path = require('node:path')
const T = require('./total-notes')
const lessons = require('./lessons')
const paths = require('./paths')

const MAX_BACKFILL = 6

function makeSay(say) {
  return (stage, text) => { try { if (typeof say === 'function') say(stage, text) } catch {} }
}

async function refreshOne({ chat, logPath, title, say } = {}) {
  const sayIt = makeSay(say)
  const rel = T.absToRel(logPath)
  if (!rel) return { ok: false, error: 'not-in-log-dir' }
  let meta = null
  try { meta = lessons.readLogMeta(logPath) } catch { meta = null }
  if (!meta) return { ok: false, error: 'not-a-log' }
  const log = lessons.readLog(logPath)
  if (!log || !String(log.transcript || '').trim()) {
    T.upsertEntry({
      rel,
      title: title || meta.title,
      chapterId: meta.chapterId,
      duration: meta.duration,
      segments: meta.segments,
      time: meta.time,
      kind: meta.kind,
    })
    return { ok: false, error: 'empty-transcript' }
  }

  sayIt('total-refine', '正在精炼《' + (title || meta.title) + '》的索引摘要…')
  const r = await T.refineForTotal({ chat, transcript: log.transcript, title: title || meta.title })
  T.upsertEntry({
    rel,
    title: title || meta.title,
    chapterId: meta.chapterId,
    duration: meta.duration,
    segments: meta.segments,
    time: meta.time,
    kind: meta.kind,
    summary: r.ok ? r.summary : '',
  })
  if (r.ok) {
    sayIt('total-refine-done', '已写入 Total.md：《' + (title || meta.title) + '》')
    return { ok: true, rel, summary: r.summary }
  }
  sayIt('total-refine-skip', '索引摘要未生成（' + (r.error || '未知') + '），已留占位条目')
  return { ok: false, rel, error: r.error }
}

async function refreshAll({ chat, say, limit } = {}) {
  const sayIt = makeSay(say)
  const cap = Math.max(1, Number(limit) || MAX_BACKFILL)
  const before = T.checkIntegrity()

  let removed = 0
  for (const o of before.orphans) {
    try {
      const r = T.removeEntry(o.rel)
      removed += Number(r.removed) || 0
    } catch {}
  }
  if (removed) sayIt('total-clean', '已从 Total.md 移除 ' + removed + ' 条已不存在的日志条目')

  const todo = []
  for (const m of before.missing) todo.push({ rel: m.rel, title: m.title })
  for (const t of before.thin) {
    if (!todo.some((x) => x.rel === t.rel)) todo.push({ rel: t.rel, title: t.title })
  }
  const picked = todo.slice(0, cap)
  const left = Math.max(0, todo.length - picked.length)
  if (picked.length) sayIt('total-backfill', '待补 ' + todo.length + ' 篇，本次处理 ' + picked.length + ' 篇…')

  let added = 0
  let failed = 0
  const errors = []
  for (const it of picked) {
    const abs = path.join(paths.getLogsDir(), it.rel)
    const r = await refreshOne({ chat, logPath: abs, title: it.title, say: sayIt })
    if (r.ok) added++
    else {
      failed++
      if (errors.length < 3) errors.push(it.rel + ': ' + (r.error || '?'))
    }
  }

  const after = T.checkIntegrity()
  return {
    ok: true,
    before: {
      entries: before.total,
      files: before.files,
      missing: before.missing.length,
      orphans: before.orphans.length,
      thin: before.thin.length,
    },
    after: {
      entries: after.total,
      files: after.files,
      missing: after.missing.length,
      orphans: after.orphans.length,
      thin: after.thin.length,
    },
    removed,
    added,
    failed,
    left,
    errors,
    clean: after.clean,
  }
}

async function checkBeforeAsk({ chat, settings, say } = {}) {
  const d = T.shouldCheckNow(settings || {})
  if (!d.check) return { check: false, every: d.every, turn: d.turn }
  const sayIt = makeSay(say)
  sayIt('total-check', '正在检查日志完整性，请稍后...')
  let integrity = null
  try { integrity = T.checkIntegrity() } catch (e) { integrity = { ok: false, error: String((e && e.message) || e) } }
  let repaired = null
  const arr = (x) => (Array.isArray(x) ? x : [])
  const needWork = integrity
    && (arr(integrity.missing).length || arr(integrity.orphans).length || arr(integrity.thin).length)
  if (needWork && typeof chat === 'function') {
    try { repaired = await refreshAll({ chat, say: sayIt, limit: 3 }) } catch (e) { repaired = { ok: false, error: String((e && e.message) || e) } }
  }
  try { T.markChecked() } catch {}
  try {
    const msg = integrity && integrity.clean
      ? '日志完整性正常（' + integrity.total + ' 篇索引 / ' + integrity.files + ' 篇日志）'
      : '日志完整性已检查：缺失 ' + (integrity ? arr(integrity.missing).length : '?')
        + ' 篇、多余 ' + (integrity ? arr(integrity.orphans).length : '?')
        + ' 条、无摘要 ' + (integrity ? arr(integrity.thin).length : '?')
        + ' 篇' + (repaired && repaired.added ? '，本次补齐 ' + repaired.added + ' 篇' : '')
    sayIt('total-check-done', msg)
  } catch {}
  return { check: true, every: d.every, turn: d.turn, integrity, repaired }
}

async function checkNowManual({ chat, say } = {}) {
  const sayIt = makeSay(say)
  sayIt('total-check', '正在检查日志完整性，请稍后...')
  let integrity = null
  try { integrity = T.checkIntegrity() } catch (e) { return { ok: false, error: String((e && e.message) || e) } }
  let repaired = null
  if (typeof chat === 'function') {
    try { repaired = await refreshAll({ chat, say: sayIt, limit: MAX_BACKFILL }) } catch (e) { repaired = { ok: false, error: String((e && e.message) || e) } }
  }
  try { T.markChecked() } catch {}
  const finalIntegrity = (() => { try { return T.checkIntegrity() } catch { return integrity } })()
  return { ok: true, integrity: finalIntegrity, repaired, at: T.nowText() }
}

async function rebuildAll({ chat, say, onProgress } = {}) {
  const files = T.listLogFiles()
  const sayIt = makeSay(say)
  sayIt('total-rebuild', '开始重建 Total.md：共 ' + files.length + ' 篇日志…')
  try { T.writeTotal([]) } catch {}
  let done = 0
  let failed = 0
  for (const f of files) {
    const r = await refreshOne({ chat, logPath: f.abs, title: f.title, say: sayIt })
    if (r.ok) done++
    else failed++
    try { if (typeof onProgress === 'function') onProgress({ done: done + failed, total: files.length, title: f.title }) } catch {}
  }
  const integrity = T.checkIntegrity()
  return { ok: true, total: files.length, done, failed, integrity }
}

module.exports = { MAX_BACKFILL, refreshOne, refreshAll, checkBeforeAsk, checkNowManual, rebuildAll }
