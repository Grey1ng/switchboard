import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { ExternalIssue, PrCheckItem, PrStatus, RunPrSnapshot } from '@switchboard/contracts';
import { runGit, type GitExecOptions, type GitExecResult } from '../git/git-exec.js';
import { unwrapWindowsCmdShim } from '../runtime/cmd-unwrap.js';

export interface GhRunOptions {
  cwd?: string;
  input?: string;
  timeoutMs?: number;
}

export interface GhRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type GhRunner = (args: string[], options?: GhRunOptions) => Promise<GhRunResult>;

export interface GitHubCliAdapterOptions {
  ghRunner?: GhRunner;
  ghPath?: string;
  gitRunner?: (args: string[], options: GitExecOptions) => Promise<GitExecResult>;
}

export interface GitHubStatusResult {
  available: boolean;
  executablePath?: string;
  authenticated: boolean;
  account?: string;
  version?: string;
  error?: string;
  checkedAt: string;
}

export function redactGitHubTokens(text: string, extraSecrets: Array<string | undefined> = []): string {
  let out = text
    .replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, '[redacted]');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

export function parseGitHubRepoFromRemoteUrl(url: string): string | null {
  const trimmed = url.trim();
  const httpsMatch = /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu.exec(trimmed);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu.exec(trimmed);
  if (sshMatch) return `${sshMatch[1]}/${sshMatch[2]}`;
  return null;
}

function labelName(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && 'name' in raw) {
    return String((raw as { name?: unknown }).name ?? '');
  }
  return '';
}

function normalizeGitHubIssue(raw: Record<string, unknown>): ExternalIssue {
  const num = Number(raw.number);
  const rawLabels = Array.isArray(raw.labels) ? raw.labels : [];
  const assignees = Array.isArray(raw.assignees) ? raw.assignees : [];
  const firstAssignee = assignees[0];
  const assignee =
    typeof firstAssignee === 'string'
      ? firstAssignee
      : firstAssignee && typeof firstAssignee === 'object'
        ? String((firstAssignee as { login?: unknown; name?: unknown }).login ?? (firstAssignee as { name?: unknown }).name ?? '')
        : undefined;
  const rawComments = Array.isArray(raw.comments) ? raw.comments : [];
  const comments = rawComments.map((c) => {
    const item = (c ?? {}) as Record<string, unknown>;
    const authorObj = item.author as { login?: unknown } | undefined;
    return {
      author: String(authorObj?.login ?? item.author ?? 'github'),
      body: String(item.body ?? ''),
      createdAt: String(item.createdAt ?? ''),
    };
  });
  return {
    source: 'github',
    externalId: String(raw.id ?? num),
    identifier: `#${num}`,
    title: String(raw.title ?? ''),
    body: String(raw.body ?? ''),
    state: String(raw.state ?? 'OPEN'),
    ...(raw.url ? { url: String(raw.url) } : {}),
    labels: rawLabels.map(labelName).filter(Boolean),
    ...(assignee ? { assignee } : {}),
    comments,
    ...(raw.updatedAt ? { updatedAt: String(raw.updatedAt) } : {}),
  };
}

interface RollupEntry {
  raw: Record<string, unknown>;
  item: PrCheckItem;
  bucket: 'fail' | 'pending' | 'pass' | 'other';
}

