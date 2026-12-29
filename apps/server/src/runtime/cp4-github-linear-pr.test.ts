import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '../git/git-exec.js';
import {
  GitHubCliAdapter,
  LinearGraphqlAdapter,
  LocalSecretStore,
  type FetchLike,
  type GhRunner,
} from '../integrations/index.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';

const LINEAR_KEY = 'lin_api_test_secret_987654321';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function openPrPayload(prStatus: string, state: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN') {
  const checks =
    prStatus === 'CHECKS_PENDING'
      ? [{ __typename: 'CheckRun', name: 'ci/build', status: 'IN_PROGRESS', conclusion: null }]
      : prStatus === 'CHECKS_FAILING'
        ? [
            { __typename: 'CheckRun', name: 'ci/build', status: 'COMPLETED', conclusion: 'SUCCESS' },
            { __typename: 'StatusContext', context: 'ci/e2e', state: 'FAILURE' },
          ]
        : prStatus === 'CHECKS_PASSING'
          ? [
              { __typename: 'CheckRun', name: 'ci/build', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { __typename: 'StatusContext', context: 'ci/e2e', state: 'SUCCESS' },
            ]
          : [];
  return {
    number: 42,
    url: 'https://github.com/acme/demo/pull/42',
    state,
    title: 'CP4 GitHub 导入 Run 终审 PR',
    headRefName: 'collab/pr',
    baseRefName: 'main',
    mergeable: 'MERGEABLE',
    statusCheckRollup: checks,
  };
}

function linearEng142Node() {
  return {
    id: 'lin-uuid-142',
    identifier: 'ENG-142',
    title: 'Linear 导入：回写与状态同步',
    description: 'Linear 正文：打通外部需求上下文',
    url: 'https://linear.app/acme/issue/ENG-142',
    updatedAt: '2026-12-28T10:00:00.000Z',
    state: { name: 'Todo' },
    labels: { nodes: [{ name: 'backend' }] },
    assignee: { name: 'Alice' },
    team: { key: 'ENG' },
    children: { nodes: [{ identifier: 'ENG-143', title: '子问题：补充回调鉴权', state: { name: 'Todo' } }] },
    comments: { nodes: [{ body: '评论上下文：注意保留中文日志', createdAt: '2026-12-28T09:30:00Z', user: { name: 'Bob' } }] },
  };
}

describe('CP-4 GitHub / Linear / PR backend E2E (offline)', () => {
  let server: SwitchboardServerInstance | null = null;

  afterEach(async () => {
    if (server) {
      await server.close().catch(() => undefined);
      server = null;
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => undefined);
    }
  });

  it('完整跑通：凭据加密→Issue导入→PR创建→CI轮询与PR_OPEN修补→MERGED清理与Linear回写→squash本地终审', async () => {
    const baseDir = await makeTempDir('sb-cp4-e2e-');
    const repoDir = path.join(baseDir, 'repo');
    const bareDir = path.join(baseDir, 'origin.git');
    const worktreeRoot = path.join(baseDir, 'wt-root');
    const memoryRootDir = path.join(baseDir, 'memory');
    const cacheDir = path.join(baseDir, 'cache');
    const dbPath = path.join(baseDir, 'db', 'events.sqlite');
    const secretFile = path.join(baseDir, 'secrets', 'credentials.dpapi.json');
    await fs.mkdir(repoDir, { recursive: true });

    await runGit(['init', '-b', 'main'], { cwd: repoDir });
    await runGit(['config', 'user.email', 'cp4@switchboard.local'], { cwd: repoDir });
    await runGit(['config', 'user.name', 'Switchboard CP4'], { cwd: repoDir });
    await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'README.md'), '# CP4 业务仓库\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'src', 'base.txt'), 'base v1\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'chore: initial commit'], { cwd: repoDir });
    await runGit(['init', '--bare', bareDir], { cwd: baseDir });
    await runGit(['remote', 'add', 'origin', bareDir], { cwd: repoDir });
    await runGit(['push', 'origin', 'main'], { cwd: repoDir });

    const secretStore = new LocalSecretStore({ filePath: secretFile });

    // Linear GraphQL fetch mock (100% offline)
    const linearCalls: Array<{ query: string; variables: Record<string, unknown>; auth: string }> = [];
    let failTestConnection = false;
    const fetchImpl: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: Record<string, unknown> };
      const query = body.query ?? '';
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      linearCalls.push({ query, variables: body.variables ?? {}, auth });

      if (failTestConnection && query.includes('SwitchboardTestConnection')) {
        return new Response(JSON.stringify({ errors: [{ message: `Linear 401 rejected credential ${auth}` }] }), { status: 200 });
      }
      if (query.includes('SwitchboardTestConnection')) {
        return new Response(
          JSON.stringify({
            data: {
              viewer: { id: 'viewer-1', name: 'Grey1ng', email: 'grey1ng@example.com' },
              teams: { nodes: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }] },
            },
          }),
          { status: 200 },
        );
      }
      if (query.includes('SwitchboardSearchIssues')) {
        return new Response(JSON.stringify({ data: { issues: { nodes: [linearEng142Node()] } } }), { status: 200 });
      }
      if (query.includes('attachmentLinkURL')) {
        return new Response(JSON.stringify({ data: { attachmentLinkURL: { success: true, attachment: { id: 'att-1' } } } }), { status: 200 });
      }
      if (query.includes('commentCreate')) {
        return new Response(JSON.stringify({ data: { commentCreate: { success: true, comment: { id: 'cmt-1' } } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: {} }), { status: 200 });
    };

    // gh CLI runner mock (records stdin body separately from argv)
    const prViewQueue: Array<Record<string, unknown>> = [];
    const ghCalls: Array<{ args: string[]; input?: string }> = [];
    const ghRunner: GhRunner = async (args, opts) => {
      ghCalls.push({ args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
      if (args[0] === '--version') {
        return { stdout: 'gh version 2.98.0\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return { stdout: 'Logged in to github.com account Grey1ng\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'issue' && args[1] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              id: 'gh-77',
              number: 77,
              title: 'GitHub 导入：终审自动提 PR',
              body: 'GitHub issue 列表正文',
              state: 'OPEN',
              url: 'https://github.com/acme/demo/issues/77',
              labels: [{ name: 'feature' }],
              assignees: [{ login: 'Grey1ng' }],
              updatedAt: '2026-12-28T09:00:00Z',
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'issue' && args[1] === 'view') {
        const num = Number(args[2]);
        return {
          stdout: JSON.stringify({
            id: `gh-${num}`,
            number: num,
            title: num === 77 ? 'GitHub 导入：终审自动提 PR' : `GitHub Issue #${num} 标题`,
            body: `GitHub issue #${num} 完整正文：支持多源需求导入`,
            state: 'OPEN',
            url: `https://github.com/acme/demo/issues/${num}`,
            labels: [{ name: 'feature' }],
            assignees: [{ login: 'Grey1ng' }],
            comments: [{ author: { login: 'reviewer' }, body: `Issue #${num} 补充评论：关注门禁结果`, createdAt: '2026-12-28T09:10:00Z' }],
            updatedAt: '2026-12-28T09:20:00Z',
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/acme/demo/pull/42\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const payload = prViewQueue.shift() ?? openPrPayload('OPEN');
        return { stdout: JSON.stringify(payload), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: `unexpected gh args: ${args.join(' ')}`, exitCode: 1 };
    };

    const githubAdapter = new GitHubCliAdapter({ ghRunner, ghPath: 'gh.exe' });
    const linearAdapter = new LinearGraphqlAdapter({ secretStore, fetchImpl });

    const noop = async () => undefined;
    server = await createSwitchboardServer({
      dbPath,
      port: 0,
      memoryRootDir,
      worktreeRoot,
      cacheDir,
      secretStore,
      githubAdapter,
      linearAdapter,
      enablePrPolling: false,
      enableLeaderboardAutoSync: false,
      providerProber: async () => [
        {
          providerId: 'agy',
          available: true,
          version: '1.6.4',
          acpSupported: true,
          runtimeKind: 'acp-cli',
          supportsCoordinator: true,
          checkedAt: new Date().toISOString(),
        },
      ],
      outboxHandlers: {
        DISPATCH_WORKER: noop,
        RUN_VERIFICATION: noop,
        DISPATCH_REVIEWER: noop,
        MERGE_TO_INTEGRATION: noop,
        DISPATCH_CONFLICT_RESOLVER: noop,
        NOTIFY_RUN_READY_FOR_FINAL_REVIEW: noop,
        NOTIFY_ESCALATION: noop,
        NOTIFY_APPROVAL_DECISION: noop,
        DISPATCH_DIFF_COMMENTS: noop,
      },
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const callApi = async (method: string, apiPath: string, body?: unknown) => {
      const res = await fetch(`${server!.baseUrl}${apiPath}`, {
        method,
        headers: authHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, text, json: (() => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; } })() };
    };
    const sendCommand = async (type: string, payload: Record<string, unknown>) => {
      const r = await callApi('POST', '/api/commands', { type, payload });
      expect(r.status, r.text).toBe(200);
      return r.json;
    };
    const getSnapshot = async () => {
      const r = await callApi('GET', '/api/snapshot');
      return r.json as {
        projects: Record<string, { githubRepo?: string; linearTeamId?: string; autoWritebackLinear?: boolean }>;
        runs: Record<string, { id: string; status: string; integrationBranch?: string; prNumber?: number; prUrl?: string; prStatus?: string; goal: string; sourceIssueRef?: { identifier: string } }>;
        tasks: Record<string, { id: string; status: string; spec: string; branchName?: string; worktreePath?: string; sourceIssueRef?: { identifier: string; source: string } }>;
      };
    };

    // Create project
    await sendCommand('project.create', {
      id: 'p-cp4',
      name: 'CP4 E2E 项目',
      repoPath: repoDir,
      defaultBaseBranch: 'main',
      verifyCommands: [],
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
    });

    // Step 1: Linear key DPAPI storage + status masking + project integration config
    const cfgRes = await callApi('POST', '/api/integrations/linear/config', { apiKey: LINEAR_KEY, test: true });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.text).not.toContain(LINEAR_KEY);
    const cfgStatus = (cfgRes.json.status as Record<string, unknown>);
    const linearStatus = cfgStatus.linear as Record<string, unknown>;
    expect(linearStatus.configured).toBe(true);
    expect(linearStatus.storageKind).toBe('dpapi');
    expect(linearStatus.maskedKeyHint).toBe('lin_...4321');
    expect(linearStatus.viewerName).toBe('Grey1ng');

    const statusRes = await callApi('GET', '/api/integrations/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.text).not.toContain(LINEAR_KEY);
    const ghStatus = ((statusRes.json.status as Record<string, unknown>).github) as Record<string, unknown>;
    expect(ghStatus.available).toBe(true);
    expect(ghStatus.authenticated).toBe(true);
    expect(ghStatus.account).toBe('Grey1ng');

    // Error response redaction when Linear API echoes the key
    failTestConnection = true;
    const badTest = await callApi('POST', '/api/integrations/linear/test', {});
    failTestConnection = false;
    expect(badTest.status).toBe(502);
    expect(badTest.text).not.toContain(LINEAR_KEY);
    expect(badTest.json.error).toContain('[redacted]');

    const overrideKey = 'lin_override_only_key_55667788';
    failTestConnection = true;
    const badOverride = await callApi('POST', '/api/integrations/linear/test', { apiKey: overrideKey });
    failTestConnection = false;
    expect(badOverride.status).toBe(502);
    expect(badOverride.text).not.toContain(overrideKey);
    expect(badOverride.text).not.toContain(LINEAR_KEY);

    const projIntRes = await callApi('POST', '/api/projects/p-cp4/integrations', {
      githubRepo: 'acme/demo',
      linearTeamId: 't-eng',
      autoWritebackLinear: true,
    });
    expect(projIntRes.status).toBe(200);
    const afterIntProj = (await getSnapshot()).projects['p-cp4']!;
    expect(afterIntProj.githubRepo).toBe('acme/demo');
    expect(afterIntProj.linearTeamId).toBe('t-eng');
    expect(afterIntProj.autoWritebackLinear).toBe(true);

    const ghListRes = await callApi('GET', '/api/projects/p-cp4/issues/github?state=open&limit=10');
    expect(ghListRes.status).toBe(200);
    expect((ghListRes.json.issues as Array<{ identifier: string }>)[0]?.identifier).toBe('#77');
    const linListRes = await callApi('GET', '/api/projects/p-cp4/issues/linear?identifier=ENG-142');
    expect(linListRes.status).toBe(200);
    expect((linListRes.json.issues as Array<{ identifier: string }>)[0]?.identifier).toBe('ENG-142');

    // Helpers for real git branch + worktree integration
    const driveTaskToMerging = async (
      taskId: string,
      branchName: string,
      wtPath: string,
      fileRel: string,
      fileContent: string,
      startPoint: string,
    ) => {
      await runGit(['worktree', 'add', '-b', branchName, wtPath, startPoint], { cwd: repoDir });
      await fs.mkdir(path.dirname(path.join(wtPath, fileRel)), { recursive: true });
      await fs.writeFile(path.join(wtPath, fileRel), fileContent, 'utf8');
      await runGit(['add', fileRel], { cwd: wtPath });
      await runGit(['commit', '-m', `feat: update ${fileRel}`], { cwd: wtPath });

      await sendCommand('task.dispatch', { taskId, sessionId: `sess-${taskId}`, worktreePath: wtPath, branchName });
      await sendCommand('task.markRunning', { taskId });
      await sendCommand('task.submitHandoff', { taskId, handoffPath: `handoffs/${taskId}.md`, summary: '已实现并自测' });
      await sendCommand('task.verificationCompleted', { taskId, passed: true, exitCode: 0, summary: 'vitest passed' });
      await sendCommand('task.reviewVerdict', { taskId, verdict: 'PASS', summary: '总控验收通过', comments: [] });
      expect((await getSnapshot()).tasks[taskId]?.status).toBe('MERGING');
    };

    const mergeTaskBranchIntoIntegration = async (intBranch: string, taskBranch: string, tag: string) => {
      const tmpIntWt = path.join(baseDir, `int-wt-${tag}`);
      await runGit(['worktree', 'add', tmpIntWt, intBranch], { cwd: repoDir });
      await runGit(['-c', 'user.name=Switchboard', '-c', 'user.email=sb@local', 'merge', '--no-ff', '-m', `merge ${taskBranch}`, taskBranch], { cwd: tmpIntWt });
      await runGit(['worktree', 'remove', '--force', tmpIntWt], { cwd: repoDir });
    };

    // Step 2: Import GitHub Issue #77 as new_run + Linear ENG-142 as add_task
    const importGh = await callApi('POST', '/api/projects/p-cp4/issues/import', {
      source: 'github',
      issueNumber: 77,
      mode: 'new_run',
    });
    expect(importGh.status, importGh.text).toBe(200);
    expect(importGh.json.mode).toBe('new_run');
    const run1 = importGh.json.run as { id: string; integrationBranch: string; sourceIssueRef?: { identifier: string } };
    expect(run1.sourceIssueRef?.identifier).toBe('#77');
    await runGit(['branch', run1.integrationBranch, 'main'], { cwd: repoDir });

    const importLin = await callApi('POST', '/api/projects/p-cp4/issues/import', {
      source: 'linear',
      identifier: 'ENG-142',
      mode: 'add_task',
      runId: run1.id,
    });
    expect(importLin.status, importLin.text).toBe(200);
    const task1 = importLin.json.task as { id: string; spec: string; sourceIssueRef?: { identifier: string } };
    expect(task1.sourceIssueRef?.identifier).toBe('ENG-142');
    expect(task1.spec).toContain('ENG-143');
    expect(task1.spec).toContain('注意保留中文日志');
    expect(task1.spec).toContain('Linear 正文');

    await sendCommand('plan.approve', { runId: run1.id });
    const taskWt1 = path.join(worktreeRoot, 'run1', 't1');
    await driveTaskToMerging(task1.id, `task/${task1.id}-a`, taskWt1, 'src/linear-task.txt', 'linear task implemented\n', run1.integrationBranch);
    await mergeTaskBranchIntoIntegration(run1.integrationBranch, `task/${task1.id}-a`, 't1');
    await sendCommand('task.mergeCompleted', { taskId: task1.id, outcome: 'INTEGRATED', conflictFiles: [] });
    expect((await getSnapshot()).runs[run1.id]?.status).toBe('READY_FOR_FINAL_REVIEW');

    // Step 3: POST /pr -> real git push to bare origin + PR body via stdin + PR_OPEN
    prViewQueue.push(openPrPayload('CHECKS_PENDING'));
    const prRes1 = await callApi('POST', `/api/runs/${run1.id}/pr`, {});
    expect(prRes1.status, prRes1.text).toBe(200);
    expect(prRes1.json.action).toBe('created');
    expect(prRes1.json.prNumber).toBe(42);
    const prRes1Run = prRes1.json.run as { status: string; prStatus: string };
    expect(prRes1Run.status).toBe('PR_OPEN');
    expect(prRes1Run.prStatus).toBe('CHECKS_PENDING');
    expect((prRes1.json.snapshot as { prStatus: string }).prStatus).toBe('CHECKS_PENDING');

    const localIntSha1 = (await runGit(['rev-parse', run1.integrationBranch], { cwd: repoDir })).stdout.trim();
    const remoteIntSha1 = (await runGit(['--git-dir', bareDir, 'rev-parse', `refs/heads/${run1.integrationBranch}`], { cwd: baseDir })).stdout.trim();
    expect(remoteIntSha1).toBe(localIntSha1);

    const createCalls1 = ghCalls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'create');
    expect(createCalls1).toHaveLength(1);
    expect(createCalls1[0]!.args).toEqual(expect.arrayContaining(['--body-file', '-']));
    expect(createCalls1[0]!.input).toContain('Closes #77');
    expect(createCalls1[0]!.input).toContain('Linear: ENG-142');
    expect(createCalls1[0]!.input).toContain('Linear 导入：回写与状态同步');
    expect(createCalls1[0]!.args.join('\n')).not.toContain('Closes #77');

    const writebackCountAfterOpen = linearCalls.filter((c) => c.query.includes('attachmentLinkURL')).length;
    expect(writebackCountAfterOpen).toBeGreaterThanOrEqual(1);

    // Step 4: PR_OPEN polling CHECKS_FAILING -> rework card -> second PR edit -> CHECKS_PASSING -> MERGED -> DONE + cleanup
    prViewQueue.push(openPrPayload('CHECKS_FAILING'));
    const statusFail = await callApi('GET', `/api/runs/${run1.id}/pr-status?refresh=1`);
    expect(statusFail.status).toBe(200);
    expect((statusFail.json.pr as { prStatus: string }).prStatus).toBe('CHECKS_FAILING');
    expect((await getSnapshot()).runs[run1.id]?.prStatus).toBe('CHECKS_FAILING');

    const importRework = await callApi('POST', '/api/projects/p-cp4/issues/import', {
      source: 'github',
      issueNumber: 79,
      mode: 'add_task',
      runId: run1.id,
    });
    expect(importRework.status, importRework.text).toBe(200);
    const reworkTask = importRework.json.task as { id: string; sourceIssueRef?: { identifier: string } };
    expect(reworkTask.sourceIssueRef?.identifier).toBe('#79');
    await sendCommand('plan.approve', { runId: run1.id });
    expect((await getSnapshot()).runs[run1.id]?.status).toBe('PR_OPEN');

    const taskWtRework = path.join(worktreeRoot, 'run1', 'rework');
    await driveTaskToMerging(reworkTask.id, `task/${reworkTask.id}-fix`, taskWtRework, 'src/ci-fix.txt', 'CI fix applied\n', run1.integrationBranch);
    await mergeTaskBranchIntoIntegration(run1.integrationBranch, `task/${reworkTask.id}-fix`, 'rework');
    await sendCommand('task.mergeCompleted', { taskId: reworkTask.id, outcome: 'INTEGRATED', conflictFiles: [] });
    expect((await getSnapshot()).runs[run1.id]?.status).toBe('PR_OPEN');

    prViewQueue.push(openPrPayload('CHECKS_PASSING'));
    const prRes2 = await callApi('POST', `/api/runs/${run1.id}/pr`, {});
    expect(prRes2.status, prRes2.text).toBe(200);
    expect(prRes2.json.action).toBe('updated');
    expect(ghCalls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'create')).toHaveLength(1);
    const editCalls = ghCalls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'edit');
    expect(editCalls).toHaveLength(1);
    expect(editCalls[0]!.args).toEqual(expect.arrayContaining(['pr', 'edit', '42', '--body-file', '-']));
    expect(editCalls[0]!.input).toContain('GitHub Issue #79 标题');
    expect((prRes2.json.snapshot as { prStatus: string }).prStatus).toBe('CHECKS_PASSING');

    const localIntSha2 = (await runGit(['rev-parse', run1.integrationBranch], { cwd: repoDir })).stdout.trim();
    const remoteIntSha2 = (await runGit(['--git-dir', bareDir, 'rev-parse', `refs/heads/${run1.integrationBranch}`], { cwd: baseDir })).stdout.trim();
    expect(localIntSha2).not.toBe(localIntSha1);
    expect(remoteIntSha2).toBe(localIntSha2);

    prViewQueue.push(openPrPayload('MERGED', 'MERGED'));
    const statusMerged = await callApi('GET', `/api/runs/${run1.id}/pr-status?refresh=1`);
    expect(statusMerged.status).toBe(200);
    expect((statusMerged.json.pr as { prStatus: string }).prStatus).toBe('MERGED');
    expect((await getSnapshot()).runs[run1.id]?.status).toBe('DONE');

    // CLEANUP_WORKTREES outbox -> runtime removes real task worktrees
    await waitFor(async () => !(await pathExists(taskWt1)) && !(await pathExists(taskWtRework)), 20_000, 'CLEANUP_WORKTREES removed task worktrees');
    // Merged Linear writeback (attachmentLinkURL + commentCreate for lin-uuid-142)
    await waitFor(() =>
      linearCalls.some((c) => c.query.includes('attachmentLinkURL') && c.variables.issueId === 'lin-uuid-142') &&
      linearCalls.some((c) => c.query.includes('commentCreate') && JSON.stringify(c.variables).includes('已合并')),
      10_000,
      'Linear merged writeback',
    );

    // Step 5: Second Run -> merge-local (squash) into main + DONE + cleanup + MAIN_WORKTREE_DIRTY 409
    const importGh2 = await callApi('POST', '/api/projects/p-cp4/issues/import', {
      source: 'github',
      issueNumber: 78,
      mode: 'new_run',
    });
    expect(importGh2.status, importGh2.text).toBe(200);
    const run2 = importGh2.json.run as { id: string; integrationBranch: string };
    await runGit(['branch', run2.integrationBranch, 'main'], { cwd: repoDir });

    const draftRes = await sendCommand('task.createDraft', {
      runId: run2.id,
      tasks: [{ id: 'task-run2-sq', title: '本地终审压缩合并任务', spec: 'squash 验证', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
    });
    expect(draftRes.ok).toBe(true);
    await sendCommand('plan.approve', { runId: run2.id });
    const taskWt2 = path.join(worktreeRoot, 'run2', 'sq-task');
    await driveTaskToMerging('task-run2-sq', 'task/run2-sq-branch', taskWt2, 'src/squash.txt', 'squash content line 1\n', run2.integrationBranch);
    // Extra commit so task branch itself has multiple commits
    await fs.appendFile(path.join(taskWt2, 'src/squash.txt'), 'squash content line 2\n', 'utf8');
    await runGit(['add', 'src/squash.txt'], { cwd: taskWt2 });
    await runGit(['commit', '-m', 'feat: second commit on task branch'], { cwd: taskWt2 });

    await mergeTaskBranchIntoIntegration(run2.integrationBranch, 'task/run2-sq-branch', 'run2');
    await sendCommand('task.mergeCompleted', { taskId: 'task-run2-sq', outcome: 'INTEGRATED', conflictFiles: [] });
    expect((await getSnapshot()).runs[run2.id]?.status).toBe('READY_FOR_FINAL_REVIEW');

    const mainBeforeLocal = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    await fs.writeFile(path.join(repoDir, 'README.md'), '# 未提交的本地修改，绝不能被覆盖\n', 'utf8');
    const dirtyRes = await callApi('POST', `/api/runs/${run2.id}/merge-local`, { strategy: 'squash' });
    expect(dirtyRes.status).toBe(409);
    expect(dirtyRes.json.code).toBe('MAIN_WORKTREE_DIRTY');
    expect(dirtyRes.text).not.toContain(LINEAR_KEY);
    expect((await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim()).toBe(mainBeforeLocal);
    await runGit(['checkout', '--', 'README.md'], { cwd: repoDir });

    const mergeLocalRes = await callApi('POST', `/api/runs/${run2.id}/merge-local`, { strategy: 'squash' });
    expect(mergeLocalRes.status, mergeLocalRes.text).toBe(200);
    expect(mergeLocalRes.json.strategy).toBe('squash');
    expect((mergeLocalRes.json.run as { status: string }).status).toBe('DONE');
    expect(mergeLocalRes.text).not.toContain(LINEAR_KEY);

    const newMainSha = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    expect(newMainSha).not.toBe(mainBeforeLocal);
    expect(newMainSha).toBe(mergeLocalRes.json.commitSha);
    const mainParents = (await runGit(['rev-list', '--parents', '-n', '1', 'main'], { cwd: repoDir })).stdout.trim().split(/\s+/u);
    expect(mainParents).toHaveLength(2);
    expect(mainParents[1]).toBe(mainBeforeLocal);
    expect(await fs.readFile(path.join(repoDir, 'src/squash.txt'), 'utf8')).toContain('squash content line 2');
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');

    try {
      await waitFor(async () => !(await pathExists(taskWt2)), 20_000, 'CLEANUP_WORKTREES removed run2 task worktree');
    } catch (err) {
      const unfinished = server.sink.listOutbox().filter((r) => r.status !== 'COMPLETED').map((r) => ({ type: r.effectType, status: r.status }));
      throw new Error(`${(err as Error).message}; unfinished outbox=${JSON.stringify(unfinished)}`);
    }

    // Final credential zero-leak audit on disk (SQLite + DPAPI file + secret dir files)
    await server.close();
    server = null;
    const secretRaw = await fs.readFile(secretFile, 'utf8');
    expect(secretRaw).not.toContain(LINEAR_KEY);
    const dbBuf = await fs.readFile(dbPath);
    expect(dbBuf.includes(Buffer.from(LINEAR_KEY, 'utf8'))).toBe(false);
    const dbWalPath = `${dbPath}-wal`;
    if (await pathExists(dbWalPath)) {
      const walBuf = await fs.readFile(dbWalPath);
      expect(walBuf.includes(Buffer.from(LINEAR_KEY, 'utf8'))).toBe(false);
    }
    expect(await pathExists(path.dirname(secretFile))).toBe(true);
  });
});
