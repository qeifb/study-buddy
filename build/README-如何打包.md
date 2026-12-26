# 如何打包（Electron → Windows 安装包）

> 本文对应应用版本 `1.17.2`（`C:\Study\app\package.json`），配置文件：`C:\Study\build\electron-builder.json`。
> 第105轮打包策略：安装包只包含应用代码、Electron 运行时、扩展与工具脚本（`tools/*.py`、`*.ps1`、`vendor/knf`）；yt-dlp / ffmpeg / ffprobe / DirectML 运行时 / Python 转写环境 / 语音模型 / OCR 等大体积组件**不随包分发**，安装后由应用「设置 → 其他设置 → 配置系统环境」按需联网下载；安装包使用 `compression: maximum` 与 `electronLanguages: zh-CN/en-US` 控制体积（目标 <100 MB）。
> 历史说明（2026-12-21 写作时的状态记录）保留在下方，仅作参考。
> **v1.17.0 变更**：新增运行时依赖 electron-updater（自动更新）；files 不再排除 `node_modules`（生产依赖会打入 asar）；新增 publish（GitHub Releases，owner=qeifb/repo=study-buddy）与 `tools/release.mjs` 发布脚本；dist 脚本加 --publish never 防误发布。

---

## 0. 一句话结论

**当前还没打包。** 现在处于「打包配置就绪、依赖未安装、构建未执行」状态。

能确认的只有三件事，都是本轮实测过的：

| 事项 | 实测结果 | 怎么核实的 |
|---|---|---|
| 配置文件写好了、语法与字段合法 | ✅ 是 | `node -e "require('C:/Study/build/electron-builder.json')"` 解析成功；再用 `app-builder-lib@26.18.0` 的 `scheme.json` 逐键校验，11 个 `nsis` 键、2 个 `directories` 键、2 个 `win` 键全部命中 schema |
| `electron-builder` 装了吗 | ❌ 没装 | `C:\Study\app\node_modules` 下只有 `electron` 等 14 个包，无 `electron-builder`；`package-lock.json` 里 grep `electron-builder` 命中 0 次 |
| 安装包产物存在吗 | ❌ 不存在 | `C:\Study\dist` 这个目录都还没被创建 |

因此：**任何「已经打好包」「安装包已验证可装」的说法都是假的**，包括我之前如果说过。本轮没有执行 `npm i`，也没有执行 `electron-builder`。

---

## 1. 前置条件

### 1.1 已经满足的

| 条件 | 实测值 | 命令 |
|---|---|---|
| Node.js | `v26.11.1` | `node --version` |
| npm | `11.20.0` | `npm --version` |
| Electron | `44.13.3`（已装在 `app\node_modules`） | `node -e "console.log(require('C:/Study/app/node_modules/electron/package.json').version)"` |
| Electron 二进制包 | 已缓存，无需重新下载 | `%LOCALAPPDATA%\electron\Cache\...\electron-v44.13.3-win32-x64.zip`（158,841,923 字节） |
| 应用运行时依赖 | `dependencies` 为 `{}` | `node -e "console.log(JSON.stringify(require('./package.json').dependencies))"` |

`dependencies` 为空这点很关键：它意味着**打包不需要收集任何生产依赖**，`node_modules` 只需排除掉，不用担心漏拷包导致运行时报 `MODULE_NOT_FOUND`。

### 1.2 还没满足的

- `electron-builder` 未安装（下一节装）。
- `C:\Study\dist` 未创建（`electron-builder` 会自己创建，不用手动建）。
- `C:\Study\app\package.json` 没有 `author` 字段。见第 5 节「已知风险」第 3 条。

### 1.3 图标（已核实有效）

`C:\Study\app\assets\app.ico`：

- 大小 11,969 字节
- 前 4 字节 `00 00 01 00` → 标准 ICO 魔数（`00 00` 保留位 / `01 00` 类型=1 即图标）
- 内部含 5 张图：256×256、64×64、48×48、32×32、16×16，全部 32bpp
- 结构完整：最后一张的 `offset + size = 11,969`，正好等于文件长度，说明没截断

`electron-builder` 要求 Windows 图标至少含 256×256，这个文件满足。

> 顺带一条：`assets\app.ico` 与 `assets\tray.ico` 的 SHA256 完全相同（是同一个文件的两份拷贝）。不影响打包，但如果之后想换托盘图标，别以为改了 `app.ico` 托盘就会跟着变。

---

## 2. 第一步：安装 electron-builder

```powershell
cd C:\Study\app
npm i -D electron-builder
```

**预期结果**：

