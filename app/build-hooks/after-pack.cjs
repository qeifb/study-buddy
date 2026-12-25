'use strict'

// 第105轮（v1.15.6）：打包后精简体积（目标安装包 <100MiB）。
// 只移除本应用运行时不使用的 Electron 附带文件，保留渲染、媒体解码、GPU(ANGLE D3D11) 与界面必需的组件：
//   - LICENSES.chromium.html / LICENSE.electron.txt：第三方许可文本，非运行必需
//   - dxcompiler.dll / dxil.dll：仅 WebGPU(Dawn D3D12) 着色器编译使用，本应用未启用 WebGPU
//   - vk_swiftshader.dll / vk_swiftshader_icd.json / vulkan-1.dll：Vulkan 软件渲染后端，默认走 ANGLE D3D11（WARP 兜底）
// 保留：d3dcompiler_47.dll、ffmpeg.dll、resources.pak、icudtl.dat、chrome_100_percent.pak、chrome_200_percent.pak、locales(zh-CN/en-US)、*.bin

const fs = require('node:fs')
const path = require('node:path')

const PRUNE = [
  'LICENSES.chromium.html',
  'LICENSE.electron.txt',
  'dxcompiler.dll',
  'dxil.dll',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
  // 200% 缩放用的额外位图资源；缺失时 Chromium 回退 100% 资源，不影响功能。
  // 第106轮：随包加入性能测试语音素材（约 0.3MB）后靠移除它把安装包继续压在 100MiB 内。
  'chrome_200_percent.pak',
]

exports.default = async function afterPack (context) {
  const dir = context.appOutDir
  let removed = 0
  let saved = 0
  for (const name of PRUNE) {
    const p = path.join(dir, name)
    try {
      const st = fs.statSync(p)
      if (!st.isFile()) continue
      fs.rmSync(p, { force: true })
      removed++
      saved += st.size
      console.log(`  [afterPack] 移除 ${name}（${(st.size / 1048576).toFixed(2)} MB）`)
    } catch (_) { /* 不存在或不可删则跳过 */ }
  }
  console.log(`  [afterPack] 共移除 ${removed} 个文件，原始体积减少 ${(saved / 1048576).toFixed(2)} MB`)
}
