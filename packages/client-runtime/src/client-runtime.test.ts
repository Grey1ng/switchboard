import { describe, expect, it, vi } from 'vitest';
import type {
  ClientCommand,
  Project,
  Run,
  ServerEvent,
  SnapshotResponse,
  TaskCard,
  WsEnvelope,
} from '@switchboard/contracts';
import {
  SwitchboardClientRuntime,
  buildWsUrl,
  normalizeServerUrl,
  type FetchLike,
  type SocketLike,
} from './client-runtime.js';
import { createEmptySnapshot, projectEvent } from './projection.js';

const T0 = '2026-12-27T10:00:00.000Z';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.closed = true;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  receive(frame: WsEnvelope): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }

  frames(): WsEnvelope[] {
    return this.sent.map((raw) => JSON.parse(raw) as WsEnvelope);
  }
}

function makeProject(): Project {
  return {
    id: 'p1',
    name: '演示仓库',
    repoPath: 'E:/demo-repo',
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
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeRun(): Run {
  return {
    id: 'r1',
    projectId: 'p1',
    title: '首轮联调',
    goal: '',
    mode: 'multi',
    status: 'ACTIVE',
    baseBranch: 'main',
    integrationBranch: 'collab/run-r1',
    createdAt: T0,
    updatedAt: T0,
  };
}

function makeTask(overrides: Partial<TaskCard> = {}): TaskCard {
  return {
    id: 't1',
    projectId: 'p1',
    runId: 'r1',
    title: '接入工作台',
    spec: '',
    role: 'WORKER',
    status: 'DRAFT',
    dependsOn: [],
    providerId: 'agy',
    reviewRejectCount: 0,
    consecutiveErrorCount: 0,
    crashCount: 0,
    clarificationCount: 0,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeSnapshot(latestSeq: number): SnapshotResponse {
  const base = createEmptySnapshot();
  return {
    ...base,
    latestSeq,
    projects: { p1: makeProject() },
    runs: { r1: makeRun() },
    tasks: { t1: makeTask() },
  };
}

function makeHarness(overrides: Partial<ConstructorParameters<typeof SwitchboardClientRuntime>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  const runtime = new SwitchboardClientRuntime({
    serverUrl: '127.0.0.1:4310',
    token: 'secret-token',
    webSocketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    reconnectBaseDelayMs: 2,
    reconnectMaxDelayMs: 10,
    commandTimeoutMs: 300,
    ...overrides,
  });
  return { runtime, sockets };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('SwitchboardClientRuntime', () => {
  it('建连后订阅快照，实时持久化事件与命令回执推进游标并更新状态投影', async () => {
    const { runtime, sockets } = makeHarness();
    runtime.start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('ws://127.0.0.1:4310/ws?token=secret-token');
    expect(runtime.getState().status).toBe('connecting');

    const socket = sockets[0]!;
    socket.open();
    socket.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 3 });
    expect(runtime.getState().status).toBe('connected');
    expect(socket.frames()).toEqual([{ kind: 'subscribe' }]);

    socket.receive({ kind: 'snapshot', snapshot: makeSnapshot(3) });
    expect(runtime.getState().lastSeq).toBe(3);
    expect(runtime.getState().snapshot.projects.p1?.name).toBe('演示仓库');
    expect(runtime.getState().snapshot.tasks.t1?.status).toBe('DRAFT');

    // 经 WS 发送命令并等待 command_ack，回执内事件同样推进投影
    const command: ClientCommand = {
      type: 'plan.approve',
      payload: { runId: 'r1' },
    };
    const pending = runtime.sendCommand(command);
    const commandFrame = socket.frames().at(-1);
    expect(commandFrame?.kind).toBe('command');
    if (commandFrame?.kind !== 'command') throw new Error('expected command frame');
    expect(commandFrame.command).toEqual(command);

    socket.receive({
      kind: 'command_ack',
      requestId: commandFrame.requestId,
      ok: true,
      events: [
        {
          seq: 4,
          id: 'ev-4',
          timestamp: T0,
          type: 'task.statusChanged',
          payload: { taskId: 't1', fromStatus: 'DRAFT', toStatus: 'READY' },
        },
      ],
    });
    const ack = await pending;
    expect(ack.ok).toBe(true);
    expect(runtime.getState().lastSeq).toBe(4);
    expect(runtime.getState().snapshot.latestSeq).toBe(4);
    expect(runtime.getState().snapshot.tasks.t1?.status).toBe('READY');

    // 实时广播事件（非流帧）推进游标
    socket.receive({
      kind: 'event',
      event: {
        seq: 5,
        id: 'ev-5',
        timestamp: T0,
        type: 'project.whitelistUpdated',
        payload: { projectId: 'p1', command: 'git push' },
      },
    });
    expect(runtime.getState().lastSeq).toBe(5);
    expect(runtime.getState().snapshot.projects.p1?.commandWhitelist).toEqual(['git push']);

    // 重复 seq 的事件幂等忽略
    socket.receive({
      kind: 'event',
      event: {
        seq: 5,
        id: 'ev-5',
        timestamp: T0,
        type: 'project.whitelistUpdated',
        payload: { projectId: 'p1', command: 'git push' },
      },
    });
    expect(runtime.getState().snapshot.projects.p1?.commandWhitelist).toEqual(['git push']);
    expect(runtime.getState().lastSeq).toBe(5);

    // 命令失败回执
    const rejected = runtime.sendCommand({ type: 'run.complete', payload: { runId: 'r1' } });
    const rejectedFrame = socket.frames().at(-1);
    if (rejectedFrame?.kind !== 'command') throw new Error('expected command frame');
    socket.receive({
      kind: 'command_ack',
      requestId: rejectedFrame.requestId,
      ok: false,
      error: '任务仍在运行，无法结案',
    });
    await expect(rejected).resolves.toEqual({ ok: false, error: '任务仍在运行，无法结案' });

    runtime.stop();
    expect(runtime.getState().status).toBe('stopped');
  });

  it('agent.streamUpdate 不推进 lastSeq，断线重连后以真实持久化游标 subscribe(lastSeq) 补拉', async () => {
    const { runtime, sockets } = makeHarness();
    runtime.start();
    const first = sockets[0]!;
    first.open();
    first.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 2 });
    first.receive({ kind: 'snapshot', snapshot: makeSnapshot(2) });
    expect(runtime.getState().lastSeq).toBe(2);

    // 瞬态流帧：即使 seq 很大（服务端 Math.max(1, latestSeq) 或异常值）也不得推进游标
    first.receive({
      kind: 'event',
      event: {
        seq: 999,
        id: 'stream-1',
        timestamp: T0,
        type: 'agent.streamUpdate',
        payload: {
          update: { sessionId: 's-coord', kind: 'assistant_delta', text: '正在拆解任务', timestamp: T0 },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 2,
        id: 'stream-2',
        timestamp: T0,
        type: 'agent.streamUpdate',
        payload: {
          update: {
            sessionId: 's-coord',
            kind: 'tool_started',
            toolCallId: 'call-1',
            title: 'board_create_tasks',
            timestamp: T0,
          },
        },
      },
    });
    expect(runtime.getState().lastSeq).toBe(2);
    expect(runtime.getState().snapshot.latestSeq).toBe(2);
    expect(runtime.getState().streams['s-coord']).toHaveLength(2);

    // 断线 → 自动重连
    first.drop();
    expect(runtime.getState().status).toBe('reconnecting');
    await wait(20);
    expect(sockets).toHaveLength(2);
    const second = sockets[1]!;
    second.open();
    second.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 5 });

    const subscribeFrames = second.frames();
    expect(subscribeFrames).toEqual([{ kind: 'subscribe', lastSeq: 2 }]);

    // 服务端补拉 seq 3/4/5 的持久化事件全部被应用，没有跳过
    second.receive({
      kind: 'event',
      event: {
        seq: 3,
        id: 'ev-3',
        timestamp: T0,
        type: 'task.statusChanged',
        payload: { taskId: 't1', fromStatus: 'DRAFT', toStatus: 'READY' },
      },
    });
    second.receive({
      kind: 'event',
      event: {
        seq: 4,
        id: 'ev-4',
        timestamp: T0,
        type: 'task.statusChanged',
        payload: { taskId: 't1', fromStatus: 'READY', toStatus: 'RUNNING', sessionId: 's-worker' },
      },
    });
    second.receive({
      kind: 'event',
      event: {
        seq: 5,
        id: 'ev-5',
        timestamp: T0,
        type: 'approval.created',
        payload: {
          approval: {
            id: 'a1',
            projectId: 'p1',
            runId: 'r1',
            taskId: 't1',
            kind: 'TOOL_PERMISSION',
            action: 'git push',
            riskLevel: 'HIGH',
            riskTags: [],
            description: '需要推送分支',
            status: 'PENDING',
            createdAt: T0,
          },
        },
      },
    });
    expect(runtime.getState().lastSeq).toBe(5);
    expect(runtime.getState().snapshot.tasks.t1?.status).toBe('RUNNING');
    expect(runtime.getState().snapshot.tasks.t1?.activeSessionId).toBe('s-worker');
    expect(runtime.getState().snapshot.approvals.a1?.status).toBe('PENDING');
  });

  it('agent.streamUpdate 按 runId 聚合进 coordinatorStreams、按 taskId 聚合进 taskStreams，同时保留会话流且不推进游标', async () => {
    const { runtime, sockets } = makeHarness();
    runtime.start();
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 4 });
    socket.receive({ kind: 'snapshot', snapshot: makeSnapshot(4) });

    // 总控流：带 runId、无 taskId
    socket.receive({
      kind: 'event',
      event: {
        seq: 900,
        id: 'stream-coord-1',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          update: {
            sessionId: 'acp-coord-1',
            kind: 'assistant_delta',
            text: '正在拆解任务',
            timestamp: T0,
          },
        },
      },
    });
    // Worker 流：同时带 runId 与 taskId
    socket.receive({
      kind: 'event',
      event: {
        seq: 901,
        id: 'stream-task-1',
        timestamp: T0,
        runId: 'r1',
        taskId: 't1',
        type: 'agent.streamUpdate',
        payload: {
          update: {
            sessionId: 'acp-worker-1',
            kind: 'tool_started',
            toolCallId: 'call-1',
            title: 'run_command',
            timestamp: T0,
          },
        },
      },
    });
    socket.receive({
      kind: 'event',
      event: {
        seq: 902,
        id: 'stream-task-2',
        timestamp: T0,
        runId: 'r1',
        taskId: 't1',
        type: 'agent.streamUpdate',
        payload: {
          update: {
            sessionId: 'acp-worker-1',
            kind: 'assistant_delta',
            text: '已修复测试',
            timestamp: T0,
          },
        },
      },
    });

    const state = runtime.getState();
    expect(state.coordinatorStreams.r1).toHaveLength(1);
    expect(state.coordinatorStreams.r1?.[0]).toMatchObject({
      sessionId: 'acp-coord-1',
      kind: 'assistant_delta',
      text: '正在拆解任务',
    });
    expect(state.taskStreams.t1).toHaveLength(2);
    expect(state.taskStreams.t1?.[1]).toMatchObject({
      sessionId: 'acp-worker-1',
      kind: 'assistant_delta',
      text: '已修复测试',
    });
    // 会话流向后兼容保留
    expect(state.streams['acp-coord-1']).toHaveLength(1);
    expect(state.streams['acp-worker-1']).toHaveLength(2);
    // 瞬态流帧绝不推进持久化游标
    expect(state.lastSeq).toBe(4);
    expect(state.snapshot.latestSeq).toBe(4);
    runtime.stop();
  });

  it('服务端重置（hello.latestSeq 小于本地游标）时回退全量快照订阅', async () => {
    const { runtime, sockets } = makeHarness();
    runtime.start();
    const first = sockets[0]!;
    first.open();
    first.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 8 });
    first.receive({ kind: 'snapshot', snapshot: makeSnapshot(8) });
    expect(runtime.getState().lastSeq).toBe(8);

    first.drop();
    await wait(20);
    const second = sockets[1]!;
    second.open();
    second.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 0 });
    expect(runtime.getState().lastSeq).toBe(0);
    expect(second.frames()).toEqual([{ kind: 'subscribe' }]);
    second.receive({ kind: 'snapshot', snapshot: createEmptySnapshot() });
    expect(runtime.getState().snapshot.projects).toEqual({});
    runtime.stop();
  });

  it('WS 不可用时命令降级为 HTTP，并携带鉴权头；HTTP 查询端点正确编码参数', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/api/commands')) {
        return new Response(
          JSON.stringify({
            ok: true,
            latestSeq: 1,
            events: [
              {
                seq: 1,
                id: 'ev-1',
                timestamp: T0,
                type: 'task.created',
                payload: { task: makeTask({ id: 't2', title: '手动新建草稿卡' }) },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'ok',
            version: '0.1.0',
            bindHost: '127.0.0.1',
            uptimeMs: 12,
            latestSeq: 1,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/runs/r1/diff')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runId: 'r1',
            baseBranch: 'main',
            integrationBranch: 'collab/run-r1',
            diff: '',
            taskDiffs: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/projects/p1/memory')) {
        return new Response(
          JSON.stringify({ ok: true, projectId: 'p1', memories: [], handoffs: [] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/runs/r1/coordinator/prompt')) {
        return new Response(
          JSON.stringify({ ok: true, sessionId: 's1', acpSessionId: 'acp-1', stopReason: 'end_turn' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: '未找到' }), { status: 404 });
    });

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310/',
      token: 'secret-token',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const command: ClientCommand = {
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [{ title: '手动新建草稿卡', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    };
    const result = await runtime.sendCommand(command);
    expect(result.ok).toBe(true);
    expect(runtime.getState().snapshot.tasks.t2?.title).toBe('手动新建草稿卡');
    expect(runtime.getState().lastSeq).toBe(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:4310/api/commands');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-token');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(command);

    const health = await runtime.getHealth();
    expect(health.status).toBe('ok');
    const diff = await runtime.getRunDiff('r1');
    expect(diff.integrationBranch).toBe('collab/run-r1');
    await runtime.getProjectMemory('p1', { includeHandoffs: true, runId: 'r1' });
    const memoryCall = calls.find((c) => c.url.includes('/api/projects/p1/memory'));
    expect(memoryCall?.url).toBe(
      'http://127.0.0.1:4310/api/projects/p1/memory?includeHandoffs=true&runId=r1',
    );
    const prompt = await runtime.sendCoordinatorPrompt('r1', '请拆解任务');
    expect(prompt.stopReason).toBe('end_turn');
    const promptCall = calls.find((c) => c.url.endsWith('/coordinator/prompt'));
    expect(JSON.parse(String(promptCall?.init.body))).toEqual({ prompt: '请拆解任务' });

    // HTTP 错误响应转为中文错误信息
    await expect(runtime.getRunDiff('missing')).rejects.toThrow('未找到');
  });

  it('系统建项接口 pickFolder / inspectFolder / initGit 携带鉴权头与正确请求体', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/api/system/pick-folder')) {
        return new Response(
          JSON.stringify({
            ok: true,
            cancelled: false,
            path: 'E:/demo-repo',
            inspection: {
              path: 'E:/demo-repo',
              exists: true,
              isDirectory: true,
              name: 'demo-repo',
              isGitRepo: true,
              gitRoot: 'E:/demo-repo',
              defaultBranch: 'main',
              hasUncommittedChanges: false,
              hasCommits: true,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/system/inspect-folder')) {
        return new Response(
          JSON.stringify({
            ok: true,
            path: 'E:/plain-folder',
            exists: true,
            isDirectory: true,
            name: 'plain-folder',
            isGitRepo: false,
            hasUncommittedChanges: false,
            hasCommits: false,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/system/init-git')) {
        return new Response(
          JSON.stringify({
            ok: true,
            initialized: true,
            alreadyGitRepo: false,
            path: 'E:/plain-folder',
            exists: true,
            isDirectory: true,
            name: 'plain-folder',
            isGitRepo: true,
            gitRoot: 'E:/plain-folder',
            defaultBranch: 'main',
            currentBranch: 'main',
            hasUncommittedChanges: false,
            hasCommits: false,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: '未找到' }), { status: 404 });
    });

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'secret-token',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const picked = await runtime.pickFolder({ initialPath: 'E:/repos', title: '选择项目文件夹' });
    expect(picked.ok).toBe(true);
    expect(picked.cancelled).toBe(false);
    expect(picked.path).toBe('E:/demo-repo');
    expect(picked.inspection?.name).toBe('demo-repo');
    const pickCall = calls.find((c) => c.url.endsWith('/api/system/pick-folder'));
    expect(pickCall?.init.method).toBe('POST');
    expect((pickCall?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token',
    );
    expect(JSON.parse(String(pickCall?.init.body))).toEqual({
      initialPath: 'E:/repos',
      title: '选择项目文件夹',
    });

    const inspected = await runtime.inspectFolder('E:/plain-folder');
    expect(inspected.isGitRepo).toBe(false);
    expect(inspected.name).toBe('plain-folder');
    const inspectCall = calls.find((c) => c.url.endsWith('/api/system/inspect-folder'));
    expect((inspectCall?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token',
    );
    expect(JSON.parse(String(inspectCall?.init.body))).toEqual({ path: 'E:/plain-folder' });

    const initialized = await runtime.initGit('E:/plain-folder', 'main');
    expect(initialized.initialized).toBe(true);
    expect(initialized.isGitRepo).toBe(true);
    const initCall = calls.find((c) => c.url.endsWith('/api/system/init-git'));
    expect((initCall?.init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token',
    );
    expect(JSON.parse(String(initCall?.init.body))).toEqual({
      path: 'E:/plain-folder',
      defaultBranch: 'main',
    });
  });

  it('模型目录、AIHOT 编程榜与总控配置接口携带鉴权头并正确处理刷新参数与请求体', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.includes('/api/providers/catalog')) {
        return new Response(
          JSON.stringify({
            ok: true,
            providers: [
              {
                providerId: 'agy',
                available: true,
                acpSupported: true,
                probeSource: 'acp',
                defaultModel: 'gemini-4-neon',
                models: [
                  {
                    id: 'gemini-4-neon',
                    name: 'Gemini Neon',
                    locked: false,
                    recommendedDefaultAllowed: true,
                    aihotRank: 6,
                    aihotScore: 75.3,
                  },
                ],
                supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
                defaultEffort: 'high',
                probedAt: T0,
              },
            ],
            leaderboard: {
              source: 'https://example.invalid/coding.md',
              updatedAtSource: '2026-12-27 20:05（北京时间）',
              fetchedAt: T0,
              stale: false,
              entryCount: 1,
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/leaderboard/coding')) {
        return new Response(
          JSON.stringify({
            ok: true,
            leaderboard: {
              source: 'https://example.invalid/coding.md',
              category: 'coding',
              updatedAtSource: '2026-12-27 20:05（北京时间）',
              fetchedAt: T0,
              stale: false,
              entries: [{ rank: 6, model: 'Gemini 4 Neon', vendor: 'Google', score: 75.3 }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/leaderboard/coding/sync')) {
        return new Response(
          JSON.stringify({
            ok: true,
            synced: true,
            leaderboard: {
              source: 'https://example.invalid/coding.md',
              category: 'coding',
              fetchedAt: T0,
              stale: false,
              entries: [{ rank: 6, model: 'Gemini 4 Neon', vendor: 'Google', score: 75.3 }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/runs/r1/coordinator/config')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runId: 'r1',
            coordinatorModel: 'gemini-4-carbon',
            coordinatorEffort: 'medium',
            appliedLive: true,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: '未找到' }), { status: 404 });
    });

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'secret-token',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const catalog = await runtime.getProviderCatalog();
    expect(catalog.ok).toBe(true);
    expect(catalog.providers[0]?.models[0]?.aihotScore).toBe(75.3);
    expect(catalog.providers[0]?.defaultEffort).toBe('high');
    await runtime.getProviderCatalog({ refresh: true });

    const catalogCalls = calls.filter((c) => c.url.includes('/api/providers/catalog'));
    expect(catalogCalls.map((c) => c.url)).toEqual([
      'http://127.0.0.1:4310/api/providers/catalog',
      'http://127.0.0.1:4310/api/providers/catalog?refresh=true',
    ]);

    const board = await runtime.getCodingLeaderboard();
    expect(board.leaderboard.entries[0]?.model).toBe('Gemini 4 Neon');
    const sync = await runtime.syncCodingLeaderboard();
    expect(sync.synced).toBe(true);
    const syncCall = calls.find((c) => c.url.endsWith('/api/leaderboard/coding/sync'));
    expect(syncCall?.init.method).toBe('POST');

    const updated = await runtime.updateCoordinatorConfig('r1', {
      coordinatorModel: 'gemini-4-carbon',
      coordinatorEffort: 'medium',
    });
    expect(updated.appliedLive).toBe(true);
    expect(updated.coordinatorEffort).toBe('medium');
    const configCall = calls.find((c) => c.url.endsWith('/api/runs/r1/coordinator/config'));
    expect(configCall?.init.method).toBe('POST');
    expect(JSON.parse(String(configCall?.init.body))).toEqual({
      coordinatorModel: 'gemini-4-carbon',
      coordinatorEffort: 'medium',
    });

    for (const call of calls) {
      const headers = call.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer secret-token');
    }
  });

  it('缺少令牌时不建立连接，URL 工具函数正确规范化', () => {
    const { runtime, sockets } = makeHarness({ token: '' });
    runtime.start();
    expect(sockets).toHaveLength(0);
    expect(runtime.getState().status).toBe('idle');
    expect(runtime.getState().lastError).toBe('缺少访问令牌');

    expect(normalizeServerUrl('127.0.0.1:4310/')).toBe('http://127.0.0.1:4310');
    expect(normalizeServerUrl('ws://127.0.0.1:4310')).toBe('http://127.0.0.1:4310');
    expect(normalizeServerUrl('https://localhost:4310')).toBe('https://localhost:4310');
    expect(buildWsUrl('https://localhost:4310', 'abc')).toBe(
      'wss://localhost:4310/ws?token=abc',
    );
  });
});

describe('projectEvent 状态投影', () => {
  it('投影审批裁决、熔断、PR 状态、澄清与 Checkpoint 事件', () => {
    let snapshot = makeSnapshot(0);
    const approvalEvent: ServerEvent = {
      seq: 1,
      id: 'e1',
      timestamp: T0,
      type: 'approval.created',
      payload: {
        approval: {
          id: 'a1',
          projectId: 'p1',
          runId: 'r1',
          taskId: 't1',
          kind: 'TOOL_PERMISSION',
          action: 'git push',
          riskLevel: 'HIGH',
          riskTags: ['GIT_PUSH'],
          description: '推送分支',
          status: 'PENDING',
          createdAt: T0,
        },
      },
    };
    snapshot = projectEvent(snapshot, approvalEvent);
    expect(snapshot.approvals.a1?.status).toBe('PENDING');

    snapshot = projectEvent(snapshot, {
      seq: 2,
      id: 'e2',
      timestamp: T0,
      type: 'approval.resolved',
      payload: { approvalId: 'a1', decision: 'ALLOW_PROJECT_WHITELIST', decidedAt: T0 },
    });
    expect(snapshot.approvals.a1?.status).toBe('APPROVED');
    expect(snapshot.approvals.a1?.decision).toBe('ALLOW_PROJECT_WHITELIST');

    snapshot = projectEvent(snapshot, {
      seq: 3,
      id: 'e3',
      timestamp: T0,
      type: 'task.escalated',
      payload: {
        taskId: 't1',
        fromStatus: 'IN_REVIEW',
        reason: 'REVIEW_REJECT_LIMIT',
        detail: '审查连续拒绝 2 次',
        reviewRejectCount: 2,
        consecutiveErrorCount: 0,
        crashCount: 0,
      },
    });
    expect(snapshot.tasks.t1?.status).toBe('PAUSED_ESCALATED');
    expect(snapshot.tasks.t1?.escalationReason).toBe('REVIEW_REJECT_LIMIT');
    expect(snapshot.tasks.t1?.reviewRejectCount).toBe(2);

    snapshot = projectEvent(snapshot, {
      seq: 4,
      id: 'e4',
      timestamp: T0,
      type: 'task.statusChanged',
      payload: { taskId: 't1', fromStatus: 'PAUSED_ESCALATED', toStatus: 'READY', resetCounters: true },
    });
    expect(snapshot.tasks.t1?.status).toBe('READY');
    expect(snapshot.tasks.t1?.reviewRejectCount).toBe(0);
    expect(snapshot.tasks.t1?.escalationReason).toBeUndefined();

    snapshot = projectEvent(snapshot, {
      seq: 5,
      id: 'e5',
      timestamp: T0,
      type: 'run.prUpdated',
      payload: { runId: 'r1', prNumber: 12, prUrl: 'https://example.com/pr/12', prStatus: 'OPEN' },
    });
    expect(snapshot.runs.r1?.prNumber).toBe(12);
    expect(snapshot.runs.r1?.prStatus).toBe('OPEN');

    snapshot = projectEvent(snapshot, {
      seq: 6,
      id: 'e6',
      timestamp: T0,
      type: 'checkpoint.created',
      payload: {
        checkpoint: {
          id: 'cp1',
          projectId: 'p1',
          runId: 'r1',
          seq: 1,
          gitRef: 'refs/switchboard/checkpoints/r1/1',
          commitSha: 'abc123',
          eventSeq: 6,
          label: '合并前快照',
          kind: 'PRE_MERGE',
          taskStatuses: { t1: 'READY' },
          createdAt: T0,
        },
      },
    });
    expect(snapshot.checkpoints.cp1?.label).toBe('合并前快照');
    expect(snapshot.tasks.t1?.status).toBe('READY');
  });

  it('投影 task.statusChanged.providerId、澄清请求/升级/回答状态，并记录换派与验收记录', () => {
    let snapshot = makeSnapshot(0);

    snapshot = projectEvent(snapshot, {
      seq: 1,
      id: 'e1',
      timestamp: T0,
      type: 'task.statusChanged',
      payload: {
        taskId: 't1',
        fromStatus: 'READY',
        toStatus: 'DISPATCHED',
        providerId: 'qoderclicn',
        sessionId: 's-qoder',
      },
    });
    expect(snapshot.tasks.t1?.status).toBe('DISPATCHED');
    expect(snapshot.tasks.t1?.providerId).toBe('qoderclicn');
    expect(snapshot.tasks.t1?.activeSessionId).toBe('s-qoder');

    snapshot = projectEvent(snapshot, {
      seq: 2,
      id: 'e2',
      timestamp: T0,
      type: 'task.clarificationRequested',
      payload: {
        taskId: 't1',
        clarificationId: 'c1',
        question: '需要确认接口字段吗？',
        round: 1,
        escalatedToHuman: false,
      },
    });
    expect(snapshot.tasks.t1?.status).toBe('AWAITING_CLARIFICATION');
    expect(snapshot.tasks.t1?.pendingClarification?.id).toBe('c1');
    expect(snapshot.tasks.t1?.pendingClarification?.escalatedToHuman).toBe(false);

    snapshot = projectEvent(snapshot, {
      seq: 3,
      id: 'e3',
      timestamp: T0,
      type: 'task.clarificationEscalated',
      payload: { taskId: 't1', clarificationId: 'c1', reason: '连续 3 轮未澄清' },
    });
    expect(snapshot.tasks.t1?.pendingClarification?.escalatedToHuman).toBe(true);

    snapshot = projectEvent(snapshot, {
      seq: 4,
      id: 'e4',
      timestamp: T0,
      type: 'task.clarificationAnswered',
      payload: { taskId: 't1', clarificationId: 'c1', answer: '使用现有字段', answeredBy: 'HUMAN' },
    });
    expect(snapshot.tasks.t1?.status).toBe('RUNNING');
    expect(snapshot.tasks.t1?.pendingClarification).toBeUndefined();

    snapshot = projectEvent(snapshot, {
      seq: 6,
      id: 'e6',
      timestamp: T0,
      type: 'reviewCycle.recorded',
      payload: {
        reviewCycle: {
          id: 'rc1',
          projectId: 'p1',
          runId: 'r1',
          taskId: 't1',
          cycleNumber: 1,
          verdict: 'REQUEST_CHANGES',
          reassignProviderId: 'agy',
          summary: '测试失败，换派返工',
          comments: [{ filePath: 'src/app.ts', line: 12, severity: 'MAJOR', body: '缺少边界处理' }],
          createdAt: T0,
        },
      },
    });
    expect(snapshot.reviewCycles.rc1?.reassignProviderId).toBe('agy');
    expect(snapshot.reviewCycles.rc1?.comments[0]?.filePath).toBe('src/app.ts');
  });

  it('投影 run.coordinatorConfigUpdated 与 task.statusChanged 的 model/effort', () => {
    let snapshot = makeSnapshot(0);

    snapshot = projectEvent(snapshot, {
      seq: 1,
      id: 'e1',
      timestamp: T0,
      type: 'run.coordinatorConfigUpdated',
      payload: { runId: 'r1', coordinatorModel: 'gemini-4-carbon', coordinatorEffort: 'medium' },
    });
    expect(snapshot.runs.r1?.coordinatorModel).toBe('gemini-4-carbon');
    expect(snapshot.runs.r1?.coordinatorEffort).toBe('medium');

    // 仅更新思考强度时保留既有模型
    snapshot = projectEvent(snapshot, {
      seq: 2,
      id: 'e2',
      timestamp: T0,
      type: 'run.coordinatorConfigUpdated',
      payload: { runId: 'r1', coordinatorEffort: 'xhigh' },
    });
    expect(snapshot.runs.r1?.coordinatorModel).toBe('gemini-4-carbon');
    expect(snapshot.runs.r1?.coordinatorEffort).toBe('xhigh');

    snapshot = projectEvent(snapshot, {
      seq: 3,
      id: 'e3',
      timestamp: T0,
      type: 'task.statusChanged',
      payload: {
        taskId: 't1',
        fromStatus: 'READY',
        toStatus: 'DISPATCHED',
        providerId: 'qoderclicn',
        model: 'kmodel',
        effort: 'high',
      },
    });
    expect(snapshot.tasks.t1?.providerId).toBe('qoderclicn');
    expect(snapshot.tasks.t1?.model).toBe('kmodel');
    expect(snapshot.tasks.t1?.effort).toBe('high');

    // 事件未携带 model/effort 时保持原值
    snapshot = projectEvent(snapshot, {
      seq: 4,
      id: 'e4',
      timestamp: T0,
      type: 'task.statusChanged',
      payload: { taskId: 't1', fromStatus: 'DISPATCHED', toStatus: 'RUNNING' },
    });
    expect(snapshot.tasks.t1?.model).toBe('kmodel');
    expect(snapshot.tasks.t1?.effort).toBe('high');

    // 未知 Run 的配置事件保持快照引用不变
    const unchanged = projectEvent(snapshot, {
      seq: 5,
      id: 'e5',
      timestamp: T0,
      type: 'run.coordinatorConfigUpdated',
      payload: { runId: 'missing', coordinatorModel: 'x' },
    });
    expect(unchanged).toBe(snapshot);
  });

  it('按 turnId 无截断聚合 >700 帧正文与轨迹、同步命令/用量且绝不推进 lastSeq，支持断线补拉恢复轮次与新增 HTTP 接口', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/api/runs/r1/coordinator/cancel')) {
        return new Response(
          JSON.stringify({ ok: true, runId: 'r1', cancelled: true, turnId: 'turn-live' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/runs/r1/coordinator/reset')) {
        return new Response(
          JSON.stringify({ ok: true, reset: true, runId: 'r1' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/runs/r1/coordinator/meta')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runId: 'r1',
            sessionActive: true,
            activeTurnId: 'turn-live',
            commands: [
              { name: 'new', description: '重置会话', source: 'builtin' },
              { name: 'compact', description: '压缩上下文', source: 'acp' },
            ],
            usage: { used: 3200, size: 128000, updatedAt: T0 },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/runs/r1/coordinator/turns')) {
        return new Response(
          JSON.stringify({
            ok: true,
            runId: 'r1',
            turns: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/projects/p1/files')) {
        return new Response(
          JSON.stringify({
            ok: true,
            projectId: 'p1',
            files: [{ path: 'src/中文组件.tsx', name: '中文组件.tsx', dir: 'src' }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: '未找到' }), { status: 404 });
    });

    const { runtime, sockets } = makeHarness({ fetchImpl: fetchImpl as unknown as FetchLike });
    runtime.start();
    const first = sockets[0]!;
    first.open();
    first.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 5 });
    first.receive({ kind: 'snapshot', snapshot: makeSnapshot(5) });

    // Start turn (persisted seq 6)
    first.receive({
      kind: 'event',
      event: {
        seq: 6,
        id: 'ev-6',
        timestamp: T0,
        projectId: 'p1',
        runId: 'r1',
        type: 'coordinator.turnStarted',
        payload: {
          turn: {
            id: 'turn-live',
            projectId: 'p1',
            runId: 'r1',
            seqNumber: 1,
            origin: 'USER',
            userPrompt: '长回复测试',
            assistantText: '',
            traceItems: [],
            status: 'STREAMING',
            providerId: 'agy',
            startedAt: T0,
          },
        },
      },
    });
    expect(runtime.getState().lastSeq).toBe(6);
    expect(runtime.getState().activeTurnStreams?.['turn-live']?.livePhase).toBe('starting');

    // Push commands_updated, usage_updated, config_updated, thinking x2, tool start/end, and 720 assistant_delta frames
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-cmd',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: {
            sessionId: 'acp-1',
            kind: 'commands_updated',
            commands: [{ name: 'compact', description: '压缩', source: 'acp' }],
            timestamp: T0,
          },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-usage',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'usage_updated', used: 2048, size: 128000, timestamp: T0 },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-cfg',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'config_updated', configOptions: [{ id: 'model' }], timestamp: T0 },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-th1',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'thinking', text: '思考A', timestamp: T0 },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-th2',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'thinking', text: '思考B', timestamp: T0 },
        },
      },
    });
    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-tool1',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'tool_started', toolCallId: 'tc-1', title: '搜索仓库', timestamp: T0 },
        },
      },
    });
    expect(runtime.getState().activeTurnStreams?.['turn-live']?.livePhase).toBe('tool');
    expect(runtime.getState().activeTurnStreams?.['turn-live']?.activeToolTitle).toBe('搜索仓库');

    first.receive({
      kind: 'event',
      event: {
        seq: 9999,
        id: 's-tool2',
        timestamp: T0,
        runId: 'r1',
        type: 'agent.streamUpdate',
        payload: {
          turnId: 'turn-live',
          update: { sessionId: 'acp-1', kind: 'tool_completed', toolCallId: 'tc-1', status: 'completed', timestamp: T0 },
        },
      },
    });

    let expectedFullText = '';
    for (let i = 1; i <= 720; i++) {
      const piece = `P${i}-`;
      expectedFullText += piece;
      first.receive({
        kind: 'event',
        event: {
          seq: 9999,
          id: `s-delta-${i}`,
          timestamp: T0,
          runId: 'r1',
          type: 'agent.streamUpdate',
          payload: {
            turnId: 'turn-live',
            update: { sessionId: 'acp-1', kind: 'assistant_delta', text: piece, timestamp: T0 },
          },
        },
      });
    }

    const midState = runtime.getState();
    // 绝不推进 lastSeq！
    expect(midState.lastSeq).toBe(6);
    expect(midState.snapshot.latestSeq).toBe(6);
    // 720 帧正文零截断！
    expect(midState.activeTurnStreams?.['turn-live']?.assistantText).toBe(expectedFullText);
    expect(midState.activeTurnStreams?.['turn-live']?.livePhase).toBe('answering');
    // 连续思考合并为 1 条，工具合并为 1 条，零协议噪音！
    expect(midState.activeTurnStreams?.['turn-live']?.traceItems).toHaveLength(2);
    expect(midState.activeTurnStreams?.['turn-live']?.traceItems[0]).toMatchObject({
      kind: 'thinking',
      text: '思考A思考B',
    });
    expect(midState.activeTurnStreams?.['turn-live']?.traceItems[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'tc-1',
      status: 'completed',
    });
    expect(midState.coordinatorCommands?.r1?.[0]?.name).toBe('compact');
    expect(midState.coordinatorUsage?.r1).toMatchObject({ used: 2048, size: 128000 });

    // 断线重连后应以 lastSeq=6 补拉，并收到 coordinator.turnFinished(seq=7) 清理瞬态缓冲
    first.drop();
    await wait(20);
    const second = sockets[1]!;
    second.open();
    second.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 7 });
    expect(second.frames()).toEqual([{ kind: 'subscribe', lastSeq: 6 }]);

    second.receive({
      kind: 'event',
      event: {
        seq: 7,
        id: 'ev-7',
        timestamp: T0,
        projectId: 'p1',
        runId: 'r1',
        type: 'coordinator.turnFinished',
        payload: {
          turn: {
            id: 'turn-live',
            projectId: 'p1',
            runId: 'r1',
            seqNumber: 1,
            origin: 'USER',
            userPrompt: '长回复测试',
            assistantText: expectedFullText,
            traceItems: midState.activeTurnStreams?.['turn-live']?.traceItems ?? [],
            status: 'COMPLETED',
            providerId: 'agy',
            stopReason: 'end_turn',
            usageUsed: 2048,
            usageSize: 128000,
            startedAt: T0,
            completedAt: T0,
          },
        },
      },
    });

    expect(runtime.getState().lastSeq).toBe(7);
    expect(runtime.getState().activeTurnStreams?.['turn-live']).toBeUndefined();
    expect(runtime.getState().snapshot.coordinatorTurns?.['turn-live']?.assistantText).toBe(
      expectedFullText,
    );

    // 新增 HTTP 方法 + getCoordinatorMeta 水合 commands/usage
    const meta = await runtime.getCoordinatorMeta('r1');
    expect(meta.commands.map((c) => c.name)).toEqual(['new', 'compact']);
    expect(runtime.getState().coordinatorUsage?.r1?.used).toBe(3200);
    expect((await runtime.cancelCoordinatorTurn('r1')).cancelled).toBe(true);
    expect((await runtime.resetCoordinatorSession('r1', '手动重置')).reset).toBe(true);
    expect((await runtime.getCoordinatorTurns('r1')).ok).toBe(true);
    const filesRes = await runtime.searchProjectFiles('p1', '中文', 10);
    expect(filesRes.files[0]?.path).toBe('src/中文组件.tsx');
    expect(calls.some((c) => c.url.includes('/api/projects/p1/files?q=%E4%B8%AD%E6%96%87&limit=10'))).toBe(true);

    runtime.stop();
  });
});

describe('terminal client methods', () => {
  it('list/create/resize/deleteTerminal 请求正确路径并携带鉴权，buildTerminalWsUrl 构造安全 ws 地址', async () => {
    const session = {
      id: 'term-1',
      projectId: 'p1',
      title: '终端 1',
      cwd: 'E:/demo-repo',
      cwdScope: 'project' as const,
      shell: 'powershell.exe',
      cols: 100,
      rows: 28,
      status: 'RUNNING' as const,
      createdAt: T0,
      lastActivityAt: T0,
    };
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.Authorization,
      });
      const url = String(input);
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true, id: session.id }), { status: 200 });
      }
      if (url.includes('/api/terminals?')) {
        return new Response(JSON.stringify({ ok: true, terminals: [session] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, terminal: session }), { status: 200 });
    };

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310/',
      token: 'tok-终端',
      fetchImpl,
      autoReconnect: false,
    });

    const listed = await runtime.listTerminals({ projectId: 'p1', taskId: 't1' });
    expect(listed.ok).toBe(true);
    expect(listed.terminals).toHaveLength(1);

    await runtime.createTerminal({ projectId: 'p1', taskId: 't1', cwdScope: 'worktree' });
    await runtime.resizeTerminal('term-1', 120, 40);
    const deleted = await runtime.deleteTerminal('term-1');
    expect(deleted).toEqual({ ok: true, id: 'term-1' });

    expect(calls[0]?.url).toBe('http://127.0.0.1:4310/api/terminals?projectId=p1&taskId=t1');
    expect(calls[0]?.auth).toBe('Bearer tok-终端');
    expect(calls[1]?.method).toBe('POST');
    expect(JSON.parse(calls[1]?.body ?? '{}')).toMatchObject({ projectId: 'p1', cwdScope: 'worktree' });
    expect(calls[2]?.url).toBe('http://127.0.0.1:4310/api/terminals/term-1/resize');
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({ cols: 120, rows: 40 });
    expect(calls[3]?.method).toBe('DELETE');

    expect(runtime.buildTerminalWsUrl('term-1')).toBe(
      `ws://127.0.0.1:4310/ws/terminals/term-1?token=${encodeURIComponent('tok-终端')}`,
    );
    const secureRuntime = new SwitchboardClientRuntime({
      serverUrl: 'https://localhost:4443/base',
      token: 'abc',
      fetchImpl,
      autoReconnect: false,
    });
    expect(secureRuntime.buildTerminalWsUrl('a b')).toBe(
      'wss://localhost:4443/ws/terminals/a%20b?token=abc',
    );
  });

  it('projects task.dependenciesUpdated & checkpoint.rolledBack and calls previewCheckpointDiff / rollbackCheckpoint HTTP endpoints', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const backupCp = {
      id: 'cp-backup-1',
      projectId: 'p1',
      runId: 'r1',
      seq: 3,
      gitRef: 'refs/switchboard/checkpoints/r1/3',
      commitSha: 'c'.repeat(40),
      eventSeq: 10,
      label: 'PRE_ROLLBACK_BACKUP',
      kind: 'PRE_ROLLBACK_BACKUP' as const,
      taskStatuses: { t1: 'INTEGRATED' as const, t2: 'INTEGRATED' as const },
      createdAt: T0,
    };

    const fetchImpl: FetchLike = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.Authorization,
      });
      if (String(input).endsWith('/diff')) {
        return new Response(
          JSON.stringify({
            ok: true,
            checkpointId: 'cp-1',
            fromRef: 'refs/switchboard/checkpoints/r1/1',
            toRef: 'collab/r1',
            diff: '+added line',
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          runId: 'r1',
          targetCheckpointId: 'cp-1',
          backupCheckpoint: backupCp,
          revertedTaskIds: ['t2'],
          targetCommitSha: 'a'.repeat(40),
        }),
        { status: 200 },
      );
    };

    const { runtime, sockets } = makeHarness({ fetchImpl });
    runtime.start();
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 2 });
    const snap = makeSnapshot(2);
    snap.runs.r1 = {
      id: 'r1',
      projectId: 'p1',
      title: 'Run 1',
      goal: '',
      mode: 'multi',
      status: 'READY_FOR_FINAL_REVIEW',
      baseBranch: 'main',
      integrationBranch: 'collab/r1',
      createdAt: T0,
      updatedAt: T0,
    };
    snap.tasks.t1 = {
      id: 't1',
      projectId: 'p1',
      runId: 'r1',
      title: 'T1',
      spec: '',
      role: 'WORKER',
      status: 'INTEGRATED',
      dependsOn: [],
      providerId: 'agy',
      branchName: 'task/t1',
      worktreePath: 'E:/wt/t1',
      reviewRejectCount: 0,
      consecutiveErrorCount: 0,
      crashCount: 0,
      clarificationCount: 0,
      createdAt: T0,
      updatedAt: T0,
    };
    snap.tasks.t2 = {
      id: 't2',
      projectId: 'p1',
      runId: 'r1',
      title: 'T2',
      spec: '',
      role: 'WORKER',
      status: 'INTEGRATED',
      dependsOn: [],
      providerId: 'agy',
      branchName: 'task/t2',
      worktreePath: 'E:/wt/t2',
      handoffPath: 'handoffs/t2.md',
      reviewRejectCount: 0,
      consecutiveErrorCount: 0,
      crashCount: 0,
      clarificationCount: 0,
      createdAt: T0,
      updatedAt: T0,
    };
    socket.receive({ kind: 'snapshot', snapshot: snap });

    socket.receive({
      kind: 'event',
      event: {
        seq: 3,
        id: 'ev-deps',
        timestamp: T0,
        projectId: 'p1',
        runId: 'r1',
        taskId: 't2',
        type: 'task.dependenciesUpdated',
        payload: { taskId: 't2', dependsOn: ['t1'] },
      },
    });
    expect(runtime.getState().snapshot.tasks.t2?.dependsOn).toEqual(['t1']);

    socket.receive({
      kind: 'event',
      event: {
        seq: 4,
        id: 'ev-rb',
        timestamp: T0,
        projectId: 'p1',
        runId: 'r1',
        type: 'checkpoint.rolledBack',
        payload: {
          runId: 'r1',
          targetCheckpointId: 'cp-1',
          backupCheckpoint: backupCp,
          revertedTaskIds: ['t2'],
          restoredStatuses: { t2: 'READY' },
        },
      },
    });
    const afterRb = runtime.getState().snapshot;
    expect(afterRb.checkpoints['cp-backup-1']?.kind).toBe('PRE_ROLLBACK_BACKUP');
    expect(afterRb.tasks.t2?.status).toBe('READY');
    expect(afterRb.tasks.t2?.branchName).toBe('task/t2');
    expect(afterRb.tasks.t2?.worktreePath).toBe('E:/wt/t2');
    expect(afterRb.tasks.t2?.handoffPath).toBe('handoffs/t2.md');
    expect(afterRb.runs.r1?.status).toBe('ACTIVE');

    const diffRes = await runtime.previewCheckpointDiff('r1', 'cp-1');
    expect(diffRes.ok).toBe(true);
    expect(diffRes.diff).toContain('+added line');

    const rbRes = await runtime.rollbackCheckpoint('r1', 'cp-1', {
      quiesceActive: true,
      reason: '回退测试',
    });
    expect(rbRes.ok).toBe(true);
    expect(rbRes.revertedTaskIds).toEqual(['t2']);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4310/api/runs/r1/checkpoints/cp-1/diff');
    expect(calls[1]?.url).toBe('http://127.0.0.1:4310/api/runs/r1/checkpoints/cp-1/rollback');
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      quiesceActive: true,
      reason: '回退测试',
    });
    runtime.stop();
  });
});

