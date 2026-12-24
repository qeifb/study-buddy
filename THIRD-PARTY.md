# 第三方依赖与数据来源

本项目自身代码以 MIT 协议发布（见 [LICENSE](LICENSE)）。
下列是随仓库分发、随安装包分发或在运行时按需下载的第三方代码与数据，各自遵循其原始许可。

---

## 一、随仓库 / 随应用分发

### Electron / Chromium（应用运行时）

- **来源**：[electron/electron](https://github.com/electron/electron)（当前 44.x，内含 Chromium、Node.js、V8）
- **许可**：Electron 为 MIT；Chromium 及其组件为 BSD 风格等多项开源许可，完整文本见 Electron / Chromium 官方仓库
- **说明**：为控制安装包体积，安装包中移除了 `LICENSES.chromium.html` 等许可全文文件；许可信息以本节及官方仓库为准

### extension/typr-lite.js

- **来源**：[photopea/Typr.js](https://github.com/photopea/Typr.js)
- **许可**：MIT
- **用途**：解析 TrueType 字体并取出字形轮廓路径（`glyphToPath`），用于学习通加密字体还原
- **说明**：为 `Typr.min.js` + `Typr.U.min.js` 的打包精简版，仅保留字体解析所需部分，便于扩展离线内联使用

### extension/md5-mini.js

- **来源**：[blueimp/JavaScript-MD5](https://github.com/blueimp/JavaScript-MD5) v2.19.0
- **许可**：MIT
- **用途**：计算字形轮廓字符串的 MD5，用于查询字体映射表

### extension/lib/html2canvas.min.js

- **来源**：[niklasvh/html2canvas](https://github.com/niklasvh/html2canvas)
- **许可**：MIT
- **用途**：网页助手的截图提问 / 整页长图

### extension/font-table.js

- **数据来源**：公开的字体字形映射表（<https://www.forestpolice.org/ttf/2.0/table.json>）
- **许可**：由社区整理并公开分发，本项目仅做格式转换（JSON → 可内联的 JS 字符串）
- **内容**：20902 条「字形轮廓 MD5（后 8 位）→ 汉字 Unicode 码位」映射，用于把学习通题面中的混淆字符确定性还原为真实汉字

### extension/cand-chars.js

- **本项目自制**：候选汉字表。仅当映射表未命中（字体版本变化等）时，作为字形相似度比对回退路径的候选字集

### app/vendor/pptx/pptxgen.cjs.js

- **来源**：[gitbrent/PptxGenJS](https://github.com/gitbrent/PptxGenJS)
- **许可**：MIT（许可文本见 `app/vendor/pptx/LICENSE-pptxgenjs.txt`）
- **用途**：生成真正的 .pptx 演示文稿

### app/vendor/pptx/jszip.js

- **来源**：[Stuk/jszip](https://github.com/Stuk/jszip)
- **许可**：MIT 或 GPLv3（双许可，任选其一；文本见 `app/vendor/pptx/LICENSE-jszip.txt`）
- **用途**：PPTX（OOXML 压缩包）写入与读取

### app/renderer/vendor/

| 文件 | 来源 | 许可 | 用途 |
|---|---|---|---|
| `d3.min.js`（v7.9.2） | [d3/d3](https://github.com/d3/d3) | ISC | markmap 渲染依赖 |
| `markmap-lib.js` / `markmap-view.js` | [markmap/markmap](https://github.com/markmap/markmap) | MIT | Markdown 转思维导图 |
| `MindElixirLite.js` / `MindElixirExport.js` / `MindElixirLite.css` | [SSShooter/mind-elixir-core](https://github.com/SSShooter/mind-elixir-core) | MIT | 知识导图画布与导出 |

### tools/vendor/knf（kaldi_native_fbank 1.23.1）

- **来源**：[csukuangfj/kaldi-native-fbank](https://github.com/csukuangfj/kaldi-native-fbank)
- **许可**：Apache-2.0（许可文本见 `tools/vendor/knf/kaldi_native_fbank-1.23.1.dist-info/licenses/LICENSE`）
- **用途**：SenseVoice 语音转写前端的 Fbank 特征提取，随工具脚本一起分发，不走 pip

### tools/vendor/sp（sentencepiece 0.2.3，仅开发环境）

- **来源**：[google/sentencepiece](https://github.com/google/sentencepiece)
- **许可**：Apache-2.0
- **用途**：模型文件解析 / 对照验证用的离线 wheel（**不在安装包内**，转写推理不依赖该库）

---

## 二、运行时按需下载（不随仓库 / 不随安装包分发）

以下组件在用户点击「配置系统环境」后下载到本机 `tools\` 目录，或由应用运行时自动获取：

### Python 与便携版 Python

- **来源**：系统 Python 3.14 或 [astral-sh/python-build-standalone](https://github.com/astral-sh/python-build-standalone)（从 npmmirror 下载）
- **许可**：Python Software Foundation License；python-build-standalone 遵循其仓库许可
- **用途**：创建转写虚拟环境 `tools\pyenv`

### onnxruntime / onnxruntime-directml / numpy / av

- **来源**：PyPI（清华镜像）
- **许可**：onnxruntime 为 MIT；numpy 为 BSD-3-Clause；av（PyAV）为 BSD-3-Clause
- **用途**：SenseVoice 推理（DirectML 显卡加速或 CPU）、特征运算、音频解码

### SenseVoice-Small 语音识别模型

- **来源**：FunAudioLLM / SenseVoice-Small（经 `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` 与 ModelScope `iic/SenseVoiceSmall` 双源下载）
- **许可**：遵循原模型仓库许可
- **用途**：语音转文字（中文 / 粤语 / 英语 / 日语 / 韩语）

### yt-dlp

- **来源**：[yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp) 单文件发布版
- **许可**：Unlicense
- **用途**：解析视频网址并下载课程视频

### FFmpeg / ffprobe

- **来源**：gyan.dev（release essentials）或 BtbN（win64 gpl）构建包
- **许可**：GPL / LGPL（取决于具体构建，见构建包内许可文件）
- **用途**：视频转码、音频提取、时长探测

### RapidOCR（可选本地 OCR 引擎）

- **来源**：PyPI / 官方发布
- **许可**：Apache-2.0（含 PaddleOCR 系模型，遵循原项目许可）
- **用途**：纯文本主模型下的画面文字提取（无画面语义理解）

---

## 关于字体解码方案的说明

学习通在章节测验页面内联一个 `@font-face`（字体名 `font-cxsecret`）子集字体，DOM 中的文字是「字形正确、码位错误」的乱码。扩展采用确定性还原：

```
glyphIndex = Typr.U.codeToGlyph(font, code)
path       = Typr.U.glyphToPath(font, glyphIndex)
hash       = md5(JSON.stringify(path)).slice(24)   // 取后 8 位
真实汉字   = fontTable[hash]
```

同一汉字的字形轮廓恒定，其 MD5 也恒定，因此固定映射表即可精确还原。若映射表未命中，会回退到 `cand-chars.js` + canvas 字形比对的近似路径。
