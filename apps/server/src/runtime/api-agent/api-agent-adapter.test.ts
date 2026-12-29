import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ModelMessage } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AcpNormalizedUpdate,
  ApiProviderChannel,
  ApprovalDecision,
} from '@switchboard/contracts';
import { MarkdownMemoryStore, McpCollabBus, McpTokenRegistry } from '@switchboard/mcp-bus';
import { CheckpointStore, WorktreeManager, runGit } from '../../git/index.js';
import { PermissionPolicyEngine } from '../../policy/permission-policy.js';
import { EventSink, OutboxRunner } from '../../storage/index.js';
import { AcpSessionRuntime } from '../acp-session-runtime.js';
import {
  ApiAgentRuntimeAdapter,
  createWorktreeTools,
  pruneMessagesToBudget,
  truncateToolOutput,
} from './index.js';

const NOW = '2026-12-29T10:00:00.000Z';

const MOCK_USAGE = {
  inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 45, text: 45, reasoning: 0 },
};

function makeStreamResult(chunks: unknown[]) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start', warnings: [] },
        ...chunks,
      ] as never[],
    }),
  };
}

function makeTextStep(text: string, reasoning?: string) {
  const parts: unknown[] = [];
  if (reasoning) {
    parts.push(
      { type: 'reasoning-start', id: 'r-1' },
      { type: 'reasoning-delta', id: 'r-1', delta: reasoning },
      { type: 'reasoning-end', id: 'r-1' },
    );
  }
  parts.push(
    { type: 'text-start', id: 't-1' },
    { type: 'text-delta', id: 't-1', delta: text },
    { type: 'text-end', id: 't-1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: MOCK_USAGE },
  );
  return makeStreamResult(parts);
}

function makeToolCallStep(toolCallId: string, toolName: string, args: Record<string, unknown>) {
  return makeStreamResult([
    {
      type: 'tool-call',
      toolCallId,
      toolName,
      input: JSON.stringify(args),
    },
    { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: MOCK_USAGE },
  ]);
}

function makeMockChannel(id: `api:${string}` = 'api:mock-llm'): ApiProviderChannel {
  return {
    id,
    name: 'Mock LLM API',
    vendor: 'openai',
    enabled: true,
    models: [{ id: 'mock-gpt-5', name: 'Mock GPT-5', contextWindow: 128_000, enabled: true }],
    defaultModel: 'mock-gpt-5',
    defaultEffort: 'high',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('TASK-019 全能内置 api-agent 沙盒、审批挂起、进程树中止、预算裁剪与全闭环', () => {
  const dirsToClean: string[] = [];

  afterEach(async () => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop()!;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
  });

  it('rejects path escapes (../, absolute external path, symlinks) and strictly limits COORDINATOR/REVIEWER to read-only tools', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-sandbox-中文-'));
    dirsToClean.push(tempBase);
    const worktreeDir = path.join(tempBase, 'wt');
    const outsideFile = path.join(tempBase, 'outside-secret.txt');
    await fs.mkdir(worktreeDir, { recursive: true });
    await fs.writeFile(outsideFile, 'DO_NOT_TOUCH', 'utf8');
    await fs.writeFile(path.join(worktreeDir, 'inside.txt'), 'hello\nworld\n', 'utf8');

    // Create symlink (best effort; on Windows junctions/symlinks may require privilege)
    const symlinkPath = path.join(worktreeDir, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const policyEngine = new PermissionPolicyEngine();

    // COORDINATOR & REVIEWER MUST NOT expose write/edit/run_command
    const coordTools = createWorktreeTools({
      cwd: worktreeDir,
      role: 'COORDINATOR',
      permissionMode: 'FULL_ACCESS',
      policyEngine,
    });
    expect(Object.keys(coordTools).sort()).toEqual(['list_files', 'read_file', 'search_files']);

    const reviewerTools = createWorktreeTools({
      cwd: worktreeDir,
      role: 'REVIEWER',
      permissionMode: 'FULL_ACCESS',
      policyEngine,
    });
    expect(Object.keys(reviewerTools).sort()).toEqual(['list_files', 'read_file', 'search_files']);

    // WORKER gets all 6 tools, but path escapes MUST be denied with zero outside writes
    const workerTools = createWorktreeTools({
      cwd: worktreeDir,
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      policyEngine,
    });
    const execCtx = { toolCallId: 'tc-1', messages: [], context: {} };

    const readEscapeRel = (await workerTools.read_file!.execute!(
      { path: '../outside-secret.txt' },
      execCtx,
    )) as { ok: boolean; denied?: boolean };
    expect(readEscapeRel.ok).toBe(false);
    expect(readEscapeRel.denied).toBe(true);

    const writeEscapeRel = (await workerTools.write_file!.execute!(
      { path: '../outside-secret.txt', content: 'HACKED' },
      execCtx,
    )) as { ok: boolean; denied?: boolean };
    expect(writeEscapeRel.ok).toBe(false);
    expect(writeEscapeRel.denied).toBe(true);

    const writeEscapeAbs = (await workerTools.write_file!.execute!(
      { path: outsideFile, content: 'HACKED' },
      execCtx,
    )) as { ok: boolean; denied?: boolean };
    expect(writeEscapeAbs.ok).toBe(false);
    expect(writeEscapeAbs.denied).toBe(true);

    const editEscapeAbs = (await workerTools.edit_file!.execute!(
      { path: outsideFile, oldText: 'DO_NOT_TOUCH', newText: 'HACKED' },
      execCtx,
    )) as { ok: boolean; denied?: boolean };
    expect(editEscapeAbs.ok).toBe(false);
    expect(editEscapeAbs.denied).toBe(true);

    if (symlinkCreated) {
      const writeEscapeSymlink = (await workerTools.write_file!.execute!(
        { path: 'escape-link.txt', content: 'HACKED' },
        execCtx,
      )) as { ok: boolean; denied?: boolean };
      expect(writeEscapeSymlink.ok).toBe(false);
      expect(writeEscapeSymlink.denied).toBe(true);
    }

    // Outside file remains untouched
    expect(await fs.readFile(outsideFile, 'utf8')).toBe('DO_NOT_TOUCH');

    // Inside read/write/edit work cleanly
    const readInside = (await workerTools.read_file!.execute!(
      { path: 'inside.txt' },
      execCtx,
    )) as { ok: boolean; content: string };
    expect(readInside.ok).toBe(true);
    expect(readInside.content).toContain('1: hello');
  });

  it('suspends tool execution for SUPERVISED approval (APPROVE_ONCE writes, DENY skips) and auto-blocks git push', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-approval-'));
    dirsToClean.push(tempBase);

    const policyEngine = new PermissionPolicyEngine();
    let pendingResolve: ((d: ApprovalDecision) => void) | null = null;
    const requestedActions: string[] = [];

    const workerTools = createWorktreeTools({
      cwd: tempBase,
      role: 'WORKER',
      permissionMode: 'SUPERVISED',
      policyEngine,
      requestApproval: (req) => {
        requestedActions.push(req.action);
        return new Promise<ApprovalDecision>((resolve) => {
          pendingResolve = resolve;
        });
      },
    });
    const execCtx = { toolCallId: 'tc-sup', messages: [], context: {} };

    // 1. SUPERVISED write_file suspends until APPROVE_ONCE
    const writePromise = workerTools.write_file!.execute!(
      { path: 'approved.txt', content: 'approved content' },
      execCtx,
    ) as Promise<{ ok: boolean }>;
    await waitFor(() => pendingResolve !== null, 3000, 'approval request');
    // File MUST NOT exist while suspended
    await expect(fs.stat(path.join(tempBase, 'approved.txt'))).rejects.toThrow();

    pendingResolve!('APPROVE_ONCE');
    pendingResolve = null;
    const writeRes = await writePromise;
    expect(writeRes.ok).toBe(true);
    expect(await fs.readFile(path.join(tempBase, 'approved.txt'), 'utf8')).toBe('approved content');

    // 2. SUPERVISED write_file with DENY leaves disk untouched
    const deniedPromise = workerTools.write_file!.execute!(
      { path: 'denied.txt', content: 'never written' },
      execCtx,
    ) as Promise<{ ok: boolean; denied?: boolean }>;
    await waitFor(() => pendingResolve !== null, 3000, 'second approval request');
    pendingResolve!('DENY');
    pendingResolve = null;
    const deniedRes = await deniedPromise;
    expect(deniedRes.ok).toBe(false);
    expect(deniedRes.denied).toBe(true);
    await expect(fs.stat(path.join(tempBase, 'denied.txt'))).rejects.toThrow();

    // 3. git push is automatically blocked without even reaching approval
    const countBeforePush = requestedActions.length;
    const pushRes = (await workerTools.run_command!.execute!(
      { command: 'git push origin feature-branch' },
      execCtx,
    )) as { ok: boolean; denied?: boolean; error?: string };
    expect(pushRes.ok).toBe(false);
    expect(pushRes.denied).toBe(true);
    expect(pushRes.error).toContain('git push');
    expect(requestedActions.length).toBe(countBeforePush);
  });

  it('aborts running command via AbortController, kills process tree, and emits turn_completed(cancelled)', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-abort-'));
    dirsToClean.push(tempBase);

    const updates: AcpNormalizedUpdate[] = [];
    let step = 0;
    const mockModel = new MockLanguageModelV3({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return makeStreamResult([
            { type: 'text-start', id: 't-1' },
            { type: 'text-delta', id: 't-1', delta: '正在执行长耗时命令...' },
            { type: 'text-end', id: 't-1' },
            {
              type: 'tool-call',
              toolCallId: 'call-sleep',
              toolName: 'run_command',
              input: JSON.stringify({ command: 'node -e "setTimeout(function(){}, 30000)"' }),
            },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: MOCK_USAGE },
          ]);
        }
        return makeTextStep('done');
      },
    });

    const adapter = new ApiAgentRuntimeAdapter({
      getChannel: () => makeMockChannel(),
      getApiKey: () => 'sk-mock',
      modelFactory: () => mockModel,
      onStreamUpdate: (u) => updates.push(u),
    });

    const session = adapter.createSession({
      role: 'WORKER',
      providerId: 'api:mock-llm',
      projectId: 'p1',
      runId: 'r1',
      taskId: 't1',
      cwd: tempBase,
      mcpToken: 'tok',
    });

    const turnPromise = adapter.runTurn(session.id, '运行长任务', {
      permissionMode: 'FULL_ACCESS',
    });

    await waitFor(
      () => updates.some((u) => u.kind === 'tool_started' && u.title === 'run_command'),
      5000,
      'run_command started',
    );
    // Give the spawned node process a moment to start, then cancel
    await new Promise((r) => setTimeout(r, 150));
    expect(adapter.cancelSession(session.id)).toBe(true);

    const turnRes = await turnPromise;
    expect(turnRes.stopReason).toBe('cancelled');
    expect(turnRes.assistantText).toContain('正在执行长耗时命令');
    expect(
      updates.some((u) => u.kind === 'turn_completed' && u.stopReason === 'cancelled'),
    ).toBe(true);

    await adapter.dispose();
  }, 15_000);

  it('truncates >24KB tool outputs head+tail and prunes long message histories safely', () => {
    const big = `${'A'.repeat(18_000)}${'B'.repeat(18_000)}`;
    const truncated = truncateToolOutput(big, 24_000);
    expect(truncated.length).toBeLessThanOrEqual(24_100);
    expect(truncated.startsWith('AAAA')).toBe(true);
    expect(truncated.endsWith('BBBB')).toBe(true);
    expect(truncated).toContain('输出已截断');

    const history: ModelMessage[] = [
      { role: 'user', content: 'Initial project goal prompt' },
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: { path: 'a.ts' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'c1',
            toolName: 'read_file',
            output: { type: 'text', value: 'X'.repeat(8_000) },
          },
        ],
      },
      { role: 'user', content: 'Middle turn 1 ' + 'M'.repeat(4_000) },
      { role: 'assistant', content: 'Middle reply 1 ' + 'R'.repeat(4_000) },
      { role: 'user', content: 'Latest user question' },
    ];

    const pruned = pruneMessagesToBudget(history, 4_000);
    expect(pruned[0]).toEqual(history[0]);
    expect(pruned[pruned.length - 1]).toEqual(history[history.length - 1]);
    // Must not orphan any tool message without a preceding assistant message
    for (let i = 0; i < pruned.length; i += 1) {
      if (pruned[i]!.role === 'tool') {
        expect(pruned[i - 1]?.role).toBe('assistant');
      }
    }
    expect(pruned.length).toBeLessThan(history.length);
  });

  it('completes full offline multi-agent E2E loop in AcpSessionRuntime (API Coordinator -> Approval -> API Worker -> Verify -> API Review PASS -> INTEGRATED)', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-api-e2e-中文-'));
    dirsToClean.push(tempBase);
    const repoDir = path.join(tempBase, '业务仓库');
    const wtRoot = path.join(tempBase, 'worktrees');
    const memRoot = path.join(tempBase, 'memory');

    await fs.mkdir(repoDir, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# E2E Repo\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'init'], { cwd: repoDir });

    const sink = new EventSink({ dbPath: ':memory:' });
    const tokenRegistry = new McpTokenRegistry();
    const memoryStore = new MarkdownMemoryStore({ rootDir: memRoot });
    const worktreeManager = new WorktreeManager({ worktreeRoot: wtRoot });
    const checkpointStore = new CheckpointStore();
    const policyEngine = new PermissionPolicyEngine();

    let outboxRunner!: OutboxRunner;
    const commitAndBroadcast = (cmd: Parameters<EventSink['commitCommand']>[0]) => {
      const committed = sink.commitCommand(cmd);
      setTimeout(() => void outboxRunner.drain(), 0);
      return committed;
    };

    const mcpBus = new McpCollabBus({
      tokenRegistry,
      memoryStore,
      submitCommand: (command) => commitAndBroadcast(command),
      getProjectAvailableProviders: (pid) => sink.getSnapshot().projects[pid]?.availableProviders,
      getProjectAllowedModels: (pid) => sink.getSnapshot().projects[pid]?.allowedModelsByProvider,
      getTaskProviderId: (tid) => sink.getSnapshot().tasks[tid]?.providerId,
    });

    let createdTaskId = 'task-api-1';
    let coordPhase: 'plan' | 'review' = 'plan';

    const coordModel = new MockLanguageModelV3({
      doStream: async (options) => {
        const promptJson = JSON.stringify(options.prompt);
        const hasToolResult = options.prompt.some((m) => m.role === 'tool');
        if (promptJson.includes('自动唤醒总控审查验收')) {
          coordPhase = 'review';
        }
        if (coordPhase === 'plan') {
          if (!hasToolResult) {
            return makeToolCallStep('coord-plan-1', 'board_create_tasks', {
              tasks: [
                {
                  id: createdTaskId,
                  title: '新增 feature.txt 并提交',
                  spec: '在 Worktree 中写入 feature.txt 并提交交接单',
                  role: 'WORKER',
                  dependsOn: [],
                  providerId: 'api:mock-llm',
                  model: 'mock-gpt-5',
                  effort: 'high',
                  routingReason: '内置 api-agent 负责实现',
                },
              ],
            });
          }
          return makeTextStep('已拆解任务卡，请批准计划。', '先拆出一张单卡交给内置 api-agent 执行。');
        }

        // Review phase
        const lastIsReviewResult = promptJson.includes('"verdict":"PASS"') ||
          options.prompt[options.prompt.length - 1]?.role === 'tool';
        if (!lastIsReviewResult) {
          return makeToolCallStep('coord-rev-1', 'review_submit_verdict', {
            taskId: createdTaskId,
            verdict: 'PASS',
            summary: '代码清晰且验证通过，准予合入集成分支。',
          });
        }
        return makeTextStep('审查通过，已合入集成分支。');
      },
    });

    let workerStep = 0;
    const workerModel = new MockLanguageModelV3({
      doStream: async () => {
        workerStep += 1;
        if (workerStep === 1) {
          return makeToolCallStep('w-1', 'write_file', {
            path: 'feature.txt',
            content: 'built-by-api-agent\n',
          });
        }
        if (workerStep === 2) {
          return makeToolCallStep('w-2', 'run_command', {
            command:
              'git add feature.txt && git -c user.name=Worker -c user.email=worker@local commit -m "feat: add feature.txt"',
          });
        }
        if (workerStep === 3) {
          return makeToolCallStep('w-3', 'task_submit_handoff', {
            summary: '已完成 feature.txt 写入与本地提交',
            content: '# Handoff\n已创建 feature.txt 并提交。',
          });
        }
        return makeTextStep('任务已交付。');
      },
    });

    // Distinguish coordinator vs worker model by system prompt / tools presence
    const runtime = new AcpSessionRuntime({
      sink,
      tokenRegistry,
      memoryStore,
      worktreeManager,
      checkpointStore,
      policyEngine,
      mcpBus,
      getBaseUrl: () => 'http://127.0.0.1:4310',
      broadcastEvent: () => undefined,
      drainOutbox: () => setTimeout(() => void outboxRunner.drain(), 0),
      apiAgentModelFactory: (_channel, _modelId) => {
        // Coordinator uses model 'mock-coord', worker uses 'mock-gpt-5'
        return _modelId === 'mock-coord' ? coordModel : workerModel;
      },
    });

    outboxRunner = new OutboxRunner(sink, runtime.getOutboxHandlers());

    try {
      // Seed API provider, project (SUPERVISED so write_file triggers real approval card!), and run
      sink.commitCommand({
        type: 'provider.api.upsert',
        payload: {
          id: 'api:mock-llm',
          name: 'Mock LLM API',
          vendor: 'openai',
          models: [
            { id: 'mock-coord', name: 'Mock Coord', enabled: true },
            { id: 'mock-gpt-5', name: 'Mock Worker', enabled: true },
          ],
          defaultModel: 'mock-coord',
        },
      });
      sink.commitCommand({
        type: 'project.create',
        payload: {
          id: 'proj-e2e',
          name: 'API Agent E2E',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          verifyCommands: ['node -e "process.exit(0)"'],
          coordinatorProvider: 'api:mock-llm',
          coordinatorModel: 'mock-coord',
          coordinatorEffort: 'high',
          availableProviders: ['api:mock-llm'],
          roleBindings: {},
          syncMemoryToRepo: false,
          permissionMode: 'SUPERVISED',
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
        payload: {
          id: 'run-e2e',
          projectId: 'proj-e2e',
          title: '内置 API Agent 全闭环',
          goal: '创建 feature.txt 并验收合入',
          mode: 'multi',
        },
      });

      // 1. Coordinator plans & creates task via in-process MCP
      const planRes = await runtime.sendCoordinatorPrompt('run-e2e', '请拆解任务创建 feature.txt');
      expect(planRes.stopReason).toBe('end_turn');
      expect(planRes.turn.status).toBe('COMPLETED');
      expect(sink.getSnapshot().tasks[createdTaskId]?.status).toBe('DRAFT');

      // 2. Human approves plan -> dispatches built-in API Worker
      commitAndBroadcast({ type: 'plan.approve', payload: { runId: 'run-e2e' } });

      // 3. Approve SUPERVISED tool permission cards (write_file + git commit run_command)
      const resolvedApprovals = new Set<string>();
      await waitFor(
        () => {
          const snap = sink.getSnapshot();
          for (const approval of Object.values(snap.approvals)) {
            if (approval.status === 'PENDING' && !resolvedApprovals.has(approval.id)) {
              resolvedApprovals.add(approval.id);
              commitAndBroadcast({
                type: 'approval.resolve',
                payload: { approvalId: approval.id, decision: 'APPROVE_ONCE' },
              });
            }
          }
          return snap.tasks[createdTaskId]?.status === 'INTEGRATED';
        },
        25_000,
        'task to reach INTEGRATED',
      );

      expect(resolvedApprovals.size).toBeGreaterThanOrEqual(2);
      const finalSnap = sink.getSnapshot();
      expect(finalSnap.tasks[createdTaskId]?.status).toBe('INTEGRATED');
      expect(finalSnap.runs['run-e2e']?.status).toBe('READY_FOR_FINAL_REVIEW');

      // Verify feature.txt actually merged onto integration branch
      const integrationBranch = finalSnap.runs['run-e2e']!.integrationBranch!;
      const showRes = await runGit(['show', `${integrationBranch}:feature.txt`], { cwd: repoDir });
      expect(showRes.stdout.trim()).toBe('built-by-api-agent');
    } finally {
      await runtime.dispose();
      sink.close();
    }
  }, 40_000);
});
