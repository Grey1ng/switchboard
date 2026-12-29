import type {
  ClientCommand,
  Run,
  RunPrSnapshot,
  ServerEvent,
  SnapshotResponse,
} from '@switchboard/contracts';
import type { GitHubCliAdapter } from './github-adapter.js';
import type { LinearGraphqlAdapter } from './linear-adapter.js';

export interface PrMonitorSink {
  getSnapshot(): SnapshotResponse;
  executeCommand?: (
    command: ClientCommand,
  ) => Promise<unknown> | unknown;
  commitCommand?: (
    command: ClientCommand,
  ) => { events?: ServerEvent[] } | ServerEvent[];
}

export interface PrMonitorOptions {
  sink: PrMonitorSink;
  githubAdapter: Pick<GitHubCliAdapter, 'getPrStatus'>;
  linearAdapter?: Pick<LinearGraphqlAdapter, 'writebackPrLink'>;
  intervalMs?: number;
  autoStart?: boolean;
  onEvents?: (events: ServerEvent[]) => void;
  drainOutbox?: () => void;
  logger?: Pick<Console, 'warn' | 'error'>;
}

function extractEvents(result: unknown): ServerEvent[] | undefined {
  if (!result) return undefined;
  if (Array.isArray(result)) return result as ServerEvent[];
  if (typeof result === 'object' && 'events' in result) {
    const ev = (result as { events?: unknown }).events;
    if (Array.isArray(ev)) return ev as ServerEvent[];
  }
  return undefined;
}

function findLinearIssueRefs(run: Run, snapshot: SnapshotResponse): string[] {
  const ids: string[] = [];
  const push = (ref?: { source: string; externalId: string }) => {
    if (ref?.source === 'linear' && ref.externalId && !ids.includes(ref.externalId)) {
      ids.push(ref.externalId);
    }
  };
  push(run.sourceIssueRef);
  for (const t of Object.values(snapshot.tasks)) {
    if (t.runId === run.id) push(t.sourceIssueRef);
  }
  return ids;
}

export class PrMonitorService {
  private readonly options: PrMonitorOptions;
  private readonly cache = new Map<string, RunPrSnapshot>();
  private readonly inFlight = new Map<string, Promise<RunPrSnapshot | undefined>>();
  private readonly mergedWritebackDone = new Set<string>();
  private readonly logger: Pick<Console, 'warn' | 'error'>;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: PrMonitorOptions) {
    this.options = options;
    this.logger = options.logger ?? console;
    if (options.autoStart ?? true) {
      this.start();
    }
  }

  get intervalMs(): number {
    return Math.max(1_000, this.options.intervalMs ?? 45_000);
  }

  getSnapshot(runId: string): RunPrSnapshot | undefined {
    return this.cache.get(runId);
  }

  getPrSnapshot(runId: string): RunPrSnapshot | undefined {
    return this.cache.get(runId);
  }

  start(): void {
    if (this.timer) return;
    const timer = setInterval(() => {
      void this.pollAll().catch((err) => {
        this.logger.warn('[pr-monitor] 后台轮询异常', err instanceof Error ? err.message : String(err));
      });
    }, this.intervalMs);
    timer.unref?.();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollAll(): Promise<void> {
    const snapshot = this.options.sink.getSnapshot();
    const targets = Object.values(snapshot.runs).filter(
      (r) => r.status === 'PR_OPEN' && r.prNumber !== undefined,
    );
    for (const run of targets) {
      await this.pollRun(run.id);
    }
  }

  async pollRun(runId: string): Promise<RunPrSnapshot | undefined> {
    const existing = this.inFlight.get(runId);
    if (existing) return existing;
    const task = this.pollRunInternal(runId).finally(() => {
      this.inFlight.delete(runId);
    });
    this.inFlight.set(runId, task);
    return task;
  }

  private async pollRunInternal(runId: string): Promise<RunPrSnapshot | undefined> {
    const snapshot = this.options.sink.getSnapshot();
    const run = snapshot.runs[runId];
    if (!run || run.status !== 'PR_OPEN' || run.prNumber === undefined) {
      return this.cache.get(runId);
    }
    const project = snapshot.projects[run.projectId];
    if (!project) return this.cache.get(runId);

    let next: RunPrSnapshot;
    try {
      const fetched = await this.options.githubAdapter.getPrStatus({
        repoPath: project.repoPath,
        ...(project.githubRepo ? { repo: project.githubRepo } : {}),
        prNumber: run.prNumber,
        runId,
      });
      next = { ...fetched, runId };
    } catch (err) {
      this.logger.warn(
        `[pr-monitor] Run ${runId} PR #${run.prNumber} 状态查询失败`,
        err instanceof Error ? err.message : String(err),
      );
      return this.cache.get(runId);
    }

    const prev = this.cache.get(runId);
    this.cache.set(runId, next);

    const freshRun = this.options.sink.getSnapshot().runs[runId];
    const statusChanged =
      !prev || prev.prStatus !== next.prStatus || freshRun?.prStatus !== next.prStatus;
    if (statusChanged && freshRun?.status === 'PR_OPEN') {
      const cmd: ClientCommand = {
        type: 'run.updatePrStatus',
        payload: { runId, prStatus: next.prStatus },
      };
      try {
        if (this.options.sink.executeCommand) {
          const res = await this.options.sink.executeCommand(cmd);
          const events = extractEvents(res);
          if (events?.length) this.options.onEvents?.(events);
        } else if (this.options.sink.commitCommand) {
          const res = this.options.sink.commitCommand(cmd);
          const events = extractEvents(res);
          if (events?.length) this.options.onEvents?.(events);
        }
        this.options.drainOutbox?.();
      } catch (err) {
        this.logger.warn(
          `[pr-monitor] 更新 Run ${runId} PR 状态失败`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const afterRun = this.options.sink.getSnapshot().runs[runId];
    if (
      next.prStatus === 'MERGED' &&
      project.autoWritebackLinear === true &&
      this.options.linearAdapter &&
      !this.mergedWritebackDone.has(runId)
    ) {
      this.mergedWritebackDone.add(runId);
      const issueIds = findLinearIssueRefs(afterRun ?? run, this.options.sink.getSnapshot());
      for (const issueId of issueIds) {
        try {
          await this.options.linearAdapter.writebackPrLink({
            issueId,
            prUrl: next.prUrl || afterRun?.prUrl || run.prUrl || '',
            prNumber: next.prNumber,
            runTitle: (afterRun ?? run).title,
            summary: 'GitHub PR 已合并，Switchboard 自动同步状态并清理本地 Worktree。',
          });
        } catch (err) {
          this.logger.warn(
            `[pr-monitor] Run ${runId} Linear 合并回写失败`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    return next;
  }
}
