import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killProcessTree } from '@switchboard/acp-client';
import {
  BUILTIN_CLI_PROVIDER_IDS,
  type BuiltinCliProviderId,
  type CliProviderId,
  type ProviderInstallJob,
  type ProviderInstallSpec,
  type ProviderInstallVariant,
} from '@switchboard/contracts';
import { unwrapWindowsCmdShim } from '../runtime/cmd-unwrap.js';
import { clearSyncWhereCache } from './provider-health.js';

type SpawnImpl = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface ProviderInstallerOptions {
  npmCommandResolver?: () => string | undefined;
  spawnImpl?: SpawnImpl;
  timeoutMs?: number;
  onInstallSucceeded?: () => void;
}

const MAX_LOG_CHARS = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const ANSI_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/gu;

const DUAL_PACKAGES = {
  claude: {
    default: ['@anthropic-ai/claude-code', '@zed-industries/claude-agent-acp'],
    cli_only: ['@anthropic-ai/claude-code'],
    acp_only: ['@zed-industries/claude-agent-acp'],
  },
  codex: {
    default: ['@openai/codex', '@agentclientprotocol/codex-acp'],
    cli_only: ['@openai/codex'],
    acp_only: ['@agentclientprotocol/codex-acp'],
  },
} as const;

function npmSpec(
  providerId: BuiltinCliProviderId,
  packages: readonly string[],
  note: string,
  acpUpgradePackages?: readonly string[],
): ProviderInstallSpec {
  return {
    providerId,
    method: 'npm',
    packages: [...packages],
    ...(acpUpgradePackages ? { acpUpgradePackages: [...acpUpgradePackages] } : {}),
    commandPreview: `npm install -g ${packages.join(' ')}`,
    note,
  };
}

const STATIC_SPECS: Record<BuiltinCliProviderId, ProviderInstallSpec> = {
  agy: {
    providerId: 'agy',
    method: 'manual',
    packages: [],
    commandPreview: '从 Antigravity 官网下载官方安装器',
    downloadUrl: 'https://antigravity.google/',
    note: 'Antigravity（agy）通过官方安装器分发，请前往官网下载安装后点击「重新探测」。',
  },
  qoderclicn: npmSpec(
    'qoderclicn',
    ['@qodercn-ai/qoderclicn'],
    '安装 Qoder CN CLI，支持原生 ACP 与总控调度。',
  ),
  qodercli: npmSpec(
    'qodercli',
    ['@qoder-ai/qodercli'],
    '安装 Qoder CLI 国际版，支持原生 ACP 与总控调度。',
  ),
  workbuddy: npmSpec(
    'workbuddy',
    ['@tencent-ai/codebuddy-code'],
    '安装腾讯 CodeBuddy / WorkBuddy 官方 CLI，免费模型开箱可用。',
  ),
  doubao: npmSpec(
    'doubao',
    ['@bytedance/doubao-cli'],
    '安装豆包官方 CLI，通过内置 MCP 桥接执行协作任务。',
  ),
  claude: npmSpec(
    'claude',
    DUAL_PACKAGES.claude.default,
    '默认一并安装官方 Claude Code CLI 与官方 ACP 适配器，装完即可担任总控；也可单独安装 CLI 或仅补装 ACP 适配器。',
    DUAL_PACKAGES.claude.acp_only.slice(),
  ),
  codex: npmSpec(
    'codex',
    DUAL_PACKAGES.codex.default,
    '默认一并安装官方 Codex CLI 与官方 ACP 适配器，装完即可担任总控；也可单独安装 CLI 或仅补装 ACP 适配器。',
    DUAL_PACKAGES.codex.acp_only.slice(),
  ),
  opencode: npmSpec(
    'opencode',
    ['@opencode/cli'],
    '安装 OpenCode 官方 CLI，支持原生 ACP 与总控调度。',
  ),
  gemini: npmSpec(
    'gemini',
    ['@google/gemini-cli'],
    '安装 Google Gemini CLI，支持原生 ACP 与总控调度。',
  ),
  dsh: npmSpec(
    'dsh',
    ['@deepseek-ai/dsh'],
    '安装 DeepSeek Harness（dsh），支持原生 ACP 与总控调度。',
  ),
  trae: {
    providerId: 'trae',
    method: 'manual',
    packages: [],
    commandPreview: '从 TRAE 官网下载桌面端安装器',
    downloadUrl: 'https://www.trae.cn/',
    note: 'TRAE 为桌面客户端桥接引擎，请前往官网下载桌面端，安装后在下方按 3 步合规引导接入。',
  },
};

