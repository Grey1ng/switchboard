import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EventSink, OutboxRunner, resolveDefaultDbPath } from './index.js';

describe('SQLite WAL EventSink and OutboxRunner', () => {
  it('resolves default DB path under %LOCALAPPDATA%\\Switchboard\\switchboard.db', () => {
    const resolved = resolveDefaultDbPath({ LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' });
    expect(resolved).toBe(path.join('C:\\Users\\Alice\\AppData\\Local', 'Switchboard', 'switchboard.db'));
  });

  it('commits events, read-model projections, and outbox atomically and rolls back completely on failure', () => {
    const sink = new EventSink({ dbPath: ':memory:' });
    try {
      expect(sink.getJournalMode().toLowerCase()).toBe('memory');

      const pRes = sink.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p1',
          name: 'Switchboard',
          repoPath: 'E:\\repo',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      expect(pRes.events).toHaveLength(1);
      expect(sink.getSnapshot().projects['p1']?.name).toBe('Switchboard');

      // Inject failure right before commit to prove full atomic rollback
      expect(() =>
        sink.commitCommand(
          {
            type: 'run.create',
            payload: { id: 'r-fail', projectId: 'p1', title: 'Should Rollback', goal: '', mode: 'multi' },
          },
          { failBeforeCommitForTest: true },
        ),
      ).toThrow(/Simulated transaction failure/);

      const snap = sink.getSnapshot();
      expect(snap.runs['r-fail']).toBeUndefined();
      expect(snap.latestSeq).toBe(1);
      expect(sink.listEventsSince(0)).toHaveLength(1);
      expect(sink.listOutbox()).toHaveLength(0);
    } finally {
      sink.close();
    }
  });

  it('uses WAL mode on disk and recovers unfinished outbox items idempotently across server restarts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-sqlite-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      // Session 1: commit project, run, draft task, approve plan -> creates DISPATCH_WORKER outbox
      const sink1 = new EventSink({ dbPath });
      expect(sink1.getJournalMode().toLowerCase()).toBe('wal');

      sink1.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p1',
          name: 'Switchboard',
          repoPath: 'E:\\repo',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      sink1.commitCommand({
        type: 'run.create',
        payload: { id: 'r1', projectId: 'p1', title: 'Crash Test', goal: '', mode: 'multi' },
      });
      sink1.commitCommand({
        type: 'task.createDraft',
        payload: {
          runId: 'r1',
          tasks: [{ id: 't1', title: 'Task 1', spec: 'Do it', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      });
      sink1.commitCommand({
        type: 'plan.approve',
        payload: { runId: 'r1' },
      });

      const pendingBeforeCrash = sink1.listOutbox();
      expect(pendingBeforeCrash).toHaveLength(1);
      expect(pendingBeforeCrash[0]?.effectType).toBe('DISPATCH_WORKER');

      // Simulate server crashing mid-execution (item stuck in PROCESSING)
      sink1.markOutboxProcessingForTest(pendingBeforeCrash[0]!.id);
      sink1.close();

      // Session 2 (restart): reopen DB, verify state persisted, recover & execute unfinished outbox exactly once
      const sink2 = new EventSink({ dbPath });
      const executedDedupeKeys: string[] = [];
      const runner = new OutboxRunner(sink2, {
        DISPATCH_WORKER: async (item) => {
          executedDedupeKeys.push(item.dedupeKey);
        },
      });

      try {
        expect(sink2.getSnapshot().tasks['t1']?.status).toBe('READY');
        const recoveredCount = await runner.recoverAndDrain();
        expect(recoveredCount).toBe(1);
        expect(executedDedupeKeys).toHaveLength(1);

        // Re-running recovery after completion must be idempotent (0 executions)
        const secondCount = await runner.recoverAndDrain();
        expect(secondCount).toBe(0);
        expect(executedDedupeKeys).toHaveLength(1);

        const outboxAfter = sink2.listOutbox();
        expect(outboxAfter[0]?.status).toBe('COMPLETED');
      } finally {
        sink2.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('persists coordinatorTurns and run.coordinatorConfigUpdated across SQLite restarts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-sqlite-turns-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      const sink1 = new EventSink({ dbPath });
      sink1.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p1',
          name: 'Switchboard',
          repoPath: 'E:\\repo',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      sink1.commitCommand({
        type: 'run.create',
        payload: { id: 'r1', projectId: 'p1', title: 'Persist Turns', goal: '', mode: 'single' },
      });
      sink1.commitCommand({
        type: 'run.updateCoordinatorConfig',
        payload: {
          runId: 'r1',
          coordinatorModel: 'gemini-4-carbon',
          coordinatorEffort: 'xhigh',
        },
      });
      sink1.commitCommand({
        type: 'coordinator.startTurn',
        payload: {
          turnId: 'turn-1',
          runId: 'r1',
          origin: 'USER',
          userPrompt: '第一轮需求',
          providerId: 'agy',
          model: 'gemini-4-carbon',
          effort: 'xhigh',
        },
      });
      sink1.commitCommand({
        type: 'coordinator.finishTurn',
        payload: {
          turnId: 'turn-1',
          runId: 'r1',
          status: 'COMPLETED',
          assistantText: '第一轮完整回复',
          traceItems: [
            {
              id: 'thinking-1',
              kind: 'thinking',
              text: '分析中',
              startedAt: '2026-12-27T15:00:00.000Z',
              updatedAt: '2026-12-27T15:00:01.000Z',
            },
          ],
          stopReason: 'end_turn',
          usageUsed: 1500,
          usageSize: 128000,
        },
      });
      sink1.commitCommand({
        type: 'coordinator.resetSession',
        payload: { runId: 'r1', reason: '用户执行 /new 重置会话' },
      });
      sink1.close();

      // Reopen DB and verify both run.coordinatorConfigUpdated and coordinatorTurns survive restart
      const sink2 = new EventSink({ dbPath });
      try {
        const snap = sink2.getSnapshot();
        expect(snap.runs['r1']?.coordinatorModel).toBe('gemini-4-carbon');
        expect(snap.runs['r1']?.coordinatorEffort).toBe('xhigh');
        const turns = Object.values(snap.coordinatorTurns ?? {}).sort(
          (a, b) => a.seqNumber - b.seqNumber,
        );
        expect(turns).toHaveLength(2);
        expect(turns[0]).toMatchObject({
          id: 'turn-1',
          seqNumber: 1,
          origin: 'USER',
          userPrompt: '第一轮需求',
          assistantText: '第一轮完整回复',
          status: 'COMPLETED',
          usageUsed: 1500,
          usageSize: 128000,
        });
        expect(turns[0]?.traceItems).toHaveLength(1);
        expect(turns[1]).toMatchObject({
          seqNumber: 2,
          origin: 'SYSTEM_RESET',
          userPrompt: '用户执行 /new 重置会话',
          status: 'COMPLETED',
        });
      } finally {
        sink2.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('OutboxRunner.stop() waits for in-flight handler and avoids database-is-not-open rejections on close', async () => {
    const sink = new EventSink({ dbPath: ':memory:' });
    sink.commitCommand({
      type: 'project.create',
      payload: {
        id: 'p-stop',
        name: 'StopTest',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    sink.commitCommand({
      type: 'run.create',
      payload: { id: 'r-stop', projectId: 'p-stop', title: 'Stop Run', goal: '', mode: 'single' },
    });
    sink.commitCommand({
      type: 'task.createDraft',
      payload: {
        runId: 'r-stop',
        tasks: [
          { id: 't-stop-1', title: 'Task 1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't-stop-2', title: 'Task 2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        ],
      },
    });
    sink.commitCommand({ type: 'plan.approve', payload: { runId: 'r-stop' } });

    let releaseHandler!: () => void;
    const handlerStarted = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let continueHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      continueHandler = resolve;
    });

    const executed: string[] = [];
    const runner = new OutboxRunner(sink, {
      DISPATCH_WORKER: async (record) => {
        executed.push((record.payload as { taskId: string }).taskId);
        releaseHandler();
        await handlerGate;
      },
    });

    const drainPromise = runner.drain();
    await handlerStarted;

    let stopResolved = false;
    const stopPromise = runner.stop().then(() => {
      stopResolved = true;
    });

    // stop() must wait while handler is still in flight
    await new Promise((r) => setTimeout(r, 20));
    expect(stopResolved).toBe(false);

    continueHandler();
    await stopPromise;
    expect(stopResolved).toBe(true);
    await expect(drainPromise).resolves.toBe(0);

    // Only the first item ran; second item was not claimed after stop()
    expect(executed).toHaveLength(1);

    // Closing sink immediately after stop() and calling drain() again produces 0 and no throw
    sink.close();
    await expect(runner.drain()).resolves.toBe(0);
    await expect(runner.recoverAndDrain()).resolves.toBe(0);
  });

  it('persists task.dependenciesUpdated & checkpoint.rolledBack and recovers IN_FLIGHT outbox idempotently after crash restart', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-outbox-recover-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      const sink1 = new EventSink({ dbPath });
      sink1.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p-rec',
          name: 'Recover',
          repoPath: 'E:\\repo',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      sink1.commitCommand({
        type: 'run.create',
        payload: { id: 'r-rec', projectId: 'p-rec', title: 'Recover Run', goal: '', mode: 'multi' },
      });
      sink1.commitCommand({
        type: 'task.createDraft',
        payload: {
          runId: 'r-rec',
          tasks: [
            { id: 't1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
            { id: 't2', title: 'T2', spec: '', role: 'WORKER', dependsOn: ['t1'], providerId: 'agy' },
          ],
        },
      });
      sink1.commitCommand({ type: 'plan.approve', payload: { runId: 'r-rec' } });

      // Simulate process crash while DISPATCH_WORKER for t1 is PROCESSING (in-flight)
      const pending = sink1.listOutbox('PENDING');
      expect(pending).toHaveLength(1);
      sink1.markOutboxProcessingForTest(pending[0]!.id);
      expect(sink1.listOutbox('PROCESSING')).toHaveLength(1);
      sink1.close();

      // Reopen SQLite after crash and run OutboxRunner.recoverAndDrain()
      const sink2 = new EventSink({ dbPath });
      try {
        const dispatched: string[] = [];
        const runner = new OutboxRunner(sink2, {
          DISPATCH_WORKER: async (record) => {
            if (record.payload.type !== 'DISPATCH_WORKER') return;
            const snap = sink2.getSnapshot();
            const task = snap.tasks[record.payload.taskId];
            // Idempotent guard: only dispatch once if READY
            if (!task || task.status !== 'READY') return;
            dispatched.push(task.id);
            sink2.commitCommand({
              type: 'task.dispatch',
              payload: {
                taskId: task.id,
                sessionId: `sess-${task.id}`,
                worktreePath: `E:/wt/${task.id}`,
                branchName: `task/${task.id}`,
              },
            });
            sink2.commitCommand({ type: 'task.markRunning', payload: { taskId: task.id } });
          },
        });

        const firstDrain = await runner.recoverAndDrain();
        expect(firstDrain).toBe(1);
        expect(dispatched).toEqual(['t1']);

        // Calling recoverAndDrain again is strictly idempotent (zero duplicate dispatches)
        const secondDrain = await runner.recoverAndDrain();
        expect(secondDrain).toBe(0);
        expect(dispatched).toEqual(['t1']);

        // Update dependencies on t2 and rollback checkpoint persist across reopen
        sink2.commitCommand({
          type: 'task.updateDependencies',
          payload: { taskId: 't2', dependsOn: [] },
        });
        expect(sink2.getSnapshot().tasks.t2?.dependsOn).toEqual([]);
        expect(sink2.getSnapshot().tasks.t2?.status).toBe('READY');

        // Integrate t1 to create checkpoint, then pause/rollback and reopen to confirm projection persistence
        sink2.commitCommand({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h/t1.md' } });
        sink2.commitCommand({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
        sink2.commitCommand({ type: 'task.reviewVerdict', payload: { taskId: 't1', verdict: 'PASS', summary: 'ok', comments: [] } });
        sink2.commitCommand({
          type: 'task.mergeCompleted',
          payload: {
            taskId: 't1',
            outcome: 'INTEGRATED',
            conflictFiles: [],
            commitSha: '1'.repeat(40),
            checkpointRef: 'refs/switchboard/checkpoints/r-rec/1',
          },
        });
        const cp1 = Object.values(sink2.getSnapshot().checkpoints)[0]!;
        sink2.commitCommand({
          type: 'checkpoint.rollback',
          payload: {
            runId: 'r-rec',
            targetCheckpointId: cp1.id,
            backupCheckpoint: {
              id: 'cp-bkp-persist',
              projectId: 'p-rec',
              runId: 'r-rec',
              seq: 2,
              gitRef: 'refs/switchboard/checkpoints/r-rec/2',
              commitSha: '1'.repeat(40),
              eventSeq: sink2.getSnapshot().latestSeq,
              label: 'PRE_ROLLBACK_BACKUP',
              kind: 'PRE_ROLLBACK_BACKUP',
              taskStatuses: { t1: 'INTEGRATED', t2: 'READY' },
              createdAt: '2026-12-28T00:00:00.000Z',
            },
          },
        });
      } finally {
        sink2.close();
      }

      const sink3 = new EventSink({ dbPath });
      try {
        const snap3 = sink3.getSnapshot();
        expect(snap3.tasks.t2?.dependsOn).toEqual([]);
        expect(snap3.checkpoints['cp-bkp-persist']?.kind).toBe('PRE_ROLLBACK_BACKUP');
      } finally {
        sink3.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('persists project.integrationsUpdated & project.memorySyncUpdated across SQLite restarts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-project-integrations-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      const sink1 = new EventSink({ dbPath });
      sink1.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p-int',
          name: '集成持久化项目',
          repoPath: 'E:\\仓库\\集成项目',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      sink1.commitCommand({
        type: 'project.updateIntegrations',
        payload: {
          projectId: 'p-int',
          githubRepo: 'acme/demo',
          linearTeamId: 't-eng',
          autoWritebackLinear: true,
        },
      });
      sink1.commitCommand({
        type: 'project.updateMemorySync',
        payload: { projectId: 'p-int', syncMemoryToRepo: true },
      });
      sink1.close();

      const sink2 = new EventSink({ dbPath });
      try {
        const project = sink2.getSnapshot().projects['p-int'];
        expect(project).toBeTruthy();
        expect(project?.githubRepo).toBe('acme/demo');
        expect(project?.linearTeamId).toBe('t-eng');
        expect(project?.autoWritebackLinear).toBe(true);
        expect(project?.syncMemoryToRepo).toBe(true);
      } finally {
        sink2.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('OutboxRunner 微任务边界新入队的 outbox 会被自动重新调度消费，绝不滞留 PENDING', async () => {
    const waitFor = async (cond: () => boolean, timeoutMs = 3000, label = 'condition') => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    const sink = new EventSink({ dbPath: ':memory:' });
    try {
      sink.commitCommand({
        type: 'project.create',
        payload: {
          id: 'p-race',
          name: 'OutboxRace',
          repoPath: 'E:\\repo',
          defaultBaseBranch: 'main',
          verifyCommands: [],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
        },
      });
      sink.commitCommand({
        type: 'run.create',
        payload: { id: 'r-race-1', projectId: 'p-race', title: 'Race Run 1', goal: '', mode: 'single' },
      });
      sink.commitCommand({
        type: 'task.createDraft',
        payload: {
          runId: 'r-race-1',
          tasks: [{ id: 't-race-1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      });
      sink.commitCommand({ type: 'plan.approve', payload: { runId: 'r-race-1' } });

      const executed: string[] = [];
      let scheduled = false;
      const runner = new OutboxRunner(sink, {
        DISPATCH_WORKER: (record) => {
          const payload = record.payload as { taskId?: string };
          if (payload.taskId) executed.push(payload.taskId);
          if (scheduled) return;
          scheduled = true;
          // 第一层微任务先于 runDrainLoop 恢复执行；第二层微任务恰好落在
          // runDrainLoop 已退出但 .finally 尚未复位 draining 的窗口内。
          queueMicrotask(() => {
            queueMicrotask(() => {
              sink.commitCommand({
                type: 'run.create',
                payload: { id: 'r-race-2', projectId: 'p-race', title: 'Race Run 2', goal: '', mode: 'single' },
              });
              sink.commitCommand({
                type: 'task.createDraft',
                payload: {
                  runId: 'r-race-2',
                  tasks: [{ id: 't-race-2', title: 'T2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
                },
              });
              sink.commitCommand({ type: 'plan.approve', payload: { runId: 'r-race-2' } });
              void runner.drain();
            });
          });
        },
      });

      await runner.drain();
      await waitFor(() => executed.includes('t-race-2'), 3000, 'rescheduled drain to process t-race-2');
      await waitFor(
        () =>
          sink.listOutbox('PENDING').length === 0 && sink.listOutbox('PROCESSING').length === 0,
        3000,
        'all outbox items completed',
      );
      expect(executed).toEqual(['t-race-1', 't-race-2']);
      expect(sink.listOutbox().every((item) => item.status === 'COMPLETED')).toBe(true);
    } finally {
      sink.close();
    }
  });
});

describe('TASK-013 SQLite 归档持久化与删除后重启不复活', () => {
  it('归档/取消归档重启持久化，删除项目/对话重启后彻底消失且绝不触碰业务仓库 repoPath', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-arch-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');
    const repoPath = path.join(tempDir, '业务代码仓库');
    await fs.mkdir(path.join(repoPath, '.agent-collab'), { recursive: true });
    await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'src', 'app.ts'), 'export const keep = 42;\n', 'utf8');
    await fs.writeFile(path.join(repoPath, '.agent-collab', 'MEMORY.md'), '# 业务仓库记忆不可删\n', 'utf8');

    const seedProject = (id: string) => ({
      id, name: `项目${id}`, repoPath, defaultBaseBranch: 'main', verifyCommands: [],
      roleBindings: {}, syncMemoryToRepo: false, permissionMode: 'GRADED' as const,
      commandWhitelist: [], maxReviewRejects: 2, maxConsecutiveErrors: 3, maxProcessCrashes: 2,
      silentTimeoutMinutes: 10, maxClarificationRounds: 3,
    });

    try {
      const sink1 = new EventSink({ dbPath });
      try {
        sink1.commitCommand({ type: 'project.create', payload: seedProject('p1') });
        sink1.commitCommand({ type: 'project.create', payload: seedProject('p2') });
        sink1.commitCommand({ type: 'run.create', payload: { id: 'r1', projectId: 'p1', title: 'R1', goal: '', mode: 'multi' } });
        sink1.commitCommand({ type: 'run.create', payload: { id: 'r2', projectId: 'p1', title: 'R2', goal: '', mode: 'multi' } });
        sink1.commitCommand({ type: 'run.create', payload: { id: 'r3', projectId: 'p2', title: 'R3', goal: '', mode: 'multi' } });
        sink1.commitCommand({
          type: 'task.createDraft',
          payload: { runId: 'r1', tasks: [{ id: 't1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }] },
        });
        sink1.commitCommand({
          type: 'task.createDraft',
          payload: { runId: 'r2', tasks: [{ id: 't2', title: 'T2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }] },
        });
        sink1.commitCommand({ type: 'project.archive', payload: { projectId: 'p1', archived: true } });
        sink1.commitCommand({ type: 'run.archive', payload: { runId: 'r2', archived: true } });
      } finally {
        sink1.close();
      }

      // 重启 1：验证归档已持久化到 SQLite
      const sink2 = new EventSink({ dbPath });
      try {
        expect(sink2.getSnapshot().projects['p1']?.archivedAt).toBeTruthy();
        expect(sink2.getSnapshot().runs['r2']?.archivedAt).toBeTruthy();
        expect(sink2.getSnapshot().projects['p2']?.archivedAt).toBeUndefined();

        // 取消归档持久化
        sink2.commitCommand({ type: 'project.archive', payload: { projectId: 'p1', archived: false } });
        sink2.commitCommand({ type: 'run.archive', payload: { runId: 'r2', archived: false } });

        // 预置子表数据以验证跨表 SQL DELETE 无残留
        const db = (sink2 as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
        const insert = (table: string, cols: string, placeholders: string, values: unknown[]) =>
          db.prepare(`INSERT INTO ${table} (${cols}) VALUES (${placeholders})`).run(...values);
        insert('proj_sessions', 'id, run_id, data_json', '?, ?, ?', ['s-del', 'r2', '{}']);
        insert('proj_approvals', 'id, run_id, data_json', '?, ?, ?', ['a-del', 'r2', '{}']);
        insert('proj_checkpoints', 'id, run_id, data_json', '?, ?, ?', ['cp-del', 'r2', '{}']);
        insert('proj_review_cycles', 'id, task_id, data_json', '?, ?, ?', ['rc-del', 't2', '{}']);
        insert('proj_diff_comments', 'id, task_id, data_json', '?, ?, ?', ['dc-del', 't2', '{}']);
        insert('proj_coordinator_turns', 'id, run_id, data_json', '?, ?, ?', ['ct-del', 'r2', '{}']);
        insert('proj_shared_memories', 'id, project_id, data_json', '?, ?, ?', ['mem-del', 'p2', JSON.stringify({ projectId: 'p2' })]);

        // 删除 r2 与 p2（保留 p1 及其 r1）
        sink2.commitCommand({ type: 'run.delete', payload: { runId: 'r2' } });
        sink2.commitCommand({ type: 'project.delete', payload: { projectId: 'p2', deleteSharedMemory: true } });
      } finally {
        sink2.close();
      }

      // 重启 2：验证删除项彻底消失不复活
      const sink3 = new EventSink({ dbPath });
      try {
        const snap = sink3.getSnapshot();
        expect(snap.projects['p1']?.archivedAt).toBeUndefined();
        expect(snap.runs['r1']).toBeDefined();
        expect(snap.runs['r2']).toBeUndefined();
        expect(snap.projects['p2']).toBeUndefined();
        expect(snap.runs['r3']).toBeUndefined();
        expect(snap.tasks['t1']).toBeDefined();

        const db = (sink3 as unknown as { db: { prepare: (sql: string) => { all: (...args: unknown[]) => unknown[] } } }).db;
        for (const [table, col, val] of [
          ['proj_sessions', 'id', 's-del'],
          ['proj_approvals', 'id', 'a-del'],
          ['proj_checkpoints', 'id', 'cp-del'],
          ['proj_review_cycles', 'id', 'rc-del'],
          ['proj_diff_comments', 'id', 'dc-del'],
          ['proj_coordinator_turns', 'id', 'ct-del'],
          ['proj_shared_memories', 'id', 'mem-del'],
        ]) {
          expect(db.prepare(`SELECT id FROM ${table} WHERE ${col} = ?`).all(val)).toEqual([]);
        }
      } finally {
        sink3.close();
      }

      // 硬红线：业务仓库目录与文件 100% 完好
      expect(await fs.readFile(path.join(repoPath, 'src', 'app.ts'), 'utf8')).toContain('42');
      expect(await fs.readFile(path.join(repoPath, '.agent-collab', 'MEMORY.md'), 'utf8')).toContain('不可删');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('TASK-015 SQLite strategies 投影持久化与旧库升级兼容', () => {
  it('persists strategies (including isDefault transitions & delete promotion) and project.updateConfig across SQLite restart', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-strategies-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      const sink1 = new EventSink({ dbPath });
      try {
        sink1.commitCommand({
          type: 'strategy.create',
          payload: {
            id: 's1',
            name: '默认多引擎协作',
            coordinatorProvider: 'agy',
            coordinatorModel: 'gemini-4-neon',
            coordinatorEffort: 'high',
            availableProviders: ['agy', 'qoderclicn'],
            allowedModelsByProvider: { agy: ['gemini-4-neon'] },
            permissionMode: 'GRADED',
            autoApprovePlan: false,
          },
        });
        sink1.commitCommand({
          type: 'strategy.create',
          payload: {
            id: 's2',
            name: '轻量策略',
            coordinatorProvider: 'qoderclicn',
            availableProviders: ['qoderclicn', 'workbuddy'],
            isDefault: true,
          },
        });
        sink1.commitCommand({
          type: 'strategy.update',
          payload: {
            strategyId: 's1',
            name: '默认多引擎协作（改名）',
            autoApprovePlan: true,
          },
        });
        sink1.commitCommand({
          type: 'project.create',
          payload: {
            id: 'p1',
            name: '绑定项目',
            repoPath: 'E:\\策略仓库',
            defaultBaseBranch: 'main',
            verifyCommands: ['pnpm test'],
            strategyId: 's1',
            roleBindings: {},
            syncMemoryToRepo: false,
            permissionMode: 'GRADED',
            commandWhitelist: [],
            maxReviewRejects: 2,
            maxConsecutiveErrors: 3,
            maxProcessCrashes: 2,
            silentTimeoutMinutes: 10,
            maxClarificationRounds: 3,
          },
        });
        sink1.commitCommand({
          type: 'project.updateConfig',
          payload: {
            projectId: 'p1',
            verifyCommands: ['pnpm typecheck', 'pnpm test'],
          },
        });
        // Delete current default s2 -> s1 must be promoted to default and persisted
        sink1.commitCommand({
          type: 'strategy.delete',
          payload: { strategyId: 's2' },
        });
      } finally {
        sink1.close();
      }

      const sink2 = new EventSink({ dbPath });
      try {
        const snap = sink2.getSnapshot();
        expect(Object.keys(snap.strategies)).toEqual(['s1']);
        expect(snap.strategies['s1']?.name).toBe('默认多引擎协作（改名）');
        expect(snap.strategies['s1']?.isDefault).toBe(true);
        expect(snap.strategies['s1']?.autoApprovePlan).toBe(true);
        expect(snap.projects['p1']?.strategyId).toBe('s1');
        expect(snap.projects['p1']?.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);

        // Create s3 and switch default via strategy.setDefault, then verify across another restart
        sink2.commitCommand({
          type: 'strategy.create',
          payload: {
            id: 's3',
            name: '策略 3',
            coordinatorProvider: 'agy',
            availableProviders: ['agy'],
          },
        });
        sink2.commitCommand({
          type: 'strategy.setDefault',
          payload: { strategyId: 's3' },
        });
        sink2.commitCommand({
          type: 'project.updateConfig',
          payload: { projectId: 'p1', strategyId: 's3' },
        });
      } finally {
        sink2.close();
      }

      const sink3 = new EventSink({ dbPath });
      try {
        const snap = sink3.getSnapshot();
        expect(snap.strategies['s1']?.isDefault).toBe(false);
        expect(snap.strategies['s3']?.isDefault).toBe(true);
        expect(snap.projects['p1']?.strategyId).toBe('s3');
      } finally {
        sink3.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('upgrades legacy SQLite database without strategies table seamlessly', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-legacy-upgrade-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      // Create a legacy database schema lacking the `strategies` table
      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            id TEXT UNIQUE NOT NULL,
            type TEXT NOT NULL,
            project_id TEXT,
            run_id TEXT,
            task_id TEXT,
            payload_json TEXT NOT NULL,
            timestamp TEXT NOT NULL
          );
          CREATE TABLE outbox (
            id TEXT PRIMARY KEY,
            event_seq INTEGER NOT NULL,
            effect_type TEXT NOT NULL,
            dedupe_key TEXT UNIQUE NOT NULL,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE TABLE proj_projects (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
          CREATE TABLE proj_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_sessions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_approvals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_review_cycles (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_checkpoints (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_diff_comments (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_shared_memories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data_json TEXT NOT NULL);
          CREATE TABLE proj_coordinator_turns (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, data_json TEXT NOT NULL);
        `);
        const legacyProject = {
          id: 'p-legacy',
          name: '升级前老项目',
          repoPath: 'E:\\legacy',
          defaultBaseBranch: 'main',
          verifyCommands: ['pnpm test'],
          coordinatorProvider: 'agy',
          availableProviders: ['agy'],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'GRADED',
          commandWhitelist: [],
          maxReviewRejects: 2,
          maxConsecutiveErrors: 3,
          maxProcessCrashes: 2,
          silentTimeoutMinutes: 10,
          maxClarificationRounds: 3,
          createdAt: '2026-12-28T00:00:00.000Z',
          updatedAt: '2026-12-28T00:00:00.000Z',
        };
        legacyDb
          .prepare(`INSERT INTO proj_projects (id, data_json) VALUES (?, ?)`)
          .run('p-legacy', JSON.stringify(legacyProject));
        legacyDb.prepare(`INSERT INTO meta (key, value) VALUES ('latest_seq', '1')`).run();
      } finally {
        legacyDb.close();
      }

      // Opening with current EventSink must auto-create `strategies` and `custom_acp_providers` tables and load legacy project untouched
      const sink = new EventSink({ dbPath });
      try {
        const snap = sink.getSnapshot();
        expect(snap.strategies).toEqual({});
        expect(snap.customAcpProviders).toEqual({});
        expect(snap.projects['p-legacy']?.name).toBe('升级前老项目');
        expect(snap.projects['p-legacy']?.strategyId).toBeUndefined();
      } finally {
        sink.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('TASK-017 SQLite custom_acp_providers 持久化与重启还原', () => {
  it('persists custom ACP provider upsert/update/delete across SQLite restarts', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-custom-acp-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      const sink1 = new EventSink({ dbPath });
      try {
        sink1.commitCommand({
          type: 'provider.customAcp.upsert',
          payload: {
            id: 'custom-acp:local-kimi',
            name: '本地 Kimi ACP',
            command: 'C:\\bin\\kimi-acp.cmd',
            args: ['--acp'],
            envKeys: ['KIMI_API_KEY'],
          },
        });
        sink1.commitCommand({
          type: 'provider.customAcp.upsert',
          payload: {
            id: 'custom-acp:temp-agent',
            name: '临时代理',
            command: 'temp-acp',
          },
        });
        sink1.commitCommand({
          type: 'provider.customAcp.upsert',
          payload: {
            id: 'custom-acp:local-kimi',
            name: '本地 Kimi ACP (更新)',
            command: 'C:\\bin\\kimi-acp-v2.cmd',
            args: ['acp', '--stdio'],
            enabled: false,
          },
        });
        sink1.commitCommand({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:temp-agent' },
        });
      } finally {
        sink1.close();
      }

      const sink2 = new EventSink({ dbPath });
      try {
        const snap = sink2.getSnapshot();
        expect(Object.keys(snap.customAcpProviders)).toEqual(['custom-acp:local-kimi']);
        expect(snap.customAcpProviders['custom-acp:local-kimi']).toMatchObject({
          id: 'custom-acp:local-kimi',
          name: '本地 Kimi ACP (更新)',
          command: 'C:\\bin\\kimi-acp-v2.cmd',
          args: ['acp', '--stdio'],
          enabled: false,
        });
        expect(snap.customAcpProviders['custom-acp:temp-agent']).toBeUndefined();
      } finally {
        sink2.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('TASK-019 SQLite api_providers 持久化、重启还原与旧库升级兼容', () => {
  it('persists api_providers upsert/update/delete across SQLite restarts and upgrades legacy DBs without api_providers table', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-providers-中文-'));
    const dbPath = path.join(tempDir, 'switchboard.db');

    try {
      // Simulate legacy DB created before TASK-019 (drop api_providers table after init)
      const sinkLegacy = new EventSink({ dbPath });
      const rawDb = (
        sinkLegacy as unknown as { db: { exec: (sql: string) => void } }
      ).db;
      rawDb.exec('DROP TABLE api_providers;');
      sinkLegacy.close();

      // Reopen upgrades schema transparently without losing data
      const sink1 = new EventSink({ dbPath });
      try {
        sink1.commitCommand({
          type: 'provider.api.upsert',
          payload: {
            id: 'api:anthropic-cn',
            name: 'Anthropic 渠道',
            vendor: 'anthropic',
            baseUrl: 'https://api.anthropic.com/v1',
            models: [
              { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, enabled: true },
            ],
            defaultModel: 'claude-sonnet-4-6',
            defaultEffort: 'high',
          },
        });
        sink1.commitCommand({
          type: 'provider.api.upsert',
          payload: {
            id: 'api:temp-ollama',
            name: '临时 Ollama',
            vendor: 'ollama',
          },
        });
        sink1.commitCommand({
          type: 'provider.api.upsert',
          payload: {
            id: 'api:anthropic-cn',
            name: 'Anthropic 渠道 (更新)',
            vendor: 'anthropic',
            enabled: false,
          },
        });
        sink1.commitCommand({
          type: 'provider.api.delete',
          payload: { providerId: 'api:temp-ollama' },
        });
      } finally {
        sink1.close();
      }

      const sink2 = new EventSink({ dbPath });
      try {
        const snap = sink2.getSnapshot();
        expect(Object.keys(snap.apiProviders)).toEqual(['api:anthropic-cn']);
        expect(snap.apiProviders['api:anthropic-cn']).toMatchObject({
          id: 'api:anthropic-cn',
          name: 'Anthropic 渠道 (更新)',
          vendor: 'anthropic',
          enabled: false,
          defaultModel: 'claude-sonnet-4-6',
        });
        expect(snap.apiProviders['api:temp-ollama']).toBeUndefined();
      } finally {
        sink2.close();
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
