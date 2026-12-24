'use strict'

// 产物格式适配性预检（生成前核实）：
// 输入专家定义 + 期望格式，输出 { ok, level:'ok'|'warn'|'block', format, reason, recommend }。
// 判定依据是「内容形态 → 格式」的适配分，而不是格式名本身。

const FORMAT_FIT = {
  // 讲述性内容：段落与清单为主
  prose: { html: 95, docx: 92, pptx: 62, xlsx: 18 },
  // 分页要点：每页一个要点，天然分块
  deck: { pptx: 95, html: 78, docx: 70, xlsx: 22 },
  // 证据表 / 数据表：行列结构明确
  table: { xlsx: 95, html: 80, docx: 68, pptx: 45 },
}

const EXPERT_SHAPE = {
  courseware: 'prose',
  research: 'prose',
  paper: 'prose',
  slides: 'deck',
}

const FORMAT_LABEL = {
  html: 'HTML 网页',
  pptx: 'PPTX 演示文稿',
  docx: 'Word 文档',
  xlsx: 'Excel 表格',
}

function labelOf(fmt) {
  return FORMAT_LABEL[fmt] || fmt
}

/**
 * 生成前格式预检。
 * @param {object} expert 专家定义（id / name / formats / defaultFormat）
 * @param {string} fmt 用户选择（空 → defaultFormat）
 * @param {object} values 表单值
 * @returns {{ok:boolean, level:'ok'|'warn'|'block', format:string, reason:string, recommend:object|null}}
 */
function preflightFormat(expert, fmt, values) {
  const ex = expert && typeof expert === 'object' ? expert : {}
  const supported = Array.isArray(ex.formats) && ex.formats.length ? ex.formats.slice() : ['html']
  const def = supported.indexOf(ex.defaultFormat) >= 0 ? ex.defaultFormat : supported[0]
  const want = String(fmt === undefined || fmt === null ? '' : fmt).trim().toLowerCase()
  const format = supported.indexOf(want) >= 0 ? want : def

  const shape = EXPERT_SHAPE[ex.id] || 'prose'
  const row = FORMAT_FIT[shape] || FORMAT_FIT.prose
  const score = Number(row[format] != null ? row[format] : 50)
  const expertName = ex.name || '本专家'
  const formatLabel = labelOf(format)

  // 推荐项：在该专家支持的格式里选适配分最高的
  let bestFmt = supported[0]
  let bestScore = -1
  for (const f of supported) {
    const s = Number(row[f] != null ? row[f] : 0)
    if (s > bestScore) {
      bestScore = s
      bestFmt = f
    }
  }
  const recommend = bestFmt !== format && bestScore > score
    ? { format: bestFmt, label: labelOf(bestFmt), why: '' }
    : null

  // 1) 请求格式不在支持列表 → 明确拒绝并说明（不再静默降级成默认格式，也不让 AI 白跑一趟）
  //    例如教学课件/学术研究/论文写作的正文链路只能产出 HTML / Word / Excel，选 PPTX 时直接引导去「演示文稿」页签
  if (want && supported.indexOf(want) < 0) {
    const supportedLabels = supported.map((f) => labelOf(f)).join(' / ')
    const extra = want === 'pptx'
      ? '要做 PPTX 演示文稿，请改用「演示文稿」页签生成 .pptx。'
      : '请改选上方支持的格式后再生成。'
    return {
      ok: false,
      level: 'block',
      format: def,
      reason: '「' + labelOf(want) + '」不在「' + expertName + '」支持的格式里（支持：' + supportedLabels + '）。' + extra,
      recommend: null,
    }
  }

  // 2) 严重不匹配（score < 30）→ block，附推荐方案
  if (score < 30) {
    if (recommend) {
      recommend.why = '「' + formatLabel + '」要求内容能落成行列结构，而「' + expertName + '」产出的是'
        + (shape === 'prose' ? '成段论述与清单' : '分页要点')
        + '，强行表格化会丢掉论点与上下文。建议改用「' + recommend.label + '」。'
    }
    return {
      ok: false,
      level: 'block',
      format,
      reason: '「' + formatLabel + '」与「' + expertName + '」的内容结构不匹配，生成出来会是一张没有论点的表格。',
      recommend,
    }
  }

  // 3) 一般偏差（score < 70）→ warn，可继续但先提示
  if (score < 70) {
    if (recommend) {
      recommend.why = '当前格式需要把内容重新组织成另一种结构，会损失一部分原有表达；换成「' + recommend.label + '」能保留完整内容。'
    }
    return {
      ok: true,
      level: 'warn',
      format,
      reason: '「' + formatLabel + '」不是「' + expertName + '」最贴合的形态，内容会被重新组织。',
      recommend,
    }
  }

  return { ok: true, level: 'ok', format, reason: '', recommend: null }
}

module.exports = { preflightFormat, FORMAT_FIT, EXPERT_SHAPE, FORMAT_LABEL }
