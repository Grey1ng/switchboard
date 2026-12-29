import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionPolicyEngine, isPathWithinWorktree } from './index.js';

describe('PermissionPolicyEngine', () => {
  const engine = new PermissionPolicyEngine({ defaultBaseBranch: 'main' });
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles Windows path case, mixed separators, .. traversal and sibling prefix traps', () => {
    const root = 'E:\\Switchboard\\wt\\ab';
    const base = {
      role: 'WORKER' as const,
      worktreeRoot: root,
      commandWhitelist: [],
      action: 'edit',
      toolKind: 'edit',
    };

    // Same drive different case + mixed slash -> AUTO_ALLOW
    expect(engine.evaluate({ ...base, permissionMode: 'GRADED', targetPath: 'e:/switchboard/WT/ab/src/app.ts' }).outcome).toBe('AUTO_ALLOW');
    expect(engine.evaluate({ ...base, permissionMode: 'FULL_ACCESS', targetPath: 'E:\\SWITCHBOARD\\wt\\ab\\深目录\\文件.ts' }).outcome).toBe('AUTO_ALLOW');

    // Sibling prefix trap wt\ab2 must NOT be treated as inside wt\ab
    expect(isPathWithinWorktree(root, 'E:\\Switchboard\\wt\\ab2\\evil.ts')).toBe(false);
    expect(
      engine.evaluate({ ...base, permissionMode: 'FULL_ACCESS', targetPath: 'e:\\switchboard\\wt\\ab2\\evil.ts' }).outcome,
    ).toBe('AUTO_DENY');
    expect(
      engine.evaluate({ ...base, permissionMode: 'GRADED', targetPath: 'E:\\Switchboard\\wt\\ab2\\evil.ts' }).outcome,
    ).not.toBe('AUTO_ALLOW');

    // `..` traversal escaping worktree, mixed / and \
    const traversal = 'E:\\Switchboard\\wt\\ab\\sub\\..\\..\\ab2\\secret.txt';
    expect(isPathWithinWorktree(root, traversal)).toBe(false);
    expect(engine.evaluate({ ...base, permissionMode: 'FULL_ACCESS', targetPath: traversal }).outcome).toBe('AUTO_DENY');
    expect(engine.evaluate({ ...base, permissionMode: 'GRADED', targetPath: traversal }).outcome).toBe('REQUIRE_APPROVAL');

    // Relative traversal with forward slashes
    expect(engine.evaluate({ ...base, permissionMode: 'FULL_ACCESS', targetPath: './sub/../../outside.txt' }).outcome).toBe('AUTO_DENY');

    // Chinese paths and Chinese sibling traversal
    const zhRoot = 'E:\\项目仓库\\工作树甲';
    expect(isPathWithinWorktree(zhRoot, 'e:\\项目仓库\\工作树甲\\源码\\组件.tsx')).toBe(true);
    expect(isPathWithinWorktree(zhRoot, 'E:/项目仓库/工作树甲/../机密/密钥.txt')).toBe(false);
    expect(isPathWithinWorktree(zhRoot, 'E:\\项目仓库\\工作树甲乙\\文件.txt')).toBe(false);
  });

  it('resolves symlink/junction escapes out of worktreeRoot', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-junction-test-'));
    tempDirs.push(baseDir);
    const wtRoot = path.join(baseDir, 'wt');
    const outsideDir = path.join(baseDir, 'outside-secret');
    fs.mkdirSync(wtRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const linkPath = path.join(wtRoot, 'linked');
    fs.symlinkSync(outsideDir, linkPath, 'junction');

    expect(isPathWithinWorktree(wtRoot, linkPath)).toBe(false);
    const res = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: wtRoot,
      action: 'edit',
      targetPath: path.join(linkPath, 'payload.txt'),
    });
    expect(res.outcome).toBe('AUTO_DENY');
  });

  it('forces COORDINATOR and REVIEWER read-only under every permissionMode including FULL_ACCESS', () => {
    for (const role of ['COORDINATOR', 'REVIEWER'] as const) {
      for (const permissionMode of ['GRADED', 'SUPERVISED', 'FULL_ACCESS'] as const) {
        const writeRes = engine.evaluate({
          role,
          permissionMode,
          worktreeRoot: 'E:\\wt\\coord',
          action: 'edit',
          targetPath: 'E:\\wt\\coord\\src\\file.ts',
        });
        expect(writeRes.outcome).toBe('AUTO_DENY');
        expect(writeRes.riskTags).toContain('read-only-role');

        const shellWrite = engine.evaluate({
          role,
          permissionMode,
          worktreeRoot: 'E:\\wt\\coord',
          action: 'execute',
          command: 'Remove-Item -Recurse .\\node_modules',
        });
        expect(shellWrite.outcome).toBe('AUTO_DENY');

        const redir = engine.evaluate({
          role,
          permissionMode,
          worktreeRoot: 'E:\\wt\\coord',
          action: 'execute',
          command: 'echo hi > out.txt',
        });
        expect(redir.outcome).toBe('AUTO_DENY');

        // Read-only shell still allowed
        const roShell = engine.evaluate({
          role,
          permissionMode,
          worktreeRoot: 'E:\\wt\\coord',
          action: 'execute',
          command: 'git status --short',
        });
        expect(roShell.outcome).toBe('AUTO_ALLOW');
      }
    }
  });

  it('applies GRADED, SUPERVISED and FULL_ACCESS mode rules for shell and file writes', () => {
    const root = 'E:\\wt\\worker-1';
    const mk = (permissionMode: 'GRADED' | 'SUPERVISED' | 'FULL_ACCESS') => ({
      role: 'WORKER' as const,
      permissionMode,
      worktreeRoot: root,
      commandWhitelist: ['pnpm lint:custom'],
    });

    expect(engine.evaluate({ ...mk('GRADED'), action: 'edit', targetPath: `${root}\\a.ts` }).outcome).toBe('AUTO_ALLOW');
    expect(engine.evaluate({ ...mk('GRADED'), action: 'execute', command: 'pnpm test' }).outcome).toBe('AUTO_ALLOW');
    expect(engine.evaluate({ ...mk('GRADED'), action: 'execute', command: 'git diff --stat' }).outcome).toBe('AUTO_ALLOW');
    expect(engine.evaluate({ ...mk('GRADED'), action: 'execute', command: 'pnpm lint:custom src' }).outcome).toBe('AUTO_ALLOW');

    for (const cmd of ['git push', 'git reset --hard HEAD~1', 'rm -rf node_modules', 'Remove-Item -Recurse .\\dist', 'pnpm db:migrate']) {
      const res = engine.evaluate({ ...mk('GRADED'), action: 'execute', command: cmd });
      expect(res.outcome).not.toBe('AUTO_ALLOW');
      expect(res.riskLevel).toBe('HIGH');
    }
    // Chained dangerous command cannot hide behind safe prefix
    expect(engine.evaluate({ ...mk('GRADED'), action: 'execute', command: 'git status && git push' }).outcome).toBe('REQUIRE_APPROVAL');

    // SUPERVISED intercepts all writes and shells
    expect(engine.evaluate({ ...mk('SUPERVISED'), action: 'edit', targetPath: `${root}\\a.ts` }).outcome).toBe('REQUIRE_APPROVAL');
    expect(engine.evaluate({ ...mk('SUPERVISED'), action: 'execute', command: 'pnpm test' }).outcome).toBe('REQUIRE_APPROVAL');
    expect(engine.evaluate({ ...mk('SUPERVISED'), action: 'read', targetPath: `${root}\\a.ts` }).outcome).toBe('AUTO_ALLOW');

    // FULL_ACCESS still blocks out-of-worktree destruction, force push and base branch changes
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'execute', command: 'git push --force origin main' }).outcome).toBe('AUTO_DENY');
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'execute', command: 'git push -f' }).outcome).toBe('AUTO_DENY');
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'execute', command: 'git checkout main' }).outcome).toBe('AUTO_DENY');
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'execute', command: 'rm -rf E:\\other-project' }).outcome).toBe('AUTO_DENY');
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'execute', command: 'node custom-script.js' }).outcome).toBe('AUTO_ALLOW');
    expect(engine.evaluate({ ...mk('FULL_ACCESS'), action: 'edit', targetPath: `${root}\\deep\\file.ts` }).outcome).toBe('AUTO_ALLOW');
  });

  it('auto-allows built-in Switchboard MCP tools per role RBAC and never crashes on execute requests without command', () => {
    const root = 'E:\\wt\\coord';

    // Real agy 1.6.4 shape: toolKind="execute", command=undefined, ServerName="switchboard"
    const coordCreateTasks = engine.evaluate({
      role: 'COORDINATOR',
      permissionMode: 'GRADED',
      worktreeRoot: root,
      action: 'MCP Tool board_create_tasks',
      toolKind: 'execute',
      mcpServerName: 'switchboard',
      mcpToolName: 'board_create_tasks',
    });
    expect(coordCreateTasks.outcome).toBe('AUTO_ALLOW');
    expect(coordCreateTasks.reason).toContain('Built-in Switchboard MCP tool allowed for role');

    // Coordinator can also call review_submit_verdict under SUPERVISED mode
    const coordVerdict = engine.evaluate({
      role: 'COORDINATOR',
      permissionMode: 'SUPERVISED',
      worktreeRoot: root,
      action: 'MCP Tool review_submit_verdict',
      toolKind: 'execute',
      mcpServerName: 'Switchboard',
      mcpToolName: 'review_submit_verdict',
    });
    expect(coordVerdict.outcome).toBe('AUTO_ALLOW');

    // Worker calling forbidden Coordinator MCP tool -> AUTO_DENY
    const workerForbidden = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: root,
      action: 'MCP Tool board_create_tasks',
      toolKind: 'execute',
      mcpServerName: 'switchboard',
      mcpToolName: 'board_create_tasks',
    });
    expect(workerForbidden.outcome).toBe('AUTO_DENY');
    expect(workerForbidden.riskTags).toContain('mcp-tool-forbidden');

    // Worker calling allowed built-in MCP tool -> AUTO_ALLOW
    const workerHandoff = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'SUPERVISED',
      worktreeRoot: root,
      action: 'MCP Tool task_submit_handoff',
      toolKind: 'execute',
      mcpServerName: 'switchboard',
      mcpToolName: 'task_submit_handoff',
    });
    expect(workerHandoff.outcome).toBe('AUTO_ALLOW');

    // External non-switchboard execute tool without command must NOT throw TypeError
    const coordExternal = engine.evaluate({
      role: 'COORDINATOR',
      permissionMode: 'GRADED',
      worktreeRoot: root,
      action: 'MCP Tool external_run',
      toolKind: 'execute',
      mcpServerName: 'github',
      mcpToolName: 'create_issue',
    });
    expect(coordExternal.outcome).toBe('AUTO_DENY');
    expect(coordExternal.riskTags).toContain('read-only-role');

    const workerExternal = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'GRADED',
      worktreeRoot: root,
      action: 'MCP Tool external_run',
      toolKind: 'execute',
      mcpServerName: 'github',
      mcpToolName: 'create_issue',
    });
    expect(workerExternal.outcome).toBe('REQUIRE_APPROVAL');
    expect(workerExternal.riskLevel).toBe('MEDIUM');
    expect(workerExternal.riskTags).toContain('execute-non-shell');
  });

  it('blocks shell command substitution, process substitution, and nested shell execution from bypassing whitelists', () => {
    const engine = new PermissionPolicyEngine({ defaultBaseBranch: 'main' });
    const root = path.resolve(os.tmpdir(), 'sb-policy-subst');
    const encodedSafe = Buffer.from('Write-Output "hi"', 'utf16le').toString('base64');
    const encodedForcePush = Buffer.from('git push --force origin main', 'utf16le').toString('base64');

    const bypassCommands = [
      'pnpm test $(git push)',
      'git status $(rm -rf /)',
      'echo "hello $(git push origin main)"',
      'echo `rm -rf /`',
      'cat <(cat /etc/passwd)',
      'powershell -Command "git push origin main"',
      `powershell.exe -EncodedCommand ${encodedSafe}`,
      'pwsh -c "Write-Output 1"',
      'iex "Get-Process"',
      'Invoke-Expression "ls"',
      'cmd /c "dir"',
      'cmd.exe /k echo hi',
      'bash -c "git status"',
      'sh -c "echo hi"',
    ];

    for (const command of bypassCommands) {
      // GRADED WORKER -> REQUIRE_APPROVAL (HIGH, shell-command-substitution), NEVER AUTO_ALLOW
      const workerGraded = engine.evaluate({
        role: 'WORKER',
        permissionMode: 'GRADED',
        worktreeRoot: root,
        commandWhitelist: ['pnpm test', 'git status', 'echo', 'cat'],
        action: 'shell.exec',
        command,
      });
      expect(workerGraded.outcome, `GRADED WORKER: ${command}`).toBe('REQUIRE_APPROVAL');
      expect(workerGraded.riskLevel, `GRADED WORKER riskLevel: ${command}`).toBe('HIGH');
      expect(workerGraded.riskTags, `GRADED WORKER tags: ${command}`).toContain(
        'shell-command-substitution',
      );

      // SUPERVISED WORKER -> REQUIRE_APPROVAL (HIGH)
      const workerSupervised = engine.evaluate({
        role: 'WORKER',
        permissionMode: 'SUPERVISED',
        worktreeRoot: root,
        commandWhitelist: ['pnpm test', 'git status', 'echo'],
        action: 'shell.exec',
        command,
      });
      expect(workerSupervised.outcome, `SUPERVISED WORKER: ${command}`).toBe('REQUIRE_APPROVAL');
      expect(workerSupervised.riskLevel).toBe('HIGH');

      // COORDINATOR / REVIEWER -> AUTO_DENY (even if FULL_ACCESS)
      for (const roRole of ['COORDINATOR', 'REVIEWER'] as const) {
        const roRes = engine.evaluate({
          role: roRole,
          permissionMode: 'FULL_ACCESS',
          worktreeRoot: root,
          action: 'shell.exec',
          command,
        });
        expect(roRes.outcome, `${roRole}: ${command}`).toBe('AUTO_DENY');
        expect(roRes.riskLevel).toBe('HIGH');
        expect(roRes.riskTags).toContain('read-only-role');
        expect(roRes.riskTags).toContain('shell-command-substitution');
      }
    }

    // FULL_ACCESS WORKER: still AUTO_DENY when nested body has hard-blocked actions (force push / base branch / outside rm -rf)
    const fullAccessForcePush = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: root,
      action: 'shell.exec',
      command: 'pnpm test $(git push --force origin feature)',
    });
    expect(fullAccessForcePush.outcome).toBe('AUTO_DENY');
    expect(fullAccessForcePush.riskTags).toContain('shell-command-substitution');

    const fullAccessEncodedForcePush = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: root,
      action: 'shell.exec',
      command: `powershell -EncodedCommand ${encodedForcePush}`,
    });
    expect(fullAccessEncodedForcePush.outcome).toBe('AUTO_DENY');

    const fullAccessOutsideRm = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: root,
      action: 'shell.exec',
      command: 'bash -c "rm -rf /"',
    });
    expect(fullAccessOutsideRm.outcome).toBe('AUTO_DENY');

    // FULL_ACCESS WORKER: benign nested command without hard-blocked action is allowed
    const fullAccessBenign = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'FULL_ACCESS',
      worktreeRoot: root,
      action: 'shell.exec',
      command: 'bash -c "echo ok"',
    });
    expect(fullAccessBenign.outcome).toBe('AUTO_ALLOW');

    // Escaped/single-quoted literal `$(...)` is not treated as command substitution
    const singleQuoted = engine.evaluate({
      role: 'WORKER',
      permissionMode: 'GRADED',
      worktreeRoot: root,
      commandWhitelist: ['echo'],
      action: 'shell.exec',
      command: "echo '$(not-executed)'",
    });
    expect(singleQuoted.outcome).toBe('AUTO_ALLOW');
  });
});
