'use strict'

/* PPTX 生成与回读校验。
 *
 * 模型只输出结构化 deck JSON；本模块用随包的 pptxgenjs 渲染成真 .pptx，
 * 再用 jszip 解包回读磁盘文件的真实几何 / 字号 / 讲稿做校验。
 * 第三方库放在 app/vendor/pptx，按 CJS 垫片（new Function 注入 module/exports/require）加载，
 * 不依赖 node_modules，打包时随 app 一起进入 asar。
 */

const fs = require('node:fs')
const path = require('node:path')

const VENDOR_DIR = path.join(__dirname, '..', 'vendor', 'pptx')

// 16:9 舞台（英寸）
const STAGE = { w: 13.333, h: 7.5 }

// 版心（英寸）
const BOX = {
  left: 0.9,
  right: 12.433,
  titleY: 0.62,
  titleH: 0.95,
  bodyY: 1.85,
  bodyBottom: 6.72,
  footerY: 6.98,
  footerH: 0.3,
}
BOX.width = BOX.right - BOX.left
BOX.bodyH = BOX.bodyBottom - BOX.bodyY

const FONT = '微软雅黑'

// 四套配色；tableLine 为表格结构线专用色（对 bg 与 panel 均 ≥3:1）
const PALETTES = {
  dark: { bg: '0D1117', panel: '161B22', title: 'F0F6FC', body: 'C9D1D9', accent: '4C8DFF', accent2: '3FB950', line: '30363D', tableLine: '63676D', muted: '8B949E' },
  // muted 在 light/academic 加深（原 #6E7781/#8A7B68 对底仅 4.2/3.8:1 < AA 4.5）；页脚统一用 body 色 12pt
  light: { bg: 'FFFFFF', panel: 'F6F8FA', title: '0B1220', body: '24292F', accent: '1F6FEB', accent2: '1A7F37', line: 'D0D7DE', tableLine: '8B8F94', muted: '57606A' },
  academic: { bg: 'FAF7F0', panel: 'FFFFFF', title: '2B2118', body: '3D3226', accent: '8C6A3F', accent2: '2F6F4E', line: 'DED3C2', tableLine: '958D82', muted: '655849' },
  vivid: { bg: '0B1020', panel: '141B33', title: 'FFFFFF', body: 'D7DEF0', accent: 'FF6B6B', accent2: '4ECDC4', line: '2A3352', tableLine: '61677E', muted: '9AA6C8' },
}
const PALETTE_KEYS = Object.keys(PALETTES)
const SLIDE_TYPES = ['cover', 'toc', 'section', 'bullets', 'table', 'chart', 'quote', 'end']

// 字号单位 pt
const MIN_BODY_FONT = 18
const MIN_TITLE_FONT = 32
const MAX_TITLE_CHARS = 34
const MAX_BULLET_CHARS = 60
const MAX_BULLETS = 6
const MAX_BULLET_STORED = 40

const DECO_PREFIX = 'deco-'

/* ───────────────────────── vendor 加载 ───────────────────────── */

function loadVendor(file, requireImpl) {
  const src = fs.readFileSync(file, 'utf8')
  const mod = { exports: {} }
  // eslint-disable-next-line no-new-func
  const fn = new Function('module', 'exports', 'require', 'define', src)
  fn(mod, mod.exports, requireImpl, undefined)
  return mod.exports
}

let _api = null
function getApi() {
  if (_api) return _api
  const JSZip = loadVendor(path.join(VENDOR_DIR, 'jszip.js'), () => { throw new Error('jszip-has-no-deps') })
  const PptxGenJS = loadVendor(path.join(VENDOR_DIR, 'pptxgen.cjs.js'), (name) => {
    if (name === 'jszip') return JSZip
    return null
  })
  const Gen = (PptxGenJS && PptxGenJS.default) || PptxGenJS
  if (typeof Gen !== 'function') throw new Error('vendor-broken: pptxgenjs 未导出构造函数')
  _api = { Gen, JSZip }
  return _api
}

/* ───────────────────────── 规格归一 ───────────────────────── */

function str(v, max) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/[\t\n\r]/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max || 400)
}

function nonEmpty(s) {
  return String(s === undefined || s === null ? '' : s).trim().length > 0
}

// 讲稿里若复述「本内容由 AI 辅助生成…」声明：页面页脚已统一承载，讲稿删除该句避免与页脚/DOCX 正文重复
function stripAiDeclaration(t) {
  return String(t === undefined || t === null ? '' : t)
    .replace(/本内容由\s*AI\s*辅助生成[^。\n]*[。]?/gi, '')
    .replace(/结构与人设由\s*AI\s*生成[^。\n]*[。]?/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[；;，,。.\s]+/, '')
    .trim()
}

// H-4（054）确定性内容守卫：分类指标不得拿回归模型做类别（如「测试集准确率」里出现「线性回归」）。
// 规则：指标含 准确率/精确率/召回率/F1/AUC 等分类指标时，把回归模型名替换为未被占用的分类模型；
// 同一替换映射同步到标题/副标题/系列名/来源/讲稿，保证同一页口径一致。
const CLASSIFICATION_METRIC_RE = /准确率|精确率|召回率|查准率|查全率|分类正确率|正确率|F[\s-]?1|AUC|ROC/i
const REGRESSION_MODEL_RE = /线性回归|多元线性?回归|岭回归|Lasso|L1\s*回归|Elastic\s*Net|弹性网|回归树|支持向量回归|SVR/i
const CLASSIFIER_POOL = ['逻辑回归', '决策树', '随机森林', '支持向量机', 'KNN', '朴素贝叶斯', '神经网络', '梯度提升树']
function fixChartMetricConsistency(item, slideNo, repairs) {
  if (!item || item.type !== 'chart' || !Array.isArray(item.labels) || !item.labels.length) return false
  const metricText = [item.title, item.subtitle, item.seriesName, item.unit].join(' ')
  if (!CLASSIFICATION_METRIC_RE.test(metricText)) return false
  const used = new Set(item.labels)
  const map = new Map()
  item.labels = item.labels.map((lab) => {
    if (!REGRESSION_MODEL_RE.test(lab)) return lab
    let repl = ''
    if (/回归树/.test(lab) && !used.has('决策树')) repl = '决策树'
    else if (/线性回归/.test(lab) && !/逻辑回归/.test(lab) && !used.has('逻辑回归')) repl = '逻辑回归'
    else {
      for (const p of CLASSIFIER_POOL) { if (!used.has(p)) { repl = p; break } }
    }
    if (!repl) repl = '分类模型'
    used.add(repl)
    map.set(lab, repl)
    return repl
  })
  if (map.size) {
    const swap = (v) => {
      let s = String(v === undefined || v === null ? '' : v)
      for (const [a, b] of map) s = s.split(a).join(b)
      return s
    }
    item.title = swap(item.title)
    item.subtitle = swap(item.subtitle)
    item.seriesName = swap(item.seriesName)
    item.source = swap(item.source)
    item.note = swap(item.note)
    const pairs = [...map].map(([a, b]) => a + '→' + b).join('、')
    repairs.push('第' + slideNo + '页图表指标为分类指标，已按口径守卫剔除回归模型：' + pairs)
  }
  return true
}

