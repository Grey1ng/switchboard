import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AcpClient,
  FakeAcpServer,
  NdjsonStreamParser,
  isProcessAlive,
  normalizeSessionUpdate,
  type AcpPermissionRequest,
} from './index.js';
import type { AcpNormalizedUpdate } from '@switchboard/contracts';

describe('NdjsonStreamParser', () => {
  it('handles 1-byte UTF-8 split chunks, coalesced frames, CRLF, and non-JSON dirty diagnostic lines', () => {
    const frames: unknown[] = [];
    const diagnostics: string[] = [];
    const parser = new NdjsonStreamParser(
      (msg) => frames.push(msg),
      (line) => diagnostics.push(line),
    );

    const payload = [
      'WARN: startup banner 中文诊断信息',
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: '你好 Switchboard' } }),
      'not-json-at-all {broken',
      JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { seq: 2 } }) +
        '\r\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }),
      'trailing diagnostic line',
    ].join('\n') + '\n';

    const rawBytes = Buffer.from(payload, 'utf8');
    // Feed 1 byte at a time to stress-test multi-byte UTF-8 & frame boundaries
    for (let i = 0; i < rawBytes.length; i++) {
      parser.push(rawBytes.subarray(i, i + 1));
    }
    parser.flush();

    expect(frames).toEqual([
      { jsonrpc: '2.0', id: 1, result: { text: '你好 Switchboard' } },
      { jsonrpc: '2.0', method: 'session/update', params: { seq: 2 } },
      { jsonrpc: '2.0', id: 2, result: { ok: true } },
    ]);
    expect(diagnostics).toEqual([
      'WARN: startup banner 中文诊断信息',
      'not-json-at-all {broken',
      'trailing diagnostic line',
    ]);
  });
});