interface RunningControl {
  child?: ChildProcess;
  killPromise?: Promise<void>;
  timer?: NodeJS.Timeout;
}

function defaultResolveNpmCommand(): string | undefined {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  const dirs = raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ''))
    .filter(Boolean);
  const names = process.platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function buildZeroShellCommand(
  npmPath: string,
  packages: readonly string[],
): { command: string; args: string[] } {
  const npmArgs = ['install', '-g', '--no-audit', '--no-fund', ...packages];
  const unwrapped = unwrapWindowsCmdShim(npmPath, npmArgs);
  if (!unwrapped.unwrapped && process.platform === 'win32' && /\.(cmd|bat)$/iu.test(npmPath)) {
    // npm.cmd 内部使用 %NPM_CLI_JS% 变量，通用 shim 解包无法展开时直接定位 npm-cli.js 走 node.exe。
    for (const baseDir of [path.dirname(path.resolve(npmPath)), path.dirname(process.execPath)]) {
      const cli = path.join(baseDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (fs.existsSync(cli)) return { command: process.execPath, args: [cli, ...npmArgs] };
    }
  }
  return { command: unwrapped.command, args: unwrapped.args };
}

export class ProviderInstallerService {
  private readonly options: ProviderInstallerOptions;
  private readonly jobs = new Map<string, ProviderInstallJob>();
  private readonly runningByProvider = new Map<string, string>();
  private readonly controls = new Map<string, RunningControl>();
  private seq = 0;

  constructor(options: ProviderInstallerOptions = {}) {
    this.options = options;
  }

  getInstallSpecs(): ProviderInstallSpec[] {
    return BUILTIN_CLI_PROVIDER_IDS.map((id) => STATIC_SPECS[id]);
  }

  getJob(jobId: string): ProviderInstallJob | undefined {
    return this.jobs.get(jobId);
  }

  startInstall(
    providerId: CliProviderId,
    variant: ProviderInstallVariant = 'default',
  ): ProviderInstallJob {
    const spec =
      typeof providerId === 'string' && Object.hasOwn(STATIC_SPECS, providerId)
        ? STATIC_SPECS[providerId as BuiltinCliProviderId]
        : undefined;
    if (!spec) {
      throw new Error(`引擎 ${String(providerId)} 不在官方内置安装白名单内，拒绝安装`);
    }
    if (spec.method !== 'npm') {
      throw new Error(`${spec.providerId} 不支持 npm 一键安装。${spec.note}`);
    }
    let packages: string[];
    if (providerId === 'claude' || providerId === 'codex') {
      const table = DUAL_PACKAGES[providerId] as Record<string, readonly string[]>;
      const selected = table[variant];
      if (!selected) throw new Error(`引擎 ${providerId} 不支持安装档位 ${String(variant)}`);
      packages = [...selected];
    } else {
      if (variant !== 'default') {
        throw new Error(`引擎 ${providerId} 仅支持 default 安装档位`);
      }
      packages = [...spec.packages];
    }

    const existingId = this.runningByProvider.get(providerId);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing?.status === 'running') return existing;
    }

    const npmPath = (this.options.npmCommandResolver ?? defaultResolveNpmCommand)();
    if (!npmPath) {
      throw new Error('本机未检测到 npm，请先安装 Node.js 18+ 后重试');
    }

    const commandPreview = `npm install -g ${packages.join(' ')}`;
    const job: ProviderInstallJob = {
      id: `pinst-${Date.now()}-${++this.seq}`,
      providerId,
      variant,
      packages,
      commandPreview,
      status: 'running',
      logs: '',
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.runningByProvider.set(providerId, job.id);

    const ctrl: RunningControl = {};
    this.controls.set(job.id, ctrl);
    const appendLog = (chunk: unknown) => {
      const clean = String(chunk).replace(ANSI_RE, '');
      if (!clean) return;
      job.logs = (job.logs + clean).slice(-MAX_LOG_CHARS);
    };

    const spawnImpl = this.options.spawnImpl ?? nodeSpawn;
    const target = buildZeroShellCommand(npmPath, packages);
    let child: ChildProcess;
    try {
      child = spawnImpl(target.command, target.args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.finalize(job, {
        status: 'failed',
        error: `启动 npm 安装失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return job;
    }

    ctrl.child = child;
    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);
    child.on('error', (err) => {
      appendLog(`\n${err.message}\n`);
      this.finalize(job, { status: 'failed', error: err.message });
    });
    child.on('exit', (code) => {
      this.handleExit(job, code, appendLog);
    });
    child.on('close', (code) => {
      this.handleExit(job, code, appendLog);
    });

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    ctrl.timer = setTimeout(() => {
      if (job.status !== 'running') return;
      appendLog(`\n安装超时（${Math.round(timeoutMs / 1000)} 秒），已终止进程树\n`);
      this.finalize(job, { status: 'failed', error: '安装超时，已自动终止安装进程' });
      ctrl.killPromise = killProcessTree(child.pid);
    }, timeoutMs);

    return job;
  }

  cancel(jobId: string): ProviderInstallJob | undefined {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return job;
    const ctrl = this.controls.get(jobId);
    job.logs = `${job.logs}${job.logs ? '\n' : ''}[Switchboard] 已取消安装并清理子进程树`.slice(-MAX_LOG_CHARS);
    this.finalize(job, { status: 'cancelled' });
    if (ctrl?.child) {
      ctrl.killPromise = killProcessTree(ctrl.child.pid);
    }
    return job;
  }

  async dispose(): Promise<void> {
    const kills: Promise<void>[] = [];
    for (const job of [...this.jobs.values()]) {
      if (job.status === 'running') this.cancel(job.id);
    }
    for (const ctrl of this.controls.values()) {
      if (ctrl.killPromise) kills.push(ctrl.killPromise);
    }
    await Promise.allSettled(kills);
  }

  private handleExit(
    job: ProviderInstallJob,
    code: number | null,
    appendLog: (chunk: unknown) => void,
  ): void {
    if (job.status !== 'running') return;
    if (code === 0) {
      this.finalize(job, { status: 'succeeded', exitCode: 0 });
      try {
        clearSyncWhereCache();
        this.options.onInstallSucceeded?.();
      } catch {
        // 缓存失效失败不影响安装结果本身
      }
      return;
    }
    const exitCode = typeof code === 'number' ? code : -1;
    appendLog(`\nnpm 安装退出码：${exitCode}\n`);
    this.finalize(job, {
      status: 'failed',
      ...(typeof code === 'number' ? { exitCode: code } : {}),
      error: `npm 安装失败（退出码 ${exitCode}），请查看上方安装日志`,
    });
  }

  private finalize(
    job: ProviderInstallJob,
    patch: { status: 'succeeded' | 'failed' | 'cancelled'; exitCode?: number; error?: string },
  ): void {
    if (job.status !== 'running') return;
    const ctrl = this.controls.get(job.id);
    if (ctrl?.timer) clearTimeout(ctrl.timer);
    this.controls.delete(job.id);
    if (this.runningByProvider.get(job.providerId) === job.id) {
      this.runningByProvider.delete(job.providerId);
    }
    job.status = patch.status;
    job.completedAt = new Date().toISOString();
    if (patch.exitCode !== undefined) job.exitCode = patch.exitCode;
    if (patch.error) job.error = patch.error;
  }
}