describe('CP-2.5 bridge client methods', () => {
  const bridgeTask = {
    taskId: 'task-trae-1',
    runId: 'run-1',
    projectId: 'proj-1',
    providerId: 'trae',
    taskTitle: '桥接任务',
    worktreePath: 'E:/wt/task-trae-1',
    branchName: 'task/trae-1',
    status: 'CLAIMED',
    mcpUrl: 'http://127.0.0.1:4310/mcp',
    bridgeCommand: 'node',
    bridgeArgs: ['stdio-bridge.js'],
    mcpTokenHint: 'abcd...wxyz',
    bridgeConfigJson: '{}',
    promptText: '桥接指令',
    claimedAt: T0,
    createdAt: T0,
    updatedAt: T0,
  };

  it('listBridgeTasks / claimBridgeTask / reportBridgeProgress / submitBridgeHandoff 携带鉴权与参数', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.includes('/api/bridge/tasks?')) {
        return new Response(JSON.stringify({ ok: true, tasks: [bridgeTask] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/claim')) {
        return new Response(JSON.stringify({ ok: true, task: bridgeTask }), { status: 200 });
      }
      if (url.endsWith('/progress')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/handoff')) {
        return new Response(
          JSON.stringify({ ok: true, task: { ...bridgeTask, status: 'SUBMITTED' }, handoffPath: 'handoffs/t1.md' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    });

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310/',
      token: 'master-token-1',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const listed = await runtime.listBridgeTasks({ projectId: 'proj 1', runId: 'run-1', taskId: 'task/trae-1' });
    expect(listed.ok).toBe(true);
    expect(listed.tasks).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      'http://127.0.0.1:4310/api/bridge/tasks?projectId=proj+1&runId=run-1&taskId=task%2Ftrae-1',
    );
    expect(calls[0]!.init.method ?? 'GET').toBe('GET');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer master-token-1');

    const claimed = await runtime.claimBridgeTask('task/trae-1');
    expect(claimed.task.status).toBe('CLAIMED');
    expect(calls[1]!.url).toBe('http://127.0.0.1:4310/api/bridge/tasks/task%2Ftrae-1/claim');
    expect(calls[1]!.init.method).toBe('POST');

    const prog = await runtime.reportBridgeProgress('task-trae-1', { message: '已推进', progress: 50 });
    expect(prog.ok).toBe(true);
    expect(calls[2]!.url).toBe('http://127.0.0.1:4310/api/bridge/tasks/task-trae-1/progress');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ message: '已推进', progress: 50 });

    const handoff = await runtime.submitBridgeHandoff('task-trae-1', { summary: '完成', content: '正文' });
    expect(handoff.task.status).toBe('SUBMITTED');
    expect(handoff.handoffPath).toBe('handoffs/t1.md');
    expect(calls[3]!.url).toBe('http://127.0.0.1:4310/api/bridge/tasks/task-trae-1/handoff');
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ summary: '完成', content: '正文' });
  });
});