// 055（B15 低优先打磨）：整套 deck 的确定性一致性修补
// 1) 封面「通用框架版 · 未关联课程日志」拆成独立披露行（避免在副标题里把「通用」拆行）；
// 2) 封面副标题的全角竖线「｜依据…」改「；依据…」；
// 3) 分类指标图所在 deck：封面/图表标题与封面副标题明确写「分类模型」；
// 4) 表格页有「未核实/仅作对照」项且同 deck 有示意数据图：表格页加可见脚注说明图中数值仅演示格式。
function fixDeckConsistency(slides, classChartNos, repairs) {
  if (!Array.isArray(slides) || !slides.length) return
  const hasClassChart = Array.isArray(classChartNos) && classChartNos.length > 0
  slides.forEach((sl, idx) => {
    if (sl.type !== 'cover') return
    const no = idx + 1
    const sub0 = String(sl.subtitle || '')
    const m = /(?:[（(]\s*)?(通用框架版\s*[·・]\s*未关联课程日志)(?:\s*[）)])?/.exec(sub0)
    if (m && !sl.disclosure) {
      sl.disclosure = '通用框架版 · 未关联课程日志'
      sl.subtitle = sub0.replace(m[0], ' ').replace(/\s{2,}/g, ' ').trim()
      repairs.push('第' + no + '页封面披露语拆为独立一行（避免副标题折行拆词）')
    }
    const sub1 = String(sl.subtitle || '')
    const sub2 = sub1.replace(/[｜|]\s*(?=依据|基于|来源)/g, '；')
    if (sub2 !== sub1) {
      sl.subtitle = sub2
      repairs.push('第' + no + '页封面副标题全角竖线改为分号衔接')
    }
  })

  if (hasClassChart) {
    slides.forEach((sl, idx) => {
      const no = idx + 1
      if (sl.type === 'cover') {
        if (sl.title && /准确率/.test(sl.title) && !/分类|回归/.test(sl.title)) {
          const t2 = sl.title.replace(/测试集准确率/, '分类模型测试集准确率')
          if (t2 !== sl.title) {
            sl.title = t2
            repairs.push('第' + no + '页封面标题已注明「分类模型」')
          }
        }
        if (sl.subtitle && /模型/.test(sl.subtitle) && !/分类模型/.test(sl.subtitle)) {
          const s2 = sl.subtitle.replace(/([一二三四五六七八九十两\d]+类)(?:监督学习)?模型/g, (mm, cls) => (String(mm).indexOf('分类') >= 0 ? mm : cls + '分类模型'))
          if (s2 !== sl.subtitle) {
            sl.subtitle = s2
            repairs.push('第' + no + '页封面副标题已注明「分类模型」')
          }
        }
      } else if (sl.type === 'chart') {
        if (sl.title && /准确率/.test(sl.title) && !/分类|回归/.test(sl.title)) {
          const t2 = sl.title.replace(/^([一二三四五六七八九十两\d]+个)?(模型)?(测试集准确率)/, (mm, num, mod, rest) => (num || '') + '分类模型' + rest)
          if (t2 !== sl.title) {
            sl.title = t2
            repairs.push('第' + no + '页图表标题已注明「分类模型」')
          }
        }
      }
    })
  }

  // 4) 示意数据图 + 表格「未核实」项 → 表格页可见脚注
  const demoCharts = []
  slides.forEach((sl, idx) => {
    if (sl.type !== 'chart') return
    if (/示例数据|示意|未实测/.test([sl.title, sl.source, sl.note].join(' '))) demoCharts.push(idx + 1)
  })
  if (demoCharts.length) {
    slides.forEach((sl, idx) => {
      if (sl.type !== 'table' || sl.footnote) return
      const cells = []
      for (const r of sl.rows || []) for (const c of r || []) cells.push(String(c == null ? '' : c))
      if (!cells.some((c) => /未核实|仅作对照|未展开讲解/.test(c))) return
      sl.footnote = '注：第 ' + demoCharts[0] + ' 页图表为示意数据，数值仅演示格式，不来自课程日志；表中「未核实」项仅作对照。'
      repairs.push('第' + (idx + 1) + '页表格增加示意数据脚注（第' + demoCharts[0] + '页图表数值仅演示格式，不来自课程日志）')
    })
  }
}

function normalizeSpec(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const warnings = Array.isArray(src.warnings) ? src.warnings.slice() : []
  const repairs = Array.isArray(src.repairs) ? src.repairs.slice() : []
  const slides = []
  const classChartNos = []

  for (const s of Array.isArray(src.slides) ? src.slides : []) {
    if (!s || typeof s !== 'object') continue
    const wantType = String(s.type || '')
    const type = SLIDE_TYPES.indexOf(wantType) >= 0 ? wantType : 'bullets'
    if (wantType && SLIDE_TYPES.indexOf(wantType) < 0) {
      warnings.push('第' + (slides.length + 1) + '页 type「' + wantType.slice(0, 12) + '」不在枚举内，已降级为 bullets')
    }
    const item = {
      type,
      title: str(s.title, MAX_TITLE_CHARS * 2),
      subtitle: str(s.subtitle, 120),
      disclosure: str(s.disclosure, 60),
      footnote: str(s.footnote, 180),
      note: stripAiDeclaration(str(s.note, 600)),
      text: str(s.text, 200),
      by: str(s.by, 60),
      items: [],
    }
    for (const it of Array.isArray(s.items) ? s.items : []) {
      const t = str(typeof it === 'object' && it ? it.text : it, MAX_BULLET_CHARS * 2)
      if (t) item.items.push(t)
    }
    if (s.note != null && String(s.note).length > 600) {
      warnings.push('第' + (slides.length + 1) + '页讲稿 ' + String(s.note).length + ' 字，已截断到 600 字')
    }
    if (Array.isArray(s.columns)) item.columns = s.columns.map((c) => str(c, 40)).filter(Boolean)
    if (Array.isArray(s.rows)) {
      item.rows = s.rows
        .filter((r) => Array.isArray(r))
        .map((r) => r.map((c) => str(c, 120)))
        .filter((r) => r.length)
      const colsN = item.columns && item.columns.length ? item.columns.length : 0
      if (colsN) {
        item.rows = item.rows.map((r) => {
          const out = r.slice(0, colsN)
          while (out.length < colsN) out.push('')
          return out
        })
      }
    }
    if (s.chart != null) item.chart = str(s.chart, 20)
    if (Array.isArray(s.labels)) item.labels = s.labels.map((c) => str(c, 40)).filter(Boolean)
    if (s.seriesName != null) item.seriesName = str(s.seriesName, 40)
    if (s.unit != null) {
      let u = str(s.unit, 20)
      // 若模型把解释写进 unit（如「%（准确率，满分 100%）」），规范为短单位「%」，避免标签/轴标题被拉长
      if (/[%％]/.test(u)) u = '%'
      item.unit = u
    }
    if (s.source != null) item.source = str(s.source, 80)
    if (Array.isArray(s.values)) {
      item.values = s.values.map((v) => {
        const n = Number(v)
        if (!Number.isFinite(n)) {
          warnings.push('第' + (slides.length + 1) + '页图表有个值不是数字，已按 0 处理')
          return 0
        }
        return n
      })
    }
    const isClassChart = fixChartMetricConsistency(item, slides.length + 1, repairs)
    slides.push(item)
    if (isClassChart) classChartNos.push(slides.length)
  }
  fixDeckConsistency(slides, classChartNos, repairs)

  const wantPalette = String(src.palette || '')
  const palette = PALETTE_KEYS.indexOf(wantPalette) >= 0 ? wantPalette : 'dark'
  if (wantPalette && PALETTE_KEYS.indexOf(wantPalette) < 0) {
    warnings.push('配色「' + wantPalette.slice(0, 12) + '」不在枚举内，已降级为 dark')
  }
  return {
    title: str(src.title, 80) || '未命名演示',
    subtitle: str(src.subtitle, 120),
    author: str(src.author, 40) || '学习通学伴',
    palette,
    slides,
    warnings,
    repairs,
  }
}

