import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isApiProviderId,
  isCustomAcpProviderId,
  type AgentRuntimeKind,
  type CliProviderId,
  type CustomAcpProvider,
  type ProviderHealth,
} from '@switchboard/contracts';
import { unwrapWindowsCmdShim } from '../runtime/cmd-unwrap.js';

const execFileAsync = promisify(execFile);

export interface ProviderProbeConfig {
  agyPath?: string;
  qoderclicnPath?: string;
  qodercliPath?: string;
  workbuddyPath?: string;
  doubaoPath?: string;
  traePath?: string;
  claudePath?: string;
  claudeAcpPath?: string;
  codexPath?: string;
  codexAcpPath?: string;
  opencodePath?: string;
  geminiPath?: string;
  dshPath?: string;
  customAcpProviders?: CustomAcpProvider[];
}

export interface SingleProviderProbeOptions {
  path?: string;
  acpPath?: string;
}

export function getDefaultWindowsQoderCnPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE || os.homedir();
  return path.join(home, '.qoder-cn', 'bin', 'qoderclicn', 'qoderclicn.exe');
}

export function getTraeDesktopBridgeCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const localAppData =
    env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
  return [
    path.join(localAppData, 'Programs', 'Trae CN', 'Trae CN.exe'),
    path.join(localAppData, 'Programs', 'Trae', 'Trae.exe'),
  ];
}

function getFallbackPaths(providerId: CliProviderId): string[] {
  if (providerId === 'qoderclicn' && process.platform === 'win32') {
    return [getDefaultWindowsQoderCnPath()];
  }
  if (providerId === 'trae') {
    return getTraeDesktopBridgeCandidates();
  }
  return [];
}

function getClaudeAcpCandidates(): string[] {
  return process.platform === 'win32'
    ? [
        'acp-extension-claude.exe',
        'acp-extension-claude.cmd',
        'acp-extension-claude',
        'claude-code-acp.exe',
        'claude-code-acp.cmd',
        'claude-code-acp',
        'claude-agent-acp.exe',
        'claude-agent-acp.cmd',
        'claude-agent-acp',
      ]
    : ['acp-extension-claude', 'claude-code-acp', 'claude-agent-acp'];
}

function getCodexAcpCandidates(): string[] {
  return process.platform === 'win32'
    ? ['codex-acp.exe', 'codex-acp.cmd', 'codex-acp']
    : ['codex-acp'];
}

function getLookupCandidates(providerId: CliProviderId): string[] {
  if (providerId === 'agy') {
    return process.platform === 'win32' ? ['agy.exe', 'agy'] : ['agy'];
  }
  if (providerId === 'qoderclicn') {
    return process.platform === 'win32'
      ? ['qoderclicn.exe', 'qoderclicn.cmd', 'qoderclicn']
      : ['qoderclicn'];
  }
  if (providerId === 'workbuddy') {
    return process.platform === 'win32'
      ? ['workbuddy.exe', 'workbuddy.cmd', 'codebuddy.exe', 'codebuddy.cmd', 'workbuddy', 'codebuddy']
      : ['workbuddy', 'codebuddy'];
  }
  if (providerId === 'doubao') {
    return process.platform === 'win32'
      ? ['doubao.exe', 'doubao.cmd', 'doubao']
      : ['doubao'];
  }
  if (providerId === 'trae') {
    return process.platform === 'win32'
      ? ['trae-cn.cmd', 'trae.cmd', 'trae-cn.exe', 'trae.exe', 'trae-cn', 'trae']
      : ['trae-cn', 'trae'];
  }
  if (providerId === 'claude') {
    return process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
  }
  if (providerId === 'codex') {
    return process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  }
  if (providerId === 'opencode') {
    return process.platform === 'win32'
      ? ['opencode.exe', 'opencode.cmd', 'opencode']
      : ['opencode'];
  }
  if (providerId === 'gemini') {
    return process.platform === 'win32' ? ['gemini.exe', 'gemini.cmd', 'gemini'] : ['gemini'];
  }
  if (providerId === 'dsh') {
    return process.platform === 'win32' ? ['dsh.exe', 'dsh.cmd', 'dsh'] : ['dsh'];
  }
  return process.platform === 'win32'
    ? ['qodercli.exe', 'qodercli.cmd', 'qodercli', 'qoder.exe', 'qoder']
    : ['qodercli', 'qoder'];
}

