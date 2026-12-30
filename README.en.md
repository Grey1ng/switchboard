<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/masters/switchboard-lockup-horizontal-reversed.svg" />
    <img src="./docs/brand/masters/switchboard-lockup-horizontal.svg" alt="Switchboard" width="420" />
  </picture>

  <p><strong>Local-first · Windows-native · Multi-agent coding orchestration workbench</strong></p>

  <p><a href="./README.md">简体中文</a> | English</p>

  <p>
    <a href="https://grey1ng.github.io/switchboard/?lang=en"><img src="https://img.shields.io/badge/Website-switchboard-1c1c21.svg" alt="Official Website" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2"><img src="https://img.shields.io/badge/Platform-Windows%2010%20%26%2011-0078D4.svg" alt="Platform: Windows 10 & 11" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-24-339933.svg" alt="Node.js 24" /></a>
    <a href="https://github.com/Grey1ng/switchboard/actions/workflows/ci.yml"><img src="https://github.com/Grey1ng/switchboard/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  </p>

  <p>
    <a href="https://github.com/Grey1ng/switchboard/releases/latest"><strong>Download for Windows (v0.1.2)</strong></a>
    &nbsp;·&nbsp;
    <a href="https://grey1ng.github.io/switchboard/?lang=en">Official Website</a>
    &nbsp;·&nbsp;
    <a href="#quick-start">3-Minute Quick Start</a>
    &nbsp;·&nbsp;
    <a href="https://github.com/Grey1ng/switchboard/discussions">Discussions</a>
  </p>
</div>

---

Switchboard is a local-first multi-agent coding orchestration platform that runs on your machine. You talk only to a **Coordinator** agent to state your goal; the Coordinator breaks work into task cards, picks execution engines and models based on task difficulty and coding leaderboards, dispatches tasks into isolated Git Worktrees, runs verification commands, and personally reviews and accepts results — with no manual copy-pasting across terminals and chat windows.

<p align="center">
  <img src="./docs/screenshots/demo.gif" alt="Switchboard 26-second live demo: goal decomposition, multi-engine dispatch, isolated Worktree verification, and autonomous coordinator review" width="100%" />
  <br />
  <sub>26-second live loop: state one goal → coordinator splits tasks across engines (Antigravity + Qoder CN) → approve plan → isolated Worktree verification → autonomous PASS reviews → merged & ready for final delivery</sub>
</p>

## Why Switchboard

When you work with multiple AI coding tools (different CLIs, model APIs, and desktop agents), you typically hit four pain points:

1. **Fragmented tools, human message bus**: Switching between terminal windows, copying context, and pasting results back and forth drains your focus.
2. **Concurrent edits breaking `main`**: Multiple agents modifying the same codebase overwrite each other or cause build conflicts that are painful to diagnose and revert.
3. **Context amnesia and model mismatch**: Switching windows loses requirements and acceptance criteria; simple tasks burn expensive model quotas, or disallowed model pools get invoked by mistake.
4. **Runaway permissions and secrets sprawl**: Unsupervised agents run risky shell commands, write outside their sandbox, or push branches accidentally, while API keys sit in plaintext config files and logs.

Switchboard turns **plan → isolated execution → automated verification → coordinator review → merge** into a closed local pipeline, enforcing security boundaries and encrypted secret storage in code.

## Screenshots

### Coordinator Workbench (Planning · Execution Trace · Dispatch Progress)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/workbench-dark.png" />
  <img src="./docs/screenshots/workbench-light.png" alt="Switchboard coordinator workbench" />
</picture>

### Strategies, API Providers and Engine Settings (Light / Dark Adaptive)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/screenshots/settings-dark.png" />
  <img src="./docs/screenshots/settings-light.png" alt="Switchboard settings view" />
</picture>

## Key Features

### 1. Autonomous Coordinator Planning, Dispatch, and Acceptance Loop
- You only choose a Coordinator (CLI or direct API) and an available execution pool. The Coordinator picks `providerId + model + effort` for each task card using task difficulty and the AIHOT coding model leaderboard, with an explicit routing rationale.
- Once a plan is approved (or auto-approval is enabled), Switchboard dispatches workers → runs repository verification commands → wakes the Coordinator to review the verdict (merge into the integration branch on pass, or send back to the same worker / re-dispatch on another model on failure).
- Permission modes (`GRADED`, `SUPERVISED`, etc.) with human approval cards for risky actions, plus a circuit-breaker watchdog (auto-pause on repeated review rejections, consecutive errors, process crashes, or prolonged inactivity).

