import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DesktopUpdater,
  buildApplyUpdateScript,
  compareSemver,
  detectInstallKind,
  isAllowedUpdateDownloadUrl,
  normalizeAssetNameForHash,
  parseSha256Sums,
} from './updater.js';
import type { DesktopUpdateState } from '../shared/bridge-types.js';

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

describe('updater 纯函数与安全校验', () => {
  it('compareSemver 正确比较语义化版本并容错非法版本', () => {
    expect(compareSemver('v0.1.2', '0.1.1')).toBeGreaterThan(0);
    expect(compareSemver('0.1.10', '0.1.2')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareSemver('v0.1.2', '0.1.2')).toBe(0);
    expect(compareSemver('0.1.1', '0.1.2')).toBeLessThan(0);
    expect(compareSemver('invalid', '0.1.1')).toBeLessThan(0);
    expect(compareSemver('bad-a', 'bad-b')).toBe(0);
  });

  it('normalizeAssetNameForHash 与 parseSha256Sums 兼容空格与点号差异', () => {
    const hash = 'a'.repeat(64);
    const portableHash = 'b'.repeat(64);
    const sumsText = [
      `${hash}  Switchboard Setup 0.1.2.exe`,
      `${portableHash} *Switchboard-0.1.2-win-x64-portable.zip`,
      'not-a-valid-line',
    ].join('\n');

    const map = parseSha256Sums(sumsText);
    expect(normalizeAssetNameForHash('Switchboard Setup 0.1.2.exe')).toBe(
      normalizeAssetNameForHash('Switchboard.Setup.0.1.2.exe'),
    );
    expect(map.get(normalizeAssetNameForHash('Switchboard.Setup.0.1.2.exe'))).toBe(hash);
    expect(map.get(normalizeAssetNameForHash('Switchboard-0.1.2-win-x64-portable.zip'))).toBe(
      portableHash,
    );
  });

  it('detectInstallKind 精准区分 dev / nsis / portable', async () => {
    const nsisDir = await makeTempDir('sb-updater-nsis-');
    await fs.writeFile(path.join(nsisDir, 'Uninstall Switchboard.exe'), 'stub', 'utf8');
    const portableDir = await makeTempDir('sb-updater-portable-');

    expect(
      detectInstallKind({
        isPackaged: false,
        execPath: path.join(nsisDir, 'Switchboard.exe'),
      }),
    ).toBe('dev');
    expect(
      detectInstallKind({
        isPackaged: true,
        execPath: path.join(nsisDir, 'Switchboard.exe'),
      }),
    ).toBe('nsis');
    expect(
      detectInstallKind({
        isPackaged: true,
        execPath: path.join(portableDir, 'Switchboard.exe'),
      }),
    ).toBe('portable');
  });

  it('isAllowedUpdateDownloadUrl 强制生产 HTTPS 与 GitHub 域名白名单', () => {
    expect(
      isAllowedUpdateDownloadUrl(
        'https://github.com/Grey1ng/switchboard/releases/download/v0.1.2/Switchboard.Setup.0.1.2.exe',
      ),
    ).toBe(true);
    expect(
      isAllowedUpdateDownloadUrl(
        'https://objects.githubusercontent.com/github-production-release-asset/123',
      ),
    ).toBe(true);
    expect(isAllowedUpdateDownloadUrl('http://github.com/Grey1ng/switchboard')).toBe(false);
    expect(isAllowedUpdateDownloadUrl('https://evil-github.com/file.exe')).toBe(false);
    expect(isAllowedUpdateDownloadUrl('https://example.com/file.exe')).toBe(false);
    expect(isAllowedUpdateDownloadUrl('not-a-url')).toBe(false);
    // 允许自定义回环白名单用于本地 Mock 测试
    expect(isAllowedUpdateDownloadUrl('http://127.0.0.1:4321/a.exe', ['127.0.0.1'])).toBe(true);
    expect(isAllowedUpdateDownloadUrl('http://evil.local/a.exe', ['127.0.0.1'])).toBe(false);
  });

  it('buildApplyUpdateScript 正确处理中文与空格路径、无引号 /S /D= 且含失败回退向导', () => {
    const script = buildApplyUpdateScript({
      oldPid: 43210,
      installerPath: 'C:\\Users\\测试 用户\\AppData\\Local\\Temp\\Switchboard.Setup.0.1.2.exe',
      installDir: 'C:\\Users\\测试 用户\\AppData\\Local\\Programs\\Switchboard\\',
      exePath: 'C:\\Users\\测试 用户\\AppData\\Local\\Programs\\Switchboard\\Switchboard.exe',
      scriptPath: 'C:\\Users\\测试 用户\\AppData\\Local\\Temp\\apply-update.ps1',
    });

    expect(script).toContain("$oldPid = 43210");
    // 去掉尾部反斜杠
    expect(script).toContain(
      "$installDir = 'C:\\Users\\测试 用户\\AppData\\Local\\Programs\\Switchboard'",
    );
    // 必须是单个字符串 "/S /D=$installDir"，不能有双引号包裹 $installDir
    expect(script).toContain('-ArgumentList "/S /D=$installDir"');
    expect(script).not.toContain('/D="$installDir"');
    expect(script).not.toContain("/D='$installDir'");
    // 退出码 0 自动重启，非 0 回退弹出可视向导
    expect(script).toContain('Start-Process -FilePath $exePath');
    expect(script).toContain('Start-Process -FilePath $installer');
  });
});

