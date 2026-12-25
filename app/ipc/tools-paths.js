'use strict'

// 转写/性能/网址转写共用的运行时工具路径解析。
// 不改 core/paths.js（非本会话文件）；按数据根推导 tools 目录，保持与原版 TOOLS_DIR 语义一致。
const fs = require('node:fs')
const path = require('node:path')
const paths = require('../core/paths')

function hasTools(dir) {
  try {
    return fs.existsSync(path.join(dir, 'transcribe.py')) || fs.existsSync(path.join(dir, 'pyenv'))
  } catch {
    return false
  }
}

function getToolsDir(override) {
  if (typeof override === 'string' && override.trim()) return path.resolve(override.trim())
  const envOverride = String(process.env.STUDY_BUDDY_TOOLS_DIR || '').trim()
  if (envOverride) return path.resolve(envOverride)
  const rootTools = path.join(paths.getRoot(), 'tools')
  // 打包安装版：引擎/转写环境/模型等大体积组件不随包分发，统一安装到用户可写数据目录 %LOCALAPPDATA%/study-buddy/tools；
  // 内置脚本与 vendor/knf 在配置系统环境时从 resources/tools 复制过去
  let packaged = false
  try { packaged = !!(process.versions && process.versions.electron && !process.defaultApp) } catch {}
  if (packaged) {
    try { fs.mkdirSync(rootTools, { recursive: true }) } catch {}
    return rootTools
  }
  if (hasTools(rootTools)) return rootTools
  // 隔离数据根（STUDY_BUDDY_HOME）下仍复用应用旁的开发态 tools；打包态再回落到 resources/tools
  const appSibling = path.join(path.dirname(paths.APP_DIR), 'tools')
  if (hasTools(appSibling)) return appSibling
  const resTools = path.join(process.resourcesPath || '', 'tools')
  if (hasTools(resTools)) return resTools
  return rootTools
}

// SenseVoice 模型目录判据：tokens.txt + am.mvn + 任一 onnx（缺一不可）
function isSenseVoiceDir(dir) {
  try {
    if (!fs.existsSync(path.join(dir, 'tokens.txt'))) return false
    if (!fs.existsSync(path.join(dir, 'am.mvn'))) return false
    return fs.existsSync(path.join(dir, 'model.int8.onnx'))
      || fs.existsSync(path.join(dir, 'model.fp32.onnx'))
      || fs.existsSync(path.join(dir, 'model.onnx'))
  } catch {
    return false
  }
}

function pickModelDir(toolsDir) {
  const modelsDir = path.join(getToolsDir(toolsDir), 'models')
  const prefer = path.join(modelsDir, 'sensevoice-small')
  if (isSenseVoiceDir(prefer)) return prefer
  try {
    const names = fs.readdirSync(modelsDir, { withFileTypes: true })
      .filter((it) => it.isDirectory())
      .map((it) => it.name)
      .sort()
    for (const n of names) {
      const dir = path.join(modelsDir, n)
      if (isSenseVoiceDir(dir)) return dir
    }
  } catch {}
  return prefer
}

// 第106轮：性能测试语音素材按体积从大到小找（安装包内置体积更小的 .ogg；开发机可能是 .wav / .flac）
const PERF_SPEECH_NAMES = ['perf-speech-120s.wav', 'perf-speech-120s.flac', 'perf-speech-120s.ogg']

function pickPerfSpeech(toolsDir) {
  const tools = getToolsDir(toolsDir)
  for (const n of PERF_SPEECH_NAMES) {
    const p = path.join(tools, n)
    try { if (fs.existsSync(p)) return p } catch {}
  }
  return path.join(tools, 'perf-speech-120s.ogg')
}

function transcribePaths(toolsDir) {
  const tools = getToolsDir(toolsDir)
  const pyenv = path.join(tools, 'pyenv')
  const modelDir = pickModelDir(tools)
  return {
    tools,
    pyenv,
    py: path.join(pyenv, 'Scripts', 'python.exe'),
    script: path.join(tools, 'transcribe.py'),
    setup: path.join(tools, 'setup-transcribe.ps1'),
    downloadScript: path.join(tools, 'download-model.py'),
    perfBench: path.join(tools, 'perf-bench.py'),
    perfSpeech: pickPerfSpeech(tools),
    modelDir,
  }
}

module.exports = {
  getToolsDir,
  isSenseVoiceDir,
  pickModelDir,
  pickPerfSpeech,
  PERF_SPEECH_NAMES,
  transcribePaths,
}
