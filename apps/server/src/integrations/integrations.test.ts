import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, ReviewCycle, Run, RunPrSnapshot, TaskCard } from '@switchboard/contracts';
import {
  GitHubCliAdapter,
  LinearGraphqlAdapter,
  LocalSecretStore,
  PrMonitorService,
  buildRunPrBody,
  parseGitHubRepoFromRemoteUrl,
  redactGitHubTokens,
  type FetchLike,
  type GhRunner,
} from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMemoryStore(dir: string): LocalSecretStore {
  return new LocalSecretStore({
    filePath: path.join(dir, 'credentials.json'),
    cipher: {
      cipherKind: 'custom',
      encrypt: (value) => Buffer.from(value, 'utf8').toString('base64'),
      decrypt: (value) => Buffer.from(value, 'base64').toString('utf8'),
    },
  });
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});

describe('LocalSecretStore', () => {
  it.runIf(process.platform === 'win32')('Windows DPAPI 真实加密往返：磁盘零明文、还原一致、脱敏提示与删除正确', async () => {
    const dir = await makeTempDir('sb-dpapi-store-');
    const filePath = path.join(dir, 'nested', 'credentials.dpapi.json');
    const store = new LocalSecretStore({ filePath });
    const secret = 'lin_api_test_secret_987654321';

    await store.setSecret('linear_api_key', secret);
    const raw = await fs.readFile(filePath, 'utf8');
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain('test_secret_9876');
    const parsed = JSON.parse(raw) as { version: number; cipher: string; entries: Record<string, string>; updatedAt: string };
    expect(parsed.version).toBe(1);
    expect(parsed.cipher).toBe('win-dpapi-current-user');
    expect(parsed.entries.linear_api_key).toBeTruthy();
    expect(parsed.updatedAt).toBeTruthy();

    expect(store.storageKind).toBe('dpapi');
    expect(store.getStorageKind()).toBe('dpapi');
    expect(await store.getSecret('linear_api_key')).toBe(secret);
    expect(await store.hasSecret('linear_api_key')).toBe(true);
    expect(await store.getSecret('nonexistent')).toBeUndefined();

    const hint = await store.getMaskedHint('linear_api_key');
    expect(hint).toBe('lin_...4321');
    expect(hint).not.toContain('test_secret');
    expect(hint).not.toContain('987654');

    await store.setSecret('short_key', 'abc12345');
    expect(await store.getMaskedHint('short_key')).toBe('***');

    expect(await store.deleteSecret('linear_api_key')).toBe(true);
    expect(await store.deleteSecret('linear_api_key')).toBe(false);
    expect(await store.hasSecret('linear_api_key')).toBe(false);
    expect(await store.getSecret('linear_api_key')).toBeUndefined();
  });

  it('支持注入自定义 SecretCipher、原子 JSON 落盘与覆盖更新', async () => {
    const dir = await makeTempDir('sb-custom-store-');
    const store = makeMemoryStore(dir);
    expect(store.storageKind).toBe('custom');
    await store.setSecret('k', 'value-1');
    await store.setSecret('k', 'value-2');
    const raw = JSON.parse(await fs.readFile(store.filePath, 'utf8')) as {
      version: number;
      cipher: string;
      entries: Record<string, string>;
    };
    expect(raw.cipher).toBe('custom');
    expect(await store.getSecret('k')).toBe('value-2');
    expect(await store.getMaskedHint('k')).toBe('***');
    await store.setSecret('k2', 'value-2-long');
    expect(await store.getMaskedHint('k2')).toBe('valu...long');
    await expect(store.setSecret('', 'x')).rejects.toThrow();
    await expect(store.setSecret('empty', '')).rejects.toThrow();
  });
});