- 出现 `added N packages`（N 在 250～400 量级，视 electron-builder 版本）
- `C:\Study\app\package.json` 的 `devDependencies` 多出 `"electron-builder": "^26.x.x"`
- `C:\Study\app\node_modules\electron-builder\package.json` 存在

**核对命令**：

```powershell
node -e "console.log(require('C:/Study/app/node_modules/electron-builder/package.json').version)"
```

期望打印一个 `26.` 开头的版本号。本轮查 registry 时 `latest` 是 `26.18.0`。

**这一步会改 `C:\Study\app\package.json`。** 这是 `npm i -D` 的正常行为，不是手工改文件。但请注意：`app\` 目录由另一位 Agent（TRAE）在写，安装依赖和对方写代码可能撞车。**要装之前先确认对方此刻没在改 `package.json`**，否则可能互相覆盖。

---

## 3. 第二步：执行打包

```powershell
cd C:\Study\app
npx electron-builder --config ..\build\electron-builder.json
```

要点：

- **必须在 `C:\Study\app` 里执行**。`electron-builder` 的 `projectDir` 默认取 `process.cwd()`，配置文件里的相对路径都相对它解析。在 `C:\Study` 里跑会找不到 `package.json`。
- 配置文件用 `..\build\electron-builder.json` 从 `app` 指过去。
- 配置文件中的路径一律相对 `projectDir`（即 `app/`）：`directories.output: "../dist"` → `C:\Study\dist`、`directories.buildResources: "../build"` → `C:\Study\build`、`win.icon: "assets/app.ico"` → `app/assets/app.ico`。换机器/换盘构建不再依赖绝对路径。`extraResources` 同时带扩展（`../extension → extension`）、图标素材（`assets → assets`）与随包工具链（`../tools → tools`，过滤规则见配置）。

**预期结果**：

- 控制台出现 `building  target=nsis file=C:\Study\dist\StudyBuddy-1.0.14-setup.exe`
- 末尾出现 `• building  target=nsis ...` 与 `built` 之类字样
- `C:\Study\dist\` 下生成：
  - `StudyBuddy-1.0.14-setup.exe`（安装包）
  - `StudyBuddy-1.0.14-setup.exe.blockmap`（增量更新用的块索引）
  - `win-unpacked\`（解包目录，可直接跑起来测）
  - `builder-debug.yml`（本次构建的实际参数，用来核对配置是否被正确读取）

**大小量级**（这是量级估计，不是实测值）：Electron 44 的 `win-unpacked` 约 370 MB（本轮实测 `node_modules\electron\dist` 为 386,889,405 字节 ≈ 369 MB，73 个文件）；开启 LZMA 压缩后的 NSIS 安装包通常在 **80～120 MB**。现有同类产物可作参照：`E:\StudyBuddy-Contest\app\dist-out\StudyBuddy-1.0.13-setup.exe` 为 228,794,309 字节（≈218 MB），但那版本额外打包了 `tools\` 下数十个 exe/dll/py，本应用的 `files` 只收自身代码，会小得多。

**首次构建会下载 NSIS 工具链。** 本轮实测本机已缓存：`nsis-3.0.4.1`、`nsis-resources-3.4.1`、`7zip@1.0.0`，都在 `%LOCALAPPDATA%\electron-builder\Cache\` 下。所以这一步大概率不用联网等下载。如果没有缓存，首次会多花几分钟。

---

## 4. 第三步：验证产物是真的（不只是「生成了文件」）

这一步在 `提交前自查清单.md` 的第 6 项里有完整版，这里给最小充分集合。

### 4.1 确认文件存在且不是 0 字节

```powershell
Get-ChildItem -LiteralPath 'C:\Study\dist' -File | Select-Object Name, Length, LastWriteTime
```

期望：能看到 `StudyBuddy-1.0.14-setup.exe`，`Length` 在 80 MB 以上。**如果只有几 MB 或 0，说明构建失败但留下了空壳文件，不能算成功。**

### 4.2 确认它真的是 Windows 可执行文件

```powershell
$b = [System.IO.File]::ReadAllBytes('C:\Study\dist\StudyBuddy-1.0.14-setup.exe')[0..1]
($b | ForEach-Object { $_.ToString('x2') }) -join ' '
```

期望输出 `4d 5a`（即 ASCII `MZ`，PE 文件头）。**输出别的任何东西都说明这不是 exe。**

### 4.3 确认版本号进了 exe 的资源段

```powershell
(Get-Item -LiteralPath 'C:\Study\dist\win-unpacked\StudyBuddy.exe').VersionInfo |
  Select-Object FileVersion, ProductVersion, FileDescription, ProductName
