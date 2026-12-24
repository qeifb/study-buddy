'use strict'

// 模型上下文容量探测（与原版 core/model-capacity.js 行为对齐）
// 实际实现统一收敛在 core/providers.js（四级来源：百炼原生 model_info → /models/{id} →
// OpenRouter /models → 内置模型名表），这里提供原版同名入口，避免重复维护探测逻辑与缓存。
// 导出面与原版一致：probeModelCapacity / defaultCompressAt。

const providers = require('./providers')

/**
 * 查某个模型的上下文上限（与 providers.probeModelCapacity 完全一致，共享同进程缓存）。
 * @returns {Promise<{ok:boolean, contextWindow:number, maxInput:number, maxOutput:number, source:string, error?:string}>}
 */
async function probeModelCapacity(payload, deps) {
  return providers.probeModelCapacity(payload, deps)
}

/**
 * 给「触发压缩百分比」找默认值：上下文越大，压缩点越靠后。
 */
function defaultCompressAt(maxInput) {
  return providers.defaultCompressAt(maxInput)
}

module.exports = { probeModelCapacity, defaultCompressAt }