describe('GitHubCliAdapter', () => {
  it('getStatus 解析版本与账号并对错误输出中的令牌强制脱敏', async () => {
    const calls: string[][] = [];
    const runner: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === '--version') {
        return { stdout: 'gh version 2.98.0 (2026-01-01)\nhttps://github.com/cli/cli/releases\n', stderr: '', exitCode: 0 };
      }
      return {
        stdout: 'Logged in to github.com account Grey1ng\n',
        stderr: 'Token gho_AbCdEfGhIjKlMnOp123456 stored here',
        exitCode: 1,
      };
    };
    const adapter = new GitHubCliAdapter({ ghRunner: runner, ghPath: 'C:\\Tools\\gh.exe' });
    const status = await adapter.getStatus();
    expect(status.available).toBe(true);
    expect(status.authenticated).toBe(false);
    expect(status.version).toBe('2.98.0');
    expect(status.account).toBe('Grey1ng');
    expect(status.executablePath).toBe('C:\\Tools\\gh.exe');
    expect(status.error).not.toContain('gho_AbCdEfGhIjKlMnOp123456');
    expect(status.error).toContain('[redacted]');
    expect(calls).toHaveLength(2);

    const okAdapter = new GitHubCliAdapter({
      ghPath: 'gh',
      ghRunner: async (args) =>
        args[0] === '--version'
          ? { stdout: 'gh version 2.90.0\n', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: '✓ Logged in to github.com account octocat', exitCode: 0 },
    });
    const okStatus = await okAdapter.getStatus();
    expect(okStatus).toMatchObject({ available: true, authenticated: true, account: 'octocat', version: '2.90.0' });

    const missingAdapter = new GitHubCliAdapter({
      ghPath: 'gh',
      ghRunner: async () => {
        throw new Error('spawn ENOENT github_pat_11ABCDEFGHIJ_123456789');
      },
    });
    const missing = await missingAdapter.getStatus();
    expect(missing.available).toBe(false);
    expect(missing.error).not.toContain('github_pat_');
  });

  it('detectRepoFromGit 与 parseGitHubRepoFromRemoteUrl 兼容 HTTPS 与 SSH 远端', async () => {
    expect(parseGitHubRepoFromRemoteUrl('https://github.com/Owner/Repo.git')).toBe('Owner/Repo');
    expect(parseGitHubRepoFromRemoteUrl('https://github.com/Owner/Repo')).toBe('Owner/Repo');
    expect(parseGitHubRepoFromRemoteUrl('git@github.com:Owner/Repo.git')).toBe('Owner/Repo');
    expect(parseGitHubRepoFromRemoteUrl('ssh://git@github.com/Owner/Repo.git')).toBe('Owner/Repo');
    expect(parseGitHubRepoFromRemoteUrl('https://gitlab.com/Owner/Repo.git')).toBeNull();

    const urls = [
      'https://github.com/acme/https-repo.git\n',
      'git@github.com:acme/ssh-repo.git\n',
      'https://example.com/other.git\n',
    ];
    for (const stdout of urls) {
      const adapter = new GitHubCliAdapter({
        ghPath: 'gh',
        gitRunner: async (args, opts) => {
          expect(args).toEqual(['remote', 'get-url', 'origin']);
          expect(opts.cwd).toBe('E:/repo');
          return { stdout, stderr: '', exitCode: 0 };
        },
      });
      const expected = stdout.includes('https-repo') ? 'acme/https-repo' : stdout.includes('ssh-repo') ? 'acme/ssh-repo' : null;
      expect(await adapter.detectRepoFromGit('E:/repo')).toBe(expected);
    }
  });

  it('listIssues / getIssue 调用 gh 并归一化标签、负责人和评论', async () => {
    const seenArgs: string[][] = [];
    const runner: GhRunner = async (args) => {
      seenArgs.push(args);
      if (args[1] === 'list') {
        return {
          stdout: JSON.stringify([
            {
              id: 'I_1',
              number: 12,
              title: '列表问题',
              body: '正文',
              state: 'OPEN',
              url: 'https://github.com/acme/demo/issues/12',
              labels: [{ name: 'bug' }, 'urgent'],
              assignees: [{ login: 'alice' }],
              updatedAt: '2026-12-28T08:00:00Z',
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          id: 'I_1',
          number: 12,
          title: '详情问题',
          body: '完整正文',
          state: 'OPEN',
          url: 'https://github.com/acme/demo/issues/12',
          labels: [{ name: 'bug' }],
          assignees: [{ login: 'alice' }],
          comments: [{ author: { login: 'bob' }, body: '请优先处理', createdAt: '2026-12-28T08:10:00Z' }],
          updatedAt: '2026-12-28T08:11:00Z',
        }),
        stderr: '',
        exitCode: 0,
      };
    };
    const adapter = new GitHubCliAdapter({ ghRunner: runner, ghPath: 'gh' });
    const list = await adapter.listIssues({ repoPath: 'E:/repo', repo: 'acme/demo', state: 'open', search: 'bug label', limit: 10 });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ source: 'github', externalId: 'I_1', identifier: '#12', labels: ['bug', 'urgent'], assignee: 'alice' });
    expect(seenArgs[0]).toContain('--search');
    expect(seenArgs[0]).toContain('bug label');
    expect(seenArgs[0]).toContain('--repo');

    const detail = await adapter.getIssue({ repoPath: 'E:/repo', repo: 'acme/demo', number: 12 });
    expect(detail.identifier).toBe('#12');
    expect(detail.title).toBe('详情问题');
    expect(detail.comments).toEqual([{ author: 'bob', body: '请优先处理', createdAt: '2026-12-28T08:10:00Z' }]);
  });

  it('createPr / editPr 通过 --body-file - 经 stdin 传正文、命令行不含正文且错误脱敏', async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    let failNext = false;
    const runner: GhRunner = async (args, opts) => {
      calls.push({ args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
      if (failNext) {
        return { stdout: '', stderr: 'gh api failed for token gho_SecretToken99999999', exitCode: 1 };
      }
      if (args[1] === 'create') {
        return { stdout: 'https://github.com/acme/demo/pull/88\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const adapter = new GitHubCliAdapter({ ghRunner: runner, ghPath: 'gh' });
    const longBody = '## 摘要\n\n包含特殊字符 "引号" 与 $变量 与换行\n- Closes #12\n'.repeat(50);

    const created = await adapter.createPr({
      repoPath: 'E:/repo',
      repo: 'acme/demo',
      baseBranch: 'main',
      headBranch: 'collab/r1',
      title: '终审 PR',
      body: longBody,
      draft: true,
    });
    expect(created).toEqual({ prNumber: 88, prUrl: 'https://github.com/acme/demo/pull/88' });
    expect(calls[0]!.args).toEqual(expect.arrayContaining(['pr', 'create', '--body-file', '-', '--draft']));
    expect(calls[0]!.input).toBe(longBody);
    expect(calls[0]!.args.join('\n')).not.toContain('特殊字符');

    const edited = await adapter.editPr({ repoPath: 'E:/repo', prNumber: 88, title: '新标题', body: '更新正文' });
    expect(edited).toEqual({ ok: true, prNumber: 88 });
    expect(calls[1]!.args).toEqual(expect.arrayContaining(['pr', 'edit', '88', '--body-file', '-', '--title', '新标题']));
    expect(calls[1]!.input).toBe('更新正文');
    expect(calls[1]!.args.join(' ')).not.toContain('更新正文');

    failNext = true;
    await expect(
      adapter.editPr({ repoPath: 'E:/repo', prNumber: 88, body: 'x' }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = (err as Error).message;
      return !msg.includes('gho_SecretToken99999999') && msg.includes('[redacted]');
    });
  });

  it('getPrStatus 精确覆盖六态及 CheckRun + StatusContext 混合解析', async () => {
    const payloads: Array<Record<string, unknown>> = [
      { number: 5, url: 'https://github.com/a/b/pull/5', state: 'MERGED', statusCheckRollup: [] },
      { number: 5, url: 'https://github.com/a/b/pull/5', state: 'CLOSED', statusCheckRollup: [] },
      {
        number: 5,
        url: 'https://github.com/a/b/pull/5',
        state: 'OPEN',
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { __typename: 'StatusContext', context: 'ci/e2e', state: 'ERROR', targetUrl: 'https://ci.example/1' },
        ],
      },
      {
        number: 5,
        url: 'https://github.com/a/b/pull/5',
        state: 'OPEN',
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { __typename: 'StatusContext', context: 'ci/lint', state: 'PENDING' },
        ],
      },
      {
        number: 5,
        url: 'https://github.com/a/b/pull/5',
        state: 'OPEN',
        title: '全部通过',
        headRefName: 'feat/x',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci/ok' },
          { __typename: 'StatusContext', context: 'ci/skip', state: 'SUCCESS' },
          { __typename: 'CheckRun', name: 'opt', status: 'COMPLETED', conclusion: 'SKIPPED' },
        ],
      },
      { number: 5, url: 'https://github.com/a/b/pull/5', state: 'OPEN', statusCheckRollup: [] },
    ];
    let idx = 0;
    const adapter = new GitHubCliAdapter({
      ghPath: 'gh',
      ghRunner: async (args) => {
        expect(args.slice(0, 3)).toEqual(['pr', 'view', '5']);
        expect(args).toContain('number,url,state,title,headRefName,baseRefName,mergeable,statusCheckRollup');
        return { stdout: JSON.stringify(payloads[idx++] ?? payloads[0]), stderr: '', exitCode: 0 };
      },
    });

    const merged = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5, runId: 'r1' });
    expect(merged.prStatus).toBe('MERGED');
    expect(merged.state).toBe('MERGED');

    const closed = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5 });
    expect(closed.prStatus).toBe('CLOSED');

    const failing = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5 });
    expect(failing.prStatus).toBe('CHECKS_FAILING');
    expect(failing.checks.find((c) => c.name === 'ci/e2e')?.status).toBe('FAILING');

    const pending = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5 });
    expect(pending.prStatus).toBe('CHECKS_PENDING');
    expect(pending.checks.find((c) => c.name === 'ci/lint')?.status).toBe('PENDING');

    const passing = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5 });
    expect(passing.prStatus).toBe('CHECKS_PASSING');
    expect(passing.title).toBe('全部通过');
    expect(passing.headBranch).toBe('feat/x');
    expect(passing.baseBranch).toBe('main');
    expect(passing.checks.find((c) => c.name === 'opt')?.status).toBe('NEUTRAL');

    const open = await adapter.getPrStatus({ repoPath: 'E:/r', prNumber: 5 });
    expect(open.prStatus).toBe('OPEN');
    expect(open.checks).toEqual([]);
  });

  it('redactGitHubTokens 脱敏 github_pat_ 与 extraSecrets', () => {
    const text = redactGitHubTokens('a github_pat_11ABCDEF_123 b ghp_xyz123 c', ['custom-key-99']);
    expect(text).not.toContain('github_pat_');
    expect(text).not.toContain('ghp_xyz123');
    expect(redactGitHubTokens('echo custom-key-99', ['custom-key-99'])).toBe('echo [redacted]');
  });
});

