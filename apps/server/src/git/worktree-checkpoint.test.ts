import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runGit } from './git-exec.js';
import { CheckpointStore, WorktreeManager, checkpointRefName } from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initChineseRepo(repoDir: string): Promise<void> {
  await fs.mkdir(path.join(repoDir, '中文目录'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: repoDir });
  await runGit(['config', 'user.email', 'test@switchboard.local'], { cwd: repoDir });
  await runGit(['config', 'user.name', 'Switchboard Test'], { cwd: repoDir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, 'README.md'), '# 初始仓库\n', 'utf8');
  await fs.writeFile(path.join(repoDir, '中文目录', '说明文档.txt'), '第一版中文内容\n', 'utf8');
  await runGit(['add', '.'], { cwd: repoDir });
  await runGit(['commit', '-m', 'chore: initial Chinese commit'], { cwd: repoDir });
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

describe('WorktreeManager with real git repositories', () => {
  it('creates short-path worktrees with Chinese files, serializes concurrent adds, and excludes uncommitted main changes in detached worktrees', async () => {
    const baseDir = await makeTempDir('sb-git-zh-');
    const repoDir = path.join(baseDir, '业务仓库中文名');
    const wtRoot = path.join(baseDir, 'wt');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);

    // Dirty uncommitted change in main checkout must NOT leak into detached worktree
    await fs.writeFile(path.join(repoDir, '中文目录', '说明文档.txt'), '主工作树未提交的改动\n', 'utf8');
    await fs.writeFile(path.join(repoDir, '未跟踪文件.txt'), 'untracked secret draft', 'utf8');

    const wm = new WorktreeManager({ worktreeRoot: wtRoot });
    await wm.ensureIntegrationBranch({ repoPath: repoDir, branchName: 'collab/run-zh', baseBranch: 'main' });

    // Main branch remains checked out in main worktree (not switched by ensureIntegrationBranch)
    const mainBranch = (await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim();
    expect(mainBranch).toBe('main');

    const detached = await wm.createReadOnlyDetachedWorktree({
      repoPath: repoDir,
      runId: 'run-zh-coord',
      ref: 'collab/run-zh',
    });
    expect(detached.commitSha).toBe((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim());
    expect(
      (await runGit(['branch', '--show-current'], { cwd: detached.worktreePath })).stdout.trim(),
    ).toBe('');
    expect(await fs.readFile(path.join(detached.worktreePath, '中文目录', '说明文档.txt'), 'utf8')).toBe(
      '第一版中文内容\n',
    );
    await expect(fs.readFile(path.join(detached.worktreePath, '未跟踪文件.txt'), 'utf8')).rejects.toThrow();

    // Concurrent worktree creation on same repo must serialize via mutex without index.lock failures
    const results = await Promise.all(
      ['task-甲', 'task-乙', 'task-丙', 'task-丁'].map((taskId) =>
        wm.createTaskWorktree({
          repoPath: repoDir,
          taskId,
          runId: 'run-zh',
          baseBranch: 'main',
          startPoint: 'collab/run-zh',
        }),
      ),
    );
    expect(results).toHaveLength(4);
    const paths = new Set(results.map((r) => path.resolve(r.worktreePath)));
    expect(paths.size).toBe(4);

    for (const r of results) {
      expect(path.dirname(path.dirname(r.worktreePath))).toBe(path.resolve(wtRoot));
      expect(path.relative(wtRoot, r.worktreePath).split(path.sep)).toHaveLength(2);
      expect(fsSync.existsSync(path.join(r.worktreePath, '中文目录', '说明文档.txt'))).toBe(true);
      expect(r.branchName.startsWith('task/')).toBe(true);
    }

    // Chinese edit in worktree shows up in getWorktreeDiff with non-escaped UTF-8 paths
    const firstWt = results[0]!.worktreePath;
    await fs.writeFile(path.join(firstWt, '中文目录', '新增需求.md'), '# 新需求\n支持中文路径 diff\n', 'utf8');
    await runGit(['add', '中文目录/新增需求.md'], { cwd: firstWt });
    await fs.appendFile(path.join(firstWt, '中文目录', '说明文档.txt'), 'Worker 追加的一行\n', 'utf8');
    const diff = await wm.getWorktreeDiff({ worktreePath: firstWt });
    expect(diff).toContain('中文目录/说明文档.txt');
    expect(diff).toContain('Worker 追加的一行');
    expect(diff).not.toContain('\\344\\270');

    // Clean up worktrees cleanly
    await wm.removeWorktree({ repoPath: repoDir, worktreePath: firstWt });
    expect(fsSync.existsSync(firstWt)).toBe(false);
    await wm.removeWorktree({ repoPath: repoDir, worktreePath: detached.worktreePath });
    expect(fsSync.existsSync(detached.worktreePath)).toBe(false);
  });

  it('enforces worktree-level git push guard while allowing local commits and leaving other worktrees unaffected', async () => {
    const baseDir = await makeTempDir('sb-git-pushguard-');
    const repoDir = path.join(baseDir, 'repo-push');
    const bareDir = path.join(baseDir, 'remote-bare.git');
    const wtRoot = path.join(baseDir, 'wt');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await runGit(['init', '--bare', bareDir], { cwd: baseDir });
    await runGit(['remote', 'add', 'origin', bareDir], { cwd: repoDir });

    const wm = new WorktreeManager({ worktreeRoot: wtRoot });
    const wt = await wm.createTaskWorktree({
      repoPath: repoDir,
      taskId: 'worker-push-test',
      baseBranch: 'main',
      initHook: process.platform === 'win32' ? 'echo init-ok' : 'echo init-ok',
    });
    expect(wt.initHookResult?.exitCode).toBe(0);
    expect(wt.initHookResult?.stdout).toContain('init-ok');

    // Worker can commit locally in its own branch
    await fs.writeFile(path.join(wt.worktreePath, 'feature.txt'), 'worker commit', 'utf8');
    await runGit(['add', 'feature.txt'], { cwd: wt.worktreePath });
    await runGit(['commit', '-m', 'feat: worker local commit'], { cwd: wt.worktreePath });

    // Push via explicit remote URL (bypasses pushurl override) must be rejected by pre-push guard
    const explicitPush = await runGit(['push', bareDir, 'HEAD:refs/heads/hacked'], {
      cwd: wt.worktreePath,
      allowFailure: true,
    });
    expect(explicitPush.exitCode).not.toBe(0);
    expect(`${explicitPush.stderr}\n${explicitPush.stdout}`).toContain('Switchboard guard: git push is forbidden');

    // Plain `git push` must also fail
    const plainPush = await runGit(['push', 'origin', 'HEAD'], {
      cwd: wt.worktreePath,
      allowFailure: true,
    });
    expect(plainPush.exitCode).not.toBe(0);

    // Bare remote never received any branch
    const bareBranches = (await runGit(['branch', '--list'], { cwd: bareDir })).stdout.trim();
    expect(bareBranches).toBe('');

    // Main worktree git hooks were NOT polluted
    const mainHooksPath = (await runGit(['config', '--get', 'core.hooksPath'], { cwd: repoDir, allowFailure: true })).stdout.trim();
    const guardDir = await wm.getGitDir(wt.worktreePath);
    expect(mainHooksPath).not.toBe(path.join(guardDir, 'switchboard-hooks'));
  });
});

describe('CheckpointStore hidden refs', () => {
  it('creates hidden checkpoint refs, previews diffs, keeps git branch clean, and backupAndReset preserves rollback safety', async () => {
    const baseDir = await makeTempDir('sb-git-cp-');
    const repoDir = path.join(baseDir, 'repo-cp');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);

    const cs = new CheckpointStore();
    const branchesBefore = (await runGit(['branch', '--format=%(refname)'], { cwd: repoDir })).stdout;

    const cp1 = await cs.createCheckpoint({
      repoPath: repoDir,
      runId: 'run-cp-1',
      label: '初始基线',
      kind: 'MANUAL',
    });
    expect(cp1.seq).toBe(1);
    expect(cp1.gitRef).toBe(checkpointRefName('run-cp-1', 1));

    // Advance branch with a new commit
    await fs.writeFile(path.join(repoDir, 'feature.ts'), 'export const v = 1;\n', 'utf8');
    await runGit(['add', 'feature.ts'], { cwd: repoDir });
    await runGit(['commit', '-m', 'feat: add feature'], { cwd: repoDir });
    const headAfterCommit = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();

    const cp2 = await cs.createCheckpoint({
      repoPath: repoDir,
      runId: 'run-cp-1',
      label: '功能提交点',
      kind: 'PRE_MERGE',
    });
    expect(cp2.seq).toBe(2);
    expect(cp2.commitSha).toBe(headAfterCommit);

    const listed = await cs.listCheckpoints({ repoPath: repoDir, runId: 'run-cp-1' });
    expect(listed.map((c) => c.seq)).toEqual([1, 2]);

    // git branch untouched by hidden refs
    const branchesAfter = (await runGit(['branch', '--format=%(refname)'], { cwd: repoDir })).stdout;
    expect(branchesAfter).toBe(branchesBefore);

    const preview = await cs.previewDiff({ repoPath: repoDir, runId: 'run-cp-1', fromSeq: 1 });
    expect(preview.fromRef).toBe(checkpointRefName('run-cp-1', 1));
    expect(preview.diff).toContain('feature.ts');
    expect(preview.diff).toContain('export const v = 1;');

    // Commit more bad work then backupAndReset back to seq=2 (no-op here) and back to seq=1
    await fs.writeFile(path.join(repoDir, 'bad.ts'), 'broken code\n', 'utf8');
    await runGit(['add', 'bad.ts'], { cwd: repoDir });
    await runGit(['commit', '-m', 'feat: bad commit'], { cwd: repoDir });

    const resetRes = await cs.backupAndReset({
      repoPath: repoDir,
      runId: 'run-cp-1',
      branchName: 'main',
      targetSeq: 1,
      projectId: 'proj-cp',
    });
    expect(resetRes.backupCheckpoint.kind).toBe('PRE_ROLLBACK_BACKUP');
    expect(resetRes.backupCheckpoint.commitSha).not.toBe(resetRes.targetCommitSha);
    expect(resetRes.targetCommitSha).toBe(cp1.commitSha);

    const headAfterReset = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    expect(headAfterReset).toBe(cp1.commitSha);
    expect(fsSync.existsSync(path.join(repoDir, 'feature.ts'))).toBe(false);

    // Pre-rollback backup ref still holds the pre-reset HEAD for recovery
    const backupRefSha = (
      await runGit(['rev-parse', resetRes.backupCheckpoint.gitRef], { cwd: repoDir })
    ).stdout.trim();
    expect(backupRefSha).toBe(resetRes.backupCheckpoint.commitSha);
    expect((await cs.listCheckpoints({ repoPath: repoDir, runId: 'run-cp-1' })).length).toBe(3);
  });

  it('creates an isolated conflict resolution worktree with push guard and preserves conflict markers for CONFLICT_RESOLVER', async () => {
    const tempBase = await makeTempDir('sb-wt-conflict-');
    const repoDir = path.join(tempBase, '冲突测试仓库');
    const wtRoot = path.join(tempBase, 'wt');
    await initChineseRepo(repoDir);

    await fs.writeFile(path.join(repoDir, 'shared.txt'), 'line 1\nbase value\n', 'utf8');
    await runGit(['add', 'shared.txt'], { cwd: repoDir });
    await runGit(['commit', '-m', 'add shared.txt'], { cwd: repoDir });

    const wm = new WorktreeManager({ worktreeRoot: wtRoot });
    await wm.ensureIntegrationBranch({
      repoPath: repoDir,
      branchName: 'collab/run-c1',
      baseBranch: 'main',
    });

    const wtA = await wm.createTaskWorktree({
      repoPath: repoDir,
      taskId: 'task-a',
      baseBranch: 'main',
      startPoint: 'collab/run-c1',
    });
    const wtB = await wm.createTaskWorktree({
      repoPath: repoDir,
      taskId: 'task-b',
      baseBranch: 'main',
      startPoint: 'collab/run-c1',
    });

    // Both tasks edit the same line differently
    await fs.writeFile(path.join(wtA.worktreePath, 'shared.txt'), 'line 1\nvalue from A\n', 'utf8');
    await fs.writeFile(path.join(wtB.worktreePath, 'shared.txt'), 'line 1\nvalue from B\n', 'utf8');

    const cs = new CheckpointStore();
    const mergeA = await wm.mergeTaskBranchIntoIntegration({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'run-c1',
      taskId: 'task-a',
      taskTitle: 'Task A',
      baseBranch: 'main',
      integrationBranch: 'collab/run-c1',
      taskBranch: wtA.branchName,
      taskWorktreePath: wtA.worktreePath,
      checkpointStore: cs,
    });
    expect(mergeA.outcome).toBe('INTEGRATED');

    const mergeB = await wm.mergeTaskBranchIntoIntegration({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'run-c1',
      taskId: 'task-b',
      taskTitle: 'Task B',
      baseBranch: 'main',
      integrationBranch: 'collab/run-c1',
      taskBranch: wtB.branchName,
      taskWorktreePath: wtB.worktreePath,
      checkpointStore: cs,
    });
    expect(mergeB.outcome).toBe('CONFLICT');
    expect(mergeB.conflictFiles).toContain('shared.txt');

    // Create isolated conflict-resolution worktree
    const crWt = await wm.createConflictResolutionWorktree({
      repoPath: repoDir,
      runId: 'run-c1',
      taskId: 'task-b',
      baseBranch: 'main',
      integrationBranch: 'collab/run-c1',
      taskBranch: wtB.branchName,
    });
    expect(crWt.branchName).toMatch(/^conflict\/task-b-[0-9a-f]{4}$/u);
    expect(crWt.conflictFiles).toEqual(['shared.txt']);

    const conflictedContent = await fs.readFile(path.join(crWt.worktreePath, 'shared.txt'), 'utf8');
    expect(conflictedContent).toContain('<<<<<<<');
    expect(conflictedContent).toContain('>>>>>>>');

    // Push guard is installed on conflict resolution worktree too
    const hooksPath = (
      await runGit(['config', '--worktree', '--get', 'core.hooksPath'], { cwd: crWt.worktreePath })
    ).stdout.trim();
    expect(hooksPath).toContain('switchboard-hooks');
  });
});

describe('WorktreeManager 基准分支漂移检测与安全同步', () => {
  it('inspectBaseBranchDrift 计算 ahead/behind，syncBaseBranchIntoIntegration 备份快照、隔离合并且主工作区零污染', async () => {
    const baseDir = await makeTempDir('sb-drift-sync-');
    const repoDir = path.join(baseDir, '主仓库中文路径');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);

    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    const cs = new CheckpointStore();
    await wm.ensureIntegrationBranch({ repoPath: repoDir, branchName: 'collab/r-drift', baseBranch: 'main' });

    // Missing integration branch -> no drift
    const missing = await wm.inspectBaseBranchDrift({
      repoPath: repoDir,
      baseBranch: 'main',
      integrationBranch: 'collab/not-exist',
    });
    expect(missing).toMatchObject({ aheadCount: 0, behindCount: 0, drifted: false });

    // Advance main by 2 commits -> behindCount 2
    await fs.writeFile(path.join(repoDir, '中文目录', '主干推进1.txt'), 'one\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'feat: main advance 1'], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, '中文目录', '主干推进2.txt'), 'two\n', 'utf8');
    await runGit(['add', '.'], { cwd: repoDir });
    await runGit(['commit', '-m', 'feat: main advance 2'], { cwd: repoDir });
    const mainSha = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    const intBefore = (await runGit(['rev-parse', 'collab/r-drift'], { cwd: repoDir })).stdout.trim();

    const drift = await wm.inspectBaseBranchDrift({
      repoPath: repoDir,
      baseBranch: 'main',
      integrationBranch: 'collab/r-drift',
    });
    expect(drift.behindCount).toBe(2);
    expect(drift.aheadCount).toBe(0);
    expect(drift.drifted).toBe(true);
    expect(drift.baseSha).toBe(mainSha);
    expect(drift.integrationSha).toBe(intBefore);

    // Main checkout dirty file to prove sync never touches main worktree (untracked file preserved)
    await fs.writeFile(path.join(repoDir, '未跟踪草稿.txt'), 'keep me', 'utf8');
    const syncRes = await wm.syncBaseBranchIntoIntegration({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'r-drift',
      baseBranch: 'main',
      integrationBranch: 'collab/r-drift',
      checkpointStore: cs,
    });
    expect(syncRes.synced).toBe(true);
    expect(syncRes.alreadyUpToDate).toBe(false);
    expect(syncRes.behindBefore).toBe(2);
    expect(syncRes.backupRef).toBeTruthy();
    const backupSha = (await runGit(['rev-parse', syncRes.backupRef!], { cwd: repoDir })).stdout.trim();
    expect(backupSha).toBe(intBefore);
    expect(syncRes.integrationSha).not.toBe(intBefore);

    const isAnc = await runGit(['merge-base', '--is-ancestor', mainSha, 'collab/r-drift'], { cwd: repoDir });
    expect(isAnc.exitCode).toBe(0);
    expect((await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim()).toBe('main');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(mainSha);
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('?? 未跟踪草稿.txt');
    expect((await runGit(['diff'], { cwd: repoDir })).stdout.trim()).toBe('');

    // Idempotent second sync -> alreadyUpToDate
    const second = await wm.syncBaseBranchIntoIntegration({
      repoPath: repoDir,
      runId: 'r-drift',
      baseBranch: 'main',
      integrationBranch: 'collab/r-drift',
      checkpointStore: cs,
    });
    expect(second).toMatchObject({ synced: true, alreadyUpToDate: true, behindBefore: 0 });
  });

  it('syncBaseBranchIntoIntegration 冲突时抛 BASE_SYNC_CONFLICT 且回滚干净、分支与主仓库不变', async () => {
    const baseDir = await makeTempDir('sb-drift-conflict-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);

    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    await wm.ensureIntegrationBranch({ repoPath: repoDir, branchName: 'collab/r-conf', baseBranch: 'main' });

    // Commit conflicting change on integration branch via isolated temp worktree
    const tmpWt = path.join(baseDir, 'tmp-int-wt');
    await runGit(['worktree', 'add', tmpWt, 'collab/r-conf'], { cwd: repoDir });
    await fs.writeFile(path.join(tmpWt, 'README.md'), '# 集成分支修改\n', 'utf8');
    await runGit(['add', 'README.md'], { cwd: tmpWt });
    await runGit(['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'int change'], { cwd: tmpWt });
    await runGit(['worktree', 'remove', '--force', tmpWt], { cwd: repoDir });

    // Conflicting change on main
    await fs.writeFile(path.join(repoDir, 'README.md'), '# 主干冲突修改\n', 'utf8');
    await runGit(['add', 'README.md'], { cwd: repoDir });
    await runGit(['commit', '-m', 'main change'], { cwd: repoDir });

    const intBefore = (await runGit(['rev-parse', 'collab/r-conf'], { cwd: repoDir })).stdout.trim();
    const mainHeadBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();

    try {
      await wm.syncBaseBranchIntoIntegration({
        repoPath: repoDir,
        runId: 'r-conf',
        baseBranch: 'main',
        integrationBranch: 'collab/r-conf',
      });
      expect.unreachable('expected BaseSyncConflictError');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('BASE_SYNC_CONFLICT');
      expect((err as { conflictFiles?: string[] }).conflictFiles).toContain('README.md');
    }
    expect((await runGit(['rev-parse', 'collab/r-conf'], { cwd: repoDir })).stdout.trim()).toBe(intBefore);
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(mainHeadBefore);
    expect((await runGit(['branch', '--show-current'], { cwd: repoDir })).stdout.trim()).toBe('main');
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
    expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# 主干冲突修改\n');
  });
});

describe('WorktreeManager TASK-007A mergeIntegrationIntoBase and pushBranch', () => {
  async function commitOnBranch(
    repoDir: string,
    baseDir: string,
    branch: string,
    startPoint: string,
    fileName: string,
    content: string,
    msg: string,
  ): Promise<void> {
    const tmpWt = path.join(baseDir, `tmp-${branch.replace(/[^a-zA-Z0-9]/g, '-')}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    await runGit(['branch', branch, startPoint], { cwd: repoDir, allowFailure: true });
    await runGit(['worktree', 'add', tmpWt, branch], { cwd: repoDir });
    await fs.writeFile(path.join(tmpWt, fileName), content, 'utf8');
    await runGit(['add', fileName], { cwd: tmpWt });
    await runGit(['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', msg], { cwd: tmpWt });
    await runGit(['worktree', 'remove', '--force', tmpWt], { cwd: repoDir });
  }

  it('merge 策略 --no-ff 合入 main 并同步主工作区、生成 PRE_MERGE 备份且清理临时工作区', async () => {
    const baseDir = await makeTempDir('sb-merge-local-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await commitOnBranch(repoDir, baseDir, 'collab/merge-ok', 'main', 'merge-feature.txt', 'merged content\n', 'feat: merge content');

    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    const cs = new CheckpointStore();
    const res = await wm.mergeIntegrationIntoBase({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'r-merge',
      baseBranch: 'main',
      sourceBranch: 'collab/merge-ok',
      strategy: 'merge',
      commitMessage: '终审合并 merge-feature',
      checkpointStore: cs,
    });
    expect(res.merged).toBe(true);
    expect(res.strategy).toBe('merge');
    expect(res.backupRef).toBeTruthy();
    expect(await fs.readFile(path.join(repoDir, 'merge-feature.txt'), 'utf8')).toBe('merged content\n');
    expect((await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim()).toBe(res.commitSha);
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(res.commitSha);
    const parents = (await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: repoDir })).stdout.trim().split(/\s+/u);
    expect(parents).toHaveLength(3);
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
    const wtList = (await runGit(['worktree', 'list'], { cwd: repoDir })).stdout;
    expect(wtList).not.toContain('final-r-merge');
  });

  it('squash 策略压缩多个提交为单个提交且保留源分支不变', async () => {
    const baseDir = await makeTempDir('sb-squash-local-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await commitOnBranch(repoDir, baseDir, 'collab/squash-ok', 'main', 'squash-a.txt', 'A\n', 'commit A');
    await runGit(['worktree', 'add', path.join(baseDir, 'tmp-sq2'), 'collab/squash-ok'], { cwd: repoDir });
    await fs.writeFile(path.join(baseDir, 'tmp-sq2', 'squash-b.txt'), 'B\n', 'utf8');
    await runGit(['add', 'squash-b.txt'], { cwd: path.join(baseDir, 'tmp-sq2') });
    await runGit(['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'commit B'], { cwd: path.join(baseDir, 'tmp-sq2') });
    await runGit(['worktree', 'remove', '--force', path.join(baseDir, 'tmp-sq2')], { cwd: repoDir });

    const sourceBefore = (await runGit(['rev-parse', 'collab/squash-ok'], { cwd: repoDir })).stdout.trim();
    const mainBefore = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    const res = await wm.mergeIntegrationIntoBase({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'r-squash',
      baseBranch: 'main',
      sourceBranch: 'collab/squash-ok',
      strategy: 'squash',
      commitMessage: 'squash 终审合并',
    });
    expect(res.merged).toBe(true);
    expect(res.commitSha).not.toBe(mainBefore);
    expect((await runGit(['rev-parse', 'collab/squash-ok'], { cwd: repoDir })).stdout.trim()).toBe(sourceBefore);
    const parents = (await runGit(['rev-list', '--parents', '-n', '1', 'main'], { cwd: repoDir })).stdout.trim().split(/\s+/u);
    expect(parents).toHaveLength(2);
    expect(parents[1]).toBe(mainBefore);
    expect(await fs.readFile(path.join(repoDir, 'squash-a.txt'), 'utf8')).toBe('A\n');
    expect(await fs.readFile(path.join(repoDir, 'squash-b.txt'), 'utf8')).toBe('B\n');
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(res.commitSha);
  });

  it('冲突时抛 BASE_SYNC_CONFLICT 并 abort，基准分支与主工作区零污染', async () => {
    const baseDir = await makeTempDir('sb-merge-conflict-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await commitOnBranch(repoDir, baseDir, 'collab/conflict-b', 'main', 'README.md', '# 分支侧冲突修改\n', 'branch conflict');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# 主干侧冲突修改\n', 'utf8');
    await runGit(['add', 'README.md'], { cwd: repoDir });
    await runGit(['commit', '-m', 'main conflict'], { cwd: repoDir });

    const mainBefore = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    const branchBefore = (await runGit(['rev-parse', 'collab/conflict-b'], { cwd: repoDir })).stdout.trim();
    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    let caught: unknown;
    await wm.mergeIntegrationIntoBase({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'r-conflict',
      baseBranch: 'main',
      sourceBranch: 'collab/conflict-b',
      strategy: 'merge',
    }).then(() => undefined, (err) => { caught = err; });

    expect(caught).toBeDefined();
    expect((caught as { code?: string }).code).toBe('BASE_SYNC_CONFLICT');
    expect((caught as { conflictFiles?: string[] }).conflictFiles).toContain('README.md');
    expect((await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim()).toBe(mainBefore);
    expect((await runGit(['rev-parse', 'collab/conflict-b'], { cwd: repoDir })).stdout.trim()).toBe(branchBefore);
    expect((await runGit(['status', '--porcelain'], { cwd: repoDir })).stdout.trim()).toBe('');
    expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# 主干侧冲突修改\n');
  });

  it('主工作区存在未提交变更时抛 MAIN_WORKTREE_DIRTY 且绝不覆盖未提交文件', async () => {
    const baseDir = await makeTempDir('sb-merge-dirty-');
    const repoDir = path.join(baseDir, 'repo');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await commitOnBranch(repoDir, baseDir, 'collab/dirty-src', 'main', 'dirty-new.txt', 'new\n', 'add dirty-new');
    await fs.writeFile(path.join(repoDir, 'README.md'), '# 用户正在编辑但未提交\n', 'utf8');

    const mainBefore = (await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim();
    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    let caught: unknown;
    await wm.mergeIntegrationIntoBase({
      repoPath: repoDir,
      projectId: 'p1',
      runId: 'r-dirty',
      baseBranch: 'main',
      sourceBranch: 'collab/dirty-src',
      strategy: 'merge',
    }).then(() => undefined, (err) => { caught = err; });

    expect((caught as { code?: string }).code).toBe('MAIN_WORKTREE_DIRTY');
    expect((await runGit(['rev-parse', 'main'], { cwd: repoDir })).stdout.trim()).toBe(mainBefore);
    expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# 用户正在编辑但未提交\n');
    expect(fsSync.existsSync(path.join(repoDir, 'dirty-new.txt'))).toBe(false);
  });

  it('pushBranch 将指定分支真实推送到临时本地 bare 远端仓库', async () => {
    const baseDir = await makeTempDir('sb-push-branch-');
    const repoDir = path.join(baseDir, 'repo');
    const bareDir = path.join(baseDir, 'origin-bare.git');
    await fs.mkdir(repoDir, { recursive: true });
    await initChineseRepo(repoDir);
    await runGit(['init', '--bare', bareDir], { cwd: baseDir });
    await runGit(['remote', 'add', 'origin', bareDir], { cwd: repoDir });
    await commitOnBranch(repoDir, baseDir, 'task/push-me', 'main', 'push.txt', 'push me\n', 'push commit');

    const wm = new WorktreeManager({ worktreeRoot: path.join(baseDir, 'wt') });
    const res = await wm.pushBranch({ repoPath: repoDir, branch: 'task/push-me' });
    const localSha = (await runGit(['rev-parse', 'task/push-me'], { cwd: repoDir })).stdout.trim();
    const remoteSha = (await runGit(['--git-dir', bareDir, 'rev-parse', 'refs/heads/task/push-me'], { cwd: baseDir })).stdout.trim();
    expect(res.pushed).toBe(true);
    expect(res.branch).toBe('task/push-me');
    expect(res.commitSha).toBe(localSha);
    expect(remoteSha).toBe(localSha);
  });
});