function outlineOf(spec) {
  const s = normalizeSpec(spec)
  const lines = []
  s.slides.forEach((sl, i) => {
    const head = sl.title || sl.text || sl.subtitle || '（无标题）'
    let tail = ''
    if (sl.type === 'bullets' && sl.items.length) tail = '（' + sl.items.length + ' 条要点）'
    else if (sl.type === 'table') tail = '（表格 ' + (sl.rows ? sl.rows.length : 0) + ' 行）'
    else if (sl.type === 'chart') tail = '（图表 ' + (sl.labels ? sl.labels.length : 0) + ' 项）'
    else if (sl.type === 'quote') tail = '（引用）'
    lines.push(String(i + 1) + '. ' + head + tail)
  })
  return { title: s.title, palette: s.palette, count: s.slides.length, lines }
}

function estimateBodyLines(texts, fontSize, boxW, boxH) {
  const charsPerLine = Math.max(8, Math.floor((boxW * 72 * 0.94) / fontSize))
  const lineH = (fontSize * 1.35) / 72
  const maxLines = Math.floor(boxH / lineH)
  let lines = 0
  const detail = []
  for (const t of texts) {
    const n = Math.max(1, Math.ceil(String(t).length / charsPerLine))
    lines += n
    detail.push(n)
  }
  return { lines, maxLines, charsPerLine, overflow: lines > maxLines, detail }
}

/* ───────────────────────── 渲染 ───────────────────────── */

function decoShape(slide, kind, box, color, transparency) {
  slide.addShape(kind, {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    fill: { color, transparency },
    // 全透明描边：width:0 会被 vendor 兜成 1pt 不透明线
    line: { color, width: 1, transparency: 100 },
    objectName: DECO_PREFIX + kind + '-' + Math.round(box.x * 100) + '-' + Math.round(box.y * 100),
  })
}

function decorate(pptx, slide, pal, variant) {
  const ST = pptx.ShapeType
  const v = variant || 'content'
  // 顶部品牌色带（所有页共用）
  decoShape(slide, ST.rect, { x: 0, y: 0, w: STAGE.w, h: 0.1 }, pal.accent, v === 'section' ? 100 : 0)

  if (v === 'cover') {
    decoShape(slide, ST.ellipse, { x: 9.35, y: 0.35, w: 3.9, h: 3.9 }, pal.accent, 88)
    decoShape(slide, ST.ellipse, { x: 9.35, y: 4.55, w: 1.6, h: 1.6 }, pal.accent2, 90)
    decoShape(slide, ST.roundRect, { x: 0, y: 6.1, w: 4.6, h: 1.15 }, pal.accent, 90)
  } else if (v === 'section') {
    decoShape(slide, ST.ellipse, { x: 8.9, y: 0.6, w: 3.6, h: 3.6 }, pal.bg, 88)
    decoShape(slide, ST.rect, { x: 0.9, y: 4.62, w: 1.6, h: 0.07 }, pal.bg, 60)
  } else if (v === 'quote') {
    decoShape(slide, ST.ellipse, { x: 10.2, y: 4.1, w: 2.9, h: 2.9 }, pal.accent2, 92)
    decoShape(slide, ST.rect, { x: 0, y: 6.55, w: 5.2, h: 0.12 }, pal.accent2, 55)
  } else if (v === 'end') {
    decoShape(slide, ST.ellipse, { x: 9.9, y: 0.5, w: 3.2, h: 3.2 }, pal.accent, 90)
    decoShape(slide, ST.roundRect, { x: 0, y: 6.2, w: 4.2, h: 1.05 }, pal.accent2, 88)
  } else {
    decoShape(slide, ST.ellipse, { x: 9.9, y: 0.25, w: 3.4, h: 3.4 }, pal.accent, 92)
    // 第103轮（§8）：右侧绿色竖条收短到页脚带（y≥6.85in）以上，避免压住页脚/页码
    decoShape(slide, ST.rect, { x: 13.0, y: 3.9, w: 0.14, h: 2.7 }, pal.accent2, 62)
  }
}

// 页脚：只放统一页码 n / N（右）；AI 生成声明统一由 ai-label.labelPptx 注入的「AI Label Footer」独占左下角，
// 避免旧品牌文案（学习通学伴·学习专家）与 AI 声明在同一位置两行重叠（第103轮 §8）。
function addFooter(slide, pal, pageNo, total, colorOverride) {
  const fc = colorOverride || pal.body
  slide.addText(String(pageNo) + ' / ' + String(total), {
    x: BOX.right - 1.4, y: BOX.footerY, w: 1.4, h: BOX.footerH,
    fontSize: 12, color: fc, fontFace: FONT, margin: 0, align: 'right', valign: 'middle',
  })
}

function addHeading(pptx, slide, pal, title) {
  slide.addShape(pptx.ShapeType.rect, {
    x: BOX.left, y: 0.46, w: 0.78, h: 0.055,
    fill: { color: pal.accent }, line: { type: 'none' },
  })
  slide.addText(title || ' ', {
    x: BOX.left, y: BOX.titleY, w: BOX.width, h: BOX.titleH,
    fontSize: 32, bold: true, color: pal.title, fontFace: FONT,
    margin: 0, valign: 'middle', fit: 'shrink',
  })
}

function buildCover(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.bg }
  s.addShape(pptx.ShapeType.rect, {
    x: BOX.left, y: 2.05, w: 0.09, h: 2.5,
    fill: { color: pal.accent }, line: { type: 'none' },
  })
  s.addText(sl.title || ' ', {
    x: BOX.left + 0.38, y: 2.0, w: BOX.width - 0.5, h: 1.7,
    fontSize: 40, bold: true, color: pal.title, fontFace: FONT,
    margin: 0, valign: 'bottom', fit: 'shrink',
  })
  if (sl.subtitle) {
    s.addText(sl.subtitle, {
      x: BOX.left + 0.38, y: 3.75, w: BOX.width - 0.5, h: 1.05,
      fontSize: 20, color: pal.body, fontFace: FONT, margin: 0, valign: 'top', fit: 'shrink',
    })
  }
  // 055：无源披露单独成行（18pt），避免挤在副标题末尾被折行拆词
  if (sl.disclosure) {
    s.addText(sl.disclosure, {
      x: BOX.left + 0.38, y: 4.92, w: BOX.width - 0.5, h: 0.45,
      fontSize: 18, color: pal.accent2, fontFace: FONT, margin: 0, valign: 'middle', fit: 'shrink',
    })
  }
  // 封面与内页统一页脚（1 / N）并带 AI 声明，避免「1 页」格式不统一
  addFooter(s, pal, pageNo, total)
}

function buildSection(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.accent }
  s.addText(sl.title || ' ', {
    x: BOX.left, y: 2.6, w: BOX.width, h: 1.5,
    fontSize: 36, bold: true, color: pal.bg, fontFace: FONT, margin: 0, valign: 'middle', fit: 'shrink',
  })
  if (sl.subtitle) {
    s.addText(sl.subtitle, {
      x: BOX.left, y: 4.15, w: BOX.width, h: 0.7,
      fontSize: 18, color: pal.bg, fontFace: FONT, margin: 0, valign: 'top', fit: 'shrink',
    })
  }
  addFooter(s, pal, pageNo, total, pal.bg)
}

