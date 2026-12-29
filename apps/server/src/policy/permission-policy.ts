import fs from 'node:fs';
import path from 'node:path';
import type { AgentRole, PermissionMode } from '@switchboard/contracts';
import { ROLE_TOOL_SETS } from '@switchboard/mcp-bus';

export type PermissionOutcome = 'AUTO_ALLOW' | 'AUTO_DENY' | 'REQUIRE_APPROVAL';
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface PolicyEvaluationInput {
  role: AgentRole;
  permissionMode: PermissionMode;
  worktreeRoot: string;
  commandWhitelist?: string[];
  action: string;
  targetPath?: string;
  command?: string;
  toolKind?: string;
  mcpServerName?: string;
  mcpToolName?: string;
  defaultBaseBranch?: string;
}

export interface PolicyEvaluationResult {
  outcome: PermissionOutcome;
  riskLevel: RiskLevel;
  riskTags: string[];
  reason: string;
}

interface SegmentVerdict {
  outcome: PermissionOutcome;
  riskLevel: RiskLevel;
  tags: string[];
  reason: string;
  readOnly: boolean;
}

function resolveRealPathAllowMissing(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  let cursor = resolved;
  const suffix: string[] = [];
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(cursor)) {
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  let baseReal = cursor;
  try {
    baseReal = fs.realpathSync.native(cursor);
  } catch {
    try {
      baseReal = fs.realpathSync(cursor);
    } catch {
      // fall back to resolved path
    }
  }
  return path.resolve(baseReal, ...suffix);
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/u, '');
  const isWindowsStyle = process.platform === 'win32' || /^[a-zA-Z]:/u.test(resolved);
  return isWindowsStyle ? resolved.toLowerCase() : resolved;
}

/**
 * Strict path containment check resolving `..`, `/` vs `\`, case-insensitive drives,
 * sibling-prefix traps (`wt\ab` vs `wt\ab2`), and symlink/junction escapes.
 */
function resolveTargetPath(worktreeRoot: string, targetPath: string): string {
  const clean = targetPath.trim().replace(/^"|"$/gu, '');
  if (!clean) return clean;
  if (path.isAbsolute(clean) || /^[a-zA-Z]:/u.test(clean) || clean.startsWith('\\')) {
    return path.resolve(clean);
  }
  return path.resolve(worktreeRoot, clean);
}

export function isPathWithinWorktree(worktreeRoot: string, targetPath: string): boolean {
  try {
    const cleanTarget = resolveTargetPath(worktreeRoot, targetPath);
    if (!cleanTarget) return false;
    const realRoot = normalizeForCompare(resolveRealPathAllowMissing(path.resolve(worktreeRoot)));
    const realTarget = normalizeForCompare(resolveRealPathAllowMissing(cleanTarget));
    const rel = path.relative(realRoot, realTarget);
    if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) return false;
    const lexRoot = normalizeForCompare(path.resolve(worktreeRoot));
    const lexTarget = normalizeForCompare(cleanTarget);
    const lexRel = path.relative(lexRoot, lexTarget);
    return lexRel === '' || (!lexRel.startsWith('..') && !path.isAbsolute(lexRel));
  } catch {
    return false;
  }
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '&' || ch === '|') {
      const next = command[i + 1];
      if (next === ch || ch === '&') {
        segments.push(current);
        current = '';
        if (next === ch) i++;
        continue;
      }
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function stripGitGlobalFlags(tokens: string[]): string[] {
  // Strip leading `git -C <dir>` / `git -c k=v` so subcommand checks see the subcommand.
  if (tokens[0]?.toLowerCase() !== 'git') return tokens;
  let idx = 1;
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if ((t === '-C' || t === '-c' || t === '--git-dir' || t === '--work-tree') && tokens[idx + 1]) {
      idx += 2;
    } else if (t.startsWith('-')) {
      idx += 1;
    } else {
      break;
    }
  }
  return [tokens[0]!, ...tokens.slice(idx)];
}

