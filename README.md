# 学伴答疑（StudyBuddy）

> 网课助手 / 学习助手：把网课视频转成逐句文字稿，再让 AI 基于你的课程记录答疑、讲题、生成复习资料；配合浏览器扩展，还能直接对当前网页提问。

学伴答疑是一个 Windows 桌面应用（Electron）+ 配套浏览器扩展（Manifest V3）。课程的下载、转写、记录与检索都在本机完成；只有在你主动向 AI 提问或生成资料时，才会把相关片段发送给你自己配置的模型服务商（云端 API 或本机上的本地模型）。

- **当前版本**：v1.17.2
- **适用系统**：Windows 10 / 11（x64）
- **许可协议**：[MIT](LICENSE)（第三方组件与数据来源见 [THIRD-PARTY.md](THIRD-PARTY.md)）

[![version](https://img.shields.io/badge/version-1.17.2-blue.svg)](https://github.com/qeifb/study-buddy/releases)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011%20x64-0078D6.svg)](#下载安装)
[![electron](https://img.shields.io/badge/Electron-44-47848F.svg)](https://www.electronjs.org/)
[![extension](https://img.shields.io/badge/Chrome%20%E6%89%A9%E5%B1%95-Manifest%20V3-4285F4.svg)](#浏览器扩展网页助手)

![学伴答疑主界面](docs/images/01-home-dark.png)

## 目录

- [它长什么样（截图）](#它长什么样截图)
- [下载安装](#下载安装)
- [首次使用（五步）](#首次使用五步)
- [功能一览](#功能一览)
- [浏览器扩展安装](#浏览器扩展安装)
- [数据存放与隐私](#数据存放与隐私)
- [从源码运行与打包](#从源码运行与打包)
- [代码签名](#代码签名)
- [文档](#文档)

---

## 下载安装

前往 [Releases](https://github.com/qeifb/study-buddy/releases) 下载最新安装包：

| 文件 | 说明 |
|---|---|
| `StudyBuddy-1.17.2-setup.exe` | Windows x64 安装程序，约 100 MB |

1. 双击安装包，按向导选择安装位置（默认安装到当前用户目录，不需要管理员权限）。
2. 安装完成后，桌面和开始菜单会出现 **学伴答疑** 快捷方式。
3. 本项目的 Windows 安装包由 GitHub Actions 从本仓库源码构建，代码签名由 SignPath Foundation 提供（见下文「Code signing policy」；目前正在申请中，审核通过前发布的安装包尚未签名）。若 Windows 弹出「已保护你的电脑」提示，点 **更多信息 → 仍要运行** 即可。
4. 首次使用请按下方「首次使用」配置模型与系统环境（转写环境、语音模型、下载引擎都在首次使用时联网下载）。

> 安装包只包含应用本体与脚本，**不内置** Python 转写环境、语音识别模型、yt-dlp / ffmpeg 等大体积组件 —— 这样安装包才能控制在 100 MB 左右，其余组件在应用内「配置系统环境」一键按需下载。

### 浏览器扩展在哪

安装目录下的 `resources\extension` 文件夹（默认在 `%LOCALAPPDATA%\Programs\StudyBuddy\resources\extension`），也可以直接使用本仓库的 [`extension/`](extension) 目录。安装方法见下文「浏览器扩展（网页助手）」。

## Code signing policy（代码签名政策）

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- **团队角色**（代码签名团队即本项目的开发与维护团队）：
  - Committers and reviewers（提交者与审查者）：[qeifb](https://github.com/qeifb)（仓库所有者）
  - Approvers（签名批准者）：[qeifb](https://github.com/qeifb)
- 只对从本仓库源码经 GitHub Actions 构建的 Windows 安装包（`StudyBuddy-*-setup.exe`）申请签名，不代签任何第三方二进制。
- 每次发布签名都需项目维护者本人在 SignPath 中批准。
- 当前状态：正在申请 SignPath Foundation 的免费代码签名；审核通过前发布的安装包尚未签名，审核通过后由 GitHub Actions 构建的安装包将使用 SignPath Foundation 证书签名。

隐私政策见下文「数据存放与隐私」：This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it（AI 请求只发送到用户自行配置的模型服务商；不收集遥测数据）。

---
## 首次使用（五步）

1. **配置对话模型**
   打开应用 → 左下角 **设置 → API 设置**，填写「接口地址」「访问密钥（API Key）」「模型名称」，点一次「连接测试」确认可用。
   支持任何 OpenAI 兼容接口，常见服务商：阿里云百炼（DashScope）、DeepSeek、Kimi / Moonshot、智谱、OpenAI、硅基流动、火山方舟等。
   也可以使用本机模型：点击「本地模型预设」（Ollama / LM Studio / llama.cpp / vLLM），API Key 可留空。

   ![设置 · API 与多模型配置](docs/images/08-settings-api.png)

2. **配置系统环境（只需一次）**
   打开 **设置 → 其他设置 → 安装 / 修复转写环境**（即「配置系统环境」弹窗），点 **一键配置全部**，应用会依次下载并安装：
   - 语音转写运行环境：便携 Python 3.14 虚拟环境 + onnxruntime / onnxruntime-directml（DirectML 显卡加速运行时）/ numpy / av 等，约 60 MB（另需下载约 44 MB 的便携 Python，本机已装 Python 3.14 时可复用）
   - SenseVoice 语音识别模型（SenseVoice-Small），约 1.1 GB
   - 下载引擎 yt-dlp + ffmpeg / ffprobe，约 120 MB
   - OCR 引擎（可选）：本地 RapidOCR，约 90 MB，用于纯文本模型下的画面文字提取

   首次配置约 3～15 分钟（取决于网速）：转写环境（含 DirectML 显卡加速运行时）、语音模型、下载引擎三路**并行**下载，模型 8 连接分片并支持断点续传；下载引擎先安装 yt-dlp，ffmpeg/ffprobe 优先走 npmmirror 镜像单文件包（数秒完成，失败自动回退整包）；配置下载自动沿用 Windows 系统代理。安装中可点「暂停」保留进度稍后「继续安装」；关闭配置窗口不会中断下载（右下角会显示后台进度条，点击可返回查看）；已装好的组件会自动跳过。

3. **把课程变成文字稿**（任选其一）
   - **导入视频**：选择本地视频 / 音频文件，或粘贴视频网址（支持多数主流视频网站）；
   - **录制课程**：录制电脑正在播放的网课声音（系统音频，最长 2 小时，可设置录音快捷键）；
   - 完成后自动转成逐句文字稿，保存为本机「课程记录」，带时间戳。

4. **向 AI 提问**
   在对话框直接输入问题，应用会自动检索相关课程记录（也可以点输入框上方的「选择课程记录」指定某一门课）；支持粘贴图片提问（纯文本主模型时由本地 OCR 提取文字）。

5. **用学习工具生成资料**
   点输入框下方的「学习工具」：知识导图、课程总结、学习建议、教学课件、演示文稿、学术研究、论文写作，可导出 HTML / PPTX / DOCX / PNG。

   ![知识导图 40px 适宽](docs/images/03-outline-40px-fit.png)

完整操作说明见 [docs/使用说明.md](docs/使用说明.md)，版本变更见 [docs/更新日志.md](docs/更新日志.md)。

---

## 它长什么样（截图）

> 以下均为 **v1.16.5 正式版真实界面截图**（桌面端 1390×783、深色主题；浏览器扩展面板 1600×860，含浏览器标签栏），由本机应用与扩展现场操作后截取。桌面端截图使用应用自带的示例课程日志现场生成，示例日志内容仅用于演示界面与功能，非真实课程。

### 主界面与知识导图

顶部主图即 v1.16.5 欢迎页：左栏为对话列表与「学习工具 / 录制课程 / 导入视频」入口，右侧为对话区。

**知识导图 · 首次生成居中到中心主题**（打开即看到中心主题，不再停在位图左上角）：

![知识导图居中](docs/images/02-outline-center.png)

**知识导图 · 40px 大字号适宽横向展开**（v1.16.5：字号越大节点越宽，分支横向展开不再挤成竖排细柱；支持滚轮缩放 10%~100%、左键 / 中键 / 空格拖动平移）：

![知识导图 40px 适宽](docs/images/03-outline-40px-fit.png)

### 学习工具产物

| 课程总结（知识框架 / 核心概念 / 老师强调 / 易错点） | 学习建议（薄弱点 / 复习路线） |
|---|---|
| ![课程总结](docs/images/04-course-summary.png) | ![学习建议](docs/images/05-study-advice.png) |

**教学课件**（单文件 HTML，生成后自动跑结构 / 内容 / 可访问性等 19 项质检并逐项打勾）：

![教学课件生成完成](docs/images/06-courseware-qa.png)

**演示文稿**（真 .pptx，16:9 宽屏；8 页 23 项版式质检全过，可在 PowerPoint / WPS 里继续编辑）：

![演示文稿生成完成](docs/images/07-pptx-qa.png)

### 设置中心

| API 设置 · 多模型 | 其他设置 · 转写环境与 GPU 加速 | AI 设置 · 工作模式 |
|---|---|---|
| ![API 设置](docs/images/08-settings-api.png) | ![转写环境](docs/images/09-settings-transcribe.png) | ![AI 设置](docs/images/10-settings-ai-mode.png) |

> 截图中的 API Key 已由应用掩码显示，仅露出接口地址与模型名称；示例课程日志为应用首次运行自动放入的演示内容，可在设置中关闭或直接删除。

---

---

## 功能一览

### 课程记录

- 三种来源：导入本地视频 / 音频文件（mp4、mkv、avi、mov、mp3、wav、m4a、flac 等）、粘贴视频网址、录制电脑正在播放的系统音频。
- 语音转写：SenseVoice-Small 模型，中文 / 粤语 / 英语 / 日语 / 韩语，输出带时间戳的逐句文字稿，常驻转写进程加速后续课程。
- 硬件加速：支持 DirectML（GPU）加速（DirectML 运行时随「安装转写环境」一起装好；未安装时设置页不显示 GPU 加速区块）；可自动分配（有可用显卡用显卡，否则用 CPU），也可强制仅 GPU / 仅 CPU；提供「性能测试」对比三档速度（性能优先 / 平衡 / 静音），测试语音素材随安装包提供。
- 视频画面理解：转写时按需抽取关键帧，配合支持视觉的主模型或本地 OCR 校对画面文字。
- 课程记录保存在本机，可对单门课程或全部记录提问。

### AI 对话与答疑

- 基于课程记录回答：先检索本机课程记录（支持指定课程），再由模型作答；纯文本模型也可直接使用。
- 多模型：主模型 + 备用模型 2 / 3，主模型额度用尽或不可用时自动切换；「查可用模型」列出当前 Key 可用模型。
- 本地模型：OpenAI 兼容的本机服务（Ollama / LM Studio / llama.cpp / vLLM），免 API Key，自动适配上下文与输出长度限制。
- 三种工作模式（AI 设置）：
  - **离线模式**：不调用 AI 模型，仅基于本地课程记录做结构化整理；
  - **标准模式**：按所选模型生成总结、建议与专家内容（推荐）；
  - **创造模式**：在知识导图里补充课本之外的扩展知识，扩展要点用星芒图标区分。
- 自定义回答方式：可填写自己的讲解偏好（如「先给结论、按考试重点讲」）。
- 图片提问、今日用量统计、上下文占用提示、联网检索（应用端检索，非模型原生联网）。

### 学习工具

| 工具 | 作用 | 可用格式 |
|---|---|---|
| 知识导图 | 按主题整理一节课或一份课程记录的要点 | 交互式导图，可缩放 / 平移 / 换背景字体字号 / 导出 PNG |
| 课程总结 | 生成一页复习总结 | HTML / DOCX |
| 学习建议 | 找出薄弱点并给出复习路线 | HTML / DOCX |
| 教学课件 | 把一节课或一个主题做成单文件 HTML 课件 | HTML / DOCX |
| 演示文稿 | 生成真正的 .pptx 演示文稿（16:9 版式，可在 PowerPoint / WPS 编辑） | PPTX / HTML / DOCX |
| 学术研究 | 生成研究报告 | HTML / DOCX |
| 论文写作 | 论文结构、写法与论证建议 | HTML / DOCX |

生成产物统一归档，可在「已归档产物」中用眼睛图标「打开产物」直接调用系统默认程序打开、定位或批量删除；生成前有格式预检，避免选错格式白等；未选择课程日志时不会执行任何生成并提示先选择日志。

### 项目与书籍

- **项目**：按学习项目分组管理对话与素材，会话可在项目间移动。
- **书籍检索**：按书名或编号在线找书，支持排序与筛选（阅读方式、语言、授权类型），只提供来源网址与在线阅读入口，**不提供下载**。
- **我的书架**：导入本地书（EPUB / PDF / TXT / Markdown / HTML），管理阅读状态，支持书内全文搜索、书架备份与查重。

### 浏览器扩展（网页助手）

扩展名称「学伴答疑 · 网页助手」，与桌面应用通过本机端口协作：

- 在任何网页注入悬浮面板，直接就**当前网页内容**提问；网页正文不能回答时，依次检索本机课程记录、再由应用端联网检索。
- 支持截图提问、整页长图提问、图片粘贴拖拽。
- 课程站点增强：课程时间戳跳转、专注续播（暂停后自动继续播放）、加密字体还原（把题面里的混淆字还原为真实汉字）、网页视频嗅探下载转写。

| 打开面板（待提问） | 提问后得到带来源的回答 |
|---|---|
| ![扩展面板](docs/images/12-extension-panel-open.png) | ![扩展带来源回答](docs/images/11-extension-panel-qa.png) |

---

## 浏览器扩展安装

1. 打开 `chrome://extensions`（Chrome / Edge 用 `edge://extensions`）。
2. 打开右上 / 左下角的 **开发人员模式**。
3. 点 **加载解压缩的扩展**，选择：
   - 安装版：`<安装目录>\resources\extension`（默认 `%LOCALAPPDATA%\Programs\StudyBuddy\resources\extension`）；
   - 或用源码：本仓库的 `extension/` 目录。
4. 打开任意网页，页面右下角出现悬浮球；鼠标悬停可看到连接状态「学伴已就绪」即正常，课程站点页面刷新一次后生效。

> 扩展需要与桌面应用同时运行；应用未启动时扩展会显示未连接，启动应用后会自动重连。

---

## 数据存放与隐私

- 所有本机数据默认存放在 `%LOCALAPPDATA%\study-buddy\`（便携运行时可被根目录下的 `STUDY_BUDDY_HOME` 环境变量覆盖）：
  - `data\`：对话、设置（含 API Key）、课程记录、日志
  - `runtime\`：运行时数据
  - `tools\`：按需下载的转写环境、语音模型、下载引擎等
- **API Key 只保存在本机设置文件中**，不会上传到任何第三方；调用 AI 时仅用于向你配置的模型服务商发起请求。
- 不收集遥测数据；课程转写、记录检索、OCR 均在本机完成。
- 卸载时默认保留用户数据，卸载向导中可选择是否一并删除。
- 请勿把 `data\settings.json` 分享给他人。

---

## 从源码运行与打包

```powershell
# 运行（需 Node.js 20+）
cd app
npm install
npm start

# 打包 Windows 安装包（electron-builder，NSIS）
npm run dist
# 产物输出到 ..\dist\：StudyBuddy-<版本>-setup.exe 与 win-unpacked\
```

仓库结构：

```
app/            应用本体（Electron 主进程、IPC、核心逻辑、渲染界面、资源）
  build-hooks/  打包后精简体积的 afterPack 钩子
extension/      浏览器扩展（Manifest V3）
tools/          转写 / 抽帧 / 下载 / 录音等 Python 脚本与 PowerShell 安装脚本
build/          electron-builder 配置与 NSIS 安装脚本
docs/           使用说明、更新日志
```

打包相关说明：`build/electron-builder.json` 负责 NSIS 安装包配置；安装包不内置大体积运行时（见 `app/build-hooks/after-pack.cjs` 的精简策略），首次使用时由「配置系统环境」按需下载。

CI 构建：`.github/workflows/build-windows.yml` 在 `windows-latest` 上从源码执行 `npm ci` 与 `npm run dist` 产出安装包；在仓库 Variables 配置 `SIGNPATH_ORGANIZATION_ID` / `SIGNPATH_PROJECT_SLUG` / `SIGNPATH_SIGNING_POLICY_SLUG` 并在 Secrets 配置 `SIGNPATH_API_TOKEN` 后，同一工作流会自动向 SignPath Foundation 提交签名请求。未配置时只产出未签名安装包。

---

## 文档

- [docs/使用说明.md](docs/使用说明.md) —— 完整功能操作手册与常见问题
- [docs/更新日志.md](docs/更新日志.md) —— 版本变更记录
- [THIRD-PARTY.md](THIRD-PARTY.md) —— 第三方组件与数据来源
- [LICENSE](LICENSE) —— MIT 许可协议

---

## 声明

- 本工具仅用于个人学习辅助，请遵守所在学校与网课平台的使用条款，不要用于任何违反学术诚信规范的用途。
- AI 生成内容（回答、总结、导图、课件、演示文稿等）仅供参考，请以课程原文与教师要求为准。
- 在线找书仅提供来源网址与在线阅读入口，不提供书籍下载。