function buildBullets(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.bg }
  addHeading(pptx, s, pal, sl.title)
  const runs = []
  // 条目少时放大字号填补版面（4 条以内 22/20pt，5~6 条沿用 20/18pt），保证投影可读且不空洞
  const few = sl.items.slice(0, MAX_BULLETS).length <= 4
  const firstSize = few ? 22 : 20
  const restSize = few ? 20 : 18
  sl.items.slice(0, MAX_BULLETS).forEach((t, i) => {
    runs.push({
      text: t,
      options: {
        bullet: { code: '25CF' },
        fontSize: i === 0 ? firstSize : restSize,
        color: i === 0 ? pal.title : pal.body,
        breakLine: true,
        paraSpaceAfter: 12,
      },
    })
  })
  s.addText(runs.length ? runs : [{ text: '（本页无要点）', options: { fontSize: 18, color: pal.muted } }], {
    x: BOX.left, y: BOX.bodyY, w: BOX.width, h: BOX.bodyH,
    fontFace: FONT, valign: 'middle', margin: 0, lineSpacingMultiple: 1.2, fit: 'shrink',
  })
  addFooter(s, pal, pageNo, total)
}

function buildTable(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.bg }
  addHeading(pptx, s, pal, sl.title)
  const cols = (sl.columns && sl.columns.length ? sl.columns : ['项目', '说明']).slice(0, 5)
  const rows = (sl.rows && sl.rows.length ? sl.rows : [['（无数据）', '']]).slice(0, 8)

  // 按内容比例分配列宽（最小 1.1in，最大总宽 55%）
  const colEm = (ci) => {
    let mx = 0
    const scan = (v) => {
      if (v == null) return
      let em = 0
      for (const ch of String(v)) em += (ch.codePointAt(0) > 0x2E80 ? 1.0 : 0.55)
      if (em > mx) mx = em
    }
    scan(cols[ci])
    for (const r of rows) scan(r[ci])
    return Math.max(mx, 2)
  }
  const ems = cols.map((_, ci) => colEm(ci))
  const emSum = ems.reduce((a, b) => a + b, 0) || 1
  const MIN_W = 1.1
  const MAX_W = BOX.width * 0.55
  let widths = ems.map((em) => Math.min(MAX_W, Math.max(MIN_W, (BOX.width * em) / emSum)))
  const wSum = widths.reduce((a, b) => a + b, 0) || 1
  widths = widths.map((w) => Number(((w * BOX.width) / wSum).toFixed(3)))
  const drift = Number((BOX.width - widths.reduce((a, b) => a + b, 0)).toFixed(3))
  if (widths.length) widths[widths.length - 1] = Number((widths[widths.length - 1] + drift).toFixed(3))

  const head = cols.map((c) => ({
    text: c,
    options: { bold: true, color: pal.bg, fill: { color: pal.accent }, fontSize: 18 },
  }))
  const body = rows.map((r, ri) => {
    const cells = []
    for (let ci = 0; ci < cols.length; ci++) {
      cells.push({
        text: r[ci] == null ? '' : String(r[ci]),
        options: { color: pal.body, fontSize: 18, fill: { color: ri % 2 ? pal.panel : pal.bg } },
      })
    }
    return cells
  })

  const ROW_H_REAL = 0.525
  const tableH = Math.min(BOX.bodyH, ROW_H_REAL * (rows.length + 1))
  // 行数少时垂直居中，避免内容集中在上半页、下半页大片空白
  const tableY = BOX.bodyY + Math.max(0, (BOX.bodyH - tableH) / 2)
  s.addTable([head].concat(body), {
    x: BOX.left, y: tableY, w: BOX.width, h: tableH,
    colW: widths,
    rowH: ROW_H_REAL,
    fontFace: FONT,
    border: { type: 'solid', pt: 1, color: pal.tableLine || pal.line },
    valign: 'middle',
    fit: 'shrink',
    margin: 8,
    autoPage: false,
  })
  // 055：表格页脚注（如示意数据图与「未核实」项的口径说明），放表下方且不压页脚
  if (sl.footnote) {
    const room = BOX.bodyBottom - (tableY + tableH) - 0.08
    if (room >= 0.35) {
      s.addText(sl.footnote, {
        x: BOX.left, y: tableY + tableH + 0.12, w: BOX.width, h: Math.min(0.6, room),
        fontSize: 18, color: pal.body, fontFace: FONT, margin: 0, valign: 'top', fit: 'shrink',
      })
    }
  }
  addFooter(s, pal, pageNo, total)
}

function buildChart(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.bg }
  addHeading(pptx, s, pal, sl.title)
  const labels = (sl.labels || []).slice(0, 8)
  const values = (sl.values || []).slice(0, 8)
  const rawKind = String(sl.chart || 'bar')
  const kind = ['bar', 'line', 'pie', 'doughnut', 'area'].indexOf(rawKind) >= 0 ? rawKind : 'bar'
  const type = pptx.ChartType[kind] || pptx.ChartType.bar

  const rawSeries = String(sl.seriesName || '').trim()
  const seriesName = rawSeries || '数值'
  const unit = String(sl.unit || '').trim()
  // 第103轮（§8）：长单位拆分——刻度/数据标签只保留短单位（如「分」），括号内的说明（如「满分100」）移到数据来源行/图注
  const splitUnit = (() => {
    const m = unit.match(/^([^（(]+?)\s*[（(]([^）)]+)[）)]\s*$/)
    if (m) return { short: m[1].trim(), note: m[2].trim() }
    if (unit.length > 8) return { short: unit.slice(0, 4), note: unit }
    return { short: unit, note: '' }
  })()
  const shortUnit = splitUnit.short
  const unitNote = splitUnit.note
  const source = String(sl.source || '').trim()
  const isPie = kind === 'pie' || kind === 'doughnut'
  // 图表内置标题：优先系列名；没有系列名时退化为页标题（单位放在轴标题与下方指标行，避免标题括号套括号）
  const chartTitle = rawSeries || String(sl.title || '').trim()
  /* 图表高度给下方「指标 / 数据来源」两行留出独立空间：
   * 原先图表占满版心（h = bodyH-0.1），而单位/来源用 10~11pt 叠在图表底部，
   * 回读校验会判 deck-font（<18pt）与 deck-overlap（文本框 100% 压在图表上）。
   * 现改为：图表高度收至略低于版心，两行说明移到图表下方、字号 18pt、互不相交。 */
  const CHART_H = Math.max(2.6, BOX.bodyH - 0.95)
  const chartOpts = {
    x: BOX.left, y: BOX.bodyY, w: BOX.width, h: CHART_H,
    // 单系列图表用单色，避免 pptxgenjs 给每个数据点建 dPt 把图例变成「每个类别一项」
    chartColors: isPie ? [pal.accent, pal.accent2, pal.muted, pal.tableLine || pal.line] : [pal.accent],
    showTitle: Boolean(chartTitle),
    title: chartTitle || '图表',
    titleFontFace: FONT,
    titleFontSize: 16,
    titleColor: pal.title,
    titleBold: true,
    titleAlign: 'left',
    // 单系列图表内置标题已写明指标，不再额外画图例（避免与标题/数据来源行争抢底部空间）
    showLegend: false,
    showValue: !isPie,
    showPercent: isPie,
    dataLabelFontFace: FONT,
    dataLabelFontSize: 12,
    dataLabelColor: isPie ? pal.title : pal.body,
    // 数据标签只带短单位（如 20分），不再每个刻度/标签都重复「（满分100）」
    dataLabelFormatCode: isPie ? undefined : (shortUnit ? '0"' + shortUnit + '"' : '0'),
    catAxisLabelColor: pal.body,
    valAxisLabelColor: pal.body,
    catAxisLabelFontFace: FONT,
    valAxisLabelFontFace: FONT,
    catAxisLabelFontSize: 12,
    valAxisLabelFontSize: 12,
    // 数值轴刻度只显示纯数字（0/20/…/100），彻底消除长后缀导致的刻度重叠
    valAxisLabelFormatCode: isPie ? undefined : '0',
    // 折线/面积图类别较多时抽稀刻度标签（每 2 个显示 1 个），防止横向标签互相重叠
    catAxisLabelFrequency: (!isPie && kind !== 'bar' && labels.length > 6) ? 2 : 1,
    // 指标只在图表内置标题出现一次；轴标题只保留短单位，长说明放数据来源行/图注
    showValAxisTitle: Boolean(shortUnit) && !isPie,
    valAxisTitle: shortUnit ? '单位：' + shortUnit : '',
    valAxisTitleFontFace: FONT,
    valAxisTitleFontSize: 12,
    valAxisTitleColor: pal.body,
    barDir: kind === 'bar' ? 'bar' : undefined,
    barGrouping: kind === 'bar' ? 'clustered' : undefined,
  }
  // 条形图基线从 0 起，避免截断坐标轴夸大组间差异
  if (kind === 'bar' && values.length && values.every((v) => Number(v) >= 0)) chartOpts.valAxisMinVal = 0
  s.addChart(type, [{ name: seriesName, labels, values }], chartOpts)
  // 数据来源行 + 单位说明（如「满分100」）合并为一条脚注，放在图表下方独立区域，不压页脚
  const footParts = []
  if (source) footParts.push('数据来源：' + source)
  if (isPie && unit) footParts.push('单位：' + unit)
  else if (unitNote) footParts.push('单位说明：' + unitNote)
  const footText = footParts.join(' · ')
  const sourceY = BOX.bodyY + CHART_H + 0.12
  if (footText) {
    s.addText(footText, {
      x: BOX.left, y: sourceY, w: BOX.width, h: 0.3,
      fontSize: 18, color: pal.body, fontFace: FONT, margin: 0, align: 'left',
    })
  }
  addFooter(s, pal, pageNo, total)
}

