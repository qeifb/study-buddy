'use strict'

// B04 课程日志库（024~027）：
// - 元信息解析 / 正文读取 / 列表索引（顶层 + 仅一层子目录）
// - 课程日志落盘路径与查找
// - 旧日志补写 `- 课程：` 行、课程名缓存 data/course-names.json
// 列表只读磁盘，不写缓存；写缓存只发生在 ensureCourseHeader / refreshCourseNameCache。

const fs = require('node:fs')
const path = require('node:path')
const paths = require('./paths')

const META_HEAD_CHARS = 4096
const COURSE_NAMES_FILE = 'course-names.json'
const TOTAL_NAME = 'Total.md'
const RAW_MD_RE = /\.raw\.md$/i
const BAK_MD_RE = /\.bak[-\dT:.]*\.md$/i
const TRANSCRIPT_END_MARK = '<!-- @@TRANSCRIPT-END@@ -->'
const CONDENSED_MARK = '<!-- @@CONDENSED@@'
const TAIL_MARKERS = ['\n## 转写校对提示', '\n## 转写自动修订记录']

// ---------- 纯解析工具 ----------

function chapterIdOf(url) {
  const m = String(url === undefined || url === null ? '' : url).match(/[?&]chapterId=(\d+)/)
  return m ? m[1] : ''
}

function courseIdsOf(url) {
  const s = String(url === undefined || url === null ? '' : url)
  const c = s.match(/[?&]courseId=(\d+)/i)
  const z = s.match(/[?&]clazzid=(\d+)/i)
  return {
    courseId: c ? c[1] : '',
    clazzId: z ? z[1] : '',
  }
}

// '12:34' → 754；'1:02:03' → 3723；非法/空 → 0
function mmssToSec(str) {
  const s = String(str === undefined || str === null ? '' : str).trim()
  if (!s) return 0
  const parts = s.split(':')
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p.trim()))) return 0
  let sec = 0
  for (const p of parts) sec = sec * 60 + Number(p)
  return Number.isFinite(sec) && sec > 0 ? sec : 0
}

function hostFolderOf(url) {
  try {
    const u = new URL(String(url || '').trim())
    return u.hostname || ''
  } catch {
    return ''
  }
}