describe('CP-3 client-runtime drift / memory methods and local projection', () => {
  const drift = {
    runId: 'run 1',
    baseBranch: 'main',
    integrationBranch: 'collab/r1',
    baseSha: 'a'.repeat(40),
    integrationSha: 'b'.repeat(40),
    aheadCount: 2,
    behindCount: 0,
    drifted: false,
    checkedAt: T0,
  };
  const syncResult = {
    runId: 'run 1',
    synced: true,
    alreadyUpToDate: true,
    behindBefore: 0,
    integrationSha: 'b'.repeat(40),
  };
  const memoryDoc = {
    id: 'm1',
    projectId: 'proj/1',
    slug: 'note/a',
    topic: '主题',
    kind: 'memory' as const,
    version: 2,
    contentHash: 'hash-2',
    mirroredToRepo: false,
    updatedAt: T0,
    content: '正文 v2',
  };

  it('5 个新增方法发送正确的 HTTP 方法、编码 URL、Bearer 头与请求体', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      const body = url.includes('/drift')
        ? { ok: true, drift }
        : url.includes('/sync-base')
          ? { ok: true, result: syncResult }
          : url.includes('/memory-sync')
            ? { ok: true, projectId: 'proj/1', syncMemoryToRepo: true, mirroredCount: 1, files: ['f'] }
            : init?.method === 'DELETE'
              ? { ok: true, deleted: true, slug: 'note/a' }
              : { ok: true, memory: memoryDoc };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310/',
      token: 'tok-cp3',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const d = await runtime.getRunDrift('run 1');
    expect(d.drift.behindCount).toBe(0);
    expect(calls[0]!.url).toBe('http://127.0.0.1:4310/api/runs/run%201/drift');
    expect(calls[0]!.init.method ?? 'GET').toBe('GET');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-cp3');

    const s = await runtime.syncRunBaseBranch('run 1');
    expect(s.result.synced).toBe(true);
    expect(calls[1]!.url).toBe('http://127.0.0.1:4310/api/runs/run%201/sync-base');
    expect(calls[1]!.init.method).toBe('POST');

    const saved = await runtime.saveProjectMemory('proj/1', 'note/a', {
      topic: '主题',
      content: '正文 v2',
      expectedVersion: 1,
    });
    expect(saved.memory.version).toBe(2);
    expect(calls[2]!.url).toBe(
      `http://127.0.0.1:4310/api/projects/${encodeURIComponent('proj/1')}/memory/${encodeURIComponent('note/a')}`,
    );
    expect(calls[2]!.init.method).toBe('PUT');
    expect(JSON.parse(String(calls[2]!.init.body))).toEqual({
      topic: '主题',
      content: '正文 v2',
      expectedVersion: 1,
    });

    const del = await runtime.deleteProjectMemory('proj/1', 'note/a');
    expect(del.deleted).toBe(true);
    expect(calls[3]!.init.method).toBe('DELETE');

    const sync = await runtime.setProjectMemorySync('proj/1', true);
    expect(sync.mirroredCount).toBe(1);
    expect(calls[4]!.url).toBe(
      `http://127.0.0.1:4310/api/projects/${encodeURIComponent('proj/1')}/memory-sync`,
    );
    expect(calls[4]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[4]!.init.body))).toEqual({ syncMemoryToRepo: true });
  });

  it('handleServerEvent 本地投影 diffComment.removed 与 project.memorySyncUpdated', () => {
    const { runtime, sockets } = makeHarness();
    runtime.start();
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ kind: 'hello', serverVersion: '0.1.0', latestSeq: 3 });
    const snap = makeSnapshot(3);
    snap.diffComments = {
      c1: {
        id: 'c1',
        projectId: 'p1',
        runId: 'r1',
        taskId: 't1',
        filePath: 'src/a.ts',
        startLine: 1,
        endLine: 2,
        side: 'NEW',
        body: '改这里',
        status: 'DRAFT',
        createdAt: T0,
        updatedAt: T0,
      },
    };
    socket.receive({ kind: 'snapshot', snapshot: snap });
    expect(runtime.getState().snapshot.diffComments['c1']).toBeDefined();

    socket.receive({
      kind: 'event',
      event: {
        seq: 4,
        id: 'ev-rm',
        timestamp: T0,
        type: 'diffComment.removed',
        runId: 'r1',
        taskId: 't1',
        payload: { runId: 'r1', taskId: 't1', commentId: 'c1' },
      },
    });
    expect(runtime.getState().snapshot.diffComments['c1']).toBeUndefined();

    socket.receive({
      kind: 'event',
      event: {
        seq: 5,
        id: 'ev-ms',
        timestamp: T0,
        type: 'project.memorySyncUpdated',
        payload: { projectId: 'p1', syncMemoryToRepo: true },
      },
    });
    expect(runtime.getState().snapshot.projects['p1']?.syncMemoryToRepo).toBe(true);
    runtime.dispose();
  });
});

