#!/usr/bin/env node
// T07 回归测试：core/settings.js::setMany 必须跳过显式 undefined，且 apiKey 未传/为 undefined 时不得触碰磁盘旧值。
// 用法：node tools/test-t07-settings.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-t07-'))
fs.mkdirSync(path.join(home, 'data'), { recursive: true })
process.env.STUDY_BUDDY_HOME = home

const settingsFile = path.join(home, 'data', 'settings.json')
const readDisk = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'))

// 构造一个含 apiKey（旧明文数据 keyEnc:false）与嵌套 advModels 的 settings
const initial = {
  apiKey: 'sk-old-key-keep-me',
  keyEnc: false,
  baseUrl: 'https://old.example/v1',
  model: 'old-model',
  model2: 'old-model-2',
  model3: 'old-model-3',
  systemPrompt: 'old prompt',
  aiMode: 'online',
  advModels: {
    ll: { main: 'old-ll-main', b1: 'old-ll-b1', b2: 'old-ll-b2' },
    vision: { main: 'old-vs-main', b1: 'old-vs-b1', b2: 'old-vs-b2' },
  },
}
fs.writeFileSync(settingsFile, JSON.stringify(initial, null, 2), 'utf8')

const settings = require(path.resolve('app/core/settings.js'))
settings.reload()

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

// 1) 保存一个不含 apiKey 的 patch，同时夹带显式 undefined 的字段与嵌套 undefined
const patch = {
  baseUrl: 'https://new.example/v1',
  model: undefined,
  model2: undefined,
  systemPrompt: undefined,
  apiKey: undefined,
  advModels: { ll: { main: 'new-ll-main', b1: undefined, b2: undefined }, vision: { main: undefined } },
}
const returned = settings.setMany(patch)
const disk1 = readDisk()

check('patch 不含有效 apiKey → 磁盘 apiKey 保留', disk1.apiKey === 'sk-old-key-keep-me', `apiKey=${disk1.apiKey}`)
check('keyEnc 字段保留', disk1.keyEnc === false, `keyEnc=${disk1.keyEnc}`)
check('显式 undefined 的旧键未被抹掉', disk1.model === 'old-model' && disk1.model2 === 'old-model-2' && disk1.systemPrompt === 'old prompt', `model=${disk1.model}, model2=${disk1.model2}`)
check('正常有值字段照常写入', disk1.baseUrl === 'https://new.example/v1', `baseUrl=${disk1.baseUrl}`)
check('advModels 嵌套 undefined 不抹旧值', disk1.advModels.ll.main === 'new-ll-main' && disk1.advModels.ll.b1 === 'old-ll-b1' && disk1.advModels.ll.b2 === 'old-ll-b2' && disk1.advModels.vision.main === 'old-vs-main', JSON.stringify(disk1.advModels))
check('getAll() 返回的 apiKey 仍为旧值', returned.apiKey === 'sk-old-key-keep-me', `apiKey=${returned.apiKey}`)
check('JSON 落盘保留 apiKey 键（未被 JSON.stringify 丢掉）', Object.prototype.hasOwnProperty.call(disk1, 'apiKey'), 'has apiKey')

// 2) 再来一次完全不含 apiKey 键的 patch（模拟设置页只保存其它字段）
settings.setMany({ aiMode: 'offline', systemPrompt: undefined, model3: undefined })
const disk2 = readDisk()
check('二次保存（patch 无 apiKey 键）后 apiKey 仍在', disk2.apiKey === 'sk-old-key-keep-me', `apiKey=${disk2.apiKey}`)
check('二次保存后 keyEnc 仍在', disk2.keyEnc === false, `keyEnc=${disk2.keyEnc}`)
check('二次保存：有值字段写入、undefined 旧值保留', disk2.aiMode === 'offline' && disk2.model3 === 'old-model-3', `aiMode=${disk2.aiMode}, model3=${disk2.model3}`)

// 3) 显式传 apiKey: null / '' 才允许清空（保持既有语义）
settings.setMany({ apiKey: '' })
const disk3 = readDisk()
check('显式空串 apiKey 才清空', disk3.apiKey === '' && disk3.keyEnc === false, `apiKey=${JSON.stringify(disk3.apiKey)}, keyEnc=${disk3.keyEnc}`)

const failed = results.filter((r) => !r.ok)
console.log('')
console.log(`=== T07 test: ${results.length - failed.length} PASS / ${failed.length} FAIL ===`)
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
process.exit(failed.length ? 1 : 0)
