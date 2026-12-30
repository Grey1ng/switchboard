<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/masters/switchboard-lockup-horizontal-reversed.svg" />
    <img src="./docs/brand/masters/switchboard-lockup-horizontal.svg" alt="Switchboard" width="420" />
  </picture>

  <p><strong>本地优先 · Windows 原生 · 多 Agent 协同研发工作台</strong></p>

  <p>简体中文 | <a href="./README.en.md">English</a></p>

  <p>
    <a href="https://grey1ng.github.io/switchboard/"><img src="https://img.shields.io/badge/Website-switchboard-1c1c21.svg" alt="Official Website" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2"><img src="https://img.shields.io/badge/Platform-Windows%2010%20%26%2011-0078D4.svg" alt="Platform: Windows 10 & 11" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24-339933.svg" alt="Node.js 24" /></a>
    <a href="https://github.com/Grey1ng/switchboard/actions/workflows/ci.yml"><img src="https://github.com/Grey1ng/switchboard/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  </p>

  <p>
    <a href="https://github.com/Grey1ng/switchboard/releases/latest"><strong>下载 Windows 版（v0.1.2）</strong></a>
    &nbsp;·&nbsp;
    <a href="https://grey1ng.github.io/switchboard/">访问产品官网</a>
    &nbsp;·&nbsp;
    <a href="#快速入门">3 分钟快速入门</a>
    &nbsp;·&nbsp;
    <a href="https://github.com/Grey1ng/switchboard/discussions">社区讨论（Discussions）</a>
  </p>
</div>

---

Switchboard 是一个运行在你本机的多 Agent 协同研发平台：你只与「总控」对话描述目标，总控自动拆解任务卡、按难度与模型编程榜挑选执行引擎和模型、派发任务到隔离的 Git Worktree、驱动验证命令并亲自审查验收，全程无需你在多个终端与聊天窗口之间复制粘贴。

<p align="center">
  <img src="./docs/screenshots/demo.gif" alt="Switchboard 26 秒实机演示：输入目标、总控拆卡选派、隔离 Worktree 验证与总控自动复审合入" width="100%" />
  <br />
  <sub>26 秒实机闭环演示：输入目标 → 总控拆卡并跨引擎选派（Antigravity + Qoder CN）→ 批准派发 → 隔离 Worktree 验证 → 总控自动复审 PASS → 双卡合入待终审</sub>
</p>

## 为什么需要 Switchboard

当你同时使用多个 AI 编程工具（不同 CLI、不同模型 API、桌面端 Agent）时，往往会遇到四个典型痛点：

1. **工具割裂、人工当总线**：在多个终端窗口之间来回切换、复制上下文、粘贴执行结果，注意力被调度琐事消耗。
2. **并发改坏主分支**：多个 Agent 同时修改同一份代码，互相覆盖、编译冲突，出错后难以定位与回滚。
3. **上下文失忆与模型错配**：换个窗口就丢失需求背景与验收结论；简单任务误烧了昂贵模型额度，或错误模型池被误用。
4. **安全与权限失控**：无人看管的 Agent 执行高危 Shell 命令、越界写文件或误推远端分支，API Key 明文散落在配置和日志里。

Switchboard 的解法是把「派单—隔离执行—自动验证—总控复审—合入」做成一条本地闭环流水线，并用权限策略与凭据加密把安全边界写进代码。

## 产品实景

### 总控工作台（对话拆卡 · 执行轨迹 · 派单进度）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/workbench-dark.png" />
  <img src="./docs/screenshots/workbench-light.png" alt="Switchboard 总控工作台" />
</picture>

### 策略、模型 API 提供商与引擎管理（亮暗双主题自适应）

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/settings-dark.png" />
  <img src="./docs/screenshots/settings-light.png" alt="Switchboard 设置页" />
</picture>

## 核心能力

### 1. 总控自主拆卡、派单与验收闭环
- 你只指定总控（CLI 或直连 API）与可用执行池，总控按任务难度和 AIHOT 编程大模型排行榜自动为每张任务卡选择 `providerId + model + effort` 并给出选择理由。
- 计划经你确认（或开启自动批准）后，自动下发 Worker → 执行仓库验证命令 → 唤醒总控亲自审查验收（通过合入集成分支，或打回原 Worker / 换模型重派）。
- 支持 `GRADED`、`SUPERVISED` 等权限模式与高危操作人工审批卡；内置熔断看门狗（连续审查拒绝、连续报错、进程崩溃或长时间静默自动暂停上报）。

### 2. Git Worktree 隔离、冲突自愈与可回滚 Checkpoint
- 每个 Run 拥有独立集成分支，每个任务在独立 Git Worktree 中执行，多 Run 可并发推进互不污染主分支。
- 自动检测并隔离解决合并冲突；Git 分支与任务 DAG 原子联动的 Checkpoint 回滚（先停活跃任务、保留快照与代码分支）。
- Worker 默认禁止直接 `git push` 或越界写仓库；支持基准分支漂移检测与同步。

