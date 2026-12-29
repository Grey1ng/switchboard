import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { runGit } from '../git/git-exec.js';

const execFileAsync = promisify(execFile);

export interface FolderPickOptions {
  initialPath?: string;
  title?: string;
}

export interface FolderPickResult {
  cancelled: boolean;
  path?: string;
}

export type FolderPickerFn = (options?: FolderPickOptions) => Promise<FolderPickResult>;

export interface FolderInspectResult {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  name: string;
  isGitRepo: boolean;
  gitRoot?: string;
  defaultBranch?: string;
  currentBranch?: string;
  hasUncommittedChanges: boolean;
  hasCommits: boolean;
}

export interface InitGitResult extends FolderInspectResult {
  initialized: boolean;
  alreadyGitRepo: boolean;
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/gu, "''");
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/u, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Opens the native Windows folder selection dialog via STA PowerShell + WinForms
 * and returns the selected absolute directory path (UTF-8 safe for Chinese paths).
 */
export async function pickFolderNativeWindows(
  options: FolderPickOptions = {},
): Promise<FolderPickResult> {
  if (process.platform !== 'win32') {
    throw new Error('Native folder picker is only supported on Windows');
  }

  const description = escapePsSingleQuoted(
    options.title?.trim() || '选择 Switchboard 本地项目文件夹',
  );
  const initialPath = options.initialPath?.trim()
    ? escapePsSingleQuoted(path.resolve(options.initialPath.trim()))
    : '';

  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    `$dialog.Description = '${description}'`,
    '$dialog.UseDescriptionForTitle = $true',
    '$dialog.ShowNewFolderButton = $true',
    initialPath ? `if (Test-Path -LiteralPath '${initialPath}') { $dialog.SelectedPath = '${initialPath}' }` : '',
    '$result = $dialog.ShowDialog($owner)',
    '$owner.Dispose()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {',
    '  [Console]::Out.Write($dialog.SelectedPath)',
    '}',
  ]
    .filter(Boolean)
    .join('; ');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 300_000,
    },
  );

  const selected = stdout.trim();
  if (!selected) {
    return { cancelled: true };
  }
  return { cancelled: false, path: path.resolve(selected) };
}

export async function inspectFolder(rawPath: string): Promise<FolderInspectResult> {
  const resolved = path.resolve(rawPath.trim());
  const name = path.basename(resolved) || resolved;

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return {
      path: resolved,
      exists: false,
      isDirectory: false,
      name,
      isGitRepo: false,
      hasUncommittedChanges: false,
      hasCommits: false,
    };
  }

  if (!stat.isDirectory()) {
    return {
      path: resolved,
      exists: true,
      isDirectory: false,
      name,
      isGitRepo: false,
      hasUncommittedChanges: false,
      hasCommits: false,
    };
  }

  const topLevelRes = await runGit(['rev-parse', '--show-toplevel'], {
    cwd: resolved,
    allowFailure: true,
  });
  if (topLevelRes.exitCode !== 0 || !topLevelRes.stdout.trim()) {
    return {
      path: resolved,
      exists: true,
      isDirectory: true,
      name,
      isGitRepo: false,
      hasUncommittedChanges: false,
      hasCommits: false,
    };
  }

  const gitRoot = path.resolve(topLevelRes.stdout.trim());

  const headCommitRes = await runGit(['rev-parse', '--verify', 'HEAD'], {
    cwd: resolved,
    allowFailure: true,
  });
  const hasCommits = headCommitRes.exitCode === 0;

  const symRefRes = await runGit(['symbolic-ref', '--short', 'HEAD'], {
    cwd: resolved,
    allowFailure: true,
  });
  const currentBranch =
    symRefRes.exitCode === 0 && symRefRes.stdout.trim()
      ? symRefRes.stdout.trim()
      : undefined;

  let defaultBranch: string | undefined;
  const originHeadRes = await runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], {
    cwd: resolved,
    allowFailure: true,
  });
  if (originHeadRes.exitCode === 0 && originHeadRes.stdout.trim()) {
    defaultBranch = originHeadRes.stdout
      .trim()
      .replace(/^refs\/remotes\/origin\//u, '');
  }

  if (!defaultBranch) {
    const mainExists = await runGit(['rev-parse', '--verify', 'refs/heads/main'], {
      cwd: resolved,
      allowFailure: true,
    });
    if (mainExists.exitCode === 0) {
      defaultBranch = 'main';
    }
  }

  if (!defaultBranch) {
    const masterExists = await runGit(['rev-parse', '--verify', 'refs/heads/master'], {
      cwd: resolved,
      allowFailure: true,
    });
    if (masterExists.exitCode === 0) {
      defaultBranch = 'master';
    }
  }

  if (!defaultBranch) {
    defaultBranch = currentBranch ?? 'main';
  }

  const statusRes = await runGit(['status', '--porcelain'], {
    cwd: resolved,
    allowFailure: true,
  });
  const hasUncommittedChanges = statusRes.exitCode === 0 && statusRes.stdout.trim().length > 0;

  return {
    path: resolved,
    exists: true,
    isDirectory: true,
    name,
    isGitRepo: true,
    gitRoot,
    defaultBranch,
    ...(currentBranch ? { currentBranch } : {}),
    hasUncommittedChanges,
    hasCommits,
  };
}

const SAFE_BRANCH_RE = /^[a-zA-Z0-9._/-]+$/u;

const EMPTY_COMMIT_ARGS = [
  '-c',
  'user.name=Switchboard',
  '-c',
  'user.email=switchboard@local',
  'commit',
  '--allow-empty',
  '-m',
  'chore: initial empty commit',
] as const;

export async function initGitRepo(
  rawPath: string,
  defaultBranch = 'main',
): Promise<InitGitResult> {
  const branch = defaultBranch.trim() || 'main';
  if (!SAFE_BRANCH_RE.test(branch) || branch.startsWith('-') || branch.includes('..')) {
    throw new Error(`Invalid default branch name: ${branch}`);
  }

  const before = await inspectFolder(rawPath);
  if (!before.exists || !before.isDirectory) {
    throw new Error(`Directory does not exist: ${before.path}`);
  }

  if (
    before.isGitRepo &&
    before.gitRoot &&
    normalizePathForCompare(before.gitRoot) === normalizePathForCompare(before.path)
  ) {
    if (!before.hasCommits) {
      await runGit([...EMPTY_COMMIT_ARGS], { cwd: before.path });
      const refreshed = await inspectFolder(before.path);
      return {
        ...refreshed,
        initialized: false,
        alreadyGitRepo: true,
      };
    }
    return {
      ...before,
      initialized: false,
      alreadyGitRepo: true,
    };
  }

  await runGit(['init', '-b', branch], { cwd: before.path });
  const afterInit = await inspectFolder(before.path);
  if (!afterInit.hasCommits) {
    // Create an empty initial commit without touching/staging any user files so <branch> is a valid Git ref.
    await runGit([...EMPTY_COMMIT_ARGS], { cwd: before.path });
  }
  const after = await inspectFolder(before.path);
  return {
    ...after,
    initialized: true,
    alreadyGitRepo: false,
  };
}
