<p align="center">
  <img src="assets/logo-128.png" width="80" alt="Antigravity++">
</p>

# Antigravity++

<p align="center">多账号管理 · 额度圆环 · 本地代理 · 可逆汉化</p>

<p align="center">
  <a href="https://github.com/shallFun4Learning/AntigravityPlusPlus/actions/workflows/tauri-ci.yml"><img src="https://github.com/shallFun4Learning/AntigravityPlusPlus/actions/workflows/tauri-ci.yml/badge.svg" alt="Tauri Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

[中文](README.md) · [English](README.en.md)

Antigravity++ 是面向 Antigravity 桌面版、IDE 和 macOS CLI 的独立启动器。你可以在同一个面板管理账号和本地代理，在桌面版与 IDE 的输入区查看额度圆环，或在 CLI 的终端状态栏查看用量。

同时提供本地代理配置、可逆界面汉化和上下文监控。当前版本为 **0.1.11**。

## 主要功能

### 多账号管理

账号管理仅用于在本机**一键切换已授权的 Antigravity 账号**。授权有效期间，通常无需再次通过浏览器登录和授权。

**账号管理不提供反向代理服务。** 其他 AI Agent 或第三方应用无法通过此功能调用 Antigravity 模型或使用你的账号额度。

- **导入当前登录**：读取本机 Antigravity 已有的登录凭据，保存到账号库；导入过程不会退出正在运行的客户端。
- **网页登录添加**：生成登录链接，提供“打开链接”和“复制链接”；完成 Google 授权后通过本地回调自动识别邮箱并保存账号。
- **手工回填**：回调未自动完成时，可以粘贴登录成功后的完整链接继续保存；另有高级手动填写凭据入口。
- 确认切换后，启动器会**重启对应客户端并核对登录邮箱**。若核对失败，请在 Antigravity 中检查当前账号，必要时重新登录。
- **分别记录当前账号**。桌面版、IDE 和 macOS CLI 分别记录已核实的账号。账号库支持刷新访问凭据和删除本地账号记录。
- **本地加密保存**：账号索引保存在本机，访问凭据通过 AES-256-GCM 加密并使用独立本地密钥保存。

> **账号风险提示**
>
> 截至目前，项目维护者尚未发现与该切换功能相关的账号封禁报告。Google 的风控规则可能调整，今后仍存在账号受限、停用或封禁的风险。
>
> 请遵守所在地适用的法律法规、Google 服务条款和 Antigravity 使用政策。切换账号会退出并重启所选客户端，请先保存未完成的工作。

首次使用时，请阅读提示并勾选确认。确认状态保存在本机，后续启动不再重复提示。

### 额度圆环与上下文监控

- 输入区的绿色**额度圆环**上弧显示 5 小时剩余额度，下弧显示周剩余额度。中间数字显示可用读数中较低的百分比，悬停可查看两个百分比。虚线表示没有可用读数，浅色实线表示额度已耗尽。
- 点击圆环查看接口提供的每周窗口、5 小时窗口、剩余比例和重置时间。
- 正确区分真实耗尽、未知、禁用和接口不可用；小于 1% 的有效剩余额度显示为 **0%**，避免出现“额度耗尽却显示 1%”。
- **上下文圆环**展示最近请求的上下文估算，详情提供模型和生成速度。桌面版检测到压缩并读到新的用量时，会显示“压缩后估算”。点击圆环可刷新读数。
- 桌面版打开“侧边提问”后，两个圆环仍显示在主会话输入区，跟随主会话和选中的模型刷新。侧栏不显示圆环。
- 监控只读取本机语言服务数据，不向第三方上传对话、账号信息或访问凭据。

在工作台或“界面增强”中，“AG 内上下文”和“AG 内模型用量”可以单独开关。关闭哪一项，就停止该项采集并移除对应圆环。只开模型用量时，在新建对话的输入区也能查看额度。升级时，两个开关都会沿用原来的监控选择。

### 启动与本地代理