function getCommandLookupCandidates(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  if (process.platform === 'win32') {
    const ext = path.extname(trimmed).toLowerCase();
    if (ext) return [trimmed];
    return [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, trimmed];
  }
  return [trimmed];
}

function getEnvPathDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  const dirs = raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/gu, ''))
    .filter((entry) => entry.length > 0);
  if (process.platform === 'win32' && env.APPDATA) {
    const npmGlobalDir = path.join(env.APPDATA, 'npm');
    const target = path.resolve(npmGlobalDir).toLowerCase();
    if (!dirs.some((dir) => path.resolve(dir).toLowerCase() === target)) {
      dirs.push(npmGlobalDir);
    }
  }
  return dirs;
}

async function findExecutableInPathDirs(candidates: string[]): Promise<string | undefined> {
  const dirs = getEnvPathDirs();
  if (dirs.length === 0) return undefined;
  for (const name of candidates) {
    for (const dir of dirs) {
      const fullPath = path.join(dir, name);
      try {
        const st = await fs.stat(fullPath);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
          await fs.access(fullPath, fsSync.constants.X_OK);
        }
        return fullPath;
      } catch {
        // try next directory
      }
    }
  }
  return undefined;
}

function findExecutableInPathDirsSync(candidates: string[]): string | undefined {
  const dirs = getEnvPathDirs();
  if (dirs.length === 0) return undefined;
  for (const name of candidates) {
    for (const dir of dirs) {
      const fullPath = path.join(dir, name);
      try {
        const st = fsSync.statSync(fullPath);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
          fsSync.accessSync(fullPath, fsSync.constants.X_OK);
        }
        return fullPath;
      } catch {
        // try next directory
      }
    }
  }
  return undefined;
}

function looksLikeExplicitPath(command: string): boolean {
  return path.isAbsolute(command) || command.includes('/') || command.includes('\\');
}

async function resolveExecutable(
  preferredPath: string | undefined,
  candidates: string[],
  fallbackPaths: string[] = [],
): Promise<string | undefined> {
  if (preferredPath) {
    try {
      await fs.access(preferredPath);
      return preferredPath;
    } catch {
      return undefined;
    }
  }

  const pathDirs = getEnvPathDirs();
  if (pathDirs.length > 0) {
    const found = await findExecutableInPathDirs(candidates);
    if (found) return found;
  } else {
    const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which';
    for (const name of candidates) {
      try {
        const { stdout } = await execFileAsync(lookupCmd, [name], {
          windowsHide: true,
          timeout: 5_000,
        });
        const firstLine = stdout
          .split(/\r?\n/u)
          .map((s) => s.trim())
          .find((s) => s.length > 0);
        if (firstLine) {
          return firstLine;
        }
      } catch {
        // try next candidate
      }
    }
  }

  for (const fallback of fallbackPaths) {
    try {
      await fs.access(fallback);
      return fallback;
    } catch {
      // try next fallback
    }
  }

  return undefined;
}

export async function resolveProviderExecutablePath(
  providerId: CliProviderId,
  customPath?: string,
): Promise<string | undefined> {
  return resolveExecutable(
    customPath,
    getLookupCandidates(providerId),
    getFallbackPaths(providerId),
  );
}

const syncWhereCache = new Map<string, string | undefined>();

export function clearSyncWhereCache(): void {
  syncWhereCache.clear();
}

export const clearSyncWhereCacheForTest = clearSyncWhereCache;

function resolveOnPathSync(names: string[]): string | undefined {
  const hasPathDirs = getEnvPathDirs().length > 0;
  for (const name of names) {
    if (syncWhereCache.has(name)) {
      const cached = syncWhereCache.get(name);
      if (cached) return cached;
      continue;
    }
    if (hasPathDirs) {
      const found = findExecutableInPathDirsSync([name]);
      syncWhereCache.set(name, found);
      if (found) return found;
      continue;
    }
    try {
      const out = execFileSync(
        process.platform === 'win32' ? 'where.exe' : 'which',
        [name],
        { windowsHide: true, timeout: 3_000, encoding: 'utf8' },
      );
      const first = out
        .split(/\r?\n/u)
        .map((s) => s.trim())
        .find(Boolean);
      syncWhereCache.set(name, first);
      if (first) return first;
    } catch {
      syncWhereCache.set(name, undefined);
    }
  }
  return undefined;
}