// [\\/:*?"<>|\s]+ → '-'、去首尾 '-'、截 60、空则 '未命名'
function slugify(name) {
  let s = String(name === undefined || name === null ? '' : name)
  s = s.replace(/[\\/:*?"<>|\s]+/g, '-')
  s = s.replace(/^-+|-+$/g, '')
  s = s.slice(0, 60)
  return s || '未命名'
}

// 非法字符 → '-'、换行制表 → 空格、连续空白压一格、去尾部 '.'/空格、trim、截 60、空则 '未识别课程'
function safeFolderName(name) {
  let s = String(name === undefined || name === null ? '' : name)
  s = s.replace(/[\r\n\t]+/g, ' ')
  s = s.replace(/[\\/:*?"<>|]/g, '-')
  s = s.replace(/\s+/g, ' ')
  s = s.replace(/[. ]+$/g, '')
  s = s.trim()
  s = s.slice(0, 60).replace(/[. ]+$/g, '')
  return s || '未识别课程'
}

function normSpace(s) {
  return String(s === undefined || s === null ? '' : s).replace(/\s+/g, ' ').trim()
}

// ---------- 路径 ----------

// <notesDir>/<safeFolderName(host || course)>/<chapterId>-<slug>.md；folder 与 course 都空则落顶层
function logFilePath(notesDir, course, chapterId, lessonName, url) {
  const dir = String(notesDir || '')
  const cid = String(chapterId === undefined || chapterId === null ? '' : chapterId).trim()
  const base = `${cid ? `${cid}-` : ''}${slugify(lessonName)}.md`
  const rawFolder = hostFolderOf(url) || String(course === undefined || course === null ? '' : course).trim()
  const folder = rawFolder ? safeFolderName(rawFolder) : ''
  return folder ? path.join(dir, folder, base) : path.join(dir, base)
}

// ---------- 元信息 / 正文读取 ----------

// 只读前 maxChars 个字符（UTF-8 每字符最多 4 字节，读 maxChars*4 字节足够）
function readHead(file, maxChars) {
  const limit = Number(maxChars) > 0 ? Number(maxChars) : META_HEAD_CHARS
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(limit * 4)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    let head = buf.slice(0, n).toString('utf8')
    if (head.charCodeAt(0) === 0xFEFF) head = head.slice(1)
    return head.slice(0, limit)
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function readLogMeta(file) {
  // 026 §3.10/§3.11：只认绝对路径；相对路径、目录、不存在一律返回 null（不读目录、不猜路径）
  if (!file || typeof file !== 'string' || !path.isAbsolute(file)) return null
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    const head = readHead(file, META_HEAD_CHARS)
    if (head === null) return null

    // 027 反例发现：\s 会跨行吞掉下一行，这里只认同一行的水平空白
    const tm = head.match(/^#[ \t]+(.+)$/m)
    const cm = head.match(/课程：([^\r\n]+)/)
    const sm = head.match(/来源页面：(\S+)/)
    const tim = head.match(/抓取时间：([^\r\n]+)/)
    const dm = head.match(/时长：(\S+)/)
    const segm = head.match(/转写段数：(\d+)/)

    const src = sm ? sm[1] : ''
    const duration = dm ? dm[1].trim() : ''
    return {
      file,
      title: (tm && tm[1].trim()) || path.basename(file, '.md'),
      course: cm ? cm[1].trim() : '',
      kind: /^- 类型：([^\r\n]*转写)/m.test(head) ? 'media' : 'course',
      src,
      chapterId: chapterIdOf(src),
      duration,
      durationSec: mmssToSec(duration),
      segments: segm ? (parseInt(segm[1], 10) || 0) : 0,
      time: tim ? tim[1].trim() : '',
      mtime: stat.mtimeMs,
    }
  } catch {
    return null
  }
}

function readLog(file) {
  const meta = readLogMeta(file)
  if (!meta) return null
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1)
  raw = raw.replace(/\r\n/g, '\n')

  // 第104轮补充（导图/学习专家失效根因）：
  // 新生成的媒体日志结构为「## 转写稿 → 条目 → ## 视频内容理解 → ## 画面观察 → END 标记 → --- → ## 转写自动修订记录」。
  // 旧实现用第一个 `\n---\n` 当正文起点，会命中 END 之后的修订记录分隔线，导致 transcript 只剩修订记录（无时间戳正文）→
  // 导图/专家全部报 log-empty（「这份日志没有可用的正文内容」）。改为：先按 END 标记截断，再取 `## 转写稿` 区块正文。
  const endIdx = raw.indexOf(TRANSCRIPT_END_MARK)
  let work = endIdx >= 0 ? raw.slice(0, endIdx) : raw
  let transcript = ''
  const tHead = work.match(/(^|\n)##\s*转写稿[^\n]*\n/)
  if (tHead && tHead.index !== undefined) {
    let body = work.slice(tHead.index + tHead[0].length)
    const nextHead = body.search(/\n##\s+/)
    if (nextHead >= 0) body = body.slice(0, nextHead)
    transcript = body
  } else if (endIdx < 0) {
    // 旧格式兼容：无「## 转写稿」标题时，沿用 --- 分隔符后的正文逻辑
    const sepIdx = raw.indexOf('\n---\n')
    let tail = sepIdx >= 0 ? raw.slice(sepIdx + 5) : raw
    for (const mark of [TRANSCRIPT_END_MARK, CONDENSED_MARK, ...TAIL_MARKERS]) {
      const i = tail.indexOf(mark)
      if (i >= 0) tail = tail.slice(0, i)
    }
    transcript = tail
  } else {
    // 有 END 标记但无「## 转写稿」标题：取 END 之前第一条带 [mm:ss] 的正文起
    const lines = work.split('\n')
    const tsIdx = lines.findIndex((l) => /^\s*-\s*\[\d{1,3}:\d{2}(?::\d{2})?\]/.test(l))
    transcript = tsIdx >= 0 ? lines.slice(tsIdx).join('\n') : work
  }
  transcript = transcript.replace(/\n-{3,}\s*$/, '').trim()
  // 第104轮补充：转写稿条目的 Markdown 列表符 `- [mm:ss] …` 归一化为行首 `[mm:ss] …`，
  // 让 context.logSecondsSet / draftOutlineByTime / chat-context 时间戳解析等按行首 `[mm:ss]` 工作的消费者能正确读到正文。
  transcript = transcript
    .split('\n')
    .map((line) => line.replace(/^\s*[-*]\s+(?=\[\d{1,3}:\d{2}(?::\d{2})?\])/, ''))
    .join('\n')
    .trim()
  const tail = raw

  let unverified = ''
  const ui = tail.indexOf('### 仅供核对')
  if (ui >= 0) {
    let block = tail.slice(ui)
    const next = block.indexOf('\n## ', 1)
    if (next >= 0) block = block.slice(0, next)
    unverified = block.trim()
  }

  return { ...meta, transcript, chars: transcript.length, unverified }
}

// ---------- 课程名缓存（data/course-names.json） ----------

function getCourseNamesPath() {
  return path.join(paths.getDataDir(), COURSE_NAMES_FILE)
}

function emptyCourseNames() {
  return { version: 1, byChapter: {}, byCourseId: {}, byFolder: {} }
}

function normNameMap(v) {
  const out = {}
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of Object.keys(v)) {
      const val = v[k]
      if (typeof val === 'string' && val.trim()) out[k] = val.trim()
    }
  }
  return out
}

function readCourseNames(file) {
  const p = file || getCourseNamesPath()
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
    return {
      version: 1,
      byChapter: normNameMap(raw && raw.byChapter),
      byCourseId: normNameMap(raw && raw.byCourseId),
      byFolder: normNameMap(raw && raw.byFolder),
    }
  } catch {
    return emptyCourseNames()
  }
}

function writeCourseNames(data, file) {
  const p = file || getCourseNamesPath()
  const json = JSON.stringify(data, null, 2)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  fs.writeFileSync(tmp, json, 'utf8')
  try {
    fs.renameSync(tmp, p)
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    fs.writeFileSync(p, json, 'utf8')
  }
  return p
}

function lookupCourseNameIn(data, query) {
  const d = data || emptyCourseNames()
  const q = query && typeof query === 'object' ? query : {}
  const cid = String(q.chapterId || '').trim()
  const courseId = String(q.courseId || '').trim()
  const folder = String(q.folder || '').trim()
  if (cid && d.byChapter[cid]) return d.byChapter[cid]
  if (courseId && d.byCourseId[courseId]) return d.byCourseId[courseId]
  if (folder && d.byFolder[folder]) return d.byFolder[folder]
  return ''
}

function lookupCourseName(query, file) {
  return lookupCourseNameIn(readCourseNames(file), query)
}

// 记住一条课程名：chapterId / courseId / 非域名 folder 三个键；空课程名忽略
function rememberCourseName(entry, file) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const course = String(e.course || '').trim()
  if (!course) return false
  const src = String(e.src || '')
  const chapterId = String(e.chapterId || chapterIdOf(src) || '').trim()
  const courseId = String(e.courseId || courseIdsOf(src).courseId || '').trim()
  const folder = String(e.folder || '').trim()
  // folder 是站点域名目录时不记，避免同域多门课被误归为同一课程
  const folderIsHost = Boolean(folder) && folder === safeFolderName(hostFolderOf(src))
  const data = readCourseNames(file)
  let changed = false
  const put = (mapName, key) => {
    if (!key) return
    if (data[mapName][key] !== course) {
      data[mapName][key] = course
      changed = true
    }
  }
  put('byChapter', chapterId)
  put('byCourseId', courseId)
  if (!folderIsHost) put('byFolder', folder)
  if (!changed) return true
  try {
    writeCourseNames(data, file)
    return true
  } catch {
    return false
  }
}

// 扫日志把已有 `- 课程：` 的课程名写入缓存；返回本次新增键数
function refreshCourseNameCache(notesDir, file) {
  const dir = path.resolve(notesDir || paths.getLogsDir())
  const data = readCourseNames(file)
  let added = 0
  for (const item of walkLogFiles(dir)) {
    const base = path.basename(item.file)
    if (!isListableLogName(base)) continue
    const meta = readLogMeta(item.file)
    if (!meta || !meta.title || meta.kind === 'media' || !meta.course) continue
    const course = meta.course.trim()
    const keys = [
      ['byChapter', meta.chapterId],
      ['byCourseId', courseIdsOf(meta.src).courseId],
    ]
    if (item.folder && item.folder !== safeFolderName(hostFolderOf(meta.src))) {
      keys.push(['byFolder', item.folder])
    }
    for (const [mapName, key] of keys) {
      if (key && !data[mapName][key]) {
        data[mapName][key] = course
        added++
      }
    }
  }
  if (added > 0) {
    try {
      writeCourseNames(data, file)
    } catch {
      return 0
    }
  }
  return added
}

// ---------- 列表 ----------

function isListableLogName(baseName) {
  const name = String(baseName || '')
  if (name === TOTAL_NAME) return false
  if (RAW_MD_RE.test(name)) return false
  if (BAK_MD_RE.test(name)) return false
  return true
}

// 顶层每个 .md + 每个非 . 开头的一级子目录里的 .md；不递归更深
// 根目录不存在（ENOENT/ENOTDIR）当空库返回 []；根目录不可读等 IO 异常向上抛，供 IPC 返回 ok:false（R4）
function walkLogFiles(notesDir) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(notesDir, { withFileTypes: true })
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return out
    throw err
  }
  for (const ent of entries) {
    const full = path.join(notesDir, ent.name)
    if (ent.isFile()) {
      if (/\.md$/i.test(ent.name)) out.push({ file: full, folder: '' })
      continue
    }
    if (!ent.isDirectory()) continue
    if (ent.name.startsWith('.')) continue
    let subEntries
    try {
      subEntries = fs.readdirSync(full, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subEntries) {
      if (!sub.isFile()) continue
      if (/\.md$/i.test(sub.name)) out.push({ file: path.join(full, sub.name), folder: ent.name })
    }
  }
  return out
}

function listLogs(notesDir, opts) {
  // 先归一成绝对路径，保证返回的 file 始终是绝对路径（R1 / E6 / E7 同一 file 键）
  const dir = path.resolve(notesDir || paths.getLogsDir())
  const o = opts && typeof opts === 'object' ? opts : {}
  const namesFile = o.courseNamesFile || getCourseNamesPath()
  let names = null
  const logs = []
  for (const item of walkLogFiles(dir)) {
    if (!isListableLogName(path.basename(item.file))) continue
    const meta = readLogMeta(item.file)
    if (!meta || !meta.title || meta.kind === 'media') continue
    meta.folder = item.folder
    if (!meta.course) {
      if (names === null) names = readCourseNames(namesFile)
      const filled = lookupCourseNameIn(names, {
        chapterId: meta.chapterId,
        courseId: courseIdsOf(meta.src).courseId,
        folder: item.folder,
      })
      if (filled) meta.course = filled
    }
    logs.push(meta)
  }
  logs.sort((a, b) => (b.mtime || 0) - (a.mtime || 0))
  return logs
}

// 兼容 chat-context.js 的 listFn(dir) 调用：参数为字符串时当目录
function listCourseLogs(opts) {
  if (typeof opts === 'string') return listLogs(opts)
  return listLogs(paths.getLogsDir(), opts)
}

// ---------- 查找 ----------

function findByChapterId(notesDir, chapterId) {
  const cid = String(chapterId === undefined || chapterId === null ? '' : chapterId).trim()
  if (!cid) return null
  const hit = listLogs(notesDir).find((l) => l.chapterId && l.chapterId === cid)
  return hit || null
}

function findByUrl(notesDir, url) {
  const cid = chapterIdOf(url)
  if (!cid) return null
  return findByChapterId(notesDir, cid)
}

function findByCourseId(notesDir, courseId) {
  const cid = String(courseId === undefined || courseId === null ? '' : courseId).trim()
  if (!cid) return []
  return listLogs(notesDir).filter((l) => courseIdsOf(l.src).courseId === cid)
}

// 归一化空白后：course 全等 → course 包含（双向）→ 仅 !l.course 时比 folder 全等 → folder 包含
function findCourseByName(notesDir, name) {
  const q = normSpace(name)
  if (!q) return []
  const logs = listLogs(notesDir)
  const courseOf = (l) => normSpace(l.course)
  const folderOf = (l) => normSpace(l.folder)

  const exact = logs.filter((l) => courseOf(l) === q)
  if (exact.length) return exact
  const part = logs.filter((l) => {
    const c = courseOf(l)
    return c && (c.includes(q) || q.includes(c))
  })
  if (part.length) return part
  const folderExact = logs.filter((l) => !l.course && folderOf(l) === q)
  if (folderExact.length) return folderExact
  return logs.filter((l) => {
    if (l.course) return false
    const f = folderOf(l)
    return Boolean(f) && (f.includes(q) || q.includes(f))
  })
}

function findCourseLogForUrl(url, notesDir) {
  return findByUrl(notesDir || paths.getLogsDir(), url)
}

function findCourseLogsForCourse(url, courseName, notesDir) {
  const dir = notesDir || paths.getLogsDir()
  const ids = courseIdsOf(url)
  if (ids.courseId) {
    const byId = findByCourseId(dir, ids.courseId)
    if (byId.length) return byId
  }
  return findCourseByName(dir, courseName)
}

// ---------- 写侧辅助 ----------

// 在 <logsDir> 下一层子目录里返回子目录名；顶层或目录外返回 ''
function folderNameInLogs(file, notesDir) {
  try {
    const root = path.resolve(notesDir || paths.getLogsDir())
    const dir = path.resolve(path.dirname(file))
    if (dir === root) return ''
    const rel = path.relative(root, dir)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) return rel
  } catch {}
  return ''
}

