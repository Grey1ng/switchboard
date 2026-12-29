import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Checkpoint, MergeLocalStrategy, TaskStatus } from '@switchboard/contracts';
import type { CheckpointStore } from './checkpoint-store.js';
import {
  repoShort4,
  runGit,
  sanitizeAsciiSegment,
  shortHash,
  withRepoLock,
} from './git-exec.js';

export interface WorktreeManagerOptions {
  worktreeRoot?: string;
}

export interface EnsureIntegrationBranchInput {
  repoPath: string;
  branchName: string;
  baseBranch: string;
}

export interface CreateTaskWorktreeInput {
  repoPath: string;
  taskId: string;
  runId?: string;
  slot?: string;
  baseBranch: string;
  startPoint?: string;
  branchName?: string;
  initHook?: string;
  initHookTimeoutMs?: number;
}

export interface TaskWorktreeResult {
  worktreePath: string;
  branchName: string;
  headSha: string;
  gitDir: string;
  initHookResult?: { exitCode: number; stdout: string; stderr: string };
}

export interface CreateReadOnlyDetachedWorktreeInput {
  repoPath: string;
  runId: string;
  ref?: string;
  slot?: string;
}

export interface ReadOnlyWorktreeResult {
  worktreePath: string;
  commitSha: string;
  gitDir: string;
}

export interface RemoveWorktreeInput {
  repoPath: string;
  worktreePath: string;
  force?: boolean;
}

export interface MergeTaskIntoIntegrationInput {
  repoPath: string;
  projectId: string;
  runId: string;
  taskId: string;
  taskTitle: string;
  baseBranch: string;
  integrationBranch: string;
  taskBranch: string;
  taskWorktreePath?: string;
  checkpointStore: CheckpointStore;
  eventSeq?: number;
  taskStatuses?: Record<string, TaskStatus>;
}

export interface MergeTaskIntoIntegrationResult {
  outcome: 'INTEGRATED' | 'CONFLICT';
  conflictFiles: string[];
  commitSha?: string;
  preMergeCheckpoint: Checkpoint;
  postMergeCheckpoint?: Checkpoint;
  integrationWorktreePath: string;
}

export interface CreateConflictResolutionWorktreeInput {
  repoPath: string;
  runId: string;
  taskId: string;
  baseBranch?: string;
  integrationBranch: string;
  taskBranch: string;
}

export interface ConflictResolutionWorktreeResult {
  worktreePath: string;
  branchName: string;
  conflictFiles: string[];
  gitDir: string;
}

export interface InspectBaseBranchDriftInput {
  repoPath: string;
  baseBranch: string;
  integrationBranch?: string;
}

export interface InspectBaseBranchDriftResult {
  aheadCount: number;
  behindCount: number;
  drifted: boolean;
  baseSha?: string;
  integrationSha?: string;
}

export interface SyncBaseBranchIntoIntegrationInput {
  repoPath: string;
  projectId?: string;
  runId: string;
  baseBranch: string;
  integrationBranch: string;
  checkpointStore?: CheckpointStore;
}

export interface SyncBaseBranchIntoIntegrationResult {
  synced: boolean;
  alreadyUpToDate: boolean;
  behindBefore: number;
  integrationSha: string;
  backupRef?: string;
}

export class BaseSyncConflictError extends Error {
  readonly code = 'BASE_SYNC_CONFLICT';

  constructor(
    message: string,
    public readonly conflictFiles: string[],
  ) {
    super(message);
    this.name = 'BaseSyncConflictError';
  }
}

export interface MergeIntegrationIntoBaseInput {
  repoPath: string;
  projectId: string;
  runId: string;
  baseBranch: string;
  sourceBranch: string;
  strategy: MergeLocalStrategy;
  commitMessage?: string;
  checkpointStore?: CheckpointStore;
}

export interface MergeIntegrationIntoBaseResult {
  merged: true;
  strategy: MergeLocalStrategy;
  commitSha: string;
  backupRef?: string;
}

export interface PushBranchInput {
  repoPath: string;
  remote?: string;
  branch: string;
  setUpstream?: boolean;
}

export interface PushBranchResult {
  pushed: true;
  remote: string;
  branch: string;
  commitSha?: string;
}

export class MainWorktreeDirtyError extends Error {
  readonly code = 'MAIN_WORKTREE_DIRTY';

  constructor(message: string) {
    super(message);
    this.name = 'MainWorktreeDirtyError';
  }
}

export function resolveDefaultWorktreeRoot(): string {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Switchboard', 'wt');
}