const SAFE_READ_PREFIXES: string[] = [
  'pnpm test',
  'pnpm run test',
  'pnpm run test:unit',
  'npm test',
  'npm run test',
  'vitest run',
  'vitest',
  'tsc',
  'pnpm typecheck',
  'pnpm run typecheck',
  'pnpm exec tsc',
  'pnpm -r typecheck',
  'pnpm -r build',
  'pnpm build',
  'eslint',
  'node --version',
  'node -v',
  'npm --version',
  'pnpm --version',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git rev-parse',
  'git ls-files',
  'git ls-tree',
  'git cat-file',
  'git blame',
  'git describe',
  'git remote -v',
  'git remote get-url',
  'git worktree list',
  'ls',
  'dir',
  'cat',
  'type',
  'Get-Content',
  'Get-ChildItem',
  'pwd',
  'Get-Location',
  'rg',
  'grep',
  'findstr',
];

function matchesCommandPrefix(lowerSeg: string, prefix: string): boolean {
  const lp = prefix.toLowerCase();
  return lowerSeg === lp || lowerSeg.startsWith(`${lp} `);
}

export interface ShellSubstitutionDetection {
  detected: boolean;
  reason: string;
  nestedCommands: string[];
}

function decodeBase64CommandCandidates(raw: string): string[] {
  const cleaned = raw.trim().replace(/^['"]|['"]$/gu, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/u.test(cleaned)) {
    return [];
  }
  const results: string[] = [];
  try {
    const buf = Buffer.from(cleaned, 'base64');
    const utf16 = buf.toString('utf16le').replace(/\0/gu, '').trim();
    if (utf16) results.push(utf16);
    const utf8 = buf.toString('utf8').replace(/\0/gu, '').trim();
    if (utf8 && utf8 !== utf16) results.push(utf8);
  } catch {
    // ignore malformed base64
  }
  return results;
}

export function detectShellSubstitutionOrNestedExec(
  rawCommand: string,
  segments: string[],
): ShellSubstitutionDetection {
  const nestedCommands: string[] = [];
  const reasons: string[] = [];

  // 1. Scan rawCommand for unescaped command substitution `$(...)`, backticks `` `...` ``,
  //    and process substitution `<(...)` / `>(...)` outside single quotes.
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rawCommand.length; i++) {
    const ch = rawCommand[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      const next = rawCommand[i + 1];
      if (next && '$`"<>\'\\()'.includes(next)) {
        i += 1;
        continue;
      }
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }

    // $(...) command substitution (unquoted or inside double quotes)
    if (ch === '$' && rawCommand[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < rawCommand.length && depth > 0) {
        if (rawCommand[j] === '\\' && j + 1 < rawCommand.length) {
          j += 2;
          continue;
        }
        if (rawCommand[j] === '(') depth += 1;
        else if (rawCommand[j] === ')') depth -= 1;
        j += 1;
      }
      const inner = rawCommand.slice(i + 2, depth === 0 ? j - 1 : j).trim();
      if (inner) nestedCommands.push(inner);
      reasons.push('Shell command substitution $(...) is blocked from auto-allow');
      i = Math.max(i, j - 1);
      continue;
    }

    // `...` backtick command substitution (unquoted or inside double quotes)
    if (ch === '`') {
      let j = i + 1;
      while (j < rawCommand.length) {
        if (rawCommand[j] === '\\' && j + 1 < rawCommand.length) {
          j += 2;
          continue;
        }
        if (rawCommand[j] === '`') break;
        j += 1;
      }
      const inner = rawCommand.slice(i + 1, j).trim();
      if (inner) nestedCommands.push(inner);
      reasons.push('Backtick command substitution (`...`) is blocked from auto-allow');
      i = j;
      continue;
    }

    // <(...) or >(...) process substitution (unquoted)
    if (quote === null && (ch === '<' || ch === '>') && rawCommand[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < rawCommand.length && depth > 0) {
        if (rawCommand[j] === '(') depth += 1;
        else if (rawCommand[j] === ')') depth -= 1;
        j += 1;
      }
      const inner = rawCommand.slice(i + 2, depth === 0 ? j - 1 : j).trim();
      if (inner) nestedCommands.push(inner);
      reasons.push('Process substitution <(...)/(>...) is blocked from auto-allow');
      i = Math.max(i, j - 1);
      continue;
    }
  }

  // 2. Check each segment for nested shell / interpreter invocations.
  for (const seg of segments) {
    const tokens = tokenize(seg);
    if (tokens.length === 0) continue;
    const cmdBase = path.basename(tokens[0]!.replace(/\\/gu, '/')).toLowerCase();
    const rest = tokens.slice(1);
    const lowerRest = rest.map((t) => t.toLowerCase());

    if (
      cmdBase === 'powershell' ||
      cmdBase === 'powershell.exe' ||
      cmdBase === 'pwsh' ||
      cmdBase === 'pwsh.exe'
    ) {
      for (let i = 0; i < lowerRest.length; i++) {
        const arg = lowerRest[i]!;
        if (arg === '-encodedcommand' || arg === '-enc' || arg === '-ec' || arg === '-e') {
          const payload = rest[i + 1] ?? '';
          if (payload) {
            nestedCommands.push(payload, ...decodeBase64CommandCandidates(payload));
          }
          reasons.push(`Nested PowerShell encoded execution (${tokens[0]} ${rest[i]}) is blocked from auto-allow`);
          break;
        }
        if (arg === '-command' || arg === '-c' || arg === '/c') {
          const body = rest.slice(i + 1).join(' ').trim();
          if (body) nestedCommands.push(body);
          reasons.push(`Nested PowerShell command execution (${tokens[0]} ${rest[i]}) is blocked from auto-allow`);
          break;
        }
        if (arg === 'iex' || arg === 'invoke-expression') {
          const body = rest.slice(i + 1).join(' ').trim();
          if (body) nestedCommands.push(body);
          reasons.push(`Nested PowerShell Invoke-Expression (${rest[i]}) is blocked from auto-allow`);
          break;
        }
      }
      continue;
    }

    if (cmdBase === 'iex' || cmdBase === 'invoke-expression') {
      const body = rest.join(' ').trim();
      if (body) nestedCommands.push(body);
      reasons.push(`Dynamic PowerShell execution (${tokens[0]}) is blocked from auto-allow`);
      continue;
    }

    if (cmdBase === 'cmd' || cmdBase === 'cmd.exe') {
      const idx = lowerRest.findIndex(
        (a) => a === '/c' || a === '/k' || a.startsWith('/c') || a.startsWith('/k'),
      );
      if (idx >= 0) {
        const flag = rest[idx]!;
        const inlineTail = flag.length > 2 ? flag.slice(2) : '';
        const body = [inlineTail, ...rest.slice(idx + 1)].filter(Boolean).join(' ').trim();
        if (body) nestedCommands.push(body);
        reasons.push(`Nested cmd execution (${tokens[0]} ${flag.slice(0, 2)}) is blocked from auto-allow`);
      }
      continue;
    }

    if (
      cmdBase === 'sh' ||
      cmdBase === 'bash' ||
      cmdBase === 'zsh' ||
      cmdBase === 'dash' ||
      cmdBase === 'ksh'
    ) {
      const idx = lowerRest.findIndex((a) => a === '-c' || /^-[a-z]*c[a-z]*$/u.test(a));
      if (idx >= 0) {
        const body = rest.slice(idx + 1).join(' ').trim();
        if (body) nestedCommands.push(body);
        reasons.push(`Nested shell execution (${tokens[0]} ${rest[idx]}) is blocked from auto-allow`);
      }
      continue;
    }
  }

  return {
    detected: reasons.length > 0,
    reason: [...new Set(reasons)].join('; '),
    nestedCommands,
  };
}

