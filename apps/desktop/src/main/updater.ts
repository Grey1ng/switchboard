import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { DesktopInstallKind, DesktopUpdateState } from '../shared/bridge-types.js';

export const DEFAULT_RELEASE_API_URL =
  'https://api.github.com/repos/Grey1ng/switchboard/releases/latest';
export const DEFAULT_RELEASES_PAGE_URL = 'https://github.com/Grey1ng/switchboard/releases';
export const DEFAULT_ALLOWED_DOWNLOAD_HOSTS: readonly string[] = [
  'github.com',
  '*.githubusercontent.com',
];

const DEFAULT_CHECK_TIMEOUT_MS = 15_000;
const PROGRESS_THROTTLE_MS = 150;
const MAX_REDIRECTS = 5;
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface PersistedUpdaterConfig {
  autoCheckEnabled: boolean;
  skippedVersion?: string;
}

interface GitHubReleaseAsset {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
}

interface GitHubReleaseResponse {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  body?: unknown;
  assets?: unknown;
}

interface PendingReleaseInfo {
  version: string;
  releaseUrl: string;
  releaseNotes?: string;
  assetName?: string;
  assetSizeBytes?: number;
  installerUrl?: string;
  sha256SumsUrl?: string;
}

export interface DesktopUpdaterOptions {
  currentVersion: string;
  installKind: DesktopInstallKind;
  stateFilePath: string;
  tempDir: string;
  execPath: string;
  pid?: number;
  releaseApiUrl?: string;
  allowedDownloadHosts?: readonly string[];
  checkTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  onStateChange?: (state: DesktopUpdateState) => void;
  prepareForQuit?: () => Promise<void>;
  requestAppQuit?: () => void;
  launchDetachedScript?: (scriptPath: string) => void;
}

function parseSemverTuple(raw: string): [number, number, number] | null {
  const cleaned = raw.trim().replace(/^v/iu, '').split(/[+-]/u, 1)[0] ?? '';
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/u.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

export function compareSemver(a: string, b: string): number {
  const parsedA = parseSemverTuple(a);
  const parsedB = parseSemverTuple(b);
  if (!parsedA && !parsedB) return 0;
  if (!parsedA) return -1;
  if (!parsedB) return 1;
  for (let i = 0; i < 3; i += 1) {
    if (parsedA[i]! !== parsedB[i]!) {
      return parsedA[i]! > parsedB[i]! ? 1 : -1;
    }
  }
  return 0;
}

export function normalizeAssetNameForHash(name: string): string {
  const base = path.posix.basename(name.trim().replace(/\\/gu, '/')).replace(/^\*+/u, '');
  return base.toLowerCase().replace(/[\s.]+/gu, '.');
}

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/u.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const assetKey = normalizeAssetNameForHash(match[2]!);
    if (assetKey) {
      map.set(assetKey, hash);
    }
  }
  return map;
}

export function detectInstallKind(input: {
  isPackaged: boolean;
  execPath: string;
}): DesktopInstallKind {
  if (!input.isPackaged) {
    return 'dev';
  }
  const dir = path.dirname(input.execPath);
  try {
    const entries = fs.readdirSync(dir);
    const hasUninstaller = entries.some(
      (entry) => entry.toLowerCase() === 'uninstall switchboard.exe',
    );
    return hasUninstaller ? 'nsis' : 'portable';
  } catch {
    return 'portable';
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

export function isAllowedUpdateDownloadUrl(
  rawUrl: string,
  allowedHosts: readonly string[] = DEFAULT_ALLOWED_DOWNLOAD_HOSTS,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const allowLoopbackHttp =
    parsed.protocol === 'http:' &&
    allowedHosts !== DEFAULT_ALLOWED_DOWNLOAD_HOSTS &&
    isLoopbackHost(host);

  if (!isHttps && !allowLoopbackHttp) {
    return false;
  }

  return allowedHosts.some((rawRule) => {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) return false;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1);
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === rule;
  });
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/gu, "''");
}

