# 更新日志 / Changelog

本项目的所有重要变更均记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.1] - 2026-12-30

### 修复 / Fixed

- **新对话冷启动加载总控 CLI Skills**：
  - 引擎目录探测（`probeSingleProviderViaAcp`）在 `newSession` 阶段顺带采集并持久化各原生 ACP CLI 下发的 `available_commands_update`（斜杠命令 / skills）至本地目录缓存。
  - `AcpSessionRuntime` 新增「当前活跃会话 → 同引擎+同项目目录作用域缓存 → 目录持久缓存」三级回退及按 `(providerId, repoPath)` 单飞去重的轻量只读探针（不建 Worktree、不留常驻进程），新对话冷启动、软件重启与 `/new` 重置均可即时加载 CLI skills，并自动兼容项目级自定义 skills。
  - 前端总控工作台在切换协作策略更换总控 CLI 时自动重新水合对应引擎的斜杠命令。

### 新增 / Added

- **Switchboard 产品官网**：新增静态三入口 MPA 官网（`apps/site`，支持中英双语与亮暗双主题）及 GitHub Pages 自动部署工作流，线上地址：https://grey1ng.github.io/switchboard/ 。

## [0.1.0] - 2026-12-29

首个开源发布版本（产品内部研发代号 v1.4 全线能力收口）。

### 新增 / Added

- **总控自主协同闭环**：总控 CLI 负责理解需求、拆解任务卡、按难度与模型编程榜选择执行引擎与模型、派发 Worker、驱动自动验证并亲自审查验收（通过合入集成分支 / 打回返工或换模型重派），支持计划审批与全程监督两种模式。
- **多引擎运行时生态**：
  - 11 家内置 CLI：Antigravity CLI (`agy`)、Qoder CN CLI、Qoder CLI、WorkBuddy / CodeBuddy、豆包 CLI、TRAE 桌面端合规桥接、Claude Code、Codex CLI、OpenCode、Gemini CLI、DeepSeek Harness (`dsh`)。
  - 支持原生 ACP、Claude Code / Codex「无头执行 + ACP 适配器升格」双模自适应、TRAE 桌面端合规 MCP 桥接，以及未安装 CLI 的官方 npm 白名单一键安装与实时日志。
  - 自定义 ACP CLI 扩展（`custom-acp:<slug>`）：自定义命令与参数、连通测试与引用保护删除。
- **13 类直连 LLM API 与内置全能 `api-agent`**：
  - 预置 OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、Moonshot · Kimi、智谱 AI、火山引擎、Ollama、AIHubMix、Azure OpenAI、Cloudflare AI Gateway、自定义 OpenAI 兼容共 13 类厂商模板。
  - API Key 使用 Windows DPAPI 加密存储、零明文落盘与脱敏展示；支持远端拉取模型并匹配 AIHOT 编程榜得分。
  - 基于 Vercel AI SDK 的内置 `api-agent` 支持担任总控或执行 Worker / 审查者，具备隔离 Worktree 工具集、路径围栏、权限审批卡、进程内 MCP 工具与上下文预算裁剪，可与外部 CLI 混编。
- **模型协作策略（Collaboration Strategy）**：策略作为一等实体持久化，统一管理总控模型与思考强度、可用执行池、按引擎划分的模型白名单、权限模式与自动批准计划；项目动态绑定策略并支持单项目配置覆写与删除引用拦截。
- **Git Worktree 与工程安全**：多 Run 并发集成分支、自动隔离冲突解决、Git 与任务 DAG 原子联动 Checkpoint 回滚、熔断看门狗、基准分支漂移检测与 Diff 逐行批注打回。
- **原生终端与对话体验**：Worktree 原生 ConPTY 终端与 xterm.js 多标签面板；按轮次持久化时间线、聚合执行轨迹、GFM Markdown 与安全 SVG 预览、流式停止、`/` 命令与 `@` 文件补全、一体化模型与思考强度面板（含思考强度滑块）。
- **外部工程集成**：GitHub Issues 导入与 PR 创建、后台 `PR_OPEN` CI 轮询追踪、Linear 需求导入与状态回写、Markdown 共享记忆与可选仓库热镜像。
- **Windows 桌面端**：Electron 一体化桌面应用（内嵌独立 Node 24 服务端）、单实例锁、无边框沉浸标题栏、系统托盘常驻、原生文件夹选择器、Alma 石墨/亮白双主题与全站自定义选择器；提供 NSIS 安装包与免安装绿色便携包。