### 2. Git Worktree Isolation, Auto Conflict Resolution, and Rollback Checkpoints
- Each Run owns an independent integration branch, and each task executes inside its own Git Worktree. Multiple Runs can progress concurrently without polluting `main`.
- Automatic detection and isolated resolution of merge conflicts; atomic Checkpoint rollback linking Git branches and the task DAG (stops active tasks first while preserving snapshots and code branches).
- Workers are blocked from direct `git push` or out-of-bounds repository writes by default, with base-branch drift detection and sync support.

### 3. 11 Built-in CLIs + One-Click Install + Custom ACP
- **11 built-in CLIs**: Antigravity CLI (`agy`), Qoder CN CLI, Qoder CLI, WorkBuddy / CodeBuddy, Doubao CLI, TRAE desktop bridge (compliant MCP bridge), Claude Code, Codex CLI, OpenCode, Gemini CLI, and DeepSeek Harness (`dsh`).
- **Dual-mode adaptation**: Claude Code and Codex work out of the box in headless mode (session-scoped temporary MCP config injection, zero command-line tokens, cleaned up on exit) and automatically upgrade to bidirectional ACP when an ACP adapter is detected.
- **One-click install**: Install supported npm-distributed CLIs from a static official whitelist directly in Settings, with live logs, cancel-to-kill process tree, and automatic model/effort re-probing.
- **Custom ACP providers** (`custom-acp:<slug>`): Connect any local CLI compatible with the Agent Client Protocol, with connection testing and reference-protected deletion.

### 4. 13 Direct LLM API Vendors + Windows DPAPI + Built-in `api-agent`
- **13 vendor presets**: OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Moonshot · Kimi, Zhipu AI, Volcengine, Ollama, AIHubMix, Azure OpenAI, Cloudflare AI Gateway, and custom OpenAI-compatible endpoints.
- **Zero plaintext secrets**: API keys are encrypted at rest with Windows DPAPI. The UI only shows masked hints (e.g. `sk-d...8f3a`). Remote model discovery (`/models` or Ollama `/api/tags`) matches AIHOT leaderboard scores automatically.
- **Built-in `api-agent`**: A full tool-using agent built on the Vercel AI SDK, with Worktree-scoped read/write/edit/search/run-command tools, path and symlink fences, permission approval cards with cancel-to-kill, in-process MCP collaboration tools, and context-budget trimming. It can serve as Coordinator or Worker without any external CLI installed, and mixes freely with external CLIs in the same strategy.

### 5. Collaboration Strategies
- Persist reusable **Collaboration Strategies** capturing coordinator engine/model/effort, execution pool, per-engine model allowlists, permission mode, and plan auto-approval.
- Projects bind to a `strategyId` dynamically: strategy edits sync to linked projects in real time (without interrupting active Runs), and deleting an in-use strategy is blocked with a clear reference message.

### 6. Native ConPTY Terminals, Inline Diff Comments, and Modern Chat UX
- Embedded native ConPTY terminals with an `xterm.js` multi-tab panel attached directly to task Worktrees.
- Inline line-by-line Diff review comments that can be dispatched back to workers as rework; after PR creation, Runs stay in an active `PR_OPEN` state polling CI checks.
- Per-turn persisted conversation timelines, collapsed-by-default aggregated tool/thinking traces, GFM Markdown with syntax highlighting and sandboxed SVG previews, `/` slash-command completion, `@` repository file search, and live token usage indicators.

### 7. External Issue and Memory Integrations
- Import GitHub Issues (via `gh` CLI) and Linear tickets directly into task cards, with optional status write-back and PR linking.
- Per-project Markdown shared memory stored by default under `%LOCALAPPDATA%\Switchboard\`, never polluting your business repository's Git history, with an optional `.agent-collab/` live mirror.

## Architecture Overview

```text
┌──────────────────────────────────────────────────────────────┐
│  Electron Desktop (Windows)         or       Browser Web UI    │
│  React 19 · shadcn/ui · xterm.js · Light / Dark themes         │
└─────────────────────────────┬────────────────────────────────┘
                              │ HTTP + WebSocket (Bearer Token)
┌─────────────────────────────▼────────────────────────────────┐
│  apps/server · Local orchestration kernel (127.0.0.1 only)     │
│  Event sourcing + SQLite WAL projection · Outbox · Policies    │
│  ┌───────────────┐  ┌──────────────────┐  ┌────────────────┐  │
│  │ Coordinator   │  │ Git Worktree     │  │ MCP bus        │  │
│  │ runtime       │  │ Checkpoint/merge │  │ tasks/handoff  │  │
│  │ ACP/Headless  │  │ push guardrails  │  │ session tokens │  │
│  │ api-agent     │  └──────────────────┘  └────────────────┘  │
│  └───────┬───────┘                                            │
└──────────┼───────────────────────────────────────────────────┘
           │ Native ACP / headless child process / Vercel AI SDK