- 支持 Antigravity 桌面版、IDE 和 macOS CLI，自动检测已有安装，也可自定义路径。
- **三个版本可以同时接管**。顶部高亮表示当前查看的版本，每个版本下方单独显示接管状态。切换标签只改变当前视图，启动、重启或切号仅作用于选中的版本。
- 启动器打开或回到前台时会检查现有会话。从外部启动的桌面版或 IDE 在增强连接建立前显示“待接管”。如需应用代理等启动参数，请保存工作后点击“重启并接管”。CLI 版另有“仅接管”按钮，点击后先进入等待状态，再从 T3 Code、终端或其他应用启动 CLI，启动器会自动发现、跟踪运行状态，退出后继续等待下一次启动。此模式不会启动、停止或修改外部 CLI，也不会把 Antigravity++ 的代理和状态栏参数注入已经启动的 CLI。
- 通过免 TUN 进程代理连接用户自己的本地代理，提供常见端口快捷选择和自定义端口输入。
- 各版本共用代理模式和端口（1–65535）。所有客户端退出后可修改，也可以关闭代理使用直连模式。
- 进程冲突或后台残留时，提供“清理并重新启动”操作。
- 支持 Windows 和 macOS；macOS 发布包当前按 Beta 流程验证。

### macOS Antigravity CLI