describe('AcpClient with FakeAcpServer', () => {
  it('completes initialize, newSession, streaming prompt with chunk fragmentation and dirty stdout lines', async () => {
    const diagnostics: string[] = [];
    const updates: AcpNormalizedUpdate[] = [];
    const spawnConfig = FakeAcpServer.createSpawnConfig({
      emitDirtyLines: true,
      fragmentByteSize: 5,
      coalesceUpdates: true,
    });

    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
      onDiagnosticLine: (line) => diagnostics.push(line),
    });
    client.onUpdate((u) => updates.push(u));

    try {
      await client.start();
      const initRes = await client.initialize();
      expect(initRes.protocolVersion).toBe(1);
      expect(initRes.agentInfo?.name).toBe('Fake ACP Server');

      const session = await client.newSession({
        cwd: process.cwd(),
        mcpServers: [{ name: 'switchboard', url: 'http://127.0.0.1:4310/mcp' }],
        model: 'gemini-4-neon-high',
        mode: 'default',
      });
      expect(session.sessionId).toMatch(/^fake-session-/);

      const promptRes = await client.prompt({
        sessionId: session.sessionId,
        content: '实现契约层',
      });
      expect(promptRes.stopReason).toBe('end_turn');

      expect(diagnostics.length).toBeGreaterThan(0);
      expect(updates.some((u) => u.kind === 'thinking')).toBe(true);
      expect(updates.some((u) => u.kind === 'tool_started')).toBe(true);
      expect(updates.some((u) => u.kind === 'tool_completed')).toBe(true);
      expect(updates.some((u) => u.kind === 'assistant_delta' && u.text.includes('实现契约层'))).toBe(true);
    } finally {
      await client.dispose();
    }
  });

  it('handles session/request_permission round-trip and resumes turn after respondPermission', async () => {
    const spawnConfig = FakeAcpServer.createSpawnConfig({
      requirePermission: true,
    });

    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
    });

    const permissionRequests: AcpPermissionRequest[] = [];
    const updates: AcpNormalizedUpdate[] = [];
    client.onUpdate((u) => updates.push(u));
    client.onPermissionRequest((req) => {
      permissionRequests.push(req);
      client.respondPermission({
        requestId: req.requestId,
        decision: 'APPROVE_ONCE',
        optionId: req.options[0]?.optionId ?? 'allow_once',
      });
    });

    try {
      await client.start();
      await client.initialize();
      const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      const result = await client.prompt({
        sessionId: session.sessionId,
        content: 'run dangerous command',
      });

      expect(permissionRequests).toHaveLength(1);
      expect(permissionRequests[0]?.title).toContain('shell');
      expect(updates.some((u) => u.kind === 'permission_requested')).toBe(true);
      expect(updates.some((u) => u.kind === 'assistant_delta' && u.text.includes('PERMISSION_GRANTED'))).toBe(true);
      expect(result.stopReason).toBe('end_turn');
    } finally {
      await client.dispose();
    }
  });

  it('sends session/cancel cleanly', async () => {
    const spawnConfig = FakeAcpServer.createSpawnConfig({
      delayPromptMs: 1500,
    });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
    });

    try {
      await client.start();
      await client.initialize();
      const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      const promptPromise = client.prompt({
        sessionId: session.sessionId,
        content: 'long running task',
      });
      await new Promise((r) => setTimeout(r, 80));
      await client.cancel({ sessionId: session.sessionId });
      const res = await promptPromise;
      expect(res.stopReason).toBe('cancelled');
    } finally {
      await client.dispose();
    }
  });

  it('applies promptTimeoutMs only to session/prompt while initialize/newSession keep requestTimeoutMs', async () => {
    const spawnConfig = FakeAcpServer.createSpawnConfig({ delayPromptMs: 3400 });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
      requestTimeoutMs: 3000,
      promptTimeoutMs: 9000,
    });

    try {
      await client.start();
      const initRes = await client.initialize();
      expect(initRes.protocolVersion).toBe(1);
      const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      expect(session.sessionId).toMatch(/^fake-session-/);

      const startedAt = Date.now();
      const promptRes = await client.prompt({
        sessionId: session.sessionId,
        content: 'long running prompt',
      });
      expect(promptRes.stopReason).toBe('end_turn');
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3200);
    } finally {
      await client.dispose();
    }
  });

  it('rejects session/prompt after promptTimeoutMs when the CLI exceeds the prompt timeout', async () => {
    const spawnConfig = FakeAcpServer.createSpawnConfig({ delayPromptMs: 600 });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
      requestTimeoutMs: 5000,
      promptTimeoutMs: 100,
    });

    try {
      await client.start();
      await client.initialize();
      const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      await expect(
        client.prompt({ sessionId: session.sessionId, content: 'slow prompt' }),
      ).rejects.toThrow(/session\/prompt.*timed out after 100ms/u);
    } finally {
      await client.dispose();
    }
  });

  it('kills entire Windows process tree on dispose() leaving no lingering grandchild and releasing directory handle', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-acp-tree-中文-'));
    const pidFile = path.join(tempDir, 'grandchild.pid');

    const spawnConfig = FakeAcpServer.createSpawnConfig({
      spawnGrandchildCwd: tempDir,
      grandchildPidFile: pidFile,
    });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
    });

    await client.start();
    await client.initialize();
    const session = await client.newSession({ cwd: tempDir, mcpServers: [] });
    await client.prompt({ sessionId: session.sessionId, content: 'spawn-grandchild' });

    const grandchildPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const parentPid = client.pid;
    expect(parentPid).toBeTypeOf('number');

    await client.dispose();

    // Give OS a tiny moment if needed, then verify both parent & grandchild are dead
    await new Promise((r) => setTimeout(r, 150));
    expect(isProcessAlive(grandchildPid)).toBe(false);
    if (parentPid) {
      expect(isProcessAlive(parentPid)).toBe(false);
    }

    // Directory held as CWD by grandchild must now be removable without EBUSY
    await fs.rm(tempDir, { recursive: true, force: true });
    await expect(fs.access(tempDir)).rejects.toThrow();
  });

  it('supports session/new configOptions, session/set_config_option, and session/set_model', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-acp-cfg-'));
    const recordFile = path.join(tempDir, 'config-changes.jsonl');
    const spawnConfig = FakeAcpServer.createSpawnConfig({
      recordConfigChangesFile: recordFile,
    });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
    });

    try {
      await client.start();
      await client.initialize();
      const session = await client.newSession({ cwd: tempDir, mcpServers: [] });
      expect(Array.isArray(session.configOptions)).toBe(true);
      expect((session.configOptions as Array<{ id: string }>).map((o) => o.id)).toEqual([
        'model',
        'thought_level',
      ]);

      const setModelOpt = await client.setConfigOption({
        sessionId: session.sessionId,
        configId: 'model',
        value: 'gemini-4-carbon',
      });
      expect(setModelOpt.ok).toBe(true);
      expect(setModelOpt.value).toBe('gemini-4-carbon');

      const setEffortOpt = await client.setConfigOption({
        sessionId: session.sessionId,
        configId: 'thought_level',
        value: 'xhigh',
      });
      expect(setEffortOpt.ok).toBe(true);
      expect(setEffortOpt.value).toBe('xhigh');

      const legacySetModel = await client.setModel({
        sessionId: session.sessionId,
        modelId: 'gemini-helium',
      });
      expect(legacySetModel.ok).toBe(true);

      const recorded = (await fs.readFile(recordFile, 'utf8'))
        .trim()
        .split(/\r?\n/u)
        .map((line) => JSON.parse(line) as { method: string; configId?: string; value?: string; modelId?: string });
      expect(recorded).toHaveLength(3);
      expect(recorded[0]).toMatchObject({
        method: 'session/set_config_option',
        configId: 'model',
        value: 'gemini-4-carbon',
      });
      expect(recorded[1]).toMatchObject({
        method: 'session/set_config_option',
        configId: 'thought_level',
        value: 'xhigh',
      });
      expect(recorded[2]).toMatchObject({
        method: 'session/set_model',
        modelId: 'gemini-helium',
      });
    } finally {
      await client.dispose();
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('normalizes available_commands_update, usage_update, and config_option_update without leaking raw JSON noise', async () => {
    const now = '2026-12-27T15:10:00.000Z';

    const cmdUpdates = normalizeSessionUpdate(
      {
        sessionId: 's-norm',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: '压缩上下文', input: { hint: '<focus>' } },
            { name: 'review', description: '审查改动' },
            { name: '' },
          ],
        },
      },
      now,
    );
    expect(cmdUpdates).toEqual([
      {
        sessionId: 's-norm',
        kind: 'commands_updated',
        commands: [
          { name: 'compact', description: '压缩上下文', inputHint: '<focus>', source: 'acp' },
          { name: 'review', description: '审查改动', source: 'acp' },
        ],
        timestamp: now,
      },
    ]);

    expect(
      normalizeSessionUpdate(
        {
          sessionId: 's-norm',
          update: { sessionUpdate: 'usage_update', usedTokens: 4096.8, contextWindow: 128000 },
        },
        now,
      ),
    ).toEqual([
      {
        sessionId: 's-norm',
        kind: 'usage_updated',
        used: 4096,
        size: 128000,
        timestamp: now,
      },
    ]);

    // Invalid size <= 0 must be ignored rather than leaking as raw
    expect(
      normalizeSessionUpdate(
        {
          sessionId: 's-norm',
          update: { sessionUpdate: 'usage_update', used: 100, size: 0 },
        },
        now,
      ),
    ).toEqual([]);

    expect(
      normalizeSessionUpdate(
        {
          sessionId: 's-norm',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }],
          },
        },
        now,
      ),
    ).toEqual([
      {
        sessionId: 's-norm',
        kind: 'config_updated',
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }],
        timestamp: now,
      },
    ]);

    // End-to-end with FakeAcpServer emitting all 3 protocol frames + streaming cancel
    const spawnConfig = FakeAcpServer.createSpawnConfig({
      availableCommands: [{ name: 'compact', description: '压缩历史', input: { hint: '<topic>' } }],
      emitConfigOptionUpdate: true,
      usageUpdate: { used: 2048, size: 65536 },
      delayPromptMs: 1500,
      streamBeforeDelayChunks: ['部分输出-1，', '部分输出-2'],
    });
    const client = new AcpClient({
      command: spawnConfig.command,
      args: spawnConfig.args,
      env: spawnConfig.env,
    });
    const received: AcpNormalizedUpdate[] = [];
    client.onUpdate((u) => received.push(u));

    try {
      await client.start();
      await client.initialize();
      const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      const promptPromise = client.prompt({ sessionId: session.sessionId, content: '长回复测试' });
      await new Promise((r) => setTimeout(r, 120));
      await client.cancel({ sessionId: session.sessionId });
      const res = await promptPromise;

      expect(res.stopReason).toBe('cancelled');
      expect(received.some((u) => u.kind === 'commands_updated')).toBe(true);
      expect(received.some((u) => u.kind === 'config_updated')).toBe(true);
      expect(
        received
          .filter((u): u is Extract<AcpNormalizedUpdate, { kind: 'assistant_delta' }> => u.kind === 'assistant_delta')
          .map((u) => u.text)
          .join(''),
      ).toBe('部分输出-1，部分输出-2');
    } finally {
      await client.dispose();
    }
  });
});