export class PermissionPolicyEngine {
  private readonly defaultBaseBranch: string;

  constructor(options: { defaultBaseBranch?: string } = {}) {
    this.defaultBaseBranch = options.defaultBaseBranch ?? 'main';
  }

  evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult {
    // Rule 0 (Highest priority): Built-in Switchboard MCP collaboration tools bypass shell checks
    // and are authorized strictly against ROLE_TOOL_SETS RBAC.
    const mcpServerName = input.mcpServerName?.trim().toLowerCase();
    const mcpToolName = input.mcpToolName?.trim();
    if (mcpServerName === 'switchboard' && mcpToolName) {
      const allowedTools = ROLE_TOOL_SETS[input.role] ?? [];
      if (allowedTools.includes(mcpToolName)) {
        return this.allow('Built-in Switchboard MCP tool allowed for role');
      }
      return this.deny(
        'HIGH',
        ['mcp-tool-forbidden'],
        `Built-in Switchboard MCP tool "${mcpToolName}" is forbidden for role ${input.role}`,
      );
    }

    const commandWhitelist = input.commandWhitelist ?? [];
    const baseBranch = input.defaultBaseBranch ?? this.defaultBaseBranch;
    const kind = `${input.toolKind ?? ''} ${input.action}`.toLowerCase();
    const hasCommand = typeof input.command === 'string' && input.command.trim().length > 0;
    const isShell = hasCommand || /\b(execute|shell|bash|terminal|run_command)\b/u.test(kind);
    const isWriteFile =
      !isShell &&
      /(\bedit\b|\bwrite\b|\bdelete\b|\bremove\b|\bmove\b|\brename\b|\bpatch\b|create_file|write_file|edit_file|str_replace|notebook_edit|apply_patch|file\.write|file\.edit|file\.delete|fs\.write)/u.test(
        kind,
      );
    const isReadFile = !isShell && !isWriteFile;

    // Rule 1: Read-only roles (COORDINATOR / REVIEWER) override any permissionMode.
    if (input.role === 'COORDINATOR' || input.role === 'REVIEWER') {
      if (isWriteFile) {
        return this.deny(
          'HIGH',
          ['read-only-role', 'role-write-blocked'],
          `${input.role} is forced read-only and cannot modify files (permissionMode=${input.permissionMode} ignored)`,
        );
      }
      if (isShell) {
        if (!hasCommand) {
          return this.deny(
            'HIGH',
            ['read-only-role', 'execute-non-shell'],
            `${input.role} is forced read-only and cannot invoke non-shell execute tools`,
          );
        }
        const verdict = this.evaluateShell(
          input.command,
          input.worktreeRoot,
          baseBranch,
          commandWhitelist,
          input.permissionMode,
        );
        if (verdict.readOnly && verdict.outcome === 'AUTO_ALLOW') {
          return this.allow('Read-only shell allowed for read-only role');
        }
        return this.deny(
          'HIGH',
          [...new Set(['read-only-role', ...verdict.tags])],
          `${input.role} is forced read-only and cannot run modifying shell commands (permissionMode=${input.permissionMode} ignored)`,
        );
      }
      // Pure read / search for read-only roles: check target path containment
      if (input.targetPath) {
        if (isPathWithinWorktree(input.worktreeRoot, input.targetPath)) {
          return this.allow('Read inside worktree allowed for read-only role');
        }
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          riskTags: ['out-of-worktree', 'read-outside'],
          reason: `Read target ${input.targetPath} is outside worktree root ${input.worktreeRoot}`,
        };
      }
      return this.allow('Read-only inspection allowed for read-only role');
    }