// 旧日志缺 `- 课程：` 时插到头部第一条 `- ` 之前；已有 `^- 课程：` 则不动
function ensureCourseHeader(file, courseName, opts) {
  const name = String(courseName === undefined || courseName === null ? '' : courseName).trim()
  if (!file || !name) return false
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return false
  }
  if (/^- 课程：/m.test(text)) return false

  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const titleIdx = lines.findIndex((l) => /^#\s+/.test(l))
  const sepIdx = lines.findIndex((l) => l.trim() === '---')
  let insertAt = lines.findIndex((l, i) => /^- /.test(l) && (titleIdx < 0 || i > titleIdx))
  if (insertAt < 0 || (sepIdx >= 0 && insertAt > sepIdx)) {
    insertAt = titleIdx >= 0 ? titleIdx + 1 : 0
  }
  lines.splice(insertAt, 0, `- 课程：${name}`)
  const out = lines.join(eol)

  try {
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, out, 'utf8')
    try {
      fs.renameSync(tmp, file)
    } catch {
      try { fs.rmSync(tmp, { force: true }) } catch {}
      fs.writeFileSync(file, out, 'utf8')
    }
  } catch {
    return false
  }

  // 补写成功后顺手把课程名记入缓存，失败不影响补写结果
  try {
    const o = opts && typeof opts === 'object' ? opts : {}
    const meta = readLogMeta(file)
    if (meta) {
      rememberCourseName({
        course: name,
        src: meta.src,
        chapterId: meta.chapterId,
        courseId: courseIdsOf(meta.src).courseId,
        folder: folderNameInLogs(file, o.notesDir),
      }, o.courseNamesFile)
    }
  } catch {}
  return true
}

module.exports = {
  META_HEAD_CHARS,
  COURSE_NAMES_FILE,
  chapterIdOf,
  courseIdsOf,
  mmssToSec,
  hostFolderOf,
  slugify,
  safeFolderName,
  logFilePath,
  readLogMeta,
  readLog,
  listLogs,
  listCourseLogs,
  findByChapterId,
  findByUrl,
  findByCourseId,
  findCourseByName,
  findCourseLogForUrl,
  findCourseLogsForCourse,
  ensureCourseHeader,
  getCourseNamesPath,
  readCourseNames,
  rememberCourseName,
  lookupCourseName,
  refreshCourseNameCache,
  isListableLogName,
}
