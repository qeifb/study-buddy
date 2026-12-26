'use strict'

// M3 专家模块编排：结构化生成（模板/画像/缓存/素材溯源）→ 产物落盘；分析检查；局部操作；诊断测验/错题再测
const common = require('./common')
const outline = require('./outline')
const summary = require('./summary')
const advice = require('./advice')
const outlineP1 = require('./outline-p1')
const summaryP1 = require('./summary-p1')
const studyplan = require('./studyplan')
const coursewareP1 = require('./courseware-p1')
const slidesP1 = require('./slides-p1')
const researchP1 = require('./research-p1')
const paperP1 = require('./paper-p1')

const MODULE_LABEL = {
  outline: '知识导图', summary: '课程总结', advice: '学习建议', courseware: '教学课件',
  slides: '演示文稿', research: '学术研究', paper: '论文写作', booknotes: '读书笔记',
}

const MODULES = {
  outline,
  summary,
  advice,
  get courseware() { try { return require('./courseware') } catch { return null } },
  get slides() { try { return require('./slides') } catch { return null } },
  get research() { try { return require('./research') } catch { return null } },
  get paper() { try { return require('./paper') } catch { return null } },
}

function moduleOf(name) {
  const m = String(name || '').trim()
  if (!['outline', 'summary', 'advice', 'courseware', 'slides', 'research', 'paper'].includes(m)) return null
  const mod = MODULES[m]
  return mod && typeof mod.generate === 'function' ? mod : null
}

function loadArtifact(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const got = common.store.getArtifact(String(p.projectId || ''), String(p.artifactId || ''), p.version, common.coreDeps(deps))
  if (!got.ok) return { ok: false, error: got.error || 'not-found', message: got.message || '产物不存在' }
  return got
}