describe('LinearGraphqlAdapter', () => {
  const KEY = 'lin_api_test_secret_987654321';

  function linearIssueNode() {
    return {
      id: 'lin-uuid-142',
      identifier: 'ENG-142',
      title: '接入 PR 状态同步',
      description: '支持 Linear 关联同步',
      url: 'https://linear.app/acme/issue/ENG-142',
      updatedAt: '2026-12-28T09:30:00Z',
      state: { name: 'In Progress' },
      labels: { nodes: [{ name: 'feature' }, { name: 'cp4' }] },
      assignee: { name: 'Alice Zhang' },
      team: { key: 'ENG' },
      children: { nodes: [{ identifier: 'ENG-143', title: '子任务：UI', state: { name: 'Todo' } }] },
      comments: { nodes: [{ body: '注意合并冲突处理', createdAt: '2026-12-28T09:00:00Z', user: { name: 'Bob' } }] },
    };
  }

  it('testConnection 在 Authorization 头携带密钥并返回 viewer 与 teams', async () => {
    const dir = await makeTempDir('sb-linear-test-');
    const store = makeMemoryStore(dir);
    await store.setSecret('linear_api_key', KEY);
    const requests: Array<{ headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      requests.push({
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        JSON.stringify({
          data: {
            viewer: { id: 'u1', name: 'Grey1ng', email: 'grey@example.com' },
            teams: { nodes: [{ id: 't-eng', key: 'ENG', name: 'Engineering' }] },
          },
        }),
        { status: 200 },
      );
    };
    const adapter = new LinearGraphqlAdapter({ secretStore: store, fetchImpl });
    const result = await adapter.testConnection();
    expect(result.viewer).toEqual({ id: 'u1', name: 'Grey1ng', email: 'grey@example.com' });
    expect(result.teams).toEqual([{ id: 't-eng', key: 'ENG', name: 'Engineering' }]);
    expect(requests[0]!.headers.Authorization).toBe(KEY);
    expect(requests[0]!.headers.Authorization).not.toMatch(/^Bearer /u);
  });

  it('searchIssues 支持 ENG-142 精确标识符、teamId/assignee/关键词组合与子问题评论归一化', async () => {
    const dir = await makeTempDir('sb-linear-search-');
    const store = makeMemoryStore(dir);
    await store.setSecret('linear_api_key', KEY);
    const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: { issues: { nodes: [linearIssueNode()] } } }), { status: 200 });
    };
    const adapter = new LinearGraphqlAdapter(store, fetchImpl);

    const exact = await adapter.searchIssues({ identifier: 'ENG-142' });
    expect(exact).toHaveLength(1);
    expect(exact[0]).toMatchObject({
      source: 'linear',
      externalId: 'lin-uuid-142',
      identifier: 'ENG-142',
      teamKey: 'ENG',
      state: 'In Progress',
      labels: ['feature', 'cp4'],
      assignee: 'Alice Zhang',
    });
    expect(exact[0]!.subIssues).toEqual([{ identifier: 'ENG-143', title: '子任务：UI', state: 'Todo' }]);
    expect(exact[0]!.comments).toEqual([{ author: 'Bob', body: '注意合并冲突处理', createdAt: '2026-12-28T09:00:00Z' }]);
    const filter = bodies[0]!.variables.filter as Record<string, unknown>;
    expect(filter).toEqual({ team: { key: { eq: 'ENG' } }, number: { eq: 142 } });
    expect(bodies[0]!.query).toContain('filter: $filter');

    await adapter.searchIssues({ query: 'PR 状态', teamId: 't-eng', assignee: 'alice', limit: 5 });
    expect(bodies[1]!.variables.query).toBe('PR 状态');
    expect(bodies[1]!.variables.search).toBeUndefined();
    expect(bodies[1]!.query).not.toContain('search: $search');
    expect(bodies[1]!.query).toContain('filter: $filter');
    expect(bodies[1]!.variables.filter).toEqual({
      team: { id: { eq: 't-eng' } },
      or: [
        { title: { containsIgnoreCase: 'PR 状态' } },
        { description: { containsIgnoreCase: 'PR 状态' } },
      ],
    });
    const filteredOut = await adapter.searchIssues({ query: 'PR 状态', assignee: 'nobody' });
    expect(filteredOut).toHaveLength(0);
  });

  it('writebackPrLink 挂载附件并追加评论，部分失败容错且错误信息绝不泄漏密钥', async () => {
    const dir = await makeTempDir('sb-linear-wb-');
    const store = makeMemoryStore(dir);
    await store.setSecret('linear_api_key', KEY);
    let mode: 'ok' | 'partial' | 'fail' = 'ok';
    const queries: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { query: string };
      queries.push(parsed.query);
      if (mode !== 'ok' && parsed.query.includes('attachmentLinkURL')) {
        return new Response(
          JSON.stringify({ errors: [{ message: `permission denied for token ${KEY}` }] }),
          { status: 200 },
        );
      }
      if (mode === 'fail') {
        return new Response(JSON.stringify({ errors: [{ message: `bad key ${KEY}` }] }), { status: 200 });
      }
      if (parsed.query.includes('attachmentLinkURL')) {
        return new Response(JSON.stringify({ data: { attachmentLinkURL: { success: true, attachment: { id: 'a1' } } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { commentCreate: { success: true, comment: { id: 'c1' } } } }), { status: 200 });
    };
    const adapter = new LinearGraphqlAdapter({ secretStore: store, fetchImpl });

    const okRes = await adapter.writebackPrLink({
      issueId: 'lin-uuid-142',
      prUrl: 'https://github.com/acme/demo/pull/88',
      prNumber: 88,
      runTitle: 'CP4 交付',
      summary: '全部检查通过',
    });
    expect(okRes).toEqual({ ok: true, success: true, attachmentLinked: true, commentCreated: true });
    expect(queries.some((q) => q.includes('attachmentLinkURL'))).toBe(true);
    expect(queries.some((q) => q.includes('commentCreate'))).toBe(true);

    mode = 'partial';
    const partial = await adapter.writebackPrLink({ issueId: 'lin-uuid-142', prUrl: 'https://github.com/acme/demo/pull/88', runTitle: 'CP4' });
    expect(partial.ok).toBe(true);
    expect(partial.attachmentLinked).toBe(false);
    expect(partial.commentCreated).toBe(true);
    expect(partial.error).toBeTruthy();
    expect(partial.error).not.toContain(KEY);

    mode = 'fail';
    const failed = await adapter.writebackPrLink({ issueId: 'lin-uuid-142', prUrl: 'https://github.com/acme/demo/pull/88', runTitle: 'CP4' });
    expect(failed.ok).toBe(false);
    expect(failed.error).not.toContain(KEY);

    const emptyStore = makeMemoryStore(await makeTempDir('sb-linear-empty-'));
    const unconfigured = new LinearGraphqlAdapter({ secretStore: emptyStore, fetchImpl });
    await expect(unconfigured.listTeams()).rejects.toThrow('尚未配置');
  });
});