```

期望：`FileVersion` 与 `ProductVersion` 都是 `1.0.14`，`FileDescription` 与 `ProductName` 都是 `StudyBuddy`。

这一条比看文件名可靠得多：文件名是 `artifactName` 模板拼的，改配置就会变；资源段里的版本号是从 `package.json` 读的，能证明 `1.0.14` 真的进了二进制。

> `FileDescription`/`ProductName` 取的是 `package.json` 的 `productName`（`StudyBuddy`），不是 `description`（`学伴答疑`）。这两个字段别混。

### 4.4 确认图标进了 exe

```powershell
Add-Type -AssemblyName System.Drawing
$ico = [System.Drawing.Icon]::ExtractAssociatedIcon('C:\Study\dist\win-unpacked\StudyBuddy.exe')
$ico.Width; $ico.Height
```

期望：能取到图标且尺寸非 0。取到 `0` 或抛异常说明图标没写进去。

### 4.5 真的装一遍（这步不能省）

```powershell
Start-Process -FilePath 'C:\Study\dist\StudyBuddy-1.0.14-setup.exe'
```

然后按第 6 项那份清单逐条走安装向导。**关键是要看到「选择安装目录」那一页**——这是 `oneClick: false` 与 `allowToChangeInstallationDirectory: true` 生效的直接证据。如果点开就直接装完、没有向导页，说明这两个配置没被读到（多半是 `--config` 指错了文件）。

装完要确认：

1. 桌面/开始菜单出现了「学伴答疑」快捷方式（`shortcutName` 生效）
2. 双击能启动，窗口标题是「学伴答疑」，界面左下角版本号显示 `v1.0.14`
3. 卸载后 `%LOCALAPPDATA%\study-buddy\` 里的用户数据还在（`deleteAppDataOnUninstall: false` 生效）

第 3 条依据的是 `app\core\paths.js` 的逻辑：打包态（`!process.defaultApp`）下数据根优先取 `%LOCALAPPDATA%\study-buddy`。

---

## 5. 已知风险（打包前必读）

### 5.1 [最高] 界面版本号会显示 `v1.0.13`，与 `package.json` 的 `1.0.14` 不一致

这不是猜测，是现有截图里能直接读到的：

- `C:\Study\evidence\screenshots\03-B01-外壳完成.png`：左下角写的是 **`v1.0.13`**
- `C:\Study\evidence\screenshots\04-浅色主题实测.png`：左下角写的也是 **`v1.0.13`**
- 而 `C:\Study\app\package.json` 现在是 `1.0.14`（文件修改时间 2026-12-21 00:38:06，晚于截图）

代码链路是：`main.js:478` 取 `app.getVersion()` → `renderer\app.js:96` 的 `initVersion()` 读回 → `verEl.textContent = \`v${version}\``。所以**打包后界面会显示 `v1.0.14`**（因为 `app.getVersion()` 读的就是 `package.json`），但**现有截图证据是 `v1.0.13`**。

后果：如果提交时拿了 `v1.0.13` 的截图去配 `1.0.14` 的安装包，评委会看出对不上。要么补一张 `v1.0.14` 的截图，要么在材料里说明截图早于最后一次版本号升位。

### 5.2 [中] `files` 里排除 `**/node_modules/**` 是否会误伤

`electron-builder` 默认就会加 `!**/node_modules/**`，v1.16.5 及之前显式写了一遍（当时 `dependencies` 为空）。**v1.17.0 起** `dependencies` 含 `electron-updater`，已移除该排除规则，让生产依赖打入 asar（`node_modules` 下 16 个包：electron-updater 及其传递依赖）；`devDependencies` 不会打入。

但**如果 TRAE 之后加了任何生产依赖**，这个配置会把依赖也排掉，装出来的应用一启动就报 `Cannot find module`。**改依赖后必须重跑第 4.5 步的实装验证。**

### 5.3 [中] `package.json` 缺 `author`，exe 的「公司名」会是空的

`app-builder-lib@26.18.0` 的 `appInfo.js` 里 `get companyName()` 是这么写的：

```js
const author = this.info.metadata.author || this.notNullDevMetadata.author;
return author == null ? null : author.name;
```

`author` 缺失时返回 `null`，而 `winPackager.js` 里只有 `companyName != null` 才会写入 `CompanyName` 资源字段。所以 exe 右键 → 属性 → 详细信息里「公司」一栏是空的。

**这不阻断构建**（源码里没有因此抛 `InvalidConfigurationError` 的分支，本机 `warningsAsErrors` 也已设为 `false`）。只是不够体面。要补就在 `package.json` 加 `"author": "..."` —— 但那是 TRAE 的文件，我无权改，需要转给对方。

### 5.4 [低] 首次构建可能被 Windows Defender 拦 NSIS