function normalizeCheck(raw: Record<string, unknown>): RollupEntry {
  const name = String(raw.name ?? raw.context ?? 'check');
  const rawConclusion = String(raw.conclusion ?? raw.state ?? '').toUpperCase();
  const rawStatus = String(raw.status ?? '').toUpperCase();
  const failSet = new Set([
    'FAILURE',
    'ERROR',
    'TIMED_OUT',
    'ACTION_REQUIRED',
    'CANCELLED',
    'CANCELED',
    'STARTUP_FAILURE',
  ]);
  const pendingSet = new Set([
    'QUEUED',
    'IN_PROGRESS',
    'PENDING',
    'EXPECTED',
    'WAITING',
    'REQUESTED',
  ]);
  const passSet = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

  let bucket: RollupEntry['bucket'] = 'other';
  if (failSet.has(rawConclusion) || failSet.has(rawStatus)) bucket = 'fail';
  else if (pendingSet.has(rawConclusion) || pendingSet.has(rawStatus)) bucket = 'pending';
  else if (passSet.has(rawConclusion)) bucket = 'pass';
  else if (rawStatus === 'COMPLETED') bucket = 'pass';
  else if (rawStatus && rawStatus !== 'COMPLETED') bucket = 'pending';

  const itemStatus: PrCheckItem['status'] =
    bucket === 'fail'
      ? 'FAILING'
      : bucket === 'pending'
        ? 'PENDING'
        : bucket === 'pass'
          ? rawConclusion === 'NEUTRAL' || rawConclusion === 'SKIPPED'
            ? 'NEUTRAL'
            : 'PASSING'
          : 'NEUTRAL';

  const detailsUrlRaw = raw.detailsUrl ?? raw.targetUrl;
  return {
    raw,
    item: {
      name,
      status: itemStatus,
      ...(raw.conclusion || raw.state ? { conclusion: String(raw.conclusion ?? raw.state) } : {}),
      ...(detailsUrlRaw ? { detailsUrl: String(detailsUrlRaw) } : {}),
    },
    bucket,
  };
}

export class GitHubCliAdapter {
  private readonly injectedRunner?: GhRunner;
  private readonly explicitGhPath?: string;
  private readonly gitRunner: (args: string[], options: GitExecOptions) => Promise<GitExecResult>;
  private resolvedPathCache?: string;

  constructor(options: GitHubCliAdapterOptions = {}) {
    this.injectedRunner = options.ghRunner;
    this.explicitGhPath = options.ghPath;
    this.gitRunner = options.gitRunner ?? runGit;
  }

  resolveExecutablePath(): string {
    if (this.explicitGhPath) return this.explicitGhPath;
    if (this.resolvedPathCache) return this.resolvedPathCache;
    const standardPath = 'C:\\Program Files\\GitHub CLI\\gh.exe';
    if (process.platform === 'win32' && fs.existsSync(standardPath)) {
      this.resolvedPathCache = standardPath;
      return standardPath;
    }
    if (process.platform === 'win32') {
      try {
        const probe = spawnSync('where.exe', ['gh'], { encoding: 'utf8', windowsHide: true });
        const lines = String(probe.stdout ?? '')
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .filter(Boolean);
        const exe = lines.find((l) => /\.exe$/iu.test(l)) ?? lines[0];
        if (exe) {
          this.resolvedPathCache = exe;
          return exe;
        }
      } catch {
        // fall back to PATH lookup
      }
    }
    this.resolvedPathCache = 'gh';
    return 'gh';
  }

  private defaultRunner = async (args: string[], options: GhRunOptions = {}): Promise<GhRunResult> => {
    const resolved = this.resolveExecutablePath();
    const unwrapped = unwrapWindowsCmdShim(resolved, args);
    return new Promise<GhRunResult>((resolve, reject) => {
      let command = unwrapped.command;
      let finalArgs = unwrapped.args;
      if (
        process.platform === 'win32' &&
        !unwrapped.unwrapped &&
        /\.(cmd|bat)$/iu.test(resolved)
      ) {
        command = process.env.ComSpec || 'cmd.exe';
        finalArgs = ['/d', '/s', '/c', resolved, ...args];
      }
      const child = spawn(command, finalArgs, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GH_NO_UPDATE_NOTIFIER: '1',
          GH_PAGER: 'cat',
          PAGER: 'cat',
          GIT_TERMINAL_PROMPT: '0',
        },
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error(`gh 命令超时（${options.timeoutMs ?? 60_000}ms）`));
      }, options.timeoutMs ?? 60_000);
      timer.unref?.();