describe('DesktopUpdater 端到端 Mock HTTP 状态机', () => {
  it('检查更新携带 User-Agent / Accept，正确区分 available / up-to-date，静默错误回 idle、手动错误回 error', async () => {
    const workDir = await makeTempDir('sb-updater-check-');
    const seenHeaders: Array<{ ua?: string; accept?: string }> = [];
    let mode: 'newer' | 'same' | 'error' = 'newer';

    const { baseUrl } = await startMockServer((req, res) => {
      seenHeaders.push({
        ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
      });
      if (mode === 'error') {
        res.statusCode = 500;
        res.end('internal error');
        return;
      }
      const version = mode === 'newer' ? '0.1.2' : '0.1.1';
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          tag_name: `v${version}`,
          draft: false,
          prerelease: false,
          html_url: `https://github.com/Grey1ng/switchboard/releases/tag/v${version}`,
          body: '修复自动更新体验\n优化侧栏项目树',
          assets: [
            {
              name: `Switchboard.Setup.${version}.exe`,
              size: 1024,
              browser_download_url: `${baseUrl}/download/Switchboard.Setup.${version}.exe`,
            },
            {
              name: 'SHA256SUMS.txt',
              size: 128,
              browser_download_url: `${baseUrl}/download/SHA256SUMS.txt`,
            },
          ],
        }),
      );
    });

    const updater = new DesktopUpdater({
      currentVersion: '0.1.1',
      installKind: 'nsis',
      stateFilePath: path.join(workDir, 'updater-state.json'),
      tempDir: path.join(workDir, 'temp'),
      execPath: path.join(workDir, 'app', 'Switchboard.exe'),
      releaseApiUrl: `${baseUrl}/releases/latest`,
      allowedDownloadHosts: ['127.0.0.1'],
    });

    const available = await updater.checkForUpdates({ manual: false });
    expect(available.status).toBe('available');
    expect(available.latestVersion).toBe('0.1.2');
    expect(available.assetName).toBe('Switchboard.Setup.0.1.2.exe');
    expect(seenHeaders[0]?.ua).toBe('Switchboard/0.1.1');
    expect(seenHeaders[0]?.accept).toContain('application/vnd.github+json');

    mode = 'same';
    const upToDate = await updater.checkForUpdates({ manual: true });
    expect(upToDate.status).toBe('up-to-date');

    mode = 'error';
    const silentFail = await updater.checkForUpdates({ manual: false });
    expect(silentFail.status).toBe('idle');
    expect(silentFail.errorMessage).toBeUndefined();

    const manualFail = await updater.checkForUpdates({ manual: true });
    expect(manualFail.status).toBe('error');
    expect(manualFail.errorMessage).toBeTruthy();

    updater.dispose();
  });

  it('跳过版本与自动检查开关持久化；静默检查尊重跳过，手动检查仍返回 available', async () => {
    const workDir = await makeTempDir('sb-updater-persist-');
    const stateFilePath = path.join(workDir, 'updater-state.json');

    const { baseUrl } = await startMockServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          tag_name: 'v0.1.2',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
          body: '新版本说明',
          assets: [
            {
              name: 'Switchboard.Setup.0.1.2.exe',
              size: 100,
              browser_download_url: `${baseUrl}/download/Switchboard.Setup.0.1.2.exe`,
            },
            {
              name: 'SHA256SUMS.txt',
              size: 100,
              browser_download_url: `${baseUrl}/download/SHA256SUMS.txt`,
            },
          ],
        }),
      );
    });

    const createInstance = () =>
      new DesktopUpdater({
        currentVersion: '0.1.1',
        installKind: 'nsis',
        stateFilePath,
        tempDir: path.join(workDir, 'temp'),
        execPath: path.join(workDir, 'app', 'Switchboard.exe'),
        releaseApiUrl: `${baseUrl}/releases/latest`,
        allowedDownloadHosts: ['127.0.0.1'],
      });

    const first = createInstance();
    await first.checkForUpdates({ manual: false });
    await first.skipVersion('0.1.2');
    await first.setAutoCheck(false);
    first.dispose();

    const second = createInstance();
    expect(second.getState().skippedVersion).toBe('0.1.2');
    expect(second.getState().autoCheckEnabled).toBe(false);

    const silentState = await second.checkForUpdates({ manual: false });
    expect(silentState.status).toBe('idle');

    const manualState = await second.checkForUpdates({ manual: true });
    expect(manualState.status).toBe('available');
    expect(manualState.latestVersion).toBe('0.1.2');
    second.dispose();
  });

  it('支持 302 重定向流式下载、进度推送、SHA-256 校验通过原子重命名，并按序交棒写 UTF-8 BOM 脚本', async () => {
    const workDir = await makeTempDir('sb-updater-ok-中文-');
    const tempDir = path.join(workDir, 'temp');
    const installDir = path.join(workDir, '安装 目录', 'Switchboard');
    const exePath = path.join(installDir, 'Switchboard.exe');
    const payload = Buffer.alloc(64 * 1024, 0x5a);
    const payloadHash = sha256Hex(payload);

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.2',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
            body: '支持一键自动更新',
            assets: [
              {
                name: 'Switchboard.Setup.0.1.2.exe',
                size: payload.length,
                browser_download_url: `${baseUrl}/redirect/setup`,
              },
              {
                name: 'SHA256SUMS.txt',
                size: 120,
                browser_download_url: `${baseUrl}/assets/SHA256SUMS.txt`,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/redirect/setup') {
        res.statusCode = 302;
        res.setHeader('Location', `${baseUrl}/assets/Switchboard.Setup.0.1.2.exe`);
        res.end();
        return;
      }
      if (req.url === '/assets/Switchboard.Setup.0.1.2.exe') {
        res.setHeader('Content-Length', String(payload.length));
        const half = Math.floor(payload.length / 2);
        res.write(payload.subarray(0, half));
        setTimeout(() => {
          res.end(payload.subarray(half));
        }, 20);
        return;
      }
      if (req.url === '/assets/SHA256SUMS.txt') {
        // 故意用空格命名，验证与点号命名归一化匹配
        res.end(`${payloadHash}  Switchboard Setup 0.1.2.exe\n`);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });

    const states: DesktopUpdateState[] = [];
    const callOrder: string[] = [];
    let launchedScriptPath = '';

    const updater = new DesktopUpdater({
      currentVersion: '0.1.1',
      installKind: 'nsis',
      stateFilePath: path.join(workDir, 'updater-state.json'),
      tempDir,
      execPath: exePath,
      pid: 98765,
      releaseApiUrl: `${baseUrl}/releases/latest`,
      allowedDownloadHosts: ['127.0.0.1'],
      onStateChange: (s) => states.push({ ...s }),
      prepareForQuit: async () => {
        callOrder.push('prepareForQuit');
      },
      launchDetachedScript: (scriptPath) => {
        launchedScriptPath = scriptPath;
        callOrder.push('launchDetachedScript');
      },
      requestAppQuit: () => {
        callOrder.push('requestAppQuit');
      },
    });

    await updater.checkForUpdates({ manual: true });
    const readyState = await updater.downloadUpdate();
    expect(readyState.status).toBe('ready');
    expect(readyState.percent).toBe(100);
    expect(readyState.downloadedFilePath).toBe(path.join(tempDir, 'Switchboard.Setup.0.1.2.exe'));

    // .part 已被原子重命名，最终文件完整存在
    const finalContent = await fs.readFile(readyState.downloadedFilePath!);
    expect(finalContent.equals(payload)).toBe(true);
    await expect(fs.stat(`${readyState.downloadedFilePath!}.part`)).rejects.toThrow();

    // 状态序列经历 downloading -> verifying -> ready
    expect(states.some((s) => s.status === 'downloading')).toBe(true);
    expect(states.some((s) => s.status === 'verifying')).toBe(true);
    expect(states.some((s) => s.status === 'ready')).toBe(true);

    // 交棒安装与 UTF-8 BOM 检查
    const installResult = await updater.installAndRestart();
    expect(installResult).toEqual({ ok: true });
    expect(callOrder).toEqual(['prepareForQuit', 'launchDetachedScript', 'requestAppQuit']);

    const scriptRaw = await fs.readFile(launchedScriptPath);
    expect(Array.from(scriptRaw.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const scriptText = scriptRaw.subarray(3).toString('utf8');
    expect(scriptText).toContain(`$oldPid = 98765`);
    expect(scriptText).toContain(`$installDir = '${installDir}'`);
    expect(scriptText).toContain('-ArgumentList "/S /D=$installDir"');

    updater.dispose();
  });

  it('SHA-256 篡改、缺少 SHA256SUMS.txt、非白名单域名重定向均中止并删除 .part 进入 error', async () => {
    const workDir = await makeTempDir('sb-updater-sec-');
    const tempDir = path.join(workDir, 'temp');
    const payload = Buffer.from('fake-installer-bytes-v0.1.2');
    let scenario: 'bad-hash' | 'missing-sums' | 'bad-redirect' = 'bad-hash';

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === '/releases/latest') {
        const assets: Array<{ name: string; size: number; browser_download_url: string }> = [
          {
            name: 'Switchboard.Setup.0.1.2.exe',
            size: payload.length,
            browser_download_url:
              scenario === 'bad-redirect'
                ? `${baseUrl}/bad-redirect`
                : `${baseUrl}/assets/Switchboard.Setup.0.1.2.exe`,
          },
        ];
        if (scenario !== 'missing-sums') {
          assets.push({
            name: 'SHA256SUMS.txt',
            size: 120,
            browser_download_url: `${baseUrl}/assets/SHA256SUMS.txt`,
          });
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.2',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
            body: '',
            assets,
          }),
        );
        return;
      }
      if (req.url === '/bad-redirect') {
        res.statusCode = 302;
        res.setHeader('Location', 'https://evil.example.com/Switchboard.Setup.0.1.2.exe');
        res.end();
        return;
      }
      if (req.url === '/assets/Switchboard.Setup.0.1.2.exe') {
        res.setHeader('Content-Length', String(payload.length));
        res.end(payload);
        return;
      }
      if (req.url === '/assets/SHA256SUMS.txt') {
        res.end(`${'f'.repeat(64)}  Switchboard.Setup.0.1.2.exe\n`);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const runScenario = async (next: typeof scenario) => {
      scenario = next;
      const updater = new DesktopUpdater({
        currentVersion: '0.1.1',
        installKind: 'nsis',
        stateFilePath: path.join(workDir, `state-${next}.json`),
        tempDir,
        execPath: path.join(workDir, 'app', 'Switchboard.exe'),
        releaseApiUrl: `${baseUrl}/releases/latest`,
        allowedDownloadHosts: ['127.0.0.1'],
      });
      await updater.checkForUpdates({ manual: true });
      const result = await updater.downloadUpdate();
      expect(result.status).toBe('error');
      expect(result.downloadedFilePath).toBeUndefined();
      // 不应残留 .part 或最终 .exe
      const entries = await fs.readdir(tempDir).catch(() => []);
      expect(entries.filter((f) => f.endsWith('.part') || f.endsWith('.exe'))).toEqual([]);
      updater.dispose();
    };

    await runScenario('bad-hash');
    await runScenario('missing-sums');
    await runScenario('bad-redirect');
  });

  it('cancelDownload 中断在途流并删除 .part，状态恢复为 available；便携版拒绝静默安装', async () => {
    const workDir = await makeTempDir('sb-updater-cancel-');
    const tempDir = path.join(workDir, 'temp');
    let openResponse: http.ServerResponse | undefined;
    let resolveFirstChunkSent!: () => void;
    const firstChunkSent = new Promise<void>((resolve) => {
      resolveFirstChunkSent = resolve;
    });

    const { baseUrl } = await startMockServer((req, res) => {
      if (req.url === '/releases/latest') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.2',
            draft: false,
            prerelease: false,
            html_url: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.1.2',
            body: '',
            assets: [
              {
                name: 'Switchboard.Setup.0.1.2.exe',
                size: 1024 * 1024,
                browser_download_url: `${baseUrl}/slow.exe`,
              },
              {
                name: 'SHA256SUMS.txt',
                size: 100,
                browser_download_url: `${baseUrl}/SHA256SUMS.txt`,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/slow.exe') {
        openResponse = res;
        res.setHeader('Content-Length', String(1024 * 1024));
        res.write(Buffer.alloc(4096, 1));
        resolveFirstChunkSent();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const updater = new DesktopUpdater({
      currentVersion: '0.1.1',
      installKind: 'nsis',
      stateFilePath: path.join(workDir, 'state.json'),
      tempDir,
      execPath: path.join(workDir, 'app', 'Switchboard.exe'),
      releaseApiUrl: `${baseUrl}/releases/latest`,
      allowedDownloadHosts: ['127.0.0.1'],
    });

    await updater.checkForUpdates({ manual: true });
    const downloadPromise = updater.downloadUpdate();
    await firstChunkSent;
    const cancelledState = await updater.cancelDownload();
    await downloadPromise;
    (openResponse as http.ServerResponse | undefined)?.destroy();

    expect(cancelledState.status).toBe('available');
    const entries = await fs.readdir(tempDir).catch(() => []);
    expect(entries.filter((f) => f.endsWith('.part'))).toEqual([]);
    updater.dispose();

    // 便携版拒绝静默安装
    const prepareSpy = vi.fn(async () => undefined);
    const launchSpy = vi.fn();
    const portableUpdater = new DesktopUpdater({
      currentVersion: '0.1.1',
      installKind: 'portable',
      stateFilePath: path.join(workDir, 'state-portable.json'),
      tempDir,
      execPath: path.join(workDir, 'portable', 'Switchboard.exe'),
      prepareForQuit: prepareSpy,
      launchDetachedScript: launchSpy,
    });
    const res = await portableUpdater.installAndRestart();
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(launchSpy).not.toHaveBeenCalled();
    portableUpdater.dispose();
  });

  it('忽略 draft/prerelease，支持 skipVersion("") 取消跳过，并清理超 24h 残留临时文件', async () => {
    const workDir = await makeTempDir('sb-updater-extra-');
    const tempDir = path.join(workDir, 'temp');
    await fs.mkdir(tempDir, { recursive: true });
    const oldPart = path.join(tempDir, 'stale.exe.part');
    const freshPart = path.join(tempDir, 'fresh.exe.part');
    await fs.writeFile(oldPart, 'old', 'utf8');
    await fs.writeFile(freshPart, 'fresh', 'utf8');
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(oldPart, twoDaysAgo, twoDaysAgo);

    let prerelease = true;
    const { baseUrl } = await startMockServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          tag_name: 'v0.2.0',
          draft: false,
          prerelease,
          html_url: 'https://github.com/Grey1ng/switchboard/releases/tag/v0.2.0',
          body: '',
          assets: [
            {
              name: 'Switchboard.Setup.0.2.0.exe',
              size: 128,
              browser_download_url: `${baseUrl}/setup.exe`,
            },
            {
              name: 'SHA256SUMS.txt',
              size: 64,
              browser_download_url: `${baseUrl}/SHA256SUMS.txt`,
            },
          ],
        }),
      );
    });

    const updater = new DesktopUpdater({
      currentVersion: '0.1.1',
      installKind: 'nsis',
      stateFilePath: path.join(workDir, 'state.json'),
      tempDir,
      execPath: path.join(workDir, 'app', 'Switchboard.exe'),
      releaseApiUrl: `${baseUrl}/releases/latest`,
      allowedDownloadHosts: ['127.0.0.1'],
    });

    await updater.cleanupStaleTempFiles();
    await expect(fs.stat(oldPart)).rejects.toThrow();
    await expect(fs.stat(freshPart)).resolves.toBeTruthy();

    const preState = await updater.checkForUpdates({ manual: true });
    expect(preState.status).toBe('up-to-date');

    prerelease = false;
    const availState = await updater.checkForUpdates({ manual: true });
    expect(availState.status).toBe('available');
    await updater.skipVersion('0.2.0');
    expect(updater.getState().status).toBe('idle');
    expect(updater.getState().skippedVersion).toBe('0.2.0');

    const unskipped = await updater.skipVersion('');
    expect(unskipped.skippedVersion).toBeUndefined();
    expect(unskipped.status).toBe('available');
    updater.dispose();
  });
});
