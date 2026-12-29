# 贡献指南 / Contributing to Switchboard

感谢你愿意为 Switchboard 贡献代码、文档或问题反馈！
Thank you for considering contributing to Switchboard.

## 开发环境要求 / Prerequisites

- **操作系统**：Windows 10 或 Windows 11（当前版本深度依赖 ConPTY、Windows DPAPI 与 Windows 路径语义）
- **Node.js**：`>= 24.0.0`
- **pnpm**：`11`（与根 `package.json` 的 `packageManager` 字段保持一致）
- **Git**：最新稳定版（启用长路径支持推荐 `git config --global core.longpaths true`）
- 可选：本机安装 Chrome 或 Edge（用于运行 Playwright 端到端测试）

## 快速开始 / Local setup

```bash
git clone https://github.com/Grey1ng/switchboard.git
cd switchboard
pnpm install --frozen-lockfile
pnpm build
```

## 提交前验证 / Checks before submitting

请在提交 PR 前确保以下命令全部通过：

```bash
pnpm typecheck   # 全部 7 个 workspace 包 TypeScript 类型检查
pnpm build       # 全部包与前端生产产物构建
pnpm test        # Vitest 单元与集成测试
```

涉及桌面端、终端或浏览器交互的改动，建议额外执行：

```bash
pnpm test:e2e                 # Playwright 真浏览器端到端测试
pnpm build:desktop:dir        # 本地打包绿色桌面目录（可选验证）
```

## 代码结构与约定 / Codebase layout and conventions

- `apps/server`：本地编排内核、ACP 会话运行时、MCP 协作总线、SQLite 事件投影与 HTTP/WS 服务。
- `apps/web`：React 19 + Vite + Tailwind CSS 4 + shadcn/ui 工作台前端。
- `apps/desktop`：Electron Windows 桌面端外壳与离线分装脚本。
- `packages/contracts`：前后端共享的 Zod 契约、事件类型与纯函数投影器。
- `packages/acp-client`、`packages/mcp-bus`、`packages/client-runtime`：ACP 客户端、MCP 协作总线与前端运行时客户端。

前端约定：
- 界面文案使用简体中文，图标统一使用 Lucide 单色线性 SVG，不使用 Emoji 充当图标。
- 颜色严格使用 `shadcn/ui` 语义 Token（如 `bg-background`、`text-foreground`、`border-border`），支持亮暗双主题，禁止硬编码色值或手动 `dark:` 颜色覆写。

## 分支与 Pull Request 规范 / Branch and PR workflow

1. 从最新 `main` 切出语义化分支，例如 `feat/short-description`、`fix/issue-123`、`docs/readme-update`。
2. 保持单次 PR 聚焦一个主题，附带清晰的变更说明、动机与测试结果。
3. 新功能或缺陷修复请补充对应的 Vitest 测试；UI 改动请说明在亮色与暗色主题下的验证情况。
4. Commit message 推荐使用 Conventional Commits 风格，如 `feat(server): ...`、`fix(web): ...`、`docs: ...`。
5. 未经维护者讨论，请勿在 PR 中引入新的运行时依赖或大范围格式化无关文件。

## 汇报问题 / Reporting issues

- 普通缺陷或功能建议请通过 GitHub Issues 提交，并尽量附上复现步骤、版本号与脱敏日志。
- 安全漏洞请勿公开提交 Issue，请按 [SECURITY.md](./SECURITY.md) 中的私密渠道报告。