function uniqueTaskSegment(taskId: string, maxLen: number): string {
  const ascii = taskId
    .replace(/[^a-zA-Z0-9_-]+/g, '')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, maxLen);
  if (/^[\x20-\x7e]+$/u.test(taskId) && ascii) {
    return ascii;
  }
  const hash = shortHash(taskId, 8);
  return ascii ? `${ascii}-${hash}` : `zh-${hash}`;
}

export class WorktreeManager {
  readonly worktreeRoot: string;

  constructor(options: WorktreeManagerOptions = {}) {
    this.worktreeRoot = options.worktreeRoot ?? resolveDefaultWorktreeRoot();
  }

  getWorktreePath(repoPath: string, slot: string): string {
    return path.join(this.worktreeRoot, repoShort4(repoPath), slot);
  }

  async revParse(repoPath: string, ref: string): Promise<string> {
    const res = await runGit(['rev-parse', `${ref}^{commit}`], { cwd: repoPath });
    return res.stdout.trim();
  }

  async getGitDir(cwd: string): Promise<string> {
    const res = await runGit(['rev-parse', '--absolute-git-dir'], { cwd });
    return path.resolve(res.stdout.trim());
  }

  private async ensureBaseRefReadyUnlocked(repoPath: string, ref: string): Promise<void> {
    const headCheck = await runGit(['rev-parse', '--verify', 'HEAD'], {
      cwd: repoPath,
      allowFailure: true,
    });
    if (headCheck.exitCode !== 0) {
      // Unborn repository (0 commits): align unborn HEAD to requested branch if applicable,
      // then create an empty initial commit without staging or modifying any user files.
      const cleanRef = ref.trim();
      if (
        cleanRef &&
        cleanRef !== 'HEAD' &&
        !cleanRef.startsWith('-') &&
        !cleanRef.includes('..') &&
        /^[a-zA-Z0-9._/-]+$/u.test(cleanRef)
      ) {
        const symRes = await runGit(['symbolic-ref', '--short', 'HEAD'], {
          cwd: repoPath,
          allowFailure: true,
        });
        const currentBranch = symRes.exitCode === 0 ? symRes.stdout.trim() : '';
        if (currentBranch !== cleanRef) {
          await runGit(['symbolic-ref', 'HEAD', `refs/heads/${cleanRef}`], {
            cwd: repoPath,
            allowFailure: true,
          });
        }
      }
      await runGit(
        [
          '-c',
          'user.name=Switchboard',
          '-c',
          'user.email=switchboard@local',
          'commit',
          '--allow-empty',
          '-m',
          'chore: initial empty commit',
        ],
        { cwd: repoPath },
      );
      return;
    }

    const refCheck = await runGit(['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: repoPath,
      allowFailure: true,
    });
    if (refCheck.exitCode !== 0) {
      const branchesRes = await runGit(
        ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
        { cwd: repoPath, allowFailure: true },
      );
      const localBranches = branchesRes.stdout
        .split(/\r?\n/u)
        .map((s) => s.trim())
        .filter(Boolean);
      const availableText =
        localBranches.length > 0 ? localBranches.join('、') : '（未检测到本地分支）';
      throw new Error(
        `基准分支或引用 "${ref}" 在目标仓库中不存在。当前仓库实际存在的本地分支：${availableText}`,
      );
    }
  }

  async ensureIntegrationBranch(input: EnsureIntegrationBranchInput): Promise<string> {
    const { repoPath, branchName, baseBranch } = input;
    return withRepoLock(repoPath, async () => {
      await this.ensureBaseRefReadyUnlocked(repoPath, baseBranch);
      const existing = await runGit(
        ['rev-parse', '--verify', `refs/heads/${branchName}`],
        { cwd: repoPath, allowFailure: true },
      );
      if (existing.exitCode !== 0) {
        await runGit(['branch', branchName, baseBranch], { cwd: repoPath });
      }
      return branchName;
    });
  }