function buildQuote(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.panel }
  s.addShape(pptx.ShapeType.rect, {
    x: BOX.left, y: 2.5, w: 0.09, h: 1.6,
    fill: { color: pal.accent2 }, line: { type: 'none' },
  })
  s.addText(sl.text || sl.title || ' ', {
    x: BOX.left + 0.4, y: 2.45, w: BOX.width - 0.6, h: 1.7,
    fontSize: 32, italic: true, color: pal.title, fontFace: FONT, margin: 0, valign: 'middle', fit: 'shrink',
  })
  if (sl.by) {
    s.addText('— ' + sl.by, {
      x: BOX.left + 0.4, y: 4.2, w: BOX.width - 0.6, h: 0.5,
      fontSize: 18, color: pal.muted, fontFace: FONT, margin: 0, valign: 'middle',
    })
  }
  addFooter(s, pal, pageNo, total)
}

function buildEnd(pptx, s, sl, pal, pageNo, total) {
  s.background = { color: pal.bg }
  s.addShape(pptx.ShapeType.rect, {
    x: BOX.left, y: 3.05, w: 0.78, h: 0.055,
    fill: { color: pal.accent }, line: { type: 'none' },
  })
  s.addText(sl.title || '谢谢观看', {
    x: BOX.left, y: 3.25, w: BOX.width, h: 1.2,
    fontSize: 40, bold: true, color: pal.title, fontFace: FONT, margin: 0, valign: 'middle', fit: 'shrink',
  })
  if (sl.subtitle) {
    s.addText(sl.subtitle, {
      x: BOX.left, y: 4.5, w: BOX.width, h: 0.7,
      fontSize: 18, color: pal.muted, fontFace: FONT, margin: 0, valign: 'top', fit: 'shrink',
    })
  }
  addFooter(s, pal, pageNo, total)
}

const BUILDERS = {
  cover: buildCover,
  toc: buildBullets,
  section: buildSection,
  bullets: buildBullets,
  table: buildTable,
  chart: buildChart,
  quote: buildQuote,
  end: buildEnd,
}

/**
 * 把装饰层的实心半透明块在 XML 层改成径向渐变（中心 alpha 保留，边缘 alpha=0）。
 * 失败不抛错：渐变只是观感优化，退化回实心块也能用。
 */
async function softenDeco(api, buf) {
  const JSZip = api.JSZip
  let zip
  try {
    zip = await JSZip.loadAsync(buf)
  } catch {
    return buf
  }
  const names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
  let touched = 0
  for (const n of names) {
    let xml
    try {
      xml = await zip.file(n).async('string')
    } catch {
      continue
    }
    const next = xml.replace(/<p:sp>[\s\S]*?<\/p:sp>/g, (sp) => {
      if (sp.indexOf('name="' + DECO_PREFIX) < 0) return sp
      const lnAt = sp.indexOf('<a:ln')
      const head = lnAt >= 0 ? sp.slice(0, lnAt) : sp
      const tail = lnAt >= 0 ? sp.slice(lnAt) : ''
      const FILL = /<a:solidFill><a:srgbClr val="([0-9A-Fa-f]{6})"(?:><a:alpha val="(\d+)"\/><\/a:srgbClr>|\/>)<\/a:solidFill>/
      if (!FILL.test(head)) return sp
      const rep = head.replace(FILL, (m, hex, alpha) => {
        const mid = alpha == null ? 100000 : Number(alpha)
        return '<a:gradFill rotWithShape="1"><a:gsLst>'
          + '<a:gs pos="0"><a:srgbClr val="' + hex + '"><a:alpha val="' + mid + '"/></a:srgbClr></a:gs>'
          + '<a:gs pos="90000"><a:srgbClr val="' + hex + '"><a:alpha val="' + Math.round(mid * 0.25) + '"/></a:srgbClr></a:gs>'
          + '<a:gs pos="100000"><a:srgbClr val="' + hex + '"><a:alpha val="0"/></a:srgbClr></a:gs>'
          + '</a:gsLst><a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill>'
      })
      touched++
      return rep + tail
    })
    if (next !== xml) zip.file(n, next)
  }
  if (!touched) return buf
  try {
    return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  } catch {
    return buf
  }
}

/**
 * 渲染 pptx。返回 { buf, spec }。
 */
async function buildDeck(rawSpec, opts) {
  const api = getApi()
  const Gen = api.Gen
  const spec = normalizeSpec(rawSpec)
  if (!spec.slides.length) throw new Error('empty-deck')
  const o = opts && typeof opts === 'object' ? opts : {}
  const pal = PALETTES[spec.palette] || PALETTES.dark

  const pptx = new Gen()
  pptx.defineLayout({ name: 'SB16x9', width: STAGE.w, height: STAGE.h })
  pptx.layout = 'SB16x9'
  pptx.author = spec.author
  pptx.company = '学习通学伴'
  pptx.title = spec.title
  pptx.subject = o.subject || '学习专家 · 演示文稿'

  const total = spec.slides.length
  const DECO_VARIANT = { cover: 'cover', section: 'section', quote: 'quote', end: 'end' }
  spec.slides.forEach((sl, i) => {
    const s = pptx.addSlide()
    decorate(pptx, s, pal, DECO_VARIANT[sl.type] || 'content')
    const build = BUILDERS[sl.type] || buildBullets
    build(pptx, s, sl, pal, i + 1, total)
    if (sl.note) s.addNotes(sl.note)
  })

  const raw = await pptx.write({ outputType: 'nodebuffer' })
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  let softened = await softenDeco(api, buf)
  // 第103轮（§8）：AI 生成声明统一由「AI Label Footer」独占左下角（页脚区只保留页码）；
  // 导出链路再次调用 labelPptx 时会检测到已存在而跳过，不会重复注入。
  try {
    const aiLabel = require('./ai-label')
    if (aiLabel && typeof aiLabel.labelPptx === 'function') {
      softened = await aiLabel.labelPptx(softened, { title: spec.title, module: 'slides' }, { slideWidth: STAGE.w, slideHeight: STAGE.h })
    }
  } catch {}
  return { buf: softened, spec }
}

