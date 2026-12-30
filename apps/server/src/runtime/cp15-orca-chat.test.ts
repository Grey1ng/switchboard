import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { AcpClient, FakeAcpServer, type AcpClientOptions } from '@switchboard/acp-client';
import type {
  AcpSlashCommand,
  CoordinatorTurn,
  CoordinatorUsage,
  ProviderCatalogEntry,
  ServerEvent,
} from '@switchboard/contracts';
import { runGit } from '../git/git-exec.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';

async function waitFor<T>(
  predicate: () => T | undefined | null | false,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function initTempGitRepo(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# Orca Chat Test\n', 'utf8');
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'initial'], { cwd: dir });
}

describe('CP-1.5 收口（TASK-003F）：对标 Orca 对话内核端到端验收', () => {
  const tempDirs: string[] = [];
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    }
  });

  it('persists isolated multi-turn history and run.coordinatorConfigUpdated across server restarts, and self-heals stale STREAMING turns', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-orca-persist-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, '对话持久化仓库');
    const dbPath = path.join(tempBase, 'switchboard.db');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    await initTempGitRepo(repoDir);

    const fakeAcp = FakeAcpServer.createSpawnConfig();
    server = await createSwitchboardServer({
      dbPath,
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: {
          id: 'p-persist',
          name: 'Persist',
          repoPath: repoDir,
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
        },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: { id: 'r-persist', projectId: 'p-persist', title: 'Multi-turn', mode: 'single' },
      }),
    });

    // Update coordinator config before turns to verify run.coordinatorConfigUpdated survives restart
    const cfgRes = await fetch(`${server.baseUrl}/api/runs/r-persist/coordinator/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
      }),
    });
    expect(cfgRes.status).toBe(200);

    // Send Turn 1 and Turn 2 sequentially
    const t1Res = (await (
      await fetch(`${server.baseUrl}/api/runs/r-persist/coordinator/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: '第一轮问题：架构怎么设计？' }),
      })
    ).json()) as { ok: boolean; turnId: string; turn: CoordinatorTurn };
    expect(t1Res.ok).toBe(true);
    expect(t1Res.turn.seqNumber).toBe(1);
    expect(t1Res.turn.userPrompt).toBe('第一轮问题：架构怎么设计？');
    expect(t1Res.turn.assistantText).toContain('第一轮问题：架构怎么设计？');
    expect(t1Res.turn.model).toBe('gemini-4-carbon');
    expect(t1Res.turn.effort).toBe('xhigh');

    const t2Res = (await (
      await fetch(`${server.baseUrl}/api/runs/r-persist/coordinator/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: '第二轮问题：如何做持久化？' }),
      })
    ).json()) as { ok: boolean; turnId: string; turn: CoordinatorTurn };
    expect(t2Res.ok).toBe(true);
    expect(t2Res.turn.seqNumber).toBe(2);
    expect(t2Res.turn.userPrompt).toBe('第二轮问题：如何做持久化？');
    expect(t2Res.turn.assistantText).toContain('第二轮问题：如何做持久化？');
    // Strictly isolated: Turn 2 assistantText must NOT contain Turn 1 prompt/reply
    expect(t2Res.turn.assistantText).not.toContain('第一轮问题');

    // Simulate a crash leaving Turn 3 stuck in STREAMING in SQLite
    server.sink.commitCommand({
      type: 'coordinator.startTurn',
      payload: {
        turnId: 'turn-crashed',
        runId: 'r-persist',
        origin: 'USER',
        userPrompt: '崩掉前的第三轮',
        providerId: 'agy',
      },
    });

    await server.close();
    server = null;

    // Reopen server on the same SQLite DB
    server = await createSwitchboardServer({
      dbPath,
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers2 = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    const snap = server.sink.getSnapshot();
    expect(snap.runs['r-persist']?.coordinatorModel).toBe('gemini-4-carbon');
    expect(snap.runs['r-persist']?.coordinatorEffort).toBe('xhigh');

    const turnsBody = (await (
      await fetch(`${server.baseUrl}/api/runs/r-persist/coordinator/turns`, { headers: headers2 })
    ).json()) as { ok: boolean; turns: CoordinatorTurn[] };
    expect(turnsBody.ok).toBe(true);
    expect(turnsBody.turns).toHaveLength(3);
    expect(turnsBody.turns[0]).toMatchObject({
      seqNumber: 1,
      status: 'COMPLETED',
      userPrompt: '第一轮问题：架构怎么设计？',
    });
    expect(turnsBody.turns[1]).toMatchObject({
      seqNumber: 2,
      status: 'COMPLETED',
      userPrompt: '第二轮问题：如何做持久化？',
    });
    expect(turnsBody.turns[2]).toMatchObject({
      id: 'turn-crashed',
      seqNumber: 3,
      status: 'ERROR',
      errorMessage: '服务端已重启，上一轮对话已中断',
    });
  });

  it('retains >700 streaming assistant_delta chunks without truncation, coalesces trace without protocol JSON noise, and serves commands/usage meta', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-orca-stream-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, 'repo');
    const wtRoot = path.join(tempBase, 'wt');
    await initTempGitRepo(repoDir);

    const fakeAcp = FakeAcpServer.createSpawnConfig({
      availableCommands: [
        { name: 'compact', description: '压缩会话历史', input: { hint: '<topic>' } },
        { name: 'new', description: '重复名称应被去重' },
      ],
      emitConfigOptionUpdate: true,
      usageUpdate: { used: 4200, size: 128000 },
      thoughtChunks: ['思考片段一，', '思考片段二，', '思考片段三。'],
      toolCalls: [
        {
          toolCallId: 'tc-read-1',
          title: '读取 README.md',
          kind: 'read',
          rawInput: { path: 'README.md' },
          status: 'completed',
          rawOutput: { lines: 12 },
        },
      ],
      messageChunkCount: 750,
      messageChunkPrefix: 'seg-',
    });

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'mem'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: { id: 'p-stream', name: 'Stream', repoPath: repoDir },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: { id: 'r-stream', projectId: 'p-stream', title: 'Long Stream', mode: 'single' },
      }),
    });

    // Listen to WS frames to confirm turnId is attached to streaming deltas
    const ws = new WebSocket(`${server.wsUrl}?token=${server.token}`, {
      headers: { Origin: server.baseUrl },
    });
    const streamTurnIds = new Set<string>();
    let wsDeltaCount = 0;
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as { kind: string; event?: ServerEvent };
      if (frame.kind === 'event' && frame.event?.type === 'agent.streamUpdate') {
        if (frame.event.payload.turnId) {
          streamTurnIds.add(frame.event.payload.turnId);
        }
        if (frame.event.payload.update.kind === 'assistant_delta') {
          wsDeltaCount += 1;
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const res = (await (
      await fetch(`${server.baseUrl}/api/runs/r-stream/coordinator/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: '请输出超长分析报告' }),
      })
    ).json()) as { ok: boolean; turnId: string; turn: CoordinatorTurn };

    // Wait for the trailing WS stream frames to flush before closing the client socket.
    const flushDeadline = Date.now() + 5_000;
    while (wsDeltaCount < 750 && Date.now() < flushDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    ws.close();

    expect(res.ok).toBe(true);
    let expected = '';
    for (let i = 1; i <= 750; i++) expected += `seg-${i};`;

    // Zero truncation on persisted turn!
    expect(res.turn.assistantText).toBe(expected);
    expect(wsDeltaCount).toBe(750);
    expect(streamTurnIds.has(res.turnId)).toBe(true);

    // Coalesced traceItems: 1 thinking + 1 tool, zero protocol noise
    expect(res.turn.traceItems).toHaveLength(2);
    expect(res.turn.traceItems[0]).toMatchObject({
      kind: 'thinking',
      text: '思考片段一，思考片段二，思考片段三。',
    });
    expect(res.turn.traceItems[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'tc-read-1',
      title: '读取 README.md',
      status: 'completed',
    });
    expect(res.turn.usageUsed).toBe(4200);
    expect(res.turn.usageSize).toBe(128000);

    // GET /meta returns builtin + deduped ACP commands and live usage
    const meta = (await (
      await fetch(`${server.baseUrl}/api/runs/r-stream/coordinator/meta`, { headers })
    ).json()) as {
      ok: boolean;
      sessionActive: boolean;
      commands: AcpSlashCommand[];
      usage?: CoordinatorUsage;
    };
    expect(meta.ok).toBe(true);
    expect(meta.sessionActive).toBe(true);
    expect(meta.commands.map((c) => c.name)).toEqual(['new', 'model', 'effort', 'clear', 'compact']);
    expect(meta.commands.find((c) => c.name === 'new')?.source).toBe('builtin');
    expect(meta.commands.find((c) => c.name === 'compact')).toMatchObject({
      source: 'acp',
      inputHint: '<topic>',
    });
    expect(meta.usage).toMatchObject({ used: 4200, size: 128000 });
  });

  it('supports immediate session/cancel preserving partial output and /reset disposing old session and starting fresh', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-orca-cancel-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, 'repo');
    const wtRoot = path.join(tempBase, 'wt');
    await initTempGitRepo(repoDir);

    let sessionSpawnCount = 0;
    const cancelAcp = FakeAcpServer.createSpawnConfig({
      delayPromptMs: 5_000,
      streamBeforeDelayChunks: ['已生成前半段，', '继续生成中...'],
      usageUpdate: { used: 1000, size: 64000 },
    });
    const normalAcp = FakeAcpServer.createSpawnConfig({
      messageChunks: ['重置后的全新回复'],
    });

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'mem'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      runtime: {
        clientFactory: (opts) => {
          if (opts.clientInfo?.name !== 'switchboard-command-probe') {
            sessionSpawnCount += 1;
          }
          return new AcpClient(opts);
        },
        resolveSpawn: () => {
          const cfg = sessionSpawnCount === 0 ? cancelAcp : normalAcp;
          return { command: cfg.command, args: cfg.args, env: cfg.env };
        },
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: { id: 'p-cancel', name: 'Cancel', repoPath: repoDir },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: { id: 'r-cancel', projectId: 'p-cancel', title: 'Cancel Test', mode: 'single' },
      }),
    });

    const ws = new WebSocket(`${server.wsUrl}?token=${server.token}`, {
      headers: { Origin: server.baseUrl },
    });
    let streamedSoFar = '';
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as { kind: string; event?: ServerEvent };
      if (
        frame.kind === 'event' &&
        frame.event?.type === 'agent.streamUpdate' &&
        frame.event.payload.update.kind === 'assistant_delta'
      ) {
        streamedSoFar += frame.event.payload.update.text;
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Fire slow prompt (do not await yet)
    const promptPromise = fetch(`${server.baseUrl}/api/runs/r-cancel/coordinator/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: '慢速流式生成' }),
    });

    // Wait until partial chunks arrive over WS
    await waitFor(() => streamedSoFar.includes('继续生成中...'));

    // Immediately cancel (must not queue behind prompt!)
    const cancelStarted = Date.now();
    const cancelRes = (await (
      await fetch(`${server.baseUrl}/api/runs/r-cancel/coordinator/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json()) as { ok: boolean; cancelled: boolean; turnId?: string };
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.turnId).toBeTruthy();

    const promptBody = (await (await promptPromise).json()) as {
      ok: boolean;
      sessionId: string;
      stopReason: string;
      turn: CoordinatorTurn;
    };
    const elapsedMs = Date.now() - cancelStarted;
    ws.close();

    expect(elapsedMs).toBeLessThan(3_000);
    expect(promptBody.ok).toBe(true);
    expect(promptBody.stopReason).toBe('cancelled');
    expect(promptBody.turn.status).toBe('CANCELLED');
    expect(promptBody.turn.assistantText).toBe('已生成前半段，继续生成中...');

    const firstSessionId = promptBody.sessionId;
    expect(server.runtime?.getCoordinatorSession('r-cancel')?.id).toBe(firstSessionId);

    // Reset session (/new) -> disposes old ACP process, records SYSTEM_RESET, next turn uses fresh session
    const resetRes = (await (
      await fetch(`${server.baseUrl}/api/runs/r-cancel/coordinator/reset`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: '执行 /new 开启全新会话' }),
      })
    ).json()) as { ok: boolean; reset: boolean; turn?: CoordinatorTurn };
    expect(resetRes.ok).toBe(true);
    expect(resetRes.reset).toBe(true);
    expect(resetRes.turn?.origin).toBe('SYSTEM_RESET');
    expect(server.runtime?.getCoordinatorSession('r-cancel')).toBeUndefined();

    const metaAfterReset = (await (
      await fetch(`${server.baseUrl}/api/runs/r-cancel/coordinator/meta`, { headers })
    ).json()) as { sessionActive: boolean; usage?: CoordinatorUsage };
    expect(metaAfterReset.sessionActive).toBe(false);
    expect(metaAfterReset.usage).toBeUndefined();

    const nextPrompt = (await (
      await fetch(`${server.baseUrl}/api/runs/r-cancel/coordinator/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: '新会话第一句' }),
      })
    ).json()) as { ok: boolean; sessionId: string; turn: CoordinatorTurn };
    expect(nextPrompt.ok).toBe(true);
    expect(nextPrompt.sessionId).not.toBe(firstSessionId);
    expect(sessionSpawnCount).toBe(2);
    expect(nextPrompt.turn.seqNumber).toBe(3);
    expect(nextPrompt.turn.assistantText).toBe('重置后的全新回复');
  });

  it('isolates DISPATCH_REVIEWER automatic coordinator review into its own SYSTEM_REVIEW turn without polluting user turns', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-orca-review-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, 'repo');
    const wtRoot = path.join(tempBase, 'wt');
    await initTempGitRepo(repoDir);

    const fakeAcp = FakeAcpServer.createSpawnConfig();
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'mem'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    const cmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await cmd('project.create', { id: 'p-rev', name: 'Rev', repoPath: repoDir });
    await cmd('run.create', { id: 'r-rev', projectId: 'p-rev', title: 'Review Isolation', mode: 'single' });

    // User Turn 1
    const userRes = (await (
      await fetch(`${server.baseUrl}/api/runs/r-rev/coordinator/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ prompt: '先帮我规划这个功能' }),
      })
    ).json()) as { ok: boolean; turn: CoordinatorTurn };
    expect(userRes.ok).toBe(true);
    const turn1OriginalText = userRes.turn.assistantText;

    // Create a task and push it to IN_REVIEW (which enqueues DISPATCH_REVIEWER -> wakes coordinator)
    await cmd('task.createDraft', {
      runId: 'r-rev',
      tasks: [{ id: 't-rev-1', title: '实现核心模块', spec: '实现并测试', providerId: 'agy' }],
    });
    await cmd('plan.approve', { runId: 'r-rev' });
    await waitFor(() => server!.sink.getSnapshot().tasks['t-rev-1']?.status === 'RUNNING');
    await cmd('task.submitHandoff', { taskId: 't-rev-1', handoffPath: 'handoffs/t-rev-1.md' });

    // Wait for automatic SYSTEM_REVIEW coordinator turn to complete
    const reviewTurn = await waitFor(() => {
      const turns = Object.values(server!.sink.getSnapshot().coordinatorTurns ?? {});
      return turns.find((t) => t.origin === 'SYSTEM_REVIEW' && t.status === 'COMPLETED');
    });

    expect(reviewTurn.seqNumber).toBe(2);
    expect(reviewTurn.userPrompt).toBe('自动验收任务：实现核心模块');
    expect(reviewTurn.assistantText).toContain('自动唤醒总控审查验收');

    // User Turn 1 must remain completely untouched
    const turnsBody = (await (
      await fetch(`${server.baseUrl}/api/runs/r-rev/coordinator/turns`, { headers })
    ).json()) as { turns: CoordinatorTurn[] };
    expect(turnsBody.turns).toHaveLength(2);
    expect(turnsBody.turns[0]).toMatchObject({
      seqNumber: 1,
      origin: 'USER',
      userPrompt: '先帮我规划这个功能',
      assistantText: turn1OriginalText,
    });
    expect(turnsBody.turns[1]).toMatchObject({
      seqNumber: 2,
      origin: 'SYSTEM_REVIEW',
      status: 'COMPLETED',
    });
  });

  it('TASK-023: cold-start GET /meta serves persisted catalog skills before any message is sent', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cold-catalog-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, 'repo');
    const cacheDir = path.join(tempBase, 'cache');
    await initTempGitRepo(repoDir);
    await fs.mkdir(cacheDir, { recursive: true });

    const catalogEntry: ProviderCatalogEntry = {
      providerId: 'agy',
      available: true,
      executablePath: process.execPath,
      acpSupported: true,
      probeSource: 'acp',
      runtimeKind: 'acp-cli',
      supportsCoordinator: true,
      defaultModel: 'gemini-4-neon',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          locked: false,
          recommendedDefaultAllowed: true,
        },
      ],
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      commands: [
        {
          name: 'deep-research',
          description: '持久化全局深度研究技能',
          inputHint: '<课题>',
          source: 'acp',
        },
      ],
      probedAt: new Date().toISOString(),
    };
    await fs.writeFile(
      path.join(cacheDir, 'provider-catalog.json'),
      JSON.stringify({ savedAt: new Date().toISOString(), providers: [catalogEntry] }),
      'utf8',
    );

    // Pre-probed catalog is in disk, so background project probe finds cached entry via commandsByProviderRepo
    // only after probing; we disable live project probe by omitting FakeAcp availableCommands (returns none).
    const fakeAcp = FakeAcpServer.createSpawnConfig();
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: path.join(tempBase, 'wt'),
      memoryRootDir: path.join(tempBase, 'mem'),
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: {
          id: 'p-cold-cat',
          name: 'Cold Catalog',
          repoPath: repoDir,
          coordinatorProvider: 'agy',
        },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: { id: 'r-cold-cat', projectId: 'p-cold-cat', title: 'Cold', mode: 'single' },
      }),
    });

    const res = await fetch(`${server.baseUrl}/api/runs/r-cold-cat/coordinator/meta`, { headers });
    expect(res.status).toBe(200);
    const meta = (await res.json()) as {
      ok: boolean;
      sessionActive: boolean;
      commands: AcpSlashCommand[];
    };
    expect(meta.ok).toBe(true);
    expect(meta.sessionActive).toBe(false);
    expect(meta.commands.map((c) => c.name)).toEqual([
      'new',
      'model',
      'effort',
      'clear',
      'deep-research',
    ]);
    expect(meta.commands[4]).toMatchObject({
      description: '持久化全局深度研究技能',
      inputHint: '<课题>',
      source: 'acp',
    });
  });

  it('TASK-023: project command probe is single-flight, broadcasts to cold sibling runs, survives reset, skips api:* and cleans up on dispose', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cold-probe-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, '中文 项目仓');
    const wtRoot = path.join(tempBase, 'wt');
    await initTempGitRepo(repoDir);

    const fakeAcp = FakeAcpServer.createSpawnConfig({
      availableCommands: [
        { name: 'repo-skill', description: '仓库级专属技能', input: { hint: '<路径>' } },
      ],
    });
    const probeRecords: Array<{ cwd?: string; client: AcpClient; disposed: boolean }> = [];
    const clientFactory = (opts: AcpClientOptions): AcpClient => {
      const client = new AcpClient(opts);
      if (opts.clientInfo?.name === 'switchboard-command-probe') {
        const record = { cwd: opts.cwd, client, disposed: false };
        probeRecords.push(record);
        const origDispose = client.dispose.bind(client);
        client.dispose = async () => {
          record.disposed = true;
          await origDispose();
        };
      }
      return client;
    };

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'mem'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      runtime: {
        clientFactory,
        resolveSpawn: () => ({
          command: fakeAcp.command,
          args: fakeAcp.args,
          env: fakeAcp.env,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    for (const [projectId, projectPayload, runIds] of [
      ['p-probe', { coordinatorProvider: 'agy' }, ['r-probe-a', 'r-probe-b']],
      ['p-api', { coordinatorProvider: 'api:openai' }, ['r-api']],
    ] as const) {
      const created = await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'project.create',
          payload: {
            id: projectId,
            name: projectId,
            repoPath: repoDir,
            ...projectPayload,
          },
        }),
      });
      expect(created.status).toBe(200);
      for (const runId of runIds) {
        await fetch(`${server.baseUrl}/api/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: 'run.create',
            payload: { id: runId, projectId, title: runId, mode: 'single' },
          }),
        });
      }
    }

    const wsBroadcasts: Array<{ runId: string; commands: AcpSlashCommand[] }> = [];
    const ws = new WebSocket(`${server.wsUrl}?token=${server.token}`, {
      headers: { Origin: server.baseUrl },
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8')) as {
        kind: string;
        event?: ServerEvent;
      };
      if (
        frame.kind === 'event' &&
        frame.event?.type === 'agent.streamUpdate' &&
        frame.event.payload.update.kind === 'commands_updated' &&
        frame.event.runId
      ) {
        wsBroadcasts.push({
          runId: frame.event.runId,
          commands: frame.event.payload.update.commands,
        });
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const fetchMeta = async (runId: string) =>
      (await (
        await fetch(`${server!.baseUrl}/api/runs/${runId}/coordinator/meta`, { headers })
      ).json()) as { ok: boolean; sessionActive: boolean; commands: AcpSlashCommand[] };

    const [metaA, metaB] = await Promise.all([fetchMeta('r-probe-a'), fetchMeta('r-probe-b')]);
    expect(metaA.sessionActive).toBe(false);
    expect(metaB.sessionActive).toBe(false);
    expect(metaA.commands.map((c) => c.name)).toEqual(['new', 'model', 'effort', 'clear']);

    // Single-flight: concurrent cold requests share one probe; wait for probe disposal + WS broadcasts.
    await waitFor(() =>
      probeRecords.length === 1 && probeRecords[0]!.disposed ? true : undefined,
    );
    await waitFor(() => {
      const hitA = wsBroadcasts.some(
        (b) => b.runId === 'r-probe-a' && b.commands.some((c) => c.name === 'repo-skill'),
      );
      const hitB = wsBroadcasts.some(
        (b) => b.runId === 'r-probe-b' && b.commands.some((c) => c.name === 'repo-skill'),
      );
      return hitA && hitB ? true : undefined;
    });
    ws.close();

    expect(probeRecords).toHaveLength(1);
    expect(path.resolve(probeRecords[0]!.cwd!)).toBe(path.resolve(repoDir));
    expect(probeRecords[0]!.client.isRunning).toBe(false);

    const afterA = await fetchMeta('r-probe-a');
    const afterB = await fetchMeta('r-probe-b');
    for (const meta of [afterA, afterB]) {
      expect(meta.sessionActive).toBe(false);
      expect(meta.commands.map((c) => c.name)).toEqual([
        'new',
        'model',
        'effort',
        'clear',
        'repo-skill',
      ]);
    }

    // Probe must not create worktrees or coordinator sessions.
    expect(server.runtime!.getCoordinatorMeta('r-probe-a').sessionActive).toBe(false);
    const wtEntries = await fs.readdir(wtRoot).catch(() => [] as string[]);
    expect(wtEntries).toEqual([]);

    // /new reset clears commandsByRun but still falls back to commandsByProviderRepo.
    const resetRes = await fetch(`${server.baseUrl}/api/runs/r-probe-a/coordinator/reset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'cold-skills-check' }),
    });
    expect(resetRes.status).toBe(200);
    const afterReset = await fetchMeta('r-probe-a');
    expect(afterReset.commands.map((c) => c.name)).toContain('repo-skill');
    await new Promise((r) => setTimeout(r, 100));
    expect(probeRecords).toHaveLength(1);

    // api:* coordinator never spawns an ACP command probe.
    await server.runtime!.ensureCoordinatorCommandsLoaded('r-api');
    const apiMeta = await fetchMeta('r-api');
    expect(apiMeta.sessionActive).toBe(false);
    expect(apiMeta.commands.map((c) => c.name)).toEqual(['new', 'model', 'effort', 'clear']);
    expect(probeRecords).toHaveLength(1);

    // dispose() tears down cached command maps and disposes clients.
    const runtime = server.runtime!;
    await server.close();
    server = null;
    expect(probeRecords[0]!.disposed).toBe(true);
    expect(probeRecords[0]!.client.isRunning).toBe(false);
    expect(runtime.getCoordinatorMeta('r-probe-a').commands.map((c) => c.name)).toEqual([
      'new',
      'model',
      'effort',
      'clear',
    ]);
  });
});