### 3. 11 家内置 CLI + 一键安装 + 自定义 ACP
- **11 家内置 CLI**：Antigravity CLI (`agy`)、Qoder CN CLI、Qoder CLI、WorkBuddy / CodeBuddy、豆包 CLI、TRAE 桌面端合规桥接、Claude Code、Codex CLI、OpenCode、Gemini CLI、DeepSeek Harness (`dsh`)。
- **双模自适应**：Claude Code / Codex 支持原版无头执行（会话级临时 MCP 配置注入，零命令行令牌、退出必清）与检测到 ACP 适配器自动升格双向 ACP。
- **一键安装**：对未安装的 npm 分发 CLI 提供官方白名单一键安装、实时日志与取消杀进程树，装完自动重新探测模型与思考强度。
- **自定义 ACP 扩展**（`custom-acp:<slug>`）：接入任意兼容 Agent Client Protocol 的本地 CLI，支持连通测试与引用保护。

### 4. 13 类直连 LLM API + Windows DPAPI + 内置全能 `api-agent`
- **13 类厂商预设**：OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、Moonshot · Kimi、智谱 AI、火山引擎、Ollama、AIHubMix、Azure OpenAI、Cloudflare AI Gateway、自定义 OpenAI 兼容接口。
- **密钥零明文**：API Key 全部经 Windows DPAPI 加密落盘，前端只展示脱敏提示（如 `sk-d...8f3a`），支持远端拉取 `/models` 或 Ollama `/api/tags` 并匹配 AIHOT 榜分。
- **内置 `api-agent`**：基于 Vercel AI SDK 的完整工具型 Agent，具备 Worktree 内读写/编辑/搜索/命令执行工具、路径与符号链接围栏、权限审批卡挂起与取消杀树、进程内直绑 MCP 协作工具与上下文预算裁剪——无需安装任何外部 CLI 即可担任总控或执行 Worker，并与所有外部 CLI 在同一策略中自由混编。

### 5. 模型协作策略（Collaboration Strategy）
- 将「总控 CLI/模型/思考强度 + 可用执行池 + 按引擎划分的模型白名单 + 权限模式 + 是否自动批准计划」沉淀为可复用的一等策略实体。
- 项目通过 `strategyId` 动态联动策略，修改策略实时同步到关联项目（不打断进行中的 Run）；删除被引用策略自动拦截并提示。

### 6. 原生 ConPTY 终端、Diff 逐行批注与对话体验
- 内嵌基于 ConPTY 的原生终端与 `xterm.js` 多标签面板，直接附着到任务 Worktree。
- 代码改动支持 Diff 逐行批注并打包打回 Worker 修改；PR 创建后保持 `PR_OPEN` 活跃态持续追踪 CI 结果。
- 按轮次持久化对话时间线、默认收起的聚合执行轨迹、GFM Markdown / 代码高亮 / 安全 SVG 预览、`/` 命令补全、`@` 仓库文件检索与实时 Token 用量展示。

### 7. 外部需求与记忆集成
- 支持从 GitHub Issues（`gh` CLI）与 Linear 导入需求生成任务卡，支持状态回写与 PR 关联。
- 内置按项目维护的 Markdown 共享记忆，默认保存在系统本地数据目录（`%LOCALAPPDATA%\Switchboard\`），绝不污染业务仓库 Git 历史，可选开启 `.agent-collab/` 热镜像。

## 架构概览

```text
┌──────────────────────────────────────────────────────────────┐
│  Electron 桌面端 (Windows)        或        浏览器 Web 工作台   │
│  React 19 · shadcn/ui · xterm.js · 亮暗双主题                  │
└─────────────────────────────┬────────────────────────────────┘
                              │ HTTP + WebSocket (Bearer Token)
┌─────────────────────────────▼────────────────────────────────┐
│  apps/server · 本地编排内核 (仅监听 127.0.0.1)                  │
│  事件溯源 + SQLite WAL 投影 · Outbox 调度 · 权限策略引擎        │
│  ┌───────────────┐  ┌──────────────────┐  ┌────────────────┐  │
│  │ 总控会话运行时 │  │ Git Worktree 引擎 │  │ MCP 协作总线    │  │
│  │ ACP / Headless│  │ Checkpoint/解冲   │  │ 任务/交接/审查  │  │
│  │ api-agent     │  │ 防误推护栏        │  │ 会话级 Token   │  │
│  └───────┬───────┘  └──────────────────┘  └────────────────┘  │
└──────────┼───────────────────────────────────────────────────┘
           │ 原生 ACP / 无头子进程 / Vercel AI SDK 直连