describe('TASK-007A client-runtime CP-4 集成方法与投影', () => {
  const now = '2026-12-28T12:00:00.000Z';

  it('project.integrationsUpdated 投影支持设置与 null/空串清空 githubRepo、linearTeamId', () => {
    const base = makeSnapshot(1);
    const setSnap = projectEvent(base, {
      seq: 2,
      id: 'ev-pi-1',
      timestamp: now,
      type: 'project.integrationsUpdated',
      payload: { projectId: 'p1', githubRepo: 'acme/demo', linearTeamId: 't-eng', autoWritebackLinear: true },
    });
    expect(setSnap.projects.p1?.githubRepo).toBe('acme/demo');
    expect(setSnap.projects.p1?.linearTeamId).toBe('t-eng');
    expect(setSnap.projects.p1?.autoWritebackLinear).toBe(true);

    const clearSnap = projectEvent(setSnap, {
      seq: 3,
      id: 'ev-pi-2',
      timestamp: now,
      type: 'project.integrationsUpdated',
      payload: { projectId: 'p1', githubRepo: null, linearTeamId: '' },
    });
    expect(clearSnap.projects.p1?.githubRepo).toBeUndefined();
    expect(clearSnap.projects.p1?.linearTeamId).toBeUndefined();
    expect(clearSnap.projects.p1?.autoWritebackLinear).toBe(true);

    const clearedBool = projectEvent(clearSnap, {
      seq: 4,
      id: 'ev-pi-3',
      timestamp: now,
      type: 'project.integrationsUpdated',
      payload: { projectId: 'p1', autoWritebackLinear: false },
    });
    expect(clearedBool.projects.p1?.autoWritebackLinear).toBe(false);
  });

  it('11 个类型化集成方法均发送正确 URL、方法、查询参数、请求体与鉴权头', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/api/integrations/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: {
              github: { available: true, authenticated: true, account: 'Grey1ng', checkedAt: now },
              linear: { configured: true, storageKind: 'dpapi', maskedKeyHint: 'lin_...4321' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/pr-status')) {
        return new Response(JSON.stringify({ ok: true, pr: null }), { status: 200 });
      }
      if (url.endsWith('/linear-writeback')) {
        return new Response(JSON.stringify({ ok: true, results: [] }), { status: 200 });
      }
      if (url.endsWith('/pr')) {
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'created',
            prNumber: 42,
            prUrl: 'https://github.com/acme/demo/pull/42',
            snapshot: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/merge-local')) {
        return new Response(
          JSON.stringify({ ok: true, strategy: 'squash', commitSha: 'abc123', run: makeRun() }),
          { status: 200 },
        );
      }
      if (url.endsWith('/issues/import')) {
        return new Response(JSON.stringify({ ok: true, mode: 'add_task', task: makeTask() }), { status: 200 });
      }
      if (url.includes('/issues/github')) {
        return new Response(JSON.stringify({ ok: true, repo: 'acme/demo', issues: [] }), { status: 200 });
      }
      if (url.includes('/issues/linear')) {
        return new Response(JSON.stringify({ ok: true, issues: [] }), { status: 200 });
      }
      if (url.endsWith('/integrations')) {
        return new Response(JSON.stringify({ ok: true, project: makeProject() }), { status: 200 });
      }
      if (url.endsWith('/linear/test')) {
        return new Response(JSON.stringify({ ok: true, viewer: { name: 'Grey1ng' }, teams: [] }), { status: 200 });
      }
      if (url.endsWith('/linear/config')) {
        return new Response(
          JSON.stringify({
            ok: true,
            status: {
              github: { available: true, authenticated: true, checkedAt: now },
              linear: { configured: true, storageKind: 'dpapi' },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: 'unexpected' }), { status: 404 });
    });

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'secret-token',
      fetchImpl: fetchImpl as unknown as FetchLike,
      autoReconnect: false,
    });

    const st = await runtime.getIntegrationStatus();
    expect(st.status.github.account).toBe('Grey1ng');

    await runtime.configureLinear({ apiKey: 'lin_demo_key_123456', test: true });
    await runtime.testLinearConnection({ apiKey: 'lin_demo_key_123456' });
    await runtime.updateProjectIntegrations('p1', { githubRepo: 'acme/demo', linearTeamId: null, autoWritebackLinear: true });
    await runtime.listGitHubIssues('p1', { state: 'all', q: 'bug fix', limit: 5 });
    await runtime.listLinearIssues('p1', { q: 'PR', teamId: 't-eng', assignee: 'Alice', identifier: 'ENG-142', limit: 10 });
    const imported = await runtime.importIssue('p1', { source: 'linear', identifier: 'ENG-142', mode: 'add_task', runId: 'r1' });
    expect(imported.mode).toBe('add_task');
    const merged = await runtime.mergeRunLocal('r1', { strategy: 'squash', completeRun: true });
    expect(merged.strategy).toBe('squash');
    const opened = await runtime.openRunPr('r1', { title: 'PR标题', push: true, writebackLinear: true });
    expect(opened.prNumber).toBe(42);
    await runtime.getRunPrStatus('r1', true);
    await runtime.getRunPrStatus('r1', { refresh: false });
    await runtime.writebackRunLinear('r1', { summary: '手动同步完成' });

    expect(calls).toHaveLength(12);
    for (const c of calls) {
      const headers = c.init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer secret-token');
    }

    expect(calls[0]!.url).toBe('http://127.0.0.1:4310/api/integrations/status');
    expect(calls[0]!.init.method ?? 'GET').toBe('GET');
    expect(calls[1]!.url).toBe('http://127.0.0.1:4310/api/integrations/linear/config');
    expect(calls[1]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ apiKey: 'lin_demo_key_123456', test: true });
    expect(calls[2]!.url).toBe('http://127.0.0.1:4310/api/integrations/linear/test');
    expect(calls[3]!.url).toBe('http://127.0.0.1:4310/api/projects/p1/integrations');
    expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ githubRepo: 'acme/demo', linearTeamId: null, autoWritebackLinear: true });

    const ghUrl = new URL(calls[4]!.url);
    expect(ghUrl.pathname).toBe('/api/projects/p1/issues/github');
    expect(ghUrl.searchParams.get('state')).toBe('all');
    expect(ghUrl.searchParams.get('q')).toBe('bug fix');
    expect(ghUrl.searchParams.get('limit')).toBe('5');

    const linUrl = new URL(calls[5]!.url);
    expect(linUrl.pathname).toBe('/api/projects/p1/issues/linear');
    expect(linUrl.searchParams.get('teamId')).toBe('t-eng');
    expect(linUrl.searchParams.get('identifier')).toBe('ENG-142');
    expect(linUrl.searchParams.get('assignee')).toBe('Alice');

    expect(calls[6]!.url).toBe('http://127.0.0.1:4310/api/projects/p1/issues/import');
    expect(JSON.parse(String(calls[6]!.init.body))).toMatchObject({ mode: 'add_task', runId: 'r1' });
    expect(calls[7]!.url).toBe('http://127.0.0.1:4310/api/runs/r1/merge-local');
    expect(JSON.parse(String(calls[7]!.init.body))).toEqual({ strategy: 'squash', completeRun: true });
    expect(calls[8]!.url).toBe('http://127.0.0.1:4310/api/runs/r1/pr');
    expect(calls[9]!.url).toBe('http://127.0.0.1:4310/api/runs/r1/pr-status?refresh=1');
    expect(calls[10]!.url).toBe('http://127.0.0.1:4310/api/runs/r1/pr-status');
    expect(calls[11]!.url).toBe('http://127.0.0.1:4310/api/runs/r1/linear-writeback');
    expect(JSON.parse(String(calls[11]!.init.body))).toEqual({ summary: '手动同步完成' });

    expect(calls).toHaveLength(12);

    runtime.dispose();
  });
});