/* ───────────────────────── 回读（真实几何） ───────────────────────── */

const EMU = 914400
function inch(emu) {
  return Number(emu) / EMU
}

function attrPair(body, tag, a, b) {
  const el = body.match(new RegExp('<' + tag + '\\s[^>]*/>'))
  if (!el) return null
  const va = el[0].match(new RegExp('\\b' + a + '="(-?\\d+)"'))
  const vb = el[0].match(new RegExp('\\b' + b + '="(-?\\d+)"'))
  if (!va || !vb) return null
  const o = {}
  o[a] = va[1]
  o[b] = vb[1]
  return o
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

async function readDeck(buf) {
  const api = getApi()
  const JSZip = api.JSZip
  const zip = await JSZip.loadAsync(buf)
  const presFile = zip.file('ppt/presentation.xml')
  if (!presFile) throw new Error('read-broken: 没有 presentation.xml')
  const pres = await presFile.async('string')
  const sz = pres.match(/<p:sldSz cx="(\d+)" cy="(\d+)"/)
  const stage = sz ? { w: inch(sz[1]), h: inch(sz[2]) } : null

  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/(\d+)/)[1], 10) - parseInt(b.match(/(\d+)/)[1], 10))
  const noteNames = Object.keys(zip.files).filter((n) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(n))

  const slides = []
  for (const n of slideNames) {
    const xml = await zip.file(n).async('string')
    const tree = xml.slice(xml.indexOf('<p:spTree>'))
    const shapes = []
    const re = /<p:(sp|graphicFrame|pic)>[\s\S]*?<\/p:\1>/g
    let m
    while ((m = re.exec(tree))) {
      const body = m[0]
      const off = attrPair(body, 'a:off', 'x', 'y')
      const ext = attrPair(body, 'a:ext', 'cx', 'cy')
      const texts = []
      const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g
      let tm
      while ((tm = tRe.exec(body))) texts.push(xmlUnescape(tm[1]))
      const sizes = []
      const sRe = /sz="(\d+)"/g
      let sm
      while ((sm = sRe.exec(body))) sizes.push(Number(sm[1]) / 100)
      const fonts = []
      const fRe = /typeface="([^"]*)"/g
      let fm
      while ((fm = fRe.exec(body))) if (fonts.indexOf(fm[1]) < 0) fonts.push(fm[1])
      shapes.push({
        kind: m[1],
        name: (body.match(/name="([^"]*)"/) || [])[1] || '',
        x: off ? inch(off.x) : null,
        y: off ? inch(off.y) : null,
        w: ext ? inch(ext.cx) : null,
        h: ext ? inch(ext.cy) : null,
        texts,
        sizes,
        fonts,
      })
    }
    slides.push({ index: slides.length + 1, shapes })
  }

  const notes = []
  for (const n of noteNames) {
    const xml = await zip.file(n).async('string')
    const body = xml.slice(xml.indexOf('<p:spTree>'))
    const t = []
    const spRe = /<p:sp>[\s\S]*?<\/p:sp>/g
    let sp
    while ((sp = spRe.exec(body))) {
      // 排除页码占位符（pptxgenjs 给每页 notesSlide 自动带它）
      if (/<p:ph[^>]*type="sldNum"/.test(sp[0])) continue
      const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g
      let tm
      while ((tm = tRe.exec(sp[0]))) t.push(xmlUnescape(tm[1]))
    }
    notes.push({ name: n, text: t.join('').trim() })
  }

  return { stage, slides, notes, fileCount: Object.keys(zip.files).length }
}

/* ───────────────────────── 规格校验（渲染前） ───────────────────────── */