export function buildApplyUpdateScript(params: {
  oldPid: number;
  installerPath: string;
  installDir: string;
  exePath: string;
  scriptPath: string;
}): string {
  const normalizedInstallDir = params.installDir.replace(/[\\/]+$/u, '');
  const safePid = Math.max(0, Math.floor(params.oldPid));
  const installerLit = escapePowerShellSingleQuoted(params.installerPath);
  const installDirLit = escapePowerShellSingleQuoted(normalizedInstallDir);
  const exePathLit = escapePowerShellSingleQuoted(params.exePath);
  const scriptPathLit = escapePowerShellSingleQuoted(params.scriptPath);

  return [
    "$ErrorActionPreference = 'Continue'",
    `$oldPid = ${safePid}`,
    `$installer = '${installerLit}'`,
    `$installDir = '${installDirLit}'`,
    `$exePath = '${exePathLit}'`,
    `$scriptPath = '${scriptPathLit}'`,
    '$deadline = (Get-Date).AddSeconds(15)',
    'while ((Get-Date) -lt $deadline) {',
    '  $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue',
    '  if (-not $proc) { break }',
    '  Start-Sleep -Milliseconds 300',
    '}',
    'Start-Sleep -Milliseconds 400',
    '$exitCode = 1',
    'try {',
    '  $p = Start-Process -FilePath $installer -ArgumentList "/S /D=$installDir" -Wait -PassThru',
    '  if ($null -ne $p) { $exitCode = $p.ExitCode }',
    '} catch {',
    '  $exitCode = 1',
    '}',
    'if ($exitCode -eq 0 -and (Test-Path -LiteralPath $exePath)) {',
    '  Start-Process -FilePath $exePath',
    '  Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue',
    '} else {',
    '  if (Test-Path -LiteralPath $installer) {',
    '    Start-Process -FilePath $installer',
    '  }',
    '}',
    'Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue',
    '',
  ].join('\r\n');
}

function normalizeVersionTag(raw: string): string {
  return raw.trim().replace(/^v/iu, '');
}