  private async installWorktreePushGuard(worktreePath: string, defaultBaseBranch: string): Promise<void> {
    const repoRootRes = await runGit(['rev-parse', '--git-common-dir'], {
      cwd: worktreePath,
    });
    const commonDir = path.resolve(worktreePath, repoRootRes.stdout.trim());
    const repoMainRoot = path.dirname(commonDir);

    // Enable worktree-local config so hooks/config do not leak into other worktrees or main checkout.
    await runGit(['config', 'extensions.worktreeConfig', 'true'], { cwd: repoMainRoot });

    const gitDir = await this.getGitDir(worktreePath);
    const hooksDir = path.join(gitDir, 'switchboard-hooks');
    await fs.mkdir(hooksDir, { recursive: true });
    const prePushScript = [
      '#!/bin/sh',
      'if [ "$SWITCHBOARD_ALLOW_PUSH" = "1" ]; then exit 0; fi',
      'echo "Switchboard guard: git push is forbidden inside task Worktrees. Push only after human final approval via Switchboard." >&2',
      'exit 1',
      '',
    ].join('\n');
    await fs.writeFile(path.join(hooksDir, 'pre-push'), prePushScript, 'utf8');
    await runGit(['config', '--worktree', 'core.hooksPath', hooksDir], { cwd: worktreePath });

    const originCheck = await runGit(['remote', 'get-url', 'origin'], {
      cwd: worktreePath,
      allowFailure: true,
    });
    if (originCheck.exitCode === 0) {
      await runGit(
        ['config', '--worktree', 'remote.origin.pushurl', 'switchboard-disabled://push-blocked'],
        { cwd: worktreePath },
      );
    }

    // Protect base branch from accidental checkout/branch operations in worker worktree config.
    await runGit(
      ['config', '--worktree', `branch.${defaultBaseBranch}.switchboardProtected`, 'true'],
      { cwd: worktreePath },
    );
  }

