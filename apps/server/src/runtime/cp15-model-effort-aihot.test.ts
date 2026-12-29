import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAcpServer } from '@switchboard/acp-client';
import { WorktreeManager } from '../git/index.js';
import { runGit } from '../git/git-exec.js';
import {
  AihotLeaderboardService,
  ProviderCatalogService,
  createSwitchboardServer,
  type SwitchboardServerInstance,
} from '../server/index.js';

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

describe('CP-1.5 收口：空仓建支根治 + 模型/思考强度实时切换 + 白名单护栏 + AIHOT 提示词注入', () => {
  const tempDirs: string[] = [];
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('root-fixes empty dir init-git (0-commit crash) without touching user files, and WorktreeManager safeguards unborn repos & missing baseBranch', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-empty-repo-'));
    tempDirs.push(tempBase);

    const freshDir = path.join(tempBase, '全新空项目');
    const manualUnbornDir = path.join(tempBase, '手工零提交仓库');
    const masterOnlyDir = path.join(tempBase, '仅Master分支仓库');
    const wtRoot = path.join(tempBase, 'wt');
    await fs.mkdir(freshDir, { recursive: true });
    await fs.mkdir(manualUnbornDir, { recursive: true });
    await fs.mkdir(masterOnlyDir, { recursive: true });

    // Place an existing user file in freshDir to prove init-git NEVER commits or modifies user files
    await fs.writeFile(path.join(freshDir, 'notes.txt'), 'user draft content\n', 'utf8');

    // Manual `git init` with 0 commits
    await runGit(['init', '-b', 'main'], { cwd: manualUnbornDir });
    await fs.writeFile(path.join(manualUnbornDir, 'untracked.txt'), 'keep untouched\n', 'utf8');

    // Repo with commits only on `master` (no `main`)
    await runGit(['init', '-b', 'master'], { cwd: masterOnlyDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: masterOnlyDir });
    await runGit(['config', 'user.email', 'test@local'], { cwd: masterOnlyDir });
    await fs.writeFile(path.join(masterOnlyDir, 'README.md'), '# master\n', 'utf8');
    await runGit(['add', '.'], { cwd: masterOnlyDir });
    await runGit(['commit', '-m', 'init on master'], { cwd: masterOnlyDir });

    const fakeAcp = FakeAcpServer.createSpawnConfig();
    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'memory'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          version: '1.6.4',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
      ],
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

    // 1. /api/system/init-git creates empty initial commit -> hasCommits === true & user file stays untracked
    const initRes = await fetch(`${server.baseUrl}/api/system/init-git`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: freshDir, defaultBranch: 'main' }),
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      ok: boolean;
      isGitRepo: boolean;
      hasCommits: boolean;
      defaultBranch: string;
    };
    expect(initBody).toMatchObject({
      ok: true,
      isGitRepo: true,
      hasCommits: true,
      defaultBranch: 'main',
    });

    // Verify HEAD commit tree is completely empty (0 files committed) and notes.txt is untouched
    const headFiles = await runGit(['ls-tree', '-r', '--name-only', 'HEAD'], { cwd: freshDir });
    expect(headFiles.stdout.trim()).toBe('');
    expect(await fs.readFile(path.join(freshDir, 'notes.txt'), 'utf8')).toBe('user draft content\n');
    const gitStatus = await runGit(['status', '--porcelain'], { cwd: freshDir });
    expect(gitStatus.stdout).toContain('?? notes.txt');

    // 2. Immediately create project + run + send coordinator prompt -> creates collab/... branch + detached worktree without error
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: {
          id: 'proj-empty',
          name: 'EmptyInitDemo',
          repoPath: freshDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          availableProviders: ['agy'],
        },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: {
          id: 'run-empty',
          projectId: 'proj-empty',
          title: 'First Feature',
          goal: 'Bootstrap empty project',
          mode: 'multi',
        },
      }),
    });

    const promptRes = await fetch(`${server.baseUrl}/api/runs/run-empty/coordinator/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: '分析空仓并准备规划' }),
    });
    expect(promptRes.status).toBe(200);
    const promptJson = (await promptRes.json()) as { ok: boolean; stopReason: string };
    expect(promptJson).toMatchObject({ ok: true, stopReason: 'end_turn' });

    const run = server.sink.getSnapshot().runs['run-empty'];
    expect(run?.integrationBranch).toBeTruthy();
    const branchCheck = await runGit(['rev-parse', '--verify', `refs/heads/${run!.integrationBranch}`], {
      cwd: freshDir,
    });
    expect(branchCheck.stdout.trim().length).toBeGreaterThanOrEqual(40);

    // 3. WorktreeManager double safeguard: manual 0-commit repo auto-creates empty commit and succeeds
    const wtMgr = new WorktreeManager({ worktreeRoot: wtRoot });
    await wtMgr.ensureIntegrationBranch({
      repoPath: manualUnbornDir,
      branchName: 'collab/manual-unborn',
      baseBranch: 'main',
    });
    const detached = await wtMgr.createReadOnlyDetachedWorktree({
      repoPath: manualUnbornDir,
      runId: 'run-unborn',
      ref: 'collab/manual-unborn',
    });
    expect(detached.commitSha.length).toBeGreaterThanOrEqual(40);
    const unbornHeadFiles = await runGit(['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: manualUnbornDir,
    });
    expect(unbornHeadFiles.stdout.trim()).toBe('');

    // 4. WorktreeManager explicit Chinese error when repo has commits on `master` but `main` is requested
    await expect(
      wtMgr.ensureIntegrationBranch({
        repoPath: masterOnlyDir,
        branchName: 'collab/bad-base',
        baseBranch: 'main',
      }),
    ).rejects.toThrow(/master/u);
  });

  it('switches coordinator model/effort live via ACP setConfigOption, enforces dual-layer model whitelist, dispatches & reassigns worker model/effort, and injects AIHOT scores into coordinator prompt', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-model-effort-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, 'repo');
    const wtRoot = path.join(tempBase, 'wt');
    const configLogFile = path.join(tempBase, 'acp-config-changes.jsonl');
    await fs.mkdir(repoDir, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'test@local'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'init'], { cwd: repoDir });

    const spawnRecords: Array<{
      role: string;
      providerId: string;
      model?: string;
      effort?: string;
    }> = [];
    const capturedPrompts: Array<{ sessionId: string; text: string }> = [];

    const leaderboardMd = [
      '- 更新：2026-12-27 20:05（北京时间）',
      '| 名次 | 模型 | 厂商 | AIHOT 评分 | 上线日期 | 官方 API 价格 |',
      '| --- | --- | --- | --- | --- | --- |',
      '| 5 | Claude Opus 5.5 | Anthropic | 76.5 | 2026-09-22 | $4/$20 |',
      '| 6 | Gemini 4 Neon | Google | 75.3 | 2026-10-15 | $1/$4 |',
      '| 7 | Gemini 4 Carbon | Google | 75.0 | 2026-10-15 | $1/$4 |',
      '| 10 | Gemini Helium | Google | 73.4 | 2026-11-01 | $0.5/$2 |',
      '| 19 | Kimi K3.2 Flash | Moonshot | 69.9 | 2026-12-10 | $0.1/$0.4 |',
    ].join('\n');

    const leaderboardService = new AihotLeaderboardService({
      cachePath: path.join(tempBase, 'aihot.json'),
      fetchImpl: async () => new Response(leaderboardMd, { status: 200 }),
    });
    await leaderboardService.sync();

    const providerCatalogService = new ProviderCatalogService({
      cachePath: path.join(tempBase, 'catalog.json'),
      leaderboardService,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          executablePath: 'agy.exe',
          version: '1.6.4',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
        {
          providerId: 'qoderclicn',
          available: true,
          executablePath: 'qoderclicn.exe',
          version: '1.2.6',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
      ],
      acpCatalogProber: async (providerId) =>
        providerId === 'agy'
          ? {
              defaultModel: 'gemini-4-neon',
              supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
              models: [
                { id: 'gemini-4-neon', name: 'Gemini Neon', locked: false, recommendedDefaultAllowed: true },
                { id: 'gemini-4-carbon', name: 'Gemini Carbon', locked: false, recommendedDefaultAllowed: true },
                { id: 'gemini-helium', name: 'Gemini Helium', locked: false, recommendedDefaultAllowed: true },
                { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', locked: false, recommendedDefaultAllowed: false },
              ],
            }
          : {
              defaultModel: 'kmodel',
              supportedEfforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              models: [
                {
                  id: 'kmodel',
                  name: 'Kimi-K3.2-Flash',
                  creditMultiplier: 0.1,
                  creditLabel: '0.10x Credit',
                  locked: false,
                  recommendedDefaultAllowed: true,
                },
              ],
            },
    });

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'memory'),
      leaderboardService,
      providerCatalogService,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: (ctx) => {
          spawnRecords.push({
            role: ctx.role,
            providerId: ctx.providerId,
            ...(ctx.model ? { model: ctx.model } : {}),
            ...(ctx.effort ? { effort: ctx.effort } : {}),
          });
          const fakeCfg = FakeAcpServer.createSpawnConfig({
            recordConfigChangesFile: configLogFile,
            configOptions:
              ctx.providerId === 'qoderclicn'
                ? [
                    {
                      id: 'model',
                      category: 'model',
                      currentValue: 'kmodel',
                      options: [{ value: 'kmodel', name: 'Kimi-K3.2-Flash', description: '0.10x Credit' }],
                    },
                  ]
                : undefined,
          });
          return { command: fakeCfg.command, args: fakeCfg.args, env: fakeCfg.env };
        },
        onStreamUpdate: (u) => {
          if (u.kind === 'assistant_delta') {
            capturedPrompts.push({ sessionId: u.sessionId, text: u.text });
          }
        },
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };

    // Create project with explicit model whitelist excluding claude-opus-5-5
    const projRes = await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'project.create',
        payload: {
          id: 'proj-wl',
          name: 'WhitelistProj',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          availableProviders: ['agy', 'qoderclicn'],
          allowedModelsByProvider: {
            agy: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium'],
            qoderclicn: ['kmodel'],
          },
          autoApprovePlan: true,
        },
      }),
    });
    expect(projRes.status).toBe(200);

    const runRes = await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: {
          id: 'run-wl',
          projectId: 'proj-wl',
          title: 'Model Control Run',
          goal: 'Test model/effort & whitelist',
          mode: 'multi',
        },
      }),
    });
    expect(runRes.status).toBe(200);

    // 1. Trigger coordinator prompt -> verify system prompt injects AIHOT scores, Credit multiplier, and current config
    const coordPromptRes = await fetch(`${server.baseUrl}/api/runs/run-wl/coordinator/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: '请给出任务规划' }),
    });
    expect(coordPromptRes.status).toBe(200);

    const coordOutput = capturedPrompts.map((p) => p.text).join('\n');
    expect(coordOutput).toContain('模型=gemini-4-neon');
    expect(coordOutput).toContain('思考强度=high');
    expect(coordOutput).toContain('AIHOT 编程榜 #6 (75.3分)');
    expect(coordOutput).toContain('AIHOT 编程榜 #19 (69.9分)');
    expect(coordOutput).toContain('倍率: 0.10x Credit');
    // Excluded claude-opus-5-5 must not appear in allowed whitelist list
    expect(coordOutput).not.toContain('claude-opus-5-5');

    // 2. Live switch coordinator model & effort via POST /api/runs/:runId/coordinator/config
    const cfgRes = await fetch(`${server.baseUrl}/api/runs/run-wl/coordinator/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
      }),
    });
    expect(cfgRes.status).toBe(200);
    const cfgJson = (await cfgRes.json()) as {
      ok: boolean;
      coordinatorModel: string;
      coordinatorEffort: string;
      appliedLive: boolean;
    };
    expect(cfgJson).toMatchObject({
      ok: true,
      coordinatorModel: 'gemini-4-carbon',
      coordinatorEffort: 'xhigh',
      appliedLive: true,
    });
    expect(server.sink.getSnapshot().runs['run-wl']?.coordinatorModel).toBe('gemini-4-carbon');
    expect(server.sink.getSnapshot().runs['run-wl']?.coordinatorEffort).toBe('xhigh');

    // Reject disallowed model on coordinator config switch (409 MODEL_NOT_ALLOWED)
    const badCfgRes = await fetch(`${server.baseUrl}/api/runs/run-wl/coordinator/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ coordinatorModel: 'claude-opus-5-5' }),
    });
    expect(badCfgRes.status).toBe(409);
    expect((await badCfgRes.json()) as { code: string }).toMatchObject({
      ok: false,
      code: 'MODEL_NOT_ALLOWED',
    });

    // 3. Dual-layer whitelist guardrail via MCP: coordinator tries to dispatch claude-opus-5-5 -> rejected
    const coordSession = server.runtime!.getCoordinatorSession('run-wl')!;
    const blockedMcp = (await server.mcpBus.handleJsonRpc(coordSession.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'board_create_tasks',
        arguments: {
          runId: 'run-wl',
          tasks: [
            {
              id: 'task-blocked',
              title: 'Blocked Claude Task',
              providerId: 'agy',
              model: 'claude-opus-5-5',
              effort: 'high',
            },
          ],
        },
      },
    })) as { result: { isError: boolean; structuredContent: { code: string; error: string } } };
    expect(blockedMcp.result.isError).toBe(true);
    expect(blockedMcp.result.structuredContent.code).toBe('COMMAND_REJECTED');
    expect(blockedMcp.result.structuredContent.error).toContain('MODEL_NOT_ALLOWED');
    expect(server.sink.getSnapshot().tasks['task-blocked']).toBeUndefined();

    // Direct orchestrator command also enforces MODEL_NOT_ALLOWED (second layer)
    const blockedDirect = await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'task.createDraft',
        payload: {
          runId: 'run-wl',
          tasks: [
            {
              id: 'task-blocked-2',
              title: 'Direct Blocked',
              providerId: 'agy',
              model: 'claude-opus-5-5',
            },
          ],
        },
      }),
    });
    expect(blockedDirect.status).toBe(409);
    expect((await blockedDirect.json()) as { code: string }).toMatchObject({
      code: 'MODEL_NOT_ALLOWED',
    });

    // 4. Coordinator dispatches allowed model + effort via MCP -> worker spawns with model & effort
    const allowedMcp = (await server.mcpBus.handleJsonRpc(coordSession.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'board_create_tasks',
        arguments: {
          runId: 'run-wl',
          tasks: [
            {
              id: 'task-ok',
              title: 'Allowed Qoder Task',
              providerId: 'qoderclicn',
              model: 'kmodel',
              effort: 'medium',
              routingReason: '高性价比 0.10x Credit + AIHOT 69.9分',
            },
          ],
        },
      },
    })) as { result: { isError: boolean } };
    expect(allowedMcp.result.isError).toBe(false);

    await waitFor(() => {
      const t = server!.sink.getSnapshot().tasks['task-ok'];
      return t?.status === 'RUNNING' ? t : null;
    });
    expect(server.sink.getSnapshot().tasks['task-ok']).toMatchObject({
      providerId: 'qoderclicn',
      model: 'kmodel',
      effort: 'medium',
    });

    // Worker submits handoff -> auto-verify (no verifyCommands -> auto PASS) -> IN_REVIEW
    const workerSession = server.runtime!.getWorkerSession('task-ok')!;
    const handoffRes = (await server.mcpBus.handleJsonRpc(workerSession.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'task_submit_handoff',
        arguments: { summary: '初版完成' },
      },
    })) as { result: { isError: boolean } };
    expect(handoffRes.result.isError).toBe(false);

    await waitFor(() => {
      const t = server!.sink.getSnapshot().tasks['task-ok'];
      return t?.status === 'IN_REVIEW' ? t : null;
    });

    // 5. Coordinator tries to reassign to disallowed claude-opus-5-5 -> rejected
    const badReassign = (await server.mcpBus.handleJsonRpc(coordSession.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'review_submit_verdict',
        arguments: {
          taskId: 'task-ok',
          verdict: 'REQUEST_CHANGES',
          summary: '换模型重做',
          reassignProviderId: 'agy',
          reassignModel: 'claude-opus-5-5',
        },
      },
    })) as { result: { isError: boolean; structuredContent: { code: string; error: string } } };
    expect(badReassign.result.isError).toBe(true);
    expect(badReassign.result.structuredContent.code).toBe('COMMAND_REJECTED');
    expect(badReassign.result.structuredContent.error).toContain('MODEL_NOT_ALLOWED');

    // 6. Coordinator reassigns to whitelisted agy + gemini-4-neon + xhigh -> worker respawns with new model & effort
    const goodReassign = (await server.mcpBus.handleJsonRpc(coordSession.token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'review_submit_verdict',
        arguments: {
          taskId: 'task-ok',
          verdict: 'REQUEST_CHANGES',
          summary: '需要更强推理模型修复边界条件',
          reassignProviderId: 'agy',
          reassignModel: 'gemini-4-neon',
          reassignEffort: 'xhigh',
        },
      },
    })) as { result: { isError: boolean } };
    expect(goodReassign.result.isError).toBe(false);

    await waitFor(() => {
      const ws = server!.runtime!.getWorkerSession('task-ok');
      const t = server!.sink.getSnapshot().tasks['task-ok'];
      return ws && ws.providerId === 'agy' && t?.status === 'RUNNING' ? ws : null;
    });

    expect(server.sink.getSnapshot().tasks['task-ok']).toMatchObject({
      providerId: 'agy',
      model: 'gemini-4-neon',
      effort: 'xhigh',
    });

    // Verify ACP session/set_config_option calls logged by FakeAcpServer
    const loggedChanges = (await fs.readFile(configLogFile, 'utf8'))
      .trim()
      .split(/\r?\n/u)
      .map((line) => JSON.parse(line) as { method: string; configId?: string; value?: string });

    expect(loggedChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'session/set_config_option', configId: 'model', value: 'gemini-4-neon' }),
        expect.objectContaining({ method: 'session/set_config_option', configId: 'thought_level', value: 'high' }),
        expect.objectContaining({ method: 'session/set_config_option', configId: 'model', value: 'gemini-4-carbon' }),
        expect.objectContaining({ method: 'session/set_config_option', configId: 'thought_level', value: 'xhigh' }),
        expect.objectContaining({ method: 'session/set_config_option', configId: 'model', value: 'kmodel' }),
      ]),
    );

    // Verify spawn records captured both initial qoderclicn worker and reassigned agy worker
    expect(spawnRecords).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'COORDINATOR', providerId: 'agy', model: 'gemini-4-neon', effort: 'high' }),
        expect.objectContaining({ role: 'WORKER', providerId: 'qoderclicn', model: 'kmodel', effort: 'medium' }),
        expect.objectContaining({ role: 'WORKER', providerId: 'agy', model: 'gemini-4-neon', effort: 'xhigh' }),
      ]),
    );
  });

  it('never passes --model CLI flag to agy acp and passes --reasoning-effort to qoderclicn --acp', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-default-spawn-'));
    tempDirs.push(tempBase);

    const repoDir = path.join(tempBase, 'repo');
    const wtRoot = path.join(tempBase, 'wt');
    await fs.mkdir(repoDir, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Test'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'test@local'], { cwd: repoDir });
    await runGit(['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir });

    const observedSpawnArgs: Array<{ command: string; args: string[] }> = [];
    const { AcpClient } = await import('@switchboard/acp-client');
    const fakeCfg = FakeAcpServer.createSpawnConfig();

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: path.join(tempBase, 'memory'),
      cacheDir: path.join(tempBase, 'cache'),
      enableLeaderboardAutoSync: false,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          version: '1.6.4',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
        {
          providerId: 'qoderclicn',
          available: true,
          version: '1.2.6',
          acpSupported: true,
          checkedAt: '2026-12-27T12:00:00.000Z',
        },
      ],
      runtime: {
        // Intercept clientFactory WITHOUT resolveSpawn so defaultSpawn builds real CLI args
        clientFactory: (opts) => {
          observedSpawnArgs.push({ command: opts.command, args: [...(opts.args ?? [])] });
          return new AcpClient({
            ...opts,
            command: fakeCfg.command,
            args: fakeCfg.args,
            env: fakeCfg.env,
          });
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
        payload: {
          id: 'proj-spawn',
          name: 'SpawnArgsCheck',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          coordinatorModel: 'gemini-4-neon',
          coordinatorEffort: 'high',
          availableProviders: ['agy', 'qoderclicn'],
          autoApprovePlan: true,
        },
      }),
    });
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'run.create',
        payload: {
          id: 'run-spawn',
          projectId: 'proj-spawn',
          title: 'Spawn Args Check',
          goal: 'Verify defaultSpawn args',
          mode: 'multi',
        },
      }),
    });

    // Spawn agy coordinator
    await fetch(`${server.baseUrl}/api/runs/run-spawn/coordinator/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'hello' }),
    });

    // Spawn qoderclicn worker with effort='high'
    await fetch(`${server.baseUrl}/api/commands`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'task.createDraft',
        payload: {
          runId: 'run-spawn',
          tasks: [
            {
              id: 'task-qoder-args',
              title: 'Qoder Worker',
              providerId: 'qoderclicn',
              model: 'kmodel',
              effort: 'high',
            },
          ],
        },
      }),
    });

    await waitFor(() => {
      const t = server!.sink.getSnapshot().tasks['task-qoder-args'];
      return observedSpawnArgs.length >= 2 && t?.status === 'RUNNING';
    });

    const agySpawn = observedSpawnArgs[0]!;
    expect(agySpawn.args).toEqual(['acp']);
    expect(agySpawn.args).not.toContain('--model');

    const qoderSpawn = observedSpawnArgs[1]!;
    expect(qoderSpawn.args).toEqual(['--acp', '--reasoning-effort', 'high']);
  });
});