function specChecks(spec, opts) {
  const s = normalizeSpec(spec)
  const o = opts && typeof opts === 'object' ? opts : {}
  const out = []
  const add = (key, label, ok, detail) => out.push({
    key, label, ok: Boolean(ok), detail: String(detail === undefined || detail === null ? '' : detail),
  })

  const wantPages = Number(o.pages) > 0 ? Number(o.pages) : 0
  add('spec-pages', wantPages ? '页数与要求一致（' + wantPages + ' 页）' : '至少 3 页',
    wantPages ? s.slides.length === wantPages : s.slides.length >= 3,
    '实际 ' + s.slides.length + ' 页')

  const bad = []
  s.slides.forEach((sl, i) => {
    const n = i + 1
    if (sl.type === 'cover' && !nonEmpty(sl.title)) bad.push('第' + n + '页封面缺 title')
    if (sl.type === 'toc' && (!nonEmpty(sl.title) || sl.items.length < 3)) bad.push('第' + n + '页目录缺 title 或条目不足 3 条')
    if (sl.type === 'section' && !nonEmpty(sl.title)) bad.push('第' + n + '页过渡页缺 title')
    if (sl.type === 'bullets' && (!nonEmpty(sl.title) || sl.items.length < 2)) bad.push('第' + n + '页要点页缺 title 或要点不足 2 条')
    if (sl.type === 'table' && (!nonEmpty(sl.title) || !(sl.columns && sl.columns.length) || !(sl.rows && sl.rows.length))) bad.push('第' + n + '页表格页缺 columns 或 rows')
    if (sl.type === 'chart') {
      if (!nonEmpty(sl.title)) bad.push('第' + n + '页图表页缺 title')
      else if (!(sl.labels && sl.labels.length) || !(sl.values && sl.values.length)) bad.push('第' + n + '页图表缺 labels 或 values')
      else if (sl.labels.length !== sl.values.length) bad.push('第' + n + '页图表 labels 有 ' + sl.labels.length + ' 项但 values 有 ' + sl.values.length + ' 项')
    }
    if (sl.type === 'quote' && !nonEmpty(sl.text) && !nonEmpty(sl.title)) bad.push('第' + n + '页引用页没有引文')
    if (sl.type === 'end' && !nonEmpty(sl.title)) bad.push('第' + n + '页结束页缺 title')
  })
  add('spec-schema', '每页字段齐全（缺失会被渲染成半张空页）', bad.length === 0,
    bad.length ? bad.slice(0, 4).join('；') : '共 ' + s.slides.length + ' 页字段齐全')

  const thin = []
  s.slides.forEach((sl, i) => {
    const n = i + 1
    const bodyChars = (sl.items || []).join('').length
    if (sl.type === 'bullets' && bodyChars < 30) thin.push('第' + n + '页要点仅 ' + bodyChars + ' 字')
    if (sl.type === 'table') {
      const cells = (sl.rows || []).length * (sl.columns || []).length
      if (cells < 4) thin.push('第' + n + '页表格仅 ' + cells + ' 格')
    }
  })
  add('spec-density', '每页正文有实质内容（不是只挂个标题）', thin.length === 0,
    thin.length ? thin.slice(0, 4).join('；') : '共 ' + s.slides.length + ' 页内容充实')

  const noNote = []
  s.slides.forEach((sl, i) => { if (!nonEmpty(sl.note)) noNote.push('第' + (i + 1) + '页') })
  add('spec-notes', '每页都写了讲稿', noNote.length === 0,
    noNote.length ? noNote.join('、') + ' 没有讲稿' : '共 ' + s.slides.length + ' 页都有讲稿')

  const longOnes = []
  s.slides.forEach((sl, i) => {
    sl.items.forEach((t) => {
      if (t.length > MAX_BULLET_STORED) {
        longOnes.push('第' + (i + 1) + '页「' + t.slice(0, 12) + '…」' + t.length + ' 字')
      }
    })
  })
  add('spec-bullet-len', '单条要点不超过 ' + MAX_BULLET_STORED + ' 字', longOnes.length === 0,
    longOnes.length ? longOnes.slice(0, 3).join('；') : '零处超长')

  const tooMany = []
  s.slides.forEach((sl, i) => {
    if (sl.items.length > MAX_BULLETS) tooMany.push('第' + (i + 1) + '页有 ' + sl.items.length + ' 条要点（最多 ' + MAX_BULLETS + ' 条）')
  })
  add('spec-bullet-count', '每页要点不超过 ' + MAX_BULLETS + ' 条', tooMany.length === 0,
    tooMany.length ? tooMany.slice(0, 3).join('；') + '，超出的不会出现在文件里' : '零处超量')

  const chartBig = []
  s.slides.forEach((sl, i) => {
    const labels = Array.isArray(sl.labels) ? sl.labels : []
    if (sl.type === 'chart' && labels.length > 8) {
      chartBig.push('第' + (i + 1) + '页图表有 ' + labels.length + ' 项（最多 8 项）')
    }
  })
  add('spec-chart-size', '图表数据不超过 8 项', chartBig.length === 0,
    chartBig.length ? chartBig.slice(0, 3).join('；') + '，超出的不会画出来' : '零处超量')

  const chartNoCtx = []
  s.slides.forEach((sl, i) => {
    if (sl.type !== 'chart') return
    const miss = []
    if (!String(sl.seriesName || '').trim()) miss.push('系列名')
    if (!String(sl.unit || '').trim()) miss.push('单位')
    if (!String(sl.source || '').trim()) miss.push('数据来源')
    if (miss.length) chartNoCtx.push('第' + (i + 1) + '页图表缺 ' + miss.join('/'))
  })
  add('spec-chart-context', '图表交代系列名 / 单位 / 数据来源', chartNoCtx.length === 0,
    chartNoCtx.length
      ? chartNoCtx.slice(0, 3).join('；') + '（没有单位与来源的数字无法解读）'
      : '全部图表已交代')

  const srgb = (v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  const lum = (hex) => {
    const h = String(hex || '').replace('#', '')
    const r = parseInt(h.slice(0, 2), 16)
    const g = parseInt(h.slice(2, 4), 16)
    const b = parseInt(h.slice(4, 6), 16)
    return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b)
  }
  const ratio = (a, b) => {
    const hi = Math.max(a, b)
    const lo = Math.min(a, b)
    return (hi + 0.05) / (lo + 0.05)
  }
  const palNow = PALETTES[s.palette] || PALETTES.dark
  const borderHex = palNow.tableLine || palNow.line
  const bLum = lum(borderHex)
  const rOnBg = ratio(bLum, lum(palNow.bg))
  const rOnPanel = ratio(bLum, lum(palNow.panel))
  const minR = Math.min(rOnBg, rOnPanel)
  const hasTable = s.slides.some((sl) => sl.type === 'table')
  add('spec-table-border', '表格边框对比度 ≥3:1（能看见网格）',
    !hasTable || minR >= 3.0,
    hasTable
      ? '#' + borderHex + ' 对底 #' + palNow.bg + '=' + rOnBg.toFixed(2) + ':1、对斑马 #' + palNow.panel + '=' + rOnPanel.toFixed(2) + ':1'
        + (minR >= 3.0 ? ' ✅' : '（低于 WCAG 非文本 3:1，投影上看不出网格）')
      : '本稿无表格')

  const tableBig = []
  s.slides.forEach((sl, i) => {
    if (sl.type !== 'table') return
    const cols = Array.isArray(sl.columns) ? sl.columns.length : 0
    const rows = Array.isArray(sl.rows) ? sl.rows.length : 0
    if (cols > 5 || rows > 8) tableBig.push('第' + (i + 1) + '页表格 ' + cols + ' 列×' + rows + ' 行')
  })
  add('spec-table-size', '表格不超过 5 列 × 8 行', tableBig.length === 0,
    tableBig.length
      ? tableBig.slice(0, 3).join('；') + '，超出的行列不会出现在文件里（请拆成两页）'
      : '零处超量')

  const longTitle = []
  s.slides.forEach((sl, i) => {
    if (sl.type === 'quote') return
    const t = sl.title || sl.text || ''
    if (t.length > 26) longTitle.push('第' + (i + 1) + '页标题 ' + t.length + ' 字（建议 ≤26 字）')
  })
  add('spec-title-len', '标题不超过 26 字（超了会被自动缩字）', longTitle.length === 0,
    longTitle.length ? longTitle.slice(0, 3).join('；') : '零处超长')

  add('spec-degraded', '没有字段被静默降级', (s.warnings || []).length === 0,
    (s.warnings || []).length ? s.warnings.slice(0, 3).join('；') : '零处降级')

  const overflow = []
  s.slides.forEach((sl, i) => {
    if (sl.type !== 'bullets' && sl.type !== 'toc') return
    if (!sl.items.length) return
    const drawn = sl.items.slice(0, MAX_BULLETS)
    const est = estimateBodyLines(drawn, 18, BOX.width, BOX.bodyH)
    const extraLines = ((drawn.length - 1) * (10 / 72)) / ((18 * 1.35 * 1.15) / 72)
    const need = est.lines + extraLines
    if (need > est.maxLines) {
      overflow.push('第' + (i + 1) + '页约需 ' + Math.ceil(need) + ' 行，版面只放得下 ' + est.maxLines + ' 行')
    }
  })
  add('spec-capacity', '按版心估算正文放得下', overflow.length === 0,
    overflow.length ? overflow.slice(0, 3).join('；') : '所有要点页估算在 ' + Math.round(BOX.bodyH) + ' 英寸版心内')

  const flat = []
  const walk = (v) => {
    if (typeof v === 'string') flat.push(v)
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.keys(v).forEach((k) => walk(v[k]))
  }
  walk(s)
  const urls = flat.filter((t) => /https?:\/\/|!\[[^\]]*\]\(|\]\(http/i.test(t))
  add('spec-no-url', '没有任何外链或图片引用', urls.length === 0,
    urls.length ? '发现 ' + urls.length + ' 处：' + urls.slice(0, 2).map((t) => t.slice(0, 24)).join(' / ') : '零处')

  return out
}

/* ───────────────────────── 回读校验 ───────────────────────── */

function rectOf(sh) {
  if (sh.x == null || sh.y == null || sh.w == null || sh.h == null) return null
  return { x: sh.x, y: sh.y, w: sh.w, h: sh.h, r: sh.x + sh.w, b: sh.y + sh.h }
}

function isFooter(sh) {
  return sh.y != null && sh.y >= 6.85
}

function isDeco(sh) {
  return Boolean(sh && typeof sh.name === 'string' && sh.name.indexOf(DECO_PREFIX) === 0)
}

function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.r, b.r) - Math.max(a.x, b.x))
  const y = Math.max(0, Math.min(a.b, b.b) - Math.max(a.y, b.y))
  return x * y
}

function fmt(n) {
  return (Math.round(Number(n) * 100) / 100).toFixed(2)
}