  private async runInitHook(
    worktreePath: string,
    command: string,
    timeoutMs = 180_000,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, {
        cwd: worktreePath,
        shell: true,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          if (child.pid) {
            spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
          }
        } catch {
          child.kill('SIGKILL');
        }
      }, timeoutMs);
      child.stdout?.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr?.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  }

  async createTaskWorktree(input: CreateTaskWorktreeInput): Promise<TaskWorktreeResult> {
    const {
      repoPath,
      taskId,
      baseBranch,
      startPoint = baseBranch,
      initHook,
      initHookTimeoutMs,
    } = input;
    const branchSegment = uniqueTaskSegment(taskId, 28);
    const branchName = input.branchName ?? `task/${branchSegment}`;
    const slot =
      input.slot ??
      `${branchSegment.slice(0, 24)}-${shortHash(`${baseBranch}:${taskId}`, 6)}`;
    const worktreePath = this.getWorktreePath(repoPath, slot);

    return withRepoLock(repoPath, async () => {
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });

      const alreadyRegistered = await this.isRegisteredWorktree(repoPath, worktreePath);
      if (!alreadyRegistered) {
        const branchExists = await runGit(['rev-parse', '--verify', `refs/heads/${branchName}`], {
          cwd: repoPath,
          allowFailure: true,
        });
        if (branchExists.exitCode === 0) {
          await runGit(['worktree', 'add', worktreePath, branchName], { cwd: repoPath });
        } else {
          await this.ensureBaseRefReadyUnlocked(repoPath, startPoint);
          await runGit(['worktree', 'add', '-b', branchName, worktreePath, startPoint], {
            cwd: repoPath,
          });
        }
      }

      const defaultBaseBranch = baseBranch;
      await this.installWorktreePushGuard(worktreePath, defaultBaseBranch);

      let initHookResult: { exitCode: number; stdout: string; stderr: string } | undefined;
      if (initHook) {
        initHookResult = await this.runInitHook(worktreePath, initHook, initHookTimeoutMs);
        if (initHookResult.exitCode !== 0) {
          throw new Error(
            `Worktree init hook failed (exit ${initHookResult.exitCode}): ${initHookResult.stderr || initHookResult.stdout}`,
          );
        }
      }

      const headSha = (await runGit(['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();
      const gitDir = await this.getGitDir(worktreePath);
      return {
        worktreePath,
        branchName,
        headSha,
        gitDir,
        ...(initHookResult ? { initHookResult } : {}),
      };
    });
  }

  async createReadOnlyDetachedWorktree(
    input: CreateReadOnlyDetachedWorktreeInput,
  ): Promise<ReadOnlyWorktreeResult> {
    const { repoPath, runId, ref = 'HEAD' } = input;
    const slot = input.slot ?? `coord-${sanitizeAsciiSegment(runId, 18)}-${shortHash(runId, 4)}`;
    const worktreePath = this.getWorktreePath(repoPath, slot);

    return withRepoLock(repoPath, async () => {
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      await this.ensureBaseRefReadyUnlocked(repoPath, ref);
      const commitSha = (await runGit(['rev-parse', `${ref}^{commit}`], { cwd: repoPath })).stdout.trim();
      const alreadyRegistered = await this.isRegisteredWorktree(repoPath, worktreePath);
      if (!alreadyRegistered) {
        await runGit(['worktree', 'add', '--detach', worktreePath, commitSha], { cwd: repoPath });
      }
      const gitDir = await this.getGitDir(worktreePath);
      return { worktreePath, commitSha, gitDir };
    });
  }

  async refreshReadOnlyDetachedWorktree(input: {
    repoPath: string;
    worktreePath: string;
    ref: string;
  }): Promise<string> {
    return withRepoLock(input.repoPath, async () => {
      const commitSha = (
        await runGit(['rev-parse', `${input.ref}^{commit}`], { cwd: input.repoPath })
      ).stdout.trim();
      await runGit(['checkout', '--detach', '--force', commitSha], {
        cwd: input.worktreePath,
        allowFailure: true,
      });
      return commitSha;
    });
  }

  private async findWorktreeForBranch(repoPath: string, branchName: string): Promise<string | undefined> {
    const res = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoPath });
    let currentWt = '';
    for (const line of res.stdout.split(/\r?\n/u)) {
      if (line.startsWith('worktree ')) {
        currentWt = line.slice('worktree '.length).trim();
      } else if (line === `branch refs/heads/${branchName}`) {
        return currentWt;
      }
    }
    return undefined;
  }

  /**
   * Atomically (under per-repo lock):
   * 1. Auto-commits any dirty/untracked edits inside taskWorktreePath onto taskBranch.
   * 2. Creates PRE_MERGE hidden checkpoint on integrationBranch.
   * 3. Merges taskBranch into integrationBranch inside an isolated integration worktree (never touching main checkout).
   * 4. Creates POST_MERGE hidden checkpoint on success, or aborts cleanly and reports conflictFiles on conflict.
   */
  async mergeTaskBranchIntoIntegration(
    input: MergeTaskIntoIntegrationInput,
  ): Promise<MergeTaskIntoIntegrationResult> {
    const {
      repoPath,
      projectId,
      runId,
      taskId,
      taskTitle,
      baseBranch,
      integrationBranch,
      taskBranch,
      taskWorktreePath,
      checkpointStore,
      eventSeq = 0,
      taskStatuses = {},
    } = input;

    return withRepoLock(repoPath, async () => {
      // Ensure integration branch exists
      await this.ensureBaseRefReadyUnlocked(repoPath, baseBranch);
      const existingInt = await runGit(
        ['rev-parse', '--verify', `refs/heads/${integrationBranch}`],
        { cwd: repoPath, allowFailure: true },
      );
      if (existingInt.exitCode !== 0) {
        await runGit(['branch', integrationBranch, baseBranch], { cwd: repoPath });
      }

      // Auto-commit any uncommitted edits inside the task worktree so taskBranch carries all work
      if (taskWorktreePath) {
        const statusRes = await runGit(['status', '--porcelain'], {
          cwd: taskWorktreePath,
          allowFailure: true,
        });
        if (statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0) {
          await runGit(['add', '-A'], { cwd: taskWorktreePath });
          await runGit(
            [
              '-c',
              'user.name=Switchboard',
              '-c',
              'user.email=switchboard@local',
              'commit',
              '-m',
              `chore(switchboard): commit work for ${taskId} (${taskTitle})`,
            ],
            { cwd: taskWorktreePath },
          );
        }
      }

      // Pre-merge hidden checkpoint
      const preMergeCheckpoint = await checkpointStore.createCheckpoint({
        repoPath,
        projectId,
        runId,
        label: `PRE_MERGE ${taskTitle}`,
        kind: 'PRE_MERGE',
        ref: integrationBranch,
        eventSeq,
        taskStatuses,
        skipLock: true,
      });

      // Ensure an isolated integration worktree checked out on integrationBranch
      let intWtPath = await this.findWorktreeForBranch(repoPath, integrationBranch);
      if (!intWtPath) {
        const slot = `int-${sanitizeAsciiSegment(runId, 18)}-${shortHash(integrationBranch, 4)}`;
        intWtPath = this.getWorktreePath(repoPath, slot);
        await fs.mkdir(path.dirname(intWtPath), { recursive: true });
        await runGit(['worktree', 'add', intWtPath, integrationBranch], { cwd: repoPath });
      }

      const mergeRes = await runGit(
        [
          '-c',
          'user.name=Switchboard',
          '-c',
          'user.email=switchboard@local',
          'merge',
          '--no-ff',
          '--no-edit',
          taskBranch,
        ],
        { cwd: intWtPath, allowFailure: true },
      );

      if (mergeRes.exitCode !== 0) {
        const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
          cwd: intWtPath,
          allowFailure: true,
        });
        const conflictFiles = conflictRes.stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .filter(Boolean);
        await runGit(['merge', '--abort'], { cwd: intWtPath, allowFailure: true });
        return {
          outcome: 'CONFLICT',
          conflictFiles: conflictFiles.length > 0 ? conflictFiles : ['<merge-conflict>'],
          preMergeCheckpoint,
          integrationWorktreePath: intWtPath,
        };
      }

      const commitSha = (await runGit(['rev-parse', 'HEAD'], { cwd: intWtPath })).stdout.trim();
      const postMergeCheckpoint = await checkpointStore.createCheckpoint({
        repoPath,
        projectId,
        runId,
        label: `POST_MERGE ${taskTitle}`,
        kind: 'POST_MERGE',
        ref: commitSha,
        eventSeq,
        taskStatuses: { ...taskStatuses, [taskId]: 'INTEGRATED' },
        skipLock: true,
      });

      return {
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha,
        preMergeCheckpoint,
        postMergeCheckpoint,
        integrationWorktreePath: intWtPath,
      };
    });
  }

  /**
   * Creates an isolated conflict-resolution worktree & branch (`conflict/<taskShortId>-<rand4>`)
   * branched from the latest integrationBranch HEAD, installs the standard push guard, and starts
   * `git merge --no-commit --no-ff <taskBranch>` leaving conflict markers intact for CONFLICT_RESOLVER.
   */
  async createConflictResolutionWorktree(
    input: CreateConflictResolutionWorktreeInput,
  ): Promise<ConflictResolutionWorktreeResult> {
    const { repoPath, taskId, baseBranch, integrationBranch, taskBranch } = input;
    const taskShortId = uniqueTaskSegment(taskId, 18);
    const rand4 = crypto.randomBytes(2).toString('hex');
    const branchName = `conflict/${taskShortId}-${rand4}`;
    const slot = `conf-${taskShortId.slice(0, 16)}-${rand4}`;
    const worktreePath = this.getWorktreePath(repoPath, slot);

    return withRepoLock(repoPath, async () => {
      await fs.mkdir(path.dirname(worktreePath), { recursive: true });
      await this.ensureBaseRefReadyUnlocked(repoPath, integrationBranch);

      await runGit(['worktree', 'add', '-b', branchName, worktreePath, integrationBranch], {
        cwd: repoPath,
      });

      await this.installWorktreePushGuard(worktreePath, baseBranch ?? integrationBranch);

      const mergeRes = await runGit(
        [
          '-c',
          'user.name=Switchboard',
          '-c',
          'user.email=switchboard@local',
          'merge',
          '--no-commit',
          '--no-ff',
          taskBranch,
        ],
        { cwd: worktreePath, allowFailure: true },
      );

      let conflictFiles: string[] = [];
      if (mergeRes.exitCode !== 0) {
        const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
          cwd: worktreePath,
          allowFailure: true,
        });
        conflictFiles = conflictRes.stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .filter(Boolean);
      }

      const gitDir = await this.getGitDir(worktreePath);
      return {
        worktreePath,
        branchName,
        conflictFiles,
        gitDir,
      };
    });
  }

  private async isRegisteredWorktree(repoPath: string, worktreePath: string): Promise<boolean> {
    const res = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoPath });
    const normalizedTarget = path.resolve(worktreePath).toLowerCase();
    for (const line of res.stdout.split(/\r?\n/u)) {
      if (line.startsWith('worktree ')) {
        const p = line.slice('worktree '.length).trim();
        if (path.resolve(p).toLowerCase() === normalizedTarget) {
          return true;
        }
      }
    }
    return false;
  }

  async removeWorktree(input: RemoveWorktreeInput): Promise<void> {
    const { repoPath, worktreePath, force = true } = input;
    await withRepoLock(repoPath, async () => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const res = await runGit(
            ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath],
            { cwd: repoPath, allowFailure: true },
          );
          if (res.exitCode === 0) {
            return;
          }
          // Fallback when directory already partially deleted: prune metadata.
          await runGit(['worktree', 'prune'], { cwd: repoPath, allowFailure: true });
          await fs.rm(worktreePath, { recursive: true, force: true, maxRetries: 3 });
          return;
        } catch (err) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    });
  }

  /**
   * Unified diff of the worktree against baseRef (or HEAD when omitted),
   * including uncommitted tracked edits and newly created untracked files.
   */
  async getWorktreeDiff(input: { worktreePath: string; baseRef?: string }): Promise<string> {
    const { worktreePath, baseRef } = input;
    const args = ['diff', '--no-ext-diff'];
    if (baseRef) {
      args.push(baseRef);
    } else {
      args.push('HEAD');
    }
    const res = await runGit(args, { cwd: worktreePath, allowFailure: true });
    let diff = res.stdout;

    // Also include newly added untracked files so reviewer/UI never misses new files before commit
    const untrackedRes = await runGit(
      ['ls-files', '--others', '--exclude-standard'],
      { cwd: worktreePath, allowFailure: true },
    );
    const untrackedFiles = untrackedRes.stdout
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const relPath of untrackedFiles) {
      try {
        const absPath = path.join(worktreePath, relPath);
        const content = await fs.readFile(absPath, 'utf8');
        const lines = content.split(/\r?\n/u);
        const added = lines.map((l) => `+${l}`).join('\n');
        diff += `\ndiff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${added}\n`;
      } catch {
        // skip binary/unreadable files
      }
    }
    return diff;
  }

  async getBranchDiff(input: { repoPath: string; baseRef: string; targetRef: string }): Promise<string> {
    const res = await runGit(['diff', '--no-ext-diff', `${input.baseRef}...${input.targetRef}`], {
      cwd: input.repoPath,
      allowFailure: true,
    });
    return res.stdout;
  }

  private async tryRevParse(repoPath: string, ref: string): Promise<string | undefined> {
    const res = await runGit(['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: repoPath,
      allowFailure: true,
    });
    return res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : undefined;
  }

  private async inspectBaseBranchDriftUnlocked(
    input: InspectBaseBranchDriftInput,
  ): Promise<InspectBaseBranchDriftResult> {
    const { repoPath, baseBranch, integrationBranch } = input;
    const baseSha = await this.tryRevParse(repoPath, baseBranch);
    const integrationSha = integrationBranch
      ? await this.tryRevParse(repoPath, integrationBranch)
      : undefined;
    if (!integrationBranch || !integrationSha || !baseSha) {
      return {
        aheadCount: 0,
        behindCount: 0,
        drifted: false,
        ...(baseSha ? { baseSha } : {}),
        ...(integrationSha ? { integrationSha } : {}),
      };
    }
    const res = await runGit(
      ['rev-list', '--left-right', '--count', `${integrationBranch}...${baseBranch}`],
      { cwd: repoPath },
    );
    const parts = res.stdout.trim().split(/\s+/u).map((n) => Number.parseInt(n, 10));
    const aheadCount = Number.isFinite(parts[0]) ? parts[0]! : 0;
    const behindCount = Number.isFinite(parts[1]) ? parts[1]! : 0;
    return {
      aheadCount,
      behindCount,
      drifted: behindCount > 0,
      baseSha,
      integrationSha,
    };
  }

  async inspectBaseBranchDrift(
    input: InspectBaseBranchDriftInput,
  ): Promise<InspectBaseBranchDriftResult> {
    return withRepoLock(input.repoPath, () => this.inspectBaseBranchDriftUnlocked(input));
  }

  async syncBaseBranchIntoIntegration(
    input: SyncBaseBranchIntoIntegrationInput,
  ): Promise<SyncBaseBranchIntoIntegrationResult> {
    const { repoPath, projectId, runId, baseBranch, integrationBranch, checkpointStore } = input;
    return withRepoLock(repoPath, async () => {
      const drift = await this.inspectBaseBranchDriftUnlocked({
        repoPath,
        baseBranch,
        integrationBranch,
      });
      if (drift.behindCount === 0) {
        if (!drift.integrationSha) {
          await runGit(['branch', integrationBranch, baseBranch], { cwd: repoPath });
          const integrationSha = await this.revParse(repoPath, integrationBranch);
          return {
            synced: true,
            alreadyUpToDate: true,
            behindBefore: 0,
            integrationSha,
          };
        }
        return {
          synced: true,
          alreadyUpToDate: true,
          behindBefore: 0,
          integrationSha: drift.integrationSha,
        };
      }

      let backupRef: string | undefined;
      if (checkpointStore) {
        const cp = await checkpointStore.createCheckpoint({
          repoPath,
          ...(projectId ? { projectId } : {}),
          runId,
          label: '基准分支同步前备份',
          kind: 'PRE_MERGE',
          ref: integrationBranch,
          skipLock: true,
        });
        backupRef = cp.gitRef;
      }

      const oldIntegrationSha = drift.integrationSha!;
      const slot = `sync-${sanitizeAsciiSegment(runId, 12)}-${crypto.randomBytes(3).toString('hex')}`;
      const tmpWtPath = this.getWorktreePath(repoPath, slot);
      await fs.mkdir(path.dirname(tmpWtPath), { recursive: true });
      await runGit(['worktree', 'add', '--detach', tmpWtPath, oldIntegrationSha], {
        cwd: repoPath,
      });

      try {
        const mergeRes = await runGit(
          [
            '-c',
            'user.name=Switchboard',
            '-c',
            'user.email=switchboard@local',
            'merge',
            '--no-ff',
            '-m',
            `chore(switchboard): sync ${baseBranch} into ${integrationBranch}`,
            baseBranch,
          ],
          { cwd: tmpWtPath, allowFailure: true },
        );

        if (mergeRes.exitCode !== 0) {
          const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
            cwd: tmpWtPath,
            allowFailure: true,
          });
          const conflictFiles = conflictRes.stdout
            .split(/\r?\n/u)
            .map((s) => s.trim())
            .filter(Boolean);
          await runGit(['merge', '--abort'], { cwd: tmpWtPath, allowFailure: true });
          throw new BaseSyncConflictError(
            `基准分支 ${baseBranch} 同步进 ${integrationBranch} 存在合并冲突：${conflictFiles.join(', ') || mergeRes.stderr.trim()}`,
            conflictFiles.length > 0 ? conflictFiles : ['<merge-conflict>'],
          );
        }

        const integrationSha = (await runGit(['rev-parse', 'HEAD'], { cwd: tmpWtPath })).stdout.trim();
        await runGit(['update-ref', `refs/heads/${integrationBranch}`, integrationSha, oldIntegrationSha], {
          cwd: repoPath,
        });

        return {
          synced: true,
          alreadyUpToDate: false,
          behindBefore: drift.behindCount,
          integrationSha,
          ...(backupRef ? { backupRef } : {}),
        };
      } finally {
        await runGit(['worktree', 'remove', '--force', tmpWtPath], {
          cwd: repoPath,
          allowFailure: true,
        });
        await fs
          .rm(tmpWtPath, { recursive: true, force: true, maxRetries: 3 })
          .catch(() => undefined);
        await runGit(['worktree', 'prune'], { cwd: repoPath, allowFailure: true });
      }
    });
  }

  async mergeIntegrationIntoBase(
    input: MergeIntegrationIntoBaseInput,
  ): Promise<MergeIntegrationIntoBaseResult> {
    const {
      repoPath,
      projectId,
      runId,
      baseBranch,
      sourceBranch,
      strategy,
      commitMessage,
      checkpointStore,
    } = input;

    return withRepoLock(repoPath, async () => {
      const currentBranchRes = await runGit(['branch', '--show-current'], {
        cwd: repoPath,
        allowFailure: true,
      });
      const currentBranch = currentBranchRes.stdout.trim();
      if (currentBranch === baseBranch) {
        const statusRes = await runGit(['status', '--porcelain'], { cwd: repoPath });
        if (statusRes.stdout.trim()) {
          throw new MainWorktreeDirtyError(
            `主工作区当前检出的分支为 ${baseBranch} 且存在未提交变更，已拒绝终审合并以保护现场。`,
          );
        }
      }

      const oldBaseSha = await this.revParse(repoPath, baseBranch);
      const sourceSha = await this.revParse(repoPath, sourceBranch);

      let backupRef: string | undefined;
      if (checkpointStore) {
        const cp = await checkpointStore.createCheckpoint({
          repoPath,
          projectId,
          runId,
          label: `终审合入 ${baseBranch} 前快照`,
          kind: 'PRE_MERGE',
          ref: baseBranch,
          skipLock: true,
        });
        backupRef = cp.gitRef;
      } else {
        const fallbackRef = `refs/switchboard/pre-merge/${sanitizeAsciiSegment(runId, 24)}/${Date.now()}`;
        const refRes = await runGit(['update-ref', fallbackRef, oldBaseSha], {
          cwd: repoPath,
          allowFailure: true,
        });
        if (refRes.exitCode === 0) backupRef = fallbackRef;
      }

      const slot = `final-${sanitizeAsciiSegment(runId, 12)}-${crypto.randomBytes(3).toString('hex')}`;
      const tmpWtPath = this.getWorktreePath(repoPath, slot);
      await fs.mkdir(path.dirname(tmpWtPath), { recursive: true });
      await runGit(['worktree', 'add', '--detach', tmpWtPath, oldBaseSha], { cwd: repoPath });

      const message = commitMessage?.trim() || `merge(switchboard): ${sourceBranch} into ${baseBranch}`;

      try {
        if (strategy === 'rebase') {
          await runGit(['checkout', '--detach', sourceSha], { cwd: tmpWtPath });
          const rebaseRes = await runGit(
            ['-c', 'user.name=Switchboard', '-c', 'user.email=switchboard@local', 'rebase', baseBranch],
            { cwd: tmpWtPath, allowFailure: true },
          );
          if (rebaseRes.exitCode !== 0) {
            const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
              cwd: tmpWtPath,
              allowFailure: true,
            });
            const conflictFiles = conflictRes.stdout
              .split(/\r?\n/u)
              .map((s) => s.trim())
              .filter(Boolean);
            await runGit(['rebase', '--abort'], { cwd: tmpWtPath, allowFailure: true });
            throw new BaseSyncConflictError(
              `源分支 ${sourceBranch} 变基到 ${baseBranch} 冲突：${conflictFiles.join(', ') || rebaseRes.stderr.trim()}`,
              conflictFiles.length > 0 ? conflictFiles : ['<rebase-conflict>'],
            );
          }
        } else if (strategy === 'squash') {
          const squashRes = await runGit(['merge', '--squash', sourceBranch], {
            cwd: tmpWtPath,
            allowFailure: true,
          });
          if (squashRes.exitCode !== 0) {
            const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
              cwd: tmpWtPath,
              allowFailure: true,
            });
            const conflictFiles = conflictRes.stdout
              .split(/\r?\n/u)
              .map((s) => s.trim())
              .filter(Boolean);
            await runGit(['merge', '--abort'], { cwd: tmpWtPath, allowFailure: true });
            await runGit(['reset', '--hard', oldBaseSha], { cwd: tmpWtPath, allowFailure: true });
            throw new BaseSyncConflictError(
              `源分支 ${sourceBranch} 压缩合并到 ${baseBranch} 冲突：${conflictFiles.join(', ') || squashRes.stderr.trim()}`,
              conflictFiles.length > 0 ? conflictFiles : ['<merge-conflict>'],
            );
          }
          const commitRes = await runGit(
            [
              '-c',
              'user.name=Switchboard',
              '-c',
              'user.email=switchboard@local',
              'commit',
              '--allow-empty',
              '-m',
              message,
            ],
            { cwd: tmpWtPath, allowFailure: true },
          );
          if (commitRes.exitCode !== 0) {
            throw new Error(`Squash 提交失败：${commitRes.stderr || commitRes.stdout}`);
          }
        } else {
          const mergeRes = await runGit(
            [
              '-c',
              'user.name=Switchboard',
              '-c',
              'user.email=switchboard@local',
              'merge',
              '--no-ff',
              '-m',
              message,
              sourceBranch,
            ],
            { cwd: tmpWtPath, allowFailure: true },
          );
          if (mergeRes.exitCode !== 0) {
            const conflictRes = await runGit(['diff', '--name-only', '--diff-filter=U'], {
              cwd: tmpWtPath,
              allowFailure: true,
            });
            const conflictFiles = conflictRes.stdout
              .split(/\r?\n/u)
              .map((s) => s.trim())
              .filter(Boolean);
            await runGit(['merge', '--abort'], { cwd: tmpWtPath, allowFailure: true });
            throw new BaseSyncConflictError(
              `源分支 ${sourceBranch} 合并到 ${baseBranch} 冲突：${conflictFiles.join(', ') || mergeRes.stderr.trim()}`,
              conflictFiles.length > 0 ? conflictFiles : ['<merge-conflict>'],
            );
          }
        }

        const newSha = (await runGit(['rev-parse', 'HEAD'], { cwd: tmpWtPath })).stdout.trim();
        const casRes = await runGit(
          ['update-ref', `refs/heads/${baseBranch}`, newSha, oldBaseSha],
          { cwd: repoPath, allowFailure: true },
        );
        if (casRes.exitCode !== 0) {
          throw new Error(
            `基准分支 ${baseBranch} 在合并期间发生并发更新，已放弃覆盖：${casRes.stderr.trim()}`,
          );
        }

        if (currentBranch === baseBranch) {
          await runGit(['reset', '--hard', newSha], { cwd: repoPath });
        }

        return {
          merged: true as const,
          strategy,
          commitSha: newSha,
          ...(backupRef ? { backupRef } : {}),
        };
      } finally {
        await runGit(['worktree', 'remove', '--force', tmpWtPath], {
          cwd: repoPath,
          allowFailure: true,
        });
        await fs
          .rm(tmpWtPath, { recursive: true, force: true, maxRetries: 3 })
          .catch(() => undefined);
        await runGit(['worktree', 'prune'], { cwd: repoPath, allowFailure: true });
      }
    });
  }

  async pushBranch(input: PushBranchInput): Promise<PushBranchResult> {
    const { repoPath, remote = 'origin', branch, setUpstream = true } = input;
    return withRepoLock(repoPath, async () => {
      const res = await runGit(
        ['push', ...(setUpstream ? ['-u'] : []), remote, branch],
        { cwd: repoPath, allowFailure: true, timeoutMs: 120_000 },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `推送分支 ${branch} 到远端 ${remote} 失败：${(res.stderr || res.stdout).trim().slice(0, 400)}`,
        );
      }
      const shaRes = await runGit(['rev-parse', `${branch}^{commit}`], {
        cwd: repoPath,
        allowFailure: true,
      });
      return {
        pushed: true as const,
        remote,
        branch,
        ...(shaRes.exitCode === 0 ? { commitSha: shaRes.stdout.trim() } : {}),
      };
    });
  }
}