export interface ResolvedProviderRuntime {
  command: string;
  runtimeKind: AgentRuntimeKind;
  customProvider?: CustomAcpProvider;
}

/**
 * Synchronous best-effort command & runtimeKind resolution used when launching CLI processes.
 */
export function resolveProviderRuntimeSync(
  providerId: CliProviderId,
  customProviders?: CustomAcpProvider[],
): ResolvedProviderRuntime {
  if (isCustomAcpProviderId(providerId)) {
    const customProvider = customProviders?.find((p) => p.id === providerId);
    if (!customProvider) {
      return { command: providerId, runtimeKind: 'acp-cli' };
    }
    const rawCmd = customProvider.command.trim();
    if (looksLikeExplicitPath(rawCmd)) {
      return { command: rawCmd, runtimeKind: 'acp-cli', customProvider };
    }
    const found = resolveOnPathSync(getCommandLookupCandidates(rawCmd)) ?? rawCmd;
    return { command: found, runtimeKind: 'acp-cli', customProvider };
  }
  if (isApiProviderId(providerId)) {
    return { command: providerId, runtimeKind: 'api-agent' };
  }
  if (providerId === 'trae') {
    return { command: 'trae', runtimeKind: 'client-bridge' };
  }
  if (providerId === 'qoderclicn' && process.platform === 'win32') {
    const winDefault = getDefaultWindowsQoderCnPath();
    if (fsSync.existsSync(winDefault)) {
      return { command: winDefault, runtimeKind: 'acp-cli' };
    }
    return {
      command:
        resolveOnPathSync(['qoderclicn.cmd', 'qoderclicn.exe', 'qoderclicn']) ?? 'qoderclicn',
      runtimeKind: 'acp-cli',
    };
  }
  if (providerId === 'agy' && process.platform === 'win32') {
    return { command: 'agy.exe', runtimeKind: 'acp-cli' };
  }
  if (providerId === 'workbuddy') {
    return {
      command:
        resolveOnPathSync(
          process.platform === 'win32'
            ? ['workbuddy.cmd', 'codebuddy.cmd', 'workbuddy.exe', 'codebuddy.exe']
            : ['workbuddy', 'codebuddy'],
        ) ?? 'workbuddy',
      runtimeKind: 'acp-cli',
    };
  }
  if (providerId === 'doubao') {
    return {
      command:
        resolveOnPathSync(
          process.platform === 'win32' ? ['doubao.cmd', 'doubao.exe'] : ['doubao'],
        ) ?? 'doubao',
      runtimeKind: 'acp-cli',
    };
  }
  if (providerId === 'claude') {
    const acpFound = resolveOnPathSync(getClaudeAcpCandidates());
    if (acpFound) {
      return { command: acpFound, runtimeKind: 'acp-cli' };
    }
    const cliFound = resolveOnPathSync(getLookupCandidates('claude')) ?? 'claude';
    return { command: cliFound, runtimeKind: 'headless-cli' };
  }
  if (providerId === 'codex') {
    const acpFound = resolveOnPathSync(getCodexAcpCandidates());
    if (acpFound) {
      return { command: acpFound, runtimeKind: 'acp-cli' };
    }
    const cliFound = resolveOnPathSync(getLookupCandidates('codex')) ?? 'codex';
    return { command: cliFound, runtimeKind: 'headless-cli' };
  }
  if (providerId === 'opencode' || providerId === 'gemini' || providerId === 'dsh') {
    const found = resolveOnPathSync(getLookupCandidates(providerId)) ?? providerId;
    return { command: found, runtimeKind: 'acp-cli' };
  }
  return { command: providerId, runtimeKind: 'acp-cli' };
}

/**
 * Synchronous best-effort command resolution used by defaultSpawn when launching ACP/Headless CLI processes.
 */
export function resolveProviderCommandSync(
  providerId: CliProviderId,
  customProviders?: CustomAcpProvider[],
): string {
  return resolveProviderRuntimeSync(providerId, customProviders).command;
}