    // Non read-only roles (WORKER / CONFLICT_RESOLVER)
    if (isShell) {
      if (!hasCommand) {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          riskTags: ['execute-non-shell'],
          reason: 'Non-shell execute tool invocation without command requires human approval',
        };
      }
      const segVerdict = this.evaluateShell(
        input.command,
        input.worktreeRoot,
        baseBranch,
        commandWhitelist,
        input.permissionMode,
      );
      return {
        outcome: segVerdict.outcome,
        riskLevel: segVerdict.riskLevel,
        riskTags: segVerdict.tags,
        reason: segVerdict.reason,
      };
    }

    if (isWriteFile) {
      if (!input.targetPath) {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          riskTags: ['file-write', 'unverified-path'],
          reason: 'File write request did not specify a targetPath; requires human review',
        };
      }
      const inside = isPathWithinWorktree(input.worktreeRoot, input.targetPath);
      if (!inside) {
        if (input.permissionMode === 'FULL_ACCESS') {
          return this.deny(
            'HIGH',
            ['file-write', 'out-of-worktree'],
            `FULL_ACCESS still blocks file writes outside worktree root (${input.targetPath})`,
          );
        }
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'HIGH',
          riskTags: ['file-write', 'out-of-worktree'],
          reason: `Target path ${input.targetPath} escapes worktree root ${input.worktreeRoot}`,
        };
      }

      if (input.permissionMode === 'SUPERVISED') {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          riskTags: ['file-write', 'supervised-mode'],
          reason: 'SUPERVISED mode requires approval for all file writes',
        };
      }
      return this.allow('File write inside worktree auto-allowed');
    }

    // Read-only file / tool actions
    if (input.targetPath && !isPathWithinWorktree(input.worktreeRoot, input.targetPath)) {
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'MEDIUM',
        riskTags: ['out-of-worktree', 'read-outside'],
        reason: `Read target ${input.targetPath} is outside worktree root ${input.worktreeRoot}`,
      };
    }
    if (input.permissionMode === 'SUPERVISED') {
      return this.allow('Read-only operation auto-allowed in SUPERVISED mode');
    }
    return this.allow('Read-only operation auto-allowed');
  }

  private evaluateShell(
    command: string | undefined,
    worktreeRoot: string,
    baseBranch: string,
    whitelist: string[],
    permissionMode: PermissionMode,
  ): SegmentVerdict {
    const safeCommand = typeof command === 'string' ? command : '';
    const segments = splitShellSegments(safeCommand);
    if (segments.length === 0) {
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'MEDIUM',
        tags: ['shell-unknown'],
        reason: 'Empty or unparsable shell command requires approval',
        readOnly: false,
      };
    }

    const subDetect = detectShellSubstitutionOrNestedExec(safeCommand, segments);
    if (subDetect.detected) {
      if (permissionMode === 'FULL_ACCESS') {
        const hardBlocked = this.findHardBlockInNested(
          [safeCommand, ...subDetect.nestedCommands],
          worktreeRoot,
          baseBranch,
        );
        if (hardBlocked) {
          return {
            outcome: 'AUTO_DENY',
            riskLevel: 'HIGH',
            tags: [...new Set(['shell-command-substitution', ...hardBlocked.tags])],
            reason: `${subDetect.reason}; ${hardBlocked.reason}`,
            readOnly: false,
          };
        }
        return {
          outcome: 'AUTO_ALLOW',
          riskLevel: 'LOW',
          tags: ['shell-command-substitution', 'full-access-shell'],
          reason: 'Nested shell or command substitution allowed in FULL_ACCESS (no hard-blocked action)',
          readOnly: false,
        };
      }
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'HIGH',
        tags: ['shell-command-substitution'],
        reason: subDetect.reason,
        readOnly: false,
      };
    }

    const verdicts = segments.map((seg) =>
      this.evaluateShellSegment(seg, worktreeRoot, baseBranch, whitelist, permissionMode),
    );

    const denied = verdicts.find((v) => v.outcome === 'AUTO_DENY');
    if (denied) {
      return denied;
    }
    const needApproval = verdicts.filter((v) => v.outcome === 'REQUIRE_APPROVAL');
    const anyHighRisk = verdicts.find((v) => v.riskLevel === 'HIGH');
    if (needApproval.length > 0) {
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: anyHighRisk ? 'HIGH' : 'MEDIUM',
        tags: [...new Set(verdicts.flatMap((v) => v.tags))],
        reason: needApproval.map((v) => v.reason).join('; '),
        readOnly: false,
      };
    }
    const allReadOnly = verdicts.every((v) => v.readOnly);
    return {
      outcome: 'AUTO_ALLOW',
      riskLevel: 'LOW',
      tags: [...new Set(verdicts.flatMap((v) => v.tags))],
      reason: 'Safe whitelisted / read-only shell command inside worktree',
      readOnly: allReadOnly,
    };
  }

  private evaluateShellSegment(
    seg: string,
    worktreeRoot: string,
    baseBranch: string,
    whitelist: string[],
    permissionMode: PermissionMode,
  ): SegmentVerdict {
    const lower = seg.toLowerCase();
    const rawTokens = tokenize(seg);
    const tokens = stripGitGlobalFlags(rawTokens);
    const sub = (tokens[0] ?? '').toLowerCase();
    const args = tokens.slice(1).map((t) => t);
    const lowerArgs = args.map((a) => a.toLowerCase());
    const hasRedirection = /(^|[^<>])[<>]{1,2}/u.test(seg);
    const hasCdOutside = /^cd\b/u.test(lower) && args.some((a) => !isPathWithinWorktree(worktreeRoot, a));

    // 1. Hard blocks (apply in every permissionMode, including FULL_ACCESS)
    if (sub === 'git' && lowerArgs[0] === 'push') {
      const force = lowerArgs.some((a) => a === '--force' || a === '-f' || a === '--force-with-lease' || a === '--mirror');
      const pushesBase = args.some(
        (a, i) => a === baseBranch || a.endsWith(`:${baseBranch}`) || lowerArgs[i] === `refs/heads/${baseBranch.toLowerCase()}`,
      );
      if (force || pushesBase) {
        return {
          outcome: 'AUTO_DENY',
          riskLevel: 'HIGH',
          tags: ['git-push', force ? 'git-push-force' : 'base-branch'],
          reason: force ? 'Force git push is strictly blocked' : `Pushing base branch ${baseBranch} is strictly blocked`,
          readOnly: false,
        };
      }
    }

    // Base branch checkout / switch / branch deletion / update-ref hard protection
    if (sub === 'git') {
      const subCmd = lowerArgs[0] ?? '';
      const baseTargets = args.slice(1).filter((a) => a === baseBranch);
      if (
        (subCmd === 'checkout' || subCmd === 'switch' || subCmd === 'branch' || subCmd === 'update-ref') &&
        (baseTargets.length > 0 || args.some((a) => a === `refs/heads/${baseBranch}`))
      ) {
        return {
          outcome: 'AUTO_DENY',
          riskLevel: 'HIGH',
          tags: ['base-branch'],
          reason: `Direct modification or checkout of base branch ${baseBranch} inside Worktree is blocked`,
          readOnly: false,
        };
      }
    }

    // 2. Shell redirection / cd escape handling
    if (hasRedirection) {
      const redirMatch = />>?\s*("([^"]+)"|'([^']+)'|([^\s;&|]+))/u.exec(seg);
      const redirTarget = redirMatch?.[2] ?? redirMatch?.[3] ?? redirMatch?.[4];
      if (redirTarget && !isPathWithinWorktree(worktreeRoot, redirTarget)) {
        return {
          outcome: 'AUTO_DENY',
          riskLevel: 'HIGH',
          tags: ['shell-write', 'out-of-worktree'],
          reason: `Shell output redirection escapes worktree root: ${redirTarget}`,
          readOnly: false,
        };
      }
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'MEDIUM',
        tags: ['shell-write', 'redirection'],
        reason: 'Shell output redirection is a write operation requiring approval',
        readOnly: false,
      };
    }

    if (hasCdOutside) {
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'MEDIUM',
        tags: ['cd-outside', 'out-of-worktree'],
        reason: 'Changing working directory outside worktree requires approval',
        readOnly: false,
      };
    }

    // 3. Explicit user whitelist (after hard-block checks)
    const whitelisted = whitelist.some((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return false;
      return lower === trimmed.toLowerCase() || lower.startsWith(`${trimmed.toLowerCase()} `);
    });
    if (whitelisted) {
      const readOnly = !this.looksDestructive(lowerArgs);
      if (permissionMode === 'SUPERVISED' && !readOnly) {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          tags: ['whitelisted-command', 'supervised-mode'],
          reason: 'SUPERVISED mode requires approval for shell commands',
          readOnly: false,
        };
      }
      return {
        outcome: 'AUTO_ALLOW',
        riskLevel: 'LOW',
        tags: ['whitelisted-command'],
        reason: 'Command matches project commandWhitelist',
        readOnly,
      };
    }

    // 4. Built-in safe read-only / test / typecheck commands
    const isSafeBuiltin =
      sub === 'git'
        ? this.isSafeGitReadonly(sub, lowerArgs)
        : SAFE_READ_PREFIXES.some((p) => matchesCommandPrefix(lower, p) && !p.startsWith('git'));

    if (isSafeBuiltin) {
      // Verify explicit path arguments in safe commands do not point outside worktree
      const pathTokens = rawTokens.filter((a) => /^[a-zA-Z]:[\\/]/u.test(a) || a.startsWith('..'));
      const outsidePath = pathTokens.find((p) => !isPathWithinWorktree(worktreeRoot, p));
      if (outsidePath) {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          tags: ['out-of-worktree'],
          reason: `Command references path outside worktree: ${outsidePath}`,
          readOnly: false,
        };
      }
      const readOnly = this.isReadOnlyBuiltin(sub, lowerArgs, lower);
      if (permissionMode === 'SUPERVISED' && !readOnly) {
        return {
          outcome: 'REQUIRE_APPROVAL',
          riskLevel: 'MEDIUM',
          tags: ['safe-builtin-command', 'supervised-mode'],
          reason: 'SUPERVISED mode requires approval for build/test and non-read-only shell commands',
          readOnly: false,
        };
      }
      return {
        outcome: 'AUTO_ALLOW',
        riskLevel: 'LOW',
        tags: ['safe-builtin-command'],
        reason: 'Built-in safe read-only/build/test command',
        readOnly,
      };
    }

    // 5. High-risk commands (git push non-force, reset --hard, rm -rf, Remove-Item -Recurse, db:migrate)
    if (sub === 'git' && lowerArgs[0] === 'push') {
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'HIGH',
        tags: ['git-push'],
        reason: 'git push to remote requires human approval and is blocked by Worktree push guard',
        readOnly: false,
      };
    }

    const destructive = this.classifyHighRisk(sub, lowerArgs, lower);
    if (destructive) {
      const pathTokens = rawTokens.filter(
        (a) => /^[a-zA-Z]:[\\/]/u.test(a) || a.startsWith('..') || (a.startsWith('/') && !a.startsWith('//')),
      );
      const outsidePath = pathTokens.find((p) => !isPathWithinWorktree(worktreeRoot, p));
      if (outsidePath) {
        return {
          outcome: 'AUTO_DENY',
          riskLevel: 'HIGH',
          tags: [...destructive.tags, 'out-of-worktree'],
          reason: `${destructive.reason}; destructive target outside worktree: ${outsidePath}`,
          readOnly: false,
        };
      }
      return {
        outcome: 'REQUIRE_APPROVAL',
        riskLevel: 'HIGH',
        tags: destructive.tags,
        reason: destructive.reason,
        readOnly: false,
      };
    }

    // 6. General commands: in FULL_ACCESS allow in-worktree shell, in GRADED/SUPERVISED require approval
    if (permissionMode === 'FULL_ACCESS') {
      return {
        outcome: 'AUTO_ALLOW',
        riskLevel: 'LOW',
        tags: ['full-access-shell'],
        reason: 'General shell command allowed',
        readOnly: false,
      };
    }
    return {
      outcome: 'REQUIRE_APPROVAL',
      riskLevel: 'MEDIUM',
      tags: ['shell-unlisted'],
      reason: 'Shell command is not in safe whitelist; requires human approval',
      readOnly: false,
    };
  }

  private isSafeGitReadonly(_sub: string, lowerArgs: string[]): boolean {
    const subCmd = lowerArgs[0] ?? '';
    if (subCmd === 'status' || subCmd === 'diff' || subCmd === 'log' || subCmd === 'show') {
      return !lowerArgs.some((a) => a === '--output' || a.startsWith('--output='));
    }
    if (
      subCmd === 'rev-parse' ||
      subCmd === 'ls-files' ||
      subCmd === 'ls-tree' ||
      subCmd === 'cat-file' ||
      subCmd === 'blame' ||
      subCmd === 'describe'
    ) {
      return true;
    }
    if (subCmd === 'branch') {
      return lowerArgs.length === 1 || lowerArgs.slice(1).every((a) => ['-a', '-l', '-r', '--list', '--all', '--remotes'].includes(a));
    }
    if (subCmd === 'tag') {
      return lowerArgs.length === 1 || lowerArgs[1] === '-l' || lowerArgs[1] === '--list';
    }
    if (subCmd === 'remote') {
      return lowerArgs.length === 1 || (lowerArgs[1] === '-v') || (lowerArgs[1] === 'get-url');
    }
    if (subCmd === 'worktree') {
      return lowerArgs[1] === 'list';
    }
    return false;
  }

  private isReadOnlyBuiltin(sub: string, lowerArgs: string[], lower: string): boolean {
    if (sub === 'git') {
      return !/^(pnpm|npm)\s+(test|run test|build|run test:unit)\b/u.test(lower) && sub === 'git';
    }
    if (lower.startsWith('tsc') || lower.includes('typecheck')) return true;
    return !/^(pnpm|npm|vitest|eslint)/u.test(lower);
  }

  private looksDestructive(lowerArgs: string[]): boolean {
    const s = lowerArgs.join(' ');
    return /\brm\b|remove-item|reset\s+--hard|push\b|migrate\b/u.test(s);
  }

  private classifyHighRisk(
    sub: string,
    lowerArgs: string[],
    lower: string,
  ): { tags: string[]; reason: string } | null {
    if (sub === 'git') {
      const subCmd = lowerArgs[0];
      if (subCmd === 'reset' && lowerArgs.includes('--hard')) {
        return { tags: ['git-reset-hard'], reason: 'git reset --hard is high-risk' };
      }
      if (subCmd === 'merge' || subCmd === 'rebase') {
        return { tags: ['git-merge'], reason: `git ${subCmd} requires review` };
      }
    }
    if (sub === 'rm') {
      const flags = lowerArgs.filter((a) => a.startsWith('-')).join('');
      if (flags.includes('r') || flags.includes('f')) {
        return { tags: ['destructive-rm'], reason: 'Recursive/forced rm command is high-risk' };
      }
    }
    if (sub === 'remove-item' || lower.startsWith('remove-item')) {
      if (lower.includes('-recurse') || lower.includes(' -r ')) {
        return { tags: ['remove-item-recurse'], reason: 'Remove-Item -Recurse is high-risk' };
      }
    }
    if (sub === 'rmdir' || sub === 'rd' || lower.includes('rd /s') || lower.includes('rmdir /s')) {
      if (lowerArgs.some((a) => a === '/s' || a.startsWith('/s'))) {
        return { tags: ['destructive-rmdir'], reason: 'Recursive rmdir is high-risk' };
      }
    }
    if (
      lower.includes('db:migrate') ||
      lower.includes('prisma migrate') ||
      lower.includes('knex migrate') ||
      lower.includes('migrate deploy') ||
      lower.includes('sequelize db:migrate')
    ) {
      return { tags: ['db-migrate'], reason: 'Database migration commands are blocked from auto-run' };
    }
    if ((sub === 'npm' || sub === 'pnpm') && lowerArgs.includes('-g')) {
      return { tags: ['global-install'], reason: 'Global package installation is not allowed in Worktree' };
    }
    return null;
  }

  private findHardBlockInNested(
    candidates: string[],
    worktreeRoot: string,
    baseBranch: string,
  ): SegmentVerdict | null {
    for (const candidate of candidates) {
      const subSegments = splitShellSegments(candidate);
      for (const seg of subSegments) {
        const verdict = this.evaluateShellSegment(seg, worktreeRoot, baseBranch, [], 'FULL_ACCESS');
        if (verdict.outcome === 'AUTO_DENY') {
          return verdict;
        }
      }
    }
    return null;
  }

  private allow(reason: string): PolicyEvaluationResult {
    return { outcome: 'AUTO_ALLOW', riskLevel: 'LOW', riskTags: [], reason };
  }

  private deny(riskLevel: RiskLevel, riskTags: string[], reason: string): PolicyEvaluationResult {
    return { outcome: 'AUTO_DENY', riskLevel, riskTags, reason };
  }
}