1. 在工作台顶部选择 **CLI 版**。启动器优先查找现有的 `agy`，也能识别由 T3 Code 安装的官方 CLI。找不到时，在“网络设置 → 设置路径”中选择 Google 签名的 CLI 可执行文件或指向它的符号链接。无需重复安装，启动器不会下载、复制或更新 CLI。
2. **工作目录**会自动检查系统默认目录（用户主目录 `~`）和 T3 Code 默认工作树目录（`~/.t3/worktrees`），分别显示路径和可用状态。点击“使用”即可选用，也可自行选择项目目录。自动检测仅核对目录访问权限，不会创建目录、读取项目内容或覆盖已有选择。留空时仍使用 Antigravity++ 专用目录。
3. 打开**终端状态栏**，即可查看当前模型、上下文已用比例、5 小时及周剩余额度。`↻` 表示距离重置的时间。仅显示 CLI 返回的项目，缺失的读数不会显示成 0%。启动器通过 [CLI 临时设置](https://antigravity.google/docs/cli/reference/) 启用 [statusLine](https://antigravity.google/docs/cli/statusline/)，关闭后沿用 CLI 原有设置。状态栏脚本不保存输入数据。
4. 点击“启动 Antigravity CLI”后会在 macOS 终端中打开新会话。关闭代理会清除本次 CLI 进程继承的代理变量，系统设置保持不变。

**CLI 切号前请先保存工作。** 启动器只会重启自己打开的 CLI。手动启动的其他 CLI 可能共用登录文件，建议先退出这些会话。启动器不管理 T3 Code 的配置、账号或进程。

CLI 账号管理使用文件登录模式，读写 `~/.gemini/antigravity-cli/antigravity-oauth-token`。如果登录只保存在系统钥匙串，请先从本启动器打开 CLI，在终端中完成 Google 登录，再选择“导入当前登录”。切号前会在临时用户目录运行 [`login --status`](https://antigravity.google/docs/install/)，预检失败会保留原会话。CLI 启动后会再次检查登录，只有返回的邮箱与所选账号一致时才标记为已核实。若 CLI 只返回已登录，请在终端核对账号。

### 可逆界面增强

- 桌面端支持动态界面汉化。
- 关闭汉化后恢复页面原文。
- IDE 继续提供上下文和额度监控，但不注入桌面端汉化字典。
- 热更新支持词典和后台/UI 资源，并通过 SHA-256 校验下载内容。

#### 汉化来源可选

工作台中的“汉化来源”默认是**社区词库（兼容模式）**。它是 Antigravity++ 原有的第三方词库方案，继续用于旧版本兼容，也适合不喜欢官方翻译的用户。这个选项不会被删除。

桌面版上还可以选择**官方内置中文包**。该模式沿用 Antigravity 的用户级开关，只在用户存储文件 `app_storage.json` 中写入 `enable-i18n=true` 和 `agy.locale=zh-CN`，让 Antigravity 在启动时加载自己随应用提供的中文资源。Antigravity++ 不复制官方语言文件，不修改或重签 Antigravity.app，也不改动 `app.asar`。

官方模式只在从 Antigravity++ 启动桌面版前应用。启动器会为自己写入的字段保留原值和备份，关闭官方模式时只恢复自己管理的内容，并保留其他设置以及用户后来手动改过的值。用户存储损坏或无法写入时会拒绝启动并提示原因，避免覆盖文件。已经在运行的桌面版不会被后台重载，切换来源后需要保存工作并重新启动桌面版才能应用。

**社区词库（兼容模式）会一直保留。** 它仍是默认选项，用于旧版本兼容，也适合觉得官方翻译不合适的用户。官方模式没有删除或替换社区词库，IDE 版也继续使用现有词库设置。

## 账号管理快速上手

1. 在工作台顶部选择桌面版、IDE 版或 CLI 版，然后从侧栏进入“账号管理”。已有登录状态时，点击“导入当前登录”。
2. 添加其他账号时，点击“添加账号”，再用“打开链接”或“复制链接”完成 Google 授权。登录后账号会自动保存到列表。
3. 没有自动保存时，在“手工回填”中粘贴浏览器地址栏里的完整回调链接，再点击“回填登录结果”。**提示：复制登录成功后的链接。**
4. 从左侧列表搜索或选中账号，在右侧核对邮箱和客户端。保存当前工作，点击“切换并重启”并确认。详情区会显示执行进度或失败原因，完成后列表更新“当前使用”标记。

桌面版或 IDE 重启后，启动器会间隔两秒复核登录邮箱。若提示未能确认登录，请先查看 Antigravity 中的实际登录状态。若已退回登录页，请在 Antigravity 中重新登录并完成授权，再回到账号管理中点击“导入当前登录”。

网页登录与令牌刷新会使用启动器当前的代理设置。默认从本机 Antigravity 安装资源只读加载 OAuth 客户端配置，配置值不写入代码仓库；请先安装客户端并确认路径。高级部署可通过 `ANTIGRAVITY_OAUTH_CLIENT_ID` 和 `ANTIGRAVITY_OAUTH_CLIENT_SECRET` 指定自己的 OAuth 客户端。

## 常见问题

- **登录出现 `fetch failed`**：检查选中的本地代理端口和代理进程是否可用；直连模式需要能够直接访问 Google 登录及令牌接口。手工回填可以补交回调结果，后续保存仍需要网络完成授权交换。
- **无法导入当前登录**：确认选中了正确的客户端；若无法识别邮箱，先启动该客户端并登录后重试。若提示缺少 `sqlite3`，数据库读取方式需要该命令，也可改用网页登录添加。
- **点击切换没有生效**：切换需要在应用内确认弹窗中继续；如果退出、凭据更新或启动失败，界面会显示具体错误，可结合运行日志排查。
- **圆环没有显示数字**：先检查监控开关与本地统计接口是否可用。未知或接口失联会单独显示，不会作为 0% 处理。

## 使用方式

### 下载已编译应用

前往 [GitHub Releases](https://github.com/shallFun4Learning/AntigravityPlusPlus/releases)，选择 Windows x64、macOS Apple Silicon 或 macOS Intel 对应的 ZIP。Windows 完整解压后运行 `AntigravityPlusPlus.exe`；macOS 解压后打开 `Antigravity++.app`。macOS 包目前为 Beta，尚未经过 Apple 公证。

每次发布同时提供 `SHA256SUMS.txt`，可用于校验下载文件。标有 **Pre-release** 的版本由主线自动构建，供体验和反馈。

### 从源码运行

需要 Node.js 22 或更高版本：

```bash
npm ci
npm start
```

启动器会在本地启动服务并输出访问地址。开发调试时可以使用浏览器打开该地址。

### 运行检查

```bash
npm run check
npm test
```

测试使用模拟接口和隔离数据目录，不会启动真实的 Antigravity 进程。
数据库集成测试需要 `sqlite3` 命令；macOS 通常已自带，Windows 开发环境可通过 `choco install sqlite` 安装。GitHub Actions 会自动准备该依赖。

### 构建 macOS App

以 Apple Silicon 为例：

```bash
npm ci
npm run check
npm test
node scripts/prepare-tauri.cjs aarch64-apple-darwin
npx --yes @tauri-apps/cli@2 build --target aarch64-apple-darwin --bundles app
```

Intel macOS 使用 `x86_64-apple-darwin`，Windows 使用 `x86_64-pc-windows-msvc`。构建原生应用还需要对应平台的 Rust 工具链和系统构建依赖。

## 项目结构

| 目录 | 作用 |
| --- | --- |
| `core/` | 会话、设置、加密账号库、OAuth 和事件基础设施 |
| `features/` | 登录回调、客户端凭据、代理、汉化、上下文和额度监控 |
| `adapters/desktop/` | 客户端发现和进程管理，桌面版与 IDE 的 CDP 和语言服务适配 |
| `desktop/` | 应用组装、本地 API 和宿主通信 |
| `ui/` | 启动器界面和交互逻辑 |
| `src-tauri/` | Tauri 原生外壳、托盘和应用打包配置 |
| `test/` | 单元测试、集成测试和浏览器回归测试 |

## 更新与发布

项目的更新清单位于 `update-manifest.json`，默认从 Antigravity++ 自己的 `main` 分支读取经过校验的字典和运行时资源。原生外壳更新需要下载新的完整应用包；后台和界面资源可以通过热更新获取。

构建与发布由 GitHub Actions 完成，流程会执行 JavaScript 检查、完整测试、浏览器回归测试和 Tauri 多平台构建。Windows x64、macOS Apple Silicon、macOS Intel 三个平台全部成功后，才会创建 Release 并附上完整应用包和 SHA-256 校验和；任何一个平台失败都会停止发布。

- 推送到 `main` 会自动发布 `v0.1.11-preview.<构建序号>` 形式的预览版，版本前缀取自当前 `package.json`。
- 在 `main` 上手动运行工作流：同样构建并发布一个预览版。
- 推送 `v<版本号>` 标签：自动发布对应版本；带 `beta` 等后缀的版本仍标为预览版。标签必须与 `package.json`、`package-lock.json`、Tauri 配置和 Cargo 中的版本一致。

发布说明来自 `CHANGELOG.md` 对应版本。发布先在草稿中上传全部附件，完成后才公开；重跑工作流可继续未完成的草稿，已公开的版本会保留原有产物。

## 贡献

欢迎提交 Issue、改进建议和代码贡献。提交代码前请运行：

```bash
npm run check
npm test
```

涉及界面、启动流程或额度显示的改动，请同时说明测试平台、Antigravity 目标类型和复现步骤。

## 致谢

- 本项目在 [EasyAntigravity Lite](https://github.com/DSDS-CMHL/EasyAntigravity) 的基础上继续开发；相关第三方代码与许可见 [THIRD-PARTY-NOTICES.md](https://github.com/shallFun4Learning/AntigravityPlusPlus/blob/main/THIRD-PARTY-NOTICES.md)。
- 汉化词典感谢社区整理与维护，其中包括 [nicktan @ linux.do](https://linux.do/t/topic/2896116)。
- 上下文监控参考 [Antigrative Dashboard / AG Pulse](https://github.com/ATtacK030130/antigrative-dashboard)，部分界面汉化参考 [AGY Context Dashboard](https://github.com/wycocoyu/agy-context-dashboard/pull/339)。相关部分遵循 MIT 协议。
- 多账号管理的功能设计与客户端凭据兼容性研究参考 [Antigravity-Manager](https://github.com/lbjlaq/Antigravity-Manager)，感谢 lbjlaq 及其贡献者；AntigravityPlusPlus 按自身架构独立适配，原项目许可证说明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 许可证

Antigravity++ 使用 [MIT License](LICENSE) 发布。

本项目与 Google 官方无关，不提供代理节点。使用前请遵守相关软件、服务和所在地区的适用条款。
