import type { Checkpoint, TaskStatus } from '@switchboard/contracts';
import { runGit, withRepoLock } from './git-exec.js';

export type CheckpointKind = Checkpoint['kind'];

export interface CreateCheckpointInput {
  repoPath: string;
  projectId?: string;
  runId: string;
  seq?: number;
  label: string;
  kind?: CheckpointKind;
  ref?: string;
  cwd?: string;
  eventSeq?: number;
  taskStatuses?: Record<string, TaskStatus>;
  id?: string;
  now?: string;
  /** Set true ONLY when the caller already holds withRepoLock(repoPath). */
  skipLock?: boolean;
}

export interface CheckpointRefInfo {
  runId: string;
  seq: number;
  gitRef: string;
  commitSha: string;
}

export interface PreviewDiffInput {
  repoPath: string;
  fromRef?: string;
  fromSeq?: number;
  runId?: string;
  toRef?: string;
}

export interface PreviewDiffResult {
  fromRef: string;
  toRef: string;
  diff: string;
}

export interface BackupAndResetInput {
  repoPath: string;
  projectId?: string;
  runId: string;
  branchName: string;
  targetSeq?: number;
  targetRef?: string;
  eventSeq?: number;
  taskStatuses?: Record<string, TaskStatus>;
}

export interface BackupAndResetResult {
  backupCheckpoint: Checkpoint;
  targetRef: string;
  targetCommitSha: string;
  branchName: string;
}

export function checkpointRefName(runId: string, seq: number): string {
  return `refs/switchboard/checkpoints/${runId}/${seq}`;
}

export class CheckpointStore {
  private async resolveNextSeq(repoPath: string, runId: string): Promise<number> {
    const existing = await this.listCheckpointsUnlocked({ repoPath, runId });
    const maxSeq = existing.reduce((max, item) => Math.max(max, item.seq), 0);
    return maxSeq + 1;
  }

  private async createCheckpointUnlocked(input: CreateCheckpointInput): Promise<Checkpoint> {
    const kind: CheckpointKind = input.kind ?? 'MANUAL';
    const seq = input.seq ?? (await this.resolveNextSeq(input.repoPath, input.runId));
    const targetRef = input.ref ?? 'HEAD';
    const shaRes = await runGit(['rev-parse', `${targetRef}^{commit}`], {
      cwd: input.cwd ?? input.repoPath,
    });
    const commitSha = shaRes.stdout.trim();
    const gitRef = checkpointRefName(input.runId, seq);

    await runGit(['update-ref', gitRef, commitSha], { cwd: input.repoPath });

    return {
      id: input.id ?? `cp-${input.runId}-${seq}`,
      projectId: input.projectId ?? 'default',
      runId: input.runId,
      seq,
      gitRef,
      commitSha,
      eventSeq: input.eventSeq ?? 0,
      label: input.label,
      kind,
      taskStatuses: input.taskStatuses ?? {},
      createdAt: input.now ?? new Date().toISOString(),
    };
  }

  async createCheckpoint(input: CreateCheckpointInput): Promise<Checkpoint> {
    if (input.skipLock) {
      return this.createCheckpointUnlocked(input);
    }
    return withRepoLock(input.repoPath, () => this.createCheckpointUnlocked(input));
  }

  async listCheckpoints(input: { repoPath: string; runId?: string }): Promise<CheckpointRefInfo[]> {
    return withRepoLock(input.repoPath, () => this.listCheckpointsUnlocked(input));
  }

  private async listCheckpointsUnlocked(input: {
    repoPath: string;
    runId?: string;
  }): Promise<CheckpointRefInfo[]> {
    const prefix = input.runId
      ? `refs/switchboard/checkpoints/${input.runId}/`
      : 'refs/switchboard/checkpoints/';
    const res = await runGit(
      ['for-each-ref', '--format=%(refname)%00%(objectname)', prefix],
      { cwd: input.repoPath },
    );
    const items: CheckpointRefInfo[] = [];
    for (const line of res.stdout.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const [gitRef, commitSha] = line.split('\0');
      if (!gitRef || !commitSha) continue;
      const rest = gitRef.slice('refs/switchboard/checkpoints/'.length);
      const slashIdx = rest.lastIndexOf('/');
      if (slashIdx <= 0) continue;
      const runId = rest.slice(0, slashIdx);
      const seq = Number(rest.slice(slashIdx + 1));
      if (!Number.isInteger(seq)) continue;
      items.push({ runId, seq, gitRef, commitSha });
    }
    items.sort((a, b) => a.runId.localeCompare(b.runId) || a.seq - b.seq);
    return items;
  }

  async previewDiff(input: PreviewDiffInput): Promise<PreviewDiffResult> {
    return withRepoLock(input.repoPath, async () => {
      let fromRef = input.fromRef;
      if (!fromRef && input.runId && input.fromSeq !== undefined) {
        fromRef = checkpointRefName(input.runId, input.fromSeq);
      }
      if (!fromRef) {
        throw new Error('previewDiff requires fromRef or (runId + fromSeq)');
      }
      const toRef = input.toRef ?? 'HEAD';
      const res = await runGit(['diff', '--no-ext-diff', fromRef, toRef], {
        cwd: input.repoPath,
      });
      return { fromRef, toRef, diff: res.stdout };
    });
  }

  async backupAndReset(input: BackupAndResetInput): Promise<BackupAndResetResult> {
    return withRepoLock(input.repoPath, async () => {
      let targetRef = input.targetRef;
      if (!targetRef && input.targetSeq !== undefined) {
        targetRef = checkpointRefName(input.runId, input.targetSeq);
      }
      if (!targetRef) {
        throw new Error('backupAndReset requires targetRef or targetSeq');
      }

      const backupCheckpoint = await this.createCheckpointUnlocked({
        repoPath: input.repoPath,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        runId: input.runId,
        label: `PRE_ROLLBACK_BACKUP before resetting ${input.branchName} to ${targetRef}`,
        kind: 'PRE_ROLLBACK_BACKUP',
        ref: input.branchName,
        eventSeq: input.eventSeq ?? 0,
        taskStatuses: input.taskStatuses ?? {},
      });

      const targetCommitRes = await runGit(['rev-parse', `${targetRef}^{commit}`], {
        cwd: input.repoPath,
      });
      const targetCommitSha = targetCommitRes.stdout.trim();

      const listRes = await runGit(['worktree', 'list', '--porcelain'], { cwd: input.repoPath });
      let branchWorktree: string | undefined;
      let currentWt = '';
      for (const line of listRes.stdout.split(/\r?\n/u)) {
        if (line.startsWith('worktree ')) {
          currentWt = line.slice('worktree '.length).trim();
        } else if (line === `branch refs/heads/${input.branchName}`) {
          branchWorktree = currentWt;
        }
      }

      if (branchWorktree) {
        await runGit(['reset', '--hard', targetCommitSha], { cwd: branchWorktree });
      } else {
        await runGit(
          ['update-ref', `refs/heads/${input.branchName}`, targetCommitSha],
          { cwd: input.repoPath },
        );
      }

      return {
        backupCheckpoint,
        targetRef,
        targetCommitSha,
        branchName: input.branchName,
      };
    });
  }
}