describe('TASK-013 客户端归档/删除投影与 HTTP 方法', () => {
  const ts = '2026-12-28T09:00:00.000Z';
  const evtBase = { id: 'ev-1', timestamp: ts };

  function richSnapshot(): SnapshotResponse {
    const base = makeSnapshot(10);
    return {
      ...base,
      projects: { p1: makeProject(), p2: { ...makeProject(), id: 'p2', name: '保留项目' } },
      runs: { r1: { ...makeRun(), status: 'PR_OPEN' }, r2: { ...makeRun(), id: 'r2', projectId: 'p1' }, r3: { ...makeRun(), id: 'r3', projectId: 'p2' } },
      tasks: {
        t1: makeTask({ id: 't1', runId: 'r1' }),
        t2: makeTask({ id: 't2', runId: 'r3', projectId: 'p2' }),
      },
      sessions: {
        s1: { id: 's1', runId: 'r1', projectId: 'p1', taskId: 't1' } as never,
        s2: { id: 's2', runId: 'r3', projectId: 'p2' } as never,
      },
      approvals: {
        a1: { id: 'a1', runId: 'r1', projectId: 'p1', taskId: 't1' } as never,
        a2: { id: 'a2', runId: 'r3', projectId: 'p2' } as never,
      },
      checkpoints: {
        cp1: { id: 'cp1', runId: 'r1', projectId: 'p1' } as never,
        cp2: { id: 'cp2', runId: 'r3', projectId: 'p2' } as never,
      },
      coordinatorTurns: {
        ct1: { id: 'ct1', runId: 'r1', projectId: 'p1' } as never,
        ct2: { id: 'ct2', runId: 'r3', projectId: 'p2' } as never,
      },
      sharedMemories: {
        m1: { projectId: 'p1' } as never,
        m2: { projectId: 'p2' } as never,
      },
    };
  }

  it('projectEvent 归档/恢复保留 status 并在取消归档时删除 archivedAt，与删除级联幂等', () => {
    let snap = richSnapshot();
    snap = projectEvent(snap, {
      ...evtBase,
      seq: 11,
      type: 'run.archived',
      payload: { projectId: 'p1', runId: 'r1', archivedAt: ts },
    });
    expect(snap.runs['r1']?.archivedAt).toBe(ts);
    expect(snap.runs['r1']?.status).toBe('PR_OPEN');
    expect(snap.runs['r1']?.updatedAt).toBe(ts);

    snap = projectEvent(snap, {
      ...evtBase,
      seq: 12,
      type: 'run.archived',
      payload: { projectId: 'p1', runId: 'r1', archivedAt: null },
    });
    expect(snap.runs['r1'] && 'archivedAt' in snap.runs['r1']!).toBe(false);
    expect(snap.runs['r1']?.status).toBe('PR_OPEN');

    snap = projectEvent(snap, {
      ...evtBase,
      seq: 13,
      type: 'project.archived',
      payload: { projectId: 'p1', archivedAt: ts },
    });
    expect(snap.projects['p1']?.archivedAt).toBe(ts);
    snap = projectEvent(snap, {
      ...evtBase,
      seq: 14,
      type: 'project.archived',
      payload: { projectId: 'p1', archivedAt: null },
    });
    expect(snap.projects['p1'] && 'archivedAt' in snap.projects['p1']!).toBe(false);

    snap = projectEvent(snap, {
      ...evtBase,
      seq: 15,
      type: 'run.deleted',
      payload: { projectId: 'p1', runId: 'r1', deletedTaskIds: ['t1'] },
    });
    expect(snap.runs['r1']).toBeUndefined();
    expect(snap.tasks['t1']).toBeUndefined();
    expect(snap.sessions['s1']).toBeUndefined();
    expect(snap.approvals['a1']).toBeUndefined();
    expect(snap.checkpoints['cp1']).toBeUndefined();
    expect(snap.coordinatorTurns?.['ct1']).toBeUndefined();
    expect(snap.runs['r3']).toBeDefined();
    expect(snap.sharedMemories['m1']).toBeDefined();
    // 重复应用同一删除事件不抛错
    snap = projectEvent(snap, {
      ...evtBase,
      seq: 15,
      type: 'run.deleted',
      payload: { projectId: 'p1', runId: 'r1', deletedTaskIds: ['t1'] },
    });
    expect(snap.runs['r3']).toBeDefined();

    snap = projectEvent(snap, {
      ...evtBase,
      seq: 16,
      type: 'project.deleted',
      payload: { projectId: 'p1', deletedRunIds: ['r2'], deletedTaskIds: [] },
    });
    expect(snap.projects['p1']).toBeUndefined();
    expect(snap.runs['r2']).toBeUndefined();
    expect(snap.sharedMemories['m1']).toBeUndefined();
    expect(snap.projects['p2']).toBeDefined();
    expect(snap.runs['r3']).toBeDefined();
    expect(snap.tasks['t2']).toBeDefined();
    expect(snap.sharedMemories['m2']).toBeDefined();
  });

  it('4 个封装方法发送正确 HTTP 方法/路径/Bearer/Body 并应用返回事件', async () => {
    let seqCounter = 200;
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const method = init?.method ?? 'GET';
      calls.push({
        url: String(input),
        method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.Authorization,
      });
      const url = new URL(String(input));
      let events: ServerEvent[] = [];
      if (url.pathname.endsWith('/archive') && url.pathname.includes('/projects/')) {
        events = [{
          seq: ++seqCounter, id: `e-${seqCounter}`, timestamp: ts, type: 'project.archived',
          payload: { projectId: 'p1', archivedAt: (JSON.parse(String(init?.body)) as { archived: boolean }).archived ? ts : null },
        }];
      } else if (url.pathname.endsWith('/archive')) {
        events = [{
          seq: ++seqCounter, id: `e-${seqCounter}`, timestamp: ts, type: 'run.archived',
          payload: { projectId: 'p1', runId: 'r1', archivedAt: (JSON.parse(String(init?.body)) as { archived: boolean }).archived ? ts : null },
        }];
      } else if (url.pathname === '/api/runs/r1' && method === 'DELETE') {
        events = [{ seq: ++seqCounter, id: `e-${seqCounter}`, timestamp: ts, type: 'run.deleted', payload: { projectId: 'p1', runId: 'r1', deletedTaskIds: ['t1'] } }];
      } else if (url.pathname === '/api/projects/p1' && method === 'DELETE') {
        events = [{ seq: ++seqCounter, id: `e-${seqCounter}`, timestamp: ts, type: 'project.deleted', payload: { projectId: 'p1', deletedRunIds: ['r2'], deletedTaskIds: [] } }];
      }
      return new Response(JSON.stringify({ ok: true, latestSeq: 104, events }), { status: 200 });
    };

    const { runtime } = makeHarness({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-arch',
      fetchImpl,
      autoReconnect: false,
    });
    // 预置本地快照数据
    const internal = runtime as unknown as { state: { snapshot: SnapshotResponse } };
    internal.state.snapshot = richSnapshot();

    expect((await runtime.archiveProject('p1', true)).ok).toBe(true);
    expect(runtime.getState().snapshot.projects['p1']?.archivedAt).toBe(ts);
    expect((await runtime.archiveProject('p1', false)).ok).toBe(true);
    expect(runtime.getState().snapshot.projects['p1']?.archivedAt).toBeUndefined();

    expect((await runtime.archiveRun('r1', true)).ok).toBe(true);
    expect(runtime.getState().snapshot.runs['r1']?.archivedAt).toBe(ts);

    expect((await runtime.deleteRun('r1')).ok).toBe(true);
    expect(runtime.getState().snapshot.runs['r1']).toBeUndefined();

    expect((await runtime.deleteProject('p1', { deleteSharedMemory: true })).ok).toBe(true);
    expect(runtime.getState().snapshot.projects['p1']).toBeUndefined();

    expect(calls).toHaveLength(5);
    expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:4310/api/projects/p1/archive', method: 'POST', auth: 'Bearer tok-arch' });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ archived: true });
    expect(calls[2]).toMatchObject({ url: 'http://127.0.0.1:4310/api/runs/r1/archive', method: 'POST' });
    expect(JSON.parse(calls[2]!.body!)).toEqual({ archived: true });
    expect(calls[3]).toMatchObject({ url: 'http://127.0.0.1:4310/api/runs/r1', method: 'DELETE' });
    expect(calls[4]).toMatchObject({ url: 'http://127.0.0.1:4310/api/projects/p1?deleteSharedMemory=true', method: 'DELETE' });
    expect(JSON.parse(calls[4]!.body!)).toEqual({ deleteSharedMemory: true });
    runtime.dispose();
  });

  it('服务端 409 拒绝归档时返回 ok:false 与清晰中文错误且不污染本地快照', async () => {
    const message = '该项目存在进行中的任务，请先等待完成或暂停后再归档';
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ ok: false, code: 'ACTIVE_TASKS_RUNNING', error: message }), { status: 409 });
    const { runtime } = makeHarness({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-arch',
      fetchImpl,
      autoReconnect: false,
    });
    const result = await runtime.archiveProject('p1', true);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('进行中的任务');
    runtime.dispose();
  });
});