function deckChecks(deck, spec) {
  const out = []
  const add = (key, label, ok, detail) => out.push({
    key, label, ok: Boolean(ok), detail: String(detail === undefined || detail === null ? '' : detail),
  })
  const d = deck && typeof deck === 'object' ? deck : {}
  const slides = Array.isArray(d.slides) ? d.slides : []
  const want = spec && Array.isArray(spec.slides) ? spec.slides.length : 0
  const noSlides = slides.length === 0

  add('deck-stage', '画布是标准 16:9 宽屏',
    Boolean(d.stage) && Math.abs(d.stage.w - 13.333) < 0.05 && Math.abs(d.stage.h - 7.5) < 0.05,
    d.stage ? '实测 ' + fmt(d.stage.w) + '×' + fmt(d.stage.h) + ' 英寸' : '没读到 sldSz')

  add('deck-slides', '页数与大纲一致', slides.length > 0 && (!want || slides.length === want),
    '实际 ' + slides.length + ' 页' + (want ? '，大纲 ' + want + ' 页' : ''))

  const outside = []
  for (const s of slides) {
    for (const sh of s.shapes) {
      const r = rectOf(sh)
      if (!r || !d.stage) continue
      if (r.x < -0.02 || r.y < -0.02 || r.r > d.stage.w + 0.02 || r.b > d.stage.h + 0.02) {
        outside.push('第' + s.index + '页「' + (sh.texts[0] || sh.name || sh.kind) + '」跑到 ' + fmt(r.r) + '×' + fmt(r.b) + ' 英寸')
      }
    }
  }
  add('deck-bounds', '所有元素都在一屏之内', outside.length === 0 && !noSlides,
    noSlides ? '一页都没读到，版式未验证'
      : outside.length
        ? outside.slice(0, 3).join('；') + (outside.length > 3 ? ' 等 ' + outside.length + ' 处' : '')
        : '共 ' + slides.length + ' 页全部在 ' + (d.stage ? fmt(d.stage.w) + '×' + fmt(d.stage.h) : '画布') + ' 内')

  const small = []
  for (const s of slides) {
    for (const sh of s.shapes) {
      if (isFooter(sh)) continue
      if (!sh.texts.length || !sh.sizes.length) continue
      const min = Math.min.apply(null, sh.sizes)
      if (min < MIN_BODY_FONT - 0.5) {
        small.push('第' + s.index + '页有 ' + min + 'pt 文字（「' + String(sh.texts[0] || '').slice(0, 12) + '」）')
      }
    }
  }
  add('deck-font', '正文字号不小于 ' + MIN_BODY_FONT + 'pt', small.length === 0 && !noSlides,
    noSlides ? '一页都没读到，字号未验证'
      : small.length ? small.slice(0, 3).join('；') : '所有正文 ≥ ' + MIN_BODY_FONT + 'pt（页脚 10pt 不计）')

  const noTitle = []
  for (const s of slides) {
    const heads = s.shapes.filter((sh) => !isFooter(sh) && sh.texts.length && sh.sizes.length)
    const max = heads.length ? Math.max.apply(null, heads.map((sh) => Math.max.apply(null, sh.sizes))) : 0
    if (max < MIN_TITLE_FONT - 0.5) noTitle.push('第' + s.index + '页最大字号只有 ' + max + 'pt')
  }
  add('deck-title', '每页都有 ≥' + MIN_TITLE_FONT + 'pt 的标题', noTitle.length === 0 && !noSlides,
    noSlides ? '一页都没读到，标题字号未验证'
      : noTitle.length ? noTitle.slice(0, 3).join('；') : '每页最大字号均 ≥ ' + MIN_TITLE_FONT + 'pt')

  const empty = []
  for (const s of slides) {
    const hasText = s.shapes.some((sh) => sh.texts.some((t) => String(t).trim()))
    if (!hasText) empty.push('第' + s.index + '页')
  }
  add('deck-not-empty', '没有空白页', empty.length === 0 && !noSlides,
    noSlides ? '一页都没读到，无法判断空白页'
      : empty.length ? empty.join('、') + ' 没有任何文字' : '每页都有文字')

  const clashes = []
  for (const s of slides) {
    const boxes = s.shapes
      .filter((sh) => !isFooter(sh) && !isDeco(sh) && sh.h != null && sh.w != null && sh.w > 0.4 && sh.h > 0.16)
      .map((sh) => ({ sh, r: rectOf(sh) }))
      .filter((x) => x.r)
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const ov = overlapArea(boxes[i].r, boxes[j].r)
        if (ov <= 0) continue
        const a = boxes[i].r
        const b = boxes[j].r
        const ratio = ov / Math.min(a.w * a.h, b.w * b.h)
        if (ratio >= 0.35) {
          clashes.push('第' + s.index + '页「' + String(boxes[i].sh.texts[0] || boxes[i].sh.name).slice(0, 10)
            + '」与「' + String(boxes[j].sh.texts[0] || boxes[j].sh.name).slice(0, 10) + '」重叠 ' + Math.round(ratio * 100) + '%')
        }
      }
    }
  }

  const decoClash = []
  for (const s of slides) {
    const ds = s.shapes.filter(isDeco).map((sh) => ({ sh, r: rectOf(sh) })).filter((x) => x.r)
    for (let i = 0; i < ds.length; i++) {
      for (let j = i + 1; j < ds.length; j++) {
        const a = ds[i].r
        const b = ds[j].r
        const ox = Math.min(a.r, b.r) - Math.max(a.x, b.x)
        const oy = Math.min(a.b, b.b) - Math.max(a.y, b.y)
        if (ox > 0.02 && oy > 0.02) {
          decoClash.push('第' + s.index + '页「' + ds[i].sh.name + '」与「' + ds[j].sh.name
            + '」重叠 ' + fmt(ox) + '×' + fmt(oy) + ' 英寸')
        }
      }
    }
  }
  const hasDeco = slides.some((s) => s.shapes.some(isDeco))
  add('deco-overlap', '装饰形状之间不互相重叠', decoClash.length === 0 && !noSlides && hasDeco,
    noSlides ? '一页都没读到，装饰重叠未验证'
      : !hasDeco ? '没有任何 deco- 形状，装饰层待验证（不该发生）'
        : decoClash.length ? decoClash.slice(0, 3).join('；') : '共 ' + slides.length + ' 页，装饰形状两两不相交')
  add('deck-overlap', '同页元素不互相压住', clashes.length === 0 && !noSlides,
    noSlides ? '一页都没读到，重叠未验证'
      : clashes.length ? clashes.slice(0, 3).join('；') : '共 ' + slides.length + ' 页未发现重叠')

  const noteCount = Array.isArray(d.notes) ? d.notes.filter((n) => n.text).length : 0
  add('deck-notes', '每页都带讲稿', noteCount >= slides.length && noteCount > 0,
    noteCount >= slides.length ? '共 ' + noteCount + ' 页讲稿' : '只有 ' + noteCount + '/' + slides.length + ' 页有讲稿')

  return out
}

module.exports = {
  STAGE,
  BOX,
  FONT,
  PALETTES,
  PALETTE_KEYS,
  SLIDE_TYPES,
  MIN_BODY_FONT,
  MIN_TITLE_FONT,
  MAX_BULLETS,
  MAX_BULLET_CHARS,
  MAX_BULLET_STORED,
  MAX_TITLE_CHARS,
  DECO_PREFIX,
  VENDOR_DIR,
  getApi,
  normalizeSpec,
  outlineOf,
  estimateBodyLines,
  specChecks,
  buildDeck,
  readDeck,
  deckChecks,
}