      child.stdout?.on('data', (c: Buffer | string) => {
        outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'));
      });
      child.stderr?.on('data', (c: Buffer | string) => {
        errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'));
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          exitCode: code ?? 1,
        });
        outChunks.length = 0;
        errChunks.length = 0;
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input ?? '', 'utf8');
    });
  };

  private async runGh(
    args: string[],
    options: GhRunOptions = {},
  ): Promise<GhRunResult> {
    const runner = this.injectedRunner ?? this.defaultRunner;
    return runner(args, options);
  }

  async getStatus(): Promise<GitHubStatusResult> {
    const checkedAt = new Date().toISOString();
    const executablePath = this.resolveExecutablePath();
    try {
      const versionRes = await this.runGh(['--version'], { timeoutMs: 20_000 });
      if (versionRes.exitCode !== 0) {
        return {
          available: false,
          executablePath,
          authenticated: false,
          error: redactGitHubTokens(versionRes.stderr || versionRes.stdout || 'gh --version 执行失败').slice(0, 300),
          checkedAt,
        };
      }
      const versionMatch = /gh version ([^\s]+)/iu.exec(versionRes.stdout);
      const version = versionMatch?.[1] ?? versionRes.stdout.trim().split(/\r?\n/u)[0];
      const authRes = await this.runGh(['auth', 'status'], { timeoutMs: 20_000 });
      const authOutput = `${authRes.stdout}\n${authRes.stderr}`;
      const accountMatch =
        /Logged in to \S+ account (\S+)/iu.exec(authOutput) ??
        /account ([A-Za-z0-9-]+)/iu.exec(authOutput);
      const account = accountMatch?.[1];
      const authenticated = authRes.exitCode === 0;
      return {
        available: true,
        executablePath,
        authenticated,
        ...(account ? { account: redactGitHubTokens(account) } : {}),
        ...(version ? { version } : {}),
        ...(!authenticated
          ? { error: redactGitHubTokens(authOutput.trim() || 'gh 未登录').slice(0, 300) }
          : {}),
        checkedAt,
      };
    } catch (err) {
      return {
        available: false,
        executablePath,
        authenticated: false,
        error: redactGitHubTokens(err instanceof Error ? err.message : String(err)).slice(0, 300),
        checkedAt,
      };
    }
  }

  async detectRepoFromGit(repoPath: string): Promise<string | null> {
    const res = await this.gitRunner(['remote', 'get-url', 'origin'], {
      cwd: repoPath,
      allowFailure: true,
    });
    if (res.exitCode !== 0) return null;
    return parseGitHubRepoFromRemoteUrl(res.stdout);
  }

  async listIssues(input: {
    repoPath: string;
    repo?: string;
    state?: 'open' | 'closed' | 'all' | string;
    search?: string;
    limit?: number;
  }): Promise<ExternalIssue[]> {
    const args = [
      'issue',
      'list',
      '--json',
      'number,title,body,state,url,labels,assignees,updatedAt',
      '--state',
      input.state ?? 'open',
      '--limit',
      String(input.limit ?? 30),
    ];
    if (input.repo) args.push('--repo', input.repo);
    if (input.search?.trim()) args.push('--search', input.search.trim());
    const res = await this.runGh(args, { cwd: input.repoPath, timeoutMs: 45_000 });
    if (res.exitCode !== 0) {
      throw new Error(`GitHub 查询 Issue 列表失败：${redactGitHubTokens(res.stderr || res.stdout).slice(0, 300)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.stdout || '[]');
    } catch {
      throw new Error('GitHub Issue 列表返回非 JSON 数据');
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => normalizeGitHubIssue((item ?? {}) as Record<string, unknown>));
  }

  async getIssue(input: { repoPath: string; repo?: string; number: number }): Promise<ExternalIssue> {
    const args = [
      'issue',
      'view',
      String(input.number),
      '--json',
      'number,title,body,state,url,labels,assignees,comments,updatedAt',
    ];
    if (input.repo) args.push('--repo', input.repo);
    const res = await this.runGh(args, { cwd: input.repoPath, timeoutMs: 45_000 });
    if (res.exitCode !== 0) {
      throw new Error(`GitHub 查询 Issue #${input.number} 失败：${redactGitHubTokens(res.stderr || res.stdout).slice(0, 300)}`);
    }
    const raw = JSON.parse(res.stdout || '{}') as Record<string, unknown>;
    return normalizeGitHubIssue(raw);
  }

  async createPr(input: {
    repoPath: string;
    repo?: string;
    baseBranch: string;
    headBranch: string;
    title: string;
    body: string;
    draft?: boolean;
  }): Promise<{ prNumber: number; prUrl: string }> {
    const args = [
      'pr',
      'create',
      '--base',
      input.baseBranch,
      '--head',
      input.headBranch,
      '--title',
      input.title,
      '--body-file',
      '-',
    ];
    if (input.draft) args.push('--draft');
    if (input.repo) args.push('--repo', input.repo);
    const res = await this.runGh(args, {
      cwd: input.repoPath,
      input: input.body,
      timeoutMs: 120_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`GitHub 创建 PR 失败：${redactGitHubTokens(res.stderr || res.stdout).slice(0, 400)}`);
    }
    const combined = `${res.stdout}\n${res.stderr}`;
    const urlMatch = /(https?:\/\/[^\s]+\/pull\/(\d+))/u.exec(combined);
    const prUrl = urlMatch?.[1] ?? res.stdout.trim();
    const prNumber = urlMatch?.[2] ? Number.parseInt(urlMatch[2], 10) : NaN;
    if (!Number.isInteger(prNumber) || prNumber <= 0 || !prUrl) {
      throw new Error(`无法从 gh pr create 输出中解析 PR 地址：${redactGitHubTokens(res.stdout).slice(0, 200)}`);
    }
    return { prNumber, prUrl };
  }

  async editPr(input: {
    repoPath: string;
    repo?: string;
    prNumber: number;
    title?: string;
    body?: string;
  }): Promise<{ ok: boolean; prNumber: number }> {
    const args = ['pr', 'edit', String(input.prNumber)];
    if (input.title !== undefined) args.push('--title', input.title);
    if (input.body !== undefined) args.push('--body-file', '-');
    if (input.repo) args.push('--repo', input.repo);
    const res = await this.runGh(args, {
      cwd: input.repoPath,
      input: input.body ?? '',
      timeoutMs: 120_000,
    });
    if (res.exitCode !== 0) {
      throw new Error(`GitHub 更新 PR #${input.prNumber} 失败：${redactGitHubTokens(res.stderr || res.stdout).slice(0, 400)}`);
    }
    return { ok: true, prNumber: input.prNumber };
  }

  async getPrStatus(input: {
    repoPath: string;
    repo?: string;
    prNumber: number;
    runId?: string;
  }): Promise<RunPrSnapshot> {
    const args = [
      'pr',
      'view',
      String(input.prNumber),
      '--json',
      'number,url,state,title,headRefName,baseRefName,mergeable,statusCheckRollup',
    ];
    if (input.repo) args.push('--repo', input.repo);
    const res = await this.runGh(args, { cwd: input.repoPath, timeoutMs: 45_000 });
    if (res.exitCode !== 0) {
      throw new Error(`GitHub 查询 PR #${input.prNumber} 状态失败：${redactGitHubTokens(res.stderr || res.stdout).slice(0, 300)}`);
    }
    const raw = JSON.parse(res.stdout || '{}') as Record<string, unknown>;
    const rawState = String(raw.state ?? 'OPEN').toUpperCase();
    const state: 'OPEN' | 'MERGED' | 'CLOSED' =
      rawState === 'MERGED' ? 'MERGED' : rawState === 'CLOSED' ? 'CLOSED' : 'OPEN';
    const rollupRaw = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : [];
    const rollup = rollupRaw.map((r) => normalizeCheck((r ?? {}) as Record<string, unknown>));
    const checks: PrCheckItem[] = rollup.map((r) => r.item);
    const failCount = rollup.filter((r) => r.bucket === 'fail').length;
    const pendingCount = rollup.filter((r) => r.bucket === 'pending').length;
    const passCount = rollup.filter((r) => r.bucket === 'pass').length;

    let prStatus: PrStatus = 'OPEN';
    if (state === 'MERGED') prStatus = 'MERGED';
    else if (state === 'CLOSED') prStatus = 'CLOSED';
    else if (failCount > 0) prStatus = 'CHECKS_FAILING';
    else if (pendingCount > 0) prStatus = 'CHECKS_PENDING';
    else if (passCount >= 1) prStatus = 'CHECKS_PASSING';

    return {
      runId: input.runId ?? '',
      prNumber: Number(raw.number ?? input.prNumber),
      prUrl: String(raw.url ?? ''),
      prStatus,
      state,
      ...(raw.title !== undefined ? { title: String(raw.title) } : {}),
      ...(raw.headRefName !== undefined ? { headBranch: String(raw.headRefName) } : {}),
      ...(raw.baseRefName !== undefined ? { baseBranch: String(raw.baseRefName) } : {}),
      ...(raw.mergeable !== undefined ? { mergeable: String(raw.mergeable) } : {}),
      checks,
      checkedAt: new Date().toISOString(),
    };
  }
}
