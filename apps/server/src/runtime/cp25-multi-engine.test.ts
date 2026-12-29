import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { AcpNewSessionParams, AcpPromptParams } from '@switchboard/acp-client';
import { AcpClient, FakeAcpServer, isProcessAlive, killProcessTree } from '@switchboard/acp-client';
import {
  AcpNormalizedUpdateSchema,
  type AcpNormalizedUpdate,
  type Project,
  type ServerEvent,
} from '@switchboard/contracts';
import { resolveStdioBridgeScriptPath } from '@switchboard/mcp-bus';
import { runGit } from '../git/git-exec.js';
import {
  createSwitchboardServer,
  probeCustomAcpProvider,
  probeSingleProvider,
  type SwitchboardServerInstance,
} from '../server/index.js';
import { unwrapWindowsCmdShim } from './cmd-unwrap.js';
import {
  AcpCliRuntimeAdapter,
  HeadlessCliRuntimeAdapter,
  createHeadlessStreamParserState,
  parseHeadlessStreamLine,
} from './runtime-adapter.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function extractBearer(mcpServers: AcpNewSessionParams['mcpServers']): string {
  const httpCfg = mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
  if (!httpCfg) throw new Error('Missing switchboard HTTP MCP server config');
  const auth = httpCfg.headers?.find((h) => h.name.toLowerCase() === 'authorization');
  if (!auth?.value.startsWith('Bearer ')) throw new Error('Missing MCP Bearer header');
  return auth.value.slice('Bearer '.length).trim();
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  return body.result;
}

