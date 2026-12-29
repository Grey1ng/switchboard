import fs from 'node:fs';
import path from 'node:path';

export interface UnwrapCmdOptions {
  platform?: NodeJS.Platform;
  existsSync?: (target: string) => boolean;
  readFileSync?: (target: string, encoding: 'utf8') => string;
  nodePath?: string;
}

export interface UnwrappedCommand {
  command: string;
  args: string[];
  unwrapped: boolean;
}

function extractShimScriptTarget(content: string): string | undefined {
  const npmShim =
    /"%_prog%"\s+"([^"]+)"\s+%\*/u.exec(content) ??
    /"%_prog%"\s+([^\s"]+)\s+%\*/u.exec(content);
  if (npmShim?.[1]) return npmShim[1];

  const plainNode = /"?node(?:\.exe)?"?\s+"([^"]+)"\s+%\*/iu.exec(content);
  return plainNode?.[1];
}

/**
 * Unwraps a Windows npm `.cmd`/`.bat` shim into `process.execPath` + `[entryScript, ...args]`
 * so Node 24 never throws `spawn EINVAL` and stdio never passes through a `cmd.exe` shell.
 */
export function unwrapWindowsCmdShim(
  command: string,
  args: string[],
  options: UnwrapCmdOptions = {},
): UnwrappedCommand {
  const platform = options.platform ?? process.platform;
  const existsSync = options.existsSync ?? fs.existsSync;
  const readFileSync = options.readFileSync ?? ((p: string) => fs.readFileSync(p, 'utf8'));

  if (platform !== 'win32' || !/\.(cmd|bat)$/iu.test(command) || !existsSync(command)) {
    return { command, args, unwrapped: false };
  }

  try {
    const content = readFileSync(command, 'utf8');
    const rawTarget = extractShimScriptTarget(content);
    if (!rawTarget || !rawTarget.trim()) {
      return { command, args, unwrapped: false };
    }

    const scriptDir = path.dirname(path.resolve(command));
    const expanded = rawTarget
      .trim()
      .replace(/%dp0%[\\/]?/giu, `${scriptDir}${path.sep}`);
    if (/%[a-z_]+%/iu.test(expanded)) {
      return { command, args, unwrapped: false };
    }

    const resolvedScript = path.resolve(expanded);
    if (!existsSync(resolvedScript)) {
      return { command, args, unwrapped: false };
    }

    return {
      command: options.nodePath ?? process.execPath,
      args: [resolvedScript, ...args],
      unwrapped: true,
    };
  } catch {
    return { command, args, unwrapped: false };
  }
}