describe('TASK-015 策略事件投影与便捷命令方法', () => {
  const ts = '2026-12-29T09:00:00.000Z';

  it('projects strategy.* and project.configUpdated events accurately into client snapshot', () => {
    let snap = createEmptySnapshot();
    expect(snap.strategies).toEqual({});

    snap = projectEvent(snap, {
      seq: 1,
      id: 'ev-p1',
      timestamp: ts,
      type: 'project.created',
      payload: {
        project: {
          id: 'p1',
          name: '测试项目',
          repoPath: 'E:/demo',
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
          createdAt: ts,
          updatedAt: ts,
        },
      },
    });

    snap = projectEvent(snap, {
      seq: 2,
      id: 'ev-s1',
      timestamp: ts,
      type: 'strategy.created',
      payload: {
        strategy: {
          id: 's1',
          name: '默认多引擎协作',
          isDefault: true,
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          availableProviders: ['agy', 'qoderclicn'],
          permissionMode: 'GRADED',
          autoApprovePlan: false,
          createdAt: ts,
          updatedAt: ts,
        },
      },
    });
    expect(snap.strategies?.['s1']?.isDefault).toBe(true);

    snap = projectEvent(snap, {
      seq: 3,
      id: 'ev-s2',
      timestamp: ts,
      type: 'strategy.created',
      payload: {
        strategy: {
          id: 's2',
          name: '轻快方案',
          isDefault: true,
          coordinatorProvider: 'qoderclicn',
          availableProviders: ['qoderclicn'],
          permissionMode: 'SUPERVISED',
          autoApprovePlan: true,
          createdAt: ts,
          updatedAt: ts,
        },
        previousDefaultId: 's1',
      },
    });
    expect(snap.strategies?.['s1']?.isDefault).toBe(false);
    expect(snap.strategies?.['s2']?.isDefault).toBe(true);

    snap = projectEvent(snap, {
      seq: 4,
      id: 'ev-s1-upd',
      timestamp: ts,
      type: 'strategy.updated',
      payload: {
        strategy: {
          id: 's1',
          name: '默认多引擎协作 V2',
          isDefault: false,
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'qoderclicn', 'workbuddy'],
          permissionMode: 'GRADED',
          autoApprovePlan: true,
          createdAt: ts,
          updatedAt: ts,
        },
      },
    });
    expect(snap.strategies?.['s1']?.name).toBe('默认多引擎协作 V2');
    expect(snap.strategies?.['s1']?.autoApprovePlan).toBe(true);

    snap = projectEvent(snap, {
      seq: 5,
      id: 'ev-def',
      timestamp: ts,
      type: 'strategy.defaultChanged',
      payload: { strategyId: 's1' },
    });
    expect(snap.strategies?.['s1']?.isDefault).toBe(true);
    expect(snap.strategies?.['s2']?.isDefault).toBe(false);

    snap = projectEvent(snap, {
      seq: 6,
      id: 'ev-del',
      timestamp: ts,
      type: 'strategy.deleted',
      payload: { strategyId: 's1', promotedDefaultId: 's2' },
    });
    expect(snap.strategies?.['s1']).toBeUndefined();
    expect(snap.strategies?.['s2']?.isDefault).toBe(true);

    snap = projectEvent(snap, {
      seq: 7,
      id: 'ev-cfg',
      timestamp: ts,
      type: 'project.configUpdated',
      payload: {
        projectId: 'p1',
        strategyId: 's2',
        verifyCommands: ['pnpm typecheck', 'pnpm test'],
      },
    });
    expect(snap.projects['p1']?.strategyId).toBe('s2');
    expect(snap.projects['p1']?.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);

    snap = projectEvent(snap, {
      seq: 8,
      id: 'ev-cfg-unbind',
      timestamp: ts,
      type: 'project.configUpdated',
      payload: { projectId: 'p1', strategyId: null },
    });
    expect(snap.projects['p1']?.strategyId).toBeUndefined();
    expect(snap.projects['p1']?.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);
  });

  it('convenience methods send strategy.* and project.updateConfig commands cleanly', async () => {
    const sentCommands: unknown[] = [];
    const fetchImpl: FetchLike = async (_input, init) => {
      sentCommands.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, events: [] }), { status: 200 });
    };
    const { runtime } = makeHarness({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-strat',
      fetchImpl,
      autoReconnect: false,
    });

    expect(
      (
        await runtime.createStrategy({
          name: '新策略',
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'qoderclicn'],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await runtime.updateStrategy({
          strategyId: 's1',
          name: '更新策略',
          coordinatorModel: null,
        })
      ).ok,
    ).toBe(true);
    expect((await runtime.setDefaultStrategy('s1')).ok).toBe(true);
    expect((await runtime.deleteStrategy('s2')).ok).toBe(true);
    expect(
      (
        await runtime.updateProjectConfig({
          projectId: 'p1',
          strategyId: 's1',
          verifyCommands: ['pnpm test'],
        })
      ).ok,
    ).toBe(true);

    expect(sentCommands).toEqual([
      {
        type: 'strategy.create',
        payload: {
          name: '新策略',
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'qoderclicn'],
        },
      },
      {
        type: 'strategy.update',
        payload: {
          strategyId: 's1',
          name: '更新策略',
          coordinatorModel: null,
        },
      },
      {
        type: 'strategy.setDefault',
        payload: { strategyId: 's1' },
      },
      {
        type: 'strategy.delete',
        payload: { strategyId: 's2' },
      },
      {
        type: 'project.updateConfig',
        payload: {
          projectId: 'p1',
          strategyId: 's1',
          verifyCommands: ['pnpm test'],
        },
      },
    ]);
    runtime.dispose();
  });
});