async function initTraeRepo(repoDir: string, originBareDir: string): Promise<void> {
  await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: repoDir });
  await runGit(['config', 'user.email', 'cp25@switchboard.local'], { cwd: repoDir });
  await runGit(['config', 'user.name', 'Switchboard CP25'], { cwd: repoDir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# TRAE Bridge Repo\n', 'utf8');
  await fs.writeFile(
    path.join(repoDir, 'verify.mjs'),
    [
      "import fs from 'node:fs';",
      "const target = 'src/trae-ok.txt';",
      "if (!fs.existsSync(target) || !fs.readFileSync(target, 'utf8').includes('TRAE_DONE')) {",
      "  console.error('VERIFY_FAIL: missing TRAE_DONE');",
      '  process.exit(1);',
      '}',
      "console.log('VERIFY_OK');",
      '',
    ].join('\n'),
    'utf8',
  );
  await runGit(['add', '.'], { cwd: repoDir });
  await runGit(['commit', '-m', 'chore: init trae bridge repo'], { cwd: repoDir });
  await runGit(['init', '--bare', originBareDir], { cwd: path.dirname(originBareDir) });
  await runGit(['remote', 'add', 'origin', originBareDir], { cwd: repoDir });
  await runGit(['push', '-u', 'origin', 'main'], { cwd: repoDir });
}

describe('CP-2.5 multi-engine runtime bridge tests', () => {
  const servers: SwitchboardServerInstance[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.close().catch(() => undefined);
    }
    for (const dir of tempDirs.splice(0)) {
      await fs
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch(() => undefined);
    }
  });

  describe('A. Windows .cmd zero-shell unwrap', () => {
    it('纯单元：标准 npm codebuddy/doubao shim 解包为 node + 入口脚本，异常输入安全回退', () => {
      const cmdDir = path.resolve('/virtual-tools/bin');
      const scriptTarget = path.resolve(cmdDir, 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy');
      const cmdPath = path.join(cmdDir, 'codebuddy.cmd');
      const shimText = [
        '@ECHO off',
        'SETLOCAL',
        'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ') ELSE (',
        '  SET "_prog=node"',
        ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
      ].join('\r\n');

      const exists = (p: string) => p === cmdPath || path.resolve(p) === scriptTarget;
      const unwrapped = unwrapWindowsCmdShim(cmdPath, ['--acp'], {
        platform: 'win32',
        existsSync: exists,
        readFileSync: () => shimText,
      });
      expect(unwrapped.unwrapped).toBe(true);
      expect(unwrapped.command).toBe(process.execPath);
      expect(unwrapped.args).toEqual([scriptTarget, '--acp']);

      expect(unwrapWindowsCmdShim(cmdPath, ['--acp'], { platform: 'linux' }).unwrapped).toBe(false);
      expect(unwrapWindowsCmdShim('workbuddy.exe', ['--acp'], { platform: 'win32' }).unwrapped).toBe(false);
      expect(
        unwrapWindowsCmdShim(cmdPath, [], { platform: 'win32', existsSync: () => false, readFileSync: () => shimText })
          .unwrapped,
      ).toBe(false);

      const unknownVarShim = '"%_prog%" "%CUSTOM_ROOT%\\run.js" %*';
      expect(
        unwrapWindowsCmdShim(cmdPath, [], {
          platform: 'win32',
          existsSync: exists,
          readFileSync: () => unknownVarShim,
        }).unwrapped,
      ).toBe(false);
    });

    it('真实磁盘中文带空格路径 .cmd + spawnSync(shell:false) 不触发 spawn EINVAL', async () => {
      const baseDir = await makeTempDir('sb-cmd-real-');
      const binDir = path.join(baseDir, '中文 工具目录', 'bin');
      const scriptDir = path.join(binDir, 'node_modules', 'doubao-cli');
      await fs.mkdir(scriptDir, { recursive: true });
      const scriptFile = path.join(scriptDir, 'run.cjs');
      await fs.writeFile(
        scriptFile,
        "process.stdout.write('REAL_UNWRAP_OK:' + process.argv.slice(2).join(','));\n",
        'utf8',
      );
      const cmdPath = path.join(binDir, 'doubao.cmd');
      await fs.writeFile(
        cmdPath,
        '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\doubao-cli\\run.cjs" %*\r\n',
        'utf8',
      );

      const unwrapped = unwrapWindowsCmdShim(cmdPath, ['acp', 'serve']);
      expect(unwrapped.unwrapped).toBe(true);
      expect(unwrapped.command).toBe(process.execPath);
      expect(unwrapped.args[0]).toBe(scriptFile);

      const spawned = spawnSync(unwrapped.command, unwrapped.args, { shell: false, encoding: 'utf8' });
      expect(spawned.error).toBeUndefined();
      expect(spawned.status).toBe(0);
      expect(spawned.stdout).toContain('REAL_UNWRAP_OK:acp,serve');
    });
  });

  describe('B. switchboard-mcp-bridge real subprocess E2E against HTTP /mcp', () => {
    it('真实子进程仅经 env 获取 Token 调通 initialize/tools-list/memory_list，且输出零 Token 泄漏', async () => {
      const baseDir = await makeTempDir('sb-bridge-sub-');
      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
        providerProber: async () => [],
      });
      servers.push(server);

      const headers = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const cmdRes = await fetch(`${server.baseUrl}/api/commands`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          type: 'project.create',
          payload: {
            id: 'proj-bridge',
            name: '桥接总线测试',
            repoPath: baseDir,
            defaultBaseBranch: 'main',
            coordinatorProvider: 'agy',
            availableProviders: ['agy'],
            verifyCommands: [],
            permissionMode: 'GRADED',
          },
        }),
      });
      expect(cmdRes.status).toBe(200);

      const runId = 'run-bridge';
      const token = server.tokenRegistry.issue({
        projectId: 'proj-bridge',
        runId,
        taskId: 'task-bridge-1',
        role: 'WORKER',
      });
      const scriptPath = resolveStdioBridgeScriptPath();
      expect(fsSync.existsSync(scriptPath)).toBe(true);

      const mcpUrl = `${server.baseUrl}/mcp`;
      const bridgeArgs = [scriptPath, '--url', mcpUrl];
      expect(JSON.stringify(bridgeArgs)).not.toContain(token);

      const child = spawn(process.execPath, bridgeArgs, {
        env: {
          ...process.env,
          SWITCHBOARD_MCP_TOKEN: token,
          SWITCHBOARD_MCP_URL: mcpUrl,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });

      let stdoutRaw = '';
      let stderrRaw = '';
      const parsedMessages: Array<Record<string, unknown>> = [];
      const waiters: Array<() => void> = [];
      const notify = () => {
        while (waiters.length > 0) waiters.shift()!();
      };

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          parsedMessages.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // non-JSON lines would also be surfaced via token-leak assertion
        }
        notify();
      });
      child.stdout.on('data', (chunk: Buffer | string) => {
        stdoutRaw += chunk.toString();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrRaw += chunk;
      });

      const send = (msg: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      };
      const waitForResponse = async (id: number) => {
        await waitFor(() => parsedMessages.some((m) => m.id === id), 10_000, `bridge response id=${id}`);
        return parsedMessages.find((m) => m.id === id)!;
      };

      try {
        send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'cp25-subprocess-test', version: '1.0.0' },
          },
        });
        const initResp = (await waitForResponse(1)) as { result?: { protocolVersion?: string } };
        expect(initResp.result?.protocolVersion).toBeTruthy();

        const countBeforeNotif = parsedMessages.length;
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        await new Promise((r) => setTimeout(r, 250));
        expect(parsedMessages.length).toBe(countBeforeNotif);

        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        const listResp = (await waitForResponse(2)) as { result?: { tools?: Array<{ name: string }> } };
        const toolNames = (listResp.result?.tools ?? []).map((t) => t.name);
        expect(toolNames).toContain('task_report_progress');
        expect(toolNames).toContain('task_submit_handoff');
        expect(toolNames).toContain('memory_list');

        send({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'memory_list', arguments: {} },
        });
        const callResp = (await waitForResponse(3)) as { result?: { isError?: boolean } };
        expect(callResp.result?.isError ?? false).toBe(false);

        expect(stdoutRaw).not.toContain(token);
        expect(stderrRaw).not.toContain(token);
        expect(stdoutRaw).not.toContain(server.token);
        expect(stderrRaw).not.toContain(server.token);
      } finally {
        rl.close();
        child.stdin.end();
        if (child.pid) await killProcessTree(child.pid);
      }
    });
  });

  describe('C. doubao stdio MCP fallback in AcpSessionRuntime', () => {
    it('initialize 返回 mcpCapabilities:{} 时 doubao 自动注入 stdio switchboard-mcp-bridge（Token 仅走 env）', async () => {
      const baseDir = await makeTempDir('sb-doubao-mcp-');
      await runGit(['init', '-b', 'main'], { cwd: baseDir });
      await runGit(['config', 'user.email', 'cp25@switchboard.local'], { cwd: baseDir });
      await runGit(['config', 'user.name', 'Switchboard CP25'], { cwd: baseDir });
      await fs.writeFile(path.join(baseDir, 'README.md'), '# doubao mcp test\n', 'utf8');
      await runGit(['add', '.'], { cwd: baseDir });
      await runGit(['commit', '-m', 'chore: init doubao mcp test repo'], { cwd: baseDir });
      const capturedServers: Array<{ mcpServers: AcpNewSessionParams['mcpServers'] }> = [];

      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
        providerProber: async () => [
          {
            providerId: 'doubao',
            available: true,
            version: '2.42.1',
            acpSupported: true,
            runtimeKind: 'acp-cli',
            supportsCoordinator: true,
            checkedAt: new Date().toISOString(),
          },
        ],
        runtime: {
          resolveSpawn: () => {
            const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 30 });
            return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
          },
          clientFactory: (opts) => {
            const client = new AcpClient(opts);
            const origInit = client.initialize.bind(client);
            const origNewSession = client.newSession.bind(client);
            client.initialize = async () => {
              const res = await origInit();
              return {
                ...res,
                agentCapabilities: {
                  ...(res.agentCapabilities ?? {}),
                  mcpCapabilities: {},
                },
              };
            };
            client.newSession = async (params: AcpNewSessionParams) => {
              capturedServers.push({ mcpServers: params.mcpServers });
              return origNewSession(params);
            };
            return client;
          },
        },
      });
      servers.push(server);

      const headers = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}/api/commands`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ type, payload }),
        });
        expect(res.status).toBe(200);
        return res.json();
      };

      await sendCommand('project.create', {
        id: 'proj-db',
        name: '豆包 stdio MCP 项目',
        repoPath: baseDir,
        defaultBaseBranch: 'main',
        coordinatorProvider: 'agy',
        availableProviders: ['doubao', 'agy'],
        autoApprovePlan: false,
        verifyCommands: [],
        permissionMode: 'GRADED',
      });
      await sendCommand('run.create', {
        id: 'run-db',
        projectId: 'proj-db',
        title: '豆包 stdio MCP 测试',
        goal: '验证 doubao stdio MCP 回退',
        mode: 'multi',
      });
      await sendCommand('task.createDraft', {
        runId: 'run-db',
        tasks: [
          {
            id: 'task-db-1',
            title: '豆包 worker 任务',
            spec: '测试 stdio MCP 桥接配置注入',
            role: 'WORKER',
            dependsOn: [],
            providerId: 'doubao',
          },
        ],
      });
      await sendCommand('plan.approve', { runId: 'run-db' });

      await waitFor(() => capturedServers.length >= 1, 15_000, 'doubao worker newSession');
      const doubaoSession = capturedServers[0]!;
      const switchboardServers = doubaoSession.mcpServers.filter((m) => m.name === 'switchboard');
      expect(switchboardServers).toHaveLength(1);
      const srv = switchboardServers[0]!;
      expect(srv.type).not.toBe('http');
      expect('command' in srv ? srv.command : undefined).toBe(process.execPath);

      const srvArgs = 'args' in srv && Array.isArray(srv.args) ? srv.args : [];
      expect(srvArgs).toHaveLength(1);
      expect(String(srvArgs[0])).toMatch(/stdio-bridge\.(js|ts)$/u);

      const envList = 'env' in srv && Array.isArray(srv.env) ? srv.env : [];
      const envToken = envList.find((e) => e.name === 'SWITCHBOARD_MCP_TOKEN')?.value;
      const envUrl = envList.find((e) => e.name === 'SWITCHBOARD_MCP_URL')?.value;
      expect(envToken).toBeTruthy();
      expect(envUrl).toBe(`${server.baseUrl}/mcp`);
      expect(JSON.stringify(srvArgs)).not.toContain(envToken!);

      const legacyHttp = AcpCliRuntimeAdapter.buildMcpServers(
        'agy',
        { agentCapabilities: { mcpCapabilities: {} } },
        `${server.baseUrl}/mcp`,
        'token-abc',
      );
      expect(legacyHttp[0]).toMatchObject({ type: 'http', url: `${server.baseUrl}/mcp` });
    });
  });

  describe('D. HeadlessCliRuntimeAdapter NDJSON & process tree cleanup', () => {
    it('parseHeadlessStreamLine 解析多格式 NDJSON 且全部符合 AcpNormalizedUpdateSchema', () => {
      const lines = [
        JSON.stringify({
          type: 'assistant',
          session_id: 'sess-h1',
          message: { content: [{ type: 'thinking', thinking: '思考中' }, { type: 'text', text: '输出片段' }] },
        }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.ts' } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } }),
        JSON.stringify({ type: 'tool_result', tool_use_id: 'tu-1', is_error: true, content: 'boom' }),
        JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '流式思考' } }),
        JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: '模型超时' }),
        JSON.stringify({ type: 'done' }),
        JSON.stringify({ type: 'error', message: '崩溃', code: 500 }),
      ];
      const updates: AcpNormalizedUpdate[] = [];
      for (const line of lines) {
        const parsed = parseHeadlessStreamLine(line, 'fallback-session');
        for (const u of parsed) {
          expect(AcpNormalizedUpdateSchema.safeParse(u).success).toBe(true);
          updates.push(u);
        }
      }
      expect(parseHeadlessStreamLine('非 JSON 输出', 's')).toEqual([]);
      expect(parseHeadlessStreamLine('{broken json', 's')).toEqual([]);
      const kinds = updates.map((u) => u.kind);
      expect(kinds).toContain('thinking');
      expect(kinds).toContain('assistant_delta');
      expect(kinds).toContain('tool_started');
      expect(kinds.filter((k) => k === 'tool_completed')).toHaveLength(2);
      expect(kinds.filter((k) => k === 'turn_completed').length).toBeGreaterThanOrEqual(2);
      expect(kinds).toContain('error');
    });

    it('真实子进程输出 NDJSON 后 disposeSession 通过进程树清理同时终止孙进程', async () => {
      const baseDir = await makeTempDir('sb-headless-tree-');
      const scriptPath = path.join(baseDir, 'fake-headless.mjs');
      const pidFile = path.join(baseDir, 'grandchild.pid');
      await fs.writeFile(
        scriptPath,
        [
          "import { spawn } from 'node:child_process';",
          "import fs from 'node:fs';",
          'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          'grand.unref();',
          'fs.writeFileSync(process.env.PID_FILE, String(grand.pid), "utf8");',
          'process.stdout.write(JSON.stringify({ type: "thinking", text: "分析需求" }) + "\\n");',
          'process.stdout.write(JSON.stringify({ type: "text", text: "开始实现" }) + "\\n");',
          'process.stdout.write(JSON.stringify({ type: "result", stop_reason: "tool_use" }) + "\\n");',
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
        'utf8',
      );

      const updates: AcpNormalizedUpdate[] = [];
      const adapter = new HeadlessCliRuntimeAdapter({
        commandForProvider: () => process.execPath,
        argsBuilder: () => [scriptPath],
        extraEnv: { PID_FILE: pidFile },
        onUpdate: (u) => updates.push(u),
      });

      let childPid: number | undefined;
      let grandPid: number | undefined;
      const stubProject = { id: 'proj-h', repoPath: baseDir } as unknown as Project;

      try {
        const handle = await adapter.startTaskSession({
          role: 'WORKER',
          providerId: 'workbuddy',
          project: stubProject,
          runId: 'run-h',
          cwd: baseDir,
          mcpToken: 'unused-headless-token',
        });
        childPid = handle.pid;
        expect(childPid).toBeTypeOf('number');
        await waitFor(
          () => updates.length >= 3 && fsSync.existsSync(pidFile),
          10_000,
          'headless NDJSON output & grandchild pid file',
        );
        grandPid = Number.parseInt(fsSync.readFileSync(pidFile, 'utf8').trim(), 10);
        expect(Number.isInteger(grandPid) && grandPid > 0).toBe(true);
        expect(isProcessAlive(childPid!)).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(true);

        await adapter.disposeSession(handle);
        await waitFor(
          () => !isProcessAlive(childPid!) && !isProcessAlive(grandPid!),
          10_000,
          'entire headless process tree terminated',
        );
      } finally {
        if (childPid) await killProcessTree(childPid);
        if (grandPid) await killProcessTree(grandPid);
      }
    });
  });

  describe('E. TRAE client-bridge full end-to-end loop', () => {
    it('TRAE 建卡派单→桥接等待免静默超时→鉴权拦截→认领/进度/代码提交/交接→自动验收合并集成', async () => {
      const baseDir = await makeTempDir('sb-trae-e2e-');
      const repoDir = path.join(baseDir, 'TRAE 中文测试仓库');
      const originDir = path.join(baseDir, 'origin-bare.git');
      await fs.mkdir(repoDir, { recursive: true });
      await initTraeRepo(repoDir, originDir);

      let coordToken = '';
      let reviewWakeups = 0;
      let rpcId = 1000;
      const backgroundErrors: string[] = [];
      const seenStatuses = new Set<string>();

      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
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
          {
            providerId: 'trae',
            available: true,
            version: 'desktop-bridge',
            acpSupported: false,
            runtimeKind: 'client-bridge',
            supportsCoordinator: false,
            checkedAt: new Date().toISOString(),
          },
        ],
        runtime: {
          silentTimeoutOverrideMs: 200,
          watchdogIntervalMs: 50,
          resolveSpawn: () => {
            const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 20 });
            return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
          },
          clientFactory: (opts) => {
            const client = new AcpClient(opts);
            const origNewSession = client.newSession.bind(client);
            const origPrompt = client.prompt.bind(client);
            let isCoordinator = false;

            client.newSession = async (params: AcpNewSessionParams) => {
              const httpServer = params.mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
              if (httpServer) {
                isCoordinator = true;
                coordToken = extractBearer(params.mcpServers);
              }
              return origNewSession(params);
            };

            client.prompt = async (params: AcpPromptParams) => {
              const res = await origPrompt(params);
              const content =
                typeof params.content === 'string'
                  ? params.content
                  : params.content.map((b) => b.text).join('');
              try {
                if (isCoordinator && content.includes('请创建一张 TRAE 任务卡')) {
                  const created = await callMcpTool(server!.baseUrl, coordToken, ++rpcId, 'board_create_tasks', {
                    tasks: [
                      {
                        id: 'task-trae-1',
                        title: 'TRAE 桥接实现模块',
                        spec: '在 src/trae-ok.txt 写入 TRAE_DONE',
                        providerId: 'trae',
                        routingReason: '验证 TRAE 桌面端桥接闭环',
                        dependsOn: [],
                      },
                    ],
                  });
                  expect(created.isError ?? false).toBe(false);
                }
                if (
                  isCoordinator &&
                  content.includes('[自动唤醒总控审查验收]') &&
                  content.includes('taskId=task-trae-1')
                ) {
                  reviewWakeups += 1;
                  const verdict = await callMcpTool(
                    server!.baseUrl,
                    coordToken,
                    ++rpcId,
                    'review_submit_verdict',
                    {
                      taskId: 'task-trae-1',
                      verdict: 'PASS',
                      summary: 'TRAE 桥接实现验收通过',
                    },
                  );
                  expect(verdict.isError ?? false).toBe(false);
                }
              } catch (err) {
                backgroundErrors.push(err instanceof Error ? err.message : String(err));
              }
              return res;
            };
            return client;
          },
        },
      });
      servers.push(server);

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}/api/commands`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ type, payload }),
        });
        expect(res.status).toBe(200);
        return res.json();
      };

      // Observe WS stream events
      const streamTexts: string[] = [];
      const wsClient = new WebSocket(`${server.wsUrl}?token=${encodeURIComponent(server.token)}`);
      wsClient.on('message', (data: Buffer | string) => {
        try {
          const frame = JSON.parse(data.toString()) as { kind?: string; event?: ServerEvent };
          if (frame.kind === 'event' && frame.event?.type === 'agent.streamUpdate') {
            const update = (frame.event.payload as { update?: { text?: string } }).update;
            if (update?.text) streamTexts.push(update.text);
          }
        } catch {
          // ignore malformed frames
        }
      });
      await new Promise<void>((resolve, reject) => {
        wsClient.once('open', () => resolve());
        wsClient.once('error', reject);
      });

      try {
        await sendCommand('project.create', {
          id: 'proj-trae',
          name: 'TRAE 桥接项目',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'trae'],
          autoApprovePlan: false,
          verifyCommands: ['node verify.mjs'],
          permissionMode: 'GRADED',
          silentTimeoutMinutes: 1,
        });
        await sendCommand('run.create', {
          id: 'run-trae',
          projectId: 'proj-trae',
          title: 'TRAE 桥接闭环',
          goal: '端到端验证 TRAE 桌面端桥接闭环',
          mode: 'multi',
          integrationBranch: 'collab/run-trae',
        });

        const promptRes = await fetch(`${server.baseUrl}/api/runs/run-trae/coordinator/prompt`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ prompt: '请创建一张 TRAE 任务卡并拆解' }),
        });
        expect(promptRes.status).toBe(200);
        expect(server.sink.getSnapshot().tasks['task-trae-1']?.status).toBe('DRAFT');
        expect(server.sink.getSnapshot().tasks['task-trae-1']?.providerId).toBe('trae');

        await sendCommand('plan.approve', { runId: 'run-trae' });

        const listBridge = async () => {
          const res = await fetch(
            `${server.baseUrl}/api/bridge/tasks?projectId=proj-trae&runId=run-trae&taskId=task-trae-1`,
            { headers: { Authorization: `Bearer ${server.token}` } },
          );
          expect(res.status).toBe(200);
          const body = (await res.json()) as { ok: boolean; tasks: Array<Record<string, unknown>> };
          return body.tasks[0];
        };

        await waitFor(async () => (await listBridge())?.status === 'AWAITING_CLAIM', 20_000, 'bridge task AWAITING_CLAIM');
        const bridgeTask = (await listBridge())!;
        expect(server.sink.getSnapshot().tasks['task-trae-1']?.status).toBe('RUNNING');
        expect(String(bridgeTask.worktreePath)).toBeTruthy();
        expect(fsSync.existsSync(String(bridgeTask.worktreePath))).toBe(true);
        expect(String(bridgeTask.promptText)).toContain('task-trae-1');
        expect(String(bridgeTask.promptText)).toContain(String(bridgeTask.worktreePath));
        expect(String(bridgeTask.promptText)).not.toContain('SWITCHBOARD_MCP_TOKEN=');

        const cfg = JSON.parse(String(bridgeTask.bridgeConfigJson)) as {
          mcpServers: { switchboard: { command: string; args: string[]; env: Record<string, string> } };
        };
        const bridgeToken = cfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_TOKEN!;
        expect(bridgeToken).toBeTruthy();
        expect(JSON.stringify(bridgeTask.bridgeArgs)).not.toContain(bridgeToken);
        expect(String(bridgeTask.mcpTokenHint)).not.toBe(bridgeToken);
        expect(cfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_URL).toBe(`${server.baseUrl}/mcp`);

        // Push guardrail must be active in bridge worktree
        const pushUrl = await runGit(['config', '--get', 'remote.origin.pushurl'], {
          cwd: String(bridgeTask.worktreePath),
          allowFailure: true,
        });
        expect(pushUrl.stdout.trim()).toBe('switchboard-disabled://push-blocked');
        const pushAttempt = await runGit(['push', 'origin', String(bridgeTask.branchName)], {
          cwd: String(bridgeTask.worktreePath),
          allowFailure: true,
        });
        expect(pushAttempt.exitCode).not.toBe(0);

        // Silent-timeout exemption: far beyond 200ms timeout with 50ms watchdog ticks
        await new Promise((r) => setTimeout(r, 700));
        expect(server.sink.getSnapshot().tasks['task-trae-1']?.status).toBe('RUNNING');
        expect((await listBridge())?.status).toBe('AWAITING_CLAIM');

        // Auth & Origin negative cases
        const claimUrl = `${server.baseUrl}/api/bridge/tasks/task-trae-1/claim`;
        const noTokenList = await fetch(`${server.baseUrl}/api/bridge/tasks`);
        expect(noTokenList.status).toBe(401);
        const bridgeTokenList = await fetch(`${server.baseUrl}/api/bridge/tasks`, {
          headers: { Authorization: `Bearer ${bridgeToken}` },
        });
        expect(bridgeTokenList.status).toBe(401);

        const badOrigin = await fetch(claimUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${server.token}`,
            Origin: 'https://evil.example.com',
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        expect(badOrigin.status).toBe(403);

        const wrongToken = await fetch(claimUrl, {
          method: 'POST',
          headers: { Authorization: 'Bearer totally-invalid-bridge-token', 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(wrongToken.status).toBe(401);

        const otherTaskToken = server.tokenRegistry.issue({
          projectId: 'proj-trae',
          runId: 'run-trae',
          taskId: 'task-other-not-bridge',
          role: 'WORKER',
        });
        const wrongTaskTokenRes = await fetch(claimUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${otherTaskToken}`, 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(wrongTaskTokenRes.status).toBe(401);

        // Claim using task-scoped Bridge Bearer token
        const claimRes = await fetch(claimUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(claimRes.status).toBe(200);
        const claimBody = (await claimRes.json()) as { task: { status: string; claimedAt?: string } };
        expect(claimBody.task.status).toBe('CLAIMED');
        expect(claimBody.task.claimedAt).toBeTruthy();

        // Progress report -> Chinese stream frame over WS
        const progressRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-1/progress`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'TRAE 已完成代码编写', progress: 85 }),
        });
        expect(progressRes.status).toBe(200);
        await waitFor(
          () => streamTexts.some((t) => t.includes('TRAE 已完成代码编写')),
          5_000,
          'WS bridge progress stream update',
        );

        // Write code & git commit inside worktree
        const wtPath = String(bridgeTask.worktreePath);
        await fs.mkdir(path.join(wtPath, 'src'), { recursive: true });
        await fs.writeFile(path.join(wtPath, 'src', 'trae-ok.txt'), 'TRAE_DONE\n', 'utf8');
        await runGit(['add', 'src/trae-ok.txt'], { cwd: wtPath });
        await runGit(['commit', '-m', 'feat: TRAE 桥接任务写入 TRAE_DONE 标记'], { cwd: wtPath });

        // Submit handoff via HTTP bridge API -> SUBMITTED + task.submitHandoff
        const handoffRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-1/handoff`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            summary: 'TRAE 桥接实现完成',
            content: '已在 src/trae-ok.txt 写入 TRAE_DONE 并完成本地提交。',
          }),
        });
        expect(handoffRes.status).toBe(200);
        const handoffBody = (await handoffRes.json()) as {
          task: { status: string };
          handoffPath: string;
        };
        expect(handoffBody.task.status).toBe('SUBMITTED');
        expect(fsSync.existsSync(handoffBody.handoffPath)).toBe(true);

        await waitFor(
          () => {
            const s = server.sink.getSnapshot().tasks['task-trae-1']?.status;
            if (s) seenStatuses.add(s);
            return s === 'INTEGRATED';
          },
          45_000,
          'task-trae-1 INTEGRATED after verify + coordinator review + merge',
        );

        expect(reviewWakeups).toBe(1);
        expect(backgroundErrors).toEqual([]);
        expect(server.runtime!.getBridgeTask('task-trae-1')?.status).toBe('SUBMITTED');
        const mergedFile = await runGit(['show', 'collab/run-trae:src/trae-ok.txt'], { cwd: repoDir });
        expect(mergedFile.stdout).toContain('TRAE_DONE');

        // Assert intermediate lifecycle statuses from authoritative event log
        const events = server.sink.listEventsSince(0);
        const toStatuses = events
          .filter(
            (e) =>
              e.type === 'task.statusChanged' &&
              (e.payload as { taskId?: string }).taskId === 'task-trae-1',
          )
          .map((e) => (e.payload as { toStatus?: string }).toStatus);
        for (const expected of ['DISPATCHED', 'RUNNING', 'VERIFYING', 'IN_REVIEW', 'MERGING', 'INTEGRATED']) {
          expect(toStatuses).toContain(expected);
        }
      } finally {
        wsClient.close();
      }
    }, 90_000);

    it('TRAE 直接经 MCP task_submit_handoff（使用 Bridge Token）同步桥状态为 SUBMITTED', async () => {
      const baseDir = await makeTempDir('sb-trae-mcp-direct-');
      const repoDir = path.join(baseDir, 'TRAE MCP 直提仓库');
      const originDir = path.join(baseDir, 'origin-bare.git');
      await fs.mkdir(repoDir, { recursive: true });
      await initTraeRepo(repoDir, originDir);

      let coordToken = '';
      let rpcId = 2000;
      let backgroundErr: string | null = null;

      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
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
        runtime: {
          resolveSpawn: () => {
            const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 20 });
            return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
          },
          clientFactory: (opts) => {
            const client = new AcpClient(opts);
            const origNewSession = client.newSession.bind(client);
            const origPrompt = client.prompt.bind(client);
            client.newSession = async (params: AcpNewSessionParams) => {
              if (params.mcpServers.some((m) => m.type === 'http' && m.name === 'switchboard')) {
                coordToken = extractBearer(params.mcpServers);
              }
              return origNewSession(params);
            };
            client.prompt = async (params: AcpPromptParams) => {
              const res = await origPrompt(params);
              const content =
                typeof params.content === 'string'
                  ? params.content
                  : params.content.map((b) => b.text).join('');
              try {
                if (content.includes('请创建 MCP 直提 TRAE 卡')) {
                  await callMcpTool(server!.baseUrl, coordToken, ++rpcId, 'board_create_tasks', {
                    tasks: [
                      {
                        id: 'task-trae-mcp',
                        title: 'TRAE MCP 直提任务',
                        spec: '通过 task_submit_handoff MCP 工具直接交接',
                        providerId: 'trae',
                        routingReason: '验证 MCP 直接交接同步',
                        dependsOn: [],
                      },
                    ],
                  });
                }
                if (content.includes('[自动唤醒总控审查验收]') && content.includes('taskId=task-trae-mcp')) {
                  await callMcpTool(server!.baseUrl, coordToken, ++rpcId, 'review_submit_verdict', {
                    taskId: 'task-trae-mcp',
                    verdict: 'PASS',
                    summary: 'MCP 直提验收通过',
                  });
                }
              } catch (err) {
                backgroundErr = err instanceof Error ? err.message : String(err);
              }
              return res;
            };
            return client;
          },
        },
      });
      servers.push(server);

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}/api/commands`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ type, payload }),
        });
        expect(res.status).toBe(200);
      };

      await sendCommand('project.create', {
        id: 'proj-trae-mcp',
        name: 'TRAE MCP 直提项目',
        repoPath: repoDir,
        defaultBaseBranch: 'main',
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'trae'],
        autoApprovePlan: false,
        verifyCommands: ['node verify.mjs'],
        permissionMode: 'GRADED',
      });
      await sendCommand('run.create', {
        id: 'run-trae-mcp',
        projectId: 'proj-trae-mcp',
        title: 'TRAE MCP 直提闭环',
        goal: '验证 TRAE 直接经 MCP 提交交接',
        mode: 'multi',
        integrationBranch: 'collab/run-trae-mcp',
      });
      const promptRes = await fetch(`${server.baseUrl}/api/runs/run-trae-mcp/coordinator/prompt`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: '请创建 MCP 直提 TRAE 卡' }),
      });
      expect(promptRes.status).toBe(200);
      await sendCommand('plan.approve', { runId: 'run-trae-mcp' });

      await waitFor(
        () => server.runtime!.getBridgeTask('task-trae-mcp')?.status === 'AWAITING_CLAIM',
        20_000,
        'MCP direct bridge task AWAITING_CLAIM',
      );
      server.runtime!.claimBridgeTask('task-trae-mcp');
      expect(server.runtime!.getBridgeTask('task-trae-mcp')?.status).toBe('CLAIMED');

      const wtPath = server.runtime!.getBridgeTask('task-trae-mcp')!.worktreePath;
      await fs.mkdir(path.join(wtPath, 'src'), { recursive: true });
      await fs.writeFile(path.join(wtPath, 'src', 'trae-ok.txt'), 'TRAE_DONE from MCP\n', 'utf8');
      await runGit(['add', 'src/trae-ok.txt'], { cwd: wtPath });
      await runGit(['commit', '-m', 'feat: MCP direct trae handoff'], { cwd: wtPath });

      const bridgeCfg = JSON.parse(
        server.runtime!.getBridgeTask('task-trae-mcp')!.bridgeConfigJson,
      ) as { mcpServers: { switchboard: { env: Record<string, string> } } };
      const bridgeToken = bridgeCfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_TOKEN!;

      const handoffResult = await callMcpTool(server.baseUrl, bridgeToken, 999, 'task_submit_handoff', {
        summary: 'TRAE 直接通过 MCP 桥提交交接',
      });
      expect(handoffResult.isError ?? false).toBe(false);

      await waitFor(
        () =>
          server.runtime!.getBridgeTask('task-trae-mcp')?.status === 'SUBMITTED' &&
          server.sink.getSnapshot().tasks['task-trae-mcp']?.status !== 'RUNNING',
        10_000,
        'bridge status synced to SUBMITTED',
      );
      expect(server.runtime!.getBridgeTask('task-trae-mcp')?.status).toBe('SUBMITTED');
      await waitFor(
        () => server.sink.getSnapshot().tasks['task-trae-mcp']?.status === 'INTEGRATED',
        45_000,
        'MCP direct TRAE task integrated',
      );
      expect(backgroundErr).toBeNull();
    }, 90_000);

    it('TRAE 桥接首次交接验证失败退回 RUNNING 并复位桥状态为 CLAIMED，二次交接走完 INTEGRATED', async () => {
      const baseDir = await makeTempDir('sb-trae-verify-retry-');
      const repoDir = path.join(baseDir, 'TRAE 验退返工仓库');
      const originDir = path.join(baseDir, 'origin-bare.git');
      await fs.mkdir(repoDir, { recursive: true });
      await initTraeRepo(repoDir, originDir);

      let coordToken = '';
      let rpcId = 3000;
      let reviewWakeups = 0;
      const backgroundErrors: string[] = [];

      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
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
          {
            providerId: 'trae',
            available: true,
            version: 'desktop-bridge',
            acpSupported: false,
            runtimeKind: 'client-bridge',
            supportsCoordinator: false,
            checkedAt: new Date().toISOString(),
          },
        ],
        runtime: {
          resolveSpawn: () => {
            const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 20 });
            return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
          },
          clientFactory: (opts) => {
            const client = new AcpClient(opts);
            const origNewSession = client.newSession.bind(client);
            const origPrompt = client.prompt.bind(client);
            let isCoordinator = false;

            client.newSession = async (params: AcpNewSessionParams) => {
              const httpServer = params.mcpServers.find((m) => m.type === 'http' && m.name === 'switchboard');
              if (httpServer) {
                isCoordinator = true;
                coordToken = extractBearer(params.mcpServers);
              }
              return origNewSession(params);
            };

            client.prompt = async (params: AcpPromptParams) => {
              const res = await origPrompt(params);
              const content =
                typeof params.content === 'string'
                  ? params.content
                  : params.content.map((b) => b.text).join('');
              try {
                if (isCoordinator && content.includes('请创建一张 TRAE 验退返工卡')) {
                  const created = await callMcpTool(server!.baseUrl, coordToken, ++rpcId, 'board_create_tasks', {
                    runId: '98ca7123-2296-46a6-a697-da64993d076a',
                    tasks: [
                      {
                        id: 'task-trae-retry',
                        title: 'TRAE 验退返工任务',
                        spec: '在 src/trae-ok.txt 写入 TRAE_DONE',
                        providerId: 'trae',
                        routingReason: '验证 TRAE 桥接验退与二次交接',
                        dependsOn: [],
                      },
                    ],
                  });
                  expect(created.isError ?? false).toBe(false);
                }
                if (
                  isCoordinator &&
                  content.includes('[自动唤醒总控审查验收]') &&
                  content.includes('taskId=task-trae-retry')
                ) {
                  reviewWakeups += 1;
                  const verdict = await callMcpTool(
                    server!.baseUrl,
                    coordToken,
                    ++rpcId,
                    'review_submit_verdict',
                    {
                      taskId: 'task-trae-retry',
                      verdict: 'PASS',
                      summary: 'TRAE 验退返工后验收通过',
                    },
                  );
                  expect(verdict.isError ?? false).toBe(false);
                }
              } catch (err) {
                backgroundErrors.push(err instanceof Error ? err.message : String(err));
              }
              return res;
            };
            return client;
          },
        },
      });
      servers.push(server);

      const streamTexts: string[] = [];
      const wsClient = new WebSocket(`${server.wsUrl}?token=${encodeURIComponent(server.token)}`);
      wsClient.on('message', (data: Buffer | string) => {
        try {
          const frame = JSON.parse(data.toString()) as { kind?: string; event?: ServerEvent };
          if (frame.kind === 'event' && frame.event?.type === 'agent.streamUpdate') {
            const update = (frame.event.payload as { update?: { text?: string } }).update;
            if (update?.text) streamTexts.push(update.text);
          }
        } catch {
          // ignore malformed frames
        }
      });
      await new Promise<void>((resolve, reject) => {
        wsClient.once('open', () => resolve());
        wsClient.once('error', reject);
      });

      try {
        const authHeaders = {
          Authorization: `Bearer ${server.token}`,
          Origin: server.baseUrl,
          'Content-Type': 'application/json',
        };
        const sendCommand = async (type: string, payload: Record<string, unknown>) => {
          const res = await fetch(`${server.baseUrl}/api/commands`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ type, payload }),
          });
          expect(res.status).toBe(200);
        };

        await sendCommand('project.create', {
          id: 'proj-trae-retry',
          name: 'TRAE 验退返工项目',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'trae'],
          autoApprovePlan: false,
          verifyCommands: ['node verify.mjs'],
          permissionMode: 'GRADED',
        });
        await sendCommand('run.create', {
          id: 'run-trae-retry',
          projectId: 'proj-trae-retry',
          title: 'TRAE 验退返工闭环',
          goal: '验证失败后二次交接',
          mode: 'multi',
          integrationBranch: 'collab/run-trae-retry',
        });

        const promptRes = await fetch(`${server.baseUrl}/api/runs/run-trae-retry/coordinator/prompt`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ prompt: '请创建一张 TRAE 验退返工卡' }),
        });
        expect(promptRes.status).toBe(200);
        await sendCommand('plan.approve', { runId: 'run-trae-retry' });

        await waitFor(
          () => server.runtime!.getBridgeTask('task-trae-retry')?.status === 'AWAITING_CLAIM',
          20_000,
          'bridge task AWAITING_CLAIM before first handoff',
        );
        const bridgeCfg = JSON.parse(
          server.runtime!.getBridgeTask('task-trae-retry')!.bridgeConfigJson,
        ) as { mcpServers: { switchboard: { env: Record<string, string> } } };
        const bridgeToken = bridgeCfg.mcpServers.switchboard.env.SWITCHBOARD_MCP_TOKEN!;

        const claimRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-retry/claim`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(claimRes.status).toBe(200);

        const wtPath = server.runtime!.getBridgeTask('task-trae-retry')!.worktreePath;
        await fs.mkdir(path.join(wtPath, 'src'), { recursive: true });
        await fs.writeFile(path.join(wtPath, 'src', 'trae-ok.txt'), 'NOT_DONE_YET\n', 'utf8');
        await runGit(['add', 'src/trae-ok.txt'], { cwd: wtPath });
        await runGit(['commit', '-m', 'feat: first attempt missing marker'], { cwd: wtPath });

        const firstHandoffRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-retry/handoff`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ summary: '首次交接（缺少目标标记）' }),
        });
        expect(firstHandoffRes.status).toBe(200);
        expect(((await firstHandoffRes.json()) as { task: { status: string } }).task.status).toBe('SUBMITTED');

        await waitFor(
          () =>
            server.sink.getSnapshot().tasks['task-trae-retry']?.status === 'RUNNING' &&
            server.runtime!.getBridgeTask('task-trae-retry')?.status === 'CLAIMED',
          20_000,
          'verify failure returns task to RUNNING and bridge status to CLAIMED',
        );
        await waitFor(
          () =>
            streamTexts.some(
              (t) => t.includes('验证失败') && t.includes('node verify.mjs') && t.includes('CLAIMED'),
            ),
          5_000,
          'Chinese verification failure stream update broadcast',
        );
        expect(reviewWakeups).toBe(0);

        await fs.writeFile(path.join(wtPath, 'src', 'trae-ok.txt'), 'TRAE_DONE\n', 'utf8');
        await runGit(['add', 'src/trae-ok.txt'], { cwd: wtPath });
        await runGit(['commit', '-m', 'fix: add TRAE_DONE marker after verify failure'], { cwd: wtPath });

        const secondHandoffRes = await fetch(`${server.baseUrl}/api/bridge/tasks/task-trae-retry/handoff`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ summary: '二次交接（已补齐 TRAE_DONE）' }),
        });
        expect(secondHandoffRes.status).toBe(200);
        expect(((await secondHandoffRes.json()) as { task: { status: string } }).task.status).toBe('SUBMITTED');

        await waitFor(
          () => server.sink.getSnapshot().tasks['task-trae-retry']?.status === 'INTEGRATED',
          45_000,
          'second handoff goes through VERIFYING -> IN_REVIEW -> MERGING -> INTEGRATED',
        );
        expect(reviewWakeups).toBe(1);
        expect(backgroundErrors).toEqual([]);

        const toStatuses = server
          .sink
          .listEventsSince(0)
          .filter(
            (e) =>
              e.type === 'task.statusChanged' &&
              (e.payload as { taskId?: string }).taskId === 'task-trae-retry',
          )
          .map((e) => (e.payload as { toStatus?: string }).toStatus);
        expect(toStatuses.filter((s) => s === 'VERIFYING')).toHaveLength(2);
        for (const expected of ['VERIFYING', 'IN_REVIEW', 'MERGING', 'INTEGRATED']) {
          expect(toStatuses).toContain(expected);
        }
        const mergedFile = await runGit(['show', 'collab/run-trae-retry:src/trae-ok.txt'], { cwd: repoDir });
        expect(mergedFile.stdout).toContain('TRAE_DONE');
      } finally {
        wsClient.close();
      }
    }, 90_000);
  });

  describe('F. TASK-017 dual-mode probing, ACP args, Headless zero-token MCP injection & Worker E2E', () => {
    it('dual-mode probes claude/codex (ACP vs headless), maps opencode/gemini/dsh ACP args, and probes custom-acp without --version', async () => {
      const baseDir = await makeTempDir('sb-dual-probe-');

      // Helper to create an executable Windows .cmd shim (or POSIX .sh) wrapping a Node script
      const makeFakeCli = async (name: string, scriptBody: string): Promise<string> => {
        const jsPath = path.join(baseDir, `${name}.cjs`);
        await fs.writeFile(jsPath, scriptBody, 'utf8');
        if (process.platform === 'win32') {
          const cmdPath = path.join(baseDir, `${name}.cmd`);
          await fs.writeFile(
            cmdPath,
            `@ECHO off\r\n"%_prog%" "%dp0%\\${name}.cjs" %*\r\n`,
            'utf8',
          );
          return cmdPath;
        }
        const shPath = path.join(baseDir, name);
        await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
        await fs.chmod(shPath, 0o755);
        return shPath;
      };

      const fakeClaudeCli = await makeFakeCli(
        'fake-claude',
        "console.log('claude 1.2.3');\n",
      );
      const fakeClaudeAcp = await makeFakeCli(
        'fake-claude-acp',
        "console.log('claude-code-acp 0.9.0');\n",
      );
      const fakeCodexCli = await makeFakeCli(
        'fake-codex',
        "console.log('codex 0.50.0');\n",
      );
      const fakeCodexAcp = await makeFakeCli(
        'fake-codex-acp',
        "console.log('codex-acp 0.4.0');\n",
      );
      const fakeCustomNoVersion = await makeFakeCli(
        'custom-no-ver',
        'process.exit(1);\n',
      );

      // 1. claude & codex with ACP adapter -> acp-cli + supportsCoordinator: true
      const claudeAcpHealth = await probeSingleProvider('claude', { acpPath: fakeClaudeAcp });
      expect(claudeAcpHealth).toMatchObject({
        providerId: 'claude',
        available: true,
        acpSupported: true,
        runtimeKind: 'acp-cli',
        supportsCoordinator: true,
        version: 'claude-code-acp 0.9.0',
      });

      const codexAcpHealth = await probeSingleProvider('codex', { acpPath: fakeCodexAcp });
      expect(codexAcpHealth).toMatchObject({
        providerId: 'codex',
        available: true,
        acpSupported: true,
        runtimeKind: 'acp-cli',
        supportsCoordinator: true,
        version: 'codex-acp 0.4.0',
      });

      // 2. claude & codex with only official CLI -> headless-cli + supportsCoordinator: false
      const claudeHeadlessHealth = await probeSingleProvider('claude', { path: fakeClaudeCli });
      expect(claudeHeadlessHealth).toMatchObject({
        providerId: 'claude',
        available: true,
        acpSupported: false,
        runtimeKind: 'headless-cli',
        supportsCoordinator: false,
        version: 'claude 1.2.3',
      });

      const codexHeadlessHealth = await probeSingleProvider('codex', { path: fakeCodexCli });
      expect(codexHeadlessHealth).toMatchObject({
        providerId: 'codex',
        available: true,
        acpSupported: false,
        runtimeKind: 'headless-cli',
        supportsCoordinator: false,
        version: 'codex 0.50.0',
      });

      // 3. ACP args mapping for opencode, gemini, dsh, claude/codex ACP, and custom-acp:*
      expect(AcpCliRuntimeAdapter.resolveAcpArgs('opencode')).toEqual(['acp']);
      expect(AcpCliRuntimeAdapter.resolveAcpArgs('gemini')).toEqual(['--experimental-acp']);
      expect(AcpCliRuntimeAdapter.resolveAcpArgs('dsh')).toEqual(['--profile', 'acp']);
      expect(AcpCliRuntimeAdapter.resolveAcpArgs('claude')).toEqual([]);
      expect(AcpCliRuntimeAdapter.resolveAcpArgs('codex')).toEqual([]);
      expect(
        AcpCliRuntimeAdapter.resolveAcpArgs('custom-acp:my-agent', undefined, {
          id: 'custom-acp:my-agent',
          name: 'My Agent',
          command: fakeCustomNoVersion,
          args: ['serve', '--acp'],
          enabled: true,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-29T00:00:00.000Z',
        }),
      ).toEqual(['serve', '--acp']);

      // 4. probeCustomAcpProvider treats resolvable script without --version support as available
      const customNoVerHealth = await probeCustomAcpProvider({
        id: 'custom-acp:no-ver',
        name: '无版本号脚本',
        command: fakeCustomNoVersion,
        args: ['--acp'],
        enabled: true,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
      });
      expect(customNoVerHealth).toMatchObject({
        providerId: 'custom-acp:no-ver',
        displayName: '无版本号脚本',
        available: true,
        acpSupported: true,
        runtimeKind: 'acp-cli',
        supportsCoordinator: true,
        version: 'custom-acp',
      });

      const disabledCustomHealth = await probeCustomAcpProvider({
        id: 'custom-acp:disabled',
        name: '已停用引擎',
        command: fakeCustomNoVersion,
        args: [],
        enabled: false,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
      });
      expect(disabledCustomHealth.available).toBe(false);
      expect(disabledCustomHealth.error).toContain('已停用');
    });

    it('Claude Headless temp --mcp-config JSON & argv contain ZERO token (env-only) and temp file is deleted on exit, error, and cancel', async () => {
      const baseDir = await makeTempDir('sb-claude-mcp-sec-');
      const tempDir = path.join(baseDir, 'tmp-mcp');
      const capturePath = path.join(baseDir, 'captured.json');
      const secretToken = 'sb_super_secret_claude_headless_token_987654';
      const mcpUrl = 'http://127.0.0.1:4399/mcp';

      const stubProject = { id: 'proj-sec', repoPath: baseDir } as unknown as Project;

      const makeShimScript = async (name: string, body: string): Promise<string> => {
        const jsPath = path.join(baseDir, `${name}.cjs`);
        await fs.writeFile(jsPath, body, 'utf8');
        if (process.platform === 'win32') {
          const cmdPath = path.join(baseDir, `${name}.cmd`);
          await fs.writeFile(cmdPath, `@ECHO off\r\n"%_prog%" "%dp0%\\${name}.cjs" %*\r\n`, 'utf8');
          return cmdPath;
        }
        const shPath = path.join(baseDir, name);
        await fs.writeFile(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
        await fs.chmod(shPath, 0o755);
        return shPath;
      };

      // Case 1: Normal exit — capture argv, env, and --mcp-config JSON contents
      const normalShim = await makeShimScript(
        'claude-normal',
        [
          "const fs = require('node:fs');",
          'const argv = process.argv.slice(2);',
          "const idx = argv.indexOf('--mcp-config');",
          'const mcpConfigPath = idx >= 0 ? argv[idx + 1] : null;',
          "const mcpConfigRaw = mcpConfigPath ? fs.readFileSync(mcpConfigPath, 'utf8') : '';",
          'fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({',
          '  argv,',
          '  mcpConfigPath,',
          '  mcpConfigRaw,',
          '  envToken: process.env.SWITCHBOARD_MCP_TOKEN,',
          '  envUrl: process.env.SWITCHBOARD_MCP_URL,',
          '}), "utf8");',
          'process.stdout.write(JSON.stringify({ type: "result", stop_reason: "end_turn" }) + "\\n");',
          'process.exit(0);',
        ].join('\n'),
      );

      let exited = false;
      const adapter1 = new HeadlessCliRuntimeAdapter({
        mcpUrl,
        tempDir,
        commandForProvider: () => normalShim,
        extraEnv: { CAPTURE_FILE: capturePath },
        onExit: () => {
          exited = true;
        },
      });

      const handle1 = await adapter1.startTaskSession({
        role: 'WORKER',
        providerId: 'claude',
        project: stubProject,
        runId: 'run-sec',
        cwd: baseDir,
        model: 'claude-sonnet-4-6',
        effort: 'xhigh',
        mcpToken: secretToken,
        promptText: '实现功能 X',
      });
      await waitFor(() => exited, 10_000, 'claude normal exit');

      const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
        argv: string[];
        mcpConfigPath: string;
        mcpConfigRaw: string;
        envToken: string;
        envUrl: string;
      };
      // Token MUST NOT appear in argv or temp --mcp-config JSON
      expect(JSON.stringify(captured.argv)).not.toContain(secretToken);
      expect(captured.mcpConfigRaw).not.toContain(secretToken);
      expect(captured.mcpConfigRaw).not.toContain('SWITCHBOARD_MCP_TOKEN');
      // Argv includes --mcp-config, --model, --effort max (mapped from xhigh)
      expect(captured.argv).toContain('--mcp-config');
      expect(captured.argv).toContain('--model');
      expect(captured.argv).toContain('claude-sonnet-4-6');
      expect(captured.argv).toContain('--effort');
      expect(captured.argv).toContain('max');
      // MCP config points to switchboard stdio-bridge
      const parsedCfg = JSON.parse(captured.mcpConfigRaw) as {
        mcpServers: { switchboard: { command: string; args: string[] } };
      };
      expect(parsedCfg.mcpServers.switchboard.command).toBe(process.execPath);
      expect(parsedCfg.mcpServers.switchboard.args[0]).toMatch(/stdio-bridge\.(js|ts)$/u);
      // Token & URL delivered strictly via env
      expect(captured.envToken).toBe(secretToken);
      expect(captured.envUrl).toBe(mcpUrl);
      // Temp MCP config file MUST be cleaned up after normal exit
      expect(handle1.mcpConfigPath).toBe(captured.mcpConfigPath);
      await waitFor(() => !fsSync.existsSync(captured.mcpConfigPath), 5_000, 'temp mcp config deleted on normal exit');

      // Case 2: Non-zero crash exit -> temp file still cleaned up
      const failShim = await makeShimScript('claude-fail', 'process.exit(2);\n');
      let failExited = false;
      const adapter2 = new HeadlessCliRuntimeAdapter({
        mcpUrl,
        tempDir,
        commandForProvider: () => failShim,
        onExit: () => {
          failExited = true;
        },
      });
      const handle2 = await adapter2.startTaskSession({
        role: 'WORKER',
        providerId: 'claude',
        project: stubProject,
        runId: 'run-sec',
        cwd: baseDir,
        mcpToken: secretToken,
        promptText: 'crash test',
      });
      await waitFor(() => failExited, 10_000, 'claude error exit');
      expect(handle2.mcpConfigPath).toBeTruthy();
      await waitFor(() => !fsSync.existsSync(handle2.mcpConfigPath!), 5_000, 'temp mcp config deleted on error exit');

      // Case 3: Cancelled via disposeSession -> temp file deleted
      const hangShim = await makeShimScript('claude-hang', 'setInterval(() => {}, 1000);\n');
      const adapter3 = new HeadlessCliRuntimeAdapter({
        mcpUrl,
        tempDir,
        commandForProvider: () => hangShim,
      });
      const handle3 = await adapter3.startTaskSession({
        role: 'WORKER',
        providerId: 'claude',
        project: stubProject,
        runId: 'run-sec',
        cwd: baseDir,
        mcpToken: secretToken,
        promptText: 'cancel test',
      });
      expect(handle3.mcpConfigPath).toBeTruthy();
      expect(fsSync.existsSync(handle3.mcpConfigPath!)).toBe(true);
      await adapter3.disposeSession(handle3);
      expect(fsSync.existsSync(handle3.mcpConfigPath!)).toBe(false);
    });

    it('Codex Headless args exclude token and parseHeadlessStreamLine parses Codex JSONL with deduplication', () => {
      const secretToken = 'sb_codex_secret_token_never_in_argv';
      const args = HeadlessCliRuntimeAdapter.defaultArgs({
        role: 'WORKER',
        providerId: 'codex',
        project: { id: 'p', repoPath: 'E:\\r' } as unknown as Project,
        runId: 'r',
        cwd: 'E:\\r',
        model: 'gpt-5.3-codex',
        effort: 'high',
        mcpToken: secretToken,
        promptText: '修复登录校验',
      });
      expect(args[0]).toBe('exec');
      expect(args[1]).toBe('--json');
      expect(args).toContain('-m');
      expect(args).toContain('gpt-5.3-codex');
      expect(args).toContain('model_reasoning_effort=high');
      expect(args.some((a) => a.startsWith('mcp_servers.switchboard.command='))).toBe(true);
      expect(args.some((a) => a.startsWith('mcp_servers.switchboard.args='))).toBe(true);
      expect(JSON.stringify(args)).not.toContain(secretToken);
      expect(JSON.stringify(args)).not.toContain('SWITCHBOARD_MCP_TOKEN');

      const parserState = createHeadlessStreamParserState();
      const codexLines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({
          type: 'item.updated',
          item: { id: 'r-1', type: 'reasoning', text: '先检查代码' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'r-1', type: 'reasoning', text: '先检查代码结构' },
        }),
        JSON.stringify({
          type: 'item.started',
          item: { id: 'cmd-1', type: 'command_execution', command: 'pnpm test' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'cmd-1',
            type: 'command_execution',
            command: 'pnpm test',
            exit_code: 0,
            aggregated_output: 'All tests passed',
          },
        }),
        JSON.stringify({
          type: 'item.started',
          item: { id: 'mcp-1', type: 'mcp_tool_call', server: 'switchboard', tool: 'task_submit_handoff' },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'mcp-1',
            type: 'mcp_tool_call',
            status: 'failed',
            error: 'timeout',
          },
        }),
        JSON.stringify({
          type: 'item.updated',
          item: { id: 'msg-1', type: 'agent_message', text: '已完成修改' },
        }),
        // Duplicate full text on item.completed must NOT re-emit!
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'msg-1', type: 'agent_message', text: '已完成修改' },
        }),
        JSON.stringify({ type: 'turn.completed' }),
        JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } }),
      ];

      const updates: AcpNormalizedUpdate[] = [];
      for (const line of codexLines) {
        const parsed = parseHeadlessStreamLine(line, 'codex-s1', '2026-12-29T12:00:00.000Z', parserState);
        for (const u of parsed) {
          expect(AcpNormalizedUpdateSchema.safeParse(u).success).toBe(true);
          updates.push(u);
        }
      }

      const thinkingTexts = updates.filter((u) => u.kind === 'thinking').map((u) => u.text);
      expect(thinkingTexts).toEqual(['先检查代码', '结构']);

      const assistantTexts = updates.filter((u) => u.kind === 'assistant_delta').map((u) => u.text);
      expect(assistantTexts).toEqual(['已完成修改']);

      const toolStarts = updates.filter((u) => u.kind === 'tool_started');
      expect(toolStarts).toHaveLength(2);
      expect(toolStarts[0]?.title).toBe('pnpm test');
      expect(toolStarts[1]?.title).toBe('switchboard.task_submit_handoff');

      const toolEnds = updates.filter((u) => u.kind === 'tool_completed');
      expect(toolEnds).toHaveLength(2);
      expect(toolEnds[0]?.status).toBe('completed');
      expect(toolEnds[1]?.status).toBe('failed');

      const turnEnds = updates.filter((u) => u.kind === 'turn_completed');
      expect(turnEnds.map((u) => u.stopReason)).toEqual(['end_turn', 'error']);
      expect(updates.some((u) => u.kind === 'error' && u.message === 'rate limit')).toBe(true);
    });

    it('AcpSessionRuntime 跑通 Headless Worker 端到端闭环（实时流→stdio-bridge 提交交接→验证→总控验收→合入）及 STOP_TASK_SESSION 清理', async () => {
      const baseDir = await makeTempDir('sb-headless-e2e-');
      const repoDir = path.join(baseDir, 'headless-repo');
      const originDir = path.join(baseDir, 'origin.git');
      const headlessTmpDir = path.join(baseDir, 'headless-tmp');
      await fs.mkdir(repoDir, { recursive: true });
      await initTraeRepo(repoDir, originDir);

      // Mock headless Claude worker: streams NDJSON, writes src/trae-ok.txt, commits, calls stdio-bridge.js task_submit_handoff
      const workerJsPath = path.join(baseDir, 'mock-headless-worker.mjs');
      await fs.writeFile(
        workerJsPath,
        [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "import { execFileSync, spawn } from 'node:child_process';",
          "import readline from 'node:readline';",
          'const argv = process.argv.slice(2);',
          "const mcpIdx = argv.indexOf('--mcp-config');",
          'const mcpCfgPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : "";',
          'const cfg = JSON.parse(fs.readFileSync(mcpCfgPath, "utf8"));',
          'const sb = cfg.mcpServers.switchboard;',
          'process.stdout.write(JSON.stringify({ type: "thinking", text: "Headless Worker 开始分析任务" }) + "\\n");',
          'process.stdout.write(JSON.stringify({ type: "text", text: "正在写入目标文件并提交交接" }) + "\\n");',
          'fs.mkdirSync(path.join(process.cwd(), "src"), { recursive: true });',
          'fs.writeFileSync(path.join(process.cwd(), "src", "trae-ok.txt"), "TRAE_DONE\\n", "utf8");',
          'execFileSync("git", ["add", "src/trae-ok.txt"], { cwd: process.cwd() });',
          'execFileSync("git", ["-c", "user.name=Worker", "-c", "user.email=w@local", "commit", "-m", "feat: headless worker impl"], { cwd: process.cwd() });',
          'const bridge = spawn(sb.command, sb.args, { env: process.env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });',
          'const rl = readline.createInterface({ input: bridge.stdout, crlfDelay: Infinity });',
          'const pending = new Map();',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.id !== undefined && pending.has(msg.id)) {',
          '    pending.get(msg.id)(msg);',
          '    pending.delete(msg.id);',
          '  }',
          '});',
          'const callRpc = (id, method, params) => new Promise((resolve) => {',
          '  pending.set(id, resolve);',
          '  bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");',
          '});',
          'await callRpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mock-claude", version: "1.0" } });',
          'const res = await callRpc(2, "tools/call", { name: "task_submit_handoff", arguments: { summary: "Headless Worker 完成实现", content: "已写入 TRAE_DONE 并通过自测" } });',
          'bridge.stdin.end();',
          'bridge.kill();',
          'if (res.result?.isError) { console.error("HANDOFF_ERR", JSON.stringify(res)); process.exit(1); }',
          'process.stdout.write(JSON.stringify({ type: "result", stop_reason: "end_turn" }) + "\\n");',
          'process.exit(0);',
        ].join('\n'),
        'utf8',
      );

      let workerShimPath: string;
      if (process.platform === 'win32') {
        workerShimPath = path.join(baseDir, 'mock-claude.cmd');
        await fs.writeFile(
          workerShimPath,
          `@ECHO off\r\n"%_prog%" "%dp0%\\mock-headless-worker.mjs" %*\r\n`,
          'utf8',
        );
      } else {
        workerShimPath = path.join(baseDir, 'mock-claude');
        await fs.writeFile(
          workerShimPath,
          `#!/bin/sh\nexec "${process.execPath}" "${workerJsPath}" "$@"\n`,
          'utf8',
        );
        await fs.chmod(workerShimPath, 0o755);
      }

      const hangJsPath = path.join(baseDir, 'mock-headless-hang.mjs');
      await fs.writeFile(
        hangJsPath,
        'process.stdout.write(JSON.stringify({ type: "thinking", text: "等待取消" }) + "\\n"); setInterval(() => {}, 1000);\n',
        'utf8',
      );
      let hangShimPath: string;
      if (process.platform === 'win32') {
        hangShimPath = path.join(baseDir, 'mock-claude-hang.cmd');
        await fs.writeFile(
          hangShimPath,
          `@ECHO off\r\n"%_prog%" "%dp0%\\mock-headless-hang.mjs" %*\r\n`,
          'utf8',
        );
      } else {
        hangShimPath = path.join(baseDir, 'mock-claude-hang');
        await fs.writeFile(
          hangShimPath,
          `#!/bin/sh\nexec "${process.execPath}" "${hangJsPath}" "$@"\n`,
          'utf8',
        );
        await fs.chmod(hangShimPath, 0o755);
      }

      let useHangScript = false;
      let coordToken = '';
      let rpcId = 2000;
      let reviewWakeups = 0;

      const server = await createSwitchboardServer({
        dbPath: ':memory:',
        port: 0,
        memoryRootDir: path.join(baseDir, 'memory'),
        worktreeRoot: path.join(baseDir, 'wt'),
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
          {
            providerId: 'claude',
            available: true,
            executablePath: workerShimPath,
            version: '1.2.3',
            acpSupported: false,
            runtimeKind: 'headless-cli',
            supportsCoordinator: false,
            checkedAt: new Date().toISOString(),
          },
        ],
        runtime: {
          headlessTempDir: headlessTmpDir,
          headlessCommandResolver: () => (useHangScript ? hangShimPath : workerShimPath),
          resolveSpawn: () => {
            const cfg = FakeAcpServer.createSpawnConfig({ delayPromptMs: 20 });
            return { command: cfg.command, args: cfg.args, ...(cfg.env ? { env: cfg.env } : {}) };
          },
          clientFactory: (opts) => {
            const client = new AcpClient(opts);
            const origNewSession = client.newSession.bind(client);
            const origPrompt = client.prompt.bind(client);
            let isCoord = false;
            client.newSession = async (params: AcpNewSessionParams) => {
              if (params.mcpServers.some((m) => m.type === 'http' && m.name === 'switchboard')) {
                isCoord = true;
                coordToken = extractBearer(params.mcpServers);
              }
              return origNewSession(params);
            };
            client.prompt = async (params: AcpPromptParams) => {
              const res = await origPrompt(params);
              const content =
                typeof params.content === 'string'
                  ? params.content
                  : params.content.map((b) => b.text).join('');
              if (
                isCoord &&
                content.includes('[自动唤醒总控审查验收]') &&
                content.includes('taskId=task-headless-1')
              ) {
                reviewWakeups += 1;
                await callMcpTool(server.baseUrl, coordToken, ++rpcId, 'review_submit_verdict', {
                  taskId: 'task-headless-1',
                  verdict: 'PASS',
                  summary: 'Headless Worker 交付验收通过',
                });
              }
              return res;
            };
            return client;
          },
        },
      });
      servers.push(server);

      const authHeaders = {
        Authorization: `Bearer ${server.token}`,
        Origin: server.baseUrl,
        'Content-Type': 'application/json',
      };
      const sendCommand = async (type: string, payload: Record<string, unknown>) => {
        const res = await fetch(`${server.baseUrl}/api/commands`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ type, payload }),
        });
        expect(res.status).toBe(200);
        return res.json();
      };

      const headlessStreamTexts: string[] = [];
      const wsClient = new WebSocket(`${server.wsUrl}?token=${encodeURIComponent(server.token)}`);
      wsClient.on('message', (data: Buffer | string) => {
        try {
          const frame = JSON.parse(data.toString()) as { kind?: string; event?: ServerEvent };
          if (frame.kind === 'event' && frame.event?.type === 'agent.streamUpdate') {
            const u = (frame.event.payload as { update?: { text?: string } }).update;
            if (u?.text) headlessStreamTexts.push(u.text);
          }
        } catch {
          // ignore
        }
      });
      await new Promise<void>((resolve, reject) => {
        wsClient.once('open', () => resolve());
        wsClient.once('error', reject);
      });

      try {
        await sendCommand('project.create', {
          id: 'proj-hl',
          name: 'Headless 测试项目',
          repoPath: repoDir,
          defaultBaseBranch: 'main',
          coordinatorProvider: 'agy',
          availableProviders: ['agy', 'claude'],
          autoApprovePlan: false,
          verifyCommands: ['node verify.mjs'],
          permissionMode: 'GRADED',
        });
        await sendCommand('run.create', {
          id: 'run-hl',
          projectId: 'proj-hl',
          title: 'Headless Worker E2E',
          goal: '验证 Headless Worker 端到端闭环',
          mode: 'multi',
          integrationBranch: 'collab/run-hl',
        });

        await sendCommand('task.createDraft', {
          runId: 'run-hl',
          tasks: [
            {
              id: 'task-headless-1',
              title: 'Claude Headless 实现模块',
              spec: '在 src/trae-ok.txt 写入 TRAE_DONE',
              role: 'WORKER',
              dependsOn: [],
              providerId: 'claude',
            },
          ],
        });
        await sendCommand('plan.approve', { runId: 'run-hl' });

        await waitFor(
          () => server.sink.getSnapshot().tasks['task-headless-1']?.status === 'INTEGRATED',
          45_000,
          'headless worker task INTEGRATED',
        );
        expect(reviewWakeups).toBe(1);
        expect(headlessStreamTexts.some((t) => t.includes('Headless Worker 开始分析任务'))).toBe(true);
        const merged = await runGit(['show', 'collab/run-hl:src/trae-ok.txt'], { cwd: repoDir });
        expect(merged.stdout).toContain('TRAE_DONE');

        // Temp MCP config directory must have zero leftover mcp-*.json files
        await waitFor(
          async () => {
            const files = await fs.readdir(headlessTmpDir).catch(() => []);
            return files.filter((f) => f.startsWith('mcp-')).length === 0;
          },
          5_000,
          'temp mcp config cleaned after headless worker completed',
        );

        // Now test STOP_TASK_SESSION / task.cancel cleanup on a long-running headless worker
        useHangScript = true;
        await sendCommand('run.create', {
          id: 'run-hl-cancel',
          projectId: 'proj-hl',
          title: 'Headless Cancel',
          goal: '测试中断清理',
          mode: 'single',
        });
        await sendCommand('task.createDraft', {
          runId: 'run-hl-cancel',
          tasks: [
            {
              id: 'task-headless-cancel',
              title: '长运行 Headless 任务',
              spec: '等待取消',
              role: 'WORKER',
              dependsOn: [],
              providerId: 'claude',
            },
          ],
        });
        await sendCommand('plan.approve', { runId: 'run-hl-cancel' });
        await waitFor(
          () => headlessStreamTexts.some((t) => t.includes('等待取消')),
          15_000,
          'hanging headless worker started',
        );

        // Temp mcp-*.json should exist while running, then vanish once cancelled
        const filesWhileRunning = await fs.readdir(headlessTmpDir);
        expect(filesWhileRunning.some((f) => f.startsWith('mcp-'))).toBe(true);

        await sendCommand('task.cancel', { taskId: 'task-headless-cancel', reason: '取消测试' });
        await waitFor(
          async () => {
            const files = await fs.readdir(headlessTmpDir).catch(() => []);
            return files.filter((f) => f.startsWith('mcp-')).length === 0;
          },
          10_000,
          'temp mcp config cleaned after STOP_TASK_SESSION',
        );
      } finally {
        wsClient.close();
      }
    }, 90_000);
  });
});