describe('buildRunPrBody and PrMonitorService', () => {
  function makePrBodyFixtures(): { project: Project; run: Run; tasks: TaskCard[] } {
    const now = '2026-12-28T10:00:00.000Z';
    const project: Project = {
      id: 'p1',
      name: '演示项目',
      repoPath: 'E:/repo',
      defaultBaseBranch: 'main',
      verifyCommands: [],
      roleBindings: {},
      syncMemoryToRepo: false,
      permissionMode: 'GRADED',
      commandWhitelist: [],
      maxReviewRejects: 2,
      maxConsecutiveErrors: 3,
      maxProcessCrashes: 2,
      silentTimeoutMinutes: 10,
      maxClarificationRounds: 3,
      createdAt: now,
      updatedAt: now,
    };
    const run: Run = {
      id: 'r-body',
      projectId: 'p1',
      title: 'CP4 集成终审',
      goal: '打通 GitHub 与 Linear 端到端流程',
      mode: 'multi',
      status: 'READY_FOR_FINAL_REVIEW',
      baseBranch: 'main',
      integrationBranch: 'collab/r-body',
      sourceIssueRef: { source: 'github', externalId: '77', identifier: '#77', url: 'https://github.com/acme/demo/issues/77', title: 'Issue77' },
      createdAt: now,
      updatedAt: now,
    };
    const tasks: TaskCard[] = [
      {
        id: 't1',
        projectId: 'p1',
        runId: 'r-body',
        title: '后端适配器',
        spec: '',
        role: 'WORKER',
        status: 'INTEGRATED',
        dependsOn: [],
        providerId: 'agy',
        model: 'gemini-3.5-flash',
        effort: 'high',
        branchName: 'task/t1',
        reviewRejectCount: 0,
        consecutiveErrorCount: 0,
        crashCount: 0,
        clarificationCount: 0,
        sourceIssueRef: { source: 'linear', externalId: 'lin-1', identifier: 'ENG-142', url: 'https://linear.app/acme/issue/ENG-142', title: 'ENG142' },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 't2',
        projectId: 'p1',
        runId: 'r-body',
        title: '未集成补充项',
        spec: '',
        role: 'WORKER',
        status: 'DRAFT',
        dependsOn: [],
        providerId: 'qodercli',
        branchName: 'task/t2',
        reviewRejectCount: 0,
        consecutiveErrorCount: 0,
        crashCount: 0,
        clarificationCount: 0,
        createdAt: now,
        updatedAt: now,
      },
    ];
    return { project, run, tasks };
  }

  it('自动生成目标、Closes #、Linear 链接、任务清单、验收集摘与共享记忆截断', () => {
    const { project, run, tasks } = makePrBodyFixtures();
    const cycles: ReviewCycle[] = [
      {
        id: 'c1',
        projectId: 'p1',
        runId: 'r-body',
        taskId: 't1',
        cycleNumber: 1,
        verifyExitCode: 0,
        verdict: 'PASS',
        summary: '全部断言通过',
        comments: [],
        createdAt: '2026-12-28T10:05:00.000Z',
      },
    ];
    const longPara = `首段核心结论：${'架构约束保持'.repeat(300)}`;
    const memories = [
      { topic: '架构约定', content: `---\ntopic: 架构约定\n---\n# 标题\n${longPara}\n\n第二段不应出现在摘要里` },
    ];
    const body = buildRunPrBody({ project, run, tasks, reviewCycles: cycles, memories });
    expect(body).toContain('## 目标摘要');
    expect(body).toContain('打通 GitHub 与 Linear 端到端流程');
    expect(body).toContain('Closes #77');
    expect(body).toContain('Linear: ENG-142 (https://linear.app/acme/issue/ENG-142)');
    expect(body).toContain('- [x] **后端适配器**');
    expect(body).toContain('agy / gemini-3.5-flash / high');
    expect(body).toContain('- [ ] **未集成补充项**');
    expect(body).toContain('验证退出码 0');
    expect(body).toContain('验收结论 PASS');
    expect(body).toContain('首段核心结论');
    expect(body).not.toContain('第二段不应出现在摘要里');
    expect(body).not.toContain('...'.repeat(100));
    expect(body).toContain('...(内容过长已截断)...');

    const tiny = buildRunPrBody({ project, run, tasks, memories, maxLength: 2000 });
    expect(tiny.length).toBeLessThanOrEqual(2000);
  });

  it('PrMonitorService 缓存快照、仅在状态变化时落库并在 MERGED 时回写 Linear 且 stop 清理定时器', async () => {
    const now = '2026-12-28T10:00:00.000Z';
    const run: Run = {
      id: 'r-mon',
      projectId: 'p1',
      title: '轮询测试',
      goal: '',
      mode: 'multi',
      status: 'PR_OPEN',
      baseBranch: 'main',
      prNumber: 88,
      prUrl: 'https://github.com/acme/demo/pull/88',
      prStatus: 'OPEN',
      sourceIssueRef: { source: 'linear', externalId: 'lin-uuid-142', identifier: 'ENG-142', title: 'ENG142' },
      createdAt: now,
      updatedAt: now,
    };
    const base = makePrBodyFixtures().project;
    const project: Project = { ...base, id: 'p1', autoWritebackLinear: true };
    let runStatus: Run['status'] = 'PR_OPEN';
    const executed: string[] = [];
    const writebacks: string[] = [];
    const statuses: Array<'CHECKS_PENDING' | 'MERGED'> = ['CHECKS_PENDING', 'MERGED'];

    const monitor = new PrMonitorService({
      autoStart: false,
      sink: {
        getSnapshot: () => ({
          latestSeq: 1,
          projects: { p1: project },
          runs: { 'r-mon': { ...run, status: runStatus } },
          tasks: {},
          sessions: {},
          approvals: {},
          reviewCycles: {},
          checkpoints: {},
          diffComments: {},
          sharedMemories: {},
        }),
        executeCommand: (cmd) => {
          if (cmd.type === 'run.updatePrStatus') {
            executed.push(cmd.payload.prStatus);
            if (cmd.payload.prStatus === 'MERGED') runStatus = 'DONE';
          }
        },
      },
      githubAdapter: {
        getPrStatus: async () => {
          const prStatus = statuses.shift() ?? 'MERGED';
          return {
            runId: 'r-mon',
            prNumber: 88,
            prUrl: run.prUrl!,
            prStatus,
            state: prStatus === 'MERGED' ? 'MERGED' : 'OPEN',
            checks: [],
            checkedAt: now,
          } as RunPrSnapshot;
        },
      },
      linearAdapter: {
        writebackPrLink: async ({ issueId }) => {
          writebacks.push(issueId);
          return { ok: true, success: true, attachmentLinked: true, commentCreated: true };
        },
      },
    });

    await monitor.pollRun('r-mon');
    await monitor.pollRun('r-mon');
    expect(monitor.getSnapshot('r-mon')?.prStatus).toBe('MERGED');
    expect(executed).toEqual(['CHECKS_PENDING', 'MERGED']);
    expect(writebacks).toEqual(['lin-uuid-142']);
    expect(runStatus).toBe('DONE');

    monitor.start();
    expect(monitor.intervalMs).toBeGreaterThanOrEqual(1_000);
    monitor.stop();
  });
});