┌──────────▼───────────────────────────────────────────────────┐
│  11 家内置 CLI · custom-acp:* 自定义 CLI · api:* 直连 API 渠道  │
└──────────────────────────────────────────────────────────────┘
```

Monorepo 结构：`apps/server`（服务端内核）、`apps/web`（Web 前端）、`apps/desktop`（Electron 桌面端与离线分装）、`packages/contracts`（共享 Zod 契约与事件投影）、`packages/acp-client`（ACP 客户端）、`packages/mcp-bus`（MCP 总线）、`packages/client-runtime`（前端运行时客户端）。

## 快速入门

### 前置要求

- **Windows 10 或 Windows 11**（当前首发原生平台）。
- 源码运行需要 **Node.js >= 24** 与 **pnpm 11**；直接安装桌面端无需预装 Node。
- 若使用外部编程 CLI，可直接在设置页一键安装支持的 npm CLI，或自行安装对应官方 CLI；使用直连 API 渠道则只需填入厂商 API Key（Ollama 本机模型可免 Key）。

### 通道一：下载 Windows 桌面端（推荐）

前往 [GitHub Releases · v0.1.2](https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2) 或 [Switchboard 官网](https://grey1ng.github.io/switchboard/) 下载以下任一产物：

| 文件 | 说明 |
|---|---|
| `Switchboard.Setup.0.1.2.exe` | NSIS 安装包（推荐）：标准安装向导，自动创建快捷方式并集成系统托盘，支持后续版本客户端内一键更新。 |
| `Switchboard-0.1.2-win-x64-portable.zip` | 绿色便携版：解压后双击 `Switchboard.exe` 即可运行，不写注册表。 |
| `SHA256SUMS.txt` | 上述安装包与压缩包的 SHA-256 校验清单。 |

**关于未签名安装包与 SmartScreen 提示**：当前版本未购买商业 EV 代码签名证书，首次运行 `.exe` 时 Windows SmartScreen 可能显示「Windows 已保护你的电脑」。确认文件来源与哈希无误后，点击 **「更多信息」→「仍要运行」** 即可正常安装。

**使用 `SHA256SUMS.txt` 校验下载完整性**：将 `SHA256SUMS.txt` 与安装包放在同一目录，在 PowerShell 中执行：

```powershell
# 查看安装包的实际 SHA-256 并与 SHA256SUMS.txt 对照
Get-FileHash -Algorithm SHA256 ".\Switchboard.Setup.0.1.2.exe"
Get-Content .\SHA256SUMS.txt

# 或使用 Windows 自带 certutil
certutil -hashfile ".\Switchboard.Setup.0.1.2.exe" SHA256
```

### 通道二：从源码本地运行

```bash
# 1. 克隆仓库并安装依赖
git clone https://github.com/Grey1ng/switchboard.git
cd switchboard
pnpm install --frozen-lockfile

# 2. 构建全部包与前端产物
pnpm build
```

**方式 A：源码启动桌面端（Electron）**

```bash
pnpm dev:desktop
```

**方式 B：Web 模式运行**

```bash
# 终端 1：启动本地服务端（默认 4310，被占用会自动顺延并打印直连地址）
pnpm dev:server

# 终端 2：启动 Vite 前端开发服务器（127.0.0.1:5173）
pnpm dev:web
```

浏览器打开终端 1 输出的 **Quick connect URL**（形如 `http://localhost:5173/?serverUrl=http://127.0.0.1:4310&token=...`）即可自动免填连接；也可以直接访问 `http://127.0.0.1:5173`，在「设置 → 本地服务连接设置」中填入服务端打印的地址与 Access Token。

> 提示：运行数据（SQLite 事件库、DPAPI 加密凭据、共享记忆、缓存）默认存储在 `%LOCALAPPDATA%\Switchboard\`，不会写入你打开的业务仓库。你可以直接在应用内通过「新建项目」选择本地代码文件夹开始协作。

## 平台支持与路线图

- **当前首发平台**：Windows 10 / Windows 11（x64）原生深度打磨。
  - 依赖 Windows 特有能力的模块包括：ConPTY 终端、Windows DPAPI 凭据加密、系统托盘与无边框窗口、PowerShell / `Compress-Archive` 打包与 Windows `.cmd` 零壳解包。
- **macOS / Linux 路线图**：
  - 当前服务端与 Web 前端主体为纯 TypeScript，但终端、凭据加密与桌面打包路径尚未做跨平台适配，暂未提供 macOS / Linux 安装包，也不保证直接运行无误。
  - 后续计划抽象跨平台凭据存储（如 macOS Keychain / Linux Secret Service）与 PTY 实现，并补充 macOS / Linux 桌面构建流水线。欢迎通过 Issue 或 PR 参与讨论。

## 文档与社区

- 社区讨论与问答：[GitHub Discussions](https://github.com/Grey1ng/switchboard/discussions)
- 更新日志：[CHANGELOG.md](./CHANGELOG.md)
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)
- 安全策略与漏洞报告：[SECURITY.md](./SECURITY.md)
- 开源协议：[LICENSE](./LICENSE)（MIT License，Copyright (c) 2026 Grey1ng）
