import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from '../git/git-exec.js';
import { createSwitchboardServer, type SwitchboardServerInstance } from '../server/index.js';
import { EventSink, OutboxRunner } from '../storage/index.js';

async function waitFor<T>(
  predicate: () => T | undefined | null | false,
  timeoutMs = 25_000,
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
  await fs.writeFile(path.join(dir, 'shared.txt'), 'header\nbase-line\nfooter\n', 'utf8');
  await runGit(['add', '.'], { cwd: dir });
  await runGit(['commit', '-m', 'initial commit'], { cwd: dir });
}

/**
 * Controllable ACP test agent script speaking ACP NDJSON on stdio and invoking real
 * Switchboard /mcp HTTP JSON-RPC endpoints using the injected session Bearer token.
 */
const CP2_FAKE_ACP_SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const mode = process.env.CP2_AGENT_MODE || 'conflict-e2e';
const logFile = process.env.CP2_AGENT_LOG || '';

let inputBuf = '';
let sessionCounter = 0;
let permReqId = 500;
const sessions = new Map();

function appendLog(entry) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify({ ...entry, ts: Date.now() }) + '\n', 'utf8');
  } catch {
    // ignore
  }
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function sendText(sessionId, text) {
  sendJson({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

async function callMcpTool(session, toolName, args) {
  const mcp = session.mcp;
  if (!mcp || !mcp.url) throw new Error('Missing MCP server config');
  const headers = { 'Content-Type': 'application/json' };
  for (const h of mcp.headers || []) {
    headers[h.name] = h.value;
  }
  const res = await fetch(mcp.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  const json = await res.json();
  return json;
}

function extractPromptText(params) {
  if (typeof params.prompt === 'string') return params.prompt;
  if (Array.isArray(params.prompt)) {
    return params.prompt.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n');
  }
  return '';
}

process.stdin.on('data', (chunk) => {
  inputBuf += chunk.toString('utf8');
  let idx;
  while ((idx = inputBuf.indexOf('\n')) !== -1) {
    const line = inputBuf.slice(0, idx).replace(/\r$/, '').trim();
    inputBuf = inputBuf.slice(idx + 1);
    if (!line) continue;
    try {
      void handleMessage(JSON.parse(line));
    } catch {
      // ignore
    }
  }
});

async function handleMessage(msg) {
  if (!msg.method) return;

  if (msg.method === 'initialize') {
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
        agentInfo: { name: 'cp2-fake-acp', version: '1.0.0' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    const sessionId = 'cp2-sess-' + (++sessionCounter);
    const params = msg.params || {};
    const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    sessions.set(sessionId, {
      sessionId,
      cwd: params.cwd || process.cwd(),
      mcp: mcpServers[0] || null,
    });
    sendJson({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId },
    });
    return;
  }

  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') {
    sendJson({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    return;
  }

  if (msg.method === 'session/prompt') {
    const params = msg.params || {};
    const session = sessions.get(params.sessionId);
    const text = extractPromptText(params);
    if (!session) {
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Coordinator auto-review / escalation / final-review turns
    if (text.includes('[自动唤醒总控审查验收]')) {
      const m = /taskId=([^\s)]+)/.exec(text);
      const taskId = m ? m[1] : '';
      appendLog({ role: 'COORDINATOR', action: 'review', taskId });
      await callMcpTool(session, 'review_submit_verdict', {
        taskId,
        verdict: 'PASS',
        summary: '总控自动复审通过 ' + taskId,
        comments: [],
      });
      sendText(session.sessionId, '已通过审查 ' + taskId);
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('[熔断暂停通知]') || text.includes('[最终检查点汇报提示]')) {
      appendLog({ role: 'COORDINATOR', action: 'notify', snippet: text.slice(0, 80) });
      sendText(session.sessionId, '已收到系统通知并汇总给用户。');
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'conflict-e2e') {
      if (text.includes('[自动隔离解冲任务]')) {
        const m = /taskId=([^\s)]+)/.exec(text);
        const taskId = m ? m[1] : '';
        const sharedPath = path.join(session.cwd, 'shared.txt');
        const raw = fs.readFileSync(sharedPath, 'utf8');
        const hasMarkers = raw.includes('<<<<<<<') && raw.includes('>>>>>>>');
        appendLog({ role: 'CONFLICT_RESOLVER', taskId, cwd: session.cwd, hasMarkers });
        // Resolve conflict keeping both T1 and T2 changes
        fs.writeFileSync(sharedPath, 'header\nmerged-T1-and-T2\nfooter\n', 'utf8');
        execFileSync('git', ['add', 'shared.txt'], { cwd: session.cwd, windowsHide: true });
        execFileSync(
          'git',
          ['-c', 'user.name=Resolver', '-c', 'user.email=resolver@local', 'commit', '-m', 'chore: resolve conflict'],
          { cwd: session.cwd, windowsHide: true },
        );
        await callMcpTool(session, 'task_submit_handoff', {
          summary: '冲突已解决并提交合并结果',
          content: '## 解冲完成\n已合并 T1 与 T2 对 shared.txt 的改动。',
        });
        sendText(session.sessionId, '解冲完成并已提交交接单');
        sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }

      // Parallel workers t1 / t2 edit the exact same line of shared.txt
      const m = /taskId=([^\s)]+)/.exec(text);
      const taskId = m ? m[1] : '';
      const sharedPath = path.join(session.cwd, 'shared.txt');
      if (taskId === 't2') {
        // Slight delay so t1 integrates first and t2 deterministically hits a real Git conflict
        await new Promise((r) => setTimeout(r, 350));
      }
      const lineValue = taskId === 't1' ? 'change-from-T1' : 'change-from-T2';
      fs.writeFileSync(sharedPath, 'header\n' + lineValue + '\nfooter\n', 'utf8');
      appendLog({ role: 'WORKER', taskId, cwd: session.cwd, lineValue });
      await callMcpTool(session, 'task_submit_handoff', {
        summary: '完成 ' + taskId + ' 修改',
        content: '## ' + taskId + '\n修改 shared.txt 为 ' + lineValue,
      });
      sendText(session.sessionId, '完成 ' + taskId);
      sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'silent-watchdog') {
      const m = /taskId=([^\s)]+)/.exec(text);
      const taskId = m ? m[1] : '';
      appendLog({ role: 'WORKER', mode, taskId, cwd: session.cwd });
      if (taskId === 't-appr') {
        // Trigger REQUIRE_APPROVAL so task enters AWAITING_APPROVAL, then stay silent
        sendJson({
          jsonrpc: '2.0',
          id: ++permReqId,
          method: 'session/request_permission',
          params: {
            sessionId: session.sessionId,
            toolCall: {
              title: 'shell.exec',
              kind: 'execute',
              rawInput: { command: 'git push origin task/t-appr' },
            },
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ],
          },
        });
        return; // Keep prompt open while awaiting approval
      }
      // t-silent: stay completely silent without replying or emitting updates
      return;
    }

    if (mode === 'crash-recovery') {
      const m = /taskId=([^\s),]+)/.exec(text);
      const taskId = m ? m[1] : '';
      const markerPath = path.join(session.cwd, 'partial-work.txt');
      const hadPreviousWork = fs.existsSync(markerPath);
      if (!hadPreviousWork) {
        fs.writeFileSync(markerPath, 'wip-from-attempt-1\n', 'utf8');
      }
      appendLog({
        role: 'WORKER',
        mode,
        taskId,
        cwd: session.cwd,
        hadPreviousWork,
        isRecoveryPrompt: text.includes('[进程崩溃自动恢复]'),
      });
      sendText(session.sessionId, 'simulating crash');
      setTimeout(() => process.exit(1), 40);
      return;
    }

    if (mode === 'hold-running') {
      const m = /taskId=([^\s)]+)/.exec(text);
      const taskId = m ? m[1] : '';
      appendLog({ role: 'WORKER', mode, taskId, cwd: session.cwd });
      sendText(session.sessionId, 'worker running and holding');
      return; // stay alive until killed by quiesce / pause
    }

    sendText(session.sessionId, 'echo: ' + text.slice(0, 60));
    sendJson({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
}
`;

async function writeFakeAgentScript(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'cp2-fake-acp.cjs');
  await fs.writeFile(scriptPath, CP2_FAKE_ACP_SCRIPT, 'utf8');
  return scriptPath;
}

async function readJsonLines(filePath: string): Promise<Array<Record<string, unknown>>> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe('CP-2 收口端到端验收（TASK-005）：冲突自动隔离解冲 + 原子联动回滚 + 熔断看门狗 + 崩溃幂等恢复', () => {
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

  it('auto-resolves a real Git merge conflict in an isolated worktree and drives VERIFYING -> IN_REVIEW -> MERGING -> INTEGRATED', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-conflict-e2e-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, '解冲闭环仓库');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    const logFile = path.join(tempBase, 'agent.log');
    await initTempGitRepo(repoDir);
    const scriptPath = await writeFakeAgentScript(tempBase);

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: {
            ...process.env,
            CP2_AGENT_MODE: 'conflict-e2e',
            CP2_AGENT_LOG: logFile,
          } as Record<string, string>,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const postCmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await postCmd('project.create', {
      id: 'p-conf',
      name: 'ConflictE2E',
      repoPath: repoDir,
      verifyCommands: ['node -e "process.exit(0)"'],
    });
    await postCmd('run.create', {
      id: 'r-conf',
      projectId: 'p-conf',
      title: 'Parallel Conflict Run',
      mode: 'multi',
      integrationBranch: 'collab/r-conf',
    });
    await postCmd('task.createDraft', {
      runId: 'r-conf',
      tasks: [
        { id: 't1', title: '修改共享行 A', spec: '修改 shared.txt 为 T1', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        { id: 't2', title: '修改共享行 B', spec: '修改 shared.txt 为 T2', role: 'WORKER', dependsOn: [], providerId: 'agy' },
      ],
    });
    await postCmd('plan.approve', { runId: 'r-conf' });

    // Wait for both tasks to integrate and the run to reach READY_FOR_FINAL_REVIEW
    await waitFor(() => {
      const snap = server!.sink.getSnapshot();
      return (
        snap.tasks.t1?.status === 'INTEGRATED' &&
        snap.tasks.t2?.status === 'INTEGRATED' &&
        snap.runs['r-conf']?.status === 'READY_FOR_FINAL_REVIEW'
      );
    }, 45_000);

    const events = server.sink.listEventsSince(0);
    // Verify t2 actually went through CONFLICT_RESOLVING -> VERIFYING -> IN_REVIEW -> MERGING -> INTEGRATED
    const t2Transitions = events
      .filter((e) => e.type === 'task.statusChanged' && e.payload.taskId === 't2')
      .map((e) => (e.type === 'task.statusChanged' ? `${e.payload.fromStatus}->${e.payload.toStatus}` : ''));
    expect(t2Transitions).toContain('MERGING->CONFLICT_RESOLVING');
    expect(t2Transitions).toContain('CONFLICT_RESOLVING->VERIFYING');
    expect(t2Transitions).toContain('VERIFYING->IN_REVIEW');
    expect(t2Transitions).toContain('MERGING->INTEGRATED');

    const snap = server.sink.getSnapshot();
    expect(snap.tasks.t2?.branchName).toMatch(/^conflict\/t2-[0-9a-f]{4}$/u);

    const logs = await readJsonLines(logFile);
    const resolverEntry = logs.find((l) => l.role === 'CONFLICT_RESOLVER' && l.taskId === 't2');
    expect(resolverEntry).toBeDefined();
    expect(resolverEntry?.hasMarkers).toBe(true);

    // Final integration branch carries the merged conflict resolution content
    const finalContent = (
      await runGit(['show', 'collab/r-conf:shared.txt'], { cwd: repoDir })
    ).stdout;
    expect(finalContent).toContain('merged-T1-and-T2');
  }, 40_000);

  it('Review Focus #5: blocks bare rollback while RUNNING, then quiesces ACP + ConPTY terminal, creates PRE_ROLLBACK_BACKUP, resets Git & DAG preserving task branch/worktree, and appends rollback memory marker', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-rollback-e2e-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, '联动回滚仓库');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    await initTempGitRepo(repoDir);
    const scriptPath = await writeFakeAgentScript(tempBase);

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: { ...process.env, CP2_AGENT_MODE: 'hold-running' } as Record<string, string>,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const postCmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await postCmd('project.create', { id: 'p-rf5', name: 'RF5', repoPath: repoDir });
    await postCmd('run.create', {
      id: 'r-rf5',
      projectId: 'p-rf5',
      title: 'Atomic Rollback Run',
      mode: 'multi',
      integrationBranch: 'collab/r-rf5',
    });
    await server.worktreeManager.ensureIntegrationBranch({
      repoPath: repoDir,
      branchName: 'collab/r-rf5',
      baseBranch: 'main',
    });

    // Write pre-existing project memory to confirm rollback does NOT wipe existing memory
    await server.memoryStore.writeMemory({
      projectId: 'p-rf5',
      slug: 'architecture-notes',
      content: '# 既有架构记忆\n不可被回滚抹除。',
    });

    await postCmd('task.createDraft', {
      runId: 'r-rf5',
      tasks: [
        { id: 't1', title: 'Card 1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        { id: 't2', title: 'Card 2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        { id: 't3', title: 'Active Card 3', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
      ],
    });

    // Manually integrate t1 (CP1) and t2 (CP2) before approving t3 so t3 is dispatched and stays RUNNING
    await postCmd('plan.approve', { runId: 'r-rf5', taskIds: ['t1', 't2'] });
    // Wait briefly or create worktrees directly & integrate t1 and t2
    await waitFor(() => server!.sink.getSnapshot().tasks.t1?.status === 'RUNNING');
    await waitFor(() => server!.sink.getSnapshot().tasks.t2?.status === 'RUNNING');

    const t1Wt = server.sink.getSnapshot().tasks.t1!.worktreePath!;
    const t1Branch = server.sink.getSnapshot().tasks.t1!.branchName!;
    const t2Wt = server.sink.getSnapshot().tasks.t2!.worktreePath!;
    const t2Branch = server.sink.getSnapshot().tasks.t2!.branchName!;

    await server.runtime!.stopTaskSession('t1');
    await server.runtime!.stopTaskSession('t2');

    await fs.writeFile(path.join(t1Wt, 'card1.txt'), 'card1 ok\n', 'utf8');
    const m1 = await server.worktreeManager.mergeTaskBranchIntoIntegration({
      repoPath: repoDir,
      projectId: 'p-rf5',
      runId: 'r-rf5',
      taskId: 't1',
      taskTitle: 'Card 1',
      baseBranch: 'main',
      integrationBranch: 'collab/r-rf5',
      taskBranch: t1Branch,
      taskWorktreePath: t1Wt,
      checkpointStore: server.checkpointStore,
    });
    await postCmd('task.submitHandoff', { taskId: 't1', handoffPath: 'handoffs/t1.md' });
    await waitFor(() => server!.sink.getSnapshot().tasks.t1?.status === 'IN_REVIEW');
    await postCmd('task.reviewVerdict', { taskId: 't1', verdict: 'PASS', summary: 'pass t1', comments: [] });
    await waitFor(() => server!.sink.getSnapshot().tasks.t1?.status === 'INTEGRATED');

    const cp1 = Object.values(server.sink.getSnapshot().checkpoints).find((c) => c.seq === 1)!;
    expect(cp1).toBeDefined();

    await fs.writeFile(path.join(t2Wt, 'card2.txt'), 'card2 code preserved\n', 'utf8');
    await postCmd('task.submitHandoff', { taskId: 't2', handoffPath: 'handoffs/t2.md' });
    await waitFor(() => server!.sink.getSnapshot().tasks.t2?.status === 'IN_REVIEW');
    await postCmd('task.reviewVerdict', { taskId: 't2', verdict: 'PASS', summary: 'pass t2', comments: [] });
    await waitFor(() => server!.sink.getSnapshot().tasks.t2?.status === 'INTEGRATED');
    expect(m1.outcome).toBe('INTEGRATED');

    // Approve t3 so it starts a live ACP session + open a real ConPTY terminal bound to t3
    await postCmd('plan.approve', { runId: 'r-rf5', taskIds: ['t3'] });
    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks.t3?.status === 'RUNNING' &&
        Boolean(server!.runtime!.getWorkerSession('t3')?.client.isRunning),
    );
    const t3TermRes = await fetch(`${server.baseUrl}/api/terminals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: 'p-rf5', runId: 'r-rf5', taskId: 't3', cwdScope: 'worktree' }),
    });
    expect(t3TermRes.status).toBe(201);
    const createdTerm = (await t3TermRes.json()) as { terminal: { id: string } };
    expect(server.terminalManager.getSession(createdTerm.terminal.id)).toBeDefined();

    // 1. Bare rollback MUST be rejected with 409 ACTIVE_TASKS_RUNNING
    const rejected = await fetch(`${server.baseUrl}/api/runs/r-rf5/checkpoints/${cp1.id}/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'bare rollback' }),
    });
    expect(rejected.status).toBe(409);
    const rejectedJson = (await rejected.json()) as { code: string; activeTaskIds: string[] };
    expect(rejectedJson.code).toBe('ACTIVE_TASKS_RUNNING');
    expect(rejectedJson.activeTaskIds).toEqual(['t3']);

    // 2. Quiesce rollback succeeds
    const rbRes = await fetch(`${server.baseUrl}/api/runs/r-rf5/checkpoints/${cp1.id}/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ quiesceActive: true, reason: '回滚至 Card 1 水位' }),
    });
    expect(rbRes.status).toBe(200);
    const rbJson = (await rbRes.json()) as {
      ok: boolean;
      targetCommitSha: string;
      revertedTaskIds: string[];
      backupCheckpoint: { kind: string; gitRef: string };
    };
    expect(rbJson.ok).toBe(true);
    expect(rbJson.targetCommitSha).toBe(cp1.commitSha);
    expect(rbJson.backupCheckpoint.kind).toBe('PRE_ROLLBACK_BACKUP');
    expect(rbJson.revertedTaskIds).toEqual(['t2']);

    // Verify ACP session & ConPTY terminal for t3 are both closed
    expect(server.runtime!.getWorkerSession('t3')).toBeUndefined();
    expect(server.terminalManager.getSession(createdTerm.terminal.id)).toBeUndefined();

    // Verify real Git integration branch HEAD reverted to cp1.commitSha
    const headSha = (await runGit(['rev-parse', 'collab/r-rf5'], { cwd: repoDir })).stdout.trim();
    expect(headSha).toBe(cp1.commitSha);

    // Verify DAG states: t1 stays INTEGRATED, t2 reverts to READY while KEEPING branch, worktree, code & handoff!
    const snap = server.sink.getSnapshot();
    expect(snap.tasks.t1?.status).toBe('INTEGRATED');
    expect(snap.tasks.t2?.status).toBe('READY');
    expect(snap.tasks.t2?.branchName).toBe(t2Branch);
    expect(snap.tasks.t2?.worktreePath).toBe(t2Wt);
    expect(snap.tasks.t2?.handoffPath).toBe('handoffs/t2.md');
    expect(await fs.readFile(path.join(t2Wt, 'card2.txt'), 'utf8')).toContain('card2 code preserved');
    expect(snap.tasks.t3?.status).toBe('PAUSED_ESCALATED');

    // Verify rollback Marker appended without erasing existing shared memories
    const marker = await server.memoryStore.read({ projectId: 'p-rf5', slug: 'checkpoint-rollback-log' });
    expect(marker?.content).toContain(cp1.id);
    expect(marker?.content).toContain('回滚至 Card 1 水位');
    const existingMem = await server.memoryStore.read({ projectId: 'p-rf5', slug: 'architecture-notes' });
    expect(existingMem?.content).toContain('不可被回滚抹除');
  }, 45_000);

  it('Review Focus #4: triggers SILENT_TIMEOUT on stalled RUNNING tasks, exempts AWAITING_APPROVAL, and notifies coordinator in an isolated SYSTEM_REVIEW turn', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-watchdog-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, '看门狗测试仓');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    await initTempGitRepo(repoDir);
    const scriptPath = await writeFakeAgentScript(tempBase);

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        silentTimeoutOverrideMs: 250,
        watchdogIntervalMs: 30,
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: { ...process.env, CP2_AGENT_MODE: 'silent-watchdog' } as Record<string, string>,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const postCmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await postCmd('project.create', { id: 'p-wd', name: 'Watchdog', repoPath: repoDir });
    await postCmd('run.create', { id: 'r-wd', projectId: 'p-wd', title: 'Watchdog Run', mode: 'single' });
    await postCmd('task.createDraft', {
      runId: 'r-wd',
      tasks: [
        { id: 't-silent', title: '卡死任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        { id: 't-appr', title: '等待审批任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
      ],
    });
    await postCmd('plan.approve', { runId: 'r-wd' });

    // Wait for t-appr to enter AWAITING_APPROVAL and t-silent to escalate via SILENT_TIMEOUT
    await waitFor(() => server!.sink.getSnapshot().tasks['t-appr']?.status === 'AWAITING_APPROVAL');
    await waitFor(() => server!.sink.getSnapshot().tasks['t-silent']?.status === 'PAUSED_ESCALATED');

    // Wait well past 3x timeout to confirm AWAITING_APPROVAL is NEVER falsely timed out
    await new Promise((r) => setTimeout(r, 450));
    const snap = server.sink.getSnapshot();
    expect(snap.tasks['t-silent']?.escalationReason).toBe('SILENT_TIMEOUT');
    expect(snap.tasks['t-appr']?.status).toBe('AWAITING_APPROVAL');

    // Escalation notification ran in an isolated SYSTEM_REVIEW coordinator turn
    await waitFor(() => {
      const turns = Object.values(server!.sink.getSnapshot().coordinatorTurns ?? {});
      return turns.some(
        (t) =>
          t.runId === 'r-wd' &&
          t.origin === 'SYSTEM_REVIEW' &&
          t.status === 'COMPLETED' &&
          t.userPrompt.includes('熔断暂停通知'),
      );
    });
  }, 30_000);

  it('Review Focus #4: auto-redispatches worker in the SAME worktree on crash #1 and escalates PROCESS_CRASH_LIMIT on crash #2', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-crash-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, '崩溃恢复测试仓');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    const logFile = path.join(tempBase, 'crash.log');
    await initTempGitRepo(repoDir);
    const scriptPath = await writeFakeAgentScript(tempBase);

    server = await createSwitchboardServer({
      dbPath: ':memory:',
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: {
            ...process.env,
            CP2_AGENT_MODE: 'crash-recovery',
            CP2_AGENT_LOG: logFile,
          } as Record<string, string>,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const postCmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await postCmd('project.create', {
      id: 'p-cr',
      name: 'CrashProj',
      repoPath: repoDir,
      maxProcessCrashes: 2,
    });
    await postCmd('run.create', { id: 'r-cr', projectId: 'p-cr', title: 'Crash Run', mode: 'single' });
    await postCmd('task.createDraft', {
      runId: 'r-cr',
      tasks: [{ id: 't-crash', title: '崩溃任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
    });
    await postCmd('plan.approve', { runId: 'r-cr' });

    await waitFor(() => server!.sink.getSnapshot().tasks['t-crash']?.status === 'PAUSED_ESCALATED');
    const snap = server.sink.getSnapshot();
    expect(snap.tasks['t-crash']?.escalationReason).toBe('PROCESS_CRASH_LIMIT');
    expect(snap.tasks['t-crash']?.crashCount).toBe(2);

    const logs = await readJsonLines(logFile);
    const workerRuns = logs.filter((l) => l.role === 'WORKER' && l.taskId === 't-crash');
    expect(workerRuns).toHaveLength(2);
    // Crash #2 recovered in the exact SAME worktree with partial work intact
    expect(workerRuns[1]?.cwd).toBe(workerRuns[0]?.cwd);
    expect(workerRuns[1]?.hadPreviousWork).toBe(true);
    expect(workerRuns[1]?.isRecoveryPrompt).toBe(true);
  }, 30_000);

  it('supports dedicated MCP tools board_pause_task (terminating live session + resumable) & board_update_dependencies, and recovers SQLite IN_FLIGHT outbox idempotently after restart', async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-cp2-mcp-idemp-'));
    tempDirs.push(tempBase);
    const repoDir = path.join(tempBase, 'MCP与幂等测试仓');
    const dbPath = path.join(tempBase, 'switchboard.db');
    const wtRoot = path.join(tempBase, 'wt');
    const memRoot = path.join(tempBase, 'mem');
    const cacheDir = path.join(tempBase, 'cache');
    await initTempGitRepo(repoDir);
    const scriptPath = await writeFakeAgentScript(tempBase);

    server = await createSwitchboardServer({
      dbPath,
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: { ...process.env, CP2_AGENT_MODE: 'hold-running' } as Record<string, string>,
        }),
      },
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.baseUrl,
      'Content-Type': 'application/json',
    };
    const postCmd = (type: string, payload: Record<string, unknown>) =>
      fetch(`${server!.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ type, payload }),
      });

    await postCmd('project.create', { id: 'p-m', name: 'MCP', repoPath: repoDir });
    await postCmd('run.create', { id: 'r-m', projectId: 'p-m', title: 'MCP Run', mode: 'multi' });
    await postCmd('task.createDraft', {
      runId: 'r-m',
      tasks: [
        { id: 't1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        { id: 't2', title: 'T2', spec: '', role: 'WORKER', dependsOn: ['t1'], providerId: 'agy' },
      ],
    });
    await postCmd('plan.approve', { runId: 'r-m' });
    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks.t1?.status === 'RUNNING' &&
        Boolean(server!.runtime!.getWorkerSession('t1')?.client.isRunning),
    );

    const coordToken = server.tokenRegistry.issue({
      projectId: 'p-m',
      runId: 'r-m',
      role: 'COORDINATOR',
    });

    // board_pause_task pauses t1 & stops its live ACP session (STOP_TASK_SESSION outbox)
    const pauseRes = await server.mcpBus.callTool(coordToken, 'board_pause_task', {
      taskId: 't1',
      reason: '总控临时挂起',
    });
    expect(pauseRes.ok).toBe(true);
    expect(server.sink.getSnapshot().tasks.t1?.status).toBe('PAUSED_ESCALATED');
    await waitFor(() => !server!.runtime!.getWorkerSession('t1'));

    // board_update_dependencies rejects cycle t1 -> t2 -> t1
    await expect(
      server.mcpBus.callTool(coordToken, 'board_update_dependencies', {
        taskId: 't1',
        dependsOn: ['t2'],
      }),
    ).rejects.toMatchObject({ code: 'COMMAND_REJECTED' });

    // board_update_dependencies unblocks t2 when removing dependency on t1
    const depRes = await server.mcpBus.callTool(coordToken, 'board_update_dependencies', {
      taskId: 't2',
      dependsOn: [],
    });
    expect(depRes.ok).toBe(true);
    await waitFor(() => server!.sink.getSnapshot().tasks.t2?.status === 'RUNNING');

    // task.resumeEscalated resumes t1 back to RUNNING
    await postCmd('task.resumeEscalated', { taskId: 't1', resetCounters: true });
    await waitFor(
      () =>
        server!.sink.getSnapshot().tasks.t1?.status === 'RUNNING' &&
        Boolean(server!.runtime!.getWorkerSession('t1')?.client.isRunning),
    );

    await server.close();
    server = null;

    // Review Focus #4: Simulate crash with an IN_FLIGHT outbox record left in SQLite and verify idempotent restart
    const crashSink = new EventSink({ dbPath });
    crashSink.commitCommand({
      type: 'task.createDraft',
      payload: {
        runId: 'r-m',
        tasks: [{ id: 't3', title: 'T3 After Crash', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    crashSink.commitCommand({ type: 'plan.approve', payload: { runId: 'r-m', taskIds: ['t3'] } });
    const t3Outbox = crashSink
      .listOutbox('PENDING')
      .find((r) => r.effectType === 'DISPATCH_WORKER' && (r.payload as { taskId: string }).taskId === 't3')!;
    expect(t3Outbox).toBeDefined();
    crashSink.markOutboxProcessingForTest(t3Outbox.id);
    crashSink.close();

    // Restart server on the same SQLite DB -> recoverAndDrain() dispatches t3 once and creates its branch once
    server = await createSwitchboardServer({
      dbPath,
      port: 0,
      worktreeRoot: wtRoot,
      memoryRootDir: memRoot,
      cacheDir,
      enableLeaderboardAutoSync: false,
      runtime: {
        resolveSpawn: () => ({
          command: process.execPath,
          args: [scriptPath],
          env: { ...process.env, CP2_AGENT_MODE: 'hold-running' } as Record<string, string>,
        }),
      },
    });

    await waitFor(() => server!.sink.getSnapshot().tasks.t3?.status === 'RUNNING');
    // Re-running recoverAndDrain() does not double-dispatch or duplicate branches
    const extraDrained = await server.outboxRunner.recoverAndDrain();
    expect(extraDrained).toBe(0);
    const branches = (
      await runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads/task/'], { cwd: repoDir })
    ).stdout
      .split(/\r?\n/u)
      .filter((b) => b.includes('t3'));
    expect(branches).toHaveLength(1);
    const t3Sessions = server.runtime!.listSessions().filter((s) => s.taskId === 't3');
    expect(t3Sessions).toHaveLength(1);
  }, 40_000);
});
