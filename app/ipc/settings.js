'use strict'

function registerSettingsIpc({ ipcMain, settings, onAutoStartChanged }) {
  // T20：settings:defaults 只返回 { systemPrompt, model }（契约面，不暴露完整 DEFAULTS）
  ipcMain.handle('settings:defaults', () => {
    if (typeof settings.getDefaultChat === 'function') return settings.getDefaultChat()
    const d = settings.getDefaults ? settings.getDefaults() || {} : {}
    return { systemPrompt: d.systemPrompt || '', model: d.model || '' }
  })
  ipcMain.handle('settings:get', () => settings.getAll())
  const save = (_event, patch) => {
    const p = patch && typeof patch === 'object' ? patch : {}
    // 第103轮：单模型形态——修改模型/槽位时用同一校验函数做最终防线；仅改其它设置不阻断旧配置
    const modelKeys = ['model', 'model2', 'model3']
    const touchesModel = modelKeys.some((k) => Object.prototype.hasOwnProperty.call(p, k))
    if (touchesModel) {
      try {
        const req = require('../core/model-requirements')
        const cur = typeof settings.getAll === 'function' ? settings.getAll() || {} : {}
        const next = { ...cur, ...p }
        const v = req.validateModelConfig(next)
        if (!v.ok) {
          return { ok: false, error: 'model-config-invalid', message: v.errors[0] ? v.errors[0].message : '模型配置不完整', errors: v.errors }
        }
      } catch (e) {
        // 校验模块异常时不静默放行
        return { ok: false, error: 'model-config-check-failed', message: '模型配置校验失败：' + String((e && e.message) || e), errors: [] }
      }
    }
    const updated = settings.setMany(patch)
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'autoStartEnabled') && typeof onAutoStartChanged === 'function') {
      try { onAutoStartChanged() } catch {}
    }
    return updated
  }
  ipcMain.handle('settings:set', save)
  // 013 §2.2 兼容别名：load/save 与 get/set 同语义
  ipcMain.handle('settings:load', () => settings.getAll())
  ipcMain.handle('settings:save', save)
}

module.exports = { registerSettingsIpc }
