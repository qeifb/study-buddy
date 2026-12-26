'use strict'

// B02 preload 桥接（第 010 轮接线）：
// 与 main.js 注册的 ipc/*.js 通道逐一成对；通道清单可用 tools/check-ipc-preload.mjs 核对。
const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron')

// 拖入媒体时取真实磁盘路径（Electron 32+ 移除 File.path）
const electronPath = (file) => {
  try { return (file && typeof webUtils.getPathForFile === 'function') ? (webUtils.getPathForFile(file) || '') : '' } catch { return '' }
}
try { contextBridge.exposeInMainWorld('electronPath', electronPath) } catch {}

// 禁止 Chromium 默认的 Ctrl+滚轮缩放整页（导图自己的 Ctrl+滚轮缩放由渲染层处理）
try {
  webFrame.setVisualZoomLevelLimits(1, 1)
  webFrame.setZoomFactor(1)
  webFrame.setZoomLevel(0)
} catch {}

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload)

function subscribe(channel, handler) {
  if (typeof handler !== 'function') return () => {}
  const listener = (_event, data) => {
    try { handler(data) } catch {}
  }
  ipcRenderer.on(channel, listener)
  let active = true
  return () => {
    if (!active) return
    active = false
    ipcRenderer.removeListener(channel, listener)
  }
}

