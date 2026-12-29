# 安全策略 / Security Policy

## 支持版本 / Supported versions

Switchboard 当前处于快速迭代阶段，安全修复优先落在最新发布版本（当前为 `0.1.0`）与 `main` 分支。建议始终使用最新 Release 或最新源码构建。

## 本地优先安全模型 / Local-first security model

Switchboard 的设计前提是：**所有编排、凭据与代码隔离均在用户本机完成，不依赖云端中转服务**。

- **凭据加密存储（Windows DPAPI）**：直连 LLM API Key、GitHub / Linear 等外部集成 Token 均通过 Windows DPAPI（`LocalSecretStore`）加密后落盘到 `%LOCALAPPDATA%\Switchboard\`，不会写入业务仓库或 SQLite 事件库。
- **密钥脱敏回显**：前端与状态快照仅暴露脱敏提示（如 `sk-x...1234`），绝不回传完整明文 Key；测试连接报错同样经过脱敏处理。
- **零命令行令牌注入**：Claude Code / Codex 等无头执行模式通过会话级临时 MCP 配置文件传递凭据，配置随进程退出清理，绝不污染用户全局 CLI 配置，也不把令牌拼进命令行参数。
- **Worktree 隔离与路径围栏**：Worker 与内置 `api-agent` 的文件读写、编辑与命令执行限定在隔离的 Git Worktree 与项目目录围栏内，并拦截越界路径与悬空符号链接；协调者与审查者默认只读。
- **权限审批与 Git 护栏**：分级权限模式（`GRADED` / `SUPERVISED` 等）对高危命令、越界写入与合并操作挂起人工审批卡；Worker 分支默认禁止直接 `git push`，合并主分支与推送远端由受控编排流程接管。
- **本地服务认证**：内嵌 HTTP/WebSocket 服务仅监听 `127.0.0.1`，请求必须携带启动时生成的 Bearer Token 并校验 Origin；MCP 端点仅接受按会话签发的临时角色 Token。

## 用户侧建议 / Recommendations for users

1. 仅从你信任的官方 GitHub Release 页面或自行从源码构建获取安装包，并使用 `SHA256SUMS.txt` 校验完整性。
2. 只在「模型协作策略」中勾选你信任且已授权的模型与 CLI 白名单，合理控制 API 调用预算。
3. 定期清理不再使用的 API Key 与渠道配置；若怀疑 Key 泄露，请立即前往对应厂商控制台轮换密钥。

## 汇报安全漏洞 / Reporting a vulnerability

**请不要通过公开 GitHub Issue 报告安全漏洞。**

请使用 GitHub 官方私密安全公告渠道提交报告：
[New security advisory](https://github.com/Grey1ng/switchboard/security/advisories/new)

请在报告中尽量包含：
- 受影响的版本或 Commit；
- 漏洞类型与影响范围（如密钥泄露、路径逃逸、权限绕过等）；
- 可复现的最小步骤或概念验证（PoC）；
- 可行的缓解或修复建议。

我们会在收到报告后尽快确认并跟进修复。感谢你的负责任披露！