describe('TASK-017 custom ACP providers projection & client methods', () => {
  it('projects provider.customAcp.upserted and provider.customAcp.deleted into snapshot', () => {
    const provider = {
      id: 'custom-acp:my-agent' as const,
      name: '我的自定义 ACP',
      command: 'my-agent',
      args: ['--acp'],
      enabled: true,
      createdAt: T0,
      updatedAt: T0,
    };

    let snapshot = makeSnapshot(10);
    snapshot = projectEvent(snapshot, {
      seq: 11,
      id: 'evt-up',
      timestamp: T0,
      type: 'provider.customAcp.upserted',
      payload: { provider },
    });
    expect(snapshot.customAcpProviders?.['custom-acp:my-agent']).toEqual(provider);

    snapshot = projectEvent(snapshot, {
      seq: 12,
      id: 'evt-del',
      timestamp: T0,
      type: 'provider.customAcp.deleted',
      payload: { providerId: 'custom-acp:my-agent' },
    });
    expect(snapshot.customAcpProviders?.['custom-acp:my-agent']).toBeUndefined();
  });

  it('projectEvent 直接投影 project.memorySyncUpdated 与 diffComment.removed（单一真相源）', () => {
    let snapshot = makeSnapshot(10);
    snapshot = projectEvent(snapshot, {
      seq: 11,
      id: 'ev-mem-sync',
      timestamp: T0,
      type: 'project.memorySyncUpdated',
      payload: { projectId: 'p1', syncMemoryToRepo: true },
    });
    expect(snapshot.projects.p1?.syncMemoryToRepo).toBe(true);

    snapshot = projectEvent(snapshot, {
      seq: 12,
      id: 'ev-dc-add',
      timestamp: T0,
      type: 'diffComment.added',
      payload: {
        comment: {
          id: 'dc-1',
          projectId: 'p1',
          runId: 'r1',
          taskId: 't1',
          filePath: 'src/a.ts',
          startLine: 1,
          endLine: 2,
          side: 'NEW',
          body: '请补边界检查',
          status: 'DRAFT',
          createdAt: T0,
          updatedAt: T0,
        },
      },
    });
    expect(snapshot.diffComments['dc-1']?.body).toBe('请补边界检查');

    snapshot = projectEvent(snapshot, {
      seq: 13,
      id: 'ev-dc-rm',
      timestamp: T0,
      type: 'diffComment.removed',
      payload: { runId: 'r1', taskId: 't1', commentId: 'dc-1' },
    });
    expect(snapshot.diffComments['dc-1']).toBeUndefined();
  });

  it('upsertCustomAcpProvider, deleteCustomAcpProvider, and testCustomAcpProvider call commands & HTTP endpoint', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.Authorization,
      });
      if (url.endsWith('/api/providers/custom-acp/test')) {
        return new Response(
          JSON.stringify({
            ok: true,
            available: true,
            executablePath: 'C:\\bin\\my-agent.exe',
            version: '1.0.0',
            acpSupported: true,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, events: [] }), { status: 200 });
    };

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-custom-acp',
      fetchImpl,
      autoReconnect: false,
    });

    const upRes = await runtime.upsertCustomAcpProvider({
      slug: 'my-agent',
      name: '我的自定义 ACP',
      command: 'my-agent',
      args: ['--acp'],
    });
    expect(upRes.ok).toBe(true);

    const delRes = await runtime.deleteCustomAcpProvider('custom-acp:my-agent');
    expect(delRes.ok).toBe(true);

    const testRes = await runtime.testCustomAcpProvider({
      providerId: 'custom-acp:my-agent',
    });
    expect(testRes).toMatchObject({
      ok: true,
      available: true,
      acpSupported: true,
      version: '1.0.0',
    });

    expect(calls[0]?.url).toBe('http://127.0.0.1:4310/api/commands');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toMatchObject({
      type: 'provider.customAcp.upsert',
      payload: { slug: 'my-agent', name: '我的自定义 ACP', command: 'my-agent', args: ['--acp'] },
    });
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      type: 'provider.customAcp.delete',
      payload: { providerId: 'custom-acp:my-agent' },
    });
    expect(calls[2]?.url).toBe('http://127.0.0.1:4310/api/providers/custom-acp/test');
    expect(calls[2]?.auth).toBe('Bearer tok-custom-acp');
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({
      providerId: 'custom-acp:my-agent',
    });

    runtime.dispose();
  });
});

