#!/usr/bin/env node
// T20 回归测试：settings:defaults 只回 {systemPrompt, model}；normalizeSettings 迁移历史默认提示词；
// 旧位置 settings.json 受控迁移（.from-legacy.bak + .migrated 标记）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = process.cwd()
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-t20-home-'))
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-t20-appdata-'))
fs.mkdirSync(path.join(home, 'data'), { recursive: true })
process.env.STUDY_BUDDY_HOME = home
process.env.APPDATA = appData

const results = []
const check = (name, ok, detail) => {
  results.push(Boolean(ok))
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const settings = require(path.join(ROOT, 'app/core/settings.js'))
const { registerSettingsIpc } = require(path.join(ROOT, 'app/ipc/settings.js'))

// 1) settings:defaults 只返回 systemPrompt + model
const handlers = new Map()
registerSettingsIpc({
  ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
  settings,
  onAutoStartChanged: () => {},
})
const defaults = handlers.get('settings:defaults')()
check('settings:defaults 只返回两个键', JSON.stringify(Object.keys(defaults).sort()) === JSON.stringify(['model', 'systemPrompt']), JSON.stringify(Object.keys(defaults)))
check('settings:defaults.systemPrompt 为 9 行新默认', defaults.systemPrompt === settings.DEFAULTS.systemPrompt && defaults.systemPrompt.split('\n').length === 9, `lines=${defaults.systemPrompt.split('\n').length}`)
check('settings:defaults 不含 apiKey/advModels 等', !('apiKey' in defaults) && !('advModels' in defaults) && !('closeAction' in defaults))

// 2) normalizeSettings：历史默认提示词（含 CRLF/空白）→ 新默认；用户改一个字不动；keyEnc 处理
check('LEGACY_SYSTEM_PROMPTS 有 3 条', Array.isArray(settings.LEGACY_SYSTEM_PROMPTS) && settings.LEGACY_SYSTEM_PROMPTS.length === 3)
const legacyWithCrlf = '\r\n  ' + settings.LEGACY_SYSTEM_PROMPTS[0].replace(/\n/g, '\r\n') + '  \r\n'
const n1 = settings.normalizeSettings({ systemPrompt: legacyWithCrlf })
check('历史默认（CRLF + 空白）迁移为新默认', n1.systemPrompt === settings.DEFAULTS.systemPrompt)
const custom = settings.LEGACY_SYSTEM_PROMPTS[0] + '（我改了一个字）'
const n2 = settings.normalizeSettings({ systemPrompt: custom })
check('用户改过一个字 → 保持不动', n2.systemPrompt === custom)
const n3 = settings.normalizeSettings({ systemPrompt: '' })
check('空 systemPrompt 保持为空（buildContext 回退默认）', n3.systemPrompt === '')
const n4 = settings.normalizeSettings({ keyEnc: true, apiKey: 'invalid-cipher' })
check('keyEnc 解密失败 → apiKey 空且无 keyEnc、不抛', n4.apiKey === '' && !('keyEnc' in n4))
const n5 = settings.normalizeSettings({ apiKey: 'sk-plain', keyEnc: false })
check('旧明文 apiKey 原样保留、无 keyEnc', n5.apiKey === 'sk-plain' && !('keyEnc' in n5))

// 3) 旧位置受控迁移：%APPDATA%/study-buddy/study-buddy/settings.json
const legacyDir = path.join(appData, 'study-buddy', 'study-buddy')
fs.mkdirSync(legacyDir, { recursive: true })
const legacyRawText = JSON.stringify(
  {
    apiKey: 'sk-legacy-plain',
    model: 'legacy-model',
    systemPrompt: settings.LEGACY_SYSTEM_PROMPTS[1],
    closeAction: 'tray',
  },
  null,
  2,
)
fs.writeFileSync(path.join(legacyDir, 'settings.json'), legacyRawText, 'utf8')

const loaded = settings.reload()
const settingsFile = path.join(home, 'data', 'settings.json')
check('旧位置迁移：新 settings.json 已写出', fs.existsSync(settingsFile))
check('旧位置迁移：备份 .from-legacy.bak 原文一致', fs.existsSync(settingsFile + '.from-legacy.bak') && fs.readFileSync(settingsFile + '.from-legacy.bak', 'utf8') === legacyRawText)
check('旧位置迁移：.migrated 标记已写出', fs.existsSync(settingsFile + '.migrated'))
check('旧位置迁移：字段与提示词已迁移', loaded.model === 'legacy-model' && loaded.apiKey === 'sk-legacy-plain' && loaded.systemPrompt === settings.DEFAULTS.systemPrompt, `model=${loaded.model}, promptIsNew=${loaded.systemPrompt === settings.DEFAULTS.systemPrompt}`)

// 已有 .migrated 后，即使新文件被删也不得再次迁移
fs.rmSync(settingsFile, { force: true })
const after = settings.reload()
check('已有 .migrated 后不再迁移（回退默认）', after.model === '' && after.apiKey === '' && after.systemPrompt === settings.DEFAULTS.systemPrompt, `model=${JSON.stringify(after.model)}`)

const failed = results.filter((x) => !x).length
console.log(`=== T20 test: ${results.length - failed} PASS / ${failed} FAIL ===`)
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
try { fs.rmSync(appData, { recursive: true, force: true }) } catch {}
process.exit(failed ? 1 : 0)
