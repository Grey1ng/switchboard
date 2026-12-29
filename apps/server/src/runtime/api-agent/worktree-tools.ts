import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { jsonSchema, tool, type ToolSet } from 'ai';
import { killProcessTree } from '@switchboard/acp-client';
import type { AgentRole, ApprovalDecision, PermissionMode } from '@switchboard/contracts';
import type { McpCollabBus } from '@switchboard/mcp-bus';
import {
  PermissionPolicyEngine,
  isPathWithinWorktree,
  type PolicyEvaluationResult,
} from '../../policy/permission-policy.js';
import { DEFAULT_TOOL_OUTPUT_MAX_CHARS, truncateToolOutput } from './context-budget.js';

const READ_FILE_MAX_BYTES = 64 * 1024;
const LIST_FILES_MAX_ENTRIES = 300;
const SEARCH_FILES_MAX_RESULTS = 100;
const SEARCH_FILE_MAX_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.pnpm-store']);

export interface ToolAuthorizationRequest {
  action: string;
  toolKind: 'read' | 'write' | 'execute';
  targetPath?: string;
  command?: string;
  description: string;
  policyResult: PolicyEvaluationResult;
}

export interface CreateWorktreeToolsOptions {
  cwd: string;
  role: AgentRole;
  permissionMode: PermissionMode;
  commandWhitelist?: string[];
  defaultBaseBranch?: string;
  policyEngine: PermissionPolicyEngine;
  requestApproval?: (req: ToolAuthorizationRequest) => Promise<ApprovalDecision>;
  defaultCommandTimeoutMs?: number;
  maxToolOutputChars?: number;
}

/**
 * Resolves `targetPath` relative to `cwd` and verifies strict containment inside `cwd`,
 * including dangling symlink targets that `fs.existsSync` alone would skip.
 */
export function resolveSafeWorktreePath(
  cwd: string,
  targetPath: string,
): { ok: true; resolvedPath: string } | { ok: false; error: string } {
  const cleaned = targetPath.trim();
  if (!cleaned) {
    return { ok: false, error: '路径不能为空' };
  }
  const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(cwd, cleaned);
  if (!isPathWithinWorktree(cwd, resolved)) {
    return { ok: false, error: `路径越界，禁止访问 Worktree 之外的文件：${targetPath}` };
  }
  // Guard dangling symlinks pointing outside cwd
  try {
    const stat = fsSync.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      const linkTarget = fsSync.readlinkSync(resolved);
      const resolvedLink = path.resolve(path.dirname(resolved), linkTarget);
      if (!isPathWithinWorktree(cwd, resolvedLink)) {
        return { ok: false, error: `符号链接越界，禁止访问 Worktree 之外的目标：${targetPath}` };
      }
    }
  } catch {
    // Path does not exist yet (e.g. write_file creating a new file); ancestor realpath already verified.
  }
  return { ok: true, resolvedPath: resolved };
}

function isGitPushCommand(command: string): boolean {
  // Match `git ... push` across shell segments (`&&`, `||`, `;`, `|`, newline)
  const segments = command.split(/&&|\|\||[;|\r\n]/u);
  return segments.some((seg) => /^\s*git(?:\s+-[A-Za-z](?:\s+\S+)?|\s+--[\w-]+(?:=\S+)?)*\s+push(?:\s|$)/iu.test(seg));
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function authorizeAction(
  opts: CreateWorktreeToolsOptions,
  input: {
    action: string;
    toolKind: 'read' | 'write' | 'execute';
    targetPath?: string;
    command?: string;
    description: string;
  },
  abortSignal?: AbortSignal,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  if (abortSignal?.aborted) {
    return { allowed: false, reason: '会话已中止，取消执行' };
  }

  const policyResult = opts.policyEngine.evaluate({
    role: opts.role,
    permissionMode: opts.permissionMode,
    worktreeRoot: opts.cwd,
    commandWhitelist: opts.commandWhitelist ?? [],
    defaultBaseBranch: opts.defaultBaseBranch,
    action: input.action,
    toolKind: input.toolKind,
    ...(input.targetPath ? { targetPath: input.targetPath } : {}),
    ...(input.command ? { command: input.command } : {}),
  });

  if (policyResult.outcome === 'AUTO_ALLOW') {
    return { allowed: true };
  }
  if (policyResult.outcome === 'AUTO_DENY') {
    return { allowed: false, reason: policyResult.reason };
  }
  if (!opts.requestApproval) {
    return { allowed: false, reason: `需要人工审批但审批通道未就绪：${policyResult.reason}` };
  }

  const decision = await new Promise<ApprovalDecision>((resolve, reject) => {
    if (abortSignal?.aborted) {
      resolve('DENY');
      return;
    }
    const onAbort = () => resolve('DENY');
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    opts
      .requestApproval!({
        ...input,
        policyResult,
      })
      .then(
        (d) => {
          abortSignal?.removeEventListener('abort', onAbort);
          resolve(d);
        },
        (err) => {
          abortSignal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
  });

  if (decision === 'APPROVE_ONCE' || decision === 'ALLOW_PROJECT_WHITELIST') {
    return { allowed: true };
  }
  return { allowed: false, reason: `人工审批已拒绝或操作已中止：${input.description}` };
}

async function runWorktreeShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  maxOutputChars: number,
  abortSignal?: AbortSignal,
): Promise<{
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
}> {
  if (abortSignal?.aborted) {
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      cancelled: true,
      stdout: '',
      stderr: '命令执行前会话已中止',
    };
  }

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const killTree = () => {
      if (child.pid) {
        void killProcessTree(child.pid).catch(() => undefined);
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    };

    const onAbort = () => {
      cancelled = true;
      killTree();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timer.unref?.();

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      const outBudget = Math.floor(maxOutputChars * 0.7);
      const errBudget = Math.max(1024, maxOutputChars - outBudget);
      resolve({
        ok: exitCode === 0 && !timedOut && !cancelled,
        exitCode,
        timedOut,
        cancelled,
        stdout: truncateToolOutput(stdout, outBudget),
        stderr: truncateToolOutput(stderr, errBudget),
      });
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < maxOutputChars * 4) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxOutputChars * 4) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    child.on('close', (code) => {
      finish(code ?? (timedOut || cancelled ? -1 : 1));
    });
  });
}