describe('TASK-018C provider install client methods', () => {
  it('getProviderInstallSpecs / startProviderInstall / getProviderInstallJob / cancelProviderInstall 请求路径与载荷正确', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const job = {
      id: 'pinst-1',
      providerId: 'claude' as const,
      variant: 'acp_only' as const,
      packages: ['@zed-industries/claude-agent-acp'],
      commandPreview: 'npm install -g @zed-industries/claude-agent-acp',
      status: 'running' as const,
      logs: '',
      startedAt: T0,
    };
    const fetchImpl: FetchLike = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        ...(headers.Authorization ? { auth: headers.Authorization } : {}),
      });
      const url = String(input);
      if (url.endsWith('/api/providers/install-specs')) {
        return new Response(JSON.stringify({ ok: true, specs: [] }), { status: 200 });
      }
      const status = url.endsWith('/cancel')
        ? 'cancelled'
        : url.endsWith('/pinst-1')
          ? 'running'
          : 'running';
      return new Response(JSON.stringify({ ok: true, job: { ...job, status } }), { status: 200 });
    };

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-install',
      fetchImpl,
      autoReconnect: false,
    });

    expect(await runtime.getProviderInstallSpecs()).toEqual({ ok: true, specs: [] });
    const started = await runtime.startProviderInstall('claude', 'acp_only');
    expect(started.ok).toBe(true);
    expect(started.job.variant).toBe('acp_only');
    await runtime.startProviderInstall('gemini');
    const got = await runtime.getProviderInstallJob('pinst-1');
    expect(got.job.id).toBe('pinst-1');
    const cancelled = await runtime.cancelProviderInstall('pinst-1');
    expect(cancelled.job.status).toBe('cancelled');

    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1:4310/api/providers/install-specs',
        method: 'GET',
        auth: 'Bearer tok-install',
      },
      {
        url: 'http://127.0.0.1:4310/api/providers/install',
        method: 'POST',
        body: JSON.stringify({ providerId: 'claude', variant: 'acp_only' }),
        auth: 'Bearer tok-install',
      },
      {
        url: 'http://127.0.0.1:4310/api/providers/install',
        method: 'POST',
        body: JSON.stringify({ providerId: 'gemini' }),
        auth: 'Bearer tok-install',
      },
      {
        url: 'http://127.0.0.1:4310/api/providers/install/pinst-1',
        method: 'GET',
        auth: 'Bearer tok-install',
      },
      {
        url: 'http://127.0.0.1:4310/api/providers/install/pinst-1/cancel',
        method: 'POST',
        auth: 'Bearer tok-install',
      },
    ]);
    runtime.dispose();
  });

  it('直连 API 提供商管理接口（list/create/update/delete/test）正确鉴权并投影 apiProviders 事件', async () => {
    const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
    const sampleProvider = {
      id: 'api:deepseek-main' as const,
      name: 'DeepSeek 官方',
      vendor: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1',
      enabled: true,
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true }],
      defaultModel: 'deepseek-chat',
      createdAt: T0,
      updatedAt: T0,
      hasApiKey: true,
      apiKeyHint: 'sk-d...8888',
      storageKind: 'dpapi' as const,
    };

    const fetchImpl: FetchLike = async (input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        ...(headers.Authorization ? { auth: headers.Authorization } : {}),
      });
      const url = String(input);
      if (url.endsWith('/api/providers/api') && (init?.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ ok: true, presets: [], providers: [sampleProvider] }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/providers/api') && init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, provider: sampleProvider }), { status: 200 });
      }
      if (url.includes('/api/providers/api/api%3Adeepseek-main') && init?.method === 'PATCH') {
        return new Response(
          JSON.stringify({ ok: true, provider: { ...sampleProvider, name: 'DeepSeek 更新' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/test') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            models: [{ id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', enabled: true, aihotRank: 8 }],
            matchedCount: 1,
          }),
          { status: 200 },
        );
      }
      if (init?.method === 'DELETE') {
        return new Response(
          JSON.stringify({ ok: true, providerId: 'api:deepseek-main' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: false, error: 'not found' }), { status: 404 });
    };

    const runtime = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-api-prov',
      fetchImpl,
      autoReconnect: false,
    });

    const listed = await runtime.listApiProviders();
    expect(listed.providers).toHaveLength(1);
    const created = await runtime.createApiProvider({
      slug: 'deepseek-main',
      name: 'DeepSeek 官方',
      vendor: 'deepseek',
      apiKey: 'sk-ds-test-key',
    });
    expect(created.provider.id).toBe('api:deepseek-main');
    const updated = await runtime.updateApiProvider('api:deepseek-main', {
      name: 'DeepSeek 更新',
      clearApiKey: true,
    });
    expect(updated.provider.name).toBe('DeepSeek 更新');
    const tested = await runtime.testApiProvider('api:deepseek-main', { apiKey: 'sk-temp-probe' });
    expect(tested.ok).toBe(true);
    expect(tested.matchedCount).toBe(1);
    const deleted = await runtime.deleteApiProvider('api:deepseek-main');
    expect(deleted.providerId).toBe('api:deepseek-main');

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET http://127.0.0.1:4310/api/providers/api',
      'POST http://127.0.0.1:4310/api/providers/api',
      'PATCH http://127.0.0.1:4310/api/providers/api/api%3Adeepseek-main',
      'POST http://127.0.0.1:4310/api/providers/api/api%3Adeepseek-main/test',
      'DELETE http://127.0.0.1:4310/api/providers/api/api%3Adeepseek-main',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer tok-api-prov')).toBe(true);

    // 验证 WS 推送 provider.api.upserted / deleted 投影同步到 snapshot.apiProviders
    const sock = new FakeSocket('ws://127.0.0.1:4310/ws?token=tok-api-prov');
    const rtWs = new SwitchboardClientRuntime({
      serverUrl: 'http://127.0.0.1:4310',
      token: 'tok-api-prov',
      webSocketFactory: () => sock,
      autoReconnect: false,
    });
    rtWs.start();
    sock.receive({
      kind: 'event',
      event: {
        seq: 1,
        id: 'e-api-1',
        timestamp: T0,
        type: 'provider.api.upserted',
        payload: {
          provider: {
            id: 'api:deepseek-main',
            name: 'DeepSeek 官方',
            vendor: 'deepseek',
            enabled: true,
            models: [],
            createdAt: T0,
            updatedAt: T0,
          },
        },
      },
    });
    expect(rtWs.getState().snapshot.apiProviders?.['api:deepseek-main']?.name).toBe('DeepSeek 官方');
    sock.receive({
      kind: 'event',
      event: {
        seq: 2,
        id: 'e-api-2',
        timestamp: T0,
        type: 'provider.api.deleted',
        payload: { providerId: 'api:deepseek-main' },
      },
    });
    expect(rtWs.getState().snapshot.apiProviders?.['api:deepseek-main']).toBeUndefined();

    runtime.dispose();
    rtWs.dispose();
  });
});