function baseMetaForProvider(providerId: CliProviderId): Pick<
  ProviderHealth,
  'runtimeKind' | 'supportsCoordinator' | 'acpSupported'
> {
  if (providerId === 'trae') {
    return { runtimeKind: 'client-bridge', supportsCoordinator: false, acpSupported: false };
  }
  if (isApiProviderId(providerId)) {
    return { runtimeKind: 'api-agent', supportsCoordinator: true, acpSupported: false };
  }
  return { runtimeKind: 'acp-cli', supportsCoordinator: true, acpSupported: true };
}

async function probeVersionBestEffort(
  executablePath: string,
  fallbackVersion: string,
  timeoutMs = 5_000,
): Promise<string> {
  try {
    const unwrapped = unwrapWindowsCmdShim(executablePath, ['--version']);
    const { stdout, stderr } = await execFileAsync(unwrapped.command, unwrapped.args, {
      windowsHide: true,
      timeout: timeoutMs,
    });
    const firstLine = (stdout || stderr).trim().split(/\r?\n/u)[0]?.trim();
    return firstLine || fallbackVersion;
  } catch {
    return fallbackVersion;
  }
}

async function probeDualModeProvider(
  providerId: 'claude' | 'codex',
  opts: SingleProviderProbeOptions,
  checkedAt: string,
): Promise<ProviderHealth> {
  const acpCandidates =
    providerId === 'claude' ? getClaudeAcpCandidates() : getCodexAcpCandidates();
  const cliCandidates = getLookupCandidates(providerId);

  let acpExecutable: string | undefined;
  if (opts.acpPath) {
    acpExecutable = await resolveExecutable(opts.acpPath, []);
  } else if (!opts.path) {
    acpExecutable = await resolveExecutable(undefined, acpCandidates);
  }

  if (acpExecutable) {
    const version = await probeVersionBestEffort(acpExecutable, 'acp-adapter');
    return {
      providerId,
      available: true,
      executablePath: acpExecutable,
      version,
      acpSupported: true,
      runtimeKind: 'acp-cli',
      supportsCoordinator: true,
      checkedAt,
    };
  }

  const cliExecutable = await resolveExecutable(opts.path, cliCandidates);
  if (!cliExecutable) {
    return {
      providerId,
      available: false,
      acpSupported: false,
      runtimeKind: 'headless-cli',
      supportsCoordinator: false,
      error: opts.acpPath || opts.path
        ? `Configured ${providerId} path not found: ${opts.acpPath ?? opts.path}`
        : `${providerId} not found in PATH or default install location`,
      checkedAt,
    };
  }

  try {
    const unwrapped = unwrapWindowsCmdShim(cliExecutable, ['--version']);
    const { stdout, stderr } = await execFileAsync(unwrapped.command, unwrapped.args, {
      windowsHide: true,
      timeout: 8_000,
    });
    const version = (stdout || stderr).trim().split(/\r?\n/u)[0]?.trim() || 'unknown';
    return {
      providerId,
      available: true,
      executablePath: cliExecutable,
      version,
      acpSupported: false,
      runtimeKind: 'headless-cli',
      supportsCoordinator: false,
      checkedAt,
    };
  } catch (err) {
    return {
      providerId,
      available: false,
      executablePath: cliExecutable,
      acpSupported: false,
      runtimeKind: 'headless-cli',
      supportsCoordinator: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  }
}

export async function probeCustomAcpProvider(
  provider: CustomAcpProvider,
): Promise<ProviderHealth> {
  const checkedAt = new Date().toISOString();
  if (!provider.enabled) {
    return {
      providerId: provider.id,
      displayName: provider.name,
      available: false,
      acpSupported: false,
      runtimeKind: 'acp-cli',
      supportsCoordinator: true,
      error: '已停用',
      checkedAt,
    };
  }

  const rawCommand = provider.command.trim();
  const executablePath = looksLikeExplicitPath(rawCommand)
    ? await resolveExecutable(rawCommand, [])
    : await resolveExecutable(undefined, getCommandLookupCandidates(rawCommand));

  if (!executablePath) {
    return {
      providerId: provider.id,
      displayName: provider.name,
      available: false,
      acpSupported: false,
      runtimeKind: 'acp-cli',
      supportsCoordinator: true,
      error: `未找到自定义 ACP 可执行命令：${rawCommand}`,
      checkedAt,
    };
  }

  // Custom ACP wrapper scripts may not support `--version`; treat resolvable command as available.
  const version = await probeVersionBestEffort(executablePath, 'custom-acp', 3_000);
  return {
    providerId: provider.id,
    displayName: provider.name,
    available: true,
    executablePath,
    version,
    acpSupported: true,
    runtimeKind: 'acp-cli',
    supportsCoordinator: true,
    checkedAt,
  };
}

export async function probeSingleProvider(
  providerId: CliProviderId,
  customPathOrOptions?: string | SingleProviderProbeOptions,
): Promise<ProviderHealth> {
  const checkedAt = new Date().toISOString();
  const opts: SingleProviderProbeOptions =
    typeof customPathOrOptions === 'string'
      ? { path: customPathOrOptions }
      : (customPathOrOptions ?? {});

  if (providerId === 'claude' || providerId === 'codex') {
    return probeDualModeProvider(providerId, opts, checkedAt);
  }

  const customPath = opts.path;
  const meta = baseMetaForProvider(providerId);
  const executablePath = await resolveProviderExecutablePath(providerId, customPath);

  if (providerId === 'trae') {
    if (!executablePath) {
      return {
        providerId,
        available: false,
        runtimeKind: 'client-bridge',
        supportsCoordinator: false,
        acpSupported: false,
        error: customPath
          ? `Configured TRAE path not found: ${customPath}`
          : 'TRAE CN desktop executable not found in default install location or PATH',
        checkedAt,
      };
    }
    // Never launch TRAE desktop window during health probing.
    return {
      providerId,
      available: true,
      executablePath,
      version: 'desktop-bridge',
      acpSupported: false,
      runtimeKind: 'client-bridge',
      supportsCoordinator: false,
      checkedAt,
    };
  }

  if (!executablePath) {
    return {
      providerId,
      ...meta,
      available: false,
      acpSupported: false,
      error: customPath
        ? `Configured path not found: ${customPath}`
        : `${providerId} not found in PATH or default install location`,
      checkedAt,
    };
  }

  try {
    const unwrapped = unwrapWindowsCmdShim(executablePath, ['--version']);
    const { stdout, stderr } = await execFileAsync(unwrapped.command, unwrapped.args, {
      windowsHide: true,
      timeout: 8_000,
    });
    const version = (stdout || stderr).trim().split(/\r?\n/u)[0]?.trim() || 'unknown';
    return {
      providerId,
      ...meta,
      available: true,
      executablePath,
      version,
      checkedAt,
    };
  } catch (err) {
    return {
      providerId,
      ...meta,
      available: false,
      executablePath,
      acpSupported: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt,
    };
  }
}

export async function probeProvidersHealth(
  config: ProviderProbeConfig = {},
): Promise<ProviderHealth[]> {
  const builtinProbes = [
    probeSingleProvider('agy', config.agyPath),
    probeSingleProvider('qoderclicn', config.qoderclicnPath),
    probeSingleProvider('qodercli', config.qodercliPath),
    probeSingleProvider('workbuddy', config.workbuddyPath),
    probeSingleProvider('doubao', config.doubaoPath),
    probeSingleProvider('trae', config.traePath),
    probeSingleProvider('claude', {
      ...(config.claudePath ? { path: config.claudePath } : {}),
      ...(config.claudeAcpPath ? { acpPath: config.claudeAcpPath } : {}),
    }),
    probeSingleProvider('codex', {
      ...(config.codexPath ? { path: config.codexPath } : {}),
      ...(config.codexAcpPath ? { acpPath: config.codexAcpPath } : {}),
    }),
    probeSingleProvider('opencode', config.opencodePath),
    probeSingleProvider('gemini', config.geminiPath),
    probeSingleProvider('dsh', config.dshPath),
  ];

  const customProbes = (config.customAcpProviders ?? []).map((provider) =>
    probeCustomAcpProvider(provider),
  );

  return Promise.all([...builtinProbes, ...customProbes]);
}