export function createWorktreeTools(opts: CreateWorktreeToolsOptions): ToolSet {
  const maxOutputChars = opts.maxToolOutputChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  const defaultTimeoutMs = opts.defaultCommandTimeoutMs ?? 120_000;
  const isWriteRole = opts.role === 'WORKER' || opts.role === 'CONFLICT_RESOLVER';

  const tools: ToolSet = {
    read_file: tool({
      description: '读取 Worktree 内的文本文件内容（返回带行号文本，单次上限 64KB）',
      inputSchema: jsonSchema<{ path: string; startLine?: number; endLine?: number }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于 Worktree 的文件路径' },
          startLine: { type: 'integer', minimum: 1, description: '起始行号（1-based，可选）' },
          endLine: { type: 'integer', minimum: 1, description: '结束行号（1-based，可选）' },
        },
        required: ['path'],
      }),
      execute: async ({ path: relPath, startLine, endLine }) => {
        const safe = resolveSafeWorktreePath(opts.cwd, relPath);
        if (!safe.ok) return { ok: false, denied: true, error: safe.error };
        try {
          const stat = await fs.stat(safe.resolvedPath);
          if (!stat.isFile()) {
            return { ok: false, error: `目标不是普通文件：${relPath}` };
          }
          const fh = await fs.open(safe.resolvedPath, 'r');
          try {
            const readSize = Math.min(stat.size, READ_FILE_MAX_BYTES);
            const buf = Buffer.alloc(readSize);
            if (readSize > 0) {
              await fh.read(buf, 0, readSize, 0);
            }
            if (looksBinary(buf)) {
              return { ok: false, error: `目标为二进制文件，已跳过：${relPath}` };
            }
            const truncatedByBytes = stat.size > READ_FILE_MAX_BYTES;
            const lines = buf.toString('utf8').split(/\r?\n/u);
            const start = Math.max(1, startLine ?? 1);
            const end = Math.min(lines.length, endLine ?? lines.length);
            const numbered = lines
              .slice(start - 1, end)
              .map((line, i) => `${start + i}: ${line}`)
              .join('\n');
            return {
              ok: true,
              path: relPath,
              totalLines: lines.length,
              truncated: truncatedByBytes,
              content: truncateToolOutput(numbered, maxOutputChars),
            };
          } finally {
            await fh.close();
          }
        } catch (err) {
          return {
            ok: false,
            error: `读取文件失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    }),

    list_files: tool({
      description: '列出 Worktree 内目录文件（自动跳过 .git 与 node_modules，最多 300 条）',
      inputSchema: jsonSchema<{ dir?: string; maxDepth?: number }>({
        type: 'object',
        properties: {
          dir: { type: 'string', description: '相对子目录，默认 "."' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 10, description: '最大递归深度，默认 4' },
        },
      }),
      execute: async ({ dir = '.', maxDepth = 4 }) => {
        const safe = resolveSafeWorktreePath(opts.cwd, dir);
        if (!safe.ok) return { ok: false, denied: true, error: safe.error };
        const entries: string[] = [];
        let truncated = false;

        const walk = async (currentDir: string, depth: number): Promise<void> => {
          if (depth > maxDepth || entries.length >= LIST_FILES_MAX_ENTRIES) {
            if (entries.length >= LIST_FILES_MAX_ENTRIES) truncated = true;
            return;
          }
          let items: fsSync.Dirent[];
          try {
            items = await fs.readdir(currentDir, { withFileTypes: true });
          } catch {
            return;
          }
          items.sort((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            if (SKIP_DIRS.has(item.name)) continue;
            const full = path.join(currentDir, item.name);
            if (!isPathWithinWorktree(opts.cwd, full)) continue;
            const rel = path.relative(opts.cwd, full).replace(/\\/gu, '/');
            if (entries.length >= LIST_FILES_MAX_ENTRIES) {
              truncated = true;
              return;
            }
            if (item.isDirectory()) {
              entries.push(`${rel}/`);
              await walk(full, depth + 1);
            } else {
              entries.push(rel);
            }
          }
        };

        await walk(safe.resolvedPath, 1);
        return { ok: true, entries, truncated };
      },
    }),

    search_files: tool({
      description: '在 Worktree 文本文件中搜索关键字或正则（跳过 .git / node_modules，最多 100 行命中）',
      inputSchema: jsonSchema<{ pattern: string; dir?: string; maxResults?: number }>({
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式或字面搜索串' },
          dir: { type: 'string', description: '相对子目录，默认 "."' },
          maxResults: { type: 'integer', minimum: 1, maximum: 100, description: '最大返回行数，默认 50' },
        },
        required: ['pattern'],
      }),
      execute: async ({ pattern, dir = '.', maxResults = 50 }) => {
        const safe = resolveSafeWorktreePath(opts.cwd, dir);
        if (!safe.ok) return { ok: false, denied: true, error: safe.error };
        const limit = Math.min(SEARCH_FILES_MAX_RESULTS, Math.max(1, maxResults));
        let matcher: (line: string) => boolean;
        try {
          const regex = new RegExp(pattern, 'iu');
          matcher = (line) => regex.test(line);
        } catch {
          const needle = pattern.toLowerCase();
          matcher = (line) => line.toLowerCase().includes(needle);
        }

        const matches: Array<{ file: string; line: number; text: string }> = [];
        let truncated = false;

        const walk = async (currentDir: string): Promise<void> => {
          if (matches.length >= limit) {
            truncated = true;
            return;
          }
          let items: fsSync.Dirent[];
          try {
            items = await fs.readdir(currentDir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const item of items) {
            if (matches.length >= limit) {
              truncated = true;
              return;
            }
            if (SKIP_DIRS.has(item.name)) continue;
            const full = path.join(currentDir, item.name);
            if (!isPathWithinWorktree(opts.cwd, full)) continue;
            if (item.isDirectory()) {
              await walk(full);
            } else if (item.isFile()) {
              try {
                const stat = await fs.stat(full);
                if (stat.size > SEARCH_FILE_MAX_BYTES) continue;
                const buf = await fs.readFile(full);
                if (looksBinary(buf)) continue;
                const lines = buf.toString('utf8').split(/\r?\n/u);
                const rel = path.relative(opts.cwd, full).replace(/\\/gu, '/');
                for (let idx = 0; idx < lines.length; idx += 1) {
                  if (matcher(lines[idx]!)) {
                    matches.push({ file: rel, line: idx + 1, text: lines[idx]!.slice(0, 300) });
                    if (matches.length >= limit) {
                      truncated = true;
                      return;
                    }
                  }
                }
              } catch {
                // Skip unreadable file
              }
            }
          }
        };

        await walk(safe.resolvedPath);
        return { ok: true, matches, truncated };
      },
    }),
  };

  if (isWriteRole) {
    tools.write_file = tool({
      description: '在 Worktree 内写入或覆盖文本文件（受路径围栏与分级权限引擎约束）',
      inputSchema: jsonSchema<{ path: string; content: string }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于 Worktree 的文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
      }),
      execute: async ({ path: relPath, content }, { abortSignal }) => {
        const safe = resolveSafeWorktreePath(opts.cwd, relPath);
        if (!safe.ok) return { ok: false, denied: true, error: safe.error };
        const auth = await authorizeAction(
          opts,
          {
            action: 'write_file',
            toolKind: 'write',
            targetPath: safe.resolvedPath,
            description: `写入文件 ${relPath}`,
          },
          abortSignal,
        );
        if (!auth.allowed) return { ok: false, denied: true, error: auth.reason };
        try {
          await fs.mkdir(path.dirname(safe.resolvedPath), { recursive: true });
          await fs.writeFile(safe.resolvedPath, content, 'utf8');
          return { ok: true, path: relPath, bytes: Buffer.byteLength(content, 'utf8') };
        } catch (err) {
          return {
            ok: false,
            error: `写入文件失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    tools.edit_file = tool({
      description: '在 Worktree 内对已有文本文件执行精确局部替换（受路径围栏与分级权限引擎约束）',
      inputSchema: jsonSchema<{ path: string; oldText: string; newText: string }>({
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对于 Worktree 的文件路径' },
          oldText: { type: 'string', description: '待替换的精确原文本片段（须唯一匹配）' },
          newText: { type: 'string', description: '替换后的新文本片段' },
        },
        required: ['path', 'oldText', 'newText'],
      }),
      execute: async ({ path: relPath, oldText, newText }, { abortSignal }) => {
        const safe = resolveSafeWorktreePath(opts.cwd, relPath);
        if (!safe.ok) return { ok: false, denied: true, error: safe.error };
        if (!oldText) {
          return { ok: false, error: 'oldText 不能为空' };
        }
        const auth = await authorizeAction(
          opts,
          {
            action: 'edit_file',
            toolKind: 'write',
            targetPath: safe.resolvedPath,
            description: `编辑文件 ${relPath}`,
          },
          abortSignal,
        );
        if (!auth.allowed) return { ok: false, denied: true, error: auth.reason };
        try {
          const original = await fs.readFile(safe.resolvedPath, 'utf8');
          const firstIdx = original.indexOf(oldText);
          if (firstIdx < 0) {
            return { ok: false, error: `未在 ${relPath} 中找到匹配的 oldText` };
          }
          const secondIdx = original.indexOf(oldText, firstIdx + oldText.length);
          if (secondIdx >= 0) {
            return {
              ok: false,
              error: `oldText 在 ${relPath} 中匹配到多处，请提供更多上下文以消除歧义`,
            };
          }
          const updated =
            original.slice(0, firstIdx) + newText + original.slice(firstIdx + oldText.length);
          await fs.writeFile(safe.resolvedPath, updated, 'utf8');
          return { ok: true, path: relPath, bytes: Buffer.byteLength(updated, 'utf8') };
        } catch (err) {
          return {
            ok: false,
            error: `编辑文件失败：${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    });

    tools.run_command = tool({
      description: '在 Worktree 目录中执行终端命令（受分级权限审批、禁 git push 护栏与超时进程树清理约束）',
      inputSchema: jsonSchema<{ command: string; timeoutMs?: number }>({
        type: 'object',
        properties: {
          command: { type: 'string', description: '待执行的命令行' },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: 300_000,
            description: '超时时间（毫秒，默认 120000）',
          },
        },
        required: ['command'],
      }),
      execute: async ({ command, timeoutMs }, { abortSignal }) => {
        const trimmed = command.trim();
        if (!trimmed) {
          return { ok: false, error: '命令不能为空' };
        }
        if (isGitPushCommand(trimmed)) {
          return {
            ok: false,
            denied: true,
            error: '禁止在 Worktree 内执行 git push（受 Switchboard 安全护栏自动拦截）',
          };
        }
        const auth = await authorizeAction(
          opts,
          {
            action: 'run_command',
            toolKind: 'execute',
            command: trimmed,
            description: `执行命令：${trimmed}`,
          },
          abortSignal,
        );
        if (!auth.allowed) {
          return { ok: false, denied: true, error: auth.reason };
        }
        const effectiveTimeout = Math.min(
          300_000,
          Math.max(1_000, timeoutMs ?? defaultTimeoutMs),
        );
        return runWorktreeShellCommand(
          trimmed,
          opts.cwd,
          effectiveTimeout,
          maxOutputChars,
          abortSignal,
        );
      },
    });
  }

  return tools;
}

/**
 * Directly binds Switchboard's in-process MCP collaboration tools for `role`,
 * reusing the exact same RBAC and schema catalog as external ACP CLIs.
 */
export function createMcpBridgeTools(
  mcpBus: McpCollabBus,
  token: string,
  role: AgentRole,
): ToolSet {
  const defs = mcpBus.listToolsForRole(role);
  const tools: ToolSet = {};
  for (const def of defs) {
    tools[def.name] = tool({
      description: def.description,
      inputSchema: jsonSchema<Record<string, unknown>>(
        def.inputSchema as Parameters<typeof jsonSchema>[0],
      ),
      execute: async (args) => {
        return mcpBus.callTool(token, def.name, (args ?? {}) as Record<string, unknown>);
      },
    });
  }
  return tools;
}