`makensis.exe` 由 `electron-builder` 下载并执行，偶尔会被实时防护拦。实测本机缓存里已有 `nsis-3.0.4.1`，含 `makensis.exe`（2,560 字节的启动器）。如果构建卡在这一步，看控制台是否有下载/执行失败。

### 5.5 [低] 当前产物未签名（签名配置已就绪，由环境变量驱动）

`build/electron-builder.json` 的 `win.signtoolOptions` 已配置 `signingHashAlgorithms: ["sha256"]` 与 `rfc3161TimeStampServer: "http://timestamp.digicert.com"`，但**没有内置任何证书**：本机 `Cert:\CurrentUser\My` 下没有代码签名证书，`WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` 未设置，所以当前产物仍是未签名 exe（`node tools/verify-signature.mjs <安装包>` 会报 `NotSigned`），Windows 可能提示「未知发布者」。

要启用签名（证书需自行准备，例如 Certum 开源开发者证书等）：设置 `WIN_CSC_LINK`（`.pfx` 的 base64 或路径）与 `WIN_CSC_KEY_PASSWORD` 后执行 `npm run dist` 或 `node tools/release.mjs --dry-run`，electron-builder 会自动对 exe 与 NSIS 安装包签名；未设置这两个环境变量时自动跳过签名、仍产出未签名安装包。GitHub Actions 的 `.github/workflows/release.yml` 已透传同名可选 Secrets。注意：`.pfx` 与密码属敏感凭据，不要提交进仓库。

---

## 6. 配置项对照表（按任务要求逐条）

| 要求 | 配置位置 | 值 | 是否满足 |
|---|---|---|---|
| `nsis` 打包 | `win.target[0].target` | `"nsis"` | ✅ |
| `oneClick: false`（标准向导） | `nsis.oneClick` | `false` | ✅ |
| 允许用户改安装目录 | `nsis.allowToChangeInstallationDirectory` | `true` | ✅ |
| 卸载不删用户数据 | `nsis.deleteAppDataOnUninstall` | `false` | ✅ |
| 每用户安装（不要管理员） | `nsis.perMachine` | `false` | ✅ |
| 目标 `win x64` | `win.target[0].arch` | `["x64"]` | ✅ |
| 图标 `app.ico` | `win.icon` | `C:/Study/app/assets/app.ico` | ✅（文件已核实有效） |
| 输出到 `C:\Study\dist` | `directories.output` | `../dist`（相对 app） | ✅（目录尚未创建，构建时自动建） |

补充说明两条容易误解的：

- `oneClick: false` 只是切成「辅助安装向导」模式。**单独设它不够**——`allowToChangeInstallationDirectory` 的 schema 描述是 *"assisted installer only. Whether to allow user to change installation directory"*，默认 `false`。只设 `oneClick: false` 而不设这一项，用户仍然改不了安装目录。两者必须一起设。
- `perMachine: false` 意味着装到用户目录、不需要管理员权限，这也是 `oneClick: false` 时的常见默认。设成 `true` 会要求 UAC 提权，比赛演示时更容易出岔子。

---

## 7. 回滚方式

配置文件是新增的，删掉 `C:\Study\build\` 两个文件即可回到「无打包配置」状态。不影响 `C:\Study\app\` 里任何现有文件。

装了 `electron-builder` 之后想撤销：`cd C:\Study\app; npm uninstall electron-builder`，并把 `package.json` 里 `devDependencies` 恢复原样（原本只有 `electron`）。

---

## 8. 本轮做了什么 / 没做什么（如实声明）

**做了**：

- 新建 `C:\Study\build\electron-builder.json`（2,790 字节 / 123 行；已按规格补 `assets` 与 `tools` extraResources、相对路径、`installer.nsh`、`dist` 脚本）
- 新建本文 `C:\Study\build\README-如何打包.md`
- 读了 `C:\Study\app` 下的 `package.json`、`main.js`、`core\paths.js`、`renderer\app.js` 等，以及 4 张证据截图、`evidence\session-ids.txt`、`evidence\README.md`
- 查了 `electron-builder` 官方 `scheme.json` 与 `app-builder-lib@26.18.0` 源码，确认字段名、`author` 缺失行为、图标路径解析、默认排除规则
- 对配置做了 JSON 解析 + schema 逐键校验

**没做**：

- ❌ 没执行 `npm i -D electron-builder`
- ❌ 没执行 `electron-builder` 打包
- ❌ 没创建 `C:\Study\dist`
- ❌ 没改 `C:\Study\app\` 里任何现有文件
- ❌ 没验证过「装出来的应用能正常运行」——因为包还没打

**所以「打包产物可用」这件事，当前状态是「未验证」，不是「已通过」。**