contextBridge.exposeInMainWorld('studyBuddy', {
  // ---------- 顶层（与 047 §3.13 preload 命名空间树一致） ----------
  info: () => invoke('app:info'),
  windowState: () => invoke('app:windowState'),
  log: (payload) => invoke('app:log', payload),
  todayTokens: () => invoke('tokens:today'),
  setActiveChat: (chatId) => invoke('app:setActiveChat', { chatId: chatId === undefined || chatId === null ? '' : chatId }),
  modelCapacity: (payload) => invoke('model:capacity', payload),
  usageSummary: (payload) => invoke('usage:summary', payload),
  usageEvent: (payload) => invoke('usage:event', payload),
  aiAbort: (payload) => invoke('ai:abort', payload || {}),
  onExternalAppend: (handler) => subscribe('chats:externalAppend', handler),

  ui: {
    squirclePath: (payload) => invoke('ui:squirclePath', payload),
  },

  // ---------- 设置（ipc/settings.js + B15 的 settings:model-caps / settings:test） ----------
  settings: {
    defaults: () => invoke('settings:defaults'),
    get: () => invoke('settings:get'),
    set: (patch) => invoke('settings:set', patch),
    load: () => invoke('settings:load'),
    save: (patch) => invoke('settings:save', patch),
    test: (payload) => invoke('settings:test', payload),
    // 死代码清理（091）：只保留规范名 listModelCaps
    listModelCaps: (payload) => invoke('settings:model-caps', payload),
    // 问题25：应用内置联网引擎独立自测（不经过模型）
    testWebEngine: (payload) => invoke('settings:web-engine-test', payload || {}),
  },

  shell: {
    openPath: (target) => invoke('shell:openPath', target),
    showItem: (target) => invoke('shell:showItem', target),
    pickNotesDir: () => invoke('dialog:pickNotesDir'),
  },

  // ---------- 会话（ipc/chat.js） ----------
  chats: {
    list: () => invoke('chats:list'),
    get: (payload) => invoke('chats:get', payload),
    create: (payload) => invoke('chats:create', payload || {}),
    setProject: (payload) => invoke('chats:setProject', payload),
    rename: (payload) => invoke('chats:rename', payload),
    delete: (payload) => invoke('chats:delete', payload),
    append: (payload) => invoke('chats:append', payload),
    markCapture: (payload) => invoke('chats:markCapture', payload),
    replaceMessages: (payload) => invoke('chats:replaceMessages', payload),
    saveImage: (payload) => invoke('chats:saveImage', payload),
    readImage: (payload) => invoke('chats:readImage', payload),
  },

  // ---------- AI（ipc/chat.js 的 ai:chat/ai:abort/ai:event + ipc/ai.js 的 13 个通道） ----------
  ai: {
    chat: (payload) => invoke('ai:chat', payload),
    abort: (payload) => invoke('ai:abort', payload || {}),
    onEvent: (handler) => subscribe('ai:event', handler),
    route: (payload) => invoke('ai:route', payload),
    describeError: (payload) => invoke('ai:describe-error', payload),
    contextFit: (payload) => invoke('ai:context-fit', payload),
    retryPlan: (payload) => invoke('ai:retry-plan', payload),
    webFallback: (payload) => invoke('ai:web-fallback', payload),
    chatWithFallback: (payload) => invoke('ai:chat-with-fallback', payload),
  },

  providers: {
    models: (payload) => invoke('providers:models', payload),
    probe: (payload) => invoke('providers:probe', payload),
  },

  browsers: {
    list: () => invoke('browsers:list'),
  },

  capture: {
    start: (payload) => invoke('capture:start', payload),
    cancel: () => invoke('capture:cancel'),
    abort: (payload) => invoke('capture:abort', payload),
    onEvent: (handler) => subscribe('capture:event', handler),
  },

  url: {
    probe: () => invoke('url:probe'),
    transcribe: (payload) => invoke('url:transcribe', payload),
    cancel: () => invoke('url:cancel'),
    current: () => invoke('url:current'),
  },

  // ---------- 课程日志 / 本地转写（ipc/lessons.js） ----------
  logs: {
    list: () => invoke('logs:list'),
    onChanged: (handler) => subscribe('logs:changed', handler),
  },

  // ---------- 书籍检索（ipc/books.js）：搜索/下载/封面代理/书架/全文检索/事件 ----------
  books: {
    search: (payload) => invoke('books:search', payload || {}),
    list: () => invoke('books:list'),
    download: (payload) => invoke('books:download', payload || {}),
    cancel: (payload) => invoke('books:cancel', payload || {}),
    current: () => invoke('books:current'),
    cover: (payload) => invoke('books:cover', payload || {}),
    shelf: (payload) => invoke('books:shelf', payload || {}),
    shelfUpdate: (payload) => invoke('books:shelfUpdate', payload || {}),
    remove: (payload) => invoke('books:remove', payload || {}),
    importLocal: (payload) => invoke('books:importLocal', payload || {}),
    calibreImport: (payload) => invoke('books:calibreImport', payload || {}),
    fulltextSearch: (payload) => invoke('books:fulltextSearch', payload || {}),
    indexStatus: () => invoke('books:indexStatus'),
    indexRebuild: () => invoke('books:indexRebuild'),
    history: (payload) => invoke('books:history', payload || {}),
    dedupe: (payload) => invoke('books:dedupe', payload || {}),
    shelfBackup: (payload) => invoke('books:shelfBackup', payload || {}),
    sources: (payload) => invoke('books:sources', payload || {}),
    toc: (payload) => invoke('books:toc', payload || {}),
    chapter: (payload) => invoke('books:chapter', payload || {}),
    readerState: (payload) => invoke('books:readerState', payload || {}),
    fulltextEnhanced: (payload) => invoke('books:fulltextEnhanced', payload || {}),
    rag: (payload) => invoke('books:rag', payload || {}),
    ask: (payload) => invoke('books:ask', payload || {}),
    askStop: (payload) => invoke('books:askStop', payload || {}),
    study: (payload) => invoke('books:study', payload || {}),
    translate: (payload) => invoke('books:translate', payload || {}),
    tts: (payload) => invoke('books:tts', payload || {}),
    notesExport: (payload) => invoke('books:notesExport', payload || {}),
    cite: (payload) => invoke('books:cite', payload || {}),
    ocr: (payload) => invoke('books:ocr', payload || {}),
    preview: (payload) => invoke('books:preview', payload || {}),
    onEvent: (handler) => subscribe('books:event', handler),
  },

  // ---------- M1 学习项目 / 统一素材库（ipc/projects.js、ipc/sources.js） ----------
  projects: {
    list: (payload) => invoke('projects:list', payload || {}),
    get: (payload) => invoke('projects:get', payload || {}),
    create: (payload) => invoke('projects:create', payload || {}),
    update: (payload) => invoke('projects:update', payload || {}),
    archive: (payload) => invoke('projects:archive', payload || {}),
    remove: (payload) => invoke('projects:remove', payload || {}),
    duplicate: (payload) => invoke('projects:duplicate', payload || {}),
    export: (payload) => invoke('projects:export', payload || {}),
    import: (payload) => invoke('projects:import', payload || {}),
    attachSource: (payload) => invoke('projects:attachSource', payload || {}),
    detachSource: (payload) => invoke('projects:detachSource', payload || {}),
    addArtifact: (payload) => invoke('projects:addArtifact', payload || {}),
    removeArtifact: (payload) => invoke('projects:removeArtifact', payload || {}),
    addNote: (payload) => invoke('projects:addNote', payload || {}),
    updateNote: (payload) => invoke('projects:updateNote', payload || {}),
    removeNote: (payload) => invoke('projects:removeNote', payload || {}),
    revealLegacy: (payload) => invoke('projects:revealLegacy', payload || {}),
    legacy: (payload) => invoke('projects:legacy', payload || {}),
    onEvent: (handler) => subscribe('projects:event', handler),
  },

  sources: {
    list: (payload) => invoke('sources:list', payload || {}),
    get: (payload) => invoke('sources:get', payload || {}),
    read: (payload) => invoke('sources:read', payload || {}),
    import: (payload) => invoke('sources:import', payload || {}),
    importFiles: (payload) => invoke('sources:importFiles', payload || {}),
    remove: (payload) => invoke('sources:remove', payload || {}),
    health: (payload) => invoke('sources:health', payload || {}),
    snapshot: (payload) => invoke('sources:snapshot', payload || {}),
    onEvent: (handler) => subscribe('sources:event', handler),
  },

  // ---------- M2a 结构化产物 / 块编辑 / 版本（ipc/artifacts.js） ----------
  artifacts: {
    create: (payload) => invoke('artifacts:create', payload || {}),
    get: (payload) => invoke('artifacts:get', payload || {}),
    reveal: (payload) => invoke('artifacts:reveal', payload || {}),
    revealExport: (payload) => invoke('artifacts:revealExport', payload || {}),
    list: (payload) => invoke('artifacts:list', payload || {}),
    versions: (payload) => invoke('artifacts:versions', payload || {}),
    saveBlock: (payload) => invoke('artifacts:saveBlock', payload || {}),
    addBlock: (payload) => invoke('artifacts:addBlock', payload || {}),
    removeBlock: (payload) => invoke('artifacts:removeBlock', payload || {}),
    moveBlock: (payload) => invoke('artifacts:moveBlock', payload || {}),
    lockBlock: (payload) => invoke('artifacts:lockBlock', payload || {}),
    comment: (payload) => invoke('artifacts:comment', payload || {}),
    rewriteBlock: (payload) => invoke('artifacts:rewriteBlock', payload || {}),
    aiRevise: (payload) => invoke('artifacts:aiRevise', payload || {}),
    diff: (payload) => invoke('artifacts:diff', payload || {}),
    rollback: (payload) => invoke('artifacts:rollback', payload || {}),
    saveAsNew: (payload) => invoke('artifacts:saveAsNew', payload || {}),
    renderPreview: (payload) => invoke('artifacts:renderPreview', payload || {}),
    export: (payload) => invoke('artifacts:export', payload || {}),
  },

  // ---------- M2b 模板中心（ipc/templates.js）与导出中心（ipc/exports.js） ----------
  templates: {
    list: (payload) => invoke('templates:list', payload || {}),
    get: (payload) => invoke('templates:get', payload || {}),
    save: (payload) => invoke('templates:save', payload || {}),
    remove: (payload) => invoke('templates:remove', payload || {}),
    import: (payload) => invoke('templates:import', payload || {}),
    export: (payload) => invoke('templates:export', payload || {}),
    exportFile: (payload) => invoke('templates:exportFile', payload || {}),
    resetBuiltin: () => invoke('templates:resetBuiltin'),
    brand: {
      list: () => invoke('templates:brand.list'),
      save: (payload) => invoke('templates:brand.save', payload || {}),
      remove: (payload) => invoke('templates:brand.remove', payload || {}),
      import: (payload) => invoke('templates:brand.import', payload || {}),
      export: (payload) => invoke('templates:brand.export', payload || {}),
    },
  },

  exports: {
    run: (payload) => invoke('exports:run', payload || {}),
    list: () => invoke('exports:list'),
    open: (payload) => invoke('exports:open', payload || {}),
    reveal: (payload) => invoke('exports:reveal', payload || {}),
  },

  // ---------- M2c 学习者画像（ipc/profile.js） ----------
  profile: {
    get: () => invoke('profile:get'),
    set: (payload) => invoke('profile:set', payload || {}),
    clear: () => invoke('profile:clear'),
  },

  // ---------- M3 专家模块（ipc/modules.js） ----------
  modules: {
    generate: (payload) => invoke('modules:generate', payload || {}),
    analyze: (payload) => invoke('modules:analyze', payload || {}),
    localOp: (payload) => invoke('modules:localOp', payload || {}),
    quiz: (payload) => invoke('modules:quiz', payload || {}),
    convert: (payload) => invoke('modules:convert', payload || {}),
    verifyCitations: (payload) => invoke('modules:verifyCitations', payload || {}),
    aiStatement: (payload) => invoke('modules:aiStatement', payload || {}),
    blindAnonymize: (payload) => invoke('modules:blindAnonymize', payload || {}),
    outlineEdit: (payload) => invoke('modules:outlineEdit', payload || {}),
    outlineGaps: (payload) => invoke('modules:outlineGaps', payload || {}),
    summaryOp: (payload) => invoke('modules:summaryOp', payload || {}),
    plan: (payload) => invoke('modules:plan', payload || {}),
    weakness: (payload) => invoke('modules:weakness', payload || {}),
    resources: (payload) => invoke('modules:resources', payload || {}),
    coursewareOp: (payload) => invoke('modules:coursewareOp', payload || {}),
    slidesOp: (payload) => invoke('modules:slidesOp', payload || {}),
    researchOp: (payload) => invoke('modules:researchOp', payload || {}),
    paperOp: (payload) => invoke('modules:paperOp', payload || {}),
    onEvent: (handler) => subscribe('modules:event', handler),
  },

  // ---------- M5a（P2）协作 / LMS / LTI 1.3（ipc/collab.js） ----------
  collab: {
    comments: {
      list: (payload) => invoke('collab:comments.list', payload || {}),
      add: (payload) => invoke('collab:comments.add', payload || {}),
      resolve: (payload) => invoke('collab:comments.resolve', payload || {}),
      remove: (payload) => invoke('collab:comments.remove', payload || {}),
    },
    roles: {
      get: (payload) => invoke('collab:roles.get', payload || {}),
      set: (payload) => invoke('collab:roles.set', payload || {}),
    },
    lms: {
      export: (payload) => invoke('collab:lms.export', payload || {}),
      validate: (payload) => invoke('collab:lms.validate', payload || {}),
    },
    lti: {
      status: () => invoke('collab:lti.status'),
      config: (payload) => invoke('collab:lti.config', payload || {}),
      selfTest: (payload) => invoke('collab:lti.selfTest', payload || {}),
    },
  },

  // ---------- M5a（P2）课件单元/视觉资产、演示动画/目录/演示者视图、研究分析/海报、论文过程（ipc/m5.js） ----------
  m5: {
    coursewareUnit: (payload) => invoke('m5:coursewareUnit', payload || {}),
    visualCheck: (payload) => invoke('m5:visualCheck', payload || {}),
    slidesMotion: (payload) => invoke('m5:slidesMotion', payload || {}),
    slidesToc: (payload) => invoke('m5:slidesToc', payload || {}),
    slidesPresenter: (payload) => invoke('m5:slidesPresenter', payload || {}),
    researchAnalysis: (payload) => invoke('m5:researchAnalysis', payload || {}),
    researchPoster: (payload) => invoke('m5:researchPoster', payload || {}),
    paperProcess: (payload) => invoke('m5:paperProcess', payload || {}),
  },

  // ---------- M5b（P2）书籍发现 / OPDS / 剪藏 / 同步 / 检索增强 / 对比 / 音频概览（ipc/m5b.js） ----------
  m5b: {
    recommend: (payload) => invoke('m5b:recommend', payload || {}),
    opds: {
      parse: (payload) => invoke('m5b:opds.parse', payload || {}),
      subscribe: (payload) => invoke('m5b:opds.subscribe', payload || {}),
      list: () => invoke('m5b:opds.list'),
      remove: (payload) => invoke('m5b:opds.remove', payload || {}),
    },
    clip: (payload) => invoke('m5b:clip', payload || {}),
    clips: () => invoke('m5b:clips.list'),
    sync: {
      export: (payload) => invoke('m5b:sync.export', payload || {}),
      import: (payload) => invoke('m5b:sync.import', payload || {}),
    },
    searchEnhance: (payload) => invoke('m5b:search.enhance', payload || {}),
    compare: {
      books: (payload) => invoke('m5b:compare.books', payload || {}),
      artifacts: (payload) => invoke('m5b:compare.artifacts', payload || {}),
    },
    audioOverview: (payload) => invoke('m5b:audio.overview', payload || {}),
  },

  media: {
    list: () => invoke('media:list'),
    pick: () => invoke('media:pick'),
    probe: (payload) => invoke('media:probe', payload),
    transcribe: (payload) => invoke('media:transcribe', payload),
    transcribeBatch: (payload) => invoke('media:transcribeBatch', payload),
    cancel: () => invoke('media:cancel'),
    current: () => invoke('media:current'),
    onEvent: (handler) => subscribe('media:event', handler),
  },

  // ---------- 配置系统环境（语音转写运行环境 / 语音模型）/ 系统录音 ----------
  transcribe: {
    status: () => invoke('transcribe:status'),
    setup: () => invoke('transcribe:setup'),
    downloadModel: () => invoke('model:download'),
    onModelDownload: (handler) => subscribe('model:download:event', handler),
    onLog: (handler) => subscribe('transcribe:setup-log', handler),
    busy: () => invoke('transcribe:busy'),
  },

  // ---------- 第101轮：配置系统环境（统一检测 + 一键下载全部引擎，ipc/env.js） ----------
  env: {
    status: () => invoke('env:status'),
    setupAll: () => invoke('env:setupAll'),
    installItem: (payload) => invoke('env:installItem', payload || {}),
    cancel: () => invoke('env:cancel'),
    onEvent: (handler) => subscribe('env:setup-event', handler),
  },

  audio: {
    capabilities: () => invoke('audio:capabilities'),
    startRecord: (payload) => invoke('audio:startRecord', payload),
    stopRecord: (payload) => invoke('audio:stopRecord', payload),
    current: () => invoke('audio:current'),
  },

  // ---------- 日志索引 Total.md（T05：与 ipc/lessons.js 的 total:* 配套） ----------
  totalNotes: {
    status: () => invoke('total:status'),
    check: () => invoke('total:check'),
    rebuild: () => invoke('total:rebuild'),
  },

  // ---------- 复盘三视图（ipc/review.js） ----------
  review: {
    build: (payload) => invoke('review:build', payload),
    get: (payload) => invoke('review:get', payload),
    clear: (payload) => invoke('review:clear', payload),
    abort: () => invoke('review:abort'),
  },

  outline: {
    build: (payload) => invoke('outline:build', payload),
    promptVer: () => invoke('outline:promptVer'),
    raster: (payload) => invoke('outline:raster', payload),
    exportPng: (payload) => invoke('outline:exportPng', payload),
    saveDataUrl: (payload) => invoke('outline:saveDataUrl', payload),
    saveCacheImg: (payload) => invoke('outline:saveCacheImg', payload),
    loadCacheImg: (payload) => invoke('outline:loadCacheImg', payload),
  },

  // ---------- 扩展通道（时间戳跳转 + 连接状态/重连/标签探测） ----------
  ext: {
    seekTo: (sec) => invoke('ext:seekTo', sec),
    status: () => invoke('ext:status'),
    tabs: () => invoke('ext:tabs'),
    probe: (payload) => invoke('ext:probe', payload),
    reconnect: () => invoke('ext:reconnect'),
  },

  summary: {
    build: (payload) => invoke('summary:build', payload),
  },

  advice: {
    build: (payload) => invoke('advice:build', payload),
    regenerateQuiz: (payload) => invoke('advice:regenerateQuiz', payload),
  },

  // ---------- B05 专家技能（ipc/expert.js：8 个 handler + expert:event） ----------
  expert: {
    list: () => invoke('expert:list'),
    run: (payload) => invoke('expert:run', payload),
    abort: (payload) => invoke('expert:abort', payload || {}),
    open: (payload) => invoke('expert:open', payload),
    preview: (payload) => invoke('expert:preview', payload),
    retheme: (payload) => invoke('expert:retheme', payload),
    artifacts: () => invoke('expert:artifacts'),
    deleteArtifacts: (payload) => invoke('expert:artifacts:delete', payload || {}),
    // 渲染层旧命名兼容：与 artifacts 指向同一通道
    listArchive: () => invoke('expert:artifacts'),
    suggestTopic: (payload) => invoke('expert:suggestTopic', payload),
    onEvent: (handler) => subscribe('expert:event', handler),
  },

  // ---------- T15/T23/T19/B03：自启动 / 视频缓存 / 快捷键 / 磁盘 ----------
  autoStart: {
    get: () => invoke('app:getAutoStart'),
    set: (enabled) => invoke('app:setAutoStart', typeof enabled === 'object' && enabled !== null ? enabled : { enabled: Boolean(enabled) }),
  },

  mediaCache: {
    get: () => invoke('app:getCacheAutoClear'),
    set: (enabled) => invoke('app:setCacheAutoClear', typeof enabled === 'object' && enabled !== null ? enabled : { enabled: Boolean(enabled) }),
    openDir: () => invoke('app:openCacheDir'),
  },

  shortcuts: {
    get: () => invoke('shortcuts:get'),
    set: (hotkey) => invoke('shortcuts:set', typeof hotkey === 'object' && hotkey !== null ? hotkey : { hotkey }),
    // 全局快捷键触发一键录音：主进程 ipc/shortcuts.js 发送 app:toggle-record
    onToggleRecord: (handler) => subscribe('app:toggle-record', handler),
  },

  disk: {
    usage: (opts) => invoke('disk:usage', opts || {}),
    renewableStat: () => invoke('disk:renewableStat'),
    cleanRenewable: () => invoke('disk:cleanRenewable'),
  },

  // ---------- GPU 状态 / 性能基准 / 录音文件管理 ----------
  gpu: {
    status: () => invoke('gpu:status'),
  },

  perf: {
    bench: (opts) => invoke('perf:bench', opts || {}),
    needTest: () => invoke('perf:needTest'),
    saveResult: (payload) => invoke('perf:saveResult', payload),
    saveMode: (mode) => invoke('perf:saveMode', mode),
    onEvent: (handler) => subscribe('perf:event', handler),
  },

  recordings: {
    stat: () => invoke('recordings:stat'),
    clean: (payload) => invoke('recordings:clean', payload),
  },

  // ---------- 退出时清空 AI 缓存（ipc/review.js 的 app:get/setAiCacheClearOnExit） ----------
  aiCache: {
    get: () => invoke('app:getAiCacheClearOnExit'),
    set: (enabled) => invoke(
      'app:setAiCacheClearOnExit',
      typeof enabled === 'object' && enabled !== null ? enabled : { enabled: Boolean(enabled) },
    ),
  },

  // ---------- v1.17.0 应用自动更新（ipc/updater.js：updater:state / check / install / snooze / openReleasePage + 事件 updater:status） ----------
  updater: {
    state: () => invoke('updater:state'),
    check: () => invoke('updater:check'),
    install: () => invoke('updater:install'),
    snooze: () => invoke('updater:snooze'),
    openReleasePage: () => invoke('updater:openReleasePage'),
    onStatus: (handler) => subscribe('updater:status', handler),
  },

  // ---------- T23 顶层窗口/退出（quit 放最后：探测脚本遍历调用时不会提前退出） ----------
  hideToTray: () => invoke('app:hideToTray'),
  forceShow: () => invoke('app:forceShow'),
  resetTopMost: () => invoke('app:resetTopMost'),
  quit: () => invoke('app:quit'),
})
