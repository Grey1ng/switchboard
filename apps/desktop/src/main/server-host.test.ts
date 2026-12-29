import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EmbeddedServerHost,
  killProcessTree,
  parseReadyLine,
  redactSensitiveText,
  resolveServerPaths,
} from './server-host.js';

describe('EmbeddedServerHost helpers & lifecycle', () => {
  const tempDirs: string[] = [];
  const activeHosts: EmbeddedServerHost[] = [];
  const activeServers: net.Server[] = [];

  afterEach(async () => {
    for (const host of activeHosts.splice(0)) {
      await host.stop().catch(() => undefined);
    }
    for (const srv of activeServers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  });

  it('parses valid SWITCHBOARD_READY lines and rejects malformed or unrelated lines', () => {
    const valid = parseReadyLine(
      'SWITCHBOARD_READY:{"baseUrl":"http://127.0.0.1:4310","wsUrl":"ws://127.0.0.1:4310/ws","port":4310,"token":"secret-abc-123"}',
    );
    expect(valid).toEqual({
      baseUrl: 'http://127.0.0.1:4310',
      wsUrl: 'ws://127.0.0.1:4310/ws',
      port: 4310,
      token: 'secret-abc-123',
    });

    expect(parseReadyLine('Switchboard server listening on http://127.0.0.1:4310')).toBeNull();
    expect(parseReadyLine('SWITCHBOARD_READY:{invalid json')).toBeNull();
    expect(parseReadyLine('SWITCHBOARD_READY:{"baseUrl":"http://127.0.0.1:4310","port":0}')).toBeNull();
  });

  it('redacts tokens and Bearer credentials across all log formats', () => {
    const token = 'a1b2c3d4e5f6g7h8i9j0';
    expect(redactSensitiveText(`Access token: ${token}`)).toBe('Access token: [REDACTED]');
    expect(redactSensitiveText(`Authorization: Bearer ${token}`)).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactSensitiveText(`http://127.0.0.1:4310/?serverUrl=x&token=${token}&a=1`)).toBe(
      'http://127.0.0.1:4310/?serverUrl=x&token=[REDACTED]&a=1',
    );
    expect(
      redactSensitiveText(`SWITCHBOARD_READY:{"baseUrl":"http://127.0.0.1:4310","token":"${token}"}`),
    ).toBe('SWITCHBOARD_READY:{"baseUrl":"http://127.0.0.1:4310","token":"[REDACTED]"}');
    expect(redactSensitiveText(`raw leaked ${token} value`, [token])).toBe(
      'raw leaked [REDACTED] value',
    );
  });

  it('resolves packaged and development paths accurately', () => {
    const packaged = resolveServerPaths({
      isPackaged: true,
      resourcesPath: 'C:\\Program Files\\Switchboard\\resources',
    });
    expect(packaged.nodeBin).toBe(
      path.join('C:\\Program Files\\Switchboard\\resources', 'node', 'node.exe'),
    );
    expect(packaged.serverEntry).toBe(
      path.join(
        'C:\\Program Files\\Switchboard\\resources',
        'server',
        'apps',
        'server',
        'dist',
        'cli.js',
      ),
    );
    expect(packaged.webDistDir).toBe(path.join('C:\\Program Files\\Switchboard\\resources', 'web'));

    const dev = resolveServerPaths({
      isPackaged: false,
      repoRoot: 'E:\\repo',
      env: { SWITCHBOARD_NODE_BIN: 'C:\\custom\\node.exe' },
    });
    expect(dev.nodeBin).toBe('C:\\custom\\node.exe');
    expect(dev.serverEntry).toBe(path.join('E:\\repo', 'apps', 'server', 'dist', 'cli.js'));
    expect(dev.webDistDir).toBe(path.join('E:\\repo', 'apps', 'web', 'dist'));
  });

  it('throws clear Chinese error when serverEntry does not exist', async () => {
    const host = new EmbeddedServerHost({
      nodeBin: process.execPath,
      serverEntry: path.join(os.tmpdir(), 'does-not-exist-switchboard-cli.js'),
    });
    await expect(host.start()).rejects.toThrow(/未找到 Switchboard 服务端入口文件/u);
  });

  it('handshakes with auto-incremented port, redacts logs, and exits gracefully via stdin EOF', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-host-graceful-'));
    tempDirs.push(tempDir);

    // Occupy an ephemeral port so the child must auto-increment to preferredPort + 1.
    const blocker = net.createServer();
    activeServers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;

    const stubEntry = path.join(tempDir, 'stub-server.mjs');
    await fs.writeFile(
      stubEntry,
      [
        `import net from 'node:net';`,
        `const preferred = Number(process.env.SWITCHBOARD_PORT || 4310);`,
        `const token = 'super-secret-token-99887766';`,
        `const srv = net.createServer();`,
        `async function bindFrom(port) {`,
        `  for (let p = port; p < port + 10; p++) {`,
        `    try {`,
        `      await new Promise((res, rej) => {`,
        `        srv.once('error', rej);`,
        `        srv.listen(p, '127.0.0.1', () => { srv.off('error', rej); res(); });`,
        `      });`,
        `      return p;`,
        `    } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }`,
        `  }`,
        `  throw new Error('no free port');`,
        `}`,
        `const boundPort = await bindFrom(preferred);`,
        `console.log('Access token: ' + token);`,
        `console.log('Quick connect URL: http://127.0.0.1:' + boundPort + '/?token=' + token);`,
        `console.log('SWITCHBOARD_READY:' + JSON.stringify({`,
        `  baseUrl: 'http://127.0.0.1:' + boundPort,`,
        `  wsUrl: 'ws://127.0.0.1:' + boundPort + '/ws',`,
        `  port: boundPort,`,
        `  token,`,
        `}));`,
        `if (process.env.SWITCHBOARD_EXIT_ON_STDIN_EOF === '1') {`,
        `  process.stdin.resume();`,
        `  process.stdin.once('end', () => srv.close(() => process.exit(0)));`,
        `  process.stdin.once('close', () => srv.close(() => process.exit(0)));`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    const killSpy = vi.fn(async (pid: number) => killProcessTree(pid));
    const host = new EmbeddedServerHost({
      nodeBin: process.execPath,
      serverEntry: stubEntry,
      preferredPort: occupiedPort,
      startupTimeoutMs: 10_000,
      shutdownGraceMs: 4_000,
      killTreeFn: killSpy,
    });
    activeHosts.push(host);

    const ready = await host.start();
    expect(ready.port).toBeGreaterThan(occupiedPort);
    expect(ready.token).toBe('super-secret-token-99887766');
    expect(host.isRunning()).toBe(true);

    // Every captured diagnostic log line must have zero raw token exposure.
    const logs = host.getLogs().join('\n');
    expect(logs).not.toContain('super-secret-token-99887766');
    expect(logs).toContain('[REDACTED]');

    // Graceful stop closes stdin -> child exits cleanly without needing forced tree kill.
    await host.stop();
    expect(host.isRunning()).toBe(false);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('falls back to process-tree kill when child ignores stdin EOF shutdown', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sb-host-killtree-'));
    tempDirs.push(tempDir);

    const stubEntry = path.join(tempDir, 'stub-hung.mjs');
    await fs.writeFile(
      stubEntry,
      [
        `const token = 'hung-token-123456';`,
        `console.log('SWITCHBOARD_READY:' + JSON.stringify({`,
        `  baseUrl: 'http://127.0.0.1:49991',`,
        `  wsUrl: 'ws://127.0.0.1:49991/ws',`,
        `  port: 49991,`,
        `  token,`,
        `}));`,
        `process.on('SIGTERM', () => {});`,
        `setInterval(() => {}, 60_000);`,
      ].join('\n'),
      'utf8',
    );

    const killSpy = vi.fn(async (pid: number) => killProcessTree(pid));
    const host = new EmbeddedServerHost({
      nodeBin: process.execPath,
      serverEntry: stubEntry,
      startupTimeoutMs: 10_000,
      shutdownGraceMs: 250,
      killTreeFn: killSpy,
    });
    activeHosts.push(host);

    await host.start();
    const pid = host.getPid();
    expect(pid).toBeGreaterThan(0);

    await host.stop();
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith(pid);
    expect(host.isRunning()).toBe(false);
  });
});