async function generate(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const module = String(p.module || '').trim()
  const projectId = String(p.projectId || '').trim()
  const requestId = String(p.requestId || `pg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
  let lastPercent = 0
  const emit = (stage, step, label, percent, indeterminate, extra) => {
    const pct = Math.max(lastPercent, Number(percent) || 0)
    lastPercent = pct
    if (typeof deps?.onProgress !== 'function') return
    try {
      deps.onProgress({
        requestId, projectId, module,
        step: Number(step) || 0, totalSteps: 6, stage, label: String(label || ''), percent: pct,
        indeterminate: Boolean(indeterminate), at: Date.now(),
        ...(extra && typeof extra === 'object' ? extra : {}),
      })
    } catch {}
  }
  emit('prepare', 1, '正在校验项目与生成参数…', 4, false)
  const mod = moduleOf(module)
  if (!mod) { emit('error', 1, '生成失败', lastPercent, false, { error: 'module-not-ready' }); return { ok: false, error: 'module-not-ready', message: `模块 ${module || '（未指定）'} 的结构化生成尚未就绪` } }
  if (!common.projects.validProjectId(projectId)) { emit('error', 1, '生成失败', lastPercent, false, { error: 'invalid-project-id' }); return { ok: false, error: 'invalid-project-id', message: '项目编号无效' } }
  const proj = common.projects.getProject(projectId, common.coreDeps(deps))
  if (!proj || !proj.ok) { emit('error', 1, '生成失败', lastPercent, false, { error: 'project-not-found' }); return { ok: false, error: 'project-not-found', message: '项目不存在' } }
  const project = proj.project
  const sourceIds = Array.isArray(p.sourceIds) && p.sourceIds.length ? p.sourceIds : project.sources
  emit('materials', 2, `正在读取项目素材（${sourceIds.length} 份）…`, 12, false)
  // v1.17.2（复查高#4）：未选择日志素材时所有模块（含论文写作）都不执行生成，报错指向「未选择日志」
  if (!sourceIds.length) {
    emit('error', 2, '生成失败', lastPercent, false, { error: 'no-source-log' })
    return { ok: false, error: 'no-source-log', message: '未选择日志：请先在项目中添加至少一个日志素材后再生成' }
  }
  const materials = common.readMaterials(sourceIds, deps, { maxChars: p.maxChars })
  if (!materials.ok && module !== 'paper') {
    emit('error', 2, '生成失败', lastPercent, false, { error: 'no-materials' })
    return { ok: false, error: 'no-materials', message: '请先在项目中添加至少一个素材（日志 / 电子书 / PDF 等）' }
  }
  const template = common.resolveTemplate(module, p.templateId || '', deps)
  const profileCtx = common.profileContext(deps)
  const modelInfo = common.resolveModel(deps, p.tier === 'light' ? 'light' : 'strong')
  emit('template', 3, '正在匹配模板、画像与模型…', 20, false)
  const values = p.values && typeof p.values === 'object' ? p.values : {}
  if (!values.topic && p.topic) values.topic = String(p.topic)
  if (!values.topic && !project.name) values.topic = template.name
  if (!values.topic) values.topic = project.name
  const roleView = p.roleView === 'student' || p.roleView === 'teacher' ? p.roleView : (profileCtx.profile.role || null)

  // 论文初稿模式：强制确认 + 声明模板（P0 诚信要求，由 paper 模块实现）
  if (module === 'paper' && typeof mod.prepareDraft === 'function') {
    const pre = mod.prepareDraft({ values, mode: p.mode, confirmDraft: p.confirmDraft, confirmToken: p.confirmToken }, deps)
    if (!pre.ok) {
      if (pre.error === 'draft-confirm-required') emit('draft-confirm', 3, '等待确认论文初稿模式…', lastPercent, false)
      else emit('error', 3, '生成失败', lastPercent, false, { error: pre.error || 'prepare-failed' })
      return { ...pre, requestId }
    }
    values._draftConfirmed = pre.confirmed === true
    values._aiStatement = pre.aiStatement || null
    if (pre.mode === 'draft') values._mode = 'draft'
  }

  const promptVer = Number(mod.PROMPT_VER) || 1
  const cacheInput = {
    module,
    sourceHash: materials.sourceHash,
    promptVer,
    templateId: template.id,
    profileHash: profileCtx.profileHash,
    model: modelInfo.model,
    extra: JSON.stringify({ values, roleView, mode: p.mode || '', templateName: template.name }),
    force: Boolean(p.force),
  }
  let gen
  try {
    const cached = await common.cacheGetOrCompute(cacheInput, async () => {
      emit('request', 4, '正在请求在线 AI 生成（等待模型返回）…', 28, true)
      const r = await mod.generate({ values, template, materials: materials.sources, materialText: materials.text, profileSummary: profileCtx.summary, profile: profileCtx.profile, model: modelInfo.model, roleView }, deps)
      // 先规范化（补全节点/块稳定 id），再进入缓存，避免缓存命中后 id 漂移
      if (r && r.ok && r.doc) r.doc = common.schema.normalizeDoc(module, r.doc)
      return r
    }, deps)
    gen = cached.value
    if (cached.hit) emit('cache', 3, '命中缓存，读取已有生成结果…', 60, false)
    if (gen && gen.ok === false) {
      emit('error', cached.hit ? 3 : 4, '生成失败', lastPercent, false, { error: gen.error || 'generate-failed' })
      return { ...gen, requestId }
    }
    if (!gen || !gen.doc) {
      emit('error', cached.hit ? 3 : 4, '生成失败', lastPercent, false, { error: 'empty-result' })
      return { ok: false, error: 'empty-result', message: '模型没有返回可用内容', requestId }
    }
    emit('normalize', 5, '模型已返回，正在校验与规范化内容…', 82, false)
    const title = String(p.title || values.topic || template.name || MODULE_LABEL[module] || '未命名产物').slice(0, 120)
    emit('save', 6, '正在保存产物版本…', 92, false)
    let save = null
    const existingId = String(p.artifactId || '').trim()
    if (common.store.validArtifactId(existingId)) {
      const cur = common.store.getArtifact(projectId, existingId, 0, common.coreDeps(deps))
      if (cur.ok) {
        const nextDoc = {
          ...cur.artifact,
          title,
          templateId: template.id,
          promptVer: gen.promptVer || promptVer,
          model: modelInfo.model,
          roleView,
          sourceRefs: materials.sourceRefs,
          contextUsage: materials.contextUsage,
          doc: gen.doc,
        }
        delete nextDoc.versionMeta
        // 总结增量更新：对比新旧内容，标出已更新小节并清除「需更新」
        if (module === 'summary' && nextDoc.doc && typeof nextDoc.doc === 'object') {
          const inc = summaryP1.markUpdated(cur.artifact.doc, gen.doc)
          nextDoc.doc.updateState = { needsUpdate: false, updatedAt: Date.now(), updatedSections: inc.updated, addedSections: inc.added, unchangedSections: inc.unchanged, previousVersion: cur.meta.latestVersion }
          save = common.store.saveVersion(projectId, nextDoc, { reason: 'generate', editor: 'ai-correction', parentVersion: cur.meta.latestVersion, note: cached.hit ? '命中缓存增量更新' : '增量更新' }, common.coreDeps(deps))
          if (save && save.ok) {
            save.incremental = { updated: inc.updated, added: inc.added, unchanged: inc.unchanged }
          }
        } else {
          save = common.store.saveVersion(projectId, nextDoc, { reason: 'generate', editor: 'ai-correction', parentVersion: cur.meta.latestVersion, note: cached.hit ? '命中缓存重新生成' : '重新生成' }, common.coreDeps(deps))
        }
      }
    }
    if (!save) {
      save = common.saveGenerated({
        projectId,
        module,
        title,
        doc: gen.doc,
        templateId: template.id,
        promptVer: gen.promptVer || promptVer,
        model: modelInfo.model,
        sourceRefs: materials.sourceRefs,
        contextUsage: materials.contextUsage,
        roleView,
        note: cached.hit ? '命中缓存' : '',
      }, deps)
    }
    if (!save || !save.ok) {
      emit('error', 6, '生成失败', lastPercent, false, { error: (save && save.error) || 'save-failed' })
      return save || { ok: false, error: 'save-failed', message: '保存产物失败', requestId }
    }
    emit('done', 6, '生成完成', 100, false)
    common.logLine(deps, `[experts] generate module=${module} project=${projectId} artifact=${save.artifactId} v${save.version} cached=${cached.hit} template=${template.id} model=${modelInfo.model}`)
    return {
      ok: true,
      requestId,
      module,
      projectId,
      artifactId: save.artifactId,
      version: save.version,
      artifact: save.artifact,
      cached: cached.hit,
      templateId: template.id,
      templateName: template.name,
      model: modelInfo.model,
      modelTier: modelInfo.tier,
      modelFellBack: modelInfo.fellBack,
      profileHash: profileCtx.profileHash,
      promptVer,
      recommendedDifficulty: gen.recommendedDifficulty || null,
      difficultyBasis: gen.difficultyBasis || null,
      incremental: save.incremental || null,
    }
  } catch (e) {
    const code = (e && e.code) || 'generate-failed'
    const msg = String((e && e.message) || e || '生成失败')
    emit('error', 4, '生成失败', lastPercent, false, { error: code })
    common.logLine(deps, `[experts] generate failed module=${module} code=${code} msg=${msg.slice(0, 160)}`)
    if (code === 'ai-not-configured') {
      return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法生成结构化产物（离线降级：可继续使用旧版离线草稿，但不会冒充 AI 生成）', requestId }
    }
    return { ok: false, error: code, message: msg, requestId }
  }
}

function analyze(payload, deps) {
  const got = loadArtifact(payload, deps)
  if (!got.ok) return got
  const a = got.artifact
  const module = String(a.module || '')
  if (module === 'summary') {
    const r = summary.analyze(a, deps)
    return { ...r, artifactId: a.artifactId, version: got.meta.latestVersion }
  }
  if (module === 'outline') {
    const pv = outline.provenanceSummary(a.doc)
    const stale = common.staleSources(a, deps)
    const issues = []
    if (pv.total > 0 && pv.withAnchors === 0) issues.push({ dimension: 'citation', severity: 'medium', message: '所有节点都没有原文锚点', fixHint: '重新生成或为节点补充原文引用' })
    if (pv.totalAnchors > pv.verified) issues.push({ dimension: 'citation', severity: 'high', message: `有 ${pv.totalAnchors - pv.verified} 条节点引文未在原文中核对通过`, fixHint: '点击「查看来源」核对并修正' })
    if (stale.stale) issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，导图可能过期', fixHint: '重新生成或对照更新' })
    return { ok: true, module, artifactId: a.artifactId, version: got.meta.latestVersion, provenance: pv, stale, issues }
  }
  if (module === 'advice') {
    const quiz = Array.isArray(a.doc && a.doc.quiz) ? a.doc.quiz : []
    const byType = {}
    const byDifficulty = {}
    let withSource = 0
    let withExplanation = 0
    for (const q of quiz) {
      byType[q.type || 'single'] = (byType[q.type || 'single'] || 0) + 1
      byDifficulty[q.difficulty || 'medium'] = (byDifficulty[q.difficulty || 'medium'] || 0) + 1
      if ((Array.isArray(q.anchors) && q.anchors.some((x) => x && x.verified)) || q.sourceRef) withSource++
      if (q.explanation) withExplanation++
    }
    const stale = common.staleSources(a, deps)
    const issues = []
    if (!quiz.length) issues.push({ dimension: 'coverage', severity: 'medium', message: '还没有自测题', fixHint: '生成诊断测验或从总结转换' })
    if (quiz.length && withExplanation < quiz.length) issues.push({ dimension: 'quality', severity: 'medium', message: `${quiz.length - withExplanation} 道题缺少解析`, fixHint: '补充解析说明依据' })
    if (quiz.length && withSource === 0) issues.push({ dimension: 'citation', severity: 'low', message: '题目解析未标注来源', fixHint: '为题目补充来源锚点' })
    if (stale.stale) issues.push({ dimension: 'stale', severity: 'medium', message: '素材已变更，学习建议可能过期', fixHint: '重新生成或对照更新' })
    return { ok: true, module, artifactId: a.artifactId, version: got.meta.latestVersion, quizStats: { total: quiz.length, byType, byDifficulty, withSource, withExplanation }, stale, issues }
  }
  if (module === 'courseware' || module === 'slides' || module === 'research' || module === 'paper') {
    const mod = MODULES[module]
    if (mod && typeof mod.analyze === 'function') {
      const r = mod.analyze(a, deps)
      return { ...r, artifactId: a.artifactId, version: got.meta.latestVersion }
    }
  }
  return { ok: false, error: 'unsupported-module', message: `模块 ${module || '（未知）'} 暂不支持分析` }
}

async function localOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const a = got.artifact
  const targetId = String(p.nodeId || p.blockId || '')
  let r
  try {
    if (a.module === 'outline') {
      r = await outline.applyLocalOp(a, targetId, String(p.op || ''), p.extra, deps)
    } else if (a.module === 'summary' || a.module === 'advice' || a.module === 'research' || a.module === 'paper' || a.module === 'courseware' || a.module === 'slides') {
      const entry = common.schema.findBlockEntry(a.doc, targetId)
      if (!entry || entry.isNode) return { ok: false, error: 'block-not-found', message: '找不到该内容块' }
      if (entry.block.locked) return { ok: false, error: 'block-locked', message: '该内容块已锁定，不会被局部操作修改' }
      const rr = await outline.runLocalOp(entry.block, String(p.op || ''), p.extra, deps)
      if (!rr.ok) return rr
      r = { ...rr, artifact: a, nodeId: targetId, entry }
    } else {
      return { ok: false, error: 'unsupported-module', message: '当前模块不支持局部操作' }
    }
  } catch (e) {
    const code = (e && e.code) || 'local-op-failed'
    return { ok: false, error: code, message: String((e && e.message) || e || '局部操作失败') }
  }
  if (!r.ok) return r
  if (!r.changed) {
    return { ok: true, changed: false, op: r.op, before: r.before, after: r.after, node: r.node, version: got.meta.latestVersion, artifact: a }
  }
  const saved = common.store.saveVersion(p.projectId, r.artifact, {
    reason: 'rewrite',
    editor: 'ai-rewrite',
    parentVersion: got.meta.latestVersion,
    note: `节点${outline.OP_LABEL[r.op] || r.op}`,
  }, common.coreDeps(deps))
  if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
  return { ok: true, changed: true, op: r.op, before: r.before, after: r.after, node: r.node, generated: r.generated || null, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
}

async function quiz(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || 'grade')
  if (action === 'generate') {
    const materials = common.readMaterials(Array.isArray(p.sourceIds) ? p.sourceIds : [], deps, { maxChars: p.maxChars })
    const profileCtx = common.profileContext(deps)
    try {
      const r = await advice.generateDiagnostic({
        topic: p.topic || '',
        materials: materials.sources,
        profile: profileCtx.profile,
        profileSummary: profileCtx.summary,
        count: p.count,
        types: p.types,
        values: p.values,
      }, deps)
      if (!r.ok) return r
      if (p.projectId && p.artifactId) {
        const got = loadArtifact(p, deps)
        if (!got.ok) return got
        const art = got.artifact
        if (!art.doc || typeof art.doc !== 'object') art.doc = {}
        art.doc.quiz = (Array.isArray(art.doc.quiz) ? art.doc.quiz : []).concat(r.quiz)
        const saved = common.store.saveVersion(p.projectId, art, { reason: 'generate', editor: 'ai-correction', parentVersion: got.meta.latestVersion, note: '诊断测验' }, common.coreDeps(deps))
        if (!saved.ok) return saved
        return { ...r, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
      }
      return r
    } catch (e) {
      const code = (e && e.code) || 'quiz-generate-failed'
      if (code === 'ai-not-configured') return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法生成诊断测验（离线降级不冒充 AI 出题）' }
      return { ok: false, error: code, message: String((e && e.message) || e) }
    }
  }
  if (action === 'grade') {
    let art = null
    let got = null
    if (p.projectId && p.artifactId) {
      got = loadArtifact(p, deps)
      if (!got.ok) return got
      art = got.artifact
    }
    const list = Array.isArray(p.quiz) && p.quiz.length ? p.quiz : (art && Array.isArray(art.doc && art.doc.quiz) ? art.doc.quiz : [])
    if (!list.length) return { ok: false, error: 'no-quiz', message: '没有可批改的题目' }
    const r = advice.gradeQuiz(list, p.answers || {}, deps)
    if (!r.ok) return r
    if (p.timeSpentSec !== undefined) r.timeSpentSec = Math.max(0, Number(p.timeSpentSec) || 0)
    if (art && p.mark !== false) {
      const byId = new Map(r.results.map((x) => [x.id, x]))
      for (const q of art.doc.quiz || []) {
        const res = byId.get(q.id)
        if (res) {
          q.lastResult = { correct: res.correct, partial: Boolean(res.partial), userAnswer: String(res.userAnswer || '').slice(0, 300), at: Date.now() }
        }
      }
      const saved = common.store.saveVersion(p.projectId, art, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: `测验批改 ${r.correct}/${r.total}` }, common.coreDeps(deps))
      if (saved.ok) { r.artifact = saved.artifact; r.version = saved.version; r.versionMeta = saved.versionMeta; r.versions = saved.meta.versions }
    }
    return r
  }
  if (action === 'exam') {
    let list = Array.isArray(p.quiz) && p.quiz.length ? p.quiz : []
    if (!list.length && p.projectId) {
      const arts = listProjectArtifacts(p.projectId, deps)
      for (const a of arts) {
        if (a && a.module === 'advice' && a.doc && Array.isArray(a.doc.quiz)) list = list.concat(a.doc.quiz)
      }
    }
    const r = studyplan.buildMockExam(list, { durationMin: p.durationMin, count: p.count, types: p.types, difficultyMix: p.difficultyMix, title: p.title })
    if (!r.ok) return r
    return { ...r, artifactId: p.artifactId || '' }
  }
  if (action === 'retest') {
    const profile = common.profileCore.getProfile(common.coreDeps(deps))
    const materials = common.readMaterials(Array.isArray(p.sourceIds) ? p.sourceIds : [], deps, { maxChars: p.maxChars })
    const r = await advice.generateRetest({ errorBook: profile.errorBook, ids: p.errorBookIds || p.ids, count: p.count, materials: materials.sources }, deps)
    if (!r.ok) return r
    if (p.projectId && p.artifactId) {
      const got = loadArtifact(p, deps)
      if (!got.ok) return got
      const art = got.artifact
      if (!art.doc || typeof art.doc !== 'object') art.doc = {}
      art.doc.quiz = (Array.isArray(art.doc.quiz) ? art.doc.quiz : []).concat(r.quiz)
      const saved = common.store.saveVersion(p.projectId, art, { reason: 'generate', editor: 'ai-correction', parentVersion: got.meta.latestVersion, note: '错题再测' }, common.coreDeps(deps))
      if (!saved.ok) return saved
      return { ...r, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
    }
    return r
  }
  return { ok: false, error: 'unsupported-action', message: '不支持的测验操作' }
}

async function convert(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const a = got.artifact
  if (a.module !== 'summary') return { ok: false, error: 'unsupported-module', message: '当前仅课程总结支持一键转闪卡/自测' }
  let r = null
  let quizMode = 'offline'
  if (p.to === 'quiz') {
    // 「生成自测题」：优先让在线模型按总结内容出真正可作答的题；失败/未配置时退回确定性派生
    if (common.aiAvailable(deps)) {
      try {
        const ai = await summary.generateQuizByAi(a, deps, { count: p.count || 10 })
        if (ai && ai.ok && ai.quiz && ai.quiz.length) { r = summary.convertToQuiz(a, ai.quiz); quizMode = 'ai' }
      } catch (e) {
        common.logLine(deps, `[experts] 总结转自测 AI 出题失败，降级确定性派生：${String((e && e.message) || e).slice(0, 120)}`)
      }
    }
    if (!r || !r.ok) r = summary.convertToQuiz(a)
  } else {
    r = summary.convertToFlashcards(a)
  }
  if (!r.ok) return r
  a.doc = r.doc
  const saved = common.store.saveVersion(p.projectId, a, { reason: 'edit', editor: p.to === 'quiz' && quizMode === 'ai' ? 'ai-correction' : 'user', parentVersion: got.meta.latestVersion, note: p.to === 'quiz' ? (quizMode === 'ai' ? 'AI 生成自测题' : '总结转自测') : '总结转闪卡' }, common.coreDeps(deps))
  if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed' }
  return { ok: true, to: p.to === 'quiz' ? 'quiz' : 'flashcards', cards: r.cards || 0, quiz: r.quiz || 0, quizMode, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
}

async function verifyCitations(payload, deps) {
  const mod = MODULES.research
  if (mod && typeof mod.verifyCitations === 'function') return mod.verifyCitations(payload, deps)
  return { ok: false, error: 'module-not-ready', message: '引文核验将在 M3b 就绪' }
}

async function aiStatement(payload, deps) {
  const mod = MODULES.paper
  if (mod && typeof mod.buildAiStatement === 'function') return mod.buildAiStatement(payload, deps)
  return { ok: false, error: 'module-not-ready', message: 'AI 使用声明模板将在 M3b 就绪' }
}

async function blindAnonymize(payload, deps) {
  const mod = MODULES.paper
  if (mod && typeof mod.blindAnonymize === 'function') return mod.blindAnonymize(payload, deps)
  return { ok: false, error: 'module-not-ready', message: '盲审匿名化将在 M3b 就绪' }
}

// ---------- M4a（P1）：导图编辑 / 缺口对齐 / 总结个性化与追问 / 学习计划 / 薄弱点 / 资源推荐 ----------

function listProjectArtifacts(projectId, deps) {
  const out = []
  try {
    if (!common.projects.validProjectId(projectId)) return out
    const list = common.store.listArtifacts(projectId, common.coreDeps(deps))
    for (const m of (list && Array.isArray(list.artifacts) ? list.artifacts : [])) {
      const g = common.store.getArtifact(projectId, m.artifactId, 0, common.coreDeps(deps))
      if (g && g.ok) out.push(g.artifact)
    }
  } catch {}
  return out
}

async function outlineEdit(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const art = got.artifact
  if (art.module !== 'outline') return { ok: false, error: 'not-outline', message: '该操作只支持知识导图产物' }
  if (action === 'filter') return { ...outlineP1.filterTree(art.doc, p.filter || p), artifactId: art.artifactId }
  if (action === 'heat') return { ...outlineP1.computeHeat(art.doc), artifactId: art.artifactId }
  if (action === 'visible') return { ok: true, nodes: outlineP1.visibleNodes(art.doc), artifactId: art.artifactId }
  if (action === 'diff') {
    const cd = common.coreDeps(deps)
    const fromV = Number(p.fromVersion) || 0
    const toV = Number(p.toVersion) || got.meta.latestVersion
    if (!fromV) return { ok: false, error: 'from-version-required', message: '请选择要对比的旧版本' }
    const a = common.store.getArtifact(p.projectId, art.artifactId, fromV, cd)
    const b = common.store.getArtifact(p.projectId, art.artifactId, toV, cd)
    if (!a.ok || !b.ok) return { ok: false, error: 'version-not-found', message: '对比版本不存在' }
    return { ...outlineP1.diffOutline(a.artifact.doc, b.artifact.doc), fromVersion: fromV, toVersion: toV, artifactId: art.artifactId }
  }
  const before = JSON.stringify(art.doc)
  const clone = outlineP1.clone(art)
  delete clone.versionMeta
  const r = outlineP1.applyEdit(clone.doc, p)
  if (!r.ok) return r
  const after = JSON.stringify(clone.doc)
  if (!r.changed || before === after) {
    return { ok: true, changed: false, action, layout: clone.doc.layout, links: clone.doc.links, node: r.node || null, link: r.link || null, artifact: art, version: got.meta.latestVersion }
  }
  const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: `导图编辑：${p.action || ''}` }, common.coreDeps(deps))
  if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
  return {
    ok: true, changed: true, action, layout: clone.doc.layout, links: clone.doc.links, node: r.node || null, nodeId: r.nodeId || r.removedId || '', link: r.link || null,
    artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions,
  }
}

async function outlineGaps(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  if (got.artifact.module !== 'outline') return { ok: false, error: 'not-outline', message: '缺口对齐只支持知识导图' }
  const r = outlineP1.alignGaps(got.artifact.doc, p.outlineText || p.syllabus || '', { threshold: p.threshold })
  if (!r.ok) return r
  return { ...r, artifactId: got.artifact.artifactId, version: got.meta.latestVersion }
}

async function summaryOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  if (action === 'personalize') {
    const ctx = common.profileContext(deps)
    return { ok: true, personalize: summaryP1.buildPersonalize(p.values || p, ctx.profile, { now: p.now }), profileHash: ctx.profileHash }
  }
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const art = got.artifact
  if (art.module !== 'summary') return { ok: false, error: 'not-summary', message: '该操作只支持课程总结产物' }
  if (action === 'quality') {
    const q = summaryP1.quality(art.doc)
    const stale = common.staleSources(art, deps)
    return { ...q, artifactId: art.artifactId, version: got.meta.latestVersion, stale }
  }
  if (action === 'ask') {
    try {
      const r = await summaryP1.ask(art, p.question || p.q, deps)
      return { ...r, artifactId: art.artifactId }
    } catch (e) {
      const code = (e && e.code) || 'ask-failed'
      if (code === 'ai-not-configured') return { ok: false, error: 'ai-not-configured', message: '未配置在线 AI 模型，无法追问（离线降级：可直接查看总结与原文）' }
      return { ok: false, error: code, message: String((e && e.message) || e) }
    }
  }
  if (action === 'incremental') {
    const check = summaryP1.incrementalCheck(art, deps)
    const prev = art.doc.updateState && typeof art.doc.updateState === 'object' ? art.doc.updateState : {}
    const nextState = { needsUpdate: check.needsUpdate, changedSources: check.changed.map((c) => c.sourceId), checkedAt: Date.now() }
    const stateChanged = prev.needsUpdate !== nextState.needsUpdate || JSON.stringify(prev.changedSources || []) !== JSON.stringify(nextState.changedSources)
    if (!stateChanged) return { ...check, stateChanged: false, artifact: art, version: got.meta.latestVersion }
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
    clone.doc.updateState = { ...prev, ...nextState }
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: check.needsUpdate ? '增量检查：需更新' : '增量检查：最新' }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ...check, stateChanged: true, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  if (action === 'tts') {
    const text = summaryP1.artifactPlainText(art)
    const r = summaryP1.synthesizeAudio(text, { dataDir: common.coreDeps(deps).dataDir, artifactId: art.artifactId, version: got.meta.latestVersion, engine: p.engine, runner: deps && typeof deps.runner === 'function' ? deps.runner : undefined })
    if (!r.ok) return r
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
    clone.doc.audio = { file: r.file, engine: r.engine, bytes: r.bytes, at: Date.now() }
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: '生成音频摘要' }, common.coreDeps(deps))
    return { ...r, artifact: saved.ok ? saved.artifact : art, version: saved.ok ? saved.version : got.meta.latestVersion, versionMeta: saved.versionMeta, versions: saved.meta ? saved.meta.versions : [] }
  }
  return { ok: false, error: 'unsupported-action', message: `不支持的总结操作：${action || '（空）'}` }
}

async function planOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || 'generate').trim()
  const profile = common.profileCore.getProfile(common.coreDeps(deps))
  if (action === 'generate' || action === 'update') {
    let weakPoints = Array.isArray(p.weakPoints) ? p.weakPoints : []
    if (!weakPoints.length) {
      const arts = p.projectId ? listProjectArtifacts(p.projectId, deps) : []
      try { weakPoints = studyplan.diagnoseWeakness(profile, arts).weak.map((w) => w.concept).slice(0, 8) } catch {}
    }
    const r = studyplan.buildPlan({ ...p, weakPoints }, { now: p.now })
    if (!r.ok) return r
    let saved = null
    if (p.projectId && p.artifactId) {
      const got = loadArtifact(p, deps)
      if (!got.ok) return got
      if (got.artifact.module !== 'advice') return { ok: false, error: 'not-advice', message: '学习计划只能写入学习建议产物' }
      const clone = outlineP1.clone(got.artifact)
      delete clone.versionMeta
      if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
      clone.doc.studyPlan = r.plan
      saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: action === 'update' ? '更新学习计划' : '生成学习计划' }, common.coreDeps(deps))
      if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    }
    return {
      ok: true, action, plan: r.plan, note: r.note, aiLabel: r.aiLabel,
      artifact: saved ? saved.artifact : null, version: saved ? saved.version : 0, versionMeta: saved ? saved.versionMeta : null, versions: saved && saved.meta ? saved.meta.versions : [],
    }
  }
  if (action === 'ics') {
    let plan = p.plan && typeof p.plan === 'object' ? p.plan : null
    if (!plan) {
      const got = loadArtifact(p, deps)
      if (!got.ok) return got
      plan = got.artifact.doc && got.artifact.doc.studyPlan
    }
    if (!plan) return { ok: false, error: 'no-plan', message: '还没有学习计划，请先生成学习计划' }
    return studyplan.planToIcs(plan, { label: common.schema.AI_LABEL })
  }
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const art = got.artifact
  if (art.module !== 'advice') return { ok: false, error: 'not-advice', message: '该操作只支持学习建议产物' }
  const plan = art.doc && art.doc.studyPlan && typeof art.doc.studyPlan === 'object' ? art.doc.studyPlan : null
  if (action === 'complete') {
    if (!plan) return { ok: false, error: 'no-plan', message: '还没有学习计划，请先生成学习计划' }
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    const r = studyplan.completeTask(clone.doc.studyPlan, p.taskId, p.done, p.now)
    if (!r.ok) return r
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: `学习任务${r.task.done ? '完成' : '取消完成'}` }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ok: true, task: r.task, progress: r.progress, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  if (action === 'report') {
    if (!plan) return { ok: false, error: 'no-plan', message: '还没有学习计划，请先生成学习计划' }
    return { ...studyplan.weeklyReport(plan, { now: p.now }), artifactId: art.artifactId }
  }
  return { ok: false, error: 'unsupported-action', message: `不支持的计划的动作：${action}` }
}

async function weakness(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const profile = common.profileCore.getProfile(common.coreDeps(deps))
  let arts = Array.isArray(p.artifacts) ? p.artifacts : []
  if (!arts.length && p.projectId) arts = listProjectArtifacts(p.projectId, deps)
  if (!arts.length && p.artifactId && p.projectId) {
    const g = loadArtifact(p, deps)
    if (g.ok) arts = [g.artifact]
  }
  const diag = studyplan.diagnoseWeakness(profile, arts)
  if (p.projectId && p.artifactId && p.save !== false) {
    const got = loadArtifact(p, deps)
    if (got.ok && got.artifact.module === 'advice') {
      const clone = outlineP1.clone(got.artifact)
      delete clone.versionMeta
      if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
      clone.doc.weakness = { summary: diag.summary, weak: diag.weak, confusionPairs: diag.confusionPairs, generatedAt: Date.now() }
      const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: '薄弱点诊断' }, common.coreDeps(deps))
      if (saved && saved.ok) return { ...diag, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions, artifactId: got.artifact.artifactId }
    }
  }
  return diag
}

async function resources(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const profile = common.profileCore.getProfile(common.coreDeps(deps))
  let arts = Array.isArray(p.artifacts) ? p.artifacts : []
  if (!arts.length && p.projectId) arts = listProjectArtifacts(p.projectId, deps)
  const r = await studyplan.recommendResources({ profile, artifacts: arts, weakness: p.weakness, limit: p.limit }, deps)
  if (!r.ok) return r
  if (p.projectId && p.artifactId && p.save !== false) {
    const got = loadArtifact(p, deps)
    if (got.ok && got.artifact.module === 'advice') {
      const clone = outlineP1.clone(got.artifact)
      delete clone.versionMeta
      if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
      clone.doc.resources = r.items
      const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: '资源推荐' }, common.coreDeps(deps))
      if (saved && saved.ok) return { ...r, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions, artifactId: got.artifact.artifactId }
    }
  }
  return r
}

// ---------- M4b（P1）：教学课件操作 / 演示文稿操作 ----------

async function coursewareOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const art = got.artifact
  if (art.module !== 'courseware') return { ok: false, error: 'not-courseware', message: '该操作只支持教学课件产物' }
  if (action === 'designCheck') {
    const d = coursewareP1.checkDesign(art)
    const a = coursewareP1.checkAccessibility(art)
    return { ok: true, design: d, accessibility: a, artifactId: art.artifactId, version: got.meta.latestVersion }
  }
  if (action === 'a11y') {
    return { ...coursewareP1.checkAccessibility(art), artifactId: art.artifactId }
  }
  if (action === 'setAccessibility') {
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
    clone.doc.accessibility = coursewareP1.normalizeAccessibility({ ...(clone.doc.accessibility || {}), ...(p.patch && typeof p.patch === 'object' ? p.patch : {}) })
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: '无障碍设置' }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ok: true, accessibility: coursewareP1.checkAccessibility(saved.artifact), artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  if (action === 'variant') {
    const r = await coursewareP1.variantWithAi(art, { level: p.level, stage: p.stage, bilingual: Boolean(p.bilingual), accessibility: p.accessibility, useAi: Boolean(p.useAi) }, deps)
    if (!r.ok) return r
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    clone.doc = r.doc
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: `多版本：${r.variant.label}` }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ok: true, variant: r.variant, aiUsed: Boolean(r.aiUsed), note: r.note || '', changed: r.changed, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  return { ok: false, error: 'unsupported-action', message: `不支持的课件操作：${action || '（空）'}` }
}

async function slidesOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  if (action === 'fromUpstream') return slidesP1.generateFromUpstream(p, deps)
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  const art = got.artifact
  if (art.module !== 'slides') return { ok: false, error: 'not-slides', message: '该操作只支持演示文稿产物' }
  if (action === 'rehearsal') return { ...slidesP1.rehearsal(art, p), artifactId: art.artifactId }
  if (action === 'upstreamStatus') return { ...slidesP1.checkUpstream(art, deps), artifactId: art.artifactId }
  if (action === 'checkP1') return { ok: true, ...slidesP1.checkSlidesP1(art, deps), artifactId: art.artifactId }
  if (action === 'qa') {
    const r = await slidesP1.qaPredict(art, p, deps)
    if (!r.ok) return r
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
    clone.doc.qa = r.questions.map((q) => ({ ...q, at: Date.now() }))
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'generate', editor: r.aiUsed ? 'ai-correction' : 'user', parentVersion: got.meta.latestVersion, note: '答辩问题预测' }, common.coreDeps(deps))
    return { ...r, artifact: saved && saved.ok ? saved.artifact : art, version: saved && saved.ok ? saved.version : got.meta.latestVersion, versionMeta: saved && saved.versionMeta, versions: saved && saved.meta ? saved.meta.versions : [] }
  }
  if (action === 'design') {
    const r = slidesP1.applyDesignSystem(art.doc, { masterId: p.masterId, palette: p.palette, brandId: p.brandId, fonts: p.fonts, grid: p.grid, footer: p.footer, logoText: p.logoText, handout: p.handout, targetMinutes: p.targetMinutes, speakerNotes: p.speakerNotes }, deps)
    if (!r.ok) return r
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    clone.doc = r.doc
    const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note: '应用设计系统' }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ok: true, designSystem: r.designSystem, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  if (action === 'script' || action === 'audience' || action === 'bilingual' || action === 'rewrite') {
    let r
    if (action === 'script') r = await slidesP1.generateScript(art, p, deps)
    else if (action === 'audience') r = await slidesP1.audienceAdapt(art, p, deps)
    else if (action === 'bilingual') r = await slidesP1.bilingual(art, p, deps)
    else r = await slidesP1.rewriteSlide(art, p, deps)
    if (!r.ok) return r
    if (!r.doc) return { ...r, artifact: art, version: got.meta.latestVersion }
    const clone = outlineP1.clone(art)
    delete clone.versionMeta
    clone.doc = r.doc
    const saved = common.store.saveVersion(p.projectId, clone, { reason: action === 'rewrite' ? 'rewrite' : 'edit', editor: r.aiUsed ? 'ai-rewrite' : 'user', parentVersion: got.meta.latestVersion, note: `演示：${action}` }, common.coreDeps(deps))
    if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
    return { ...r, doc: undefined, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
  }
  return { ok: false, error: 'unsupported-action', message: `不支持的演示操作：${action || '（空）'}` }
}

// ---------- M4c（P1）：学术研究操作 / 论文写作操作 ----------

async function saveDocUpdate(payload, mutate, note, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const got = loadArtifact(p, deps)
  if (!got.ok) return { ok: false, ...got }
  const clone = outlineP1.clone(got.artifact)
  delete clone.versionMeta
  if (!clone.doc || typeof clone.doc !== 'object') clone.doc = {}
  let extra = {}
  try {
    extra = mutate(clone, got) || {}
  } catch (e) {
    return { ok: false, error: (e && e.code) || 'mutate-failed', message: String((e && e.message) || e) }
  }
  if (extra && extra.ok === false) return extra
  const saved = common.store.saveVersion(p.projectId, clone, { reason: 'edit', editor: 'user', parentVersion: got.meta.latestVersion, note }, common.coreDeps(deps))
  if (!saved || !saved.ok) return saved || { ok: false, error: 'save-failed', message: '保存失败' }
  return { ...extra, ok: true, artifact: saved.artifact, version: saved.version, versionMeta: saved.versionMeta, versions: saved.meta.versions }
}

async function researchOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  if (action === 'designTemplates') return { ok: true, templates: researchP1.DESIGN_TEMPLATES, frameworks: researchP1.FRAMEWORKS, styles: researchP1.CITATION_STYLES, sources: researchP1.SOURCES }
  if (action === 'design') {
    let design = researchP1.buildResearchDesign({ ...p, template: p.template || p.researchTemplate || p.designTemplate || '' })
    if (!design.ok) return design
    let aiUsed = false
    let note = ''
    if (p.useAi) {
      const ex = await researchP1.expandDesignWithAi(design.design, deps)
      if (ex.ok) { design = { ...design, design: ex.design }; aiUsed = ex.aiUsed; note = ex.note }
    }
    if (p.projectId && p.artifactId) {
      const saved = await saveDocUpdate(p, (clone) => { clone.doc.design = design.design; return {} }, '研究设计（PICO/FINER）', deps)
      if (!saved.ok) return saved
      return { ...saved, design: design.design, aiUsed, note, aiLabel: design.aiLabel }
    }
    return { ...design, aiUsed, note }
  }
  if (action === 'literatureSearch') {
    const r = await researchP1.searchLiterature(p, deps)
    if (!r.ok) return r
    if (p.projectId && p.artifactId) {
      const saved = await saveDocUpdate(p, (clone) => {
        const prev = clone.doc.literature && typeof clone.doc.literature === 'object' ? clone.doc.literature : {}
        clone.doc.literature = { ...prev, query: r.query, sources: r.sources, perSource: r.perSource, warnings: r.warnings, records: r.records, lastSearchAt: Date.now() }
        return {}
      }, `文献检索：${r.query}（${r.total} 篇）`, deps)
      if (!saved.ok) return saved
      return { ...saved, ...r }
    }
    return r
  }
  if (action === 'formatCitation' || action === 'formatBibliography') {
    let refs = Array.isArray(p.refs) ? p.refs : (Array.isArray(p.references) ? p.references : null)
    if (!refs && p.projectId && p.artifactId) {
      const got = loadArtifact(p, deps)
      if (!got.ok) return got
      refs = Array.isArray(got.artifact.doc && got.artifact.doc.references) ? got.artifact.doc.references : []
    }
    return researchP1.formatBibliography(refs || [], p.style || 'GB/T 7714-2015')
  }
  if (action === 'quality') return { ok: true, quality: researchP1.scoreSourceQuality(p.record || p, p.now) }
  if (action === 'conflicts') return researchP1.conflictingEvidence(p.rows || p.matrix || [])
  // 以下动作需作用在 research 产物上
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  if (got.artifact.module !== 'research') return { ok: false, error: 'not-research', message: '该操作只支持学术研究产物' }
  const doc = got.artifact.doc || {}
  const lit = doc.literature && typeof doc.literature === 'object' ? doc.literature : {}
  const records = Array.isArray(p.records) && p.records.length ? p.records : (Array.isArray(lit.records) ? lit.records : [])
  if (action === 'prisma') {
    const r = researchP1.runPrisma(records, { criteria: p.criteria, decisions: p.decisions, duplicatesRemoved: p.duplicatesRemoved })
    const saved = await saveDocUpdate(p, (clone) => {
      clone.doc.literature = { ...(clone.doc.literature || {}), prisma: { counts: r.counts, flow: r.flow, excluded: r.excluded, criteria: r.criteria, at: Date.now() }, includedIds: r.includedRecords.map((x) => String(x.id || x.doi || x.title)) }
      return {}
    }, `PRISMA 筛选：纳入 ${r.counts.included}/${r.counts.identified}`, deps)
    if (!saved.ok) return saved
    return { ...saved, prisma: r }
  }
  if (action === 'evidenceMatrix') {
    const sourceRecords = Array.isArray(lit.includedIds) && lit.includedIds.length && !(Array.isArray(p.records) && p.records.length)
      ? records.filter((r) => lit.includedIds.includes(String(r.id || r.doi || r.title)))
      : records
    const r = researchP1.buildEvidenceMatrix(sourceRecords, { now: p.now })
    const saved = await saveDocUpdate(p, (clone) => {
      clone.doc.literature = { ...(clone.doc.literature || {}), matrix: r.rows }
      clone.doc.evidenceMatrix = r.rows.map((row) => ({ claim: row.question, stance: row.stance, sources: [row.recordId], note: `${row.method}｜${row.conclusion}`.slice(0, 200) }))
      return {}
    }, `证据矩阵：${r.total} 行`, deps)
    if (!saved.ok) return saved
    return { ...saved, matrix: r }
  }
  if (action === 'synthesize') {
    const r = researchP1.synthesizeThemes(records, { themes: p.themes })
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.literature = { ...(clone.doc.literature || {}), themes: r.themes }; return {} }, '主题综合', deps)
    if (!saved.ok) return saved
    return { ...saved, synthesis: r }
  }
  if (action === 'gaps') {
    const r = researchP1.findResearchGaps(records, { now: p.now })
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.literature = { ...(clone.doc.literature || {}), gaps: r.gaps, conflicts: r.conflicts }; return {} }, `研究空白：${r.gaps.length} 项`, deps)
    if (!saved.ok) return saved
    return { ...saved, gaps: r.gaps, conflicts: r.conflicts, themes: r.themes }
  }
  if (action === 'network') {
    const r = researchP1.citationNetwork(records)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.literature = { ...(clone.doc.literature || {}), network: r }; return {} }, '引用网络/时间线', deps)
    if (!saved.ok) return saved
    return { ...saved, network: r }
  }
  if (action === 'retraction') {
    const r = await researchP1.checkRetractions(records, deps)
    const bad = new Set(r.results.filter((x) => x.retracted === true).map((x) => x.recordId))
    const saved = await saveDocUpdate(p, (clone) => {
      const cur = clone.doc.literature && typeof clone.doc.literature === 'object' ? clone.doc.literature : {}
      const recs = (Array.isArray(cur.records) ? cur.records : []).map((x) => bad.has(String(x.id || x.doi || x.title)) ? { ...x, isRetracted: true } : x)
      clone.doc.literature = { ...cur, records: recs, retraction: { results: r.results, summary: r.summary, at: Date.now() } }
      return {}
    }, `撤稿检查：${r.summary.retracted} 篇撤稿`, deps)
    if (!saved.ok) return saved
    return { ...saved, retraction: r }
  }
  if (action === 'note') {
    const r = researchP1.addLiteratureNote(lit.notes, p)
    if (!r.ok) return r
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.literature = { ...(clone.doc.literature || {}), notes: r.notes }; return {} }, '文献笔记', deps)
    if (!saved.ok) return saved
    return { ...saved, notes: r.notes, note: r.note }
  }
  if (action === 'analyzeP1') return { ...researchP1.analyzeP1(got.artifact, deps), artifactId: got.artifact.artifactId }
  return { ok: false, error: 'unsupported-action', message: `不支持的研究操作：${action || '（空）'}` }
}

async function paperOp(payload, deps) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const action = String(p.action || '').trim()
  const got = loadArtifact(p, deps)
  if (!got.ok) return got
  if (got.artifact.module !== 'paper') return { ok: false, error: 'not-paper', message: '该操作只支持论文写作产物' }
  const doc = got.artifact.doc || {}
  if (action === 'argument') {
    const r = paperP1.checkArgumentMap(doc)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.argumentMap = r.arguments; return {} }, `论证地图检查（完整度 ${Math.round(r.completeness * 100)}%）`, deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'fallacies') return { ok: true, ...paperP1.detectFallacies((Array.isArray(doc.sections) ? doc.sections : []).map((s) => (Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text || '').join('\n')).join('\n')), artifactId: got.artifact.artifactId }
  if (action === 'reverseOutline') {
    const r = paperP1.reverseOutline(doc)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.outline = r; return {} }, '反向大纲', deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'writing') {
    const r = paperP1.checkWriting(doc)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.writing = { score: r.score, metrics: { paragraphs: r.paragraphs, chars: r.chars, avgSentenceLen: r.avgSentenceLen, cohesion: r.cohesion, redundancy: r.redundancy, tone: r.tone, terminology: { consistent: r.terminology.consistent, variants: r.terminology.variants } }, issues: r.issues, at: Date.now() }; return {} }, `写作检查（${Math.round(r.score * 100)}%）`, deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'linkEvidence') {
    const arts = p.projectId ? listProjectArtifacts(p.projectId, deps) : []
    const r = paperP1.linkEvidence(doc, arts)
    return { ...r, artifactId: got.artifact.artifactId }
  }
  if (action === 'insertCitation') {
    const r = paperP1.insertCitation(doc, { ...p, style: p.style || (doc.format && doc.format.citationStyle) })
    if (!r.ok) return r
    if (!r.changed) return { ...r, artifact: got.artifact, version: got.meta.latestVersion }
    const saved = await saveDocUpdate(p, (clone) => { clone.doc = r.doc; return {} }, `插入引用 ${r.marker}`, deps)
    if (!saved.ok) return saved
    return { ...saved, changed: true, marker: r.marker, refId: r.refId, blockId: r.blockId }
  }
  if (action === 'citationCheck') {
    const r = paperP1.citationCheck(doc)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.citationCheck = { coverage: r.coverage, uncited: r.uncited, unresolved: r.unresolved, pass: r.pass, at: Date.now() }; return {} }, '引用核对', deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'literatureMatrix') {
    const r = paperP1.buildLiteratureMatrix(doc)
    return { ...r, artifactId: got.artifact.artifactId }
  }
  if (action === 'templates') {
    const r = paperP1.insertSectionTemplates(doc, { which: p.which })
    if (!r.ok) return r
    if (!r.added.length) return { ok: true, added: [], changed: false, templates: r.templates, artifact: got.artifact, version: got.meta.latestVersion }
    const saved = await saveDocUpdate(p, (clone) => { clone.doc = r.doc; return {} }, `插入方法/数据/伦理/局限模板：${r.added.join('、')}`, deps)
    if (!saved.ok) return saved
    return { ...saved, added: r.added, changed: true, templates: r.templates }
  }
  if (action === 'rubric') {
    const r = paperP1.scoreRubric(doc, p, deps)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.rubric = r; return {} }, `Rubric 评分 ${r.total}（${r.level}）`, deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'annotate') {
    const r = paperP1.annotateParagraphs(doc, p, deps)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.annotations = r.annotations; return {} }, `逐段批注：${r.totalComments} 条`, deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'similarity') {
    let materials = Array.isArray(p.materials) ? p.materials : null
    if (!materials && p.projectId) {
      const arts = listProjectArtifacts(p.projectId, deps)
      materials = []
      for (const a of arts) {
        if (!a || a.module === 'paper') continue
        const d = a.doc || {}
        const text = (Array.isArray(d.sections) ? d.sections : []).map((s) => (Array.isArray(s.blocks) ? s.blocks : []).map((b) => b.text || '').join('\n')).join('\n')
        if (text) materials.push({ id: 'artifact:' + a.artifactId, title: String(a.title || ''), text })
      }
    }
    const r = paperP1.similarityCheck(doc, { ...p, materials: materials || [] }, deps)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.similarity = { selfSimilarity: r.selfSimilarity, maxSimilarity: r.maxSimilarity, externalMatches: r.externalMatches, risk: r.risk, riskLabel: r.riskLabel, note: r.note, at: Date.now() }; return {} }, `相似度自查（${r.riskLabel}）`, deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'aiStyle') {
    const r = paperP1.detectAiStyle(doc)
    const saved = await saveDocUpdate(p, (clone) => { clone.doc.aiStyle = { aiFlavorScore: r.aiFlavorScore, colloquialScore: r.colloquialScore, templateScore: r.templateScore, hits: r.hits, at: Date.now() }; return {} }, 'AI 味/口语化检测', deps)
    if (!saved.ok) return saved
    return { ...saved, ...r }
  }
  if (action === 'polish') {
    const r = await paperP1.polish(doc, p, deps)
    if (!r.ok) return r
    if (!r.updated) return { ok: true, updated: 0, mode: r.mode, lang: r.lang, aiUsed: r.aiUsed, note: r.note, artifact: got.artifact, version: got.meta.latestVersion }
    const saved = await saveDocUpdate(p, (clone) => { clone.doc = r.doc; return {} }, `${r.mode === 'translate' ? '翻译' : '润色'} ${r.updated} 段`, deps)
    if (!saved.ok) return saved
    return { ...saved, updated: r.updated, mode: r.mode, lang: r.lang, aiUsed: r.aiUsed, note: r.note }
  }
  if (action === 'checkP1') return { ok: true, ...paperP1.checkP1(doc, p, deps), artifactId: got.artifact.artifactId }
  return { ok: false, error: 'unsupported-action', message: `不支持的论文操作：${action || '（空）'}` }
}

module.exports = {
  MODULES,
  MODULE_LABEL,
  moduleOf,
  generate,
  analyze,
  localOp,
  quiz,
  convert,
  verifyCitations,
  aiStatement,
  blindAnonymize,
  outlineEdit,
  outlineGaps,
  summaryOp,
  planOp,
  weakness,
  resources,
  coursewareOp,
  slidesOp,
  researchOp,
  paperOp,
  outline,
  outlineP1,
  summary,
  summaryP1,
  advice,
  studyplan,
  coursewareP1,
  slidesP1,
  researchP1,
  paperP1,
  common,
}