function sanitizeAssetFilename(name: string): string {
  const base = path.basename(name).replace(/[<>:"/\\|?*]/gu, '_').trim();
  return base || 'Switchboard-Setup.exe';
}

function summarizeReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}…` : trimmed;
}

function readPersistedConfigSync(filePath: string): PersistedUpdaterConfig {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedUpdaterConfig>;
    return {
      autoCheckEnabled:
        typeof parsed.autoCheckEnabled === 'boolean' ? parsed.autoCheckEnabled : true,
      ...(typeof parsed.skippedVersion === 'string' && parsed.skippedVersion.trim().length > 0
        ? { skippedVersion: normalizeVersionTag(parsed.skippedVersion) }
        : {}),
    };
  } catch {
    return { autoCheckEnabled: true };
  }
}

function defaultLaunchDetachedScript(scriptPath: string): void {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  child.unref();
}

function formatCheckErrorMessage(err: unknown, httpStatus?: number): string {
  if (httpStatus === 403 || httpStatus === 429) {
    return 'GitHub 接口请求频率受限，请稍后再试或前往浏览器查看新版';
  }
  if (httpStatus === 404) {
    return '未找到可下载的正式发版记录';
  }
  if (httpStatus && httpStatus >= 500) {
    return `更新服务器暂时不可用（HTTP ${httpStatus}），请稍后再试`;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return '检查更新超时，请检查网络连接后重试';
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg ? `检查更新失败：${msg}` : '检查更新失败，请检查网络后重试';
}

export class DesktopUpdater {
  private readonly currentVersion: string;
  private readonly installKind: DesktopInstallKind;
  private readonly stateFilePath: string;
  private readonly tempDir: string;
  private readonly execPath: string;
  private readonly pid: number;
  private readonly releaseApiUrl: string;
  private readonly allowedDownloadHosts: readonly string[];
  private readonly checkTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onStateChange?: (state: DesktopUpdateState) => void;
  private readonly prepareForQuit?: () => Promise<void>;
  private readonly requestAppQuit?: () => void;
  private readonly launchDetachedScript: (scriptPath: string) => void;

  private persisted: PersistedUpdaterConfig;
  private state: DesktopUpdateState;
  private pendingRelease: PendingReleaseInfo | null = null;
  private activeCheckPromise: Promise<DesktopUpdateState> | null = null;
  private checkAbortController: AbortController | null = null;
  private activeDownloadPromise: Promise<DesktopUpdateState> | null = null;
  private downloadAbortController: AbortController | null = null;
  private cancelRequested = false;
  private disposed = false;

  constructor(options: DesktopUpdaterOptions) {
    this.currentVersion = normalizeVersionTag(options.currentVersion);
    this.installKind = options.installKind;
    this.stateFilePath = options.stateFilePath;
    this.tempDir = options.tempDir;
    this.execPath = options.execPath;
    this.pid = options.pid ?? process.pid;
    this.releaseApiUrl = options.releaseApiUrl ?? DEFAULT_RELEASE_API_URL;
    this.allowedDownloadHosts = options.allowedDownloadHosts ?? DEFAULT_ALLOWED_DOWNLOAD_HOSTS;
    this.checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onStateChange = options.onStateChange;
    this.prepareForQuit = options.prepareForQuit;
    this.requestAppQuit = options.requestAppQuit;
    this.launchDetachedScript = options.launchDetachedScript ?? defaultLaunchDetachedScript;

    this.persisted = readPersistedConfigSync(this.stateFilePath);
    this.state = {
      status: 'idle',
      currentVersion: this.currentVersion,
      installKind: this.installKind,
      autoCheckEnabled: this.persisted.autoCheckEnabled,
      ...(this.persisted.skippedVersion ? { skippedVersion: this.persisted.skippedVersion } : {}),
    };
  }

  public getState(): DesktopUpdateState {
    return { ...this.state };
  }

  private setState(next: DesktopUpdateState): DesktopUpdateState {
    this.state = next;
    if (!this.disposed) {
      this.onStateChange?.({ ...this.state });
    }
    return this.getState();
  }

  private async persistConfig(): Promise<void> {
    await fsp.mkdir(path.dirname(this.stateFilePath), { recursive: true });
    const payload: PersistedUpdaterConfig = {
      autoCheckEnabled: this.persisted.autoCheckEnabled,
      ...(this.persisted.skippedVersion ? { skippedVersion: this.persisted.skippedVersion } : {}),
    };
    await fsp.writeFile(this.stateFilePath, JSON.stringify(payload, null, 2), 'utf8');
  }

  public async cleanupStaleTempFiles(maxAgeMs: number = STALE_TEMP_MAX_AGE_MS): Promise<void> {
    let entries: string[];
    try {
      entries = await fsp.readdir(this.tempDir);
    } catch {
      return;
    }
    const cutoff = Date.now() - maxAgeMs;
    const protectedPath = this.state.downloadedFilePath
      ? path.resolve(this.state.downloadedFilePath).toLowerCase()
      : null;

    await Promise.all(
      entries.map(async (entry) => {
        if (!/\.(part|exe|ps1)$/iu.test(entry)) return;
        const fullPath = path.join(this.tempDir, entry);
        if (protectedPath && path.resolve(fullPath).toLowerCase() === protectedPath) {
          return;
        }
        try {
          const stat = await fsp.stat(fullPath);
          if (stat.isFile() && stat.mtimeMs < cutoff) {
            await fsp.rm(fullPath, { force: true });
          }
        } catch {
          // 忽略并发清理错误
        }
      }),
    );
  }

  public async checkForUpdates(options?: { manual?: boolean }): Promise<DesktopUpdateState> {
    const manual = Boolean(options?.manual);
    if (
      this.state.status === 'downloading' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing'
    ) {
      return this.getState();
    }
    if (this.activeCheckPromise) {
      return this.activeCheckPromise;
    }

    const promise = this.performCheck(manual).finally(() => {
      if (this.activeCheckPromise === promise) {
        this.activeCheckPromise = null;
      }
    });
    this.activeCheckPromise = promise;
    return promise;
  }

  private async performCheck(manual: boolean): Promise<DesktopUpdateState> {
    void this.cleanupStaleTempFiles();

    const prev = this.state;
    this.setState({
      ...prev,
      status: 'checking',
      errorMessage: undefined,
    });

    const controller = new AbortController();
    this.checkAbortController = controller;
    const timeout = setTimeout(() => controller.abort(), this.checkTimeoutMs);

    try {
      const response = await this.fetchImpl(this.releaseApiUrl, {
        method: 'GET',
        headers: {
          'User-Agent': `Switchboard/${this.currentVersion}`,
          Accept: 'application/vnd.github+json',
        },
        signal: controller.signal,
      });

      const checkedAt = new Date().toISOString();
      if (!response.ok) {
        if (!manual) {
          return this.setState({
            ...this.buildBaseState(checkedAt),
            status: 'idle',
          });
        }
        return this.setState({
          ...this.buildBaseState(checkedAt),
          status: 'error',
          errorMessage: formatCheckErrorMessage(null, response.status),
        });
      }

      const payload = (await response.json()) as GitHubReleaseResponse;
      if (payload.draft === true || payload.prerelease === true) {
        this.pendingRelease = null;
        return this.setState({
          ...this.buildBaseState(checkedAt),
          status: 'up-to-date',
        });
      }

      const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name : '';
      const latestVersion = normalizeVersionTag(rawTag);
      if (!latestVersion || compareSemver(latestVersion, this.currentVersion) <= 0) {
        this.pendingRelease = null;
        return this.setState({
          ...this.buildBaseState(checkedAt),
          status: 'up-to-date',
        });
      }

      const assets: GitHubReleaseAsset[] = Array.isArray(payload.assets)
        ? (payload.assets as GitHubReleaseAsset[])
        : [];
      const installerAsset =
        assets.find(
          (item) =>
            typeof item.name === 'string' &&
            /setup.*\.exe$/iu.test(item.name) &&
            typeof item.browser_download_url === 'string',
        ) ??
        assets.find(
          (item) =>
            typeof item.name === 'string' &&
            item.name.toLowerCase().endsWith('.exe') &&
            typeof item.browser_download_url === 'string',
        );
      const sumsAsset = assets.find(
        (item) =>
          typeof item.name === 'string' &&
          item.name.toLowerCase() === 'sha256sums.txt' &&
          typeof item.browser_download_url === 'string',
      );

      const releaseUrl =
        typeof payload.html_url === 'string' && payload.html_url.trim().length > 0
          ? payload.html_url.trim()
          : DEFAULT_RELEASES_PAGE_URL;
      const releaseNotes = summarizeReleaseNotes(payload.body);
      const assetName =
        typeof installerAsset?.name === 'string' ? installerAsset.name : undefined;
      const assetSizeBytes =
        typeof installerAsset?.size === 'number' && Number.isFinite(installerAsset.size)
          ? installerAsset.size
          : undefined;
      const installerUrl =
        typeof installerAsset?.browser_download_url === 'string'
          ? installerAsset.browser_download_url
          : undefined;
      const sha256SumsUrl =
        typeof sumsAsset?.browser_download_url === 'string'
          ? sumsAsset.browser_download_url
          : undefined;

      this.pendingRelease = {
        version: latestVersion,
        releaseUrl,
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(assetName ? { assetName } : {}),
        ...(assetSizeBytes !== undefined ? { assetSizeBytes } : {}),
        ...(installerUrl ? { installerUrl } : {}),
        ...(sha256SumsUrl ? { sha256SumsUrl } : {}),
      };

      const isSkipped =
        Boolean(this.persisted.skippedVersion) &&
        compareSemver(latestVersion, this.persisted.skippedVersion!) === 0;

      const candidateFields: Partial<DesktopUpdateState> = {
        latestVersion,
        releaseUrl,
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(assetName ? { assetName } : {}),
        ...(assetSizeBytes !== undefined ? { assetSizeBytes } : {}),
      };

      if (!manual && isSkipped) {
        return this.setState({
          ...this.buildBaseState(checkedAt),
          ...candidateFields,
          status: 'idle',
        });
      }

      return this.setState({
        ...this.buildBaseState(checkedAt),
        ...candidateFields,
        status: 'available',
      });
    } catch (err) {
      const checkedAt = new Date().toISOString();
      if (!manual) {
        return this.setState({
          ...this.buildBaseState(checkedAt),
          status: 'idle',
        });
      }
      return this.setState({
        ...this.buildBaseState(checkedAt),
        status: 'error',
        errorMessage: formatCheckErrorMessage(err),
      });
    } finally {
      clearTimeout(timeout);
      if (this.checkAbortController === controller) {
        this.checkAbortController = null;
      }
    }
  }

  private buildBaseState(checkedAt?: string): DesktopUpdateState {
    return {
      status: 'idle',
      currentVersion: this.currentVersion,
      installKind: this.installKind,
      autoCheckEnabled: this.persisted.autoCheckEnabled,
      ...(this.persisted.skippedVersion ? { skippedVersion: this.persisted.skippedVersion } : {}),
      ...(checkedAt ? { checkedAt } : this.state.checkedAt ? { checkedAt: this.state.checkedAt } : {}),
    };
  }

  private async fetchWithValidatedRedirects(
    initialUrl: string,
    signal: AbortSignal,
  ): Promise<Response> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isAllowedUpdateDownloadUrl(currentUrl, this.allowedDownloadHosts)) {
        throw new Error('更新下载地址不在允许的安全域名白名单内，已中止下载');
      }
      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': `Switchboard/${this.currentVersion}`,
        },
        signal,
      });

      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`下载地址重定向缺少目标位置（HTTP ${response.status}）`);
        }
        try {
          currentUrl = new URL(location, currentUrl).toString();
        } catch {
          throw new Error('更新下载重定向目标地址无效');
        }
        continue;
      }

      if (!response.ok) {
        throw new Error(`下载更新文件失败（HTTP ${response.status}）`);
      }
      return response;
    }
    throw new Error('更新下载重定向次数过多，已中止下载');
  }

  public async downloadUpdate(): Promise<DesktopUpdateState> {
    if (this.activeDownloadPromise) {
      return this.activeDownloadPromise;
    }
    if (this.state.status === 'ready' || this.state.status === 'installing') {
      return this.getState();
    }

    const candidate = this.pendingRelease;
    if (!candidate || !candidate.installerUrl || !candidate.assetName) {
      return this.setState({
        ...this.state,
        status: 'error',
        errorMessage: '当前版本未找到可下载的 Windows 安装包，请前往发版页手动下载',
      });
    }

    if (!candidate.sha256SumsUrl) {
      return this.setState({
        ...this.state,
        status: 'error',
        downloadedFilePath: undefined,
        errorMessage: '安装包校验失败：发版缺少 SHA256SUMS.txt，已中止下载以保护安全',
      });
    }

    const promise = this.performDownload(candidate).finally(() => {
      if (this.activeDownloadPromise === promise) {
        this.activeDownloadPromise = null;
      }
    });
    this.activeDownloadPromise = promise;
    return promise;
  }

  private async performDownload(candidate: PendingReleaseInfo): Promise<DesktopUpdateState> {
    await this.cleanupStaleTempFiles();
    await fsp.mkdir(this.tempDir, { recursive: true });

    const safeFileName = sanitizeAssetFilename(candidate.assetName!);
    const finalPath = path.join(this.tempDir, safeFileName);
    const partPath = `${finalPath}.part`;

    const controller = new AbortController();
    this.downloadAbortController = controller;
    this.cancelRequested = false;

    this.setState({
      ...this.buildBaseState(),
      status: 'downloading',
      latestVersion: candidate.version,
      releaseUrl: candidate.releaseUrl,
      ...(candidate.releaseNotes ? { releaseNotes: candidate.releaseNotes } : {}),
      assetName: candidate.assetName,
      ...(candidate.assetSizeBytes !== undefined ? { assetSizeBytes: candidate.assetSizeBytes } : {}),
      downloadedBytes: 0,
      percent: 0,
      downloadedFilePath: undefined,
      errorMessage: undefined,
    });

    let fileHandle: fsp.FileHandle | null = null;
    try {
      const response = await this.fetchWithValidatedRedirects(
        candidate.installerUrl!,
        controller.signal,
      );

      const contentLengthHeader = response.headers.get('content-length');
      const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
      const totalBytes =
        Number.isFinite(parsedLength) && parsedLength > 0
          ? parsedLength
          : candidate.assetSizeBytes;

      if (!response.body) {
        throw new Error('下载响应体为空');
      }

      fileHandle = await fsp.open(partPath, 'w');
      const hasher = crypto.createHash('sha256');
      const reader = response.body.getReader();

      let downloadedBytes = 0;
      let lastEmitAt = 0;
      let lastPercent = -1;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        await fileHandle.write(value);
        hasher.update(value);
        downloadedBytes += value.byteLength;

        const now = Date.now();
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100))
            : undefined;
        const shouldEmit =
          now - lastEmitAt >= PROGRESS_THROTTLE_MS ||
          (percent !== undefined && percent >= lastPercent + 1);
        if (shouldEmit) {
          lastEmitAt = now;
          if (percent !== undefined) lastPercent = percent;
          this.setState({
            ...this.state,
            status: 'downloading',
            downloadedBytes,
            ...(totalBytes !== undefined ? { assetSizeBytes: totalBytes } : {}),
            ...(percent !== undefined ? { percent } : {}),
          });
        }
      }

      await fileHandle.close();
      fileHandle = null;

      this.setState({
        ...this.state,
        status: 'verifying',
        downloadedBytes,
        ...(totalBytes !== undefined ? { assetSizeBytes: totalBytes } : {}),
        percent: 100,
      });

      const sumsResponse = await this.fetchWithValidatedRedirects(
        candidate.sha256SumsUrl!,
        controller.signal,
      );
      const sumsText = await sumsResponse.text();
      const sumsMap = parseSha256Sums(sumsText);
      const expectedSha256 = sumsMap.get(normalizeAssetNameForHash(candidate.assetName!));
      const actualSha256 = hasher.digest('hex').toLowerCase();

      if (!expectedSha256 || actualSha256 !== expectedSha256) {
        await fsp.rm(partPath, { force: true }).catch(() => undefined);
        return this.setState({
          ...this.state,
          status: 'error',
          downloadedFilePath: undefined,
          errorMessage: '安装包校验失败，已自动删除以保护安全',
        });
      }

      await fsp.rm(finalPath, { force: true }).catch(() => undefined);
      await fsp.rename(partPath, finalPath);

      return this.setState({
        ...this.state,
        status: 'ready',
        downloadedBytes,
        percent: 100,
        downloadedFilePath: finalPath,
        errorMessage: undefined,
      });
    } catch (err) {
      if (fileHandle) {
        await fileHandle.close().catch(() => undefined);
        fileHandle = null;
      }
      await fsp.rm(partPath, { force: true }).catch(() => undefined);

      if (this.cancelRequested || (err instanceof Error && err.name === 'AbortError')) {
        return this.setState({
          ...this.buildBaseState(),
          status: 'available',
          latestVersion: candidate.version,
          releaseUrl: candidate.releaseUrl,
          ...(candidate.releaseNotes ? { releaseNotes: candidate.releaseNotes } : {}),
          assetName: candidate.assetName,
          ...(candidate.assetSizeBytes !== undefined
            ? { assetSizeBytes: candidate.assetSizeBytes }
            : {}),
        });
      }

      const message = err instanceof Error ? err.message : String(err);
      return this.setState({
        ...this.buildBaseState(),
        status: 'error',
        latestVersion: candidate.version,
        releaseUrl: candidate.releaseUrl,
        ...(candidate.releaseNotes ? { releaseNotes: candidate.releaseNotes } : {}),
        assetName: candidate.assetName,
        ...(candidate.assetSizeBytes !== undefined
          ? { assetSizeBytes: candidate.assetSizeBytes }
          : {}),
        errorMessage: message || '下载更新失败，请重试或前往浏览器下载',
      });
    } finally {
      if (fileHandle) {
        await fileHandle.close().catch(() => undefined);
      }
      if (this.downloadAbortController === controller) {
        this.downloadAbortController = null;
      }
    }
  }

  public async cancelDownload(): Promise<DesktopUpdateState> {
    this.cancelRequested = true;
    this.downloadAbortController?.abort();
    if (this.activeDownloadPromise) {
      await this.activeDownloadPromise.catch(() => undefined);
    }
    return this.getState();
  }

  public async installAndRestart(): Promise<{ ok: boolean; error?: string }> {
    if (this.installKind !== 'nsis') {
      return {
        ok: false,
        error:
          this.installKind === 'portable'
            ? '当前为绿色便携版，不支持静默覆盖安装，请前往下载新版手动覆盖'
            : '开发模式不支持覆盖安装',
      };
    }

    if (this.state.status !== 'ready' || !this.state.downloadedFilePath) {
      return { ok: false, error: '更新安装包尚未准备就绪' };
    }

    const installerPath = this.state.downloadedFilePath;
    try {
      const stat = await fsp.stat(installerPath);
      if (!stat.isFile()) {
        return { ok: false, error: '已下载的安装包不存在，请重新下载' };
      }
    } catch {
      return { ok: false, error: '已下载的安装包不存在，请重新下载' };
    }

    this.setState({
      ...this.state,
      status: 'installing',
      errorMessage: undefined,
    });

    try {
      await fsp.mkdir(this.tempDir, { recursive: true });
      const scriptPath = path.join(this.tempDir, 'apply-update.ps1');
      const installDir = path.dirname(this.execPath);
      const scriptBody = buildApplyUpdateScript({
        oldPid: this.pid,
        installerPath,
        installDir,
        exePath: this.execPath,
        scriptPath,
      });
      await fsp.writeFile(scriptPath, Buffer.from(`\uFEFF${scriptBody}`, 'utf8'));

      await this.prepareForQuit?.();
      this.launchDetachedScript(scriptPath);
      this.requestAppQuit?.();
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState({
        ...this.state,
        status: 'error',
        errorMessage: `启动更新安装失败：${message}`,
      });
      return { ok: false, error: message };
    }
  }

  public async skipVersion(version: string): Promise<DesktopUpdateState> {
    const normalized = normalizeVersionTag(version);
    if (normalized) {
      this.persisted.skippedVersion = normalized;
    } else {
      delete this.persisted.skippedVersion;
    }
    await this.persistConfig();

    const nextBase: DesktopUpdateState = {
      ...this.state,
      skippedVersion: this.persisted.skippedVersion,
    };
    if (!this.persisted.skippedVersion) {
      delete nextBase.skippedVersion;
      if (
        nextBase.status === 'idle' &&
        this.pendingRelease &&
        compareSemver(this.pendingRelease.version, this.currentVersion) > 0
      ) {
        nextBase.status = 'available';
      }
    } else if (
      nextBase.status === 'available' &&
      nextBase.latestVersion &&
      compareSemver(nextBase.latestVersion, normalized) === 0
    ) {
      nextBase.status = 'idle';
    }
    return this.setState(nextBase);
  }

  public async setAutoCheck(enabled: boolean): Promise<DesktopUpdateState> {
    this.persisted.autoCheckEnabled = Boolean(enabled);
    await this.persistConfig();
    return this.setState({
      ...this.state,
      autoCheckEnabled: this.persisted.autoCheckEnabled,
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelRequested = true;
    this.checkAbortController?.abort();
    this.downloadAbortController?.abort();
  }
}