┌──────────▼───────────────────────────────────────────────────┐
│  11 built-in CLIs · custom-acp:* CLIs · api:* direct channels  │
└──────────────────────────────────────────────────────────────┘
```

Monorepo layout: `apps/server` (orchestration server), `apps/web` (web frontend), `apps/desktop` (Electron shell and offline staging), `packages/contracts` (shared Zod schemas and event projection), `packages/acp-client` (ACP client), `packages/mcp-bus` (MCP bus), and `packages/client-runtime` (frontend runtime client).

## Quick Start

### Prerequisites

- **Windows 10 or Windows 11** (the native first-release platform).
- To run from source: **Node.js >= 24** and **pnpm 11**. Desktop installers bundle their own runtime and do not require a system Node installation.
- For external coding CLIs, use the in-app one-click installer for supported npm CLIs or install their official distributions yourself. For direct API providers, an API key from the vendor is enough (local Ollama models can work keyless).

### Option 1: Download the Windows Desktop App (Recommended)

Go to [GitHub Releases · v0.1.2](https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2) or the [Switchboard Website](https://grey1ng.github.io/switchboard/?lang=en) and grab one of the following assets:

| File | Description |
|---|---|
| `Switchboard.Setup.0.1.2.exe` | NSIS installer (recommended): guided setup with shortcuts, system tray integration, and in-app one-click updates. |
| `Switchboard-0.1.2-win-x64-portable.zip` | Portable build: extract anywhere and run `Switchboard.exe`, no registry changes. |
| `SHA256SUMS.txt` | SHA-256 checksums for both the installer and portable archive. |

**Unsigned installer & Windows SmartScreen**: Current builds are not yet signed with a commercial EV code-signing certificate, so Windows SmartScreen may show "Windows protected your PC" on first launch. After verifying the download source and SHA-256 hash, click **"More info" → "Run anyway"** to proceed.

**Verify downloads against `SHA256SUMS.txt`**: Place `SHA256SUMS.txt` in the same folder as your download and run in PowerShell:

```powershell
# Print the actual SHA-256 hash to compare with SHA256SUMS.txt
Get-FileHash -Algorithm SHA256 ".\Switchboard.Setup.0.1.2.exe"
Get-Content .\SHA256SUMS.txt

# Or use the built-in certutil tool
certutil -hashfile ".\Switchboard.Setup.0.1.2.exe" SHA256
```

### Option 2: Run from Source

```bash
# 1. Clone the repository and install dependencies
git clone https://github.com/Grey1ng/switchboard.git
cd switchboard
pnpm install --frozen-lockfile

# 2. Build all packages and web assets
pnpm build
```

**Option A: Desktop mode from source (Electron)**

```bash
pnpm dev:desktop
```

**Option B: Web mode**

```bash
# Terminal 1: start the local server (default port 4310, auto-increments if busy)
pnpm dev:server

# Terminal 2: start the Vite dev server (127.0.0.1:5173)
pnpm dev:web
```

Open the **Quick connect URL** printed by Terminal 1 (e.g. `http://localhost:5173/?serverUrl=http://127.0.0.1:4310&token=...`) in your browser for automatic sign-in. You can also visit `http://127.0.0.1:5173` directly and enter the server URL and access token under **Settings → Local server connection**.

> Runtime data (SQLite event store, DPAPI-encrypted credentials, shared memory, caches) lives under `%LOCALAPPDATA%\Switchboard\` by default and is never written into your business repositories. Use **New Project** in the app to point Switchboard at a local code folder.

## Platform Support & Roadmap

- **First-release platform**: Windows 10 / Windows 11 (x64), natively built and tested.
  - Platform-specific dependencies include ConPTY terminals, Windows DPAPI secret encryption, native system tray / frameless window chrome, PowerShell `Compress-Archive` packaging, and Windows `.cmd` shim handling.
- **macOS / Linux roadmap**:
  - Most of the server and web frontend is pure TypeScript, but terminal handling, secret encryption, and desktop packaging are currently Windows-specific. macOS and Linux desktop packages are not provided yet, and running directly on those platforms is not guaranteed to work.
  - Planned follow-ups include abstracting cross-platform secret storage (macOS Keychain / Linux Secret Service) and PTY backends, then adding macOS / Linux desktop build pipelines. Contributions and design discussions via Issues or PRs are welcome.

## Documentation & Community

- Community Q&A & ideas: [GitHub Discussions](https://github.com/Grey1ng/switchboard/discussions)
- Changelog: [CHANGELOG.md](./CHANGELOG.md)
- Contributing guide: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Security policy and vulnerability reporting: [SECURITY.md](./SECURITY.md)
- License: [LICENSE](./LICENSE) (MIT License, Copyright (c) 2026 Grey1ng)
